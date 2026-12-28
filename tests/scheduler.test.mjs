import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { nextTimes } from '../public/schedule-clock.js';
import { Scheduler, scheduleApi, publicTask, attachScheduledTasks } from '../src/scheduler.mjs';
import { ScheduleStore } from '../src/schedule-store.mjs';
import { checkCodexConfig, safeEdit } from '../src/schedule-policy.mjs';
import { codexTransport } from '../src/transports.mjs';

const day=86400000, base=Date.UTC(2027,0,1,8,59);
const job={name:'Morning',prompt:'PRIVATE',agent:'Codex',cwd:'/project',branch:'main',model:'',
  reasoningEffort:'',mode:'readonly',epicId:'',repeat:'daily',date:'',time:'09:00',weekday:1,monthday:1,zone:'UTC',enabled:true};
function setup(t,extra={}) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'봇 tests ')));
  const dir=path.join(home,'data');
  let now=base;
  const calls=[];
  const ops={project:cwd=>({cwd,root:cwd,branch:'main',identity:'1',head:'abc'}),
    capability:async()=>({available:true,edit:true}),slots:()=>5,limit:()=>5,
    verifyProject:()=>({head:'abc'}),launchPolicy:async()=>({version:'test',verify(){}}),editable:async()=>[],
    start:(params,cb)=>{
      const id='codex:'+cb.schedule.id;
      calls.push({params,cb,id});
      cb.onSessionBound(id);
      cb.schedule.beforeSend();
      cb.onUpdate({});
    },
    stop:(id,runId)=>calls.find(c=>c.cb.schedule.id===runId)?.cb.onComplete({status:'stopped'}),
    bind(){},...extra};
  const make=()=>new Scheduler({store:new ScheduleStore(dir,home),now:()=>now,ops});
  const s=make();s.open();
  t.after(()=>{clearInterval(s.timer);for(const c of s.live.values()){clearTimeout(c.timer);clearTimeout(c.approvalTimer);}
    fs.rmSync(home,{recursive:true,force:true});});
  return {s,make,calls,home,dir,set:v=>{now=v;},tick:async v=>{now=v;s.tick();await flush();}};
}
test('calendar skips nonexistent DST times and runs an overlapping minute only once',()=>{
  const times=(time,from)=>nextTimes({...job,zone:'America/New_York',time},Date.parse(from)).map(t=>new Date(t).toISOString().slice(0,16));
  assert.deepEqual(times('02:30','2027-03-13'),['2027-03-13T07:30','2027-03-15T06:30','2027-03-16T06:30']);
  assert.deepEqual(times('01:30','2027-11-06'),['2027-11-06T05:30','2027-11-07T05:30','2027-11-08T06:30']);
});
test('monthly dates, weekdays, custom timezone and one-time schedules use civil dates',()=>{
  assert.deepEqual(nextTimes({...job,repeat:'monthly',monthday:31},base).map(t=>new Date(t).getUTCMonth()),[0,2,4]);
  assert.equal(nextTimes({...job,repeat:'weekdays'},base)[1],base+3*day+60000);
  assert.equal(nextTimes({...job,repeat:'weekly',weekday:1},base)[0],base+3*day+60000);
  assert.deepEqual(nextTimes({...job,zone:'Asia/Tokyo',repeat:'once',date:'2027-01-02'},base),[Date.UTC(2027,0,2)]);
});
test('claim is durable before send, stops are scoped to the run, no replay after clock rollback',async t=>{
  const {s,tick,calls,dir}=setup(t);
  await s.edit('create',null,job);await tick(base+119999);
  const saved=JSON.parse(fs.readFileSync(path.join(dir,'schedules.json')));
  assert.equal(saved.runs[0].sent,base+119999);
  assert.equal(saved.runs[0].prompt,undefined);
  assert.equal(calls.length,1);
  const r=s.db.runs[0];
  s.control(r.id,'stop',{});
  assert.equal(r.status,'stopped');
  assert.throws(()=>s.control(r.id,'stop',{}));
  await tick(base);await tick(base+60000);
  assert.equal(calls.length,1);
});
test('sleep compacts missed days and a late once job deactivates',async t=>{
  const {s,tick,calls}=setup(t);
  await s.edit('create',null,job);
  await s.edit('create',null,{...job,repeat:'once',date:'2027-01-01'});
  await tick(base+120000+100*day);
  assert.equal(s.db.runs.find(r=>r.count>1).count,101);
  assert.equal(s.db.jobs[1].enabled,false);
  assert.equal(calls.length,0);
});
test('a full pool never evicts a manual session, edits cancel a queued occurrence',async t=>{
  const {s,tick,calls}=setup(t,{slots:()=>0});
  const j=await s.edit('create',null,job);
  await tick(base+60000);
  assert.equal(s.live.size,0);
  await s.edit('pause',j.id,{version:j.version});
  await tick(base+120000);
  assert.equal(calls.length,0);
  assert.equal(s.db.runs.length,0);
  await assert.rejects(s.edit('resume',j.id,{version:j.version}),/conflict/);
});
test('two concurrent runs maximum, one per Git root, deleting a schedule preserves its active run',async t=>{
  const {s,tick,calls}=setup(t);
  for(const cwd of ['/a','/a','/b','/c'])await s.edit('create',null,{...job,cwd});
  await tick(base+60000);
  assert.deepEqual(calls.map(c=>c.params.cwd),['/a','/b']);
  const j=s.db.jobs[0];
  await s.edit('delete',j.id,{version:j.version});
  assert.equal(s.live.size,2);
  await tick(base+120000);
  assert.equal(s.db.runs.filter(r=>r.reason==='busy').length,2);
  calls[0].cb.onComplete({status:'done'});
  assert.equal(s.db.runs.find(r=>r.jobId===j.id).status,'done');
});
test('a delayed CLI cannot send after stop or after the 60-second deadline',async t=>{
  for(const stop of [true,false]){
    let sender;
    const {s,tick,set}=setup(t,{start:(p,c)=>{sender=c;},stop:()=>sender.onComplete({status:'stopped'})});
    await s.edit('create',null,job);await tick(base+60000);
    if(stop)s.control(s.db.runs[0].id,'stop',{});
    else set(base+120000);
    assert.throws(()=>sender.schedule.beforeSend(),stop?/stopped/:/late/);
    assert.equal(s.db.runs[0].sent,undefined);
  }
});
test('expired approval is rejected synchronously after sleep and runtime is capped',async t=>{
  const {s,tick,calls,set}=setup(t);
  await s.edit('create',null,job);await tick(base+60000);
  const r=s.db.runs[0];
  calls[0].cb.onUpdate({approval:{token:'one'}});
  assert.throws(()=>s.control(r.id,'approval',{token:'old',allow:true}),/conflict/);
  set(r.approveBy);
  assert.throws(()=>s.control(r.id,'approval',{token:'one',allow:true}),/expired/);
  assert.equal(r.reason,'expired');
  await tick(base+day+60000);await tick(base+day+31*60000);
  assert.equal(s.db.runs[0].reason,'timeout');
});
test('single writer, crash recovery, unresolved repository hold and explicit acknowledgement',async t=>{
  const {s,make,tick,set}=setup(t);
  await s.edit('create',null,job);await tick(base+60000);
  const other=make();other.open();
  assert.equal(other.store.problem,'locked');
  await assert.rejects(other.edit('create',null,job),/locked/);
  s.store.close();
  const resumed=make();resumed.open();
  assert.equal(resumed.db.runs[0].status,'unknown');
  set(base+day+60000);resumed.tick();
  assert.equal(resumed.db.runs[0].reason,'unresolved');
  resumed.control(resumed.db.runs[1].id,'check',{});
  assert.ok(resumed.db.runs[1].checked);
  await resumed.close();
});
test('copied schedules are inactive and corrupted storage is not overwritten',async t=>{
  const {s,make,home,dir}=setup(t);
  await s.edit('create',null,job);await s.close();
  const file=path.join(dir,'schedules.json');
  fs.unlinkSync(path.join(home,'.agentclef','scheduler-install.json'));
  const moved=make();moved.open();
  const j=moved.db.jobs[0];assert.equal(j.enabled,false);
  await assert.rejects(moved.edit('resume',j.id,{version:j.version}),/moved/);
  await moved.close();fs.writeFileSync(file,'bad');
  const bad=make();bad.open();assert.equal(bad.store.problem,'storage');
  assert.equal(fs.readFileSync(file,'utf8'),'bad');await bad.close();
});
test('rollovers preserve paged history, daily budget and stale edits fail closed',async t=>{
  const {s,tick,calls}=setup(t);s.limit=1;
  await s.edit('create',null,job);await s.edit('create',null,{...job,cwd:'/b'});
  await tick(base+60000);calls[0].cb.onComplete({status:'done'});
  assert.equal(s.db.runs[0].reason,'limit');
  s.store.compact(base+40*day);
  assert.equal(s.db.runs.length,0);
  assert.equal(s.store.history({}).rows.length,2);
  await assert.rejects(s.edit('create',null,{...job,runId:'bad'}));
  await assert.rejects(s.edit('create',null,{...job,zone:'bad'}));
});
test('public state never exposes scheduled input, approval, tool details or raw transcript',async t=>{
  const {s,tick}=setup(t);
  await s.edit('create',null,job);await tick(base+60000);
  const raw={id:s.db.runs[0].taskId,title:'PRIVATE',summary:'PRIVATE',actionHighlight:'PRIVATE',logs:['PRIVATE'],
    liveRun:{prompt:'PRIVATE',approval:{detail:'PRIVATE',token:'PRIVATE'}}};
  attachScheduledTasks(s,[raw],{taskMeta:{}},()=>false);
  const list=await scheduleApi(s,'GET',new URL('http://localhost/api/schedules'));
  assert.doesNotMatch(JSON.stringify([publicTask(raw),list]),/PRIVATE/);
  assert.equal(publicTask(raw).title,job.name);
});
test('unsafe paths and incomplete Codex policy never reach execution',t=>{
  const {home}=setup(t);
  fs.symlinkSync(os.tmpdir(),path.join(home,'link'));
  assert.ok(!safeEdit(home,path.join(home,'link','file')));
  assert.ok(!safeEdit(home,path.join(home,'.git','config')));
  assert.ok(safeEdit(home,path.join(home,'file')));
  assert.throws(()=>checkCodexConfig({features:{hooks:true}}));
  const sent=[];
  const transport=codexTransport({write:m=>sent.push(m)});
  transport.init({schedule:{},cwd:home,permissionMode:'readonly',images:[]});
  transport.receive({id:1,result:{}});
  assert.throws(()=>transport.receive({id:2,result:{config:{}}}),/policy/);
  assert.ok(!sent.some(m=>m.method==='turn/start'));
});

test('a second server blocks removal of a readonly run under an alias or ancestor',async t=>{
  const {s,make,tick,home}=setup(t);
  const cwd=path.join(home,'child');
  fs.mkdirSync(cwd);
  fs.symlinkSync(cwd,path.join(home,'alias'),'dir');
  await s.edit('create',null,{...job,cwd});
  const other=make();other.open();
  await tick(base+60000);
  for (const dir of [home,cwd,path.join(home,'alias')]) {
    assert.equal(other.protectedTask({id:'old',cwd:dir},true),true);
  }
  assert.equal(other.protectedTask({id:'old',cwd:home+'-other'},true),false);
  const letters=path.join(home,'CHILD'); // the same folder on a disk that ignores case
  if (fs.existsSync(letters)) assert.equal(other.protectedTask({id:'old',cwd:letters},true),true);
  await other.close();
});

test('a stream disconnect without a final event keeps a repository on hold',async t=>{
  const {s,calls,tick}=setup(t);
  await s.edit('create',null,job);await tick(base+60000);
  calls[0].cb.onComplete({status:'failed'});
  assert.equal(s.db.runs[0].status,'unknown');
  await tick(base+day+60000);
  assert.equal(calls.length,1);
});

test('losing the disk lock while waiting for approval stops only scheduled work',async t=>{
  const {s,calls,tick}=setup(t);
  await s.edit('create',null,job);await tick(base+60000);
  fs.rmSync(s.store.lock,{recursive:true});
  calls[0].cb.onUpdate({approval:{token:'test'}});
  assert.equal(s.store.problem,'storage');
  assert.equal(s.db.runs[0].status,'unknown');
  assert.equal(s.live.size,0);
});

test('failed edit preparation pauses the original schedule before a second checkout',async t=>{
  let attempts=0;
  const {s,tick}=setup(t,{worktree(){attempts++;throw new Error('failed');}});
  await s.edit('create',null,{...job,agent:'Claude',mode:'edit'});
  await tick(base+60000);await tick(base+day+60000);
  assert.equal(attempts,1);
  assert.equal(s.db.jobs[0].enabled,false);
});

test('run now makes up for missed runs once and leaves the schedule as it was',async t=>{
  const {s,tick,calls,make}=setup(t);
  const j=await s.edit('create',null,job);
  await tick(base+3*day);
  const {version,nextAt,lastDue}=s.db.jobs[0];
  assert.equal(s.db.runs[0].count,3);
  const again=()=>s.edit('run',j.id,{version});
  const [first,second]=await Promise.allSettled([again(),again()]);
  await flush();
  assert.equal(first.status,'fulfilled');
  assert.match(second.reason.message,/occupied/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].params.prompt,'PRIVATE');
  assert.equal(calls[0].params.permissionMode,'readonly');
  const r=s.db.runs[0];
  assert.deepEqual([r.id,r.manual,r.status,r.due],[first.value.id,true,'running',base+3*day]);
  assert.deepEqual([s.db.jobs[0].version,s.db.jobs[0].nextAt,s.db.jobs[0].lastDue],[version,nextAt,lastDue]);
  assert.equal(s.db.jobs[0].last.id,r.id);
  assert.equal(s.used(base+3*day),1);
  calls[0].cb.onComplete({status:'done'});
  await tick(nextAt);
  assert.equal(calls.length,2,'the next time still runs');
  calls[1].cb.onComplete({status:'done'});
  s.store.close();
  const reopened=make();reopened.open();
  assert.equal(reopened.problem,null);
  assert.equal(reopened.db.runs.filter(x=>x.manual).length,1);
  await reopened.close();
});
test('run now works for paused and finished one-time schedules with their latest content',async t=>{
  const {s,tick,calls}=setup(t);
  const once=await s.edit('create',null,{...job,repeat:'once',date:'2027-01-01'});
  await tick(base+day);
  assert.equal(s.db.jobs[0].enabled,false);
  await assert.rejects(s.edit('run',once.id,{version:once.version}),/conflict/);
  const edited=await s.edit('update',once.id,{...job,repeat:'once',date:'2027-01-01',enabled:false,prompt:'NEW',version:s.db.jobs[0].version});
  await s.edit('run',once.id,{version:edited.version});await flush();
  assert.equal(calls[0].params.prompt,'NEW');
  assert.equal(s.db.jobs[0].enabled,false);
  assert.equal(s.db.jobs[0].nextAt,null);
});
test('run now obeys the limits of a scheduled run and leaves no record when refused',async t=>{
  let slots=5, verify=()=>({head:'abc'}), cap={available:true,edit:true}, filter=false;
  const {s,tick,calls}=setup(t,{slots:()=>slots,verifyProject:()=>verify(),capability:async()=>cap,
    editable:async()=>{if(filter)throw Object.assign(new Error('filter'),{statusCode:409});}});
  const j=await s.edit('create',null,{...job,agent:'Claude',mode:'edit',enabled:false});
  const refused=async reason=>{
    await assert.rejects(s.edit('run',j.id,{version:j.version}),new RegExp(reason));
    assert.equal(s.db.runs.length,0);
  };
  await assert.rejects(s.edit('run',j.id,{version:j.version,prompt:'x'}),/invalid/);
  slots=0;await refused('capacity');slots=5;
  s.limit=0;await refused('limit');s.limit=24;
  s.hold(true);await refused('storage');s.hold(false);
  cap={available:true,edit:false};await refused('unsupported');cap={available:true,edit:true};
  verify=()=>{throw Object.assign(new Error('changed'),{statusCode:409});};await refused('changed');
  verify=()=>({head:'abc'});
  filter=true;await refused('filter');filter=false;
  const {install}=s.db.jobs[0];
  s.db.jobs[0].install='other';await refused('moved');s.db.jobs[0].install=install;
  s.db.runs.push({id:'u',jobId:'x',due:base,status:'unknown',root:'/project'});
  await assert.rejects(s.edit('run',j.id,{version:j.version}),/unresolved/);
  assert.equal(calls.length,0);
  await tick(base+1000);
  assert.equal(calls.length,0);
});
test('run now checks again after its slow checks',async t=>{
  const start=async(input,during)=>{
    let open,held=true;
    const gate=new Promise(r=>{open=r;});
    const x=setup(t,{verifyProject:()=>{if(!held)return {head:'abc'};held=false;return gate;}});
    const j=await x.s.edit('create',null,input);
    const result=x.s.edit('run',j.id,{version:j.version}).then(()=>'started',e=>e.message);
    await flush();await during(x);
    open({head:'abc'});
    return {...x,result:await result};
  };
  // Its own time came, and then a one-time schedule finished, while the checks were running.
  const due=await start(job,x=>x.tick(base+60000));
  assert.deepEqual([due.result,due.calls.length],['occupied',1]);
  const once=await start({...job,repeat:'once',date:'2027-01-01'},async x=>{
    await x.tick(base+60000);x.calls[0].cb.onComplete({status:'done'});
  });
  assert.deepEqual([once.result,once.calls.length],['conflict',1]);
  const closing=await start(job,x=>{x.s.close();});
  assert.deepEqual([closing.result,closing.calls.length],['closing',0]);
});
test('run now refuses saved values that are no longer valid',async t=>{
  const {s,calls}=setup(t);
  const j=await s.edit('create',null,job);
  s.db.jobs[0].model='--bad';
  await assert.rejects(s.edit('run',j.id,{version:j.version}),/invalid/);
  assert.equal(calls.length,0);
});
test('run now at the very moment of a scheduled run does not replace it',async t=>{
  const {s,tick,set,calls}=setup(t);
  const j=await s.edit('create',null,job);
  set(base+60000);
  await s.edit('run',j.id,{version:j.version});await flush();
  calls[0].cb.onComplete({status:'done'});
  await tick(base+60000);
  assert.equal(calls.length,2);
});
test('the latest run stays the latest after the clock was set back',async t=>{
  const {s,tick,set,calls}=setup(t);
  const j=await s.edit('create',null,job);
  await tick(base+3*day);
  assert.equal(s.db.jobs[0].last.status,'skipped');
  set(base+30000);
  await s.edit('run',j.id,{version:s.db.jobs[0].version});await flush();
  calls[0].cb.onComplete({status:'done'});
  assert.deepEqual([s.db.jobs[0].last.id,s.db.jobs[0].last.status],[s.db.runs[0].id,'done']);
});
test('a failed run now does not pause a repeating edit schedule',async t=>{
  const {s}=setup(t,{worktree(){throw new Error('failed');}});
  const j=await s.edit('create',null,{...job,agent:'Claude',mode:'edit'});
  await s.edit('run',j.id,{version:j.version});await flush();
  assert.deepEqual([s.db.runs[0].status,s.db.jobs[0].enabled,s.db.jobs[0].nextAt],['failed',true,j.nextAt]);
});

test('Claude checks effective permissions and MCP before sending any prompt',async()=>{
  const {claudeTransport}=await import('../src/transports.mjs');
  for (const deny of ['allow','mcp','none']) {
    const writes=[];
    const transport=claudeTransport({write:m=>writes.push(m),bind(){}});
    const reply=response=>transport.receive({type:'control_response',response:{
      request_id:writes.at(-1).request_id,subtype:'success',response}});
    transport.init({schedule:{id:'run',policy:{version:'test'}},text:'private'});
    reply({current_permission_mode:'default',claude_code_version:'test'});
    const settings={effective:{disableAllHooks:true,permissions:{ask:['Write','Edit']}}};
    if (deny==='allow') {
      settings.effective.permissions.allow=['Write'];
      assert.throws(()=>reply(settings),/policy/);
    } else {
      reply(settings);
      if (deny==='mcp') assert.throws(()=>reply({mcpServers:[{}]}),/policy/);
      else reply({mcpServers:[]});
    }
    assert.equal(writes.some(m=>m.type==='user'),deny==='none');
  }
});

test('damaged metadata hides transcripts and titles even for an unclassified session',()=>{
  const task={id:'claude:id',agent:'Claude',title:'PRIVATE',summary:'PRIVATE',logs:['PRIVATE'],
    liveRun:{status:'running',lastMessage:'PRIVATE'},recentTurns:['PRIVATE']};
  assert.equal(publicTask(task),task);
  const safe=publicTask(task,true);
  assert.equal(safe.liveRun.status,'running');
  assert.doesNotMatch(JSON.stringify(safe),/PRIVATE/);
});

test('Codex sends a scheduled turn only after sandbox, MCP and network checks',()=>{
  const flags=['hooks','plugins','apps','multi_agent','multi_agent_v2','in_app_browser','shell_snapshot',
    'skill_mcp_dependency_install','remote_plugin','web_search_request','mcp_connection_sharing'];
  for (const mode of ['network','mcp','profile','ok']) {
    const writes=[];
    const transport=codexTransport({write:m=>writes.push(m),bind(){}});
    const reply=result=>transport.receive({id:writes.at(-1).id,result});
    transport.init({schedule:{},cwd:'/repo',text:'private',images:[],permissionMode:'readonly'});
    reply({});
    const config={features:Object.fromEntries(flags.map(f=>[f,false])),web_search:'disabled',
      mcp_servers:{external:{enabled:mode==='mcp'}}};
    if (mode==='mcp') assert.throws(()=>reply({config}),/policy/);
    else {
      reply({config});
      const thread={activePermissionProfile:{id:mode==='profile'?':read-only':'agentclef-scheduled'},thread:{id:'thread'},cwd:'/repo',approvalPolicy:'never',
        sandbox:{type:'readOnly',networkAccess:mode==='network'}};
      if (mode!=='ok') assert.throws(()=>reply(thread),/policy/);
      else reply(thread);
    }
    assert.equal(writes.some(m=>m.method==='turn/start'),mode==='ok');
    // Either field would replace the permission profile.
    assert.ok(writes.every(m=>!m.params?.sandbox && !m.params?.sandboxPolicy));
  }
});
