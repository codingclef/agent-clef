// Records that still look familiar but no longer say what the state is judged by. The state stays
// as it was judged and is only marked as uncertain.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fetchClaudeTasks } from '../src/adapters/claude.mjs';
import { fetchCodexTasks } from '../src/adapters/codex.mjs';
import { fetchAntigravityTasks } from '../src/adapters/antigravity.mjs';
import { applyTaskMeta, mergeAgyTasks } from '../src/adapters/index.mjs';
import { isBusy } from '../src/poll-pace.mjs';
import { openPage } from './helpers/page.mjs';

function write(t, file, records, ageSec) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-format-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const full = path.join(homeDir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const when = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(full, when, when);
  return { homeDir, full };
}

/** The records with names changed as a new version of a CLI could change them. */
const renamed = (records, ...names) => names.reduce((list, [from, to]) =>
  JSON.parse(JSON.stringify(list).replaceAll(`"${from}"`, `"${to}"`)), records);
const view = ({ state, suspect, unreadable, tasks: [task] }) => ({ state, suspect, unreadable, basis: task.statusBasis, status: task.status });
const SURE = { state: 'ok', suspect: 0, unreadable: 0, basis: null };
const UNSURE = { state: 'partial', suspect: 1, unreadable: 0, basis: 'suspect' };

// ---------- Claude ----------
let seq = 0;
const user = (content) => ({ type: 'user', uuid: `u${++seq}`, version: '9.9.9', message: { role: 'user', content } });
const says = (id, stop, ...content) => ({ type: 'assistant', uuid: `a${++seq}`, version: '9.9.9',
  message: { role: 'assistant', id, stop_reason: stop, content } });
const text = (value) => ({ type: 'text', text: value });
const thinking = { type: 'thinking', thinking: 'hm' };
const tool = (id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } });
const result = (id) => user([{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
const CLAUDE_OPEN = [user('do it'), says('m1', 'tool_use', thinking), says('m1', 'tool_use', tool('t1')), says('m1', 'tool_use', tool('t2')),
  result('t1'), result('t2'), says('m2', 'tool_use', text('next')), says('m2', 'tool_use', tool('t3'))];
const CLAUDE_DONE = [...CLAUDE_OPEN, result('t3'), says('m3', 'end_turn', thinking), says('m3', 'end_turn', text('all finished'))];

async function claude(t, records, { age = 60, agents = null } = {}) {
  const { homeDir } = write(t, 'projects/p/s.jsonl', records, age);
  return fetchClaudeTasks({ homeDir, agents });
}

test('Claude: a renamed part that decides the state is reported, the state stays', async (t) => {
  assert.deepEqual(view(await claude(t, CLAUDE_DONE)), { ...SURE, status: 'attention' });
  assert.deepEqual(view(await claude(t, CLAUDE_OPEN, { age: 5 })), { ...SURE, status: 'running' });
  for (const [label, records, status, names] of [
    ['answer block', CLAUDE_DONE, 'done', [['text', 'output']]],
    ['end of a turn', CLAUDE_DONE, 'attention', [['end_turn', 'finished']]],
    ['call', CLAUDE_OPEN, 'attention', [['tool_use', 'tool_call']]],
    ['call block only', renamed(CLAUDE_OPEN, ['tool_use', 'x']).map((r) => (r.message.stop_reason
      ? { ...r, message: { ...r.message, stop_reason: 'tool_use' } } : r)), 'running', []],
    ['result', CLAUDE_OPEN, 'running', [['tool_result', 'tool_outcome']]],
  ]) {
    const res = await claude(t, renamed(records, ...names), { age: 5 });
    assert.deepEqual(view(res), { ...UNSURE, status }, label);
    assert.equal(res.version, '9.9.9', label);
  }
});

test('Claude: new kinds that do not matter, one crash and old records raise no warning', async (t) => {
  const interrupted = user([text('[Request interrupted by user]')]);
  for (const [label, records] of [
    ['renamed thinking', renamed(CLAUDE_DONE, ['thinking', 'reasoning'])],
    ['extra block', [...CLAUDE_DONE.slice(0, -1), says('m3', 'end_turn', { type: 'brand_new' }), says('m3', 'end_turn', text('ok'))]],
    ['result kind of a server tool', [...CLAUDE_DONE.slice(0, -1), says('m3', 'end_turn', { type: 'web_search_tool_result' })]],
    ['closed in the middle of a call', [...CLAUDE_OPEN, user('go on'), says('m4', 'end_turn', text('ok'))]],
    ['interrupted', [...CLAUDE_OPEN, interrupted]],
    ['parallel calls without message IDs', [user('x'), says(undefined, 'tool_use', tool('a')), says(undefined, 'tool_use', tool('b'))]],
    ['odd turn long ago', [user('x'), says('m0', 'odd', text('?')), ...CLAUDE_DONE]],
    ['error of the API', [user('x'), { ...says('e', 'odd', text('overloaded')), isApiErrorMessage: true }]],
  ]) assert.equal((await claude(t, records)).suspect, 0, label);
});

test('Claude: what the CLI reports itself, unreadable and old sessions are not marked', async (t) => {
  const broken = renamed(CLAUDE_OPEN, ['tool_result', 'tool_outcome']);
  const agents = (status) => Object.assign(new Map([['s', { status, checkedAt: Date.now(), pids: [1] }]]), { checkedAt: Date.now() });
  assert.deepEqual(view(await claude(t, broken, { agents: agents('busy') })), { ...SURE, status: 'running' });
  assert.equal((await claude(t, broken, { agents: agents('idle') })).suspect, 1);
  assert.equal((await claude(t, broken, { age: 2 * 86400 })).suspect, 0);
  const unreadable = await claude(t, renamed(CLAUDE_DONE, ['assistant', 'assistant_message']).map((r) =>
    (r.type === 'assistant_message' ? { ...r, message: { ...r.message, role: 'assistant' } } : r)));
  assert.deepEqual([unreadable.unreadable, unreadable.suspect, unreadable.tasks[0].statusBasis], [1, 0, null]);
});

// ---------- Codex ----------
const event = (type, extra = {}) => ({ type: 'event_msg', payload: { type, ...extra } });
const response = (type, extra = {}) => ({ type: 'response_item', payload: { type, ...extra } });
const META = { type: 'session_meta', payload: { cli_version: '0.181.0', base_instructions: 'x'.repeat(100_000) } };
const step = (id) => [response('function_call', { call_id: id, name: 'exec_command', arguments: '{"cmd":"ls"}' }),
  event('token_count'), response('function_call_output', { call_id: id, output: 'ok' })];
const codexTurn = (n, end = true) => [event('task_started'), event('user_message', { message: `do ${n}` }), ...step(`${n}a`), ...step(`${n}b`),
  ...(end ? [event('agent_message', { message: `done ${n}` }), response('message', { role: 'assistant', content: [{ type: 'output_text', text: `done ${n}` }] }),
    event('token_count'), event('task_complete', { last_agent_message: `done ${n}` })] : [])];

async function codex(t, records, age = 60) {
  const { homeDir, full } = write(t, 'r.jsonl', [META, ...records], age);
  execFileSync('python3', ['-c', `import sqlite3,sys,time
c=sqlite3.connect(sys.argv[1]);n=int(time.time())-90000
c.execute('create table threads(id,rollout_path,created_at,updated_at,source,cwd,title,tokens_used,archived)')
c.execute('insert into threads values(?,?,?,?,?,?,?,?,?)',('x',sys.argv[2],n,n,'cli','/tmp','t',1000,0));c.commit()`,
  path.join(homeDir, 'state_5.sqlite'), full]);
  return fetchCodexTasks({ homeDir });
}

test('Codex: a renamed part that decides the state is reported with the version', async (t) => {
  for (const [label, records, status, names] of [
    ['end of a turn', codexTurn(1), 'running', [['task_complete', 'turn_finished']]],
    ['end of a turn and its answer', [1, 2, 3].flatMap((n) => codexTurn(n)), 'running', [['task_complete', 'turn_finished'], ['last_agent_message', 'final']]],
    ['answer', codexTurn(1), 'attention', [['agent_message', 'reply'], ['message', 'reply_item']]],
    ['result', codexTurn(1, false), 'running', [['function_call_output', 'function_result']]],
    ['ID of a result', codexTurn(1, false).map((r) => (r.payload.type === 'function_call_output'
      ? response('function_call_output', { id: r.payload.call_id }) : r)), 'running', []],
    ['call', codexTurn(1, false), 'running', [['function_call', 'function_use']]],
  ]) {
    const res = await codex(t, renamed(records, ...names));
    assert.deepEqual(view(res), { ...UNSURE, status }, label);
    assert.equal(res.version, '0.181.0', label);
  }
});

test('Codex: ordinary records, one crash and new kinds raise no warning', async (t) => {
  const parallel = [event('task_started'), event('user_message', { message: 'x' }), ...['a', 'b', 'c'].map((id) => step(id)[0]), event('token_count')];
  for (const [label, records] of [
    ['finished', codexTurn(1)],
    ['running', codexTurn(1, false)],
    ['parallel calls still open', parallel],
    ['one turn cut off by a crash', [...codexTurn(1, false), ...codexTurn(2)]],
    ['new event', [event('brand_new', { value: 1 }), ...codexTurn(1)]],
    ['turn without an answer', [event('task_started'), event('user_message', { message: 'x' }), event('task_complete', { last_agent_message: null })]],
    ['output without an ID', [...codexTurn(1, false), response('tool_search_output'), response('function_call_output', { output: 'x' })]],
  ]) {
    const { suspect, state, tasks: [task] } = await codex(t, records);
    assert.deepEqual([suspect, state, task.statusBasis === 'suspect'], [0, 'ok', false], label);
  }
});

// ---------- Antigravity ----------
const planner = (extra) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', ...extra });
const ran = { type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'ok' };
const AGY_OPEN = [{ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'do it' },
  planner({ tool_calls: [{ name: 'run', args: {} }] }), ran, planner({ tool_calls: [{ name: 'run', args: {} }] }), ran];
const AGY_DONE = [...AGY_OPEN, planner({ content: 'finished' })];

async function antigravity(t, records) {
  const { homeDir } = write(t, 'brain/a/.system_generated/logs/transcript.jsonl', records, 60);
  return fetchAntigravityTasks({ homeDir });
}

test('Antigravity: steps that cannot be what they are taken for are reported', async (t) => {
  for (const [label, records, suspect] of [
    ['finished', AGY_DONE, 0],
    ['running', AGY_OPEN, 0],
    ['empty answer', [...AGY_OPEN, planner({ thinking: 'hm' })], 0],
    ['canceled', [...AGY_OPEN, planner({ status: 'CANCELED' })], 0],
    ['answer', [AGY_DONE[0], ...renamed(AGY_DONE.slice(1), ['content', 'body'])], 1],
    ['result', renamed(AGY_OPEN, ['GENERIC', 'TOOL_RESULT']), 1],
    ['result without its source', AGY_OPEN.map((r) => (r === ran ? { type: 'TOOL_RESULT', source: 'TOOL' } : r)), 1],
    ['calls', renamed(AGY_OPEN.slice(0, 2), ['tool_calls', 'calls']), 1],
  ]) {
    const res = await antigravity(t, records);
    assert.deepEqual([res.suspect, res.state, res.tasks[0].statusBasis === 'suspect'], [suspect, suspect ? 'partial' : 'ok', Boolean(suspect)], label);
  }
});

test('a text that is no longer a string marks its session and leaves the other cards alone', async (t) => {
  const odd = { rich: [1] };
  const inCodex = await codex(t, [event('task_started'), event('user_message', { message: 'x' }), event('agent_message', { message: odd }), event('task_complete')]);
  assert.deepEqual(view(inCodex), { ...UNSURE, status: 'attention' });
  const inClaude = await claude(t, [...CLAUDE_DONE, { ...user([{ type: 'text', text: odd }]), promptSource: 'typed' }]);
  assert.deepEqual([inClaude.state, inClaude.tasks[0].statusBasis], ['partial', 'suspect']);
});

// ---------- What happens to the mark ----------
test('a state that the user or a run from here settled is no longer uncertain', () => {
  const task = { id: 'claude:x', status: 'attention', statusBasis: 'suspect', updatedAt: 5 };
  const basis = (meta) => applyTaskMeta(task, { taskMeta: { 'claude:x': meta } }).statusBasis;
  assert.deepEqual([basis({}), basis({ statusOverride: 'done' }), basis({ acknowledgedAt: 5 }), basis({ acknowledgedAt: 4 })],
    ['suspect', null, null, 'suspect']);

  const now = Date.now();
  const rawId = '12345678-1234-1234-1234-123456789abc';
  const merge = (updatedAt) => mergeAgyTasks({ taskMeta: { ['agy:' + rawId]: { origin: 'agent-clef', agy: { state: 'error', time: now - 60_000, createdAt: 1 } } } },
    [{ rawId, status: 'running', statusBasis: 'suspect', updatedAt }], 14, now)[0].statusBasis;
  assert.deepEqual([merge(now - 60_000), merge(now)], [null, 'suspect']);
});

test('an uncertain session does not keep an idle server busy', () => {
  const tasks = [{ status: 'attention', statusBasis: 'suspect', updatedAt: Date.now() - 600_000 }];
  assert.equal(isBusy({ tasks, adapters: { Codex: { state: 'partial', suspect: 1 } } }), false);
});

// ---------- Page ----------
test('the card keeps its state and request, and shows one badge, one note and one line per CLI', async (t) => {
  const T0 = Date.now() - 600_000;
  const task = (id, over) => ({ id, rawId: id, agent: 'Codex', title: id, repo: 'r', branch: 'b', cwd: '/', summary: 's', note: '',
    archived: false, prLinks: [], logs: [], recentTurns: [], createdAt: T0, updatedAt: T0, statusBasis: 'suspect', ...over });
  const page = await openPage(t, { snapshot: {
    tasks: [task('review', { status: 'attention', actionType: 'review' }), task('run', { status: 'running' }), task('done', { status: 'done' }),
      task('sure', { status: 'running', statusBasis: null })],
    epics: [], knownRepos: [], system: null, setup: { missing: [] }, settings: {},
    adapters: { Codex: { available: true, count: 4, state: 'partial', suspect: 3, version: '0.181.0' },
      Claude: { available: true, count: 1, state: 'partial', suspect: 1, version: '' } },
  } });
  const count = (id, selector) => page.$$(`[data-task-id="${id}"] ${selector}`).length;
  for (const id of ['review', 'run', 'done']) assert.deepEqual([count(id, '.badge-unsure'), count(id, '.callout-note')], [1, 1], id);
  assert.deepEqual([count('sure', '.badge-unsure'), count('sure', '.callout-note'), count('review', '.badge-review')], [0, 0, 1]);
  assert.deepEqual(['attention', 'running', 'done'].map((k) => page.text(`#kpi-${k}`)), ['1', '2', '1']);
  const lines = page.$$('#source-banner div').map((el) => el.textContent);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Codex.*\(CLI 0\.181\.0\).*3/);
  assert.doesNotMatch(lines[1], /CLI/);
});
