import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fetchClaudeTasks, extractClaudeUsage } from '../src/adapters/claude.mjs';
import { parseClaudeAgents } from '../src/adapters/claude-status.mjs';
import { fetchCodexTasks } from '../src/adapters/codex.mjs';
import { fetchAntigravityTasks } from '../src/adapters/antigravity.mjs';
import { readTokenUsage, tokenBudget } from '../src/adapters/token-usage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, records, ageSec = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const when = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(file, when, when);
}

// ---------- Claude records ----------
let seq = 0;
const user = (content, extra = {}) => ({ type: 'user', uuid: `u${++seq}`, version: '9.9.9', message: { role: 'user', content }, ...extra });
const result = (id, content = 'ok') => user([{ type: 'tool_result', tool_use_id: id, content }]);
const call = (id, name, input = {}, messageId = `m-${id}`) => ({ type: 'assistant', uuid: `a${++seq}`,
  message: { role: 'assistant', id: messageId, stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } });
const reply = (text, extra = {}) => ({ type: 'assistant', uuid: `a${++seq}`,
  message: { role: 'assistant', id: `m${++seq}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...extra });
const BASH = { command: 'npm test' };

async function claude(t, records, { age = 0, agent } = {}) {
  const homeDir = tempDir(t);
  write(path.join(homeDir, 'projects', 'p', 's.jsonl'), records, age);
  const agents = agent === undefined ? null
    : parseClaudeAgents(JSON.stringify(agent ? [{ sessionId: 's', pid: 1, ...agent }] : []));
  const res = await fetchClaudeTasks({ homeDir, agents });
  return { res, task: res.tasks[0] };
}

test('Claude CLI state overrides elapsed time in both directions', async (t) => {
  const records = [user('시작'), call('t1', 'Bash', BASH)];
  for (const [agent, age, status, basis] of [
    [{ status: 'busy' }, 7200, 'running', null],
    [{ status: 'waiting', waitingFor: 'permission prompt' }, 1, 'attention', null],
    [undefined, 5, 'running', null],
    [undefined, 120, 'running', 'estimate'],
    [undefined, 25 * 3600, 'done', null],
    [null, 120, 'running', 'estimate'], // CLI works but does not list the session
    [null, 3600, 'done', null], // closed in the middle of a turn
    [{ status: 'brand-new' }, 1200, 'running', 'estimate'], // open, but in a state we do not know
  ]) {
    const { task } = await claude(t, records, { age, agent });
    assert.deepEqual([task.status, task.statusBasis], [status, basis], JSON.stringify([agent, age]));
  }
  const other = await claude(t, records, { age: 1, agent: { status: 'waiting', waitingFor: 'input needed' } });
  assert.equal(other.task.actionType, 'decision');
  assert.doesNotMatch(other.task.actionHighlight, /승인/);
});

test('unusable claude agents output means unknown, never idle', () => {
  assert.equal(parseClaudeAgents('not json'), null);
  assert.equal(parseClaudeAgents('{}'), null);
  assert.equal(parseClaudeAgents(null), null);
  assert.equal(parseClaudeAgents('[{"sessionId":"s","status":"brand-new"}]').get('s').status, null);
  const twice = parseClaudeAgents('[{"sessionId":"s","pid":1,"status":"busy"},{"sessionId":"s","pid":2,"status":"idle"}]').get('s');
  assert.equal(twice.status, 'busy');
  assert.deepEqual(twice.pids, [1, 2]);
});

test('parallel Claude calls stay open until each result arrives', async (t) => {
  const both = [user('시작'), call('t1', 'Read', {}, 'm1'), call('t2', 'Bash', BASH, 'm1'), result('t1')];
  assert.equal((await claude(t, both, { age: 60 })).task.statusBasis, 'estimate');
  const { task } = await claude(t, [...both, result('t2')], { age: 60 });
  assert.deepEqual([task.status, task.statusBasis], ['running', null], 'thinking after the last result');
});

test('Claude questions and plans need the user at once, interrupted turns are not errors', async (t) => {
  const ask = await claude(t, [user('시작'), call('q', 'AskUserQuestion', { questions: [{ question: '어느 쪽?' }] })]);
  assert.equal(ask.task.actionType, 'decision');
  assert.equal(ask.task.actionHighlight, '답변 대기 중: 어느 쪽?');
  const stopped = await claude(t, [user('시작'), reply('계획입니다'), call('p', 'ExitPlanMode'), result('p', 'rejected'),
    user([{ type: 'text', text: '[Request interrupted by user for tool use]' }])]);
  assert.deepEqual([stopped.task.status, stopped.task.actionType], ['attention', 'review']);
  assert.equal(stopped.task.lastUserPrompt, '시작');
});

test('long lines and runs of bookkeeping records do not hide a running turn', async (t) => {
  const start = [user('시작'), call('t1', 'Bash', BASH)];
  const big = await claude(t, [...start, result('t1', 'x'.repeat(300_000))], { age: 20 });
  assert.equal(big.task.status, 'running');
  assert.equal(big.task.lastUserPrompt, '시작');
  const meta = Array.from({ length: 80 }, () => ({ type: 'api-request', padding: 'x'.repeat(2000) }));
  assert.equal((await claude(t, [...start, ...meta], { age: 5 })).task.status, 'running');
});

test('a transcript whose end has no conversation within the limit is unreadable, not done', async (t) => {
  const filler = Array.from({ length: 50 }, () => ({ type: 'api-request', padding: 'x'.repeat(100_000) }));
  const { res, task } = await claude(t, [user('시작'), ...filler]);
  assert.deepEqual([task.status, task.actionType, res.state], ['attention', 'unreadable', 'partial']);
});

test('changed Claude formats are reported', async (t) => {
  for (const [label, last] of [
    ['renamed type', reply('정해 주세요', { type: 'assistant_message' })],
    ['missing content', { type: 'assistant', uuid: 'x', message: { role: 'assistant' } }],
    ['tool without id', { type: 'assistant', uuid: 'x', message: { role: 'assistant', id: 'm', content: [{ type: 'tool_use', name: 'Bash' }] } }],
  ]) {
    const { res, task } = await claude(t, [user('시작'), last], { age: 5 });
    assert.deepEqual([task.actionType, res.state, res.unreadable, res.version], ['unreadable', 'partial', 1, '9.9.9'], label);
  }
  const unknown = await claude(t, Array.from({ length: 12 }, (_, i) => ({ kind: 'x', i })));
  assert.equal(unknown.res.tasks.length, 1, 'the card must not vanish');
  assert.equal(unknown.task.actionType, 'unreadable');
  const busy = await claude(t, [user('시작'), reply('?', { type: 'assistant_message' })], { agent: { status: 'busy' } });
  assert.equal(busy.task.status, 'running', 'the CLI still knows');
});

test('new bookkeeping kinds and empty sessions raise no warning', async (t) => {
  const extra = [
    { type: 'brand-new-kind', data: 1 },
    { type: 'api-request-blob', message: { role: 'user', content: [] } },
    { type: 'attachment', uuid: 'z', attachment: { type: 'whatever' } },
  ];
  const { res, task } = await claude(t, [user('시작'), reply('끝났습니다'), ...extra]);
  assert.deepEqual([res.state, task.actionType], ['ok', 'review']);
  const cleared = await claude(t, [user('<command-name>/clear</command-name>'), ...extra]);
  assert.deepEqual([cleared.res.state, cleared.res.tasks.length], ['ok', 0]);
});

// ---------- Tokens ----------
const usage = (id, out) => ({ type: 'assistant', message: { id, role: 'assistant', content: [],
  usage: { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: out } } });

test('token totals count a response once and read only what was appended', (t) => {
  const file = path.join(tempDir(t), 'u.jsonl');
  const read = (budget) => readTokenUsage(file, '"usage"', extractClaudeUsage, budget);
  write(file, [usage('a', 5), usage('a', 5), { ...usage('sub', 5), isSidechain: true }]);
  assert.deepEqual(read(), { total: 116, cached: 100 });

  const line = JSON.stringify(usage('b', 9)) + '\n';
  fs.appendFileSync(file, line.slice(0, 40));
  assert.deepEqual(read(), { total: 116, cached: 100 }, 'half-written line');
  fs.appendFileSync(file, line.slice(40));
  const budget = tokenBudget();
  assert.deepEqual(read(budget), { total: 236, cached: 200 });
  assert.equal(32 * 1024 * 1024 - budget.left, Buffer.byteLength(line));
  read(budget);
  assert.equal(32 * 1024 * 1024 - budget.left, Buffer.byteLength(line), 'unchanged file is not read again');

  write(file, [usage('c', 1)]);
  assert.deepEqual(read(), { total: 112, cached: 100 }, 'replaced file starts over');
});

test('a long first read is spread out and lines may exceed one chunk', (t) => {
  const file = path.join(tempDir(t), 'u.jsonl');
  write(file, [usage('a', 5), { type: 'user', text: 'x'.repeat(9 * 1024 * 1024) }, usage('b', 5)]);
  const read = (left) => readTokenUsage(file, '"usage"', extractClaudeUsage, { left });
  assert.equal(read(1), null, 'no partial total is shown');
  assert.deepEqual(read(64 * 1024 * 1024), { total: 232, cached: 200 });
});

// ---------- Codex ----------
const event = (type, extra = {}) => ({ type: 'event_msg', payload: { type, ...extra } });
const item = (type, text) => event('item_completed', { item: { type, content: [{ type: 'text', text }] } });
const context = (approvals_reviewer, approval_policy = 'on-request') =>
  ({ type: 'turn_context', payload: { approvals_reviewer, approval_policy } });
const exec = (id, input) => ({ type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', call_id: id, name: 'exec', input } });
const output = (id) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: [] } });
const ESCALATED = 'await tools.exec_command({cmd:"git push origin main",sandbox_permissions:"require_escalated"})';

function codexHome(t, records, age = 0) {
  const homeDir = tempDir(t);
  const rollout = path.join(homeDir, 'r.jsonl');
  write(rollout, records, age);
  execFileSync('python3', ['-c', `import sqlite3,sys,time
c=sqlite3.connect(sys.argv[1]);n=int(time.time())-90000
c.execute('create table threads(id,rollout_path,created_at,updated_at,source,cwd,title,tokens_used,archived)')
c.execute('insert into threads values(?,?,?,?,?,?,?,?,?)',('x',sys.argv[2],n,n+int(sys.argv[3]),'cli','/tmp','t',1000,0));c.commit()`,
    path.join(homeDir, 'state_5.sqlite'), rollout, String(90000 - age)]);
  return homeDir;
}

test('current Codex records are understood', async (t) => {
  const homeDir = codexHome(t, [event('task_started'), item('UserMessage', '배포해줘'), context('auto_review'),
    exec('c1', ESCALATED), output('c1'), item('AgentMessage', '배포했습니다'),
    event('token_count', { info: { total_token_usage: { total_tokens: 1000, cached_input_tokens: 900 } } }), event('task_complete')], 60);
  const { tasks: [task], state } = await fetchCodexTasks({ homeDir });
  assert.equal(state, 'ok');
  assert.equal(task.lastUserPrompt, '배포해줘');
  assert.deepEqual([task.status, task.actionType, task.turnActive], ['attention', 'review', false]);
  assert.deepEqual([task.tokensUsed, task.tokensCached], [1000, 900]);
});

test('Codex asks the user only for escalated calls that the user reviews', async (t) => {
  for (const [label, ctx, input, status, basis] of [
    ['user reviews', [context('user')], ESCALATED, 'attention', null],
    ['automatic reviewer', [context('auto_review')], ESCALATED, 'running', null],
    ['never asks', [context('user', 'never')], ESCALATED, 'running', null],
    ['inside the sandbox', [context('user')], 'await tools.exec_command({cmd:"npm test"})', 'running', null],
    ['settings unknown', [], ESCALATED, 'running', 'estimate'],
  ]) {
    const homeDir = codexHome(t, [event('task_started'), item('UserMessage', '해줘'), ...ctx, exec('c1', input)], 60);
    const { tasks: [task] } = await fetchCodexTasks({ homeDir });
    assert.deepEqual([task.status, task.statusBasis, task.turnActive], [status, basis, true], label);
    if (status === 'attention') assert.equal(task.actionHighlight, '실행 승인 대기 중: git push origin main');
  }
});

test('Codex: not installed, unreadable and unknown formats are told apart', async (t) => {
  assert.equal((await fetchCodexTasks({ homeDir: path.join(tempDir(t), 'none') })).state, 'missing');

  const damaged = tempDir(t);
  fs.writeFileSync(path.join(damaged, 'state_5.sqlite'), 'not a database at all'.repeat(100));
  const broken = await fetchCodexTasks({ homeDir: damaged });
  assert.deepEqual([broken.state, broken.reasonCode], ['error', 'db']);
  assert.doesNotMatch(broken.reason, /import json/, 'the query script is not an error message');

  const other = tempDir(t);
  execFileSync('python3', ['-c', 'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("create table a(b)");c.commit()', path.join(other, 'state_6.sqlite')]);
  assert.equal((await fetchCodexTasks({ homeDir: other })).reasonCode, 'schema');

  const homeDir = codexHome(t, Array.from({ length: 12 }, () => ({ type: 'v2', body: {} })));
  const { state, tasks: [task] } = await fetchCodexTasks({ homeDir });
  assert.deepEqual([state, task.actionType], ['partial', 'unreadable']);

  const saved = process.env.PATH;
  process.env.PATH = damaged;
  try {
    assert.equal((await fetchCodexTasks({ homeDir })).reasonCode, 'no_python');
  } finally { process.env.PATH = saved; }
});

test('Gemini tokens are cumulative', async (t) => {
  const homeDir = tempDir(t);
  const step = (step_index) => ({ step_index, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '답',
    input_tokens: 10, cache_read_tokens: 80, output_tokens: 10 });
  write(path.join(homeDir, 'brain', 'g', '.system_generated', 'logs', 'transcript.jsonl'),
    [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '질문' }, step(1), step(2)]);
  const { tasks: [task] } = await fetchAntigravityTasks({ homeDir });
  assert.deepEqual([task.tokensUsed, task.tokensCached], [200, 160]);
});

// ---------- Server ----------
// The fake CLI reports whatever agents.json holds and records every prompt it is given.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), dir = __dirname;
fs.appendFileSync(dir + '/calls.log', args.join(' ') + '\\n');
if (args[0] === 'agents') {
  const file = dir + '/agents.json';
  if (!fs.existsSync(file)) { console.log('Usage: claude [options] [prompt]\\n  --json-schema <schema>'); process.exit(); }
  console.log(args[1] === '--help' ? 'Usage: claude agents [options]\\n  --json  Print' : fs.readFileSync(file, 'utf8'));
} else if (!args.includes('--help')) {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', session_id: 's', result: 'done' })));
}`;

async function serve(t, { agents, records, age = 60 }) {
  const dir = tempDir(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'notify.mjs'), `import fs from 'node:fs';
export async function sendMacNotification(n) { fs.appendFileSync(${JSON.stringify(path.join(dir, 'notes.log'))}, n.title + '\\n'); return {}; }`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  const setAgents = (list) => fs.writeFileSync(path.join(bin, 'agents.json'), JSON.stringify(list));
  if (agents) setAgents(agents);
  const transcript = path.join(dir, '.claude', 'projects', 'p', 's.jsonl');
  write(transcript, records.map((r) => ({ cwd: dir, ...r })), age);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: [bin, '/usr/bin', '/bin'].join(':'), AGENTCLEF_POLL_MS: '600000' } });
  t.after(async () => { child.kill('SIGKILL'); if (child.exitCode == null && !child.signalCode) await once(child, 'exit'); });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { await fetch(url + '/logo.svg'); break; } catch (err) { if (i > 100) throw err; await sleep(50); }
  }
  const post = async (target, body) => {
    const res = await fetch(url + target, { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return {
    transcript, setAgents, post,
    task: async () => (await (await fetch(url + '/api/state')).json()).tasks.find((x) => x.rawId === 's'),
    state: async () => (await fetch(url + '/api/state')).json(),
    prompt: (extra = {}) => post('/api/tasks/claude%3As/prompt', { prompt: '이어서', ...extra }),
    hook: (event, toolName) => post('/api/hook', { agent: 'claude', sessionId: 's', event, toolName }),
    calls: () => fs.readFileSync(path.join(bin, 'calls.log'), 'utf8').split('\n').filter(Boolean),
    notes: () => (fs.existsSync(path.join(dir, 'notes.log')) ? fs.readFileSync(path.join(dir, 'notes.log'), 'utf8') : ''),
  };
}
const RUNNING = [user('시작'), call('t1', 'Bash', BASH)];
const isRun = (line) => line.startsWith('-p ') && line.includes('--resume s');

test('a session running elsewhere is confirmed before sending, and force always works', async (t) => {
  const s = await serve(t, { agents: [{ sessionId: 's', pid: 1, status: 'busy' }], records: RUNNING });
  const blocked = await s.prompt();
  assert.deepEqual([blocked.status, blocked.body.code], [409, 'external_active']);
  assert.equal(s.calls().filter(isRun).length, 0);
  assert.equal((await s.prompt({ force: true })).status, 202);
  for (let i = 0; i < 40 && !s.calls().some(isRun); i++) await sleep(50);
  assert.equal(s.calls().filter(isRun).length, 1);
});

test('an open but idle session is sent to directly, using the state at that moment', async (t) => {
  const s = await serve(t, { agents: [{ sessionId: 's', pid: 1, status: 'busy' }], records: RUNNING });
  s.setAgents([{ sessionId: 's', pid: 1, status: 'idle' }]);
  assert.equal((await s.prompt()).status, 202);
});

test('without CLI support the transcript decides, and "agents" is never sent as a prompt', async (t) => {
  const s = await serve(t, { records: RUNNING });
  const task = await s.task();
  assert.deepEqual([task.status, task.statusBasis], ['running', 'estimate']);
  assert.equal((await s.prompt()).body.code, 'external_active');
  assert.ok(s.calls().filter((c) => c.startsWith('agents')).every((c) => c === 'agents --help'), s.calls().join('|'));

  const done = await serve(t, { records: [user('시작'), reply('끝')] });
  assert.equal((await done.prompt()).status, 202);
});

test('hooks confirm an approval and notify, estimates and unreadable records do not', async (t) => {
  const s = await serve(t, { records: RUNNING, age: 5 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(s.transcript, old, old);
  await s.hook('PreToolUse', 'Bash');
  assert.deepEqual([(await s.task()).status, (await s.task()).statusBasis], ['running', 'estimate']);
  assert.equal(s.notes(), '');
  await s.hook('PermissionRequest', 'Bash');
  const task = await s.task();
  assert.deepEqual([task.status, task.statusBasis, task.actionType], ['attention', null, 'decision']);
  assert.match(s.notes(), /내 차례/);

  const odd = await serve(t, { records: RUNNING, age: 5 });
  fs.appendFileSync(odd.transcript, JSON.stringify(reply('?', { type: 'assistant_message' })) + '\n');
  await odd.hook('Stop');
  const state = await odd.state();
  assert.equal(state.tasks[0].actionType, 'unreadable');
  assert.equal(state.adapters.Claude.state, 'partial');
  assert.equal(odd.notes(), '');
});

test('a CLI report newer than the hook clears an answered approval', async (t) => {
  const s = await serve(t, { agents: [{ sessionId: 's', pid: 1, status: 'busy' }], records: RUNNING });
  await s.hook('PermissionRequest', 'Bash');
  assert.equal((await s.task()).status, 'attention');
  await sleep(6500);
  assert.equal((await s.task()).status, 'running');
});

test('failed reads keep the last cards and other agents', async (t) => {
  const dir = tempDir(t);
  for (const name of ['src', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const home = codexHome(t, [item('UserMessage', '질문'), item('AgentMessage', '답'), event('task_complete')], 60);
  write(path.join(dir, '.claude', 'projects', 'p', 's.jsonl'), [user('시작'), reply('끝')]);
  const script = `
    import fs from 'node:fs';
    import { collectAllTasks } from './src/adapters/index.mjs';
    const show = (r) => console.log(JSON.stringify([r.tasks.map((t) => t.id).sort(), r.adapters.Codex.state, r.adapters.Codex.lastReadAt > 0, r.adapters.Gemini.state]));
    const store = { settings: {}, taskMeta: {} };
    show(await collectAllTasks(store));
    fs.writeFileSync(${JSON.stringify(path.join(home, 'state_5.sqlite'))}, 'damaged'.repeat(500));
    show(await collectAllTasks(store));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script],
    { cwd: dir, env: { HOME: dir, CODEX_HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  const [before, after] = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(before, [['claude:s', 'codex:x'], 'ok', false, 'missing']);
  assert.deepEqual(after, [['claude:s', 'codex:x'], 'error', true, 'missing']);
});
