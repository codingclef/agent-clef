import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildLaunchAgentPlist } from '../scripts/autostart.mjs';

test('LaunchAgent forwards only selected portable settings', () => {
  const xml = buildLaunchAgentPlist({ env: { CODEX_HOME: '/Users/example/A & B', AGENTCLEF_RESIDENT_MAX: '2', TOKEN: 'secret' } });
  assert.match(xml, /A &amp; B/);
  assert.match(xml, /AGENTCLEF_RESIDENT_MAX/);
  assert.doesNotMatch(xml, /secret/);
});

test('fresh copy with spaces, only one CLI, no history adapter or node_modules', { skip: process.platform === 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Agent Clef 테스트 '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(fileURLToPath(new URL('../src', import.meta.url)), path.join(dir, 'src'), {recursive:true});
  fs.writeFileSync(path.join(dir, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(process.env.OLD ? 'legacy' : 'stdio://');
  process.exit();
}
fs.appendFileSync('calls', args[0]+' '+(args[1]||'')+'\\n');
if (args[0] === 'exec') {
  process.stdin.resume();
  console.log(JSON.stringify({type:'turn.completed'}));
} else {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id,method}=JSON.parse(line);
    if (id == null) return;
    const send = o => console.log(JSON.stringify(o));
    send({id,result:{thread:{id:'abc'},turn:{id:'turn'}}});
    if(method==='turn/start') send({method:'turn/completed',params:{threadId:'abc',turn:{id:'turn',status:'completed'}}});
  });
}`, { mode:0o755 });
  const probe = `
    import assert from 'node:assert/strict';
    import {startNewTask, startFollowUp, getPendingNewTasks, shutdown} from './src/runner.mjs';
    import {applyTaskMeta} from './src/adapters/index.mjs';
    import {bindLocalTask, updateTaskMeta, loadStore} from './src/store.mjs';
    import fs from 'node:fs';
    const run = f => new Promise((resolve,reject)=>Promise.resolve(f(resolve)).catch(reject));
    if (!process.env.OLD) {
      const initial = await run(onComplete => startNewTask({agent:'Codex', prompt:'test',cwd:process.cwd()},
        {onSessionBound:id=>bindLocalTask(id,{}),onComplete}));
      assert.equal(initial.taskId,'codex:abc');
      updateTaskMeta(initial.taskId,{origin:'external'});
      assert.equal(loadStore().taskMeta[initial.taskId].origin,'agent-clef');
    }
    const task = {agent:'Codex',title:'test',id:'codex:abc',rawId:'abc',cwd:process.cwd()};
    const done = await run(onComplete => {
      startFollowUp(task, 'test', {owned:true,onComplete});
      assert.equal(getPendingNewTasks(new Set())[0].title, 'test');
    });
    assert.equal(done.status,'done');
    updateTaskMeta(task.id,{customTitle:'edited',archived:true,acknowledgedAt:done.endedAt});
    const card = applyTaskMeta(getPendingNewTasks(new Set())[0],loadStore());
    assert.equal(card.status,'done');
    assert.equal(card.title,'edited');
    assert.equal(card.archived,true);
    await run(onComplete => startFollowUp({...task,id:'codex:outside',rawId:'outside'}, 'test', {onComplete}));
    await shutdown();
    assert.deepEqual(fs.readFileSync('calls','utf8').trim().split('\\n'),
      process.env.OLD ? ['exec resume','exec resume'] : ['app-server --listen','exec resume']);
  `;
  for (const OLD of ['', '1']) {
    fs.writeFileSync(path.join(dir,'calls'),'');
    await promisify(execFile)(process.execPath, ['--input-type=module','-e',probe], {
      cwd:dir, timeout:12000, env:{HOME:dir, OLD, PATH:[dir,path.dirname(process.execPath),'/usr/bin','/bin'].join(path.delimiter)},
    });
  }
});

test('optional agy under a fresh home supports reuse, failed handoff and resume without a shell PATH entry',
  {skip:process.platform === 'win32'}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Agent Clef 테스트 '));
    t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
    fs.cpSync(fileURLToPath(new URL('../src', import.meta.url)), path.join(dir,'src'), {recursive:true});
    const bin = path.join(dir,'.local','bin');
    fs.mkdirSync(bin,{recursive:true});
    fs.writeFileSync(path.join(bin,'agy'), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) console.log('1.6.4');
else if (process.argv.includes('--help')) console.error('--stdio --disable-telemetry');
else require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params}=JSON.parse(line);
  fs.appendFileSync('calls', method+'\\n');
  const send = o => console.log(JSON.stringify({jsonrpc:'2.0',...o}));
  if (method==='session/prompt') {
    send({method:'session/update',params:{sessionId:'abc',update:{sessionUpdate:'agent_message_chunk',
      content:{type:'text',text:'reply'.repeat(900)}}}});
    send({id,result:{stopReason:'end_turn'}});
  } else if (method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
  else send({id,result:{sessionId:params.sessionId || 'abc', modes:{currentModeId:'default'}}});
});`, {mode:0o755});
    const probe = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import {assertAgyTask,startNewTask,startFollowUp,handOff,withWorktreeLock,requireAgy,shutdown} from './src/runner.mjs';
      import {bindLocalTask,updateTaskMeta,loadStore} from './src/store.mjs';
      const cwd = process.cwd();
      const task = {id:'agy:abc',rawId:'abc',agent:'Gemini',source:'agy',cwd};
      try {
        const agy = await requireAgy();
        assert.equal(agy.file, cwd+'/.local/bin/agy');
        const first = await new Promise((resolve,reject) => startNewTask({agent:'Antigravity',cwd,prompt:'first'}, {
          onSessionBound:(id,r)=>bindLocalTask(id,{agy:{cwd:r.cwd,state:'running'}}),onComplete:resolve
        }).catch(reject));
        assert.equal(first.status,'done');
        assert.equal(first.lastMessage.length,4500);
        const next = () => new Promise(resolve => startFollowUp(task,'again',{agy,onComplete:resolve}));
        assert.equal((await next()).status,'done');
        await assert.rejects(handOff(task,async () => {
          await assert.rejects(withWorktreeLock(cwd,()=>{}));
          throw new Error('Automation denied');
        }), /Automation denied/);
        assert.equal(loadStore().taskMeta[task.id].agy.handed,false);
        assert.equal((await next()).status,'done');
        assert.deepEqual(fs.readFileSync('calls','utf8').trim().split('\\n'),
          ['initialize','session/new','session/prompt','session/prompt','initialize','session/load','session/prompt']);
        await handOff(task,async()=>{});
        updateTaskMeta(task.id,{agy:{handed:false}});
        assert.throws(()=>startFollowUp(task,'blocked',{agy}),{statusCode:409});
        await assert.rejects(withWorktreeLock(cwd,()=>{}));
        // Looking at a folder or removing it does not need the right to enter it.
        const locked = cwd+'/locked';
        fs.mkdirSync(locked);
        bindLocalTask('agy:locked',{agy:{cwd:locked,state:'done'}});
        fs.chmodSync(locked,0);
        try {
          assert.equal(assertAgyTask({...task,id:'agy:locked',rawId:'locked',cwd:locked}).cwd,locked);
          assert.equal(await withWorktreeLock(locked,()=>'removed'),'removed');
        } finally { fs.chmodSync(locked,0o700); }
      } finally { await shutdown(); }
    `;
    await promisify(execFile)(process.execPath,['--input-type=module','-e',probe],{
      cwd:dir,timeout:15000,env:{HOME:fs.realpathSync(dir),PATH:path.dirname(process.execPath)},
    });
  });
