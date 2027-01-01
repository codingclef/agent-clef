// Follow-ups that wait for a run: sent once, in order, one at a time, and only after a run that ended well.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID = 'claude:src1';
const API = `/api/tasks/${encodeURIComponent(ID)}`;

// Works on a prompt with HOLD until the test writes the file "go". ANSWER:x makes x its answer.
const FAKE_CLAUDE = `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.HOME;
if (process.argv.includes('agents')) {
  if (!fs.existsSync(home + '/agents')) process.exit(1);
  if (process.argv.includes('--help')) { console.log('Usage: claude agents --json '); process.exit(); }
  const status = fs.readFileSync(home + '/agents', 'utf8');
  if (status === 'broken') process.exit(1);
  console.log(JSON.stringify(status === 'none' ? [] : [{ sessionId: 'src1', status, waitingFor: 'permission prompt' }]));
  fs.appendFileSync(home + '/asked', status + '\\n');
  process.exit();
}
if (process.argv.includes('--help')) { console.log('--input-format --permission-prompt-tool --replay-user-messages'); process.exit(); }
const id = process.argv[process.argv.indexOf('--resume') + 1];
const out = (m) => console.log(JSON.stringify(m));
const log = (type, content) => fs.appendFileSync(home + '/.claude/projects/p/' + id + '.jsonl', JSON.stringify({ type, uuid: String(Math.random()),
  timestamp: new Date().toISOString(), cwd: process.cwd(), message: { role: type, content, stop_reason: 'end_turn' } }) + '\\n');
let busy = false;
// A message for the running turn is read when the test writes "read", or else in a turn of its own.
let late = [];
const read = (m) => { out({ type: 'user', isReplay: true, uuid: m.uuid, message: m.message }); fs.appendFileSync(home + '/read.txt', m.message.content + '\\n'); };
async function work(text) {
  fs.appendFileSync(home + '/prompts.txt', JSON.stringify({ text, overlap: busy, args: process.argv.slice(2), pid: process.pid }) + '\\n');
  busy = true;
  log('user', text);
  out({ type: 'system', subtype: 'init', session_id: id });
  while ((text.includes('HOLD') && !fs.existsSync(home + '/go')) || text.includes('WAIT')) {
    if (!fs.existsSync(home)) process.exit(); // the test is over
    if (fs.existsSync(home + '/read')) late.splice(0).forEach(read);
    await new Promise((r) => setTimeout(r, 20));
  }
  const result = text.match(/ANSWER:(.*)/s)?.[1] || 'ok';
  busy = false;
  if (text.includes('FAIL')) return out({ type: 'result', session_id: id, is_error: true, result: 'broken' });
  log('assistant', [{ type: 'text', text: result }]);
  out({ type: 'result', session_id: id, subtype: 'success', result });
  const next = late.shift();
  if (next) { read(next); work(next.message.content); }
}
if (process.argv.includes('--input-format')) {
  createInterface({ input: process.stdin }).on('close', () => fs.existsSync(home + '/ends') && process.exit()).on('line', async (l) => {
    const m = JSON.parse(l);
    while (fs.existsSync(home + '/slow')) await new Promise((r) => setTimeout(r, 20)); // still starting
    if (fs.existsSync(home + '/mute')) return;
    if (m.request?.subtype === 'cancel_async_message') {
      const cancelled = late.some((x) => x.uuid === m.request.message_uuid);
      late = late.filter((x) => x.uuid !== m.request.message_uuid);
      return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { cancelled } } });
    }
    if (m.type === 'user' && busy) return late.push(m);
    if (m.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } });
    if (m.type === 'user') work([].concat(m.message.content).map((x) => x.text ?? x).join(''));
  });
} else work(fs.readFileSync(0, 'utf8'));
`;

async function startApp(t, { resident = true, store = {}, agents, patch } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clef-queue-한글 ')));
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  patch?.(dir);
  for (const name of ['bin', 'work', 'data', '.claude/projects/p']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, 'bin', 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  if (agents) fs.writeFileSync(path.join(dir, 'agents'), agents); // what "claude agents" says about the session
  const file = path.join(dir, '.claude/projects/p/src1.jsonl');
  const line = (type, content) => JSON.stringify({ type, uuid: type, timestamp: new Date(Date.now() - 60000).toISOString(),
    cwd: path.join(dir, 'work'), message: { role: type, content, stop_reason: 'end_turn' } });
  fs.writeFileSync(file, `${line('user', 'GOAL')}\n${line('assistant', [{ type: 'text', text: 'first' }])}\n`);
  const storeFile = path.join(dir, 'data', 'store.json');
  fs.writeFileSync(storeFile, JSON.stringify({ epics: [], settings: { notifyMacOS: false },
    taskMeta: { [ID]: { note: 'keep me', ...(resident && { origin: 'agent-clef' }), ...store } } }));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  let child;
  const serve = () => {
    child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
      env: { HOME: dir, PORT: String(port), PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`, AGENTCLEF_NOTIFY: 'off' } });
  };
  const quit = async (signal = 'SIGTERM') => {
    if (child.exitCode == null && !child.signalCode) { child.kill(signal); await once(child, 'exit'); }
  };
  t.after(async () => { fs.writeFileSync(path.join(dir, 'go'), ''); await quit(); await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const call = async (target, body, method = body ? 'POST' : 'GET') => {
    const origin = `http://127.0.0.1:${port}`;
    const res = await fetch(origin + target, { method, headers: { 'content-type': 'application/json', origin }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const until = async (check, ms = 10_000) => {
    let task;
    for (const end = Date.now() + ms; Date.now() < end && child.exitCode == null && !child.signalCode;) {
      task = await call('/api/state').then((r) => r.data.tasks?.find((x) => x.id === ID), () => null);
      if (task && check(task)) return task;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return assert.fail(`timed out: ${JSON.stringify({ queue: task?.queue, run: task?.liveRun })}`);
  };
  const start = async () => { serve(); await until(() => true, 60_000); }; // a busy computer takes seconds to start
  await start();
  const sent = () => (fs.existsSync(path.join(dir, 'prompts.txt')) ? fs.readFileSync(path.join(dir, 'prompts.txt'), 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : []);
  return {
    dir, call, until, sent, quit,
    texts: () => sent().map((x) => x.text),
    meta: () => JSON.parse(fs.readFileSync(storeFile, 'utf8')).taskMeta[ID],
    start: async (prompt, over) => { assert.equal((await call(`${API}/prompt`, { prompt, ...over })).status, 202); await until((x) => x.liveRun?.prompt === prompt && sent().some((y) => y.text === prompt)); },
    resume: async (seen) => {
      const { queue } = seen || (await call('/api/state')).data.tasks.find((x) => x.id === ID);
      return call(`${API}/queue/resume`, { held: queue?.held, first: queue?.items[0]?.id, ended: queue?.ended });
    },
    add: (prompt, over) => call(`${API}/queue`, { prompt, ...over }),
    go: () => fs.writeFileSync(path.join(dir, 'go'), ''),
    // A CLI that outlived its server keeps the session, so nothing can be sent before it has ended.
    gone: async () => {
      const alive = ({ pid }) => { try { return process.kill(pid, 0); } catch { return false; } };
      for (let i = 0; i < 400 && sent().some(alive); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.ok(!sent().some(alive), 'the old CLI has ended');
    },
    // Only when nothing runs and nothing is being checked is a new message refused as "queue_idle".
    settled: async () => {
      for (let i = 0; i < 200; i++) {
        const { data } = await call(`${API}/queue`, { prompt: 'probe' });
        if (data.code === 'queue_idle') return;
        const { queue } = (await call('/api/state')).data.tasks.find((x) => x.id === ID);
        for (const { id, prompt } of queue?.items || []) if (prompt === 'probe') await call(`${API}/queue/${id}`, undefined, 'DELETE');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail('never idle');
    },
    restart: async (signal) => { await quit(signal); await start(); },
  };
}
const idle = (x) => x.liveRun?.status !== 'running';

for (const resident of [true, false]) {
  test(`messages follow in order, one at a time (${resident ? 'resident' : 'one-shot'} CLI)`, async (t) => {
    const app = await startApp(t, { resident });
    assert.equal((await app.add('too early')).data.code, 'queue_idle');
    await app.start('HOLD 1');
    assert.equal((await app.add('two', { permissionMode: 'readonly' })).status, 202);
    assert.equal((await app.add('three', { sendId: 'send-3' })).status, 202);
    const shown = await app.until((x) => x.queue?.items.length === 2);
    assert.deepEqual(shown.queue.items.map((item) => item.sendId), [undefined, 'send-3']);
    assert.equal(shown.queue.held, null);
    assert.deepEqual(app.texts(), ['HOLD 1'], 'nothing reaches the run in progress');
    app.go();
    assert.equal((await app.until((x) => idle(x) && x.liveRun?.prompt === 'three')).liveRun.sendId, 'send-3');
    assert.deepEqual(app.texts(), ['HOLD 1', 'two', 'three']);
    assert.ok(app.sent().every((x) => !x.overlap));
    if (!resident) {
      assert.ok(app.sent()[1].args.includes('plan'), 'the permission chosen for the message');
      assert.ok(!app.sent()[2].args.includes('plan'));
    }
    assert.equal(app.meta().queue, undefined);
    assert.equal(app.meta().note, 'keep me');
  });
}

test('a message can be taken out until it is sent, and the queue has a limit', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  for (const prompt of ['a', 'b', 'c', 'd', 'e']) await app.add(prompt, { model: 'opus' });
  assert.equal((await app.add('f')).data.code, 'queue_full');
  const { queue } = await app.until((x) => x.queue?.items.length === 5);
  const remove = (i) => app.call(`${API}/queue/${queue.items[i].id}`, undefined, 'DELETE');
  const { item } = (await remove(1)).data;
  assert.deepEqual([item.prompt, item.model, item.permissionMode], ['b', 'opus', 'default']);
  assert.equal((await remove(1)).data.code, 'queue_gone');
  for (const i of [0, 2, 3]) await remove(i);
  assert.equal((await app.add(' ')).status, 400);
  assert.equal((await app.add('x', { permissionMode: 'everything' })).status, 400);
  app.go();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'e');
  assert.deepEqual(app.texts(), ['HOLD', 'e']);
  assert.equal((await remove(4)).data.code, 'queue_gone');
});

for (const [name, answer] of [['a question', 'Delete the data?'], ['a status tag', 'Done. <!-- clef:status=decision | action=pick -->'],
  ['a question despite its tag', '지울까요?\n<!-- clef:status=review | summary=done -->'],
  ['a question before its options', 'Which one?\n1. A\n2. B\n3. C\n4. D'],
  ['a question before more text', 'Delete it? Let me know.\n<!-- clef:status=review | summary=done -->'],
  ['a request for a reply', 'Reply YES to delete the database.'], ['답변 요청', '삭제해도 되는지 답변해 주세요.'],
  ['a missing approval', 'Ready. I need your approval before I drop the table.'],
  ['선택 요청 뒤의 목록', '어느 쪽으로 할지 정해 주세요.\n1. 가\n2. 나\n3. 다\n4. 라']]) {
  test(`${name} holds the messages until the user goes on`, async (t) => {
    const app = await startApp(t);
    await app.start(`HOLD ANSWER:${answer}`);
    await app.add('go ahead');
    app.go();
    await app.until((x) => idle(x) && x.queue?.held === 'question');
    await app.start('no');
    await app.until(idle);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(app.texts().length, 2, 'answering does not release them');
    assert.equal((await app.resume()).status, 200);
    await app.until((x) => idle(x) && x.liveRun?.prompt === 'go ahead');
    assert.deepEqual(app.texts().slice(1), ['no', 'go ahead']);
  });
}

test('the page can tell which messages arrived, also after later ones and a restart', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD one', { sendId: 'a' });
  assert.equal((await app.add('two', { sendId: 'b' })).status, 202);
  assert.deepEqual((await app.until((x) => x.queue)).sentIds, ['a', 'b']);
  app.go();
  await app.until((x) => !x.queue && x.liveRun?.status !== 'running' && app.texts().includes('two'));
  await app.restart();
  assert.deepEqual((await app.until(() => true)).sentIds, ['a', 'b']);
});

test('one message that two tabs send waits or runs once', async (t) => {
  const app = await startApp(t);
  const wait = path.join(app.dir, 'slow');
  fs.writeFileSync(wait, ''); // the CLI is still starting: nothing has arrived yet
  assert.equal((await app.call(`${API}/prompt`, { prompt: 'HOLD one', sendId: 'a' })).status, 202);
  const again = (rest) => app.call(API + rest, { prompt: 'HOLD one', sendId: 'a' });
  // The run may still end before the CLI has the message, so nobody hears that it arrived.
  for (const rest of ['/queue', '/prompt']) assert.equal((await again(rest)).data.code, 'send_pending', 'the other tab sees a run by now');
  await app.call(`${API}/stop`, {});
  await app.until(idle);
  assert.deepEqual([app.texts(), app.meta().sent], [[], undefined]);
  fs.rmSync(wait);
  assert.equal((await again('/prompt')).data.duplicate, undefined, 'it never arrived, so it goes out now');
  await app.until(() => app.texts().length === 1);
  for (const rest of ['/queue', '/prompt']) {
    const { status, data } = await again(rest);
    assert.deepEqual([status, data.duplicate, data.queued], [202, true, false], rest);
  }
  const both = await Promise.all([app.add('two', { sendId: 'b' }), app.add('two', { sendId: 'b' })]);
  assert.deepEqual(both.map(({ status, data }) => [status, data.queued]), [[202, undefined], [202, true]]);
  assert.equal((await app.add('two', { sendId: 'c' })).data.duplicate, undefined, 'the same words on purpose');
  assert.equal((await app.until((x) => x.queue)).queue.items.length, 2);
  app.go();
  await app.until((x) => idle(x) && !x.queue && app.texts().length === 3);
  // It left first without an image that it has by now. What was sent with that one is known under both IDs.
  const image = async (sendId, messageId) => (await app.call(`${API}/prompt`, { prompt: 'two', sendId, messageId })).data;
  assert.deepEqual([await image('b', 'b2')].map(({ duplicate, whole }) => [duplicate, whole]), [[true, false]]);
  assert.equal((await image('d', 'd2')).duplicate, undefined);
  const { liveRun } = await app.until((x) => idle(x) && app.texts().length === 4);
  assert.deepEqual([liveRun.sendId, liveRun.messageId], ['d', 'd2'], 'the run tells it as soon as the list of what was sent');
  for (const ids of [['d', 'd2'], ['d2']]) assert.deepEqual([await image(...ids)].map(({ duplicate, whole }) => [duplicate, whole]), [[true, true]]);
  // A third try with yet another image: the page hears which of the earlier ones arrived.
  const third = (await app.call(`${API}/prompt`, { prompt: 'two', sendId: 'd', messageId: 'd3', tries: ['d1', 'd2', 5] })).data;
  assert.deepEqual([third.duplicate, third.whole, third.arrived], [true, false, ['d2']]);
  assert.equal((await app.call(`${API}/prompt`, { prompt: 'two', sendId: 'b' })).data.duplicate, true);
  await app.restart();
  assert.equal((await app.call(`${API}/prompt`, { prompt: 'two', sendId: 'b' })).data.duplicate, true);
  assert.deepEqual(app.texts(), ['HOLD one', 'two', 'two', 'two']);
});

test('a request that is stuck does not keep its message from being sent, and adds no second one when it goes on', async (t) => {
  const app = await startApp(t, { patch: (dir) => {
    const edit = (name, from, to) => {
      const file = path.join(dir, name);
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.includes(from), from);
      fs.writeFileSync(file, text.replace(from, () => to));
    };
    edit('src/server.mjs', 'const STUCK_MS = 30 * 1000;', 'const STUCK_MS = 3000;');
    edit('src/adapters/index.mjs', "collect('Codex', fetchCodexTasks,", `collect('Codex', async (options) => {
      const fs = (await import('node:fs')).default;
      const [hang, free] = ${JSON.stringify(['hang', 'free'].map((name) => path.join(dir, name)))};
      if (fs.existsSync(hang)) {
        fs.rmSync(hang);
        while (!fs.existsSync(free)) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return fetchCodexTasks(options);
    },`);
  } });
  const send = () => app.call(`${API}/prompt`, { prompt: 'x', sendId: 'm', force: true });
  fs.writeFileSync(path.join(app.dir, 'hang'), '');
  let stuck = true;
  const first = send().finally(() => { stuck = false; });
  while (fs.existsSync(path.join(app.dir, 'hang'))) await pause(10);
  const second = await send();
  assert.deepEqual([second.status, second.data.duplicate, stuck], [202, undefined, true]);
  await app.until((x) => idle(x) && app.texts().length === 1);
  fs.writeFileSync(path.join(app.dir, 'free'), '');
  assert.equal((await first).data.duplicate, true);
  await pause(300);
  assert.deepEqual(app.texts(), ['x']);
});

test('stopping and a failed run hold the messages', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('next');
  await app.call(`${API}/stop`, {});
  await app.until((x) => idle(x) && x.queue?.held === 'stopped');
  app.go();
  await app.start('FAIL');
  await app.until((x) => x.liveRun?.status === 'error');
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next');

  fs.rmSync(path.join(app.dir, 'go'));
  await app.start('HOLD FAIL');
  await app.add('after');
  app.go();
  await app.until((x) => x.queue?.held === 'error');
  assert.equal(app.texts().filter((x) => x === 'after').length, 0);
});

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`after a restart (${signal}) the messages are still there, on hold`, async (t) => {
    const app = await startApp(t);
    await app.start('HOLD');
    await app.add('next');
    await app.restart(signal);
    const task = await app.until((x) => x.queue);
    assert.deepEqual([task.queue.held, task.queue.items[0].prompt], ['restart', 'next']);
    // After SIGKILL the CLI is still at work without us, which the user is asked about.
    const alone = signal === 'SIGKILL';
    if (alone) assert.equal((await app.call(`${API}/prompt`, { prompt: 'hello' })).data.code, 'external_active');
    app.go();
    await app.gone();
    await app.start('hello', { force: alone });
    await app.until(idle);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(!app.texts().includes('next'));
  });
}

test('without the conversation record the messages are shown whole, can be deleted and are never sent', async (t) => {
  const app = await startApp(t);
  const long = 'x'.repeat(900);
  await app.start('HOLD');
  await app.add(long);
  await app.add('two');
  assert.equal((await app.until((x) => x.queue?.items.length === 2)).queue.items[0].prompt.length, 501, 'shortened as long as it can be edited');
  await app.quit('SIGKILL');
  app.go();
  await app.gone();
  fs.rmSync(path.join(app.dir, '.claude/projects/p/src1.jsonl'));
  await app.restart();
  const { queue } = await app.until((x) => x.recoveryOnly && x.queue);
  assert.deepEqual([queue.held, queue.items.map((x) => x.prompt)], ['restart', [long, 'two']]);
  await app.resume();
  await app.until((x) => x.queue?.held === 'refused');
  assert.deepEqual(app.texts(), ['HOLD']);
  assert.equal((await app.call(`${API}/queue/${queue.items[0].id}`, undefined, 'DELETE')).data.item.prompt, long);
  assert.deepEqual((await app.until((x) => x.queue?.items.length === 1)).queue.items[0].prompt, 'two');
});

test('a session deleted in its app shows the messages whole and lets them be deleted', async (t) => {
  const long = 'x'.repeat(900);
  const app = await startApp(t, { store: { queue: { held: 'stopped', items: [{ id: 'a', prompt: long }, { id: 'b', prompt: 'two' }] } } });
  const record = path.join(app.dir, 'Library/Application Support/Claude/claude-code-sessions/account/org/local_src1.json');
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ cliSessionId: 'src1', isArchived: false }));
  for (let i = 0; i < 400 && !app.meta().sourceRecord; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(app.meta().sourceRecord, 'the session was seen in the app');
  fs.unlinkSync(record);
  const { queue } = await app.until((x) => x.sourceDeleted, 30_000);
  assert.deepEqual(queue.items.map((x) => x.prompt), [long, 'two']);
  assert.equal((await app.call(`${API}/queue/a`, undefined, 'DELETE')).data.item.prompt, long);
  assert.deepEqual(app.meta().queue.items.map((x) => x.id), ['b']);
  assert.deepEqual(app.texts(), []);
});

test('a message taken out for editing goes back to its place in a queue that cannot be sent', async (t) => {
  const written = () => app.meta().queue.items.map(({ came, ...item }) => item);
  const items = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, at: i + 1, prompt: id.repeat(3), images: [], permissionMode: 'readonly', model: 'opus', reasoningEffort: 'high' }));
  const app = await startApp(t, { store: { queue: { held: 'stopped', items } } });
  const take = async (id) => (await app.call(`${API}/queue/${id}`, undefined, 'DELETE')).data.item;
  const back = (item, attempt) => app.call(`${API}/queue/return`, { ...item, attempt });
  const b = { ...(await take('b')), prompt: 'changed' };
  assert.deepEqual([(await back(b)).data.code, (await back(b)).status], ['queue_open', 409], 'the text box is still there');

  const transcript = path.join(app.dir, '.claude/projects/p/src1.jsonl');
  const record = path.join(app.dir, 'Library/Application Support/Claude/claude-code-sessions/account/org/local_src1.json');
  const text = fs.readFileSync(transcript);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ cliSessionId: 'src1', isArchived: false }));
  for (let i = 0; i < 400 && !app.meta().sourceRecord; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  fs.unlinkSync(record);
  await app.until((x) => x.sourceDeleted, 30_000);
  assert.equal((await back({ ...b, prompt: ' ' })).status, 400);
  assert.equal((await back({ prompt: 'no id' })).status, 400);
  assert.equal((await back(b)).status, 200);
  assert.equal((await back(b)).status, 200, 'an answer that got lost is asked for again');
  const all = items.map((item) => (item.id === 'b' ? b : item));
  assert.deepEqual(written(), all, 'in its place, with all its choices');
  const c = await take('c');
  await app.restart('SIGKILL');
  await app.until((x) => x.sourceDeleted, 30_000);
  assert.equal((await back(c)).status, 200, 'a restart in between changes nothing');
  assert.deepEqual(written(), all);
  for (let i = 0; i < 2; i++) assert.equal((await back({ ...c, prompt: 'from another tab' }, `tab ${i}`)).status, 200);
  const other = app.meta().queue.items.filter((item) => item.prompt === 'from another tab');
  assert.equal(other.length, 1, 'another text for the same message is kept too, once');
  assert.deepEqual(written().filter((item) => item.id !== other[0].id), all);
  const own = await take('c');
  assert.equal((await back({ ...c, prompt: 'from another tab' }, 'tab 2')).status, 200);
  assert.equal(app.meta().queue.items.filter((item) => item.prompt === 'from another tab').length, 1, 'also when the first one is gone');
  assert.equal((await back(own, 'own')).status, 200);
  await take(other[0].id);
  assert.equal((await back({ ...other[0], prompt: 'changed again' }, 'tab 3')).status, 200);
  assert.equal((await back({ ...c, prompt: 'from another tab' }, 'tab 4')).status, 200);
  const third = app.meta().queue.items.find((item) => item.prompt === 'from another tab');
  assert.ok(third && app.meta().queue.items.some((item) => item.prompt === 'changed again'), 'an edited second text does not stand for the first one');
  await take(third.id);
  await take(other[0].id);
  assert.deepEqual(written(), all);
  const a = await take('a');
  for (let i = 0; i < 2; i++) {
    assert.equal((await back(a, 'x')).status, 200);
    if (!i) await take('a');
  }
  assert.deepEqual(written(), all.slice(1), 'a late second try does not bring back what was deleted since');
  for (const { id } of items.slice(1)) await take(id);
  assert.equal(app.meta().queue, undefined);
  assert.equal((await back(b)).status, 200);
  assert.equal((await app.until((x) => x.queue)).queue.held, 'restart', 'also a queue of its own waits for the user');
  fs.writeFileSync(record, JSON.stringify({ cliSessionId: 'src1', isArchived: false }));
  fs.writeFileSync(transcript, text);
  await app.until((x) => !x.sourceDeleted && !x.sourceUnavailable, 30_000);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(app.texts(), [], 'nothing is sent by itself');
  assert.deepEqual(written(), [b]);
});

test('a message that cannot be sent stays, with the reason', async (t) => {
  const app = await startApp(t, { resident: false });
  await app.start('HOLD');
  await app.add('next');
  fs.renameSync(path.join(app.dir, 'work'), path.join(app.dir, 'moved'));
  app.go();
  const { queue } = await app.until((x) => x.queue?.held === 'refused');
  assert.equal(queue.error, '원래 작업 폴더를 찾을 수 없습니다.');
  assert.equal(queue.items[0].prompt, 'next');
  fs.renameSync(path.join(app.dir, 'moved'), path.join(app.dir, 'work'));
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next');
  assert.equal(app.texts().filter((x) => x === 'next').length, 1);
});

test('pressing "continue" twice sends the message once', async (t) => {
  const app = await startApp(t, { store: { queue: { held: 'stopped', items: [{ id: 'a', prompt: 'one' }, { id: 'b', prompt: 'HOLD two' }] } } });
  const seen = await app.until((x) => x.queue);
  await Promise.all([1, 2, 3].map(() => app.resume(seen)));
  await app.until((x) => x.liveRun?.prompt === 'HOLD two');
  assert.deepEqual(app.texts(), ['one', 'HOLD two']);
});

test('an answer without a question does not hold the messages', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD ANSWER:Fixed `a ? b : c` and https://x.test/?q=1.\n```\nreally?\n```\n말씀드린 대로 고쳤습니다. 브라우저에서 확인해 주세요. All tests pass.');
  await app.add('next');
  app.go();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next');
});

for (const [after, name, held] of [
  ['idle', 'a request that was answered before the run ended does not hold the messages', undefined],
  ['waiting', 'a session that still waits after the run holds the messages', 'question'],
  ['broken', 'without a newer report the messages are held, but not as if there was a question', 'restart'],
]) {
  test(name, async (t) => {
    const app = await startApp(t, { agents: 'idle' });
    await app.start('HOLD 1');
    fs.writeFileSync(path.join(app.dir, 'agents'), 'waiting');
    await app.add('two');
    // Right after the CLI was asked, so that the answer from before the end is still in use.
    const asked = () => fs.readFileSync(path.join(app.dir, 'asked'), 'utf8').split('waiting').length;
    const before = asked();
    await app.until(() => asked() > before);
    fs.writeFileSync(path.join(app.dir, 'agents'), after);
    app.go();
    const task = await app.until((x) => x.queue?.held || (idle(x) && x.liveRun?.prompt === 'two'));
    assert.equal(task.queue?.held, held);
    assert.deepEqual(app.texts(), held ? ['HOLD 1'] : ['HOLD 1', 'two']);
  });
}

test('unusable entries neither stop the server nor get lost', async (t) => {
  const broken = [null, { id: 'a' }, { prompt: 'no id' }];
  const app = await startApp(t, { store: { queue: { held: null, items: [...broken, { id: 'ok', prompt: 'fine' }] } } });
  const { queue } = await app.until((x) => x.queue);
  assert.deepEqual([queue.held, queue.items.map((x) => x.prompt)], ['restart', ['fine']]);
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'fine');
  assert.deepEqual(app.meta().queue.items, broken);
});

test('a hold that cannot be saved still holds', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD ANSWER:Delete everything?');
  await app.add('yes do it');
  const data = path.join(app.dir, 'data');
  fs.chmodSync(data, 0o555);
  try {
    app.go();
    await app.until(idle);
    await new Promise((resolve) => setTimeout(resolve, 500));
  } finally { fs.chmodSync(data, 0o755); }
  await app.start('no, keep it');
  await app.until(idle);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(app.texts().slice(1), ['no, keep it']);
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'yes do it');
});

for (const resident of [true, false]) {
  test(`a message whose run never started goes back to the queue (${resident ? 'resident' : 'one-shot'} CLI)`, async (t) => {
    const app = await startApp(t, { resident });
    await app.start('HOLD');
    await app.add('next', { permissionMode: 'readonly' });
    await app.add('after');
    const cli = path.join(app.dir, 'bin', 'claude');
    fs.renameSync(cli, `${cli}.gone`);
    app.go();
    const { queue } = await app.until((x) => idle(x) && x.queue?.held);
    assert.deepEqual([queue.held, queue.items.map((x) => x.prompt)], ['error', ['next', 'after']]);
    fs.renameSync(`${cli}.gone`, cli);
    await app.resume();
    await app.until((x) => idle(x) && x.liveRun?.prompt === 'after');
    assert.deepEqual(app.texts(), ['HOLD', 'next', 'after']);
  });
}

// Another program has just begun to work on the session, whose message is still on hold.
async function elsewhere(t) {
  const app = await startApp(t, { store: { queue: { items: [{ id: 'q1', prompt: 'next' }], held: 'restart' } } });
  fs.appendFileSync(path.join(app.dir, '.claude/projects/p/src1.jsonl'), JSON.stringify({ type: 'user', uuid: 'other',
    timestamp: new Date().toISOString(), cwd: path.join(app.dir, 'work'), message: { role: 'user', content: 'by hand' } }) + '\n');
  await app.until((x) => x.externalActive && x.queue);
  return app;
}

test('a session that seems to run elsewhere is asked about, and going on again sends', async (t) => {
  const app = await elsewhere(t);
  await app.resume();
  await app.until((x) => x.queue?.held === 'external');
  assert.ok(!app.texts().includes('next'));
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next');
  assert.equal(app.texts().filter((x) => x === 'next').length, 1);
});

// The CLI starts anew for another permission, and "slow" keeps it from taking the message.
async function whileStarting(t) {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('next', { permissionMode: 'readonly' });
  await app.add('after');
  fs.writeFileSync(path.join(app.dir, 'slow'), '');
  app.go();
  await app.until((x) => x.liveRun?.prompt === 'next');
  return { ...app, ready: () => fs.rmSync(path.join(app.dir, 'slow')) };
}

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`a message whose CLI was still starting survives ${signal}`, async (t) => {
    const app = await whileStarting(t);
    await app.restart(signal);
    const { queue } = await app.until((x) => x.queue);
    assert.deepEqual([queue.held, queue.items.map((x) => x.prompt)], ['restart', ['next', 'after']]);
    app.ready();
  });
}

test('a message that the recovery journal refuses at the last moment goes back to the queue', async (t) => {
  const app = await whileStarting(t);
  const folder = path.join(app.dir, 'data', 'recovery');
  fs.chmodSync(folder, 0o500);
  let task;
  try {
    app.ready();
    task = await app.until((x) => idle(x) && x.queue?.held);
  } finally {
    fs.chmodSync(folder, 0o700);
  }
  assert.deepEqual(task.queue.items.map((x) => x.prompt), ['next', 'after']);
  assert.ok(!app.texts().includes('next'));
});

test('a message waits with the reason while the CLI of the ended run lives on, then goes out once', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('next');
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  t.after(() => orphan.kill());
  await once(orphan, 'spawn');
  const file = path.join(app.dir, 'data', 'recovery', 'runs.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.rows.at(-1).pid = orphan.pid;
  db.check = createHash('sha256').update(JSON.stringify(db.rows)).digest('hex');
  fs.writeFileSync(file, JSON.stringify(db));
  process.kill(app.sent()[0].pid, 'SIGKILL');
  await app.resume(await app.until((x) => idle(x) && x.queue?.held === 'error'));
  const { queue } = await app.until((x) => x.queue?.held === 'refused');
  assert.equal(queue.error, '이전 실행이 아직 끝나지 않아 보내지 않았습니다. 끝난 뒤 다시 보내 주세요.');
  const exited = once(orphan, 'exit');
  orphan.kill();
  await exited;
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next' && !x.queue);
  assert.deepEqual(app.texts(), ['HOLD', 'next']);
});

test('a run whose end could not be saved holds the messages, and going on later sends each once', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('next');
  const folder = path.join(app.dir, 'data', 'recovery');
  fs.chmodSync(folder, 0o500);
  try {
    app.go();
    await app.until((x) => idle(x) && x.queue?.held === 'refused');
    await app.resume();
    await app.until((x) => idle(x) && x.queue?.held === 'refused');
    assert.deepEqual(app.texts(), ['HOLD']);
  } finally { fs.chmodSync(folder, 0o700); }
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next' && !x.queue);
  assert.deepEqual(app.texts(), ['HOLD', 'next']);
});

test('a server that ends normally first saves the end that the disk had refused', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  const folder = path.join(app.dir, 'data', 'recovery');
  const last = () => JSON.parse(fs.readFileSync(path.join(folder, 'runs.json'), 'utf8')).rows.at(-1);
  fs.chmodSync(folder, 0o500);
  try {
    app.go();
    await app.until(idle);
    assert.ok(!last().ended);
  } finally { fs.chmodSync(folder, 0o700); }
  await app.quit();
  assert.ok(last().ended);
});

test('a message that cannot be written back is not lost', async (t) => {
  const app = await whileStarting(t);
  const data = path.join(app.dir, 'data');
  fs.chmodSync(data, 0o555);
  try {
    await app.call(`${API}/stop`, {});
    const { queue } = await app.until((x) => idle(x) && x.queue?.held);
    assert.deepEqual(queue.items.map((x) => x.prompt), ['next', 'after']);
  } finally { fs.chmodSync(data, 0o755); }
  app.ready();
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'after');
  assert.deepEqual(app.texts(), ['HOLD', 'next', 'after']);
});

test('a message that reached the CLI is not queued again by a restart', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD 1');
  await app.add('WAIT next');
  app.go();
  await app.until((x) => x.liveRun?.prompt === 'WAIT next' && app.texts().includes('WAIT next'));
  await app.restart('SIGKILL');
  const { data } = await app.call('/api/state');
  assert.equal(data.tasks.find((x) => x.id === ID).queue, undefined);
});

test('"continue" releases only the hold that the page showed', async (t) => {
  const app = await elsewhere(t);
  const seen = await app.until((x) => x.queue);
  await app.resume(seen);
  await app.until((x) => x.queue?.held === 'external');
  assert.equal((await app.resume(seen)).data.code, 'queue_changed');
  assert.ok(!app.texts().includes('next'));
  assert.equal((await app.call(`${API}/queue/resume`, {})).status, 409);
});

test('a run that reports a blocker holds the messages', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD ANSWER:Stuck. <!-- clef:status=blocked | action=no access -->');
  await app.add('next');
  app.go();
  await app.until((x) => idle(x) && x.queue?.held === 'error');
});

test('messages from before a restart stay on hold when the store could not be written at the start', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('next');
  const data = path.join(app.dir, 'data');
  fs.chmodSync(data, 0o555);
  try { await app.restart('SIGKILL'); } finally { fs.chmodSync(data, 0o755); }
  app.go();
  await app.gone();
  await app.start('hello', { force: true });
  await app.until(idle);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(!app.texts().includes('next'));
  assert.equal((await app.until((x) => x.queue)).queue.held, 'restart');
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('"continue" does not release the same kind of hold after another run', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD ANSWER:Delete A?');
  await app.add('yes');
  app.go();
  const seen = await app.until((x) => idle(x) && x.queue?.held === 'question');
  await app.start('ANSWER:Delete the database?');
  await app.until((x) => idle(x) && x.liveRun?.prompt.includes('database') && x.queue?.held === 'question');
  assert.equal((await app.resume(seen)).data.code, 'queue_changed');
  assert.ok(!app.texts().includes('yes'));
  await app.resume(await app.until((x) => x.queue.ended !== seen.queue.ended));
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'yes');
});

test('a delivery that could not be written is written later, so a restart does not offer the message again', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('next', { permissionMode: 'readonly' });
  fs.writeFileSync(path.join(app.dir, 'slow'), '');
  app.go();
  await app.until((x) => x.liveRun?.prompt === 'next');
  await pause(300);
  const data = path.join(app.dir, 'data');
  fs.chmodSync(data, 0o555);
  try {
    fs.rmSync(path.join(app.dir, 'slow'));
    while (!app.texts().includes('next')) await pause(20);
  } finally { fs.chmodSync(data, 0o755); }
  await app.until(idle);
  await app.start('hello');
  await app.until(idle);
  await pause(300);
  assert.equal(app.meta().queue, undefined);
});

test('a message that was on its way before a restart is shown as soon as the store can be written', async (t) => {
  const app = await startApp(t);
  await app.quit();
  const file = path.join(app.dir, 'data', 'store.json');
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  store.taskMeta[ID].queue = { items: [], held: null, sending: { id: 'x', prompt: 'precious' } };
  fs.writeFileSync(file, JSON.stringify(store));
  const data = path.dirname(file);
  fs.chmodSync(data, 0o555);
  try { await app.restart(); } finally { fs.chmodSync(data, 0o755); }
  const { queue } = await app.until((x) => x.queue);
  assert.deepEqual([queue.held, queue.items[0].prompt], ['restart', 'precious']);
});

test('a second server on the same folder does not bring back a message that was sent', async (t) => {
  // Registered before the folder's own cleanup: a running server would write into it again.
  let second;
  t.after(async () => { if (second && second.exitCode == null && !second.signalCode) { second.kill('SIGKILL'); await once(second, 'exit'); } });
  const app = await whileStarting(t);
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  second = spawn(process.execPath, ['src/server.mjs'], { cwd: app.dir, stdio: 'ignore',
    env: { HOME: app.dir, PORT: String(port), PATH: `${path.join(app.dir, 'bin')}:/usr/bin:/bin`, AGENTCLEF_NOTIFY: 'off' } });
  for (let i = 0; i < 200 && app.meta().queue.held !== 'restart'; i++) await pause(50);
  assert.deepEqual(app.meta().queue.items.map((x) => x.prompt), ['next', 'after']);
  app.ready();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next');
  assert.deepEqual(app.meta().queue.items.map((x) => x.prompt), ['after']);
});

test('a page from before a restart cannot release a hold either', async (t) => {
  const app = await startApp(t, { store: { queue: { held: 'question', items: [{ id: 'a', prompt: 'yes' }] } } });
  const seen = await app.until((x) => x.queue);
  await app.start('ANSWER:Delete the database?');
  await app.until(idle);
  await app.restart('SIGTERM');
  assert.equal((await app.resume(seen)).data.code, 'queue_changed');
  assert.ok(!app.texts().includes('yes'));
  await app.resume();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'yes');
});

// A run that was cut off offers to go on with it, while the messages behind it are on hold: two ways to go on.
async function cutOff(t) {
  const app = await startApp(t, { agents: 'none' });
  await app.start('HOLD 1');
  await app.add('two');
  fs.writeFileSync(path.join(app.dir, 'ends'), ''); // the CLI ends with the server
  await app.restart('SIGKILL');
  const task = await app.until((x) => x.recovery?.ready && x.queue?.held);
  assert.equal(task.queue.held, 'restart');
  const recover = () => app.call(`${API}/recover`, { id: task.recovery.id, version: task.recovery.version, requestId: 'press-1' });
  const continued = () => app.texts().filter((x) => !['HOLD 1', 'two', 'three'].includes(x)).length;
  return { app, task, recover, continued };
}

test('going on with a run that was cut off leaves the messages on hold until the user releases them', async (t) => {
  const { app, recover, continued } = await cutOff(t);
  assert.equal((await recover()).status, 202);
  await app.until((x) => x.liveRun?.status === 'done' && !x.recovery);
  await app.settled();
  assert.equal(continued(), 1);
  assert.ok(!app.texts().includes('two'));
  const task = await app.until((x) => x.queue);
  assert.deepEqual([task.queue.held, task.queue.items.length], ['restart', 1]);
  assert.equal((await app.resume()).status, 200);
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'two');
  assert.deepEqual([app.texts().length, app.texts().at(-1)], [3, 'two']);
});

test('sending the messages first withdraws the offer to go on with the run that was cut off', async (t) => {
  const { app, task, recover, continued } = await cutOff(t);
  assert.equal((await app.resume(task)).status, 200);
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'two' && !x.recovery);
  assert.equal((await recover()).status, 409);
  assert.equal(continued(), 0);
  assert.deepEqual(app.texts(), ['HOLD 1', 'two']);
});

test('pressing both at once sends each at most once and never at the same time', async (t) => {
  const { app, task, recover, continued } = await cutOff(t);
  const [first] = await Promise.all([recover(), app.resume(task)]);
  await app.until((x) => idle(x) && !x.queue && app.texts().includes('two'));
  assert.equal(continued(), first.status === 202 ? 1 : 0);
  assert.equal(app.texts().filter((x) => x === 'two').length, 1);
  assert.ok(app.sent().every((x) => !x.overlap));
});

test('a session that runs from here stays apart when the Claude app has gone on with it', async (t) => {
  const app = await startApp(t, { agents: 'none' });
  const save = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
  await app.start('HOLD');
  const records = path.join(app.dir, '.claude/projects/p');
  save(path.join(app.dir, 'Library/Application Support/Claude/claude-code-sessions/a/o/local_1.json'),
    JSON.stringify({ cliSessionId: 'src2', priorCliSessionIds: ['src1'], priorCliSessionLeftAt: { src1: Date.now() } }));
  save(path.join(records, 'src2.jsonl'), fs.readFileSync(path.join(records, 'src1.jsonl'), 'utf8') + JSON.stringify({ type: 'user',
    uuid: 'new', timestamp: new Date().toISOString(), cwd: path.join(app.dir, 'work'), message: { role: 'user', content: 'on' } }) + '\n');
  let next;
  for (let i = 0; i < 400 && !next; i++) {
    next = (await app.call('/api/state')).data.tasks.find((x) => x.id === 'claude:src2');
    if (!next) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(next.formerIds, undefined);
  assert.equal((await app.call(`${API}/stop`, {})).status, 200, 'what is asked of it does not reach the new session');
  for (let i = 0; i < 400 && !next.formerIds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    next = (await app.call('/api/state')).data.tasks.find((x) => x.id === 'claude:src2');
  }
  assert.deepEqual(next.formerIds, [ID], 'one card once it has ended');
});

const deliver = async (app, prompt) => {
  const { queue } = await app.until((x) => x.queue?.items.some((item) => item.prompt === prompt) && x.liveRun?.steerable);
  return app.call(`${API}/queue/${queue.items.find((item) => item.prompt === prompt).id}`, {});
};
const readBy = (app) => (fs.existsSync(path.join(app.dir, 'read.txt')) ? fs.readFileSync(path.join(app.dir, 'read.txt'), 'utf8').trim().split('\n') : []);

test('"deliver now" hands one message to the run in progress, and the others still wait for its end', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  for (const prompt of ['first', 'now', 'plan only']) await app.add(prompt, prompt === 'plan only' ? { permissionMode: 'readonly' } : {});
  assert.equal((await deliver(app, 'plan only')).status, 409, 'it must not work with more rights than were chosen for it');
  assert.equal((await deliver(app, 'now')).status, 200);
  const { queue } = await app.until((x) => x.queue.items[1].now);
  assert.deepEqual(queue.items.map((item) => item.prompt), ['first', 'now', 'plan only']);
  const target = `${API}/queue/${queue.items[1].id}`;
  assert.equal((await app.call(target, {})).data.code, 'queue_gone', 'not twice');
  assert.equal((await app.call(target, undefined, 'DELETE')).data.code, 'queue_gone', 'too late to take it back');
  fs.writeFileSync(path.join(app.dir, 'read'), '');
  const task = await app.until((x) => x.queue.items.length === 2);
  assert.equal(task.liveRun.prompt, 'HOLD', 'the same run goes on');
  assert.ok(task.liveRun.logs.some((line) => line.includes('실행 중 전달: now')));
  app.go();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'plan only');
  assert.deepEqual(app.texts(), ['HOLD', 'first', 'plan only']);
  assert.deepEqual(readBy(app), ['now']);
});

test('a message that was not read before the answer keeps the run going and is not sent again', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('now ANSWER:last word');
  await app.add('next');
  await deliver(app, 'now ANSWER:last word');
  app.go();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'next');
  assert.deepEqual(app.texts(), ['HOLD', 'now ANSWER:last word', 'next']);
  assert.ok(app.sent().every((x) => !x.overlap));
});

test('a message that may have been read before the run failed waits for the user', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD FAIL');
  await app.add('now');
  await deliver(app, 'now');
  app.go();
  const task = await app.until((x) => idle(x) && x.queue?.held === 'unsure');
  assert.deepEqual(task.queue.items.map((x) => [x.prompt, x.now]), [['now', undefined]]);
  assert.ok(task.liveRun.logs.some((line) => line.includes('읽었는지 확인하지 못해')));
});

for (const one of ['read', 'unread']) {
  test(`the recovery journal remembers a delivery only if one may have arrived (the other was ${one})`, async (t) => {
    const app = await startApp(t);
    const steered = () => JSON.parse(fs.readFileSync(path.join(app.dir, 'data', 'recovery', 'runs.json'), 'utf8')).rows.at(-1).steered;
    await app.start('HOLD');
    await app.add('one');
    await app.add('two');
    await deliver(app, 'one');
    assert.equal(steered(), true);
    if (one === 'read') {
      fs.writeFileSync(path.join(app.dir, 'read'), '');
      await app.until((x) => x.queue.items.length === 1);
      fs.rmSync(path.join(app.dir, 'read'));
    }
    await deliver(app, 'two');
    await app.call(`${API}/stop`, {});
    await app.until((x) => idle(x) && x.queue?.items.every((item) => !item.now));
    assert.equal(steered(), one === 'read');
  });
}

test('a stop that leaves open whether a message was read says so', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('now');
  await deliver(app, 'now');
  fs.writeFileSync(path.join(app.dir, 'mute'), '');
  await app.call(`${API}/stop`, {});
  const { queue } = await app.until((x) => idle(x) && !x.queue?.items[0].now);
  assert.deepEqual([queue.held, queue.items.length], ['unsure', 1]);
  assert.equal((await app.resume()).status, 200);
});

test('stopping takes an unread message back and holds it', async (t) => {
  const app = await startApp(t);
  await app.start('HOLD');
  await app.add('now');
  await deliver(app, 'now');
  await app.call(`${API}/stop`, {});
  const { queue } = await app.until((x) => idle(x) && x.queue?.held === 'stopped' && !x.queue.items[0].now);
  assert.equal(queue.items[0].prompt, 'now');
  assert.deepEqual(readBy(app), []);
});

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`a restart (${signal}) before a delivered message was read keeps it, on hold`, async (t) => {
    const app = await startApp(t);
    await app.start('HOLD');
    await app.add('now');
    await deliver(app, 'now');
    assert.equal(app.meta().queue.items[0].now, true);
    await app.restart(signal);
    const { queue } = await app.until((x) => x.queue);
    assert.deepEqual([queue.items.length, queue.items[0].prompt, queue.items[0].now, Boolean(queue.held)], [1, 'now', undefined, true]);
    app.go();
  });
}

test('a one-shot run takes no message before it ends', async (t) => {
  const app = await startApp(t, { resident: false });
  await app.start('HOLD');
  await app.add('now');
  const task = await app.until((x) => x.queue);
  assert.equal(task.liveRun.steerable, false);
  assert.equal((await app.call(`${API}/queue/${task.queue.items[0].id}`, {})).status, 409);
  assert.equal(app.meta().queue.items[0].now, undefined);
  app.go();
  await app.until((x) => idle(x) && x.liveRun?.prompt === 'now');
});
