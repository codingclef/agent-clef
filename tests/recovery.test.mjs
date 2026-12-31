import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Recovery, continuation } from '../src/recovery.mjs';

const sleepSync=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
function temporary(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'clef 복구 '));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
function sample(t,agent='Claude',mode='readonly') {
  const cwd=temporary(t), file=path.join(cwd,'s.jsonl');
  const journal=new Recovery(path.join(cwd,'data'));
  const id=(agent==='Gemini'?'agy':agent.toLowerCase())+':s';
  const run={taskId:id,agent,startedAt:Date.now(),cwd,permissionMode:mode,status:'error'};
  const task={id,rawId:'s',cwd,agent,source:agent==='Gemini'?'agy':undefined,[Symbol.for('clef.transcript')]:file};
  const prompt='private command';
  const attempt=journal.begin(run,prompt,task,null,[]);
  attempt.beforeSend(2147483646);
  const append=obj=>fs.appendFileSync(file,JSON.stringify({timestamp:new Date().toISOString(),...obj})+'\n');
  append(agent==='Claude'?{type:'user',message:{content:prompt}}:agent==='Gemini'?{type:'USER_INPUT',content:prompt}:
    {type:'event_msg',payload:{type:'user_message',message:prompt}});
  const read=()=>{
    const copy={...task};
    journal.retryAfter=0;
    journal.attach([copy],{taskMeta:{}});
    return copy;
  };
  const request=()=>{const card=read();return journal.options(card,{...card.recovery,requestId:'test'});};
  return {journal,task,attempt,run,read,request,file,append};
}
for (const agent of ['Claude','Codex','Gemini']) {
  test(agent+' receipt after lost CLI: one durable claim, no prompt copy, no stale button',t=>{
    const {journal,task,attempt,run,read,request}=sample(t,agent);
    assert.equal(read().recovery,undefined);
    attempt.finish(run);
    assert.equal(read().recovery.ready,true);
    const opts=request();
    assert.equal(opts.prompt,continuation);
    assert.equal(opts.permissionMode,'readonly');
    const other=new Recovery(journal.dir);
    const next=other.begin(run,opts.prompt,task,opts.recovery,[]);
    assert.throws(()=>journal.begin(run,opts.prompt,task,opts.recovery,[]));
    assert.throws(()=>journal.begin(run,'manual',task,null,[]));
    assert.throws(()=>journal.guard(task.cwd,task.id));
    next.beforeSend(2147483646);
    next.finish(run);
    assert.equal(read().recovery.ready,false);
    assert.throws(()=>journal.begin(run,opts.prompt,task,opts.recovery,[]));
    for(const file of [journal.file,journal.file+'.bak']) assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private command|직전 작업/);
  });
}
test('manual stop, decline and terminal outcome never offer a resume',t=>{
  for (const why of ['stop','declined','terminal','done']) {
    const {attempt,run,read}=sample(t);
    if(why==='stop') attempt.stop();
    if(why==='declined') run.declined=true;
    if(why==='done') run.status='done';
    attempt.finish(run,why==='terminal' || why==='done');
    assert.equal(read().recovery,undefined);
  }
});
test('pending approval, detached tool, stale folder and unreadable history fail closed',t=>{
  for (const why of ['approval','tool','folder','tail','lost','unknown','cli']) {
    const {attempt,run,read,append,file,task}=sample(t);
    if(why==='approval') attempt.pending(true);
    if(why==='tool') append({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'deploy'}]}});
    if(why==='folder') task.cwd=os.tmpdir();
    if(why==='tail') fs.appendFileSync(file,'{"type":');
    if(why==='lost') fs.unlinkSync(file);
    if(why==='unknown') task.lastSettings={unknown:true};
    if(why==='cli') task.cli={status:'busy'};
    attempt.finish(run);
    assert.equal(read().recovery.ready,false,why);
  }
});
test('appended completion invalidates an already displayed button even during setup',t=>{
  const {attempt,run,request,task,journal,append,read}=sample(t,'Codex','workspace_auto');
  attempt.finish(run);
  const opts=request();
  assert.equal(opts.permissionMode,'default');
  const next=journal.begin({...run,permissionMode:opts.permissionMode},opts.prompt,task,opts.recovery,[]);
  append({type:'event_msg',payload:{type:'task_complete'}});
  assert.throws(()=>next.beforeSend(2147483646));
  next.finish(run);
  assert.equal(read().recovery,undefined);
});
test('corrupt or missing primary is never rebuilt from a pre-claim backup',t=>{
  const {attempt,run,task,journal,read}=sample(t);
  attempt.finish(run);
  const id=read().recovery.id;
  journal.dismiss(task.id,id);
  assert.equal(read().recovery,undefined);
  fs.writeFileSync(journal.file,'broken');
  const backup=fs.readFileSync(journal.file+'.bak');
  assert.throws(()=>journal.begin(run,'other',task,null,[]));
  assert.equal(fs.readFileSync(journal.file,'utf8'),'broken');
  fs.unlinkSync(journal.file);
  assert.throws(()=>journal.dismiss(task.id,id));
  assert.deepEqual(fs.readFileSync(journal.file+'.bak'),backup);
});

async function waitFor(fn) {
  for(let i=0;i<160;i++) {
    const result=await fn();
    if(result) return result;
    await sleep(50);
  }
  assert.fail('timed out');
}

// Both HTTP servers run real adapters with a local CLI double, no provider or personal history.
test('SIGKILL between delivery and completion, two servers race, repeated HTTP response loss',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'clef 재시작 '));
  fs.cpSync('src',path.join(dir,'src'),{recursive:true});
  fs.cpSync('public',path.join(dir,'public'),{recursive:true});
  const project=path.join(dir,'.claude/projects/p');
  fs.mkdirSync(project,{recursive:true});
  const transcript=path.join(project,'s.jsonl');
  const user=text=>({type:'user',uuid:'first',timestamp:new Date().toISOString(),cwd:dir,sessionId:'s',permissionMode:'default',message:{role:'user',content:text}});
  fs.writeFileSync(transcript,JSON.stringify(user('app'))+'\n'+JSON.stringify({...user(''),type:'assistant',uuid:'reply',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'finished'}]}})+'\n');
  fs.writeFileSync(path.join(dir,'claude'),'#!'+process.execPath+'\n'+`
    const fs=require('fs');
    if(process.argv[2]==='agents') {console.log(process.argv.includes('--help')?'Usage: claude agents --json list':'[]');process.exit(0)}
    if(!process.argv.includes('--resume'))process.exit(1);
    let text='';
    process.stdin.on('data',s=>text+=s).on('end',()=>{
      fs.appendFileSync('.claude/projects/p/s.jsonl',JSON.stringify({type:'user',uuid:String(process.pid),permissionMode:'default',sessionId:'s',cwd:process.cwd(),timestamp:new Date().toISOString(),message:{role:'user',content:text}})+'\\n');
      fs.appendFileSync('received',JSON.stringify({text,pid:process.pid})+'\\n');
      setTimeout(()=>process.exit(1),15000);
    });
  `,{mode:0o755});
  const servers=[];
  // Only whole lines: the CLI double may still be writing, and the file is empty right after it appears.
  const received=()=>fs.existsSync(path.join(dir,'received'))?fs.readFileSync(path.join(dir,'received'),'utf8').split('\n').slice(0,-1).map(JSON.parse):[];
  const kill=async child=>{if(child.exitCode===null&&!child.signalCode){child.kill('SIGKILL');await once(child,'exit');}};
  const stopCli=pid=>{try{process.kill(pid,'SIGKILL');}catch{}};
  t.after(async()=>{
    await Promise.all(servers.map(kill));
    for(const r of received().slice(1)) stopCli(r.pid);
    await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:4});
  });
  async function start() {
    const probe=net.createServer().listen(0,'127.0.0.1');
    await once(probe,'listening');
    const {port}=probe.address();probe.close();await once(probe,'close');
    const child=spawn(process.execPath,['src/server.mjs'],{cwd:dir,env:{HOME:dir,PATH:dir+':/usr/bin:/bin',PORT:String(port),AGENTCLEF_NOTIFY:'off',AGENTCLEF_RESIDENT_MAX:'0'}});
    servers.push(child);
    let output='';
    child.stdout.on('data',d=>output+=d);
    child.stderr.on('data',d=>output+=d);
    await waitFor(()=>{if(child.exitCode!==null)assert.fail(output);return output.includes('running at');});
    const origin='http://127.0.0.1:'+port;
    const card=async()=> (await (await fetch(origin+'/api/state')).json()).tasks.find(t=>t.id==='claude:s');
    const post=(action,body)=>fetch(origin+'/api/tasks/claude%3As/'+action,{method:'POST',headers:{origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {card,post,child};
  }
  const before=await start();
  assert.ok(await before.card());
  const sent=await before.post('prompt',{prompt:'do this'});
  assert.equal(sent.status,202,await sent.text());
  const cli=await waitFor(()=>received()[0]);
  await kill(before.child);
  const a=await start(), b=await start();
  const busy=await a.card();
  assert.equal(busy.recovery?.ready,false);
  assert.equal((await a.post('recover',{id:busy.recovery.id,dismiss:true})).status,409);
  const refused=await a.post('prompt',{prompt:'duplicate',force:true});
  assert.equal(refused.status,409);
  assert.match((await refused.json()).error,/^이전 실행이 아직 끝나지 않아/);
  assert.equal(received().length,1);
  stopCli(cli.pid);
  const ready=await waitFor(async()=>{const c=await a.card();return c.recovery?.ready && c;});
  assert.equal(ready.startedHere,false);
  assert.equal((await a.post('recover',{...ready.recovery,version:'outdated',requestId:'stale'})).status,409);
  const body={...ready.recovery,requestId:'a',prompt:'bad',force:true,permissionMode:'workspace_auto'};
  await b.card();
  const results=await Promise.all([a.post('recover',body),b.post('recover',{...body,requestId:'b'})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[202,409]);
  const winner=results[0].status===202?'a':'b';
  await waitFor(()=>received()[1]);
  assert.equal((await a.post('recover',{...body,requestId:winner})).status,200);
  assert.deepEqual(received().map(r=>r.text),['do this',continuation]);
});

test('a surviving CLI blocks dismissal, manual force and a second run in that folder',async t=>{
  const {journal,attempt,task,run,read}=sample(t);
  const orphan=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{detached:true,stdio:'ignore'});
  t.after(()=>orphan.kill());
  await once(orphan,'spawn');
  const id=journal.read()[0].id;
  attempt.finish(run);
  journal.update(id,{pid:orphan.pid});
  assert.equal(read().recovery.reason,'busy');
  assert.throws(()=>journal.dismiss(task.id,id));
  assert.throws(()=>journal.begin(run,'other',task,null,[]));
});
test('identical prompt sent later in another app cannot authorize this run',t=>{
  const {attempt,run,read,append}=sample(t);
  attempt.finish(run);
  append({type:'user',timestamp:new Date(Date.now()+100).toISOString(),uuid:'new',message:{content:'private command'}});
  assert.ok(!read().recovery?.ready);
});
test('a run that took more messages is never offered to resume, and closes once its end is recorded',t=>{
  for (const [agent,more,end] of [
    ['Claude',{type:'user',message:{content:'more'}},{type:'assistant',message:{stop_reason:'end_turn',content:[{type:'text',text:'ok'}]}}],
    ['Codex',{type:'event_msg',payload:{type:'user_message',message:'more'}},{type:'event_msg',payload:{type:'task_complete'}}],
    ['Gemini',{type:'USER_INPUT',content:'more'},{type:'PLANNER_RESPONSE',status:'DONE',content:'ok'}],
  ]) {
    const {attempt,run,read,append}=sample(t,agent);
    attempt.steered(true);
    append(more);
    attempt.finish(run);
    assert.equal(read().recovery?.ready,false,agent);
    append(end);
    assert.equal(read().recovery,undefined,agent);
  }
});
test('a message that did not arrive leaves the run resumable, and a later instruction closes a run that took one',t=>{
  const back=sample(t,'Codex');
  back.attempt.steered(true);
  back.attempt.steered(false);
  back.attempt.finish(back.run);
  assert.equal(back.read().recovery.ready,true);
  const {attempt,run,read,append}=sample(t);
  attempt.steered(true);
  attempt.finish(run);
  append({type:'user',timestamp:new Date(Date.now()+100).toISOString(),uuid:'new',message:{content:'something else'}});
  assert.equal(read().recovery,undefined);
});
test('unknown formats and commands are not eligible even if the runner is gone',t=>{
  for (const example of ['suspect','unreadable','command','unknown','aborted']) {
    const {task,attempt,run,read,append}=sample(t,'Codex');
    if(example==='suspect') task.statusBasis='suspect';
    if(example==='unreadable') task.actionType='unreadable';
    if(example==='command') append({type:'event_msg',payload:{type:'item_completed',item:{type:'CommandExecution'}}});
    if(example==='unknown') append({type:'event_msg',payload:{type:'future_tool'}});
    if(example==='aborted') append({type:'event_msg',payload:{type:'turn_aborted',reason:'unknown'}});
    attempt.finish(run);
    assert.equal(read().recovery?.ready,false,example);
  }
});
test('manual follow-up after a completed schedule can recover and dismissal survives reload',t=>{
  const {task,journal,attempt,run,read}=sample(t);
  task.scheduleRunId='old';
  attempt.finish(run);
  const c=read();
  assert.ok(c.recovery?.ready);
  journal.dismiss(task.id,c.recovery.id);
  assert.equal(read().recoveryDismissed,true);
});
test('dismissal is visible on the same task',t=>{
  const {task,journal,attempt,run,read}=sample(t);
  attempt.finish(run);
  journal.dismiss(task.id,read().recovery.id);
  assert.equal(read().recoveryDismissed,true);
});
test('a rejected agy launch preserves the original state',async t=>{
  const dir=temporary(t);
  fs.cpSync('src',path.join(dir,'src'),{recursive:true});
  const {pathToFileURL}=await import('node:url');
  const {startFollowUp}=await import(pathToFileURL(path.join(dir,'src/runner.mjs')));
  const {loadStore,bindLocalTask}=await import(pathToFileURL(path.join(dir,'src/store.mjs')));
  const task={id:'agy:s',agent:'Gemini',source:'agy',rawId:'s',cwd:fs.realpathSync(dir)};
  bindLocalTask(task.id,{agy:{cwd:task.cwd,state:'done',time:1}});
  const journal={begin(){throw new Error('busy');}};
  assert.throws(()=>startFollowUp(task,'again',{journal,agy:{file:'no'} }),/busy/);
  assert.equal(loadStore().taskMeta[task.id].agy.state,'done');
});
test('server process ID reused across boots does not keep the old lock',t=>{
  const {journal,read}=sample(t);
  const r=journal.read()[0];
  journal.update(r.id,{owner:{...r.owner,token:'previous instance',started:'old boot'}});
  assert.ok(read().recovery?.ready);
});

test('on reboot the same text after an intervening completed turn is not a receipt',t=>{
  const {journal,task,read,append}=sample(t);
  const row=journal.read()[0];
  journal.update(row.id,{owner:{...row.owner,started:'previous boot'}});
  append({type:'assistant',message:{stop_reason:'end_turn'}});
  append({type:'user',message:{content:'private command'},uuid:'new'});
  task.externalActive=true;
  const current=read();
  assert.equal(current.externalActive,true);
  assert.equal(current.recovery,undefined);
});

test('unbound or missing sessions stay visible without enabling send; archive is respected',t=>{
  const {attempt,run,journal,task}=sample(t);
  attempt.finish(run);
  const tasks=[];
  journal.attach(tasks,{taskMeta:{}});
  assert.equal(tasks[0].recovery.ready,false);
  assert.equal(tasks[0].recoveryOnly,true);
  const hidden=[];
  journal.attach(hidden,{taskMeta:{[task.id]:{archived:true}}});
  assert.equal(hidden.length,0);
  const scheduled=[task];
  journal.attach(scheduled,{taskMeta:{}},()=>true);
  assert.equal(task.recovery,undefined);
});

test('the page checks a held task without sending and never includes prompt or permissions in resume',async t=>{
  const {openPage}=await import('./helpers/page.mjs');
  const task={id:'claude:a',rawId:'a',agent:'Claude',title:'work',repo:'shop',branch:'main',cwd:'/work',
    status:'attention',actionType:'blocked',logs:[],recentTurns:[],prLinks:[],updatedAt:Date.now(),createdAt:Date.now(),
    recovery:{id:'r',version:'v',ready:true,reason:'lost'}};
  const held={...task,id:'claude:b',rawId:'b',recovery:{id:'b',ready:false,reason:'tools'}};
  const page=await openPage(t,{snapshot:{tasks:[task,held],epics:[],settings:{},knownRepos:[],adapters:{},setup:{missing:[]}}});
  assert.match(page.text('#board-root'),/재개 필요/);
  await page.click('[data-recover="check"]');
  assert.equal(page.sent('POST','/recover').length,0);
  await page.click('[data-recover="resume"]');
  const sends=page.sent('POST','/recover');
  assert.equal(sends.length,1);
  assert.deepEqual(Object.keys(sends[0].body).sort(),['dismiss','id','requestId','version']);
  assert.equal(sends[0].body.id,'r');
});

test('terminal network loss can be continued but quota and login failures are ordinary errors',t=>{
  for (const message of ['stream disconnected','quota reached','login required']) {
    const {attempt,run,read,append}=sample(t,'Codex');
    run.error=message;
    append({type:'event_msg',payload:{type:'error',message}});
    attempt.finish(run,true);
    assert.equal(Boolean(read().recovery?.ready),message==='stream disconnected');
  }
});
test('a failed write before sending leaves the original attempt available, duplicate write rejected',t=>{
  const {attempt,run,task,journal,request,read}=sample(t);
  attempt.finish(run);
  const opts=request();
  const next=journal.begin(run,opts.prompt,task,opts.recovery,[]);
  const backup=journal.file+'.bak';
  fs.renameSync(backup,backup+'.kept');
  fs.mkdirSync(backup);
  assert.throws(()=>next.beforeSend(2147483646));
  fs.rmdirSync(backup);
  next.finish(run);
  assert.equal(read().recovery.id,opts.recovery.id);
  const retry=journal.begin(run,opts.prompt,task,request().recovery,[]);
  retry.beforeSend(2147483646);
  assert.throws(()=>retry.beforeSend(2147483646));
});
test('Codex interruption: lost server resumes, unknown origin needs review, user stop stays closed',t=>{
  for (const [why,expected] of Object.entries({
    crash:'restart', shutdown:'restart', shutdownOnce:'restart', command:'tools',
    oneshot:'history', turn:'history', unidentified:'history',
    cli:null, stop:null, stopCrash:null, complete:null,
  })) {
    const {journal,attempt,run,task,read,file}=sample(t,'Codex');
    attempt.finish(run,true);
    const next=journal.begin(run,'write',task,null,[]);
    next.beforeSend(2147483646,!['oneshot','shutdownOnce'].includes(why));
    const append=(type,payload)=>fs.appendFileSync(file,JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n');
    append('event_msg',{type:'item_completed',turn_id:'t1',item:{type:'UserMessage',content:[{type:'text',text:'write'}]}});
    if(why==='command') {
      append('response_item',{type:'custom_tool_call',call_id:'c',name:'exec',input:'text(await tools.exec_command({cmd:"npm test"}))'});
      append('response_item',{type:'custom_tool_call_output',call_id:'c',output:'aborted by user after 5.6s'});
    }
    append('response_item',{type:'message',role:'developer',content:[{type:'input_text',text:'<turn_aborted>'}]});
    append('event_msg',{type:'turn_aborted',reason:'interrupted',
      ...(why!=='unidentified' && {turn_id:why==='turn'?'t2':'t1'})});
    if(why==='complete') append('event_msg',{type:'task_complete',turn_id:'t1'});
    if(why.startsWith('stop')) next.stop();
    if(why==='stop') next.finish({...run,status:'stopped',stoppedByUser:true},true);
    else if(why.startsWith('shutdown')) next.finish({...run,status:'stopped',stoppedByUser:true,shutdown:true});
    else if(why==='cli') next.finish(run);
    else {
      // The server was killed: its row has no ending and its process is gone.
      const db=JSON.parse(fs.readFileSync(journal.file,'utf8'));
      db.rows.at(-1).owner={pid:2147483646,token:'dead',started:'x'};
      db.check=createHash('sha256').update(JSON.stringify(db.rows)).digest('hex');
      fs.writeFileSync(journal.file,JSON.stringify(db));
    }
    const {recovery}=read();
    assert.equal(recovery?.reason ?? null,expected,why);
    assert.equal(Boolean(recovery?.ready),expected==='restart',why);
  }
});
test('a stop that recovery could not save is kept elsewhere and never resumed',t=>{
  for (const kept of ['same ID','temporary ID',false]) {
    const {journal,attempt,run,task,append}=sample(t,'Codex');
    attempt.finish(run,true);
    const taskMeta={};
    if(kept) journal.keepStop=(id,stoppedRun)=>{taskMeta[kept==='temporary ID'?'new:temp':id]={stoppedRun};};
    const next=journal.begin(run,'write',task,null,[]);
    next.beforeSend(2147483646,true);
    const {edit}=journal;
    journal.edit=()=>{throw Error('disk full');};
    next.stop();
    next.finish({...run,status:'stopped',stoppedByUser:true},true);
    journal.edit=edit;
    append({type:'event_msg',payload:{type:'item_completed',turn_id:'t1',item:{type:'UserMessage',content:[{type:'text',text:'write'}]}}});
    append({type:'event_msg',payload:{type:'turn_aborted',reason:'interrupted',turn_id:'t1'}});
    const db=JSON.parse(fs.readFileSync(journal.file,'utf8'));
    db.rows.at(-1).owner={pid:2147483646,token:'dead',started:'x'};
    db.check=createHash('sha256').update(JSON.stringify(db.rows)).digest('hex');
    fs.writeFileSync(journal.file,JSON.stringify(db));
    const card={...task};
    new Recovery(journal.dir).attach([card],{taskMeta});
    // The second case shows that only the kept stop tells it from a lost server.
    assert.equal(card.recovery?.ready,kept?undefined:true);
  }
});
test('Claude interruption written during a server shutdown is not a new user message',t=>{
  for (const [why,expected] of Object.entries({shutdown:'restart',tool:'tools',toolUnseen:'tools',text:null,error:null,late:null,prompt:null,stop:null})) {
    const {attempt,run,read,append}=sample(t);
    if(why==='tool') append({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'x',input:{command:'npm test'}}]}});
    if(why==='prompt') append({type:'user',message:{content:'typed elsewhere'}});
    append({type:'user',...(why==='late' && {timestamp:new Date(Date.now()+60000).toISOString()}),
      message:{content:[{type:'text',text:'[Request interrupted by user'+(why.startsWith('tool')?' for tool use]':']')},
        ...(why==='text'?[{type:'text',text:'do this instead'}]:[])]}});
    if(why==='stop') attempt.stop();
    attempt.finish({...run,status:'stopped',...(!['error','stop'].includes(why) && {shutdown:true})});
    const {recovery}=read();
    // Without a shutdown the marker may be a user's own, so it still ends the notice.
    assert.equal(recovery?.reason ?? null,expected,why);
  }
});
test('a dashboard task binds its real ID and server shutdown is distinct from a user stop',t=>{
  const {run,task,journal,attempt,read}=sample(t);
  attempt.finish(run,true);
  const fresh=journal.begin({...run,isNewTask:true,taskId:'new:temp'},'bound',null,null,[]);
  fresh.bind(task.id);
  fresh.beforeSend(2147483646);
  fs.writeFileSync(task[Symbol.for('clef.transcript')],JSON.stringify({type:'user',uuid:'id',timestamp:new Date().toISOString(),message:{content:'bound'}})+'\n');
  fresh.finish({...run,shutdown:true,stoppedByUser:true,status:'stopped'});
  assert.equal(read().recovery.reason,'restart');
  assert.equal(read().recovery.ready,true);
});

test('verified folder, branch and live guards must still match at send time',t=>{
  for(const change of ['branch','guard','folder']) {
    const {journal,run,attempt,task,request}=sample(t);
    attempt.finish(run);
    const opts=request();
    const next=journal.begin(run,opts.prompt,task,{...opts.recovery,check:()=>change!=='guard'},[]);
    if(change==='branch') {
      fs.mkdirSync(path.join(task.cwd,'.git'));
      fs.writeFileSync(path.join(task.cwd,'.git/HEAD'),'ref: refs/heads/new');
    }
    if(change==='folder') run.cwd=os.tmpdir();
    assert.throws(()=>next.beforeSend(2147483646));
  }
});

test('a subsession offers recovery in its own drawer, never on an internal subagent',async t=>{
  const {openPage}=await import('./helpers/page.mjs');
  const base={agent:'Claude',repo:'shop',branch:'main',cwd:'/work',logs:[],recentTurns:[],prLinks:[],updatedAt:Date.now(),createdAt:Date.now()};
  const root={...base,id:'claude:root',title:'root',status:'done',workers:[{id:'worker:a',title:'worker',status:'done'}]};
  const child={...base,id:'claude:child',rawId:'child',title:'child',parentId:root.id,status:'attention',actionType:'blocked',
    recovery:{id:'child-run',version:'v',ready:true,reason:'lost'}};
  const page=await openPage(t,{snapshot:{tasks:[root,child],epics:[],settings:{},knownRepos:[],adapters:{},setup:{missing:[]}}});
  assert.match(page.text('.family-toggle'),/하위 세션 1 · 하위 에이전트 1/);
  assert.match(page.text('.family-toggle'),/재개 필요 1/);
  await page.click('.family-toggle');
  assert.equal(page.$$('#board-root [data-recover]').length,0);
  await page.click('[data-child-id="claude:child"]');
  await page.click('#drawer-recovery [data-recover="resume"]');
  assert.equal(page.sent('POST','/recover')[0].body.id,'child-run');
});

const eventRow = (type,fields={}) => ({type:'event_msg',payload:{type,...fields}});
const cmdRow = (command,fields={},type='item_completed') => eventRow(type,{item:{type:'CommandExecution',command,...fields}});
const responseRow=(type,call_id,fields)=>({type:'response_item',payload:{type,call_id,...fields}});
const execRow=(id,cmd)=>responseRow('function_call',id,{name:'exec_command',arguments:JSON.stringify({cmd})});
const outputRow=(id,output)=>responseRow('function_call_output',id,{output});
const exitText='Chunk ID: a0\nWall time: 0.1 seconds\nProcess exited with code 0\nOriginal token count: 12\nOutput:\nok';

function recoverRows(t,rows) {
  const s=sample(t,'Codex');
  for (const row of rows) s.append(row);
  s.attempt.finish(s.run);
  return s;
}

test('completed CLI commands allow recovery, including a no-match search and shell argv',t=>{
  const rows=[
    eventRow('item_completed',{item:{type:'AgentMessage',phase:'commentary'}}),
    eventRow('raw_response_completed'),eventRow('item_completed',{item:{type:'Reasoning'}}),
    cmdRow('git status',{exit_code:0}),
    cmdRow(['/bin/zsh','-lc','git status -sb && git diff --stat | head -20'],{status:'completed',exit_code:0,id:'exec-1',process_id:'22'}),
    cmdRow(['git','diff','--','file name'],{exitCode:0}),
    cmdRow('rg -n "a|b" src',{status:'failed',exit_code:1}),
    cmdRow('npm test',{exit_code:0}),
    cmdRow('node --test tests/*.mjs',{exit_code:0}),
    cmdRow("sed -n '1,20p' file",{exit_code:0}),
    cmdRow('ls -la',{id:'l'},'item_started'),cmdRow('ls -la',{id:'l',exit_code:0}),
    eventRow('exec_command_begin',{call_id:'c',command:['cat','file']}),
    eventRow('exec_command_end',{call_id:'c',exit_code:0}),
  ];
  const s=recoverRows(t,rows);
  assert.ok(s.read().recovery.ready);
  assert.equal(s.request().prompt,continuation);
  const options=s.request();
  s.append(cmdRow('git push',{exit_code:0}));
  assert.throws(()=>s.journal.begin(s.run,options.prompt,s.task,options.recovery,[]));
  assert.equal(s.read().recovery.ready,false);
});

test('calls require matching output, parallel commands can finish in reverse order',t=>{
  const s=recoverRows(t,[execRow('a','git diff'),execRow('b','npm test'),outputRow('b',exitText)]);
  assert.equal(s.read().recovery.ready,false);
  s.append(outputRow('a',JSON.stringify({metadata:{exit_code:0},output:'ok'})));
  assert.equal(s.read().recovery.ready,true);
  s.append(outputRow('a',exitText));
  assert.equal(s.read().recovery.ready,false);
});

test('a completed native patch, file read and literal exec wrapper can all resume',t=>{
  const rows=[
    responseRow('custom_tool_call','p',{name:'apply_patch',input:'*** Begin Patch\n*** Update File: src/a\n@@\n-old\n+new\n*** End Patch'}),
    responseRow('custom_tool_call_output','p',{output:'Success. Updated the following files:\nM src/a'}),
    responseRow('function_call','r',{name:'read_file',arguments:'{"path":"src/a"}'}),
    outputRow('r','contents'),
    responseRow('custom_tool_call','e',{name:'exec',input:'text(await tools.exec_command({cmd:"git status"}))'}),
    cmdRow(['/bin/bash','-lc','git status'],{id:'exec-2',exit_code:0}),
    responseRow('custom_tool_call_output','e',{output:[{type:'input_text',text:'Script completed\nWall time: 1'}]}),
  ];
  assert.equal(recoverRows(t,rows).read().recovery.ready,true);
});

test('no command completion can settle a different, dangerous or ambiguous operation',async()=>{
  const {codexOperations}=await import('../src/recovery-commands.mjs');
  const ready=rows=>{
    const ops=codexOperations();
    return rows.every(o=>ops.accept(o.type,o.payload)) && !ops.pending();
  };
  for(const cmd of [
    'git status; git push','git status && rm file','cat file > out','cat $(deploy)','rg --pre=touch hi',
    'git diff --output=out','git branch new','git checkout main','git -c alias.x=foo x','git clean -f',
    'git reset --hard','git commit','git push','npm publish','npm run deploy','curl https://example.org',
    'npm test &','npm test || deploy','ls\nrm file','find . -delete','find . -exec touch {} +','sed -i s/a/b/ src/a',
    'bash -c "deploy"','source .env','eval cmd','cat <(cmd)','ls | tee a','git status | xargs rm',
    'node -e "fetch()"','python deploy.py','gh pr merge','aws s3 sync','stripe charges create',
    'git status `danger`','git status #','npm test -- --exec=deploy','cat a |','cat "unfinished',
    ['bash','-lc','git status','unexpected'],['git','push'],[],null,
  ]) assert.equal(ready([cmdRow(cmd,{exit_code:0})]),false,JSON.stringify(cmd));
  for(const fields of [{},{status:'completed'},{exit_code:'0'},{exit_code:0,status:'running'},
    {exit_code:0,status:'failed'},{exit_code:0,signal:9},{exit_code:0,exitCode:1},{exit_code:1},{exit_code:0,timed_out:true}]) {
    assert.equal(ready([cmdRow('git status',fields)]),false,JSON.stringify(fields));
  }
  const wrapper=responseRow('custom_tool_call','e',{name:'exec',input:'await tools.exec_command({cmd:"ls"})'});
  const closed=responseRow('custom_tool_call_output','e',{output:'Script completed\n'});
  for(const rows of [
    [cmdRow('rg a',{exit_code:2})],[cmdRow('npm test',{exit_code:1})],
    [cmdRow('git status',{id:'a'},'item_started'),cmdRow('git status',{id:'b',exit_code:0})],
    [cmdRow('ls',{id:'a'},'item_started'),cmdRow('pwd',{id:'a',exit_code:0})],
    [execRow('x','ls'),outputRow('y',exitText)],[outputRow('z',exitText)],
    [execRow('x','ls'),outputRow('x','Process running with session ID 15\nOutput:\n'+exitText)],
    [execRow('x','ls'),outputRow('x','user output\n'+exitText)],
    [execRow('x','ls'),outputRow('x',{session_id:'x',exit_code:0})],
    [execRow('x','ls'),execRow('x','ls'),outputRow('x',exitText)],
    [wrapper,closed],[wrapper,cmdRow('pwd',{exit_code:0}),closed],
    [wrapper,cmdRow('ls',{exit_code:0}),responseRow('custom_tool_call_output','e',{output:'Script running with cell ID 2'})],
    [responseRow('custom_tool_call','e',{name:'exec',input:'await tools.exec_command({cmd:"ls"});await tools.deploy()'}),cmdRow('ls',{exit_code:0}),closed],
    [responseRow('custom_tool_call','p',{name:'apply_patch',input:'*** Begin Patch\n*** Delete File: data\n*** End Patch'}),
      responseRow('custom_tool_call_output','p',{output:'Done!'})],
    [eventRow('item_completed',{item:{type:'AgentMessage',phase:'final_answer'}})],
    [eventRow('item_completed',{item:{type:'SubAgentActivity'}})],
  ]) assert.equal(ready(rows),false,JSON.stringify(rows));
});

test('only a matching empty poll and terminal output settle a long test session',t=>{
  const poll=(id,session_id,chars='')=>responseRow('function_call',id,{name:'write_stdin',arguments:JSON.stringify({session_id,chars})});
  const running='Chunk ID: f00\nWall time: 1 seconds\nProcess running with session ID 14\nOutput:\n';
  const start=[execRow('a','git status && npm test'),outputRow('a',running)];
  const s=recoverRows(t,start);
  assert.equal(s.read().recovery.ready,false);
  s.append(poll('poll1',14));
  s.append(outputRow('poll1',running));
  assert.equal(s.read().recovery.ready,false);
  s.append(poll('poll2',14));
  s.append(outputRow('poll2',exitText));
  assert.equal(s.read().recovery.ready,true);
  for (const entry of [poll('b',15),poll('b',14,'yes')]) {
    assert.equal(recoverRows(t,[...start,entry,outputRow('b',exitText)]).read().recovery.ready,false);
  }
});

test('Codex app event sequence with usage records and split output reaches the resume button',t=>{
  const s=recoverRows(t,[
    {type:'world_state',payload:{state:{}}},
    responseRow('custom_tool_call','a',{name:'exec',status:'completed',input:'text(await tools.exec_command({cmd:"git status -sb"}))'}),
    {type:'token_usage_record',payload:{turn_id:'turn',usage:{}}},
    cmdRow(['/bin/zsh','-lc','git status -sb'],{id:'exec-42',process_id:'900',status:'completed',exit_code:0}),
    responseRow('custom_tool_call_output','a',{output:[
      {type:'input_text',text:'Script completed\nWall time 0.1 seconds\nOutput:\n'},
      {type:'input_text',text:'{"session_id":null,"exit_code":0,"output":"## main"}'},
    ]}),
    eventRow('token_count'),
    responseRow('custom_tool_call','b',{name:'exec',input:"text((await tools.exec_command({cmd:'ls'})).output)"}),
    cmdRow('ls',{id:'exec-43',exit_code:0}),
    responseRow('custom_tool_call_output','b',{output:'Script completed\n'}),
    cmdRow("node --test '한 글.mjs'",{exit_code:0}),
    cmdRow('git diff --quiet',{exit_code:1}),
    cmdRow('git diff --no-index a b',{exit_code:1}),
  ]);
  assert.equal(s.read().recovery.ready,true);
});

test('command receipts cannot leak between scripts or override contradictory results',async()=>{
  const {codexOperations}=await import('../src/recovery-commands.mjs');
  const wrapper=responseRow('custom_tool_call','x',{name:'exec',input:'await tools.exec_command({cmd:"ls"})'});
  const end=responseRow('custom_tool_call_output','x',{output:'Script completed\n'});
  const command=cmdRow('ls',{id:'y',exit_code:0});
  const blocked=rows=>{
    const ops=codexOperations();
    assert.ok(!rows.every(o=>ops.accept(o.type,o.payload)) || ops.pending(),JSON.stringify(rows));
  };
  blocked([wrapper,execRow('y','ls'),command,outputRow('y',exitText),end]);
  blocked([eventRow('exec_command_begin',{call_id:'old',command:'ls'}),wrapper,
    eventRow('exec_command_end',{call_id:'old',exit_code:0}),end]);
  blocked([wrapper,command,responseRow('custom_tool_call_output','x',{output:'Script completed\nProcess running with session ID 42'})]);
  for(const fields of [{status:'failed'},{timed_out:true},{exit_code:1},{success:false},{signal:'SIGKILL'},{session_id:5}]) {
    const result=JSON.stringify({...fields,metadata:{exit_code:0}});
    blocked([execRow('a','ls'),outputRow('a',result)]);
    blocked([responseRow('custom_tool_call','p',{name:'apply_patch',input:'*** Begin Patch\n*** Add File: a\n+hello\n*** End Patch'}),
      responseRow('custom_tool_call_output','p',{output:result})]);
  }
  for (const cmd of ['npm run "test deploy"',['npm','run','test deploy'],'npm test -- --deploy',
    'cat x | uniq - out','uniq input output','uniq *.txt','uniq [ab].txt','find . -del*','file -C -m magic']) blocked([cmdRow(cmd,{exit_code:0})]);
});

test('only confirmed local additions and updates settle Codex file edits',async()=>{
  const {codexOperations}=await import('../src/recovery-commands.mjs');
  const edit=(kind,status='completed')=>eventRow('item_completed',{item:{type:'FileChange',id:'patch',status,
    changes:[{path:'src/app.js',kind}]}});
  const ready=(...rows)=>{
    const ops=codexOperations();
    return rows.every(o=>ops.accept(o.type,o.payload)) && !ops.pending();
  };
  assert.ok(ready(edit({type:'update',move_path:null})));
  assert.ok(ready(edit('add')));
  assert.ok(!ready(edit('delete')));
  assert.ok(!ready(edit({type:'update',movePath:'new'})));
  assert.ok(!ready(edit('update','failed')));
  assert.ok(!ready(edit('add','in_progress')));
  const start=eventRow('patch_apply_begin',{call_id:'a',changes:{'src/a':{type:'update'}}});
  const end=fields=>eventRow('patch_apply_end',{call_id:'a',success:true,...fields});
  assert.ok(ready(start,end()));
  assert.ok(!ready(start));
  assert.ok(!ready(start,end({success:false})));
  assert.ok(!ready(start,end({call_id:'b'})));
  assert.ok(!ready(start,end({changes:{'src/a':{type:'delete'}}})));
});

test('only old, untouched turns with uncertain tool results can be stale after a reboot',async t=>{
  const {staleTurn}=await import('../src/recovery-storage.mjs');
  for(const agent of ['Codex','Claude','Gemini']){
    const {task,journal,file}=sample(t,agent);
    const row={...journal.read()[0],boot:'old'};
    const boot={id:'new',at:Date.now()+5000};
    const card={...task,updatedAt:Date.now(),recovery:{reason:'tools'}};
    assert.equal(staleTurn(card,row,boot),true);
    for(const change of [{cli:{}},{handed:true},{handoff:{busy:true}},{updatedAt:boot.at},
        {recovery:{reason:'history'}},{[Symbol.for('clef.liveHook')]:true},{[Symbol.for('clef.invalidHistory')]:true}]){
      assert.equal(staleTurn({...card,...change},row,boot),false);
    }
    for(const change of [{boot:'new'},{boot:undefined},{pid:null},{sent:boot.at}]){
      assert.equal(staleTurn(card,{...row,...change},boot),false);
    }
    assert.equal(staleTurn(card,row,{}),false);
    fs.utimesSync(file,new Date(),new Date(boot.at+1000));
    assert.equal(staleTurn(card,row,boot),false);
    fs.unlinkSync(file);
    assert.equal(staleTurn(card,row,boot),false);
  }
});

test('flushes existing and newly bound CLI files without writing text or following symlinks',async t=>{
  const {protectTranscript}=await import('../src/recovery-storage.mjs');
  const dir=temporary(t), log=path.join(dir,'transcript.jsonl'),full=path.join(dir,'transcript_full.jsonl');
  const task={[Symbol.for('clef.transcript')]:log};
  const opened=[];
  const open=fs.promises.open;
  t.mock.method(fs.promises,'open',async function(name,...args){
    const handle=await open(name,...args);
    if(name===log || name===full){
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{await sync();opened.push(name);};
    }
    return handle;
  });
  fs.writeFileSync(log,'first');
  fs.writeFileSync(full,'whole');
  for(const agent of ['Claude','Codex','Gemini']){
    const writer=protectTranscript(agent,null);
    writer.observe(task);
    await writer.finish();
    assert.deepEqual(opened.splice(0).sort(),(agent==='Gemini'?[log,full]:[log]).sort());
  }
  const writer=protectTranscript('Claude',task);
  await waitFor(()=>opened.length);
  fs.appendFileSync(log,' next');
  await waitFor(()=>opened.length===2);
  await writer.finish();
  assert.equal(fs.readFileSync(log,'utf8'),'first next');
  fs.unlinkSync(log);
  fs.symlinkSync(full,log);
  await protectTranscript('Claude',task).finish();
  assert.equal(opened.length,2);
  assert.equal(fs.readFileSync(full,'utf8'),'whole');
});

test('an unrelated process group reusing the old CLI PID after a reboot is not the CLI',async t=>{
  const {boot}=await import('../src/recovery-storage.mjs');
  if(!boot.id) return t.skip('boot identity unavailable');
  const {journal,attempt,run,read,task}=sample(t);
  const other=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{detached:true,stdio:'ignore'});
  t.after(()=>other.kill());
  await once(other,'spawn');
  attempt.finish(run);
  journal.update(journal.read()[0].id,{pid:other.pid,boot:'previous',sent:1,start:1});
  assert.equal(read().recovery.ready,true);
  task.cli={status:'busy'};
  assert.equal(read().recovery.reason,'busy');
  delete task.cli;
  journal.begin(run,'new',task,null,[]).finish(run);
});

test('quick new sessions discovered on the completion refresh still sync their file',async t=>{
  const dir=temporary(t),journal=new Recovery(dir);
  const open=fs.promises.open, synced=[];
  t.mock.method(fs.promises,'open',async function(name,...args){
    const handle=await open(name,...args);
    if(name.endsWith('.jsonl')){
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{await sync();synced.push(name);};
    }
    return handle;
  });
  const tasks=[];
  for(const agent of ['Codex','Claude','Gemini']){
    const run={taskId:'new:'+agent,cwd:dir,agent,isNewTask:true,startedAt:Date.now(),status:'done'};
    const attempt=journal.begin(run,'new',null,null,[]);
    attempt.beforeSend(2147483646);
    const file=path.join(dir,agent+'.jsonl');
    attempt.bind(agent+':s');
    fs.writeFileSync(file,'{}\n');
    attempt.finish(run,true);
    tasks.push({id:agent+':s',agent,[Symbol.for('clef.transcript')]:file});
  }
  journal.attach([],{taskMeta:{}});
  journal.attach(tasks,{taskMeta:{}});
  await waitFor(()=>synced.length>=3);
  assert.equal(synced.length,3);
});

test('strict Codex verification cannot treat a broken lock directory as idle',async t=>{
  const {codexThreadHolders}=await import('../src/adapters/codex.mjs');
  const homeDir=temporary(t);
  assert.deepEqual(await codexThreadHolders('s',{homeDir,strict:true}),[]);
  fs.writeFileSync(path.join(homeDir,'thread-writer-locks'),'not a directory');
  assert.equal(await codexThreadHolders('s',{homeDir,strict:true}),null);
});

const bashCall=(command,id='a',extra={})=>({type:'assistant',message:{stop_reason:'tool_use',
  content:[{type:'tool_use',name:'Bash',id,input:{command,...extra}}]}});
const bashResult=(id='a',extra={},block={})=>({type:'user',message:{content:[
  {type:'tool_result',tool_use_id:id,is_error:false,content:'ok',...block}]},
  toolUseResult:{stdout:'ok',stderr:'',interrupted:false,...extra}});

test('Claude counts real calls once, ignores diagnostic copies and matches parallel results by ID',t=>{
  const s=sample(t);
  for(const o of [{type:'attachment',attachment:{type:'environment'}},{type:'api-request-blob',
    message:{stop_reason:'end_turn',content:[{type:'tool_use',name:'Bash'}]}},
    bashCall('git status -sb'),bashCall('npm test','b'),bashResult('b')]) s.append(o);
  s.attempt.finish(s.run);
  assert.equal(s.read().recovery.reason,'tools');
  s.append(bashResult());
  assert.equal(s.read().recovery.ready,true);
  s.append(bashResult());
  assert.equal(s.read().recovery.reason,'tools');
});

// Record types seen after the prompt when a real Claude 2.1.358 was killed mid-answer.
const claudeNotices=['environment','model','deferred_tools_delta','agent_listing_delta','skill_listing',
  'total_tokens_reminder','plan_mode','auto_mode','instructions','session_context','date','credential_org',
  'remote_session_change','prompt_snapshot'].map(type=>({type:'attachment',attachment:{type}}));
const claudeAccounting=['data-flow-records','atis-latch','last-prompt','session-owner','api-request-route',
  'api-request-shape','api-request-blob','api-request','file-history-snapshot','queue-operation'].map(type=>({type}));
const derived=(...via)=>({type:'derived-from',sessionId:'s',sessions:via.map(via=>({type:'claude_code_session',id:'parent',via}))});
claudeAccounting.push(derived('launch'),derived('subprocess'));

test('a Claude answer cut off before any tool offers a resume despite notices and accounting',t=>{
  for(const mode of ['default','readonly']){
    const s=sample(t,'Claude',mode);
    for(const o of [...claudeNotices,...claudeAccounting])s.append(o);
    s.attempt.finish(s.run);
    assert.equal(s.read().recovery.ready,true);
    s.append(bashCall('git push'));
    assert.equal(s.read().recovery.reason,'tools');
  }
});

test('Claude records that are unknown or can mean unfinished work still need a manual check',t=>{
  for(const o of [{type:'call-started',toolUseId:'a',name:'Bash',input:{command:'pwd'}},{type:'brand-new-record'},{},
    derived('compact'),derived('fork'),derived('clear'),derived('launch','compact'),derived(),{type:'derived-from'},
    ...['task_status','queued_command','brand_new_notice',undefined].map(type=>({type:'attachment',attachment:{type}})),
    {type:'attachment'},{type:'total_tokens_reminder'},{type:'attachment',attachment:{type:'derived-from'}}]){
    const s=sample(t);
    for(const known of [...claudeNotices,...claudeAccounting])s.append(known);
    s.append(o);
    s.attempt.finish(s.run);
    assert.equal(s.read().recovery.ready,false,JSON.stringify(o));
    assert.equal(s.read().recovery.reason,'tools',JSON.stringify(o));
  }
});

test('Claude rejects dangerous commands, background launches, missing and contradictory results',async()=>{
  const {claudeOperations}=await import('../src/recovery-commands.mjs');
  const ready=(...events)=>{const ops=claudeOperations();return events.every(o=>ops.accept(o))&&!ops.pending()};
  for(const cmd of ['pwd','cat marker.txt','git status','rg pattern src','npm test','node --test']){
    assert.ok(ready(bashCall(cmd),bashResult()),cmd);
  }
  for(const cmd of ['git push','git clean -fd','rm file','curl example.org','npm run deploy','cat a > b','cat a && git push','node simulate.cjs']){
    assert.ok(!ready(bashCall(cmd),bashResult()),cmd);
  }
  for(const detail of [{backgroundTaskId:'bg'},{timedOutAfterMs:1},{interrupted:true},{signal:'SIGTERM'},
    {hiddenRunFailure:true},{exitCode:1},{error:'failed'},{running:true},{backgroundOutputPath:'file'}]){
    assert.ok(!ready(bashCall('npm test'),bashResult('a',detail)));
  }
  for(const events of [[bashCall('pwd')],[bashResult(),bashCall('pwd')],[bashCall('pwd'),bashResult('b')],
    [bashCall('pwd','a',{run_in_background:true}),bashResult()],[bashCall('pwd'),bashCall('pwd'),bashResult()],
    [bashCall('pwd'),bashResult('a',{},{is_error:true})],[bashCall('pwd'),bashResult('a',{},{is_error:undefined})],
    [bashCall('pwd'),{...bashResult(),toolUseResult:undefined}]]) assert.ok(!ready(...events));
});

const agyCall=(command,step_index=1)=>({type:'PLANNER_RESPONSE',source:'MODEL',step_index,status:'DONE',
  tool_calls:[{name:'run_command',args:{CommandLine:JSON.stringify(command),WaitMsBeforeAsync:'5000'}}]});
const agyResult=(step_index=2,patch={})=>({type:'GENERIC',source:'MODEL',step_index,status:'DONE',exit_code:0,...patch});
test('Antigravity accepts only sequential, unambiguous completed command results',async()=>{
  const {agyOperations}=await import('../src/recovery-commands.mjs');
  const ready=(...events)=>{const ops=agyOperations({step_index:0});return events.every(o=>ops.accept(o))&&!ops.pending()};
  assert.ok(ready(agyCall('cat marker.txt'),agyResult(),agyCall('npm test',3),agyResult(4)));
  assert.ok(ready(agyCall('rg pattern src'),agyResult(2,{exit_code:1})));
  assert.ok(ready({type:'SYSTEM_MESSAGE',source:'SYSTEM',status:'DONE',step_index:1},agyCall('pwd',2),agyResult(3)));
  for(const cmd of ['git push','git reset --hard','rm file','cat x > y','npm run deploy','node simulate.cjs']){
    assert.ok(!ready(agyCall(cmd),agyResult()),cmd);
  }
  for(const patch of [{exit_code:1},{exit_code:undefined},{exit_code:'0'},{error:'refused'},
    {status:'ERROR'},{status:'RUNNING'},{background:true},{running:true},{source:'USER_EXPLICIT'},{signal:9}]){
    assert.ok(!ready(agyCall('npm test'),agyResult(2,patch)));
  }
  const call=agyCall('pwd');
  for(const events of [[call],[agyResult()],[call,agyResult(3)],[call,agyResult(),agyResult(3)],
    [call,agyCall('pwd',2),agyResult(3)],[{...call,tool_calls:[...call.tool_calls,...call.tool_calls]},agyResult()],
    [{...call,tool_calls:[{name:'delete_file',args:{}}]},agyResult()]]){
    assert.ok(!ready(...events));
  }
});

test('Antigravity second-precision delivery needs the exact preceding user step',t=>{
  const {journal,run,task,attempt,file,append,read}=sample(t,'Gemini');
  attempt.finish(run,true);
  const prompt=(step_index)=>({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',step_index,
    created_at:new Date(Math.floor(Date.now()/1000)*1000).toISOString(),content:'<USER_REQUEST>same</USER_REQUEST>'});
  fs.writeFileSync(file,JSON.stringify(prompt(0))+'\n');
  const next=journal.begin(run,'same',task,null,[]);
  next.beforeSend(2147483646);
  const delivered=prompt(1); // before the end, which a new second must not come between
  next.finish(run);
  assert.equal(read().recovery.ready,false);
  fs.appendFileSync(file,JSON.stringify(delivered)+'\n');
  append(agyCall('cat marker.txt',2));
  assert.equal(read().recovery.reason,'tools');
  append(agyResult(3));
  assert.equal(read().recovery.ready,true);
  fs.appendFileSync(file,JSON.stringify(prompt(4))+'\n');
  assert.ok(!read().recovery?.ready);
});

test('Claude startup allows a timestamp touch but rejects a new turn, replaced bytes or foreign metadata',t=>{
  for(const change of ['touch','cost','derived','compacted','new','foreign','foreignDerived','message','unknown','replace','partial']){
    const s=sample(t);s.attempt.finish(s.run);
    const opts=s.request(),next=s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]);
    if(change==='touch')fs.utimesSync(s.file,new Date(),new Date(Date.now()+1000));
    if(change==='cost'||change==='foreign')s.append({type:'cost-state',sessionId:change==='cost'?'s':'other'});
    if(change==='derived'||change==='foreignDerived')s.append({...derived('subprocess'),sessionId:change==='derived'?'s':'other'});
    if(change==='compacted')s.append(derived('compact'));
    if(change==='message')s.append({...derived('launch'),message:{content:'next'}});
    if(change==='unknown')s.append({type:'brand-new-record',sessionId:'s'});
    if(change==='new')s.append({type:'user',message:{content:'next'}});
    if(change==='replace')fs.writeFileSync(s.file,fs.readFileSync(s.file,'utf8').replace('private','changed'));
    if(change==='partial')fs.appendFileSync(s.file,'{');
    if(['touch','cost','derived'].includes(change))next.beforeSend(2147483646);
    else assert.throws(()=>next.beforeSend(2147483646));
    next.finish(s.run);
  }
});

test('a quota failure on a continuation preserves review without replaying the old request',t=>{
  for(const agent of ['Claude','Codex','Gemini']){
    const s=sample(t,agent);s.attempt.finish(s.run);
    const opts=s.request(),next=s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]);
    next.beforeSend(2147483646);
    next.finish({...s.run,error:'quota exceeded'},true);
    assert.equal(s.read().recovery.ready,false);
    assert.throws(()=>s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]));
  }
});

test('a concurrent write while committing the send cancels the claim on all three CLIs',t=>{
  for(const agent of ['Claude','Codex','Gemini']){
    const s=sample(t,agent);
    s.attempt.finish(s.run);
    const opts=s.request(),next=s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]);
    const update=s.journal.update.bind(s.journal);
    s.journal.update=(id,patch)=>{
      update(id,patch);
      if(patch.sent)s.append({type:'unknown',message:'new activity'});
    };
    assert.throws(()=>next.beforeSend(2147483646));
    next.finish(s.run);
    const [old,failed]=s.journal.read();
    assert.equal(old.closed,undefined);
    assert.equal(failed.sent,undefined);
    assert.ok(failed.closed);
  }
});

test('non-user cancellation of an Antigravity continuation keeps a review notice',t=>{
  const s=sample(t,'Gemini');s.attempt.finish(s.run);
  const opts=s.request(),next=s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]);
  next.beforeSend(2147483646);
  next.finish({...s.run,status:'stopped'},true);
  assert.equal(s.read().recovery?.ready,false);
});

test('a previous identical prompt in the same millisecond cannot authorize a lost send',t=>{
  for(const agent of ['Claude','Codex']){
    const s=sample(t,agent);s.attempt.finish(s.run,true);
    const previous=JSON.parse(fs.readFileSync(s.file,'utf8'));
    const next=s.journal.begin(s.run,'private command',s.task,null,[]);
    next.beforeSend(2147483646);next.finish(s.run);
    s.journal.update(s.journal.read()[1].id,{sent:Date.parse(previous.timestamp)});
    assert.equal(s.read().recovery?.ready,false);
  }
});

test('all providers reject abbreviated output and pager options and contradictory receipts',async t=>{
  const {claudeOperations,agyOperations}=await import('../src/recovery-commands.mjs');
  for(const cmd of ['sort --ou=x y','git grep -nOless pattern','git grep --open-f=less pattern']){
    assert.equal(claudeOperations().accept(bashCall(cmd)),false);
    assert.equal(agyOperations({step_index:0}).accept(agyCall(cmd)),false);
    assert.equal(recoverRows(t,[cmdRow(cmd,{exit_code:0})]).read().recovery.ready,false);
  }
  for(const patch of [{exitCode:1},{status:'failed'},{running:true},{backgroundTaskId:'1'},{interrupted:true}]){
    const c=claudeOperations(),call=bashCall('pwd');
    call.message.content[0].name='Edit';
    assert.ok(c.accept(call));
    assert.equal(c.accept(bashResult('a',patch)),false);
  }
  for(const patch of [{error_code:'TIMED_OUT'},{content:'Tool is running as a background task'},
    {backgroundTaskId:1},{interrupted:true}]){
    const a=agyOperations({step_index:0});
    assert.ok(a.accept(agyCall('npm test')));
    assert.equal(a.accept(agyResult(2,patch)),false);
  }
});

// The journal stays readable, but nothing can be written until the returned function runs.
function blockWrites(journal) {
  const backup=journal.file+'.bak';
  fs.renameSync(backup,backup+'.kept');
  fs.mkdirSync(backup);
  return ()=>{fs.rmdirSync(backup);fs.renameSync(backup+'.kept',backup);};
}
for (const agent of ['Claude','Codex','Gemini']) {
  test(agent+' run whose end could not be saved does not hold its task until a restart',t=>{
    for (const outcome of ['done','lost']) {
      const s=sample(t,agent);
      const allow=blockWrites(s.journal);
      s.attempt.finish({...s.run,status:outcome==='done'?'done':'error'},outcome==='done');
      // Without a saved receipt the notice is there, but its button is not.
      assert.equal(s.read().recovery?.ready,outcome==='lost'?false:undefined);
      // Nothing may be sent that cannot be recorded.
      assert.throws(()=>s.journal.begin(s.run,'next',s.task,null,[]));
      allow();
      if (outcome==='lost') assert.equal(s.read().recovery.ready,true);
      const next=s.journal.begin(s.run,'next',s.task,null,[]);
      next.beforeSend(2147483646);
      const rows=new Recovery(s.journal.dir).read();
      assert.equal(rows.length,2);
      assert.ok(rows[0].ended && rows[0].closed);
      assert.throws(()=>s.journal.begin(s.run,'twice',s.task,null,[]));
    }
  });
  test(agent+' end is saved by the next refresh, so another server can go on',t=>{
    const s=sample(t,agent);
    const allow=blockWrites(s.journal);
    s.attempt.finish(s.run);
    s.read();
    const other=new Recovery(s.journal.dir);
    assert.equal(other.read()[0].ended,undefined);
    allow();
    s.read();
    assert.ok(other.read()[0].ended);
    other.begin(s.run,'next',s.task,null,[]);
    assert.throws(()=>s.journal.begin(s.run,'twice',s.task,null,[]));
  });
  test(agent+' resume that could be neither recorded nor withdrawn is offered again and sent once',t=>{
    const s=sample(t,agent);
    s.attempt.finish(s.run);
    const opts=s.request();
    const next=s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]);
    const allow=blockWrites(s.journal);
    assert.throws(()=>next.beforeSend(2147483646));
    next.finish(s.run);
    assert.equal(s.read().recovery.id,opts.recovery.id);
    allow();
    const retry=s.journal.begin(s.run,opts.prompt,s.task,s.request().recovery,[]);
    retry.beforeSend(2147483646);
    assert.throws(()=>s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]));
    assert.equal(s.journal.read().filter(r=>r.previous && r.sent).length,1);
  });
  test(agent+' resume notice survives a server shutdown before anything was sent, not a user stop',t=>{
    for (const kind of ['resume','manual']) for (const shutdown of [true,false]) {
      const s=sample(t,agent);
      s.attempt.finish(s.run);
      const opts=s.request();
      const next=kind==='resume' ? s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]) :
        s.journal.begin(s.run,'manual',s.task,null,[]);
      if (!shutdown) next.stop();
      next.finish({...s.run,shutdown,stoppedByUser:true,status:'stopped'});
      assert.equal(s.read().recovery?.id,shutdown?opts.recovery.id:undefined,kind);
      if (!shutdown) continue;
      assert.equal(s.read().recovery.ready,true);
      s.journal.begin(s.run,opts.prompt,s.task,s.request().recovery,[]).beforeSend(2147483646);
      assert.equal(s.journal.read().filter(r=>r.previous && r.sent).length,1);
    }
  });
}
test('a folder guard whose release could not be saved does not block later runs',t=>{
  const s=sample(t);
  s.attempt.finish({...s.run,status:'done'},true);
  const release=s.journal.guard(s.task.cwd,s.task.id);
  const allow=blockWrites(s.journal);
  release();
  allow();
  s.journal.begin(s.run,'next',s.task,null,[]);
});
test('a claim that reached the disk before its write failed is withdrawn',t=>{
  const s=sample(t);
  s.attempt.finish(s.run);
  const opts=s.request(), rename=fs.renameSync;
  t.after(()=>{fs.renameSync=rename;});
  const failing=(journal,operation)=>{
    fs.renameSync=(from,to)=>{
      rename(from,to);
      if (to===journal.file) throw Object.assign(new Error('late'),{code:'EIO'});
    };
    try { assert.throws(operation,/late/); } finally { fs.renameSync=rename; }
  };
  failing(s.journal,()=>s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]));
  assert.equal(s.read().recovery.id,opts.recovery.id);
  s.journal.begin(s.run,opts.prompt,s.task,s.request().recovery,[]).beforeSend(2147483646);
  const other=sample(t);
  other.attempt.finish({...other.run,status:'done'},true);
  failing(other.journal,()=>other.journal.guard(other.task.cwd,other.task.id));
  other.journal.begin(other.run,'next',other.task,null,[]);
});

test('only a follow-up refused by an unfinished earlier run says so',async t=>{
  const unfinished=/^이전 실행이 아직 끝나지 않아/, changed=/^복구 상태가 바뀌었습니다/;
  const refused=(operation,message)=>assert.throws(operation,err=>err.statusCode===409 && message.test(err.message));
  for (const agent of ['Claude','Codex','Gemini']) {
    const s=sample(t,agent);
    refused(()=>s.journal.begin(s.run,'next',s.task,null,[]),unfinished);
    const orphan=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{detached:true,stdio:'ignore'});
    t.after(()=>orphan.kill());
    await once(orphan,'spawn');
    s.attempt.finish(s.run);
    const opts=s.request(), id=s.journal.read()[0].id;
    s.journal.update(id,{pid:orphan.pid});
    refused(()=>s.journal.begin(s.run,'next',s.task,null,[]),unfinished);
    refused(()=>s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]),changed);
    refused(()=>s.journal.dismiss(s.task.id,id),changed);
    refused(()=>s.journal.guard(s.task.cwd,s.task.id),changed);
    s.journal.update(id,{pid:2147483646});
    refused(()=>s.journal.begin(s.run,opts.prompt,s.task,{...opts.recovery,version:'old'},[]),changed);
    s.journal.begin(s.run,'next',s.task,null,[]);
  }
});

// One more delivered run in the same journal, with a transcript of its own.
function another(s,suffix) {
  const file=s.file.replace('s.jsonl',suffix+'.jsonl');
  const task={...s.task,id:s.task.id+suffix,[Symbol.for('clef.transcript')]:file};
  const attempt=s.journal.begin({...s.run,taskId:task.id},'private command',task,null,[]);
  attempt.beforeSend(2147483646);
  const line=JSON.parse(fs.readFileSync(s.file,'utf8').split('\n')[0]);
  fs.writeFileSync(file,JSON.stringify({...line,timestamp:new Date().toISOString()})+'\n');
  return {task,attempt,file};
}
// What another process would find after this server was killed: its rows without a living owner.
function crashed(journal) {
  const db=JSON.parse(fs.readFileSync(journal.file,'utf8'));
  for (const row of db.rows) row.owner={pid:2147483646,token:'dead',started:'x'};
  db.check=createHash('sha256').update(JSON.stringify(db.rows)).digest('hex');
  fs.writeFileSync(journal.file,JSON.stringify(db));
  return new Recovery(journal.dir);
}
test('a user stop that no file took is saved once either file can be written again',t=>{
  for (const agent of ['Claude','Codex','Gemini']) for (const back of ['journal','store','none']) for (const ended of [true,false]) {
    const s=sample(t,agent), taskMeta={};
    let full=true, tries=0;
    s.journal.keepStop=(id,stoppedRun)=>{tries++;if(full)throw Error('disk full');taskMeta[id]={stoppedRun};};
    const allow=blockWrites(s.journal);
    s.attempt.stop();
    assert.equal(tries,1);
    if(ended) s.attempt.finish({...s.run,status:'stopped',stoppedByUser:true},true);
    assert.equal(s.read().recovery,undefined);
    assert.equal(tries,2);
    if(back==='store') full=false;
    if(back==='journal') allow();
    s.read();
    s.read();
    // Once kept there, the store is left alone. The journal still waits for its own turn.
    if(back!=='none') assert.equal(tries,back==='store'?3:2);
    assert.equal(s.journal.unsaved.size,back==='journal'?0:1);
    if(back!=='journal') allow();
    const card={...s.task};
    crashed(s.journal).attach([card],{taskMeta});
    // Only a server that dies while neither can be written forgets the stop.
    assert.equal(card.recovery?.ready,back==='none'?true:undefined,[agent,back,ended].join());
  }
});
test('a user stop during a server shutdown gives up the work, sent or not',t=>{
  for (const agent of ['Claude','Codex','Gemini']) for (const sent of [true,false]) for (const stop of [true,false]) {
    const s=sample(t,agent);
    s.attempt.finish(s.run);
    const opts=s.request();
    const next=s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]);
    if(sent) next.beforeSend(2147483646);
    if(stop) next.stop();
    next.finish({...s.run,shutdown:true,stoppedByUser:true,status:'stopped'});
    assert.equal(Boolean(s.read().recovery),!stop,[agent,sent,stop].join());
  }
});
test('replaying an end that did reach the disk undoes nothing another server did since',t=>{
  const s=sample(t), rename=fs.renameSync;
  t.after(()=>{fs.renameSync=rename;});
  s.attempt.pending(true);
  s.attempt.pending(false);
  fs.renameSync=(from,to)=>{rename(from,to);if(to===s.journal.file)throw Object.assign(new Error('late'),{code:'EIO'});};
  s.attempt.finish(s.run);
  fs.renameSync=rename;
  assert.equal(s.journal.unsaved.size,1);
  const other=new Recovery(s.journal.dir);
  other.guard(s.task.cwd,s.task.id)();
  assert.equal(s.journal.read()[0].pending,true);
  const next=other.begin(s.run,'next',s.task,null,[]);
  next.beforeSend(2147483646);
  s.read();
  const rows=other.read().filter(r=>!r.guard);
  assert.ok(rows[0].closed);
  assert.ok(rows[1].sent && !rows[1].closed && !rows[1].ended);
});
test('a long blocked journal keeps one change for each run and refuses every send',t=>{
  const s=sample(t);
  const allow=blockWrites(s.journal);
  for(let i=0;i<20;i++) { s.attempt.pending(true); s.attempt.pending(false); }
  s.attempt.finish({...s.run,status:'done'},true);
  for(let i=0;i<20;i++) {
    assert.throws(()=>s.journal.begin(s.run,'next',s.task,null,[]));
    assert.throws(()=>s.journal.guard(s.task.cwd,s.task.id));
  }
  assert.equal(s.journal.unsaved.size,1);
  allow();
  s.journal.begin(s.run,'next',s.task,null,[]).beforeSend(2147483646);
  assert.equal(s.journal.unsaved.size,0);
  assert.equal(new Recovery(s.journal.dir).read().length,2);
});
test('refreshes do not try a blocked journal every time, the last chance does',t=>{
  const s=sample(t);
  const allow=blockWrites(s.journal);
  s.attempt.finish({...s.run,status:'done'},true); // nothing else for a refresh to write
  s.journal.retryAfter=performance.now()+60000;
  allow();
  s.journal.attach([{...s.task}],{taskMeta:{}});
  assert.equal(s.journal.unsaved.size,1);
  s.journal.retry(true);
  assert.equal(s.journal.unsaved.size,0);
});
test('a first write that fails does not lock sending for good',t=>{
  const cwd=temporary(t), rename=fs.renameSync;
  t.after(()=>{fs.renameSync=rename;});
  for (const agent of ['Claude','Codex','Gemini']) {
    const journal=new Recovery(path.join(cwd,agent));
    const run={taskId:agent+':s',agent,startedAt:Date.now(),cwd,permissionMode:'default'}, task={id:run.taskId,agent};
    fs.renameSync=(from,to)=>{if(to===journal.file)throw Object.assign(new Error('full'),{code:'ENOSPC'});rename(from,to);};
    assert.throws(()=>journal.begin(run,'x',task,null,[]),/full/);
    fs.renameSync=rename;
    // Nothing is left behind, such as a temporary file for each try on a full disk.
    assert.deepEqual(fs.readdirSync(journal.dir),[]);
    const attempt=new Recovery(journal.dir).begin(run,'x',task,null,[]);
    attempt.beforeSend(2147483646);
    // From the first send on, a lost journal is noticed.
    fs.unlinkSync(journal.file);
    assert.throws(()=>new Recovery(journal.dir).begin(run,'y',task,null,[]));
  }
});
test('replaying a withdrawal that did reach the disk leaves the resume another server sent alone',t=>{
  for (const agent of ['Claude','Codex','Gemini']) {
    const s=sample(t,agent), rename=fs.renameSync;
    s.attempt.finish(s.run);
    const opts=s.request(), next=s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]);
    fs.renameSync=(from,to)=>{rename(from,to);if(to===s.journal.file)throw Object.assign(new Error('late'),{code:'EIO'});};
    try { next.finish(s.run); } finally { fs.renameSync=rename; }
    const other=new Recovery(s.journal.dir);
    other.begin(s.run,opts.prompt,s.task,opts.recovery,[]).beforeSend(2147483646);
    assert.throws(()=>s.journal.begin(s.run,opts.prompt,s.task,opts.recovery,[]));
    s.read();
    const open=other.read().filter(r=>!r.closed);
    assert.equal(open.length,1);
    assert.ok(open[0].sent);
  }
});
test('while a lock is held elsewhere, a refresh blocks for one try however many runs have ended',t=>{
  const s=sample(t), all=[s,...[1,2,3,4].map(i=>another(s,'s'+i))];
  const tasks=all.map(x=>x.task), attempts=all.map(x=>x.attempt);
  const edit=s.journal.edit;
  let tries=0;
  s.journal.edit=()=>{tries++;sleepSync(20);throw Error('store busy');};
  for (const attempt of attempts) attempt.finish(s.run);
  tries=0;
  const cards=()=>{const copies=tasks.map(task=>({...task}));s.journal.attach(copies,{taskMeta:{}});return copies;};
  for (const card of cards()) assert.equal(card.recovery?.ready ?? false,false);
  assert.equal(tries,1);
  // Also when only what the refresh itself found out is left to write.
  s.journal.unsaved.clear();
  s.journal.edit=edit;
  for (const attempt of attempts) attempt.finish(s.run);
  for (const finished of [false,true]) {
    if (finished) for (const {file} of all) {
      fs.appendFileSync(file,JSON.stringify({type:'assistant',message:{stop_reason:'end_turn',content:[]}})+'\n');
    }
    s.journal.edit=()=>{tries++;sleepSync(20);throw Error('store busy');};
    s.journal.retryAfter=tries=0;
    for (const card of cards()) assert.equal(card.recovery?.ready ?? false,false);
    assert.equal(tries,1);
  }
  s.journal.edit=edit;
  s.journal.retryAfter=0;
  cards();
  assert.ok(s.journal.read().every(r=>r.closed));
});
test('a run that another server has just closed does not delay the button of another run',t=>{
  for (const agent of ['Claude','Codex','Gemini']) {
    const s=sample(t,agent), {task,attempt}=another(s,'s2');
    s.attempt.finish(s.run);
    attempt.finish(s.run);
    const other=new Recovery(s.journal.dir), {update}=s.journal, id=s.journal.read()[0].id;
    s.journal.update=function(...args){if(args[0]===id)other.dismiss(s.task.id,id);return update.apply(this,args);};
    const cards=[{...s.task},{...task}];
    s.journal.attach(cards,{taskMeta:{}});
    assert.equal(cards[0].recovery.ready,false);
    assert.equal(cards[1].recovery.ready,true,agent);
  }
});
