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
