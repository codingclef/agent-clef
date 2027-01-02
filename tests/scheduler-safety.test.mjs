import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, execFileSync } from 'node:child_process';
import { setImmediate as flush, setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Scheduler, scheduleApi, publicTask, attachScheduledTasks } from '../src/scheduler.mjs';
import { markResults } from '../src/review-batch.mjs';
import { ScheduleStore, withFileLock } from '../src/schedule-store.mjs';
import { claudeArgs, codexArgs, plainArgs, editable, worktree, project, treePlan } from '../src/schedule-policy.mjs';
import { claudeTransport } from '../src/transports.mjs';
import { SessionManager } from '../src/session-manager.mjs';
import { modelCatalog } from '../src/models.mjs';

const minute=60000, day=86400000, base=Date.UTC(2027,0,1,8,59);
const token='11111111-1111-4111-8111-111111111111';
const job={name:'Morning',prompt:'PRIVATE',agent:'Codex',cwd:'/project',branch:'main',model:'',
  reasoningEffort:'',mode:'readonly',epicId:'',repeat:'daily',date:'',time:'09:00',weekday:1,monthday:1,zone:'UTC',enabled:true};
function temp(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'clef-safety-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function setup(t,extra={}) {
  const home=temp(t), dir=path.join(home,'data');
  let now=base;
  const calls=[];
  const ops={project:cwd=>({cwd,root:cwd,branch:'main',identity:'1',head:'abc'}),editable:async()=>[],
    capability:async()=>({available:true,edit:true}),slots:()=>5,limit:()=>5,
    verifyProject:()=>({head:'abc'}),launchPolicy:async()=>({version:'test',verify(){}}),
    start:(params,cb)=>{
      calls.push({params,cb});
      cb.onSessionBound('codex:'+cb.schedule.id);cb.schedule.beforeSend();cb.onUpdate({});
    },
    stop:(id,runId)=>calls.find(c=>c.cb.schedule.id===runId)?.cb.onComplete({status:'stopped'}),bind(){},...extra};
  const made=[];
  const make=()=>{const s=new Scheduler({store:new ScheduleStore(dir,home),now:()=>now,ops});made.push(s);return s;};
  const s=make();
  t.after(()=>{for(const m of made){clearInterval(m.timer);for(const c of m.live.values()){clearTimeout(c.timer);clearTimeout(c.approvalTimer);}}});
  return {s,make,calls,dir,set:v=>{now=v;},tick:async v=>{now=v;s.tick();for(let i=0;i<4;i++)await flush();}};
}
async function other(t) {
  const child=spawn('sleep',['60']);
  t.after(()=>child.kill());
  await new Promise(resolve=>child.once('spawn',resolve));
  return child.pid;
}

test('launch options keep both CLIs restricted',()=>{
  for (const flag of ['--safe-mode','--restricted','--strict-mcp-config']) assert.ok(claudeArgs.includes(flag));
  assert.equal(claudeArgs[claudeArgs.indexOf('--permission-mode')+1],'manual');
  const text=codexArgs.join('\n');
  assert.match(text,/default_permissions="agentclef-scheduled"/);
  // Without a denied path Codex drops the sandbox for commands with an allow rule.
  assert.match(text,/agentclef-scheduled\.filesystem=\{":root"="read",.*="deny"/);
  // The write check compares with the same launch, only without those paths.
  assert.deepEqual(codexArgs.filter((arg,i)=>arg!==plainArgs[i]).length,1);
  assert.doesNotMatch(plainArgs.join('\n'),/"deny"/);
  assert.match(text,/agentclef-scheduled\.network\.enabled=false/);
  assert.match(text,/shell_environment_policy\.inherit="none"/);
  assert.match(text,/set=\{PATH="\/usr\/bin:\/bin:/);
});

test('a scheduled Claude run is refused every tool except a write inside its folder',t=>{
  const cwd=temp(t), writes=[], asked=[];
  const transport=claudeTransport({cwd,claude(){},write:m=>writes.push(m),ask:(id,reason,detail)=>asked.push(detail),
    schedule:{policy:{tools:['Read','Glob','Grep','Edit','Write']}}});
  const use=(tool_name,input)=>transport.receive({type:'control_request',request_id:'1',request:{subtype:'can_use_tool',tool_name,input}});
  // Even an allowed write waits for the tools to be known.
  use('Write',{file_path:path.join(cwd,'ok.txt')});
  transport.receive({type:'system',subtype:'init',tools:['Read','Write'],mcp_servers:[],permissionMode:'default'});
  use('Bash',{command:'x'});use('Read',{file_path:'/etc/hosts'});
  use('Write',{file_path:'/etc/hosts'});use('Write',{file_path:path.join(cwd,'.git','config')});
  // Questions and plans would otherwise wait for an answer nobody is there to give.
  use('AskUserQuestion',{questions:[]});use('ExitPlanMode',{plan:'x'});
  assert.deepEqual(writes.map(m=>m.response.response.message),Array(7).fill('Outside scheduled permissions'));
  assert.equal(asked.length,0);
  use('Write',{file_path:path.join(cwd,'ok.txt')});
  assert.equal(asked.length,1);
});

test('a scheduled session checks before sending, declines oversized requests and is reaped before it reports',{timeout:10000},async t=>{
  const children=[], events=[];
  const pool=new SessionManager({max:1,grace:10,launch(){
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),
      kill(){events.push('killed');this.signalCode='SIGTERM';queueMicrotask(()=>this.emit('close'));}});
    child.stdin.on('data',b=>{if(JSON.parse(b).type==='user')events.push('prompt');});
    children.push(child);return child;
  }});
  t.after(()=>pool.shutdown());
  const turn=schedule=>({spec:{schedule,agent:'Claude',id:'new:'+children.length,cwd:'/',text:'x',images:[],options:[],permissionMode:'default'},
    stopped:()=>false,attach(){},bind(){},claude(){},log(){},approval:a=>events.push(a?'asked':'cleared'),finish:()=>events.push('finished'),once:()=>events.push('once')});
  const schedule={id:'run',policy:{bin:'claude',args:[],env:{}},beforeSend:()=>events.push('checked')};
  await pool.run(turn(schedule));
  const [s]=pool.sessions;
  s.io.write({type:'user'});
  assert.deepEqual(events.splice(0),['checked','prompt']);
  let answer;
  s.io.ask('1','','x'.repeat(65537),'/',allow=>{answer=allow;});
  assert.equal(answer,false);
  assert.ok(!s.retiring);
  s.rawId='run';
  s.io.finish(null);
  await s.closed;await flush();
  assert.deepEqual(events.splice(0),['killed','finished']);

  // An idle manual session keeps its slot.
  await pool.run(turn());
  const [manual]=pool.sessions;
  manual.rawId='kept';
  manual.io.finish(null);
  events.length=0;
  await assert.rejects(pool.run(turn(schedule)),/capacity/);
  assert.ok(pool.sessions.has(manual) && !manual.retiring);
});

test('approval re-checks the target and a policy failure keeps its reason',async t=>{
  let file='/etc/hosts';
  const x=setup(t,{get:()=>({scheduleRunId:x.s.db.runs[0].id,approval:{detail:'Write\n'+JSON.stringify({file_path:file})}}),
    answer:()=>{answered=true;}});
  let answered=false;
  x.s.open();
  await x.s.edit('create',null,{...job,agent:'Claude'});
  await x.tick(base+minute);
  const r=x.s.db.runs[0];
  x.calls[0].cb.onUpdate({approval:{token:'one'}});
  assert.throws(()=>x.s.control(r.id,'approval',{token:'one',allow:true}),/changed/);
  assert.equal(answered,false);
  x.calls[0].cb.onComplete({status:'error',error:'PRIVATE text'});
  assert.equal(r.reason,'disconnected');

  const y=setup(t,{start:(p,cb)=>cb.onComplete({status:'error',error:'policy'})});
  y.s.open();
  await y.s.edit('create',null,job);
  await y.tick(base+minute);
  assert.deepEqual([y.s.db.runs[0].status,y.s.db.runs[0].reason],['failed','policy']);
});

test('stale, reused and damaged locks are recovered while a live holder is respected',async t=>{
  const dir=temp(t), lock=path.join(dir,'x.lock');
  const pid=await other(t);
  const left=[{pid:999999,token},{pid,token,started:'Thu Jan  1 00:00:00 1970'},{pid:process.pid,token,started:'other'}];
  for (const text of [...left.map(o=>JSON.stringify(o)),'','{"pid":']) {
    fs.writeFileSync(lock,text);
    assert.equal(withFileLock(lock,()=>'ok'),'ok',text);
    assert.deepEqual(fs.readdirSync(dir),[]);
  }
  fs.writeFileSync(lock,JSON.stringify({pid,token}));
  assert.throws(()=>withFileLock(lock,()=>'bad'),/busy/);
  assert.equal(JSON.parse(fs.readFileSync(lock)).token,token);
});

test('store.json changes wait for another writer',async t=>{
  const root=temp(t);
  fs.cpSync(fileURLToPath(new URL('../src',import.meta.url)),path.join(root,'src'),{recursive:true});
  fs.cpSync(fileURLToPath(new URL('../public',import.meta.url)),path.join(root,'public'),{recursive:true});
  fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}');
  const code=`import {updateTaskMeta} from './src/store.mjs';
    for (let i=0;i<40;i++) {updateTaskMeta(process.argv[1]+i,{note:'x'});await new Promise(r=>setTimeout(r,1));}`;
  await Promise.all(['a','b'].map(name=>new Promise((resolve,reject)=>
    spawn(process.execPath,['--input-type=module','-e',code,name],{cwd:root,stdio:'inherit'})
      .on('close',code=>code?reject(new Error('exit '+code)):resolve()))));
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(root,'data/store.json'))).taskMeta).length,80);
});

test('a damaged store.json is not restored over another writer',async t=>{
  const root=temp(t);
  for (const d of ['src','public']) fs.cpSync(fileURLToPath(new URL('../'+d,import.meta.url)),path.join(root,d),{recursive:true});
  const store=await import(path.join(root,'src/store.mjs'));
  store.createEpic({name:'kept'});
  const file=path.join(root,'data/store.json'), pid=await other(t);
  fs.writeFileSync(file,'bad');
  fs.writeFileSync(file+'.lock',JSON.stringify({pid,token}));
  assert.throws(()=>store.loadStore(),/busy/);
  assert.equal(fs.readFileSync(file,'utf8'),'bad');
  fs.unlinkSync(file+'.lock');
  assert.equal(store.loadStore().epics[0].name,'kept');
});

test('locks work on disks without hard links and still exclude, recover and finish older locks',async t=>{
  const {linkSync}=fs;
  fs.linkSync=()=>{throw Object.assign(new Error('no links'),{code:'ENOTSUP'});};
  t.after(()=>{fs.linkSync=linkSync;});
  const {s,make,dir}=setup(t);
  s.open();await s.edit('create',null,job);
  assert.equal(s.problem,null);
  const next=make();next.open();
  assert.equal(next.problem,'locked');
  s.store.close();next.tick();
  assert.deepEqual([next.problem,next.db.jobs.length],[null,1]);
  const lock=path.join(dir,'x.lock'), pid=await other(t);
  const hold=(owner,folder)=>{
    if (folder) fs.mkdirSync(lock);
    if (owner!==undefined) fs.writeFileSync(folder?path.join(lock,'owner'):lock,owner);
  };
  for (const folder of [true,false]) {
    hold(JSON.stringify({pid,token}),folder);
    assert.throws(()=>withFileLock(lock,()=>{}),/busy/);
    fs.rmSync(lock,{recursive:true});
    // Left by a process that is gone, or damaged by a power loss.
    for (const owner of [JSON.stringify({pid:99999999,token}),'{"pid":','']) {
      hold(owner,folder);
      assert.equal(withFileLock(lock,()=>'ok'),'ok',owner);
    }
  }
  // macOS keeps attributes in extra files on exFAT, so a folder without an owner may not be empty.
  for (const extra of [false,true]) {
    hold(undefined,true);
    if (extra) fs.writeFileSync(path.join(lock,'._owner'),'x');
    assert.equal(withFileLock(lock,()=>'ok'),'ok');
  }
  assert.deepEqual(fs.readdirSync(dir).filter(name=>name.startsWith('x.lock')),[]);
});

test('acknowledging a group and undoing it wait for another writer and keep its changes',async t=>{
  const root=temp(t);
  for (const d of ['src','public']) fs.cpSync(fileURLToPath(new URL('../'+d,import.meta.url)),path.join(root,d),{recursive:true});
  const store=await import(path.join(root,'src/store.mjs'));
  const {acknowledgeResults,undoResults}=await import(path.join(root,'src/review-batch.mjs'));
  const file=path.join(root,'data/store.json'), pid=await other(t);
  const tasks=[{id:'a',agent:'Claude',reviewKey:'k'}], pick={rootId:'a',keys:['k']};
  store.updateTaskMeta('b',{note:'kept'});
  const lock=()=>fs.writeFileSync(file+'.lock',JSON.stringify({pid,token}));
  lock();assert.throws(()=>acknowledgeResults(tasks,pick),/busy/);fs.unlinkSync(file+'.lock');
  const {batch,count}=acknowledgeResults(tasks,pick);
  assert.equal(count,1);
  lock();assert.throws(()=>undoResults(batch),/busy/);fs.unlinkSync(file+'.lock');
  store.updateTaskMeta('a',{note:'later'});
  assert.equal(undoResults(batch).count,1);
  const meta=store.loadStore().taskMeta;
  assert.deepEqual([meta.a.note,meta.a.reviewAck,meta.b.note],['later',undefined,'kept']);
  acknowledgeResults(tasks,pick);
  assert.ok(store.updateTaskMeta('a',{note:'again'}).reviewAck);
  assert.equal(store.updateTaskMeta('a',{statusOverride:'attention'}).reviewAck,undefined);
});

test('a model choice that is no longer valid fails before a checkout and keeps the schedule',async t=>{
  let trees=0;
  const {s,tick}=setup(t,{worktree:()=>{trees++;}});
  s.open();await s.edit('create',null,{...job,agent:'Claude',mode:'edit',reasoningEffort:'high'});
  modelCatalog.entries.set('Claude',{result:{status:'ok',models:[{value:'a',efforts:['low']}],defaultEfforts:['low']}});
  t.after(()=>modelCatalog.entries.delete('Claude'));
  await tick(base+minute);
  assert.deepEqual([s.db.runs[0].reason,trees,s.db.jobs[0].enabled],['invalid',0,true]);
});

test('the shared snapshot keeps status details but not the content of a scheduled Task',()=>{
  const shown=publicTask({id:'claude:1',scheduleRunId:'r',title:'Name',startedHere:true,interactive:true,externalActive:false,statusBasis:'estimate',cliVersion:'2.0.0',
    fullSummary:'PRIVATE',lastUserPrompt:'PRIVATE',logs:['PRIVATE'],liveRun:{status:'running',prompt:'PRIVATE',answered:['PRIVATE']}});
  assert.deepEqual([shown.startedHere,shown.interactive,shown.externalActive,shown.statusBasis,shown.cliVersion],[true,true,false,'estimate','2.0.0']);
  assert.doesNotMatch(JSON.stringify(shown),/PRIVATE/);
});

test('a scheduled Task keeps its place in a group without showing what its agents wrote',()=>{
  const worker={id:'worker:1',parentId:'claude:1',title:'PRIVATE',status:'attention',actionType:'review',updatedAt:5,
    reviewKey:'w',actionHighlight:'PRIVATE',lastUserPrompt:'PRIVATE',progress:{currentStep:'PRIVATE'}};
  const task={id:'claude:1',agent:'Claude',scheduleRunId:'r',title:'Name',reviewKey:'t',
    workers:[{...worker,workers:[{...worker,id:'worker:2',parentId:'worker:1',actionType:'decision',reviewKey:undefined}]}]};
  const shown=publicTask(task), [first]=shown.workers, [nested]=first.workers;
  assert.deepEqual([shown.reviewKey,first.reviewKey,first.title,nested.parentId,nested.actionType],['t','w','Claude','worker:1','decision']);
  assert.doesNotMatch(JSON.stringify(shown),/PRIVATE/);
  assert.equal(publicTask(task,true).workers,undefined);
});

test('a scheduled result shown without its transcript can be acknowledged as a result',()=>{
  const now=Date.now(), run={id:'r',taskId:'claude:1',name:'Name',agent:'Claude',cwd:'/a',branch:'main',claimed:now-9,end:now,status:'done'};
  const scheduler={db:{runs:[run]},results:new Map([['r',{status:'done',scheduleRunId:'r',lastMessage:'report'}]])};
  const show=taskMeta=>{
    const tasks=[], store={taskMeta,settings:{}};
    attachScheduledTasks(scheduler,tasks,store,()=>false);markResults(tasks,store);
    return tasks[0];
  };
  const key=show({}).reviewKey;
  assert.ok(key);
  assert.equal(show({'claude:1':{reviewAck:{key,batch:'b'}}}).status,'done');
});

test('a schedule cut off by its own limits asks for a look, also without its transcript',()=>{
  const now=Date.now();
  const show=(reason,meta={})=>{
    const run={id:'r',taskId:'claude:1',name:'Name',agent:'Claude',cwd:'/a',branch:'main',claimed:now-9,end:now,status:'stopped',reason};
    const scheduler={db:{runs:[run]},results:new Map([['r',{status:'stopped',scheduleRunId:'r'}]])}, tasks=[];
    attachScheduledTasks(scheduler,tasks,{taskMeta:{'claude:1':meta},settings:{}},()=>false);
    const task=publicTask(tasks[0]);
    return [task.status,task.actionType,task.scheduleReason];
  };
  for (const reason of ['timeout','expired']) {
    assert.deepEqual(show(reason),['attention','blocked',reason]);
    assert.equal(show(reason,{acknowledgedAt:now})[0],'done');
  }
  assert.deepEqual([show('user')[0],show('user')[2]],['done',null]);
});

test('how a run ended stays known after a restart, and its session can be continued',async t=>{
  const {s,make,calls,tick,set}=setup(t);
  s.open();await s.edit('create',null,job);
  await tick(base+minute);
  const id=s.db.runs[0].taskId;
  assert.equal(s.ended(id),null);
  assert.equal(s.protectedTask({id}),true);
  set(base+2*minute);
  calls[0].cb.onComplete({status:'error',error:'gone'});
  assert.equal(s.db.runs[0].status,'unknown');
  assert.deepEqual(s.ended(id),{status:'error',endedAt:base+2*minute,error:'gone',cutOff:null});
  assert.equal(s.protectedTask({id}),false);
  assert.equal(s.protectedTask({id},true),true);
  s.store.close();
  const next=make();next.open();
  assert.deepEqual(next.ended(id),{status:'error',endedAt:base+2*minute,error:undefined,cutOff:null});
  next.control(next.db.runs[0].id,'check',{});
  assert.equal(next.ended(id).status,'stopped');
  Object.assign(next.db.runs[0],{checked:undefined,reason:'restart'});
  assert.equal(next.ended(id).status,'unknown');
  Object.assign(next.db.runs[0],{status:'stopped',reason:'timeout'});
  assert.deepEqual([next.ended(id).status,next.ended(id).cutOff],['stopped','timeout']);
  next.db.runs[0].reason='user';
  assert.equal(next.ended(id).cutOff,null);
});

test('a waiting server takes over after the owner stops',async t=>{
  const {s,make,calls,set}=setup(t);
  s.open();await s.edit('create',null,job);
  const next=make();next.open();
  assert.equal(next.problem,'locked');
  await s.close();
  set(base+minute);next.tick();for(let i=0;i<4;i++)await flush();
  assert.equal(next.problem,null);
  assert.equal(calls.length,1);
});

test('an unreadable store.json only holds new runs and then resumes by itself',async t=>{
  const {s,calls,tick}=setup(t);
  s.open();await s.edit('create',null,job);await s.edit('create',null,{...job,cwd:'/b',time:'09:01'});
  await tick(base+minute);
  s.hold(true);await tick(base+2*minute);
  assert.equal(s.problem,'storage');
  assert.equal(calls.length,1);
  assert.equal(s.db.runs.find(r=>r.cwd==='/project').status,'running');
  s.hold(false);await tick(base+2*minute+15000);
  assert.equal(calls.length,2);
  // Limits still apply while held.
  s.hold(true);await tick(base+40*minute);
  assert.ok(s.db.runs.every(r=>r.reason==='timeout'));
});

test('a lost or damaged archive month neither stops scheduling nor hides other history',async t=>{
  const {s,tick,calls,dir}=setup(t);
  s.open();await s.edit('create',null,job);
  await tick(base+minute);calls[0].cb.onComplete({status:'done'});
  s.store.compact(base+40*day);
  const file=path.join(dir,'schedule-runs-2027-01.json');
  await tick(base+day+minute);
  for (const damage of [()=>fs.unlinkSync(file),()=>fs.writeFileSync(file,'bad')]) {
    damage();
    const history=await scheduleApi(s,'GET',new URL('http://localhost/api/schedules/history?offset=0'));
    assert.equal(history.rows.length,1);
    assert.equal(s.live.size,1);
    assert.equal(s.problem,null);
  }
  calls[1].cb.onComplete({status:'done'});
  s.store.compact(base+40*day);
  assert.equal(JSON.parse(fs.readFileSync(file)).length,1);
  assert.ok(fs.readdirSync(dir).some(f=>f.includes('.corrupt-')));
});

test('a clock that jumped ahead does not postpone schedules after it is corrected',async t=>{
  const {s,tick,calls}=setup(t);
  s.open();await s.edit('create',null,job);
  await tick(base+3650*day);
  await tick(base);
  assert.equal(s.db.jobs[0].nextAt,base+minute);
  const added=await s.edit('create',null,{...job,cwd:'/b'});
  assert.equal(added.nextAt,base+minute);
  await tick(base+minute);
  assert.equal(calls.length,2);
  // A small rollback still never repeats a run.
  await tick(base-3600000);await tick(base+minute);
  assert.equal(calls.length,2);
});

test('one invalid schedule is paused with a record and can be deleted',async t=>{
  const {s,make,dir}=setup(t);
  s.open();await s.edit('create',null,job);await s.edit('create',null,{...job,cwd:'/b'});await s.close();
  const file=path.join(dir,'schedules.json'), db=JSON.parse(fs.readFileSync(file));
  Object.assign(db.jobs[1],{reasoningEffort:'"',zone:'Gone/Zone'});
  fs.writeFileSync(file,JSON.stringify(db));
  const next=make();next.open();
  assert.equal(next.problem,null);
  const [good,bad]=next.db.jobs;
  assert.equal(good.enabled,true);
  assert.equal(bad.enabled,false);
  assert.deepEqual([next.db.runs[0].reason,next.db.runs[0].zone],['invalid','UTC']);
  await next.edit('delete',bad.id,{version:bad.version});
  assert.equal(next.db.jobs.length,1);
});

test('an edit run that is late before its checkout does not pause the schedule',async t=>{
  const {s,tick}=setup(t,{worktree:(j,r,guard)=>guard()});
  s.open();await s.edit('create',null,{...job,agent:'Claude',mode:'edit'});
  await tick(base+minute+50000);
  const r=s.db.runs[0];
  assert.deepEqual([r.status,r.reason,r.cwd,r.workBranch],['failed','late','/project',undefined]);
  assert.equal(s.db.jobs[0].enabled,true);
});

test('unused Git filters are switched off and used ones are refused before activation',async t=>{
  const repo=path.join(temp(t),'repo');fs.mkdirSync(repo);
  const git=(...a)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.invalid',...a],{cwd:repo,encoding:'utf8'});
  git('init','-q','-b','main');fs.writeFileSync(path.join(repo,'a.txt'),'x');git('add','.');git('commit','-qm','one');
  const marker=path.join(repo,'..','ran');
  git('config','filter.lfs.smudge','touch '+marker+'; cat');git('config','filter.lfs.required','true');
  const first=await project(repo);
  const off=await editable(repo,first.head);
  assert.ok(off.includes('filter.lfs.smudge='));

  const home=process.env.HOME;
  process.env.HOME=path.dirname(repo);
  t.after(()=>{process.env.HOME=home;});
  const id='22222222-2222-4222-8222-222222222222';
  await worktree(first,{id,commit:first.head},()=>{});
  assert.equal(fs.readFileSync(path.join(treePlan(id).cwd,'a.txt'),'utf8'),'x');
  assert.ok(!fs.existsSync(marker));

  fs.mkdirSync(path.join(repo,'sub'));
  fs.writeFileSync(path.join(repo,'sub','.gitattributes'),'*.bin filter=lfs\n');
  git('add','.');git('commit','-qm','two');
  await assert.rejects(async()=>editable(repo,(await project(repo)).head),/filter/);
  const {s}=setup(t,{editable:async()=>{throw Object.assign(new Error('filter'),{statusCode:409});}});
  s.open();
  await assert.rejects(s.edit('create',null,{...job,agent:'Claude',mode:'edit'}),/filter/);
  await s.edit('create',null,{...job,agent:'Claude',mode:'edit',enabled:false});
});

const fakeClaude=`#!${process.execPath}
const fs=require('fs'),path=require('path'),a=process.argv.slice(2);
const print=s=>{console.log(s);process.exit();};
if(a[0]==='--version')print('2.1.351');
if(a[0]==='--help')print('--safe-mode --restricted --strict-mcp-config --tools --permission-prompt-tool manual --input-format');
if(a[0]==='auth')print('{"loggedIn":true}');
const session_id=a[a.indexOf('--session-id')+1],out=o=>console.log(JSON.stringify(o));
require('readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);
  if(m.type==='control_request'){const s=m.request.subtype;
    const response=s==='initialize'?{current_permission_mode:'default',claude_code_version:'2.1.351'}:
      s==='get_settings'?{effective:{disableAllHooks:true,permissions:{ask:['Edit','Write']}}}:{mcpServers:[]};
    out({type:'control_response',response:{subtype:'success',request_id:m.request_id,response}});}
  if(m.type==='user')out({type:'system',subtype:'init',session_id,tools:['Read','Write'],mcp_servers:[],permissionMode:'default'});
  if(m.type==='user')out({type:'control_request',request_id:'w',request:{subtype:'can_use_tool',tool_name:'Write',
    input:{file_path:path.join(process.cwd(),'new.txt'),content:'new'}}});
  if(m.type==='control_response'){const r=m.response.response;
    if(r.behavior==='allow')fs.writeFileSync(r.updatedInput.file_path,'new');
    out({type:'result',subtype:'success',is_error:false,result:'ok',session_id});}
});`;
test('the server guards schedule requests and scheduled approvals',{skip:process.platform!=='darwin'},async t=>{
  // Registered before the folder's own cleanup: a running server would write into it meanwhile.
  let server;
  t.after(()=>server && stop());
  const home=temp(t), app=path.join(home,'app'), bin=path.join(home,'bin'), repo=path.join(home,'repo');
  for (const d of ['src','public']) fs.cpSync(fileURLToPath(new URL('../'+d,import.meta.url)),path.join(app,d),{recursive:true});
  fs.writeFileSync(path.join(app,'package.json'),'{"type":"module"}');
  fs.mkdirSync(path.join(app,'data'));fs.mkdirSync(bin);fs.mkdirSync(repo);
  fs.writeFileSync(path.join(app,'data/store.json'),JSON.stringify({settings:{notifyMacOS:false}}));
  fs.writeFileSync(path.join(bin,'claude'),fakeClaude,{mode:0o755});
  const git=(...a)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.invalid',...a],{cwd:repo});
  git('init','-q','-b','main');fs.writeFileSync(path.join(repo,'a.txt'),'x');git('add','.');git('commit','-qm','one');
  const probe=http.createServer();
  await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const {port}=probe.address();
  await new Promise(resolve=>probe.close(resolve));
  const stop=()=>new Promise(resolve=>{if(server.exitCode!==null)return resolve();server.once('close',resolve);server.kill();});
  const start=()=>new Promise((resolve,reject)=>{
    const env={...process.env,HOME:home,PORT:String(port),PATH:bin+path.delimiter+process.env.PATH,AGENTCLEF_NOTIFY:'off'};
    for (const key of ['CODEX_HOME','CLAUDE_HOME','CLAUDE_CONFIG_DIR']) delete env[key];
    server=spawn(process.execPath,['src/server.mjs'],{cwd:app,env});
    server.stdout.on('data',b=>{if(String(b).includes('running at'))resolve();});
    server.once('close',()=>reject(new Error('server closed')));
  });
  const call=(method,url,body,headers={})=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,method,path:url,headers:{host:'localhost:'+port,
      ...(method==='GET'?{}:{origin:'http://localhost:'+port,'content-type':'application/json'}),...headers}},res=>{
      let text='';res.on('data',b=>{text+=b;}).on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));});
    req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
  });
  const until=async check=>{for(let i=0;i<150;i++){const v=await check();if(v)return v;await sleep(100);}assert.fail('timeout');};

  await start();
  const input={...job,agent:'Claude',mode:'edit',cwd:repo};
  for (const headers of [{origin:'http://evil.example'},{origin:''},{host:'evil.example'},{'content-type':'text/plain'}]) {
    assert.equal((await call('POST','/api/schedules',input,headers)).status,403,JSON.stringify(headers));
  }
  assert.equal((await call('GET','/api/schedules',undefined,{host:'evil.example'})).status,403);
  assert.equal((await call('POST','/api/schedules',{...input,model:'--dangerously-skip-permissions'})).status,409);
  assert.equal((await call('POST','/api/schedules',input)).status,200);

  // Make the saved schedule due now instead of waiting for its time.
  await stop();
  const file=path.join(app,'data/schedules.json'), db=JSON.parse(fs.readFileSync(file));
  db.jobs[0].nextAt=Date.now();fs.writeFileSync(file,JSON.stringify(db));
  await start();
  const history=async()=>(await call('GET','/api/schedules/history?offset=0')).body.rows;
  const run=await until(async()=>(await history()).find(r=>r.status==='approval'));
  const task='/api/tasks/'+encodeURIComponent(run.taskId);
  const detail=await until(async()=>{await call('GET','/api/state');const d=await call('GET',task+'/detail');return d.body.liveRun?.approval && d;});
  const {token}=detail.body.liveRun.approval;
  assert.doesNotMatch(JSON.stringify((await call('GET','/api/state')).body),/PRIVATE/);
  assert.equal((await call('POST',task+'/approval',{token,allow:true})).status,409);
  assert.equal((await call('POST',task+'/stop',{})).status,409);
  assert.equal((await call('POST','/api/schedules/runs/'+run.id+'/approval',{token,allow:true})).status,200);
  const done=await until(async()=>(await history()).find(r=>r.end));
  assert.equal(done.status,'done');
  assert.ok(fs.existsSync(path.join(done.cwd,'new.txt')));
  assert.ok(!fs.existsSync(path.join(repo,'new.txt')));

  // Run now goes through the same guards, checkout and write approval.
  const saved=(await call('GET','/api/schedules')).body.jobs[0], now='/api/schedules/'+saved.id+'/run';
  assert.equal((await call('POST',now,{version:saved.version},{origin:'http://evil.example'})).status,403);
  assert.equal((await call('POST',now,{version:saved.version+1})).status,409);
  const {status,body}=await call('POST',now,{version:saved.version});
  assert.equal(status,200);
  assert.equal((await call('POST',now,{version:saved.version})).body.error,'occupied');
  const extra=await until(async()=>(await history()).find(r=>r.id===body.id && r.status==='approval'));
  assert.ok(extra.manual && extra.cwd!==done.cwd);
  assert.ok(!fs.existsSync(path.join(extra.cwd,'new.txt')));
  // No other Task starts in a folder a scheduled run works in, however its path is written.
  const link=path.join(home,'link');fs.symlinkSync(extra.cwd,link);
  for (const cwd of [extra.cwd,extra.cwd+'/',` ${extra.cwd} `,'~/'+path.relative(home,extra.cwd),link]) {
    const refused=await call('POST','/api/tasks/new',{agent:'Claude',prompt:'x',cwd});
    assert.deepEqual([refused.status,refused.body.error],[409,'예약 실행 중'],cwd);
  }
  // The same folder in other letters, where the disk treats them alike.
  const other=path.join(path.dirname(extra.cwd),path.basename(extra.cwd).toUpperCase());
  assert.notEqual(other,extra.cwd);
  if (fs.existsSync(other)) assert.equal((await call('POST','/api/tasks/new',{agent:'Claude',prompt:'x',cwd:other})).status,409);
  assert.equal((await call('POST','/api/tasks/new',{agent:'Claude',prompt:'x',cwd:path.join(home,'none')})).status,400);
  assert.equal((await call('POST','/api/tasks/new',{agent:'Claude',prompt:'x',cwd:{toString:1}})).status,400);
  // A chosen folder that is gone is missing, not taken for the one without the space.
  assert.equal((await call('POST','/api/tasks/new',{agent:'Claude',prompt:'x',cwd:extra.cwd+' ',exactCwd:true})).status,400);
  assert.equal((await call('POST','/api/schedules/runs/'+extra.id+'/stop',{})).status,200);
  assert.equal((await until(async()=>(await history()).find(r=>r.id===body.id && r.end))).status,'stopped');
  const after=(await call('GET','/api/schedules')).body.jobs[0];
  assert.deepEqual([after.enabled,after.nextAt],[saved.enabled,saved.nextAt]);

  // Without the settings the dashboard hides content, and so do the details.
  assert.equal((await call('GET',task+'/detail')).status,200);
  const store=path.join(app,'data/store.json');
  if (process.getuid()===0) return; // root can read every file
  fs.chmodSync(store,0);
  assert.equal((await call('GET','/api/state')).body.settings.readOnly,true);
  assert.equal((await call('GET',task+'/detail')).status,503);
  fs.chmodSync(store,0o600);
});

test('a waiting server never revives schedules from a file that disappeared',async t=>{
  const {s,make,calls,dir,set}=setup(t);
  s.open();
  const j=await s.edit('create',null,job);
  const standby=make();standby.open();
  await s.edit('delete',j.id,{version:j.version});await s.close();
  const file=path.join(dir,'schedules.json');
  fs.renameSync(file,path.join(dir,'backup.json'));
  set(base+minute);standby.tick();await flush();
  assert.equal(calls.length,0);
  assert.equal(standby.problem,'storage');
  await assert.rejects(standby.edit('create',null,job),/storage/);
  assert.ok(!fs.existsSync(file));
  // A first start has nothing to lose and begins empty.
  await standby.close();
  const fresh=make();fresh.open();
  assert.deepEqual([fresh.problem,fresh.db.jobs.length],[null,0]);
});

for (const far of [2,3,10,40]) test(`a run made while the clock was ${far} days ahead is not repeated`,async t=>{
  const {s,tick,calls}=setup(t);
  s.open();await s.edit('create',null,job);
  const days=[0,far,far-1,0,1,2,...[3,far-1,far,far+1].filter(n=>n>2)];
  for (const n of days) {
    const before=calls.length;
    await tick(base+n*day+minute);
    for (const c of calls.slice(before)) c.cb.onComplete({status:'done'});
  }
  const sent=s.db.runs.filter(r=>r.sent).map(r=>r.due);
  assert.equal(new Set(sent).size,sent.length);
  assert.ok(sent.includes(base+far*day+minute));
  // The days in between and after it still run.
  for (const n of [1,far+1]) assert.ok(sent.includes(base+n*day+minute),String(n));
});

test('waking up at a time that already ran does not repeat it',async t=>{
  const {s,tick,calls}=setup(t);
  s.open();await s.edit('create',null,job);
  for (const n of [0,3]) {await tick(base+n*day+minute);calls.at(-1).cb.onComplete({status:'done'});}
  await tick(base+2*minute);
  await tick(base+3*day+minute);
  assert.equal(calls.length,2);
  assert.equal(s.db.jobs[0].nextAt,base+4*day+minute);
});

test('the next time shown skips a date that already ran',async t=>{
  const {s,tick,calls}=setup(t);
  s.open();await s.edit('create',null,job);
  for (const n of [0,3,0,1,2]) {await tick(base+n*day+minute);calls.at(-1).cb.onComplete({status:'done'});}
  assert.equal(calls.length,4);
  assert.equal(s.db.jobs[0].nextAt,base+4*day+minute);
});

test('the daily limit holds after the clock was far ahead',async t=>{
  const {s,tick,calls}=setup(t);
  s.limit=1;s.open();
  await s.edit('create',null,job);await s.edit('create',null,{...job,cwd:'/b',time:'09:05'});
  await tick(base+minute);calls[0].cb.onComplete({status:'done'});
  await tick(base+40*day);await tick(base+2*minute);await tick(base+6*minute);
  assert.equal(calls.length,1);
  assert.equal(s.db.runs.find(r=>r.cwd==='/b' && r.due===base+6*minute).reason,'limit');
});

for (const text of ['[null]','[1]','[{}]','[{"id":"x"}]']) test('an archive with an invalid entry is set aside: '+text,async t=>{
  const {s,tick,calls,dir}=setup(t);
  s.open();await s.edit('create',null,job);
  await tick(base+minute);calls[0].cb.onComplete({status:'done'});
  const file=path.join(dir,'schedule-runs-2027-01.json');
  fs.writeFileSync(file,text);
  s.db.archives=['2027-01'];
  const history=()=>s.store.history({}).rows;
  assert.deepEqual(history().map(r=>r.due),[base+minute]);
  s.store.compact(base+40*day);
  assert.deepEqual(history().map(r=>r.due),[base+minute]);
  const kept=fs.readdirSync(dir).filter(f=>f.includes('.corrupt-'));
  assert.deepEqual(kept.map(f=>fs.readFileSync(path.join(dir,f),'utf8')),[text]);
  await tick(base+40*day+minute);
  assert.deepEqual([s.problem,calls.length],[null,2]);
});
