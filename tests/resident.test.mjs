import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { SessionManager } from '../src/session-manager.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { startFollowUp, withWorktreeLock } from '../src/runner.mjs';

function fixture(t, max = 1) {
  const children = [];
  const pool = new SessionManager({ max, idle: 100, grace: 10, launch(cmd, args) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      sent: [], args, cmd,
      kill(signal) {
        this.signalCode = signal;
        queueMicrotask(() => this.emit('close', null, signal));
      },
      send(msg) { this.stdout.write(JSON.stringify(msg) + '\n'); },
    });
    child.stdin.on('data', chunk => child.sent.push(JSON.parse(String(chunk))));
    children.push(child);
    return child;
  }});
  t.after(() => pool.shutdown());
  async function run(agent, rawId, permissionMode = 'default') {
    const record = { results: [], stopped: false };
    await pool.run({
      spec: { agent, rawId, agy: agent === 'Gemini' ? {file:'agy'} : undefined,
        id: (agent === 'Gemini' ? 'agy' : agent.toLowerCase()) + ':' + rawId, cwd: process.cwd(),
        text: 'hello', images: ['/tmp/example image.png'], options: [], permissionMode },
      attach: s => { record.s = s; record.child = s.child; },
      delivered: () => { record.delivered = (record.delivered || 0) + 1; },
      log() {}, claude() {}, stopped: () => record.stopped,
      finish: error => record.results.push(error), bind: id => record.id = id,
      approval: a => record.view = a, once: () => record.fallback = true,
    });
    return record;
  }
  return { pool, run, children };
}

function initCodex(c) {
  c.send({ id: 1, result: {} });
  c.send({ id: 2, result: { thread: { id: 'abc' } } });
  c.send({ id: 3, result: { turn: { id: 'one' } } });
}
const completed = { method: 'turn/completed', params: { threadId: 'abc', turn: { id: 'one', status: 'completed' } } };

test('Codex binds, correlates approvals, ignores stale events, reuses, then resumes after eviction', async t => {
  const { pool, run } = fixture(t);
  const a = await run('Codex');
  const c = a.child;
  initCodex(c);
  assert.equal(a.id, 'abc');
  assert.equal(c.sent.at(-1).params.input[1].type, 'localImage');
  const req = { method: 'item/commandExecution/requestApproval', params: { command: 'echo test', turnId: 'one', threadId: 'abc' } };
  c.send({ id: 55, ...req });
  c.send({ id: 56, ...req });
  pool.sweep(Infinity);
  const token = a.view.token;
  pool.answer(a.s, token, true);
  assert.equal(c.sent.at(-1).result.decision, 'accept');
  assert.throws(() => pool.answer(a.s, token, true));
  pool.answer(a.s, a.view.token, false);
  assert.equal(c.sent.at(-1).result.decision, 'decline');
  assert.ok((await run('Claude')).fallback);
  c.send(completed);
  const b = await run('Codex', 'abc');
  assert.equal(b.child, c);
  c.send({ id: 4, result: { turn: { id: 'two' } } });
  c.send(completed);
  assert.deepEqual(b.results, []);
  b.stopped = true;
  pool.stop(b.s);
  assert.equal(c.sent.at(-1).method, 'turn/interrupt');
  await b.s.closed;
  const d = await run('Codex', 'abc');
  initCodex(d.child);
  assert.equal(d.child.sent[2].method, 'thread/resume');
  d.child.send(completed);
  pool.sweep(Date.now() + 101);
  await d.s.closed;
  assert.equal(pool.sessions.size, 0);
});

function initClaude(c) {
  c.send({ type: 'control_response', response: { request_id: c.sent[0].request_id, subtype: 'success' } });
  c.send({ type: 'system', session_id: 'abc' });
}
test('Claude stream reuse, approval cancellation, mode change, death after delivery never replays', async t => {
  const { pool, run, children } = fixture(t);
  const a = await run('Claude');
  const c = a.child;
  initClaude(c);
  const ask = { type: 'control_request', request_id: 'a', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } };
  c.send(ask);
  const old = a.view.token;
  c.send({ type: 'control_cancel_request', request_id: 'a' });
  assert.throws(() => pool.answer(a.s, old, true));
  c.send({ ...ask, request_id: 'b' });
  pool.answer(a.s, a.view.token, true);
  assert.equal(c.sent.at(-1).response.response.behavior, 'allow');
  c.send({ type: 'result', session_id: 'abc' });
  const b = await run('Claude', 'abc');
  assert.equal(b.child, c);
  c.send({ type: 'result' });
  const d = await run('Claude', 'abc', 'readonly');
  assert.notEqual(d.child, c);
  assert.deepEqual(d.child.args.slice(-2), ['--resume','abc']);
  initClaude(d.child);
  d.child.emit('error', new Error('died'));
  await d.s.closed;
  assert.deepEqual(d.results, ['died']);
  assert.equal(d.child.sent.filter(m => m.type === 'user').length, 1);
  assert.equal(children.length, 2);
});
test('deletion blocks nested cwd starts and missing paths never fall back', async () => {
  const task = { id: 'claude:test', rawId: 'test', agent: 'Claude', cwd: process.cwd() + '/src' };
  await withWorktreeLock(process.cwd(), async () => assert.throws(() => startFollowUp(task, 'hello'), { statusCode: 409 }));
  assert.throws(() => startFollowUp({ ...task, cwd: '' }, 'hello'), { statusCode: 409 });
});

test('stop while Claude initializes prevents delayed prompt delivery', async t => {
  const {pool, run} = fixture(t);
  const r = await run('Claude');
  r.stopped = true;
  pool.stop(r.s);
  initClaude(r.child);
  await r.s.closed;
  assert.equal(r.child.sent.some(msg => msg.type === 'user'), false);
  assert.equal(r.results.length, 1);
});

test('readonly never relays an elevation request or grants it', async t => {
  const {run} = fixture(t);
  const r = await run('Codex', 'abc', 'readonly');
  initCodex(r.child);
  assert.equal(r.child.sent.at(-1).params.approvalPolicy, 'never');
  r.child.send({method:'item/commandExecution/requestApproval',id:8,
    params:{command:'echo test',turnId:'one',threadId:'abc'}});
  assert.equal(r.child.sent.at(-1).result.decision, 'decline');
  assert.equal(r.view, undefined);
});

test('invalid permission mode is rejected before starting a CLI', () => {
  const task = {agent:'Claude', id:'claude:abc', rawId:'abc', cwd:process.cwd()};
  assert.throws(() => startFollowUp(task, 'test', {permissionMode:'unknown'}), {statusCode:400});
});

test('retiring a CLI also stops a tool that ignores TERM and closes its pipes',
  { skip: process.platform === 'win32', timeout: 10000 }, async t => {
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const tool = "process.on('SIGTERM',()=>{}); process.send('ready'); setTimeout(()=>process.exit(),8000)";
    const cli = `
      const tool = require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(tool)}],
        {stdio:['ignore','ignore','ignore','ipc']});
      tool.once('message',()=>console.log(tool.pid));
      setTimeout(()=>process.exit(),8000);
    `;
    const pool = new SessionManager({grace:500,launch:(_cmd,_args,opts) =>
      spawn(process.execPath,['-e',cli],opts)});
    t.after(() => pool.shutdown());
    const s = pool.open({agent:'Codex',id:'codex:test',cwd:process.cwd()}, 'test');
    const [data] = await once(s.child.stdout, 'data', {signal:AbortSignal.timeout(5000)});
    const toolPid = Number(String(data).trim());
    assert.ok(toolPid > 1);
    process.kill(toolPid, 0);
    await pool.retire(s);
    for (let i = 0; i < 60; i++) {
      try { process.kill(toolPid, 0); }
      catch (err) { assert.equal(err.code, 'ESRCH'); return; }
      await delay(25);
    }
    assert.fail('tool survived CLI retirement');
  });

test('ACP never reuses a CLI after an idle mode change and supports transient turns', async t => {
  for (const max of [0, 1]) {
    const {run} = fixture(t, max);
    for (const update of [
      {sessionUpdate:'current_mode_update', currentModeId:'auto'},
      {sessionUpdate:'config_option_update', configOptions:[{id:'mode',currentValue:'auto'}]},
    ]) {
      const {child, s} = await run('Gemini', 'abc');
      const send = data => child.send({jsonrpc:'2.0', ...data});
      assert.equal(child.cmd, 'agy');
      send({id:1,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
      assert.equal(child.sent.at(-1).method, 'session/load');
      send({id:2,result:{modes:{currentModeId:'default'}}});
      assert.equal(child.sent.at(-1).method, 'session/prompt');
      send({id:3,result:{stopReason:'end_turn'}});
      assert.equal(Boolean(s.retiring), max === 0);
      send({method:'session/update',params:{sessionId:'abc',update}});
      assert.ok(s.retiring);
      await s.closed;
    }
  }
});

test('ACP retires the process without prompting on a mode conflict during setup', async t => {
  const {run,pool} = fixture(t);
  const {child,s,results} = await run('Gemini','abc');
  const send = data => child.send({jsonrpc:'2.0',...data});
  send({id:1,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
  send({id:2,result:{modes:{currentModeId:'auto'}}});
  assert.equal(child.sent.at(-1).method,'session/set_mode');
  send({method:'session/update',params:{sessionId:'abc',update:{
    sessionUpdate:'current_mode_update',currentModeId:'auto'}}});
  send({id:3,result:{}});
  assert.ok(s.retiring);
  await s.closed;
  assert.equal(pool.find('agy:abc'),undefined);
  assert.equal(results.length,1);
  assert.match(results[0],/권한/);
  assert.ok(!child.sent.some(m => m.method === 'session/prompt'));
});

test('a prompt counts as delivered once it is handed to the CLI, not while the CLI starts', async t => {
  const { run } = fixture(t, 3);
  const codex = await run('Codex');
  codex.child.send({ id: 1, result: {} });
  await delay(5);
  assert.equal(codex.delivered, undefined);
  codex.child.send({ id: 2, result: { thread: { id: 'abc' } } });
  await delay(5);
  assert.equal(codex.delivered, 1);

  const claude = await run('Claude', 'abc');
  await delay(5);
  assert.equal(claude.delivered, undefined);
  claude.child.send({ type: 'control_response', response: { subtype: 'success', request_id: claude.child.sent[0].request_id } });
  await delay(5);
  assert.equal(claude.delivered, 1);

  const agy = await run('Gemini', 'xyz');
  agy.child.send({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  await delay(5);
  assert.equal(agy.delivered, undefined);
  agy.child.send({ jsonrpc: '2.0', id: 2, result: { modes: { currentModeId: 'default' } } });
  await delay(5);
  assert.equal(agy.delivered, 1);
});
