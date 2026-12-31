// Antigravity CLI tasks next to the other agents: history, saving, the server's checks and the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fetchAntigravityTasks } from '../src/adapters/antigravity.mjs';
import { mergeAgyTasks, readConversation } from '../src/adapters/index.mjs';
import { isBusy } from '../src/handoff.mjs';
import { openPage } from './helpers/page.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HANGUL = /[가-힣]/;
const skip = process.platform === 'win32';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const servers = new Map(); // app copy -> child
function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clef-agy-')));
  // One hook: a server that still writes would make the removal fail and then outlive the test.
  t.after(async () => {
    const child = servers.get(dir);
    if (child && child.exitCode == null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

function history(home, titles, cwd) {
  for (const id of ['parent', 'child']) {
    const dir = path.join(home, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', cwd, content: 'please' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'answer' },
    ].map((line) => JSON.stringify({ created_at: new Date().toISOString(), ...line })).join('\n') + '\n');
  }
  execFileSync('python3', ['-c', `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER)")
db.execute("INSERT INTO conversation_summaries VALUES ('parent', ?, '[]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0)", [sys.argv[2]])
db.execute("INSERT INTO conversation_summaries VALUES ('child', ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'parent', 1, 0)", [sys.argv[3]])
db.commit()`, path.join(home, 'conversation_summaries.db'), ...titles]);
}

test('CLI conversations keep their child tasks, and each history keeps its own titles', { skip }, async (t) => {
  const dir = tempDir(t);
  const [app, cli] = ['app', 'cli'].map((name) => path.join(dir, name));
  history(app, ['App title', 'App child'], dir);
  history(cli, ['CLI title', 'CLI child'], dir);
  const read = () => Promise.all([fetchAntigravityTasks({ homeDir: app }), fetchAntigravityTasks({ homeDir: cli, prefix: 'agy' })]);
  const [a, c] = await read();
  assert.deepEqual([a.tasks[0].id, a.tasks[0].title, a.tasks[0].workers[0].id], ['antigravity:parent', 'App title', 'antigravity:child']);
  for (const taskMeta of [{}, { 'agy:parent': { origin: 'agent-clef', agy: { cwd: dir, time: 1, state: 'done' } } }]) {
    const [task] = mergeAgyTasks({ taskMeta }, c.tasks, 14);
    assert.equal(task.id, 'agy:parent');
    assert.deepEqual((await readConversation(task)).turns.map((turn) => turn.text), ['please', 'answer']);
    assert.deepEqual(task.workers.map((w) => [w.id, w.parentId, w.title]), [['agy:child', 'agy:parent', 'CLI child']]);
  }
  // Titles that cannot be read any more stay, whichever history was read last.
  for (const home of [app, cli]) fs.writeFileSync(path.join(home, 'conversation_summaries.db'), 'damaged'.repeat(500));
  const again = await read();
  assert.deepEqual(again.map((r) => [r.state, r.tasks[0].title]), [['partial', 'App title'], ['partial', 'CLI title']]);
});

test('a CLI history that cannot be read is reported and keeps its cards', { skip: skip || process.getuid?.() === 0 }, (t) => {
  const dir = tempDir(t);
  fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
  const home = path.join(dir, '.gemini', 'antigravity-cli');
  history(home, ['CLI title', 'CLI child'], dir);
  const script = `
    import fs from 'node:fs';
    import { collectAllTasks } from './src/adapters/index.mjs';
    const show = r => console.log(JSON.stringify([r.cliRecords.map(x => x.id), r.adapters.Gemini.state, r.adapters.Gemini.count, r.adapters.Gemini.cli]));
    show(await collectAllTasks());
    fs.chmodSync('.gemini/antigravity-cli/brain', 0o300);
    try { show(await collectAllTasks()); } finally { fs.chmodSync('.gemini/antigravity-cli/brain', 0o700); }`;
  const lines = execFileSync(process.execPath, ['--input-type=module', '-e', script],
    { cwd: dir, env: { HOME: dir, PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).trim().split('\n').map((line) => JSON.parse(line));
  const cli = { available: false, reason: 'agy_missing', terminal: process.platform === 'darwin' };
  assert.deepEqual(lines, [[['agy:parent'], 'ok', 1, cli], [['agy:parent'], 'error', 1, cli]]);
});

test('saving a CLI run keeps what another server saves meanwhile', async (t) => {
  const dir = tempDir(t);
  fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
  const run = (code) => promisify(execFile)(process.execPath, ['--input-type=module', '-e',
    `import { bindLocalTask, markAgy, updateTaskMeta, loadStore } from './src/store.mjs';${code}`], { cwd: dir, timeout: 30000 });
  await run(`bindLocalTask('agy:a', { agy: { state: 'running', time: 0 } });`);
  await Promise.all([
    run(`for (let i = 1; i <= 60; i++) markAgy('agy:a', { time: i });`),
    run(`for (let i = 1; i <= 60; i++) updateTaskMeta('claude:' + i, { note: 'n' });`),
  ]);
  const { taskMeta } = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'store.json'), 'utf8'));
  assert.equal(taskMeta['agy:a'].agy.time, 60);
  assert.equal(Object.values(taskMeta).filter((meta) => meta.note === 'n').length, 60);
});

const FAKE_AGY = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  fs.appendFileSync(process.env.HOME + '/checks', 'x');
  const wait = () => fs.existsSync(process.env.HOME + '/hold') ? setTimeout(wait, 10) : console.log('1.6.4');
  wait();
} else if (process.argv.includes('--help')) console.log('--stdio --disable-telemetry');
let asked;
const send = o => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
if (!/--version|--help/.test(process.argv.join())) require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return send({ id: asked, result: { stopReason: result.outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn' } });
  fs.appendFileSync(process.env.HOME + '/calls', method + '\\n');
  if (method === 'session/cancel') return send({ id: asked, result: { stopReason: 'cancelled' } });
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method !== 'session/prompt') return send({ id, result: { sessionId: params.sessionId || 'abc', modes: { currentModeId: 'default' } } });
  if (params.prompt[0].text === 'wait') {
    const timer = setInterval(() => {
      if (!fs.existsSync(process.env.HOME + '/go')) return;
      clearInterval(timer);
      send({ method: 'session/update', params: { sessionId: 'abc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partly' } } } });
    }, 20);
    return;
  }
  if (params.prompt[0].text === 'big') {
    asked = id;
    return send({ id: 'ask', method: 'session/request_permission', params: { sessionId: 'abc',
      options: [{ kind: 'allow_once', optionId: '1' }, { kind: 'reject_once', optionId: '2' }],
      toolCall: { title: 'Write', rawInput: { text: 'x'.repeat(70000) } } } });
  }
  if (params.prompt[0].text === 'cut' || params.prompt[0].text === 'html') {
    asked = id; // a stop ends the turn
    return send({ method: 'session/update', params: { sessionId: 'abc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text',
      text: params.prompt[0].text === 'cut' ? 'answer\\n<!-- clef:status=rev' : 'Comments start with <!-- and end later.' } } } });
  }
  if (params.prompt[0].text === 'delete') {
    asked = id;
    send({ method: 'session/update', params: { sessionId: 'abc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I will delete it.' } } } });
    return send({ id: 'ask', method: 'session/request_permission', params: { sessionId: 'abc',
      options: [{ kind: 'allow_once', optionId: '1' }, { kind: 'reject_once', optionId: '2' }],
      toolCall: { title: 'Shell', rawInput: { command: 'rm x' } } } });
  }
  if (params.prompt[0].text === 'tag') {
    const say = text => send({ method: 'session/update', params: { sessionId: 'abc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    say('answer\\n<!-- clef:status=rev');
    const timer = setInterval(() => {
      if (!fs.existsSync(process.env.HOME + '/go')) return;
      clearInterval(timer);
      say('iew | summary=short -->');
      send({ id, result: { stopReason: 'end_turn' } });
    }, 20);
    return;
  }
  const text = params.prompt[0].text === 'quota' ? '⚠ Individual quota reached.' : 'hello';
  send({ method: 'session/update', params: { sessionId: 'abc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  send({ id, result: { stopReason: 'end_turn' } });
});`;

async function startServer(t, { agy = true, hold = false, notes = false } = {}) {
  const dir = tempDir(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  // Stands for a schedule that takes the folder: "protect" can appear at any moment.
  fs.appendFileSync(path.join(dir, 'src/scheduler.mjs'), `
const original = Scheduler.prototype.protectedTask;
Scheduler.prototype.protectedTask = function (...args) { return fs.existsSync(process.env.HOME + '/protect') || original.apply(this, args); };`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
  if (agy) fs.writeFileSync(path.join(bin, 'agy'), FAKE_AGY, { mode: 0o755 });
  // Notifications go to a file instead of the notification center.
  fs.writeFileSync(path.join(bin, 'osascript'), '#!/bin/sh\nprintf "%s\\n" "$2" >> "$HOME/notes"\n', { mode: 0o755 });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { ...(notes ? { AGENTCLEF_POLL_MS: '500' } : { AGENTCLEF_NOTIFY: 'off' }), HOME: dir, PORT: String(port), PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') } });
  servers.set(dir, child);
  const call = async (target, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${target}`, body && { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  const until = async (check) => {
    for (let i = 0; i < 200; i++) {
      const found = await call('/api/state').then(check, () => null);
      if (found) return found;
      await sleep(50);
    }
    assert.fail('timed out');
  };
  await until((state) => state.adapters);
  await fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"notifyMacOS":false}' });
  const file = (name) => path.join(dir, name);
  return { dir, call, until, file, create: (over) => call('/api/tasks/new', { agent: 'Antigravity', cwd: dir, prompt: 'x', ...over }) };
}

test('a CLI task runs, continues in the same conversation and reports a reached limit', { skip }, async (t) => {
  const s = await startServer(t);
  const created = await s.create();
  assert.equal(created.status, 202, created.error);
  const done = (state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.status !== 'running');
  let task = await s.until(done);
  assert.deepEqual([task.source, task.status, task.actionType, task.summary], ['agy', 'attention', 'review', 'hello']);
  assert.equal((await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'quota' })).status, 202);
  task = await s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.status === 'error'));
  assert.deepEqual([task.status, task.actionType], ['attention', 'blocked']);
  assert.match(task.actionHighlight, /사용량 한도/);
  assert.deepEqual(fs.readFileSync(s.file('calls'), 'utf8').trim().split('\n'),
    ['initialize', 'session/new', 'session/prompt', 'session/prompt']);
});

test('a CLI task that goes on in a terminal is seen from its transcript, as no hooks of agy arrive here', { skip }, async (t) => {
  const s = await startServer(t);
  const card = (check) => s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && check(x)));
  const calls = () => fs.readFileSync(s.file('calls'), 'utf8');
  const logs = s.file('.gemini/antigravity-cli/brain/abc/.system_generated/logs');
  fs.mkdirSync(logs, { recursive: true });
  const write = (...lines) => fs.writeFileSync(path.join(logs, 'transcript.jsonl'), lines.map((line, i) =>
    JSON.stringify({ created_at: new Date().toISOString(), step_index: i, cwd: s.dir, ...line })).join('\n') + '\n');
  const asked = { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'please' };
  const said = { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'answer' };
  await s.create({ prompt: 'html' });
  await s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.lastMessage));
  await s.call('/api/tasks/agy%3Aabc/stop', {});
  await card((x) => x.liveRun?.status === 'stopped');
  write(asked); // the unfinished turn that our stopped run leaves behind
  for (const agent of ['Antigravity', 'agy', 'Gemini']) for (const event of ['UserPromptSubmit', 'PermissionRequest']) {
    assert.equal((await s.call('/api/hook', { agent, sessionId: 'abc', event })).applied, null);
  }
  const stopped = await card(() => true);
  assert.deepEqual([stopped.status, stopped.externalActive], ['done', false]);

  await sleep(3500); // the CLI may still write its own last lines until then
  write(asked, said, asked);
  assert.equal((await card((x) => x.status === 'running')).externalActive, true);
  const before = calls();
  const refused = await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'again' });
  assert.deepEqual([refused.status, refused.code, calls()], [409, 'external_active', before]);
  // A question there waits for its answer in the terminal.
  write(asked, said, asked, { source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Which one?' }] } }] });
  assert.equal((await card((x) => x.status === 'attention')).externalActive, true);
  assert.equal((await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'again' })).code, 'external_active');
  write(asked, said, asked, said);
  assert.equal((await card((x) => x.actionType === 'review')).externalActive, false);
  assert.equal((await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'again' })).status, 202);
});

test('a schedule that starts while agy is being checked still blocks the CLI task', { skip }, async (t) => {
  const s = await startServer(t);
  await s.create();
  await s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.status === 'done'));
  const calls = fs.readFileSync(s.file('calls'), 'utf8');
  for (const send of [() => s.create(), () => s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'again' })]) {
    fs.writeFileSync(s.file('hold'), '');
    fs.appendFileSync(s.file('bin/agy'), '\n'); // a changed file is checked anew
    const checks = fs.statSync(s.file('checks')).size;
    const answer = send();
    while (fs.statSync(s.file('checks')).size === checks) await sleep(5);
    fs.writeFileSync(s.file('protect'), '');
    fs.rmSync(s.file('hold'));
    assert.equal((await answer).status, 409);
    fs.rmSync(s.file('protect'));
  }
  assert.equal(fs.readFileSync(s.file('calls'), 'utf8'), calls, 'nothing was sent');
});

test('without agy the answer is a sentence, not a code', { skip }, async (t) => {
  const s = await startServer(t, { agy: false });
  const answer = await s.create();
  assert.deepEqual([answer.status, answer.error], [409, '서버에서 agy를 찾지 못했습니다.']);
});

test('a run in progress is never called unconfirmed', { skip }, async (t) => {
  const s = await startServer(t);
  await s.create({ prompt: 'wait' });
  const find = (state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.status === 'running');
  for (const text of ['Antigravity CLI', 'partly']) {
    if (text === 'partly') fs.writeFileSync(s.file('go'), '');
    const task = await s.until((state) => [find(state)].find((x) => x?.summary === text));
    assert.deepEqual([task.status, task.fullSummary, task.actionHighlight], ['running', text, '']);
  }
});

test('the status tag at the end of an answer is never shown', { skip }, async (t) => {
  const s = await startServer(t);
  await s.create({ prompt: 'tag' });
  for (const status of ['running', 'done']) {
    if (status === 'done') fs.writeFileSync(s.file('go'), '');
    const task = await s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.status === status && x.liveRun.lastMessage));
    assert.deepEqual([task.summary, task.fullSummary, task.liveRun.lastMessage], ['answer', 'answer', 'answer']);
    assert.doesNotMatch(JSON.stringify(task), /clef:/);
  }
});

test('a stopped answer hides half a status tag, and other comments stay visible', { skip }, async (t) => {
  const s = await startServer(t);
  await s.create({ prompt: 'html' });
  const at = (check) => s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.lastMessage && check(x.liveRun)));
  assert.equal((await at((run) => run.status === 'running')).summary, 'Comments start with <!-- and end later.');
  await s.call('/api/tasks/agy%3Aabc/stop', {});
  await at((run) => run.endedAt);
  await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'cut' });
  await at((run) => run.prompt === 'cut' && run.status === 'running');
  await s.call('/api/tasks/agy%3Aabc/stop', {});
  const { liveRun } = await at((run) => run.prompt === 'cut' && run.endedAt);
  assert.deepEqual([liveRun.status, liveRun.lastMessage], ['stopped', 'answer']);
  assert.doesNotMatch(liveRun.logs.join(), /<!/);
});

test('a declined request leaves the next step, not an earlier answer', { skip }, async (t) => {
  const s = await startServer(t);
  await s.create();
  const at = (check) => s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun && check(x.liveRun)));
  await at((run) => run.status === 'done');
  await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'delete' });
  const { liveRun } = await at((run) => run.approval);
  await s.call('/api/tasks/agy%3Aabc/approval', { token: liveRun.approval.token, allow: false });
  const task = await at((run) => run.endedAt);
  const text = '거절한 요청은 실행하지 않았습니다. 계속하려면 다음 지시를 보내 주세요.';
  assert.deepEqual([task.status, task.actionType, task.summary, task.fullSummary, task.actionHighlight],
    ['attention', 'decision', text, text, text]);
  assert.match(task.liveRun.logs.at(-1), /요청을 거절해 끝남/);
  // The next answer takes its place.
  await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'x' });
  const next = await at((run) => run.endedAt && run.prompt === 'x');
  assert.deepEqual([next.actionType, next.summary], ['review', 'hello']);
});

test('a request too large to show is cancelled and the card says so', { skip }, async (t) => {
  const s = await startServer(t);
  await s.create({ prompt: 'big' });
  const task = await s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.endedAt));
  assert.deepEqual([task.status, task.actionType, task.liveRun.status], ['attention', 'blocked', 'error']);
  assert.match(task.actionHighlight, /너무 커서 자동으로 취소/);
});

test('a task can be taken back from the terminal after its folder is gone', { skip }, async (t) => {
  const s = await startServer(t);
  const folder = s.file('work');
  fs.mkdirSync(folder);
  await s.create({ cwd: folder });
  await s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.liveRun?.status === 'done'));
  const store = JSON.parse(fs.readFileSync(s.file('data/store.json'), 'utf8'));
  Object.assign(store.taskMeta['agy:abc'].agy, { handed: true, handedAt: 1, state: 'running' });
  fs.writeFileSync(s.file('data/store.json'), JSON.stringify(store));
  fs.rmdirSync(folder);
  await s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && x.handed));
  assert.equal((await s.call('/api/tasks/agy%3Aabc/open', { target: 'reclaim' })).status, 200);
  const { agy } = JSON.parse(fs.readFileSync(s.file('data/store.json'), 'utf8')).taskMeta['agy:abc'];
  assert.deepEqual([agy.handed, agy.state], [false, 'done']);
  // Only a task that was handed over can be taken back, and nothing runs without the folder.
  assert.equal((await s.call('/api/tasks/agy%3Aabc/open', { target: 'reclaim' })).status, 409);
  assert.equal((await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'again' })).status, 409);
});

test('what a terminal left unfinished does not block a CLI task that was taken back', { skip }, async (t) => {
  const s = await startServer(t);
  await s.create();
  const card = (check) => s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && check(x)));
  await card((x) => x.liveRun?.status === 'done');
  const store = JSON.parse(fs.readFileSync(s.file('data/store.json'), 'utf8'));
  Object.assign(store.taskMeta['agy:abc'].agy, { handed: true, handedAt: Date.now(), time: Date.now() - 60_000 });
  fs.writeFileSync(s.file('data/store.json'), JSON.stringify(store));
  const logs = s.file('.gemini/antigravity-cli/brain/abc/.system_generated/logs');
  fs.mkdirSync(logs, { recursive: true });
  const write = () => fs.writeFileSync(path.join(logs, 'transcript.jsonl'), [{ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'please' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Which one?' }] } }] }]
    .map((line, i) => JSON.stringify({ created_at: new Date().toISOString(), step_index: i, cwd: s.dir, ...line })).join('\n') + '\n');
  await sleep(1500); // later than the end of our run
  write();
  await card((x) => x.handed && x.actionType === 'decision');
  assert.equal((await s.call('/api/tasks/agy%3Aabc/open', { target: 'reclaim' })).status, 200);
  assert.equal((await card((x) => !x.handed)).externalActive, false);
  // A terminal that is still open after all shows itself by what it writes from now on.
  await sleep(3500);
  write();
  await card((x) => x.externalActive);
  assert.equal((await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'again' })).code, 'external_active');
  assert.equal((await s.call('/api/tasks/agy%3Aabc/prompt', { prompt: 'again', force: true })).status, 202);
});

test('a session whose terminal was killed in the middle of a tool can be handed over once it is taken back', { skip }, async (t) => {
  const s = await startServer(t, { notes: true });
  await s.create();
  const card = (check) => s.until((state) => state.tasks.find((x) => x.id === 'agy:abc' && check(x)));
  await card((x) => x.liveRun?.status === 'done');
  const logs = s.file('.gemini/antigravity-cli/brain/abc/.system_generated/logs');
  fs.mkdirSync(logs, { recursive: true });
  await sleep(3500); // later than the end of our run
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), [{ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'please' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Let me run it.', tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 60' } }] }]
    .map((line, i) => JSON.stringify({ created_at: new Date().toISOString(), step_index: i, cwd: s.dir, ...line })).join('\n') + '\n');
  const store = JSON.parse(fs.readFileSync(s.file('data/store.json'), 'utf8'));
  Object.assign(store.taskMeta['agy:abc'].agy, { handed: true, handedAt: Date.now() - 60_000, time: Date.now() - 120_000 });
  store.settings = { ...store.settings, notifyMacOS: true };
  fs.writeFileSync(s.file('data/store.json'), JSON.stringify(store));
  await card((x) => x.handed && x.status === 'running');
  await sleep(1200); // a poll has seen it running
  const notes = () => (fs.existsSync(s.file('notes')) ? fs.readFileSync(s.file('notes'), 'utf8') : '');
  const before = notes();
  assert.equal((await s.call('/api/tasks/agy%3Aabc/handoff')).code, 'handoff_running');
  assert.equal((await s.call('/api/tasks/agy%3Aabc/open', { target: 'reclaim' })).status, 200);
  const back = await card((x) => !x.handed);
  assert.deepEqual([back.status, back.actionType, back.externalActive], ['attention', 'review', false]);
  assert.equal((await s.call('/api/tasks/agy%3Aabc/handoff')).status, 200);
  await sleep(1500);
  assert.equal(notes(), before, 'what the user has just done is no news');
});

const HOUR = 3600_000;
const merged = (agy, record, now = Date.now()) => mergeAgyTasks(
  { taskMeta: { 'agy:a': { origin: 'agent-clef', agy: { cwd: '/w', ...agy } } } }, record ? [{ rawId: 'a', ...record }] : [], 14, now)[0];

test('a run cut off with the server stays unconfirmed, whatever its transcript says', () => {
  const now = Date.now();
  for (const [status, actionType] of [['attention', 'review'], ['running', null]]) {
    const record = { status, actionType, summary: 'Let me look first.', updatedAt: now - 30_000 };
    const task = merged({ state: 'running', time: now - 60_000 }, record);
    assert.deepEqual([task.status, task.actionType], ['attention', 'blocked']);
    assert.match(task.summary, /결과 미확인/);
    // Handed to the terminal, the conversation goes on there, but only once something new is written.
    const handed = (handedAt) => merged({ state: 'running', time: now - 60_000, handed: true, handedAt }, record);
    assert.equal(handed(now - 40_000).summary, 'Let me look first.');
    assert.match(handed(now - 20_000).summary, /결과 미확인/);
  }
});

test('only a turn written after our run and not long ago counts as active in a terminal', () => {
  const now = Date.now();
  const active = (agy, record) => merged({ state: 'done', time: now - 60_000, ...agy }, { status: 'running', updatedAt: now - 30_000, ...record }).turnActive;
  assert.deepEqual([active(), active({ state: 'stopped' }), active({ state: 'declined' }), active({}, { statusBasis: 'estimate' }),
    // After a crash nobody knows whether it is our orphan or a terminal that writes. Either is a reason to ask first.
    active({ state: 'running' }), active({ time: now - 3 * HOUR }, { status: 'attention', asking: true, updatedAt: now - 2 * HOUR })],
  [true, true, true, true, true, true]);
  assert.deepEqual([active({}, { status: 'attention' }), active({}, { updatedAt: now - 58_000 }), active({ handed: true, handedAt: now - 60_000 }),
    active({ state: 'running' }, { updatedAt: now - 58_000 }), active({ time: now - HOUR }, { updatedAt: now - HOUR / 2 - 1000 }), merged({ state: 'done', time: now }).turnActive],
  [false, false, false, false, false, false]);
});

test('a turn that a terminal broke off does not keep a session busy after it was taken back', () => {
  const now = Date.now();
  const written = now - 10 * 60_000;
  const card = (agy, over) => merged({ state: 'done', time: now - HOUR, ...agy },
    { status: 'running', actionType: null, actionHighlight: 'sleep 60', summary: 'Let me run it.', statusBasis: 'estimate', updatedAt: written, ...over }, now);
  const back = card({ reclaimedAt: now });
  assert.deepEqual([back.status, back.actionType, back.actionHighlight, back.statusBasis, isBusy(back)], ['attention', 'review', 'Let me run it.', null, false]);
  assert.equal(card({ reclaimedAt: now }, { statusBasis: 'suspect' }).statusBasis, 'suspect');
  // Still in the terminal, never handed over, or gone on there after it was taken back.
  assert.deepEqual([{ handed: true, handedAt: now - HOUR, reclaimedAt: now }, {}, { reclaimedAt: written - 60_000 }].map((agy) => isBusy(card(agy))), [true, true, true]);
  // While a subagent works, only its own transcript goes on.
  const busy = (...workers) => isBusy(card({ reclaimedAt: now - 60_000 }, { workers }));
  const child = (updatedAt, workers) => ({ status: 'running', updatedAt, workers });
  assert.deepEqual([busy(child(), child(now - 5000)), busy(child(written, [child(now - 5000)])), busy(child(), child(written, [child(written)]))], [true, true, false]);
  // A question that was still open stays one.
  assert.equal(card({ reclaimedAt: now }, { status: 'attention', actionType: 'decision', asking: true }).actionType, 'decision');
});

test('a finished CLI task follows its transcript and leaves "my turn" after a day', () => {
  const time = Date.now() - 72 * HOUR;
  assert.equal(merged({ state: 'done', time }, { status: 'done', actionType: null, updatedAt: time }).status, 'done');
  assert.equal(merged({ state: 'done', time }).status, 'done');
  const recent = Date.now() - HOUR;
  const task = merged({ state: 'done', time: recent }, { status: 'attention', actionType: 'decision', updatedAt: recent });
  assert.deepEqual([task.status, task.actionType], ['attention', 'decision']);
  // Without the final answer the transcript looks settled; the result still has to be seen.
  const unseen = merged({ state: 'done', time: recent }, { status: 'done', actionType: null, updatedAt: recent - 1000 });
  assert.deepEqual([unseen.status, unseen.actionType], ['attention', 'review']);
  assert.deepEqual([merged({ state: 'done', time: recent }).status, merged({ state: 'error', time }).status], ['attention', 'attention']);
});

test('a declined request is still shown after a restart, until something newer or a day passes', () => {
  const time = Date.now() - HOUR;
  const record = { status: 'attention', actionType: 'review', summary: 'Earlier answer', updatedAt: time };
  const card = (agy, over) => { const x = merged({ state: 'declined', time, ...agy }, { ...record, ...over }); return [x.status, x.actionType, x.summary.slice(0, 7)]; };
  assert.deepEqual(card(), ['attention', 'decision', '거절한 요청은']);
  assert.deepEqual(card({}, { summary: 'Newer', updatedAt: time + 60_000 }), ['attention', 'review', 'Newer']);
  assert.deepEqual(card({ time: time - 72 * HOUR }, { updatedAt: time - 72 * HOUR }), ['done', null, '거절한 요청은']);
});

// ---------- The page ----------
const task = (id, over = {}) => ({
  id, rawId: 'a', agent: 'Gemini', title: `Title ${id}`, repo: 'shop', branch: 'main', cwd: '/w', status: 'attention', actionType: 'review',
  summary: 's', logs: [], recentTurns: [], prLinks: [], createdAt: 1, updatedAt: 2, ...over,
});
const snap = (tasks, cli = { available: true, version: '1.6.4', terminal: true }) => ({
  tasks, epics: [], knownRepos: [{ repo: 'shop', branch: 'main', cwd: '/w' }],
  adapters: { Gemini: { available: true, count: 1, source: 'x', state: 'ok', cli } }, system: null, setup: { missing: [] }, settings: {},
});

test('CLI tasks take plain follow-ups; other cards open as before', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('agy:a', { source: 'agy' }), task('claude:a', { agent: 'Claude' }),
    task('agy:b', { source: 'agy-external' })]) });
  await page.click('[data-task-id="claude:a"]');
  assert.equal(page.isVisible('#drawer-prompt-form .prompt-options-row'), true);
  await page.click('[data-task-id="agy:a"]');
  assert.equal(page.isVisible('#drawer-prompt-form .prompt-options-row'), false);
  await page.type('#drawer-prompt-input', 'go on');
  await page.click('#btn-send-prompt');
  assert.deepEqual(page.sent('POST', '/prompt').map(({ body: { sendId, ...body } }) => body), [{ prompt: 'go on' }]);
  await page.click('[data-task-id="agy:b"]');
  assert.equal(page.isVisible('#drawer-prompt-form'), false);
  assert.equal(page.isVisible('#btn-open-resume'), false);
  assert.equal(page.sent('GET', 'agent=Gemini').length + page.sent('GET', 'agent=Antigravity').length, 0);
});

test('a CLI task that seems to run elsewhere can still be sent to after asking', { skip }, async (t) => {
  const page = await openPage(t, { snapshot: snap([task('agy:a', { source: 'agy' })]) });
  page.routes['POST /api/tasks/agy%3Aa/prompt'] = (body) => (body.force ? {} : Object.assign(new Error('busy'), { code: 'external_active' }));
  await page.click('[data-task-id="agy:a"]');
  await page.type('#drawer-prompt-input', 'go on');
  await page.click('#btn-send-prompt');
  assert.equal(page.isVisible('#drawer-external'), true);
  await page.click('#btn-external-send');
  assert.equal(page.isVisible('#drawer-external'), false);
  assert.deepEqual(page.sent('POST', '/prompt').map(({ body: { sendId, ...body } }) => body), [{ prompt: 'go on' }, { prompt: 'go on', force: true }]);
});

test('the details of a CLI task show nothing left over', async (t) => {
  const said = '거절한 요청은 실행하지 않았습니다. 계속하려면 다음 지시를 보내 주세요.';
  const liveRun = { status: 'done', declined: true, startedAt: 1, endedAt: 2, lastMessage: 'I will.', logs: ['I will.', '⏹ 요청을 거절해 끝남'] };
  const page = await openPage(t, { snapshot: snap([task('agy:a', { source: 'agy', summary: said, fullSummary: said, liveRun }),
    task('claude:a', { agent: 'Claude' })]) });
  // The model list cannot be read here, which only concerns the Claude task.
  for (const [id, note] of [['claude:a', true], ['agy:a', false], ['claude:a', true]]) {
    await page.click(`[data-task-id="${id}"]`);
    assert.equal(page.isVisible('#drawer-model-note'), note, id);
    if (id === 'agy:a') assert.equal(page.text('#drawer-live-logs'), liveRun.logs.join(''));
  }
});

test('the log of a CLI task shows the answer once, where it was said', async (t) => {
  const long = 'I will. ' + 'x'.repeat(400);
  const cut = `[10:00:01] ${long.slice(0, 239)}…`;
  const why = '승인 요청이 너무 커서 자동으로 취소했습니다.';
  for (const [run, expected] of [
    [{ status: 'error', lastMessage: 'I will.', logs: ['[10:00:01] I will.', why] }, ['[10:00:01] I will.', why]],
    [{ status: 'stopped', lastMessage: long, logs: [cut, '⏹ 중단됨'] }, [`[10:00:01] ${long}`, '⏹ 중단됨']],
    [{ status: 'error', lastMessage: 'I will.\n\nNow.', logs: ['[10:00:01] I will. Now.', why] }, ['[10:00:01] I will.\n\nNow.', why]],
    // Nothing logged the answer when the connection was lost, or while it still arrives.
    [{ status: 'error', lastMessage: 'half', logs: ['연결 끊김'] }, ['연결 끊김', 'half']],
    [{ status: 'running', lastMessage: 'half', logs: ['시작'] }, ['시작', 'half']],
  ]) {
    const page = await openPage(t, { snapshot: snap([task('agy:a', { source: 'agy', summary: why, fullSummary: why, liveRun: { startedAt: 1, prompt: 'x', ...run } })]) });
    await page.click('[data-task-id="agy:a"]');
    assert.equal(page.text('#drawer-live-logs'), expected.join(''), JSON.stringify(run).slice(0, 60));
  }
});

test('a task handed to the terminal offers to take it back', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('agy:a', { source: 'agy', handed: true })]) });
  await page.click('[data-task-id="agy:a"]');
  assert.equal(page.isVisible('#drawer-prompt-form'), false);
  await page.click('#drawer-prompt-unsupported button');
  assert.deepEqual(page.sent('POST', '/open').map((r) => r.body), [{ target: 'reclaim' }]);
});

test('the new task form offers the CLI only when it can run, without model choices', async (t) => {
  const page = await openPage(t, { snapshot: snap([]) });
  await page.click('#btn-new-task');
  await page.click('[data-new-agent="Antigravity"]');
  assert.equal(page.$('#new-task-model').disabled, true);
  assert.equal(page.isVisible('#new-task-model-note'), false);
  assert.equal(page.isVisible('#agy-disclosure'), true);
  await page.click('[data-new-agent="Claude"]');
  assert.equal(page.$('#new-task-model').disabled, false);
  assert.equal(page.isVisible('#agy-disclosure'), false);

  const without = await openPage(t, { snapshot: snap([], { available: false, reason: 'agy_unsupported' }) });
  assert.equal(without.$('[data-new-agent="Antigravity"]').disabled, true);
  assert.match(without.text('#agy-availability'), /ACP/);
});

test('messages of CLI tasks follow the language', async (t) => {
  const texts = ['결과 미확인 · 이전 실행을 확인해 주세요.', 'Antigravity CLI 실행 오류', '중단됨', 'Antigravity CLI 사용량 한도에 도달했습니다.'];
  const page = await openPage(t, { local: { agentclef_lang: 'en' },
    snapshot: snap(texts.map((text, i) => task(`agy:${i}`, { source: 'agy', actionHighlight: text, summary: text, fullSummary: text }))) });
  assert.doesNotMatch(page.$$('.callout-text').map((el) => el.textContent).join(), HANGUL);
  await page.click('[data-task-id="agy:0"]');
  assert.doesNotMatch(page.text('#drawer-summary'), HANGUL);
});

test('the worktree button of any card stays put while updates arrive', async (t) => {
  for (const [over, shown] of [[{ agent: 'Claude' }, true], [{ source: 'agy' }, true], [{ source: 'agy', handed: true }, false],
    [{ source: 'agy-external' }, false], [{ agent: 'Claude', isManagedWorktree: false }, false]]) {
    const at = (updatedAt) => snap([task('claude:a', { isManagedWorktree: true, updatedAt, ...over })]);
    const page = await openPage(t, { snapshot: at(2) });
    await page.click('[data-task-id="claude:a"]');
    for (let i = 3; i < 7; i++) {
      assert.equal(page.isVisible('#btn-remove-worktree'), shown, JSON.stringify(over));
      await page.push(at(i));
    }
  }
});
