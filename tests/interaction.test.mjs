import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { fetchClaudeTasks } from '../src/adapters/claude.mjs';
import { SessionManager } from '../src/session-manager.mjs';

const QUESTIONS = [
  { question: 'Which color?', header: 'Color', multiSelect: false,
    options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] },
  { question: 'Which parts?', header: 'Parts', multiSelect: true,
    options: [{ label: 'Header', description: 'h' }, { label: 'Footer', description: 'f' }] },
];
const PLAN = { plan: '# Add retries\n\n1. Edit client.js', planFilePath: '/tmp/plan.md' };
const answers = (...list) => ({ answers: list.map(([choices, text = null]) => ({ choices, text })) });

function fixture(t) {
  const children = [];
  const pool = new SessionManager({ max: 2, idle: 100, grace: 10, launch(cmd, args) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), sent: [], args,
      kill(signal) { this.signalCode = signal; queueMicrotask(() => this.emit('close', null, signal)); },
      send(msg) { this.stdout.write(JSON.stringify(msg) + '\n'); },
      ask(tool_name, input, request_id = tool_name) {
        this.send({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name, input } });
      },
      reply() { return this.sent.at(-1).response.response; },
    });
    child.stdin.on('data', chunk => {
      for (const line of String(chunk).split('\n').filter(Boolean)) child.sent.push(JSON.parse(line));
    });
    children.push(child);
    return child;
  }});
  t.after(() => pool.shutdown());
  async function run(permissionMode = 'readonly', rawId = 'abc') {
    const r = { results: [], modes: [], answered: [], stopped: false, messages: [] };
    const options = { readonly: ['--permission-mode', 'plan'], workspace_auto: ['--permission-mode', 'acceptEdits'] }[permissionMode] || [];
    await pool.run({
      spec: { agent: 'Claude', rawId, id: 'claude:' + rawId, cwd: process.cwd(), text: 'hello', images: [], options, permissionMode },
      attach: s => { r.s = s; r.child = s.child; },
      log() {}, claude: msg => r.messages.push(msg), stopped: () => r.stopped, bind() {}, once() {},
      finish: error => r.results.push(error), approval: view => { r.view = view; },
      permission: mode => r.modes.push(mode), answered: token => r.answered.push(token),
    });
    const init = r.child.sent.find(m => m.request?.subtype === 'initialize');
    if (r.child.sent.length === 1) r.child.send({ type: 'control_response', response: { request_id: init.request_id, subtype: 'success' } });
    r.child.send({ type: 'system', session_id: rawId });
    r.answer = value => pool.answer(r.s, r.view.token, value);
    return r;
  }
  return { pool, run, children };
}
const bad = { statusCode: 400 };
const gone = { statusCode: 409 };

test('questions relay in readonly, map answers to the original labels and never change permission', async t => {
  const { run } = fixture(t);
  const r = await run();
  r.child.ask('AskUserQuestion', { questions: QUESTIONS });
  assert.equal(r.view.kind, 'question');
  assert.equal(r.view.questions.length, 2);
  r.answer(answers([[1]], [[0, 1], ' my own ']));
  assert.deepEqual(r.child.reply(), { behavior: 'allow', updatedInput: { questions: QUESTIONS,
    answers: { 'Which color?': 'Blue', 'Which parts?': 'Header, Footer, my own' } } });
  assert.equal(r.view, null);
  assert.deepEqual(r.modes, []);
  assert.equal(r.s.turn.spec.permissionMode, 'readonly');
});

test('invalid answers are rejected and leave the question open', async t => {
  const { run } = fixture(t);
  const r = await run();
  r.child.ask('AskUserQuestion', { questions: QUESTIONS });
  const sent = r.child.sent.length;
  const ok = [[0]];
  for (const value of [true, null, 'x', {}, answers(ok), answers(ok, [[]]), answers([[0, 1]], ok), answers([[0], 'both'], ok),
    answers([[2]], ok), answers([['0']], ok), answers([[-1]], ok), answers(ok, [[0, 0]]), answers([[], '  '], ok),
    answers([[], 'x'.repeat(2001)], ok), { answers: [null, null] }]) {
    assert.throws(() => r.answer(value), bad, JSON.stringify(value)?.slice(0, 80));
  }
  assert.equal(r.child.sent.length, sent);
  r.answer({ skip: true });
  assert.equal(r.child.reply().behavior, 'deny');
  assert.equal(r.child.reply().interrupt, undefined);
  assert.deepEqual(r.results, []);
});

test('questions that cannot be shown go back to Claude without ending the session', async t => {
  const { run } = fixture(t);
  const r = await run();
  const [q] = QUESTIONS;
  for (const questions of [undefined, [], [q, q], [{ ...q, options: [q.options[0]] }], [{ ...q, question: 3 }],
    [null], [1, 2, 3, 4, 5].map(n => ({ ...q, question: 'q' + n })), [{ ...q, question: 'x'.repeat(70000) }]]) {
    r.child.ask('AskUserQuestion', { questions });
    assert.equal(r.child.reply().behavior, 'deny');
    assert.equal(r.view, undefined);
  }
  assert.deepEqual(r.results, []);
});

test('keeping a plan ends the turn successfully and stays readonly', async t => {
  const { run } = fixture(t);
  const r = await run();
  r.child.ask('ExitPlanMode', PLAN);
  assert.equal(r.view.detail, 'Add retries');
  assert.equal(r.view.plan, PLAN.plan);
  r.answer({ step: 'finish' });
  assert.equal(r.child.reply().behavior, 'deny');
  assert.equal(r.child.reply().interrupt, true);
  r.child.send({ type: 'result', session_id: 'abc', subtype: 'error_during_execution', is_error: true });
  assert.deepEqual(r.results, [null]);
  assert.deepEqual(r.modes, []);
  assert.equal(r.messages.some(m => m.type === 'result'), false);
  const next = await run();
  assert.equal(next.child, r.child);
  next.child.send({ type: 'result', session_id: 'abc', subtype: 'error_during_execution', is_error: true });
  assert.deepEqual(next.results, ['error_during_execution'], 'a later failure is still an error');
});

test('plan feedback keeps planning and a second plan can be answered', async t => {
  const { run } = fixture(t);
  const r = await run();
  r.child.ask('ExitPlanMode', PLAN, 'p1');
  const token = r.view.token;
  assert.throws(() => r.answer({ step: 'revise', feedback: ' ' }), bad);
  assert.throws(() => r.answer({ step: 'revise', feedback: 'x'.repeat(8001) }), bad);
  r.answer({ step: 'revise', feedback: ' add tests ' });
  assert.deepEqual(r.child.reply(), { behavior: 'deny', message: 'add tests' });
  r.child.ask('ExitPlanMode', PLAN, 'p2');
  assert.notEqual(r.view.token, token);
  assert.deepEqual(r.modes, []);
});

test('leaving readonly needs an explicit permission, and readonly later gets a new process', async t => {
  for (const [mode, cli] of [['default', 'default'], ['workspace_auto', 'acceptEdits']]) {
    const { run } = fixture(t);
    const r = await run();
    // Other tools are still declined without asking, before and while a plan is pending.
    r.child.ask('Write', { file_path: '/tmp/x' }, 'w1');
    assert.equal(r.child.reply().behavior, 'deny');
    assert.equal(r.view, undefined);
    r.child.ask('ExitPlanMode', PLAN);
    for (const value of [true, { step: 'approve' }, { step: 'approve', permissionMode: 'readonly' },
      { step: 'approve', permissionMode: 'bypassPermissions' }, { step: 'x' }]) assert.throws(() => r.answer(value), bad);
    assert.deepEqual(r.modes, []);
    r.answer({ step: 'approve', permissionMode: mode });
    assert.deepEqual(r.child.reply(), { behavior: 'allow', updatedInput: PLAN,
      updatedPermissions: [{ type: 'setMode', mode: cli, destination: 'session' }] });
    assert.deepEqual(r.modes, [mode]);
    r.child.ask('Write', { file_path: '/tmp/x' }, 'w2');
    assert.match(r.view.detail, /^Write/);
    r.answer(false);
    r.child.send({ type: 'result', session_id: 'abc' });
    assert.deepEqual(r.results, [null]);
    const next = await run('readonly');
    assert.notEqual(next.child, r.child);
    assert.deepEqual(next.child.args.slice(-4), ['--permission-mode', 'plan', '--resume', 'abc']);
  }
});

test('other permission modes keep their permission, and a kept plan does not leave them planning', async t => {
  const { run } = fixture(t);
  const auto = await run('workspace_auto');
  auto.child.ask('ExitPlanMode', PLAN);
  assert.deepEqual(auto.view.modes, ['workspace_auto']);
  auto.answer({ step: 'approve', permissionMode: 'workspace_auto' });
  assert.equal(auto.child.reply().updatedPermissions[0].mode, 'acceptEdits');
  const r = await run('default', 'def');
  r.child.ask('ExitPlanMode', PLAN, 'p1');
  assert.throws(() => r.answer({ step: 'approve', permissionMode: 'workspace_auto' }), bad);
  r.answer({ step: 'approve', permissionMode: 'default' });
  assert.equal(r.child.reply().updatedPermissions, undefined);
  r.child.ask('ExitPlanMode', PLAN, 'p2');
  r.answer({ step: 'finish' });
  r.child.send({ type: 'result', session_id: 'def', subtype: 'error_during_execution', is_error: true });
  assert.deepEqual(r.results, [null]);
  assert.notEqual((await run('default', 'def')).child, r.child);
});

test('a plan approved in auto goes on in auto', async t => {
  const { run } = fixture(t);
  const r = await run('auto');
  r.child.ask('ExitPlanMode', PLAN);
  assert.deepEqual(r.view.modes, ['auto']);
  r.answer({ step: 'approve', permissionMode: 'auto' });
  assert.equal(r.child.reply().updatedPermissions[0].mode, 'auto');
});

test('a missing or oversized plan can be revised or kept but not approved', async t => {
  const { run } = fixture(t);
  const r = await run();
  for (const [i, input] of [{}, { plan: 'x'.repeat(65537) }].entries()) {
    r.child.ask('ExitPlanMode', input, 'p' + i);
    assert.equal(r.view.canApprove, false);
    assert.ok(r.view.detail);
    assert.throws(() => r.answer({ step: 'approve', permissionMode: 'default' }), bad);
    r.answer({ step: 'revise', feedback: 'shorter' });
  }
});

test('canceled, stopped and disconnected requests reject late answers', async t => {
  const { pool, run } = fixture(t);
  const r = await run();
  r.child.ask('AskUserQuestion', { questions: QUESTIONS }, 'q1');
  const late = r.view.token;
  r.child.send({ type: 'control_cancel_request', request_id: 'q1' });
  assert.equal(r.view, null);
  assert.throws(() => pool.answer(r.s, late, { skip: true }), gone);
  // Requests are answered in order; each token works once.
  r.child.ask('AskUserQuestion', { questions: QUESTIONS }, 'q2');
  r.child.ask('ExitPlanMode', PLAN, 'p1');
  const first = r.view.token;
  r.answer({ skip: true });
  assert.equal(r.view.kind, 'plan');
  assert.throws(() => pool.answer(r.s, first, { skip: true }), gone);
  const plan = r.view.token;
  r.stopped = true;
  pool.stop(r.s);
  assert.equal(r.view, null);
  assert.throws(() => pool.answer(r.s, plan, { step: 'finish' }), gone);
  await r.s.closed;
  const d = await run('readonly', 'dead');
  d.child.ask('ExitPlanMode', PLAN);
  const dead = d.view.token;
  d.child.emit('error', new Error('died'));
  await d.s.closed;
  assert.throws(() => pool.answer(d.s, dead, { step: 'finish' }), gone);
  assert.deepEqual(d.results, ['died']);
});

test('ending with the plan hides only the interruption it caused', async t => {
  const cases = [
    [{ subtype: 'error_during_execution', terminal_reason: 'aborted_tools' }, null],
    [{ subtype: 'error_during_execution', terminal_reason: 'api_error' }, 'error_during_execution'],
    [{ subtype: 'error_max_turns' }, 'error_max_turns'],
    [{ subtype: 'success', result: 'API Error: 401' }, 'API Error: 401'],
  ];
  for (const [result, expected] of cases) {
    const { run } = fixture(t);
    const r = await run();
    r.child.ask('ExitPlanMode', PLAN);
    r.answer({ step: 'finish' });
    // A parallel tool request must not turn the normal ending into an error.
    r.child.ask('Read', { file_path: '/tmp/x' }, 'late');
    r.child.send({ type: 'result', session_id: 'abc', is_error: true, ...result });
    assert.deepEqual(r.results, [expected]);
  }
});

test('approving a plan does not accept permissions the panel never showed', async t => {
  const { run } = fixture(t);
  const r = await run();
  r.child.ask('ExitPlanMode', { ...PLAN, allowedPrompts: [{ tool: 'Bash', prompt: 'delete files' }] });
  r.answer({ step: 'approve', permissionMode: 'default' });
  assert.deepEqual(r.child.reply().updatedInput, PLAN);
});

test('an approval that cannot be delivered is a conflict and changes no permission', async t => {
  const { run } = fixture(t);
  const r = await run();
  r.child.ask('ExitPlanMode', PLAN);
  r.child.stdin.end();
  assert.throws(() => r.answer({ step: 'approve', permissionMode: 'workspace_auto' }), gone);
  assert.deepEqual(r.modes, []);
  assert.deepEqual(r.answered, []);
  assert.equal(r.s.retiring, true);
});

test('tool approvals accept only true or false', async t => {
  const { run } = fixture(t);
  const r = await run('default');
  r.child.ask('Bash', { command: 'touch x' });
  const sent = r.child.sent.length;
  for (const value of [{ step: 'finish' }, { skip: true }, 'true', 1, undefined, null]) assert.throws(() => r.answer(value), gone);
  assert.equal(r.child.sent.length, sent);
  const { token } = r.view;
  r.answer(false);
  assert.equal(r.child.reply().behavior, 'deny');
  assert.deepEqual(r.answered, [token]);
});

test('waiting for an answer does not trip the startup timeout', async t => {
  const { run } = fixture(t);
  const r = await run();
  r.child.ask('ExitPlanMode', PLAN);
  assert.equal(r.s.initTimer._destroyed, true);
});

test('a plan kept in the transcript is shown in full as the result, not the interruption', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-plan-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'projects', 'demo', 'abc.jsonl');
  const plan = '# Add retries\n\n' + 'step\n'.repeat(1000) + 'last line';
  const at = new Date(Date.now() - 60000);
  const line = (type, content) => JSON.stringify({ type, uuid: type, timestamp: at.toISOString(), cwd: home,
    message: { role: type, content } });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    line('user', 'make a plan'),
    line('assistant', [{ type: 'tool_use', id: 't1', name: 'ExitPlanMode', input: { plan } }]),
    line('user', [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'rejected' }]),
    line('user', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
  ].join('\n') + '\n');
  fs.utimesSync(file, at, at);
  const { tasks: [task] } = await fetchClaudeTasks({ homeDir: home });
  assert.equal(task.status, 'attention');
  assert.equal(task.lastUserPrompt, 'make a plan');
  assert.match(task.summary, /^Add retries/);
  assert.equal(task.fullSummary, plan);
  assert.equal(task.recentTurns.some(turn => turn.text.includes('Request interrupted')), false);
});

// A stand-in for the CLI: every prompt asks for approval of a plan.
const FAKE_CLAUDE = `#!${process.execPath}
if (process.argv.includes('--help')) { console.log('--input-format --permission-prompt-tool'); process.exit(); }
const out = m => console.log(JSON.stringify(m));
const fs = await import('node:fs');
const log = (type, content) => {
  if (!process.env.FAKE_TRANSCRIPT) return;
  const dir = process.env.HOME + '/.claude/projects/p';
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(dir + '/s1.jsonl', JSON.stringify({ type, uuid: String(Math.random()), timestamp: new Date().toISOString(),
    cwd: process.cwd(), message: { role: type, content, ...(type === 'assistant' && JSON.parse(process.env.FAKE_MESSAGE || '{}')) } }) + '\\n');
};
(await import('node:readline')).createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l);
  if (m.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } });
  if (m.type === 'user') {
    log('user', m.message.content);
    log('assistant', [{ type: 'tool_use', id: 't1', name: 'ExitPlanMode', input: { plan: '# P' } }]);
    out({ type: 'system', subtype: 'init', session_id: 's1' });
    return out({ type: 'control_request', request_id: 'p' + Date.now(), request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '# P' } } });
  }
  if (m.response.response.interrupt) {
    log('user', [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'rejected' }]);
    log('user', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
    return out({ type: 'result', session_id: 's1', subtype: 'error_during_execution', is_error: true });
  }
  out({ type: 'result', session_id: 's1', subtype: 'success' });
});`;

async function startApp(t, env = {}, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-http-'));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  let child;
  const serve = () => {
    child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
      env: { HOME: dir, PORT: String(port), PATH: path.join(dir, 'bin') + ':/usr/bin:/bin', AGENTCLEF_NOTIFY: 'off', ...env } });
  };
  const quit = async () => {
    if (child.exitCode == null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
  };
  serve();
  t.after(async () => {
    await quit();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  const post = async (target, body) => (await fetch(url + target, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  const until = async check => {
    for (let i = 0; i < 100; i++) {
      const task = await fetch(url + '/api/state').then(r => r.json()).then(s => s.tasks[0], () => null);
      if (check(task)) return task;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('timed out');
  };
  await until(task => task !== null);
  await fetch(url + '/api/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"notifyMacOS":false}' });
  const create = over => post('/api/tasks/new', { agent: 'Claude', cwd: dir, title: 'T', prompt: 'x', permissionMode: 'readonly', ...over });
  const restart = async () => { await quit(); serve(); await until(task => task !== null); };
  return { dir, url, post, until, create, restart };
}

test('the approval endpoint validates, applies and reports an answer', async t => {
  const { post, until, create } = await startApp(t);
  await create();
  const task = await until(x => x?.liveRun?.approval);
  assert.equal(task.interactive, true);
  assert.equal(task.liveRun.approval.kind, 'plan');
  const target = `/api/tasks/${encodeURIComponent(task.id)}/approval`;
  const { token } = task.liveRun.approval;
  assert.equal(await post(target, null), 409);
  assert.equal(await post(target, { token, allow: true }), 400);
  assert.equal(await post(target, { token, answer: { step: 'approve' } }), 400);
  assert.equal(await post(target, { token, answer: { step: 'revise', feedback: 'x'.repeat(70000) } }), 413);
  assert.equal(await post(target, { token, answer: { step: 'approve', permissionMode: 'default' } }), 200);
  assert.equal(await post(target, { token, answer: { step: 'finish' } }), 409);
  const done = await until(x => x?.liveRun?.status === 'done');
  assert.equal(done.liveRun.permissionMode, 'default');
  assert.deepEqual(done.liveRun.answered, [token]);
});

test('a session that just started shows its prompt as the conversation, also under its temporary ID', async t => {
  const { url, until, create } = await startApp(t);
  await create({ prompt: 'line 1\nline 2' });
  const task = await until(x => x?.id === 'claude:s1' && x.liveRun?.temporaryId);
  for (const id of [task.id, task.liveRun.temporaryId]) {
    const res = await fetch(`${url}/api/tasks/${encodeURIComponent(id)}/conversation`);
    assert.equal(res.status, 200, id);
    assert.deepEqual((await res.json()).turns.slice(0, 1).map(x => [x.role, x.text]), [['user', 'line 1\nline 2']]);
  }
});

test('sessions are not offered as interactive when resident processes are off', async t => {
  const { until, create } = await startApp(t, { AGENTCLEF_RESIDENT_MAX: '0' });
  await create();
  const task = await until(x => x?.liveRun);
  assert.deepEqual([task.interactive, task.startedHere], [false, true]);
});

test('a waiting plan outranks hooks, and a kept plan stays in view after a restart', async t => {
  const { post, until, create, restart } = await startApp(t, { FAKE_TRANSCRIPT: '1' });
  await create();
  const ready = x => x?.id === 'claude:s1' && x.liveRun?.approval;
  let task = await until(ready);
  // The user's own Claude hooks also fire for sessions started here.
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    await post('/api/hook', { agent: 'claude', sessionId: 's1', event, toolName: 'ExitPlanMode' });
    task = await until(ready);
    assert.deepEqual([task.status, task.actionType, task.externalActive], ['attention', 'decision', false]);
  }
  const { token } = task.liveRun.approval;
  assert.equal(await post('/api/tasks/claude%3As1/approval', { token, answer: { step: 'finish' } }), 200);
  const kept = x => x?.liveRun?.status !== 'running' && x?.actionType === 'review';
  task = await until(kept);
  const shown = x => [x.status, x.fullSummary, x.lastUserPrompt, x.externalActive];
  const expected = ['attention', '# P', 'x', false];
  assert.deepEqual(shown(task), expected);
  await restart();
  task = await until(kept);
  assert.equal(task.liveRun, undefined);
  assert.deepEqual(shown(task), expected);
  // Nothing else is using the session, so the next prompt needs no confirmation.
  assert.equal(await post('/api/tasks/claude%3As1/prompt', { prompt: 'again', permissionMode: 'readonly' }), 202);
});

// The transcript alone would say that the session is settled, or that it still runs.
for (const [stop, alone] of [['end_turn', 'done'], ['tool_use', 'running']]) test(`a request and the end of a run from here are certain, although the transcript looks changed (${alone})`, async t => {
  const odd = { id: 'm', stop_reason: stop, content: [{ type: 'brand_new' }] };
  const { url, post, until, create, restart } = await startApp(t, { FAKE_TRANSCRIPT: '1', FAKE_MESSAGE: JSON.stringify(odd) });
  await create();
  const listed = x => x?.id === 'claude:s1';
  let task = await until(x => listed(x) && x.liveRun?.approval && 'statusBasis' in x);
  assert.deepEqual([task.status, task.actionType, task.statusBasis], ['attention', 'decision', null]);
  assert.equal(await post('/api/tasks/claude%3As1/approval', { token: task.liveRun.approval.token, answer: { step: 'approve', permissionMode: 'default' } }), 200);
  task = await until(x => x?.liveRun?.status === 'done' && 'statusBasis' in x);
  assert.deepEqual([task.status, task.actionType, task.statusBasis], ['attention', 'review', null]);
  const patch = body => fetch(`${url}/api/tasks/claude%3As1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const shown = async () => { const x = await until(x => x?.id === 'claude:s1'); return [x.status, x.statusBasis]; };
  await patch({ acknowledgedAt: task.updatedAt });
  assert.deepEqual(await shown(), ['done', null], 'confirmed');
  await patch({ acknowledgedAt: null });
  assert.deepEqual(await shown(), ['attention', null], 'taken back');
  // The run is forgotten, so only the transcript is left to judge by.
  await restart();
  assert.deepEqual(await shown(), [alone, 'suspect']);
  if (alone === 'running') return;
  await patch({ acknowledgedAt: task.updatedAt });
  assert.deepEqual(await shown(), ['done', null], 'confirmed');
});

// Once "arm" exists, the first refresh is held until the new task has its real ID, and every
// later one until "release" exists. The next snapshot sent is then the one that saw the change.
const HELD_SOURCE = `import fs from 'node:fs';
const file = name => new URL('../../' + name, import.meta.url);
const until = async check => { while (!check()) await new Promise(resolve => setTimeout(resolve, 5)); };
let first = true;
export const readAntigravityConversation = null;
export async function fetchAntigravityTasks({ prefix }) {
  const tasks = [];
  if (prefix === 'agy') return { available: false, state: 'missing', tasks }; // only the app's history is held
  if (fs.existsSync(file('arm'))) {
    if (first) {
      first = false;
      fs.writeFileSync(file('held'), '');
      await until(() => fs.readFileSync(file('data/store.json'), 'utf8').includes('"claude:s1"'));
      if (process.env.LISTED) tasks.push({ id: 'claude:s1', rawId: 's1', agent: 'Claude', title: 'x', status: 'running',
        cwd: process.cwd(), updatedAt: Date.now(), createdAt: Date.now() });
    } else await until(() => fs.existsSync(file('release')));
  }
  return { available: true, state: 'ok', source: 'test', tasks };
}`;

for (const listed of [false, true]) {
  test(`a refresh under way when a task gets its real ID keeps its details (${listed ? 'listed' : 'not yet listed'})`,
    { timeout: 30000 }, async t => {
      const { dir, url, create } = await startApp(t, listed ? { LISTED: '1' } : {},
        { 'src/adapters/antigravity.mjs': HELD_SOURCE });
      const epic = await fetch(url + '/api/epics', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{"name":"E"}' }).then(r => r.json());
      const epicId = epic.epic?.id ?? epic.id;
      const stream = await fetch(url + '/api/stream');
      fs.writeFileSync(path.join(dir, 'arm'), '');
      const held = fetch(url + '/api/state');
      while (!fs.existsSync(path.join(dir, 'held'))) await new Promise(resolve => setTimeout(resolve, 5));
      const created = create({ epicId });

      let text = '';
      let task;
      const decoder = new TextDecoder();
      for await (const chunk of stream.body) {
        text += decoder.decode(chunk, { stream: true });
        const events = text.split('\n\n');
        text = events.pop();
        task = events.map(e => JSON.parse(e.slice('data: '.length)).tasks.find(x => x.id === 'claude:s1')).find(Boolean);
        if (task) break;
      }
      fs.writeFileSync(path.join(dir, 'release'), '');
      await Promise.all([held, created]);
      assert.deepEqual([task.interactive, task.title, task.epicId], [true, 'T', epicId]);
    });
}
