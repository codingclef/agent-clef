import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { nextTimes, elapsed } from '../public/schedule-clock.js';
import { ScheduleStore, activeStates } from './schedule-store.mjs';
import { capability, installed, project, verifyProject, launchPolicy, worktree, treePlan, reject, safeEdit, editable, repoRules } from './schedule-policy.mjs';
import { startNewTask, scheduleSlots, scheduleLimit, stopFollowUp, getRunState, releaseScheduledRun,
  answerApproval, buildModelAndReasoningArgs } from './runner.mjs';
import { bindLocalTask } from './store.mjs';
import { currentIds } from './adapters/utils.mjs';

const minute=60000, day=86400000;
// Only these codes reach the history: other CLI errors may quote private content.
const reasons=new Set(['policy','capacity','late','changed','timeout']);
// Stopped by the schedule's own limits, not by the user: the work is unfinished and needs a look.
const cutOff=r=>r.status==='stopped' && ['timeout','expired'].includes(r.reason)?r.reason:null;
const allowed=['name','prompt','agent','cwd','branch','model','reasoningEffort','mode','epicId',
  'repeat','date','time','weekday','monthday','zone','enabled'];
const pick=(o,keys)=>Object.fromEntries(keys.map(k=>[k,o[k]]));
const active=r=>activeStates.has(r.status);
const jobView=j=>pick(j,[...allowed.filter(k=>k!=='prompt'),'id','version','nextAt','last','created']);
function fields(obj,keys) {
  if (!obj || Array.isArray(obj) || typeof obj!=='object' || Object.keys(obj).some(k=>!keys.includes(k))) reject('invalid');
}
function zoneOr(zone) {
  try {new Intl.DateTimeFormat('en',{timeZone:zone});return zone||'UTC';} catch {return 'UTC';}
}
function validate(j) {
  const str=(s,n)=>typeof s==='string' && s.length<=n && !!s.trim();
  if (!str(j.name,100) || !str(j.prompt,32000) || !str(j.cwd,4096) || !str(j.branch,256) ||
      !['Claude','Codex'].includes(j.agent) || !['readonly','edit'].includes(j.mode) ||
      typeof j.enabled!=='boolean' || !str(j.zone,80) || typeof j.time!=='string' ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(j.time) ||
      !['once','daily','weekdays','weekly','monthly'].includes(j.repeat) ||
      !Number.isInteger(j.weekday) || j.weekday<0 || j.weekday>6 ||
      !Number.isInteger(j.monthday) || j.monthday<1 || j.monthday>31 ||
      typeof j.date!=='string' || (j.repeat==='once' && !/^\d{4}-\d\d-\d\d$/.test(j.date)) ||
      ![j.model,j.reasoningEffort,j.epicId].every(v=>typeof v==='string' && v.length<=100)) reject('invalid');
  try {
    if (j.repeat==='once' && new Date(j.date).toISOString().slice(0,10)!==j.date) reject('invalid');
    new Intl.DateTimeFormat('en',{timeZone:j.zone});
    buildModelAndReasoningArgs(j.agent,j);
  } catch { reject('invalid'); }
}
export class Scheduler {
  constructor(options={}) {
    this.store=options.store || new ScheduleStore();
    this.now=options.now || Date.now;
    this.ops={project,capability,verifyProject,launchPolicy,worktree,editable,slots:scheduleSlots,limit:scheduleLimit,
      start:startNewTask,stop:stopFollowUp,bind:bindLocalTask,get:getRunState,answer:answerApproval,...options.ops};
    this.change=options.change || (()=>{});
    this.notice=options.notice || (()=>{});
    this.live=new Map();
    this.results=new Map();
    this.limit=Number(process.env.AGENTCLEF_SCHEDULE_LIMIT || 24);
    if (!Number.isSafeInteger(this.limit) || this.limit<1) this.limit=24;
    this.queue=Promise.resolve();
  }
  get db() {return this.store.db;}
  get problem() {return this.store.problem || (this.held?'storage':null);}
  open() {
    this.activate();
    this.timer=setInterval(()=>this.tick(),15000);
    this.timer.unref();
  }
  // While store.json is unreadable nothing new starts. Running work and its limits continue.
  hold(held) {this.held=held;}
  activate() {
    this.store.open();
    try {
      for (const j of this.db.jobs) {
        if (!j?.id || !j.install || !Number.isSafeInteger(j.version)) reject('invalid');
      }
      if (!this.store.writable) return;
      let dirty=false;
      for (const j of this.db.jobs) {
        if (j.install!==this.store.install && j.enabled) {
          j.enabled=false; j.nextAt=null; j.version++; dirty=true;
        }
        if (!j.enabled) continue;
        // One schedule that is no longer valid must not stop the others.
        try {
          validate(j);
          if (!Number.isSafeInteger(j.nextAt) || !j.identity) reject('invalid');
        } catch {
          const r=this.record(j,Number.isSafeInteger(j.nextAt)?j.nextAt:this.now());
          Object.assign(r,{zone:zoneOr(j.zone),status:'skipped',reason:'invalid',end:this.now()});
          this.last(r);
          j.enabled=false; j.nextAt=null; j.version++; dirty=true;
        }
      }
      for (const run of this.db.runs.filter(active)) {
        run.status='unknown'; run.reason='restart'; run.end=this.now();
        this.last(run); dirty=true;
      }
      if (dirty) this.save();
      this.tick();
    } catch {this.store.fail();}
  }
  fail() {
    this.store.fail();
    for (const c of this.live.values()) this.cancel(c,'storage');
  }
  save() {
    try { this.store.save(); }
    catch {
      for (const ctx of this.live.values()) this.cancel(ctx,'storage');
      reject('storage');
    }
  }
  writable() {
    if (this.closing || !this.store.writable) reject(this.store.problem || 'closing');
  }
  edit(action,id,body) {
    const result=this.queue.then(()=>this.mutate(action,id,body));
    this.queue=result.catch(()=>{});
    return result;
  }
  async mutate(action,id,body) {
    this.writable();
    const j=this.db.jobs.find(x=>x.id===id);
    if (action!=='create' && (!j || body?.version!==j.version)) reject('conflict');
    if (action==='delete' || action==='pause') {
      fields(body,['version']);
      if (action==='delete') this.db.jobs=this.db.jobs.filter(x=>x!==j);
      else Object.assign(j,{enabled:false,nextAt:null,version:j.version+1});
      this.save(); return {ok:true};
    }
    if (action==='run') {
      fields(body,['version']);
      return this.runNow(j);
    }
    if (action==='resume') {
      fields(body,['version']);
      if (j.install!==this.store.install) reject('moved');
      body={...pick(j,allowed),enabled:true};
    } else fields(body,action==='create'?allowed:[...allowed,'version']);
    const value=pick(body,allowed);
    validate(value);
    const version=j?.version;
    if (value.enabled) {
      if (!this.ops.limit()) reject('capacity');
      const cap=await this.ops.capability(value.agent);
      if (!cap.available || (value.mode==='edit' && !cap.edit)) reject(cap.reason || 'unsupported');
      this.writable();
      if (j?.version!==version) reject('conflict');
    }
    const p=await this.ops.project(value.cwd);
    this.writable();
    if (j?.version!==version) reject('conflict');
    if (p.branch!==value.branch || (action==='resume' && (j.identity!==p.identity || j.cwd!==p.cwd))) reject('changed');
    if (value.enabled && value.mode==='edit') {
      await this.ops.editable(p.cwd,p.head);
      this.writable();
      if (j?.version!==version) reject('conflict');
    }
    const now=this.now();
    const nextAt=this.next({...value,id:j?.id},this.floor(now,j));
    if (value.enabled && !nextAt) reject('past');
    const job={...value,id:j?.id||randomUUID(),version:(version||0)+1,created:j?.created||now,
      cwd:p.cwd,identity:p.identity,root:p.root,last:j?.last,lastDue:j?.lastDue,
      install:this.store.install,nextAt:value.enabled?nextAt:null};
    if (j) Object.assign(j,job); else this.db.jobs.push(job);
    this.save();
    return jobView(job);
  }
  /** One extra run of a saved schedule, whose own times stay as they are. */
  async runNow(j) {
    const version=j.version;
    const check=()=>{
      this.writable();
      if (this.held) reject('storage');
      if (j.version!==version) reject('conflict');
      if (j.install!==this.store.install) reject('moved');
      const reason=this.obstacle(j,this.now());
      if (reason) reject(reason!=='busy'?reason:this.live.size?'occupied':'capacity');
    };
    check();
    validate(j);
    // A paused schedule may never have passed the checks made on activation.
    const cap=await this.ops.capability(j.agent);
    if (!cap.available || (j.mode==='edit' && !cap.edit)) reject(cap.reason || 'unsupported');
    const {head}=await this.ops.verifyProject(j);
    if (j.mode==='edit') await this.ops.editable(j.cwd,head);
    check();
    const now=this.now();
    const r=this.record(j,now);
    r.manual=true;
    this.launch(r,j,now);
    return {id:r.id};
  }
  last(r) {
    const j=this.db.jobs.find(x=>x.id===r.jobId);
    if (!j) return;
    // Newest first, so the order holds even when the clock was set back in between.
    const prior=this.db.runs.findIndex(x=>x.id===j.last?.id);
    if (prior<0 || this.db.runs.indexOf(r)<=prior) j.last=pick(r,['id','status','due','reason','end']);
  }
  used(now) {return this.db.runs.filter(r=>r.claimed && r.claimed>now-day && r.claimed<=now+day).length;}
  // A small clock rollback must not repeat a run. Times over a day ahead come from a wrong clock.
  floor(now,j) {return Math.max(now,...[this.db.high,j?.lastDue||0].filter(t=>t<=now+day));}
  // After a wrong clock is corrected, a later date may already have run.
  ran(j,due) {return this.db.runs.some(r=>r.claimed && !r.manual && r.jobId===j.id && r.due===due);}
  next(j,after) {
    let due=after;
    do due=nextTimes(j,due,1)[0]; while (due && this.ran(j,due));
    return due || null;
  }
  tick() {
    if (this.closing) return;
    // The other server may have stopped, or its lock may have been left behind.
    if (this.store.problem==='locked') return this.activate();
    if (!this.store.writable) return;
    try { this.check(this.now()); }
    catch {
      this.store.fail();
      for (const c of this.live.values()) this.cancel(c,'storage');
    }
  }
  /** Why this schedule cannot start at the moment. Only 'busy' is worth waiting for. */
  obstacle(j,now) {
    if (this.db.runs.some(r=>r.status==='unknown' && !r.checked && r.root===j.root)) return 'unresolved';
    if (this.used(now)>=this.limit) return 'limit';
    if (!this.ops.limit()) return 'capacity';
    if (this.live.size>=2 || this.live.size>=this.ops.limit() || !this.ops.slots() ||
        [...this.live.values()].some(c=>c.run.jobId===j.id || c.run.root===j.root)) return 'busy';
    return null;
  }
  check(now) {
    for (const c of this.live.values()) {
      if (c.run.status==='stopping') continue;
      if (now>=c.deadline) this.cancel(c,'timeout');
      else if (now>=c.run.approveBy) this.cancel(c,'expired');
      else if (!c.run.sent && now>=c.run.due+minute) this.cancel(c,'late');
    }
    if (this.held) return;
    if (!this.compacted || Math.abs(now-this.compacted)>day) {
      this.store.compact(now,this.limit*10); this.compacted=now;
    }
    if (this.db.high>now+day) this.db.high=now;
    for (const j of this.db.jobs) {
      if (!j.enabled || j.repeat==='once' || j.nextAt<=now) continue;
      const next=this.next(j,this.floor(now,j));
      if (next && next<j.nextAt) {j.nextAt=next;this.save();}
    }
    const ready=this.db.jobs.filter(j=>j.enabled && j.nextAt<=now && j.install===this.store.install)
      .sort((a,b)=>a.nextAt-b.nextAt || a.created-b.created);
    for (const j of ready) {
      const {latest,count}=elapsed(j,now);
      const recent=now-latest<minute;
      const missed=count-Number(recent);
      if (missed) {
        const r=this.record(j,j.nextAt);
        Object.assign(r,{status:'skipped',reason:j.wait || 'late',count:missed,end:now});
        this.last(r);
        j.nextAt=recent?latest:this.next(j,now);
        if (!j.nextAt) {j.enabled=false;j.version++;}
        j.wait=null;
        this.db.high=Math.max(this.db.high,latest);
        this.save(); this.notice('skipped');
        if (!recent) continue;
      }
      if (this.ran(j,latest)) {
        j.nextAt=this.next(j,latest);
        if (!j.nextAt) {j.enabled=false;j.version++;}
        this.save(); continue;
      }
      const reason=this.obstacle(j,now);
      if (reason==='busy') {j.wait='busy'; continue;}
      const r=this.record(j,latest);
      j.wait=null; j.lastDue=latest; this.db.high=Math.max(this.db.high,latest);
      j.nextAt=this.next(j,latest);
      if (!j.nextAt) {j.enabled=false;j.version++;}
      if (reason) {
        Object.assign(r,{status:'skipped',reason,end:now});
        this.last(r); this.save(); this.notice('skipped'); continue;
      }
      this.launch(r,j,now);
    }
  }
  launch(r,j,now) {
    Object.assign(r,{status:'preparing',claimed:now,tempId:'new:'+r.id});
    this.last(r); this.save();
    const ctx={run:r,job:{...j},deadline:now+30*minute};
    this.live.set(r.id,ctx);
    ctx.timer=setTimeout(()=>this.cancel(ctx,'timeout'),30*minute);
    this.prepare(ctx).catch(e=>this.finish(ctx,null,e.statusCode===409?e.code || 'changed':'failed'));
  }
  record(j,due) {
    const r={...pick(j,['name','version','agent','model','reasoningEffort','mode','cwd','root','branch','zone','epicId']),
      jobId:j.id,id:randomUUID(),due};
    this.db.runs.unshift(r);return r;
  }
  guard(ctx,spare=0) {
    this.writable();
    const now=this.now();
    if (this.live.get(ctx.run.id)!==ctx || ctx.cancelled) reject('stopped');
    if (now<ctx.run.due || now>=ctx.run.due+minute-spare) reject('late');
    if (now>=ctx.deadline) reject('timeout');
  }
  async prepare(ctx) {
    const {job:j,run:r}=ctx;
    this.guard(ctx);
    // An updated model list may no longer accept the saved choice. Find out before any checkout.
    validate(j);
    const policy=await this.ops.launchPolicy(j,r);
    this.guard(ctx);
    ctx.policy=policy;
    r.cli=policy.version;
    if (policy.unproven) r.unproven=true;
    r.commit=(await this.ops.verifyProject(j)).head;
    this.guard(ctx);
    if (j.mode==='edit') {
      const tree=treePlan(r.id);
      r.cwd=tree.cwd; r.workBranch=tree.branch;
      this.save();
      // Do not create a checkout that would most likely miss the start window.
      await this.ops.worktree(j,r,()=>{this.guard(ctx,15000);ctx.tree=true;});
    }
    await policy.capture?.();
    this.guard(ctx);
    policy.verify();
    const schedule=ctx.schedule={id:r.id,policy,beforeSend:()=>{
      this.guard(ctx); policy.verify(); this.guard(ctx);
      r.status='sending'; r.sent=this.now(); this.save();
      this.guard(ctx);
    }};
    const callbacks={schedule,onSessionBound:(id,record)=>{
      r.taskId=id;
      this.guard(ctx);
      this.save();
      this.ops.bind(id,{customTitle:j.name,epicId:j.epicId,scheduleRunId:r.id});
      this.change();
    },onUpdate:run=>{
      try { this.update(ctx,run); } catch { this.fail(); }
    },onComplete:run=>this.finish(ctx,run)};
    ctx.started=true;
    await this.ops.start({agent:j.agent,cwd:r.cwd,prompt:j.prompt,title:j.name,epicId:j.epicId,
      model:j.model,reasoningEffort:j.reasoningEffort,permissionMode:j.mode==='edit'?'default':'readonly'},callbacks);
  }
  update(ctx,run) {
    if (this.live.get(ctx.run.id)!==ctx || ctx.cancelled) return;
    const r=ctx.run;
    if (run.approval && ctx.token!==run.approval.token) {
      ctx.token=run.approval.token;
      r.approveBy=Math.min(this.now()+5*minute,ctx.deadline);
      ctx.approvalTimer=setTimeout(()=>this.cancel(ctx,'expired'),Math.max(0,r.approveBy-this.now()));
      this.notice('approval');
    } else if (!run.approval && ctx.token) {
      clearTimeout(ctx.approvalTimer); delete ctx.token; delete r.approveBy;
    }
    const status=run.approval?'approval':'running';
    if (r.status!==status) { r.status=status; this.last(r);this.save(); }
    this.change();
  }
  finish(ctx,result,reason) {
    const r=ctx.run;
    if (this.live.get(r.id)!==ctx) return;
    clearTimeout(ctx.timer);clearTimeout(ctx.approvalTimer);
    this.live.delete(r.id);
    delete r.approveBy;
    r.end=this.now();
    r.status=ctx.cancelled==='storage' && r.sent?'unknown':ctx.cancelled?'stopped':result?.status==='done'?'done':
      r.sent && !ctx.schedule?.terminal?'unknown':'failed';
    r.reason=ctx.cancelled||reason||(r.status!=='done' && reasons.has(result?.error)?result.error:null)||(r.status==='failed'?'failed':r.status==='unknown'?'disconnected':null);
    if (result) {
      this.results.set(r.id,result);
      if (this.results.size>40) this.results.delete(this.results.keys().next().value);
      releaseScheduledRun(r.taskId||r.tempId,r.id);
    }
    // Do not accumulate worktrees if a CLI rejects its policy during initialization.
    if (r.workBranch && r.reason==='late' && !ctx.tree) {
      r.cwd=ctx.job.cwd; delete r.workBranch;
    } else if (r.workBranch && !r.sent && r.status==='failed' && !r.manual) {
      const job=this.db.jobs.find(j=>j.id===r.jobId && j.version===r.version);
      if (job) Object.assign(job,{enabled:false,nextAt:null,version:job.version+1});
    }
    this.last(r);
    try {this.save();} catch { /* stop scheduling, preserve the last valid file */ }
    this.notice(r.reason==='expired'||r.reason==='timeout'?r.reason:r.status); this.change();
  }
  cancel(ctx,why) {
    if (this.live.get(ctx.run.id)!==ctx || ctx.cancelled) return;
    ctx.cancelled=why;
    const r=ctx.run;
    r.status='stopping';
    delete r.approveBy;
    if (ctx.started) this.ops.stop(r.taskId||r.tempId,r.id);
    if (this.store.writable) {
      try {this.save();} catch { /* storage failure handled by save */ }
    }
  }
  control(id,action,body) {
    fields(body,action==='approval'?['token','allow']:[]);
    if (action==='check') {
      this.writable();
      const r=this.db.runs.find(x=>x.id===id);
      if (!r || r.status!=='unknown' || r.checked) reject('conflict');
      r.checked=this.now(); this.save(); return {ok:true};
    }
    const ctx=this.live.get(id);
    if (!ctx || ctx.cancelled) reject('conflict');
    if (action==='stop') this.cancel(ctx,'user');
    else {
      this.writable();
      const r=ctx.run;
      if (!ctx.token || ctx.token!==body.token || typeof body.allow!=='boolean') reject('conflict');
      if (this.now()>=r.approveBy || this.now()>=ctx.deadline) {
        this.cancel(ctx,'expired');reject('expired');
      }
      const key=r.taskId||r.tempId;
      const run=this.ops.get(key);
      if (run?.scheduleRunId!==id) reject('conflict');
      if (body.allow) {
        ctx.policy.verify();
        const input=JSON.parse(run.approval.detail.slice(run.approval.detail.indexOf('\n')+1));
        if (!safeEdit(r.cwd,input.file_path)) reject('changed');
      }
      this.ops.answer(key,body.token,body.allow);
    }
    return {ok:true};
  }
  /** How the run behind a Task ended, in the terms of a run started by hand. It outlives a restart. */
  ended(taskId) {
    const r=this.db.runs.find(x=>x.taskId===taskId);
    if (!r?.end) return null;
    // After a restart only the time of the restart is known, not when the CLI stopped.
    const status=r.status==='done'?'done':r.status==='stopped' || r.checked?'stopped':r.reason==='restart'?'unknown':'error';
    return {status,endedAt:r.end,error:this.results.get(r.id)?.error,cutOff:cutOff(r)};
  }
  protectedTask(task, removing=false) {
    if (this.store.problem==='locked') {
      try {this.store.reload();} catch {this.fail();}
    }
    if (this.problem==='storage' && (removing || task.scheduleRunId)) return true;
    // The native call also settles upper and lower case and composed letters the way the disk has them.
    const canonical = dir => { try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); } };
    const same = dir => Boolean(task.cwd && dir) && canonical(dir)===canonical(task.cwd);
    const contains = dir => {
      if (!task.cwd || !dir) return false;
      const rel=path.relative(canonical(task.cwd),canonical(dir));
      return !rel || (!path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep));
    };
    return this.db.runs.some(r=>{
      if (!active(r) && (r.status!=='unknown' || r.checked)) return false;
      const own=[task.id,...(task.formerIds||[])].some(id=>id===r.taskId || id===r.tempId);
      const near=removing ? contains(r.cwd) : Boolean(r.workBranch) && same(r.cwd);
      if (active(r)) return own || near;
      // Continuing the session itself is how an unknown outcome gets checked.
      return removing ? own || near : !own && near;
    });
  }
  async close() {
    this.closing=true;clearInterval(this.timer);
    for (const ctx of this.live.values()) this.cancel(ctx,'shutdown');
    await this.queue;
    while (this.live.size) await new Promise(resolve=>setTimeout(resolve,30));
    this.store.close();
  }
}

const publicWorker=(w,agent)=>({...pick(w,['id','parentId','status','actionType','updatedAt','statusOverride','acknowledgedAt','reviewKey']),
  title:agent,workers:w.workers?.map(child=>publicWorker(child,agent))});
export function publicTask(task, hideContent=false) {
  if (hideContent) task={...task,title:task.agent+' · '+task.id};
  else if (!task.scheduleRunId) return task;
  const safe=pick(task,['id','rawId','formerIds','parentId','agent','source','handed','title','repo','branch','cwd','createdAt','updatedAt','status',
    'statusOverride','acknowledgedAt','archived','sourceDeleted','sourceUnavailable','epicId','actionType','scheduleRunId','isManagedWorktree','missingCwd',
    'startedHere','interactive','externalActive','statusBasis','cliVersion','readFailed','scheduleReason','handoff']);
  // The group on the card and its shared review button need these; the drawer loads the rest.
  if (!hideContent) {
    safe.reviewKey=task.reviewKey;
    if (task.recovery) safe.recovery=task.recovery;
    // How many messages wait, by the ID the page gave them, but not what they say.
    if (task.queue) safe.queued=task.queue.items.map(item=>item.sendId||null);
    if (task.sentIds) safe.sentIds=task.sentIds;
    if (task.workers) safe.workers=task.workers.map(w=>publicWorker(w,task.agent));
  }
  const live=task.liveRun;
  return {...safe,summary:task.title,actionHighlight:'',logs:[],recentTurns:[],prLinks:[],
    liveRun:live?pick(live,['status','startedAt','endedAt','temporaryId','sendId','messageId','scheduleRunId','permissionMode','model','reasoningEffort']):null};
}
export function attachScheduledTasks(scheduler,tasks,store,managed) {
  const index=new Map(tasks.map(t=>[t.id,t]));
  const runs=new Map();
  const current=currentIds(tasks);
  for (const r of scheduler.db.runs) {
    const key=current(r.taskId||r.tempId);
    if (!key) continue;
    runs.set(key,r);
    const cached=scheduler.results.get(r.id);
    if (!index.has(key) && cached && r.taskId && r.end>Date.now()-86400000*(store.settings.lookbackDays||14)) {
      const meta=store.taskMeta[key]||{};
      const task={id:key,note:meta.note||'',customTitle:meta.customTitle,originalTitle:r.name,rawId:key.slice(key.indexOf(':')+1),agent:r.agent,repo:r.cwd.split('/').pop(),
        cwd:r.cwd,branch:r.workBranch||r.branch,createdAt:r.claimed,updatedAt:r.end,epicId:meta.epicId,
        archived:!!meta.archived,status:meta.statusOverride || (meta.acknowledgedAt>=r.end || r.status==='stopped' && !cutOff(r)?'done':'attention'),
        actionType:r.status==='done'?'review':'blocked',scheduleReason:cutOff(r),isManagedWorktree:managed(r.cwd),
        logs:[],recentTurns:[],prLinks:[],liveRun:cached,summary:cached.lastMessage||r.name};
      tasks.push(task);index.set(key,task);
    }
  }
  for (const task of tasks) {
    const meta=store.taskMeta[task.id];
    const r=runs.get(task.id);
    const id=task.liveRun?.scheduleRunId||meta?.scheduleRunId||r?.id;
    if (!id) continue;
    task.scheduleRunId=id;
    task.title=task.customTitle||meta?.customTitle||r?.name||'Scheduled Task';
    if (!task.liveRun && r && task.updatedAt<=r.end+3000) task.liveRun=scheduler.results.get(id);
  }
}
export async function scheduleApi(s,method,url,body) {
  const path=url.pathname.slice('/api/schedules'.length);
  if (s.store.problem==='locked') {
    try {s.store.reload();} catch {s.store.fail();}
  }
  if (method==='GET' && !path) return {problem:s.problem,limit:s.limit,used:s.used(s.now()),
    now:s.now(),capacity:s.ops.limit(),zone:Intl.DateTimeFormat().resolvedOptions().timeZone,
    jobs:s.db.jobs.map(j=>({...jobView(j),moved:!!s.store.install && j.install!==s.store.install}))};
  if (method==='GET' && path==='/environment') {
    const caps=await Promise.all(['Claude','Codex'].map(async a=>pick(await s.ops.capability(a),['agent','available','version','edit','reason','unproven','rules'])));
    return {...installed(),caps,capacity:s.ops.limit(),problem:s.problem};
  }
  if (method==='GET' && path==='/history') {
    const offset=Number(url.searchParams.get('offset'));
    if (!Number.isSafeInteger(offset) || offset<0) reject('invalid');
    return s.store.history({offset,jobId:url.searchParams.get('job'),status:url.searchParams.get('status')});
  }
  if (method==='POST' && path==='/project') {
    fields(body,['cwd']);
    const p=await s.ops.project(body.cwd);
    return {...pick(p,['branch','cwd','head']),rules:repoRules(p.cwd)};
  }
  const run=path.match(/^\/runs\/([0-9a-f-]+)\/(stop|approval|check)$/);
  if (method==='POST' && run) return s.control(run[1],run[2],body);
  if (method==='POST' && !path) return s.edit('create',null,body);
  const job=path.match(/^\/([0-9a-f-]+)(?:\/(pause|resume|run))?$/);
  if (job) {
    if (method==='POST' && job[2]) return s.edit(job[2],job[1],body);
    if (!job[2] && method==='GET') {
      const j=s.db.jobs.find(j=>j.id===job[1]);
      if (!j) reject('conflict');
      return {...jobView(j),prompt:j.prompt,moved:j.install!==s.store.install};
    }
    if (!job[2] && ['DELETE','PUT'].includes(method)) return s.edit(method==='DELETE'?'delete':'update',job[1],body);
  }
  reject('invalid');
}
