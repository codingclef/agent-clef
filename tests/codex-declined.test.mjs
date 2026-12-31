// A Codex approval that can only be refused by ending the turn: the server and the card.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { openPage } from './helpers/page.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAID = '거절한 요청은 실행하지 않았습니다. 계속하려면 다음 지시를 보내 주세요.';

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
if (process.argv.includes('--help')) { console.log('stdio://'); process.exit(); }
if (process.argv.includes('--version')) { console.log('codex-cli 0.180.0'); process.exit(); }
const send = data => console.log(JSON.stringify(data));
const file = home + '/.codex/sessions/rollout-abc.jsonl';
const record = payload => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\\n');
const say = text => {
  record({ type: 'agent_message', message: text });
  send({ method: 'item/completed', params: { threadId: 'abc', turnId: turn, item: { type: 'agentMessage', text } } });
};
const end = status => send({ method: 'turn/completed', params: { threadId: 'abc', turn: { id: turn, status } } });
let turn, open, count = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') send({ id, result: { thread: { id: 'abc' } } });
  if (method === 'turn/start') {
    turn = 'turn' + ++count;
    const text = params.input[0].text;
    if (text === 'die') process.exit(); // nothing about this turn is recorded
    if (text === 'hang') return;
    if (text === 'open') { // ends without a word in the transcript
      record({ type: 'task_started' });
      record({ type: 'user_message', message: text });
      open = turn;
      return send({ id, result: { turn: { id: turn } } });
    }
    fs.appendFileSync(home + '/prompts', text + '\\n');
    record({ type: 'task_started' });
    record({ type: 'user_message', message: text });
    send({ id, result: { turn: { id: turn } } });
    if (text === 'answer') {
      say('earlier answer');
      record({ type: 'task_complete' });
      return end('completed');
    }
    if (text === 'talk') say('I will ask.');
    send({ id: 'ask', method: 'item/commandExecution/requestApproval', params: { threadId: 'abc', turnId: turn, command: 'touch x.txt',
      availableDecisions: text === 'soft' ? ['accept', 'decline']
        : ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['touch'] } }, 'cancel'] } });
  }
  if (result) fs.appendFileSync(home + '/decisions', JSON.stringify(result.decision) + '\\n');
  if (result?.decision === 'accept' || result?.decision === 'decline') {
    say('went on');
    record({ type: 'task_complete' });
    end('completed');
  }
  if (result?.decision === 'cancel' || method === 'turn/interrupt') {
    if (method) send({ id, result: {} });
    if (open !== turn) record({ type: 'turn_aborted', reason: 'interrupted' });
    end('interrupted');
  }
});`;

async function startServer(t, { listed = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clef-codex-')));
  let child;
  t.after(async () => {
    if (child && child.exitCode == null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const bin = path.join(dir, 'bin');
  const sessions = path.join(dir, '.codex', 'sessions');
  for (const folder of [bin, sessions]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(bin, 'codex'), FAKE_CODEX, { mode: 0o755 });
  const rollout = path.join(sessions, 'rollout-abc.jsonl');
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: 'abc', cwd: dir } }) + '\n');
  // Moves the clock of the server on by a day.
  fs.writeFileSync(path.join(bin, 'clock.js'), `const now = Date.now;
Date.now = () => now() + (require('node:fs').existsSync(process.env.HOME + '/tomorrow') ? 25 * 3600_000 : 0);`);
  const list = () => execFileSync('python3', ['-c', `
import os, sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
db.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INT, updated_at INT, source TEXT, cwd TEXT, title TEXT, first_user_message TEXT, tokens_used INT, archived INT)")
db.execute("INSERT INTO threads VALUES ('abc', ?, ?, ?, 'vscode', ?, 'T', 'T', 0, 0)", (sys.argv[2], int(time.time()), int(os.path.getmtime(sys.argv[2])), sys.argv[3]))
db.commit()`, path.join(dir, '.codex', 'state_5.sqlite'), rollout, dir]);
  if (listed) list();
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const serve = () => { child = spawn(process.execPath, ['-r', path.join(bin, 'clock.js'), 'src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { AGENTCLEF_NOTIFY: 'off', HOME: dir, PORT: String(port), PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') } }); };
  serve();
  const call = async (target, body, method = 'POST') => {
    const res = await fetch(`http://127.0.0.1:${port}${target}`, body && { method,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { http: res.status, ...(await res.json()) };
  };
  const until = async (check) => {
    for (let i = 0; i < 300; i++) {
      const found = await call('/api/state').then(check, () => null);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('timed out');
  };
  await until((state) => state.adapters);
  const store = path.join(dir, 'data', 'store.json');
  const restart = async (change, signal) => {
    child.kill(signal);
    await once(child, 'exit');
    if (schedules) fs.writeFileSync(path.join(dir, 'data', 'schedules.json'), JSON.stringify(schedules));
    schedules = null;
    if (change) {
      const saved = JSON.parse(fs.readFileSync(store, 'utf8'));
      change(saved.taskMeta['codex:abc']);
      fs.writeFileSync(store, JSON.stringify(saved));
    }
    serve();
    await until((state) => state.adapters);
  };
  let schedules = null; // written before the next start
  return { dir, call, until, rollout, list, restart,
    schedule: (run) => { schedules = { schema: 1, jobs: [], archives: [], high: 0, runs: [run] }; },
    hook: (event, message) => call('/api/hook', { agent: 'codex', sessionId: 'abc', event, message }),
    meta: () => JSON.parse(fs.readFileSync(store, 'utf8')).taskMeta['codex:abc'],
    card: (check) => until((state) => state.tasks.find((x) => x.id === 'codex:abc' && check(x))),
    at: (check) => until((state) => state.tasks.find((x) => x.id === 'codex:abc' && x.liveRun && check(x.liveRun, x))) };
}

test('a Codex request refused by ending the turn leaves the next step, not a finished task',
  { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t);
    const created = await s.call('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'answer' });
    assert.equal(created.http, 202, created.error);
    await s.at((run) => run.status === 'done');
    // Without a word before the request, the transcript only offers the earlier answer.
    for (const prompt of ['quiet', 'talk']) {
      assert.equal((await s.call('/api/tasks/codex%3Aabc/prompt', { prompt })).http, 202);
      const asking = await s.at((run) => run.prompt === prompt && run.approval);
      assert.deepEqual([asking.status, asking.actionType, asking.liveRun.approval.detail], ['attention', 'decision', 'touch x.txt']);
      await s.call('/api/tasks/codex%3Aabc/approval', { token: asking.liveRun.approval.token, allow: false });
      const task = await s.at((run) => run.prompt === prompt && run.endedAt);
      assert.deepEqual([task.status, task.actionType, task.summary, task.fullSummary, task.actionHighlight],
        ['attention', 'decision', SAID, SAID, SAID]);
      assert.deepEqual([task.liveRun.status, task.liveRun.declined, task.liveRun.error], ['done', true, null]);
      await s.call('/api/tasks/codex%3Aabc', { acknowledgedAt: task.updatedAt }, 'PATCH');
      const seen = await s.at((run, x) => x.status === 'done');
      assert.equal(seen.summary, SAID);
    }
    assert.equal(fs.readFileSync(path.join(s.dir, 'decisions'), 'utf8'), '"cancel"\n"cancel"\n');
    // A stop is not a refusal, and the next answer takes the place of the message.
    await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'talk' });
    await s.at((run) => run.approval);
    await s.call('/api/tasks/codex%3Aabc/stop', {});
    const stopped = await s.at((run) => run.endedAt && run.status === 'stopped');
    assert.deepEqual([stopped.liveRun.declined, stopped.summary], [false, 'I will ask.']);
    await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'answer' });
    const next = await s.at((run, x) => run.prompt === 'answer' && run.endedAt && x.summary !== 'I will ask.');
    assert.deepEqual([next.actionType, next.summary], ['review', 'earlier answer']);
  });

async function decline(s) {
  assert.equal((await s.call('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'talk' })).http, 202);
  const asking = await s.at((run) => run.approval);
  await s.call('/api/tasks/codex%3Aabc/approval', { token: asking.liveRun.approval.token, allow: false });
  return s.at((run) => run.endedAt);
}
const shown = (task) => [task.status, task.actionType, task.summary, task.fullSummary, task.actionHighlight];

test('a declined Codex run says so before its session is listed, and just as well after',
  { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t, { listed: false });
    const task = await decline(s);
    assert.ok(task.liveRun.temporaryId);
    assert.deepEqual(shown(task), ['attention', 'decision', SAID, SAID, SAID]);
    assert.equal(task.reviewKey, undefined, 'a decision is not confirmed in bulk');
    s.list();
    const listed = await s.at((run, x) => x.originalTitle === 'T');
    assert.deepEqual(shown(listed), ['attention', 'decision', SAID, SAID, SAID]);
  });

/** A follow-up is refused and does not reach the CLI. */
async function refused(s) {
  const sent = () => fs.readFileSync(path.join(s.dir, 'prompts'), 'utf8');
  const before = sent();
  const answer = await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'answer' });
  assert.deepEqual([answer.http, answer.code], [409, 'external_active']);
  assert.equal(sent(), before);
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 1100)); // a hook this close to the end is our own

for (const restarted of [false, true]) {
  test(`the user, a newer signal, a newer turn and a day later decide over a declined run${restarted ? ' after a restart' : ''}`, { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t);
    await decline(s);
    if (restarted) await s.restart();
    const first = await s.card((x) => x.summary === SAID);
    assert.deepEqual([...shown(first), Boolean(first.liveRun)], ['attention', 'decision', SAID, SAID, SAID, !restarted]);
    assert.deepEqual([first.reviewKey, first.externalActive], [undefined, false]);
    const meta = (body) => s.call('/api/tasks/codex%3Aabc', body, 'PATCH');
    await meta({ statusOverride: 'waiting' });
    assert.equal((await s.card((x) => x.status === 'waiting')).summary, 'I will ask.');
    await meta({ statusOverride: null, acknowledgedAt: null });
    await s.card((x) => x.summary === SAID);

    // Confirming moves the card to done, and taking that back returns it.
    await meta({ acknowledgedAt: first.updatedAt });
    assert.equal((await s.card((x) => x.status === 'done')).summary, SAID);
    await meta({ acknowledgedAt: null });
    await s.card((x) => x.status === 'attention');

    fs.writeFileSync(path.join(s.dir, 'tomorrow'), '');
    assert.equal((await s.card((x) => x.summary !== SAID)).status, 'done');
    fs.rmSync(path.join(s.dir, 'tomorrow'));
    await s.card((x) => x.summary === SAID);

    // The session goes on in a terminal: first its hook, then its record.
    await settled();
    await s.hook('UserPromptSubmit');
    const working = await s.card(() => true);
    assert.deepEqual([working.status, working.summary, working.externalActive], ['running', 'I will ask.', true]);
    await refused(s);
    await s.hook('PermissionRequest', 'rm x');
    await refused(s);
    assert.equal((await s.card(() => true)).actionHighlight, '실행 승인 대기 중: rm x');
    // A record settles a hook only when it is clearly later.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    const record = (payload) => fs.appendFileSync(s.rollout,
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n');
    for (const payload of [{ type: 'task_started' }, { type: 'user_message', message: 'go on' },
      { type: 'agent_message', message: 'newer answer' }, { type: 'task_complete' }]) record(payload);
    const newer = await s.card((x) => x.summary === 'newer answer');
    assert.deepEqual([newer.status, newer.actionType], ['attention', 'review']);
  });
}


for (const [event, status, actionType] of [['UserPromptSubmit', 'running', null], ['PermissionRequest', 'attention', 'decision']]) {
  test(`a session that goes on elsewhere after our run is seen from its ${event} hook alone`, { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t);
    const ends = {
      done: async () => { await s.call('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'answer' }); await s.at((run) => run.status === 'done'); },
      stopped: async () => {
        await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'open' });
        await s.at((run) => run.prompt === 'open' && run.status === 'running');
        await s.call('/api/tasks/codex%3Aabc/stop', {});
        await s.at((run) => run.status === 'stopped');
      },
      error: async () => {
        await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'die' });
        await s.at((run) => run.prompt === 'die' && run.status === 'error');
      },
    };
    for (const [name, end] of Object.entries(ends)) {
      await end();
      // What our run left unfinished, and a hook of it that arrives late, are not another program.
      assert.equal((await s.card(() => true)).externalActive, false, name);
      await s.hook(event, 'rm x');
      assert.equal((await s.card(() => true)).externalActive, false, `${name}: late hook`);
      await settled();
      await s.hook(event, 'rm x');
      const task = await s.card(() => true);
      assert.equal(task.externalActive, true, name);
      // A run that broke off keeps asking whether to resume it.
      if (name !== 'error') assert.equal(task.status, status, name);
      if (actionType && name !== 'error') assert.deepEqual([task.actionType, task.actionHighlight], [actionType, '실행 승인 대기 중: rm x'], name);
      await refused(s);
      await s.hook('Stop');
      assert.equal((await s.card(() => true)).externalActive, false, `${name}: finished there`);
    }
  });
}

test('a refused follow-up to a scheduled session outlives a restart, ahead of how the schedule ended',
  { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t);
    const id = '11111111-1111-4111-8111-111111111111';
    const end = Date.now();
    s.schedule({ id, jobId: '22222222-2222-4222-8222-222222222222', name: 'Morning', agent: 'Codex', cwd: s.dir, branch: 'main',
      due: end - 2000, claimed: end - 2000, end, status: 'error', reason: 'failed', taskId: 'codex:abc', tempId: 'new:' + id });
    await s.call('/api/tasks/codex%3Aabc', { note: 'n' }, 'PATCH');
    await s.restart((meta) => { Object.assign(meta, { origin: 'agent-clef', scheduleRunId: id }); });
    const scheduled = await s.card((x) => x.scheduleRunId === id);
    assert.deepEqual([scheduled.status, scheduled.actionType], ['attention', 'blocked']);
    assert.equal((await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'talk' })).http, 202);
    // The shared state of a scheduled session has no content, so its details are asked for.
    const detail = () => s.call('/api/tasks/codex%3Aabc/detail');
    const wait = async (check) => {
      for (let i = 0; i < 200; i++) {
        const task = await detail();
        if (check(task)) return task;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail('timed out');
    };
    const { liveRun } = await wait((x) => x.liveRun?.approval);
    await s.call('/api/tasks/codex%3Aabc/approval', { token: liveRun.approval.token, allow: false });
    const before = await wait((x) => x.liveRun?.endedAt && x.summary === SAID);
    assert.deepEqual([...shown(before), before.declined], ['attention', 'decision', SAID, SAID, SAID, true]);
    await s.restart();
    const after = await detail();
    assert.deepEqual([...shown(after), after.declined, after.scheduleRunId, after.externalActive],
      ['attention', 'decision', SAID, SAID, SAID, true, id, false]);
    await settled();
    for (const [event, status] of [['UserPromptSubmit', 'running'], ['PermissionRequest', 'attention']]) {
      await s.hook(event, 'rm x');
      const task = await detail();
      assert.deepEqual([task.status, task.externalActive, task.summary], [status, true, 'I will ask.'], event);
      await refused(s);
    }
  });

test('a restart keeps a refusal and the messages it holds, and a new run settles both',
  { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t, { listed: false }); // a session that has no card of its own yet
    const api = '/api/tasks/codex%3Aabc';
    const prompts = () => fs.readFileSync(path.join(s.dir, 'prompts'), 'utf8').trim().split('\n');
    await s.call('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'talk' });
    const asking = await s.at((run) => run.approval);
    await s.call(api, { note: 'keep me' }, 'PATCH');
    await s.call(`${api}/queue`, { prompt: 'answer' });
    await s.call(`${api}/approval`, { token: asking.liveRun.approval.token, allow: false });
    const { liveRun } = await s.at((run, x) => run.endedAt && x.queue?.held);
    assert.deepEqual([s.meta().declinedAt, s.meta().note, s.meta().origin], [liveRun.endedAt, 'keep me', 'agent-clef']);
    await s.restart();
    s.list();
    const { queue, ...task } = await s.card((x) => x.summary === SAID);
    assert.deepEqual([...shown(task), queue.held, queue.items.length], ['attention', 'decision', SAID, SAID, SAID, 'error', 1]);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(prompts(), ['talk'], 'nothing is sent by itself');
    await s.call(`${api}/queue/resume`, { held: queue.held, first: queue.items[0].id, ended: queue.ended });
    await s.card((x) => x.liveRun?.endedAt && x.summary === 'earlier answer');
    assert.deepEqual([prompts(), s.meta().declinedAt, s.meta().note], [['talk', 'answer'], undefined, 'keep me']);
  });

test('an old refusal does not come back after a run that left no record, nor from damaged data',
  { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t);
    const { liveRun } = await decline(s);
    await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'die' });
    await s.at((run) => run.prompt === 'die' && run.status === 'error');
    await s.restart();
    assert.equal((await s.card(() => true)).summary, 'I will ask.');
    // The server is killed during a run, so nothing sees that run end.
    await s.restart((meta) => { meta.declinedAt = liveRun.endedAt; });
    await s.card((x) => x.summary === SAID);
    await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'hang' });
    await s.at((run) => run.prompt === 'hang' && run.status === 'running');
    await s.restart(null, 'SIGKILL');
    assert.notEqual((await s.card(() => true)).summary, SAID);
    for (const damaged of ['x', String(liveRun.endedAt), -1, 9e15, {}, null, true]) {
      await s.restart((meta) => { meta.declinedAt = damaged; });
      assert.equal((await s.card(() => true)).summary, 'I will ask.', JSON.stringify(damaged));
    }
    await s.restart((meta) => { meta.declinedAt = liveRun.endedAt; });
    assert.equal((await s.card(() => true)).summary, SAID);
  });

test('a refusal that cannot be saved still ends the run and holds the messages',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
    const s = await startServer(t);
    await s.call('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'talk' });
    const asking = await s.at((run) => run.approval);
    await s.call('/api/tasks/codex%3Aabc/queue', { prompt: 'answer' });
    const data = path.join(s.dir, 'data');
    fs.chmodSync(data, 0o500);
    try {
      await s.call('/api/tasks/codex%3Aabc/approval', { token: asking.liveRun.approval.token, allow: false });
      const task = await s.at((run, x) => run.endedAt && x.queue?.held);
      assert.deepEqual([...shown(task), task.liveRun.status, task.queue.held], ['attention', 'decision', SAID, SAID, SAID, 'done', 'error']);
      assert.equal(s.meta().declinedAt, undefined);
    } finally { fs.chmodSync(data, 0o700); }
    assert.equal(fs.readFileSync(path.join(s.dir, 'prompts'), 'utf8'), 'talk\n');
  });

test('waiting messages stay while Codex asks, and a refusal that ends the turn holds them',
  { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t);
    const api = '/api/tasks/codex%3Aabc';
    const prompts = () => fs.readFileSync(path.join(s.dir, 'prompts'), 'utf8').trim().split('\n');
    const answer = (task, allow) => s.call(`${api}/approval`, { token: task.liveRun.approval.token, allow });
    const resume = ({ queue }) => s.call(`${api}/queue/resume`, { held: queue.held, first: queue.items[0].id, ended: queue.ended });
    const ask = async (prompt) => {
      const asking = await s.at((run) => run.prompt === prompt && run.approval);
      assert.equal((await s.call(`${api}/queue`, { prompt: 'answer' })).http, 202);
      const waiting = await s.at((run, x) => x.queue);
      assert.deepEqual([waiting.liveRun.approval?.token, waiting.actionType, waiting.queue.held], [asking.liveRun.approval.token, 'decision', null]);
      return waiting;
    };
    const sent = [];
    const expect = (...more) => { sent.push(...more); assert.deepEqual(prompts(), sent); };

    // Only `cancel` is offered: the refusal ends the turn, and the next message needs the user.
    assert.equal((await s.call('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'talk' })).http, 202);
    let task = await ask('talk');
    expect('talk');
    await answer(task, false);
    task = await s.at((run, x) => run.endedAt && x.queue?.held);
    assert.deepEqual([...shown(task), task.queue.held, task.queue.items.length], ['attention', 'decision', SAID, SAID, SAID, 'error', 1]);
    expect();
    assert.equal((await resume(task)).http, 200);
    await s.at((run, x) => run.prompt === 'answer' && run.endedAt && !x.queue && x.summary === 'earlier answer');
    expect('answer');

    // The turn goes on after `decline` or an approval and ends well, so the message follows once.
    for (const [prompt, allow] of [['soft', false], ['quiet', true]]) {
      assert.equal((await s.call(`${api}/prompt`, { prompt })).http, 202);
      task = await ask(prompt);
      expect(prompt);
      await answer(task, allow);
      await s.at((run, x) => run.prompt === 'answer' && run.startedAt > task.liveRun.startedAt && run.endedAt && !x.queue);
      expect('answer');
    }

    // A stop while Codex asks is a stop for the messages too.
    assert.equal((await s.call(`${api}/prompt`, { prompt: 'quiet' })).http, 202);
    await ask('quiet');
    await s.call(`${api}/stop`, {});
    task = await s.at((run, x) => run.endedAt && x.queue?.held);
    assert.deepEqual([task.queue.held, task.liveRun.declined, task.queue.items.length], ['stopped', false, 1]);
    expect('quiet');
    assert.deepEqual(fs.readFileSync(path.join(s.dir, 'decisions'), 'utf8').trim().split('\n'), ['"cancel"', '"decline"', '"accept"']);
  });

test('the card of a declined Codex run follows the language of the page', async (t) => {
  const task = { id: 'codex:a', rawId: 'a', agent: 'Codex', title: 'T', status: 'attention', actionType: 'decision', summary: SAID, fullSummary: SAID,
    actionHighlight: SAID, repo: 'r', branch: '-', cwd: '/w', createdAt: 1, updatedAt: Date.now(), logs: [], prLinks: [],
    liveRun: { status: 'done', declined: true, startedAt: 1, endedAt: 2, logs: [] } };
  const later = await openPage(t, { local: { agentclef_lang: 'en' }, // after a restart there is no run any more
    snapshot: { tasks: [{ ...task, declined: true, liveRun: undefined }], epics: [], adapters: {}, settings: {}, repos: [], updatedAt: 1 } });
  assert.match(later.text('[data-task-id="codex:a"]'), /The declined request was not run/);
  const page = await openPage(t, { local: { agentclef_lang: 'en' }, snapshot: { tasks: [task], epics: [], adapters: {}, settings: {}, repos: [], updatedAt: 1 } });
  assert.match(page.text('[data-task-id="codex:a"]'), /The declined request was not run/);
  // As a subsession it is only a line on the card of its parent, folded or not.
  const parent = { ...task, id: 'codex:p', rawId: 'p', status: 'done', actionType: null, summary: 'P', fullSummary: 'P', actionHighlight: 'P', liveRun: undefined };
  const family = await openPage(t, { local: { agentclef_lang: 'en' },
    snapshot: { tasks: [parent, { ...task, parentId: 'codex:p' }], epics: [], adapters: {}, settings: {}, repos: [], updatedAt: 1 } });
  const card = () => family.text('[data-task-id="codex:p"]');
  assert.match(card(), /The declined request was not run/);
  assert.doesNotMatch(card(), /거절한/);
  if (!family.$$('.family-child').length) await family.click('.family-toggle');
  assert.match(family.text('.family-child'), /The declined request was not run/);
  const kept = await openPage(t, { local: { agentclef_lang: 'en' }, snapshot: { tasks: [parent, { ...task, parentId: 'codex:p', declined: true, liveRun: undefined }],
    epics: [], adapters: {}, settings: {}, repos: [], updatedAt: 1 } });
  assert.match(kept.text('[data-task-id="codex:p"]'), /The declined request was not run/);
});
