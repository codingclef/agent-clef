import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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
    const r = { results: [], modes: [], stopped: false, messages: [] };
    const options = { readonly: ['--permission-mode', 'plan'], workspace_auto: ['--permission-mode', 'acceptEdits'] }[permissionMode] || [];
    await pool.run({
      spec: { agent: 'Claude', rawId, id: 'claude:' + rawId, cwd: process.cwd(), text: 'hello', images: [], options, permissionMode },
      attach: s => { r.s = s; r.child = s.child; },
      log() {}, claude: msg => r.messages.push(msg), stopped: () => r.stopped, bind() {}, once() {},
      finish: error => r.results.push(error), approval: view => { r.view = view; },
      permission: mode => r.modes.push(mode), plan: text => { r.plan = text; },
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
  assert.equal(r.plan, PLAN.plan);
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
  r.child.send({ type: 'result', session_id: 'def', is_error: true });
  assert.deepEqual(r.results, [null]);
  assert.notEqual((await run('default', 'def')).child, r.child);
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
