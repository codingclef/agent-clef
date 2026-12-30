import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fetchClaudeTasks } from '../src/adapters/claude.mjs';
import { applyTaskMeta, describeGemini } from '../src/adapters/index.mjs';
import { isBusy } from '../src/poll-pace.mjs';
import { familyMembers } from '../src/review-batch.mjs';
import { fetchCodexTasks } from '../src/adapters/codex.mjs';
import { fetchAntigravityTasks } from '../src/adapters/antigravity.mjs';

const ASK = 'A or B? <!-- clef:status=decision | action=Choose A or B -->';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 곁가지-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

function sql(db, script) {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  execFileSync('python3', ['-c', 'import sqlite3,sys\nc=sqlite3.connect(sys.argv[1]);c.executescript(sys.argv[2]);c.commit()', db, script]);
}

/** A Claude home with `original`, which asked something, and the tools to fork it. */
function claudeHome(t) {
  const homeDir = tempDir(t);
  const appDir = path.join(homeDir, 'app');
  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();
  const turn = (sessionId, type, text, minutesAgo) => ({ type, sessionId, uuid: `${sessionId}-${type}-${minutesAgo}`,
    timestamp: at(minutesAgo), message: { role: type, ...(type === 'assistant' && { stop_reason: 'end_turn' }), content: [{ type: 'text', text }] } });
  const file = (id) => path.join(homeDir, 'projects', 'demo', `${id}.jsonl`);
  const subagent = (id, name) => writeJsonl(path.join(homeDir, 'projects', 'demo', id, 'subagents', `agent-${name}.jsonl`),
    [turn('original', 'user', `Work ${name}`, 50), turn('original', 'assistant', 'Done', 49)]);
  const history = [turn('original', 'user', 'Plan it', 60), turn('original', 'assistant', ASK, 55)];
  const link = (id, sessions = [{ type: 'claude_code_session', via: 'fork', id: 'original' },
    { type: 'claude_code_session', via: 'launch', id: 'original', started: id }]) => ({ type: 'derived-from', sessionId: id, sessions });
  writeJsonl(file('original'), history);
  return {
    history, turn, link, subagent, appDir,
    state: async (options) => {
      const { state, reasonCode, reason } = await fetchClaudeTasks({ homeDir, appDir, agents: null, ...options });
      return { state, reasonCode, reason };
    },
    write: (id, records) => writeJsonl(file(id), records),
    damage: (id, content) => fs.writeFileSync(file(id), content),
    subagentFile: (id, name) => path.join(homeDir, 'projects', 'demo', id, 'subagents', `agent-${name}.jsonl`),
    record: (id, data, account = 'account') => {
      const target = path.join(appDir, account, 'org', `local_${id}.json`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, typeof data === 'string' ? data : JSON.stringify({ cliSessionId: id, ...data }));
      return target;
    },
    fetch: async (options) => Object.fromEntries((await fetchClaudeTasks({ homeDir, appDir, agents: null, ...options })).tasks
      .map((task) => [task.rawId, task])),
  };
}

test('Claude: a side chat that was only opened gets no card, with or without a link to its origin', async (t) => {
  const home = claudeHome(t);
  home.write('linked', [...home.history, home.link('linked')]);
  home.write('unlinked', home.history);
  const tasks = await home.fetch();
  assert.deepEqual(Object.keys(tasks), ['original']);
  assert.equal(tasks.original.actionType, 'decision');

  // While the CLI works in it, its first prompt may not be written yet.
  const agents = new Map([['linked', { status: 'busy', checkedAt: Date.now() }]]);
  assert.ok((await home.fetch({ agents })).linked);
});

test('Claude: a copy stays visible when its origin no longer exists', async (t) => {
  const home = claudeHome(t);
  home.write('orphan', home.history.map((record) => ({ ...record, sessionId: 'deleted' })));
  assert.equal((await home.fetch()).orphan.actionType, 'decision');
});

test('Claude: a copy also stays visible when its origin has no conversation that can be read', async (t) => {
  const home = claudeHome(t);
  home.write('copy', [...home.history, home.link('copy')]);
  assert.deepEqual(Object.keys(await home.fetch()), ['original']);
  for (const content of [`${JSON.stringify(home.history[0])}\n`, '', '{"type":"user","mess', '{"type":"custom-title","customTitle":"Plan"}\n']) {
    home.damage('original', content);
    assert.equal((await home.fetch()).copy?.actionType, 'decision', JSON.stringify(content));
  }
});

test('Claude: unused copies do not take the place of sessions', async (t) => {
  const home = claudeHome(t);
  for (let i = 0; i < 45; i++) home.write(`copy-${i}`, home.history);
  assert.deepEqual(Object.keys(await home.fetch()), ['original']);
});

test('Claude: a long side chat keeps its origin, and its title is not the first copied request', async (t) => {
  const home = claudeHome(t);
  const copied = Array.from({ length: 80 }, (_, i) => home.turn('original', i % 2 ? 'assistant' : 'user', `${i} ${'x'.repeat(2000)}`, 60));
  const own = Array.from({ length: 80 }, (_, i) => home.turn('chat', i % 2 ? 'assistant' : 'user', `Own ${i} ${'y'.repeat(4000)}`, 5));
  for (const link of [[home.link('chat')], []]) {
    home.write('chat', [...copied, ...link, ...own]);
    const { chat } = await home.fetch();
    assert.equal(chat.parentId, 'claude:original');
    assert.match(chat.title, /^Own/);
  }
});

test('Claude: a side chat that was used shows its own state, not the copied question', async (t) => {
  const home = claudeHome(t);
  home.write('chat', [...home.history, home.link('chat'), home.turn('chat', 'user', 'By the way?', 3)]);
  let { chat } = await home.fetch();
  assert.equal(chat.parentId, 'claude:original');
  assert.equal(chat.lastUserPrompt, 'By the way?');
  assert.notEqual(chat.actionType, 'decision');
  assert.deepEqual(chat.recentTurns.map((item) => item.text), ['By the way?']);

  home.write('chat', [...home.history, home.link('chat'), home.turn('chat', 'user', 'By the way?', 3), home.turn('chat', 'assistant', ASK, 2)]);
  ({ chat } = await home.fetch());
  assert.equal(chat.actionType, 'decision', 'its own question still counts');
});

test('Claude: a fork belongs to the session it was started from, not to the starter of that one', async (t) => {
  const home = claudeHome(t);
  const launch = (id, started) => ({ type: 'claude_code_session', via: 'launch', id, started });
  home.write('fork', [...home.history, home.link('fork', [launch('grandparent', 'original'), launch('original', 'fork')]),
    home.turn('fork', 'user', 'Go on', 1)]);
  assert.equal((await home.fetch()).fork.parentId, 'claude:original');

  // The turns can come from further back than the session that was forked.
  home.write('middle', [...home.history, home.link('middle'), home.turn('middle', 'user', 'More', 9)]);
  home.write('fork', [...home.history, home.link('fork', [launch('original', 'middle'), launch('middle', 'fork')]),
    home.turn('fork', 'user', 'Go on', 1)]);
  assert.equal((await home.fetch()).fork.parentId, 'claude:middle');

  // An unused one in between has no card of its own.
  home.write('middle', [...home.history, home.link('middle')]);
  const tasks = await home.fetch();
  assert.equal(tasks.middle, undefined);
  assert.equal(tasks.fork.parentId, 'claude:original');
});

test('Claude: copied subagents count once, where they worked', async (t) => {
  const home = claudeHome(t);
  home.write('chat', [...home.history, home.link('chat'), home.turn('chat', 'user', 'Look it up', 3)]);
  for (const [id, name] of [['original', 'a'], ['original', 'b'], ['chat', 'a'], ['chat', 'own']]) home.subagent(id, name);
  const { original, chat } = await home.fetch();
  assert.deepEqual(original.workers.map((worker) => worker.title).sort(), ['Work a', 'Work b']);
  assert.deepEqual(chat.workers.map((worker) => worker.title), ['Work own']);

  // One that went on in the side chat is work of its own, and may ask something.
  fs.appendFileSync(home.subagentFile('chat', 'a'), `${JSON.stringify(home.turn('chat', 'assistant', ASK, 1))}\n`);
  const next = await home.fetch();
  assert.deepEqual(next.chat.workers.map((worker) => worker.actionType).sort(), ['decision', null]);
  assert.equal(next.original.workers.length, 2);
});

test('Claude: sessions archived in the app are archived here, and come back', async (t) => {
  const home = claudeHome(t);
  assert.equal((await home.fetch()).original.sourceArchived, false, 'without the app');
  assert.deepEqual(await home.state(), { state: 'ok', reasonCode: undefined, reason: undefined }, 'a missing app is no trouble');

  home.record('original', { isArchived: true, archiveSetAtMs: Date.now() });
  let { original } = await home.fetch();
  assert.equal(original.sourceArchived, true);
  // The state is kept: it shows again when the user restores the card, and no notification follows.
  assert.equal(original.actionType, 'decision');
  const restored = applyTaskMeta(original, { taskMeta: { [original.id]: { archived: false } } });
  assert.deepEqual([restored.archived, restored.status], [false, 'attention']);

  const agents = new Map([['original', { status: 'waiting', waitingFor: 'permission', checkedAt: Date.now() }]]);
  ({ original } = await home.fetch({ agents }));
  assert.deepEqual([original.sourceArchived, original.status], [false, 'attention'], 'a live request is never put away');

  home.record('original', { isArchived: true, archiveSetAtMs: Date.now() - 58 * 60000 });
  assert.equal((await home.fetch()).original.sourceArchived, false, 'it went on after it was archived');

  for (const [seconds, archived] of [[5, true], [15, false]]) {
    home.record('original', { isArchived: true, archiveSetAtMs: Date.parse(home.history[1].timestamp) - seconds * 1000 });
    assert.equal((await home.fetch()).original.sourceArchived, archived, `last turn ${seconds} s after archiving`);
  }

  home.record('original', { isArchived: true, archiveSetAtMs: Date.now() });
  home.record('original', { isArchived: false }, 'other');
  assert.equal((await home.fetch()).original.sourceArchived, false, 'still open in another account');

  home.record('original', { isArchived: false });
  ({ original } = await home.fetch());
  assert.deepEqual([original.sourceArchived, original.actionType], [false, 'decision']);
});

test('Claude: a damaged app record archives nothing and keeps what was known', async (t) => {
  const home = claudeHome(t);
  home.record('original', '{"cliSessionId":"original","isArch');
  assert.equal((await home.fetch()).original.sourceArchived, false);
  home.record('original', { isArchived: true, archiveSetAtMs: Date.now() });
  assert.equal((await home.fetch()).original.sourceArchived, true);
  home.record('original', '{');
  assert.equal((await home.fetch()).original.sourceArchived, true);
});

test('Claude: one app folder that cannot be read does not affect the others', { skip: process.getuid?.() === 0 }, async (t) => {
  const home = claudeHome(t);
  home.record('original', { isArchived: true, archiveSetAtMs: Date.now() });
  home.record('other', { isArchived: true }, 'second');
  const second = path.join(home.appDir, 'second');
  const first = path.join(home.appDir, 'account', 'org');
  try {
    assert.deepEqual(await home.state(), { state: 'ok', reasonCode: undefined, reason: undefined });
    fs.chmodSync(second, 0);
    assert.equal((await home.fetch()).original.sourceArchived, true);
    assert.deepEqual(await home.state(), { state: 'partial', reasonCode: 'permission', reason: 'EACCES' });
    // What was archived stays so while its own folder cannot be read.
    fs.chmodSync(first, 0);
    assert.equal((await home.fetch()).original.sourceArchived, true);
  } finally {
    for (const dir of [first, second]) fs.chmodSync(dir, 0o755);
  }
  assert.deepEqual(await home.state(), { state: 'ok', reasonCode: undefined, reason: undefined }, 'the notice goes away again');

  const record = home.record('locked', { isArchived: true });
  fs.chmodSync(record, 0);
  assert.equal((await home.state()).reason, 'EACCES', 'one record');
});

test('results of sessions that name each other as parent can be confirmed', () => {
  const task = (id, parentId) => ({ id, parentId, agent: 'Claude', status: 'done' });
  assert.deepEqual(familyMembers([task('a', 'b'), task('b', 'a')], 'a').map(({ id }) => id), ['a', 'b']);
});

test('Codex: an unused side chat gets no card, a used one appears under its origin', async (t) => {
  const homeDir = tempDir(t);
  const rollout = (id, ...events) => {
    const file = path.join(homeDir, `${id}.jsonl`);
    writeJsonl(file, [{ type: 'session_meta', payload: { id } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Side conversation boundary.' }] } },
      ...events.map((payload) => ({ type: 'event_msg', payload }))]);
    return file;
  };
  const now = Math.floor(Date.now() / 1000);
  const rows = [
    ['origin', '', 'Origin', 9, rollout('origin', { type: 'task_started' }, { type: 'user_message', message: 'Start' }, { type: 'task_complete' })],
    ['opened', 'origin', '', 0, rollout('opened')],
    ['gone', 'origin', '', 0, path.join(homeDir, 'missing.jsonl')],
    ['used', 'origin', 'By the way', 5, rollout('used', { type: 'task_started' }, { type: 'user_message', message: 'By the way' }, { type: 'agent_message', message: ASK }, { type: 'task_complete' })],
    ['started', 'origin', '', 0, rollout('started', { type: 'task_started' })],
    ['plain', '', '', 0, rollout('plain')],
  ];
  sql(path.join(homeDir, 'state_5.sqlite'), `create table threads(id, attached_thread_parent_id, first_user_message, tokens_used, rollout_path, title, updated_at, source);
    ${rows.map((row) => `insert into threads values(${row.map((v) => (typeof v === 'number' ? v : `'${v}'`)).join(',')},'',${now},'vscode');`).join('\n')}`);
  const tasks = Object.fromEntries((await fetchCodexTasks({ homeDir })).tasks.map((task) => [task.rawId, task]));
  assert.deepEqual(Object.keys(tasks).sort(), ['origin', 'plain', 'started', 'used']);
  assert.equal(tasks.used.parentId, 'codex:origin');
  assert.equal(tasks.used.actionType, 'decision');
  assert.equal(tasks.origin.parentId, undefined);
});

/** An Antigravity home. `listed` and `archived` are conversation IDs, `origins` maps a side question to its origin. */
function antigravityHome(t, { conversations, listed, origins = {}, archived = [], homeDirs = [], search = 'create virtual table conversations_fts using fts5(conversation_id unindexed, chunk_index unindexed, archived unindexed, title);' }) {
  const homeDir = tempDir(t);
  homeDirs.push(homeDir);
  for (const id of conversations) {
    writeJsonl(path.join(homeDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>Ask ${id}</USER_REQUEST>` },
      { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: ASK }]);
  }
  sql(path.join(homeDir, 'conversation_summaries.db'), `
    create table conversation_summaries(conversation_id, title, workspace_uris, status, parent_conversation_id, nesting_depth, not_fully_idle);
    ${listed.map((id) => `insert into conversation_summaries values('${id}','${id}','[]','CASCADE_RUN_STATUS_IDLE','',0,0);`).join('')}
    create table conversation_parents(conversation_id, parent_id);
    ${Object.entries(origins).map(([id, origin]) => `insert into conversation_parents values('${id}','${origin}');`).join('')}
    ${search}
    ${search && listed.map((id) => `insert into conversations_fts values('${id}',0,0,'');`).join('')}
    ${search && archived.map((id) => `insert into conversations_fts values('${id}',-1,1,'');`).join('')}`);
  return async (options) => Object.fromEntries((await fetchAntigravityTasks({ homeDir, ...options })).tasks.map((task) => [task.rawId, task]));
}

test('Antigravity: a side question appears under its origin, also for the CLI', async (t) => {
  const fetch = antigravityHome(t, { conversations: ['origin', 'side'], listed: ['origin'], origins: { side: 'origin' } });
  const tasks = await fetch();
  assert.equal(tasks.side.parentId, 'antigravity:origin');
  assert.equal(tasks.side.actionType, 'decision');
  assert.equal(tasks.side.sourceArchived, false);
  assert.equal(tasks.origin.parentId, undefined);
  assert.equal((await fetch({ prefix: 'agy' })).side.parentId, 'agy:origin');
});

test('Antigravity: conversations archived in the app are archived here together with their side questions', async (t) => {
  const tasks = await antigravityHome(t, { conversations: ['open', 'away', 'side', 'nested', 'promoted'], listed: ['open', 'away', 'promoted'],
    origins: { side: 'away', nested: 'side', promoted: 'away', x: 'y', y: 'x' }, archived: ['away'] })();
  const state = (id) => [tasks[id].sourceArchived, tasks[id].status, tasks[id].actionType];
  for (const id of ['away', 'side', 'nested']) assert.deepEqual(state(id), [true, 'attention', 'decision'], id);
  assert.deepEqual(state('open'), [false, 'attention', 'decision']);
  assert.deepEqual(state('promoted'), [false, 'attention', 'decision'], 'listed on its own, so archived on its own');
});

test('Antigravity: without the search index nothing is archived and titles still work', async (t) => {
  const homeDirs = [];
  const tasks = await antigravityHome(t, { conversations: ['open'], listed: ['open'], homeDirs, search: '' })();
  assert.equal(tasks.open.sourceArchived, false);
  assert.equal(tasks.open.title, 'open');
  assert.equal((await fetchAntigravityTasks({ homeDir: homeDirs[0] })).state, 'ok', 'an older app has none');
});

test('Antigravity: a search index that cannot be read costs neither titles nor subagents', async (t) => {
  const homeDirs = [];
  const fetch = antigravityHome(t, { conversations: ['open', 'sub'], listed: ['open'], homeDirs,
    search: `create virtual table conversations_fts using fts5(conversation_id unindexed, chunk_index unindexed, archived unindexed, title);
      insert into conversation_summaries values('sub','sub','[]','CASCADE_RUN_STATUS_IDLE','open',1,0);` });
  sql(path.join(homeDirs[0], 'conversation_summaries.db'), "update conversations_fts_config set v=99 where k='version'");
  const tasks = await fetch();
  assert.deepEqual(Object.keys(tasks), ['open']);
  assert.equal(tasks.open.title, 'open');
  assert.equal(tasks.open.sourceArchived, false);
  assert.equal(tasks.open.workers.length, 1);
  const result = await fetchAntigravityTasks({ homeDir: homeDirs[0] });
  assert.deepEqual([result.state, result.reasonCode], ['partial', 'db']);

  // It is told as well when the app has trouble of another kind, and does not speed up the polling.
  const app = { available: true, state: 'partial', readFailed: 1, lasting: 1, tasks: [] };
  const info = describeGemini(app, result, {});
  assert.deepEqual([info.state, info.reasonCode, info.reason, info.readFailed], ['partial', 'db', result.reason, 1]);
  assert.equal(isBusy({ adapters: { Gemini: info } }), false);
  const fine = { available: true, state: 'ok', tasks: [] };
  assert.deepEqual([describeGemini(fine, fine, {}).state, describeGemini(fine, fine, {}).reasonCode], ['ok', null]);
  assert.equal(isBusy({ adapters: { Gemini: { ...info, reasonLasts: false } } }), true);
});

test('Antigravity: a Python without the search module is named as the cause', async (t) => {
  const homeDirs = [];
  const fetch = antigravityHome(t, { conversations: ['open'], listed: ['open'], homeDirs });
  sql(path.join(homeDirs[0], 'conversation_summaries.db'),
    "pragma writable_schema=1; update sqlite_master set sql=replace(sql,'fts5','fts9') where name='conversations_fts';");
  assert.equal((await fetch()).open.title, 'open');
  const { state, reasonCode, reason } = await fetchAntigravityTasks({ homeDir: homeDirs[0] });
  assert.deepEqual([state, reasonCode, reason], ['partial', 'db', 'no such module: fts9']);
});
