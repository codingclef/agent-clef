// A message for a run in progress. The order of the CLI messages is the one seen with Claude 2.1.358,
// Codex 0.180.0 and agy 1.6.6.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from '../src/session-manager.mjs';

async function start(t, agent, { replay = true, timeout = 30_000, schedule } = {}) {
  let child;
  const pool = new SessionManager({ grace: 10, timeout, launch(cmd, args) {
    child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), sent: [], args,
      kill(signal) { this.signalCode = signal; queueMicrotask(() => this.emit('close', null, signal)); },
    });
    child.stdin.on('data', (chunk) => child.sent.push(JSON.parse(String(chunk))));
    return child;
  } });
  t.after(() => pool.shutdown());
  const run = { ends: [], settled: [], stopped: false, delivered: 0 };
  const agy = agent === 'Gemini';
  const spec = { agent, rawId: 'abc', replay, agy: agy ? { file: 'agy' } : undefined, id: 'x:abc', cwd: process.cwd(),
    text: 'hello', images: [], options: [], permissionMode: 'default' };
  await pool.run({ spec, attach: (s) => { run.s = s; }, delivered: () => { run.delivered++; }, log() {}, claude() {}, chunk() {}, bind() {},
    stopped: () => run.stopped, finish: (...end) => run.ends.push(end), approval: (view) => { run.view = view; } });
  if (schedule) spec.schedule = {};
  const out = (msg) => child.stdout.write(`${JSON.stringify(agy ? { jsonrpc: '2.0', ...msg } : msg)}\n`);
  if (agent === 'Claude') {
    out({ type: 'control_response', response: { request_id: child.sent[0].request_id, subtype: 'success' } });
    out({ type: 'system', session_id: 'abc' });
  } else if (agy) {
    out({ id: 1, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    out({ id: 2, result: { modes: { currentModeId: 'default' } } });
  } else {
    out({ id: 1, result: {} });
    out({ id: 2, result: { thread: { id: 'abc' } } });
    out({ id: 3, result: { turn: { id: 'one' } } });
  }
  return { ...run, run, pool, child, out,
    steer: (text) => { pool.steer(run.s, { text, images: ['/tmp/a.png'] }, (delivered) => run.settled.push([text, delivered])); return child.sent.at(-1); } };
}
const done = { type: 'result', subtype: 'success', session_id: 'abc' };
const read = ({ uuid }) => ({ type: 'user', isReplay: true, uuid });
const turnEnd = { method: 'turn/completed', params: { threadId: 'abc', turn: { id: 'one', status: 'completed' } } };
const refused = { code: -32600, message: 'no active turn to steer' };
const endTurn = { stopReason: 'end_turn' };

test('Claude: a message counts once it is read, in this turn or in the next one', async (t) => {
  const { run, child, out, steer } = await start(t, 'Claude');
  assert.ok(child.args.includes('--replay-user-messages'));
  const one = steer('one');
  const two = steer('two');
  assert.deepEqual(run.settled, []);
  out(read(one));
  assert.deepEqual(run.settled, [['one', true]]);
  out(done);
  assert.deepEqual(run.ends, [], 'the unread message starts another turn');
  out({ type: 'system', subtype: 'init', session_id: 'abc' });
  out(read(two));
  out(done);
  assert.deepEqual(run.settled, [['one', true], ['two', true]]);
  assert.deepEqual(run.ends, [[null, undefined]]);
  assert.equal(run.delivered, 1, 'it is no new run');
});

test('Claude: a stop takes back what is unread before it interrupts', async (t) => {
  const { run, pool, child, out, steer } = await start(t, 'Claude');
  const { uuid } = steer('one');
  run.stopped = true;
  pool.stop(run.s);
  const [cancel, interrupt] = child.sent.slice(-2);
  assert.deepEqual(cancel.request, { subtype: 'cancel_async_message', message_uuid: uuid });
  assert.equal(interrupt.request.subtype, 'interrupt');
  out({ type: 'control_response', response: { subtype: 'success', request_id: cancel.request_id, response: { cancelled: true } } });
  assert.deepEqual(run.settled, [['one', false]]);
  out({ type: 'result', subtype: 'error_during_execution', session_id: 'abc', is_error: true });
  assert.equal(run.ends.length, 1);
});

test('Claude: a failed turn ends the run and leaves an unread message in doubt', async (t) => {
  const { run, out, steer } = await start(t, 'Claude');
  steer('one');
  out({ ...done, is_error: true, result: 'limit' });
  assert.deepEqual([run.settled, run.ends], [[['one', null]], [['limit', undefined]]]);
});

test('Claude: a turn that never starts does not keep the run going forever', async (t) => {
  const { run, out, steer } = await start(t, 'Claude', { timeout: 30 });
  steer('one');
  out(done);
  await delay(200);
  assert.deepEqual(run.settled, [['one', null]]);
  assert.match(run.ends[0][0], /시간 초과/);
});

test('Claude: the next turn may take as long as it needs', async (t) => {
  const { run, out, steer } = await start(t, 'Claude', { timeout: 200 });
  const one = steer('one');
  out(done);
  out({ type: 'system', subtype: 'init', session_id: 'abc' });
  out(read(one));
  await delay(500);
  assert.deepEqual(run.ends, []);
  out(done);
  assert.deepEqual(run.ends, [[null, undefined]]);
});

test('Claude: without the option that reports reading, nothing is delivered', async (t) => {
  const { run, child, pool, steer } = await start(t, 'Claude', { replay: false });
  assert.ok(!child.args.includes('--replay-user-messages'));
  assert.equal(pool.canSteer(run.s), false);
  assert.throws(() => steer('one'), { statusCode: 409 });
});

const inConversation = (text) => ({ method: 'item/completed', params: { threadId: 'abc', turnId: 'one', item: { type: 'userMessage', content: [{ type: 'text', text }] } } });

test('Codex: a message counts once it is part of the conversation, and a refusal ends nothing', async (t) => {
  const { run, out, steer } = await start(t, 'Codex');
  const one = steer('one');
  assert.deepEqual([one.method, one.params.expectedTurnId, one.params.input[1].type], ['turn/steer', 'one', 'localImage']);
  out({ id: one.id, result: { turnId: 'one' } });
  out(inConversation('hello'));
  assert.deepEqual(run.settled, [], 'accepted is not enough');
  out(inConversation('one'));
  out({ id: steer('two').id, error: refused });
  assert.deepEqual([run.settled, run.ends], [[['one', true], ['two', false]], []]);
  out(turnEnd);
  assert.deepEqual(run.ends, [[null, undefined]]);
  assert.ok(!run.s.retiring);
});

test('Codex: a turn that ends first waits for the answer to the message, but not forever', async (t) => {
  for (const [answer, settled] of [[{ error: refused }, false], [{ result: { turnId: 'one' } }, null], [null, null]]) {
    const { run, out, steer } = await start(t, 'Codex', answer ? {} : { timeout: 30 });
    const { id } = steer('one');
    out(turnEnd);
    assert.deepEqual(run.ends, []);
    if (answer) out({ id, ...answer });
    else await delay(200);
    assert.deepEqual([run.settled, run.ends], [[['one', settled]], [[null, undefined]]]);
    assert.ok(!run.s.retiring);
  }
});

const update = (sessionUpdate, over) => ({ method: 'session/update', params: { sessionId: 'abc', update: { sessionUpdate, ...over } } });
const tool = (status, toolCallId = 't1') => update(status === 'in_progress' ? 'tool_call' : 'tool_call_update', { toolCallId, title: 'sleep', status });
const says = (text) => update('agent_message_chunk', { content: { type: 'text', text } });

test('Antigravity: the prompt before a message ends at once, but the run only with the last one', async (t) => {
  const { run, child, out, steer } = await start(t, 'Gemini');
  const first = child.sent.at(-1).id;
  const one = steer('one').id;
  out({ id: first, result: endTurn });
  const two = steer('two').id;
  out({ id: one, result: endTurn });
  assert.deepEqual([run.settled, run.ends], [[], []], 'accepted is not enough');
  out({ id: two, result: endTurn });
  assert.deepEqual([run.settled, run.ends], [[['one', true], ['two', true]], [[null, 'done']]]);
});

test('Antigravity: a message counts once the agent goes on after its last tool', async (t) => {
  const { run, child, out, steer } = await start(t, 'Gemini');
  const first = child.sent.at(-1).id;
  out(tool('in_progress'));
  out(tool('in_progress', 't2'));
  steer('one');
  out({ id: first, result: endTurn });
  out(says('still the old answer'));
  out(tool('completed'));
  out(says('waiting for the other tool'));
  assert.deepEqual(run.settled, []);
  out(tool('completed', 't2'));
  assert.deepEqual(run.settled, []);
  out(update('agent_thought_chunk', { content: { type: 'text', text: 'hm' } }));
  assert.deepEqual([run.settled, run.ends], [[['one', true]], []]);
});

test('Antigravity: a quota notice in answer to a message is no result', async (t) => {
  const { run, child, out, steer } = await start(t, 'Gemini');
  const first = child.sent.at(-1).id;
  out(says('Work finished.'));
  const { id } = steer('one');
  out({ id: first, result: endTurn });
  out(says('⚠ Individual quota reached'));
  out({ id, result: endTurn });
  assert.match(run.ends[0][0], /한도/);
});

test('Antigravity: a refused message goes back, whether the run goes on or has just ended', async (t) => {
  for (const over of [false, true]) {
    const { run, child, out, steer } = await start(t, 'Gemini');
    const first = child.sent.at(-1).id;
    const { id } = steer('one');
    if (over) out({ id: first, result: endTurn });
    out({ id, error: { code: -32603, message: 'waiting for a permission' } });
    assert.deepEqual(run.settled, [['one', false]]);
    assert.equal(run.ends.length, over ? 1 : 0);
    if (!over) out({ id: first, result: endTurn });
    assert.deepEqual(run.ends, [[null, 'done']]);
  }
});

test('Antigravity: neither another tool nor a late acceptance shows that a message was read', async (t) => {
  const { run, child, out, steer } = await start(t, 'Gemini');
  const first = child.sent.at(-1).id;
  out(tool('in_progress'));
  steer('one');
  out(tool('completed')); // taken only after this
  out({ id: first, result: endTurn });
  out(update('tool_call_update', { toolCallId: 't1' })); // only more output
  out(says('the step that was already on its way'));
  out(tool('in_progress', 't2'));
  out(tool('completed', 't2'));
  out(tool('in_progress', 't3'));
  assert.deepEqual(run.settled, []);
  out(tool('completed', 't3'));
  out(says('ok'));
  assert.deepEqual(run.settled, [['one', true]]);
});

test('Antigravity: a refusal much later still gives the message back', async (t) => {
  const { run, child, out, steer } = await start(t, 'Gemini');
  const first = child.sent.at(-1).id;
  const { id } = steer('one');
  out({ id: first, result: endTurn });
  await delay(1200);
  out({ id, error: { code: -32603, message: 'waiting for a permission' } });
  assert.deepEqual([run.settled, run.ends], [[['one', false]], [[null, 'done']]]);
});

const permission = (id, title = 'rm') => ({ id, method: 'session/request_permission', params: { sessionId: 'abc', toolCall: { toolCallId: 'p' + id, title, rawInput: { command: title } },
  options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } });

test('Antigravity: declining with an unread message ends the run although agy never answers again', async (t) => {
  for (const answers of [true, false]) {
    const { run, pool, child, out, steer } = await start(t, 'Gemini', { timeout: 50 });
    const first = child.sent.at(-1).id;
    const { id } = steer('one');
    out({ id: first, result: endTurn });
    out(tool('in_progress', 'p70'));
    out(tool('in_progress', 'p71'));
    out(permission(70));
    out(permission(71));
    pool.answer(run.s, run.view.token, false);
    out(tool('failed', 'p70'));
    await delay(150);
    assert.deepEqual(run.ends, [], 'the other request still waits');
    pool.answer(run.s, run.view.token, false);
    out(tool('failed', 'p71'));
    if (answers) out({ id, result: endTurn });
    else await delay(200);
    assert.deepEqual([run.settled, run.ends], [[['one', null]], [[null, 'declined']]]);
    assert.equal(Boolean(run.s.retiring), !answers, 'a silent session is not used again');
  }
});

test('Antigravity: an agent that goes on after a refusal keeps its run', async (t) => {
  const { run, pool, child, out, steer } = await start(t, 'Gemini', { timeout: 50 });
  const first = child.sent.at(-1).id;
  const { id } = steer('one');
  out({ id: first, result: endTurn });
  out(tool('in_progress', 'p70'));
  out(permission(70));
  pool.answer(run.s, run.view.token, false);
  out(tool('failed', 'p70'));
  out(says('Then I leave it.'));
  await delay(200);
  assert.deepEqual([run.settled, run.ends], [[['one', true]], []]);
  out({ id, result: endTurn });
  assert.deepEqual(run.ends, [[null, 'done']]);
});

test('Antigravity: a quoted quota notice ends nothing', async (t) => {
  const { run, child, out, steer } = await start(t, 'Gemini');
  const first = child.sent.at(-1).id;
  const { id } = steer('one');
  out({ id: first, result: endTurn });
  out(says('The log says:\n'));
  out(says('⚠ Individual quota reached\n'));
  out(says('That is fixed now.'));
  out({ id, result: endTurn });
  assert.deepEqual(run.ends, [[null, 'done']]);
});

test('Codex: the prompt of the run is not taken for a message with the same words', async (t) => {
  const { run, out, steer } = await start(t, 'Codex');
  const { id } = steer('hello');
  out({ id, result: { turnId: 'one' } });
  out(inConversation('hello'));
  assert.deepEqual(run.settled, []);
  out(inConversation('hello'));
  assert.deepEqual(run.settled, [['hello', true]]);
});

test('Antigravity: a message that a stop came before is in doubt', async (t) => {
  for (const stopReason of ['cancelled', 'end_turn']) {
    const { run, pool, child, out, steer } = await start(t, 'Gemini');
    const first = child.sent.at(-1).id;
    const { id } = steer('one');
    out({ id: first, result: endTurn });
    run.stopped = true;
    pool.stop(run.s);
    out({ id, result: { stopReason } });
    assert.deepEqual([run.settled, run.ends], [[['one', null]], [[null, stopReason === 'cancelled' ? 'stopped' : 'done']]]);
  }
});

test('nothing is delivered while the agent waits for an answer, after a stop or to a scheduled run', async (t) => {
  const { run, pool, out, steer } = await start(t, 'Codex');
  out({ id: 9, method: 'item/commandExecution/requestApproval', params: { command: 'ls', turnId: 'one', threadId: 'abc' } });
  assert.throws(() => steer('one'), { statusCode: 409 });
  pool.answer(run.s, run.view.token, true);
  steer('two');
  run.stopped = true;
  assert.throws(() => steer('three'), { statusCode: 409 });
  const scheduled = await start(t, 'Codex', { schedule: true });
  assert.throws(() => scheduled.steer('one'), { statusCode: 409 });
});

test('a CLI that dies leaves the message in doubt', async (t) => {
  for (const agent of ['Claude', 'Codex', 'Gemini']) {
    const { run, child, steer } = await start(t, agent);
    steer('one');
    child.emit('close', 1, null);
    assert.deepEqual(run.settled, [['one', null]], agent);
    assert.equal(run.ends.length, 1);
  }
});
