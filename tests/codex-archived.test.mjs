import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fetchCodexTasks } from '../src/adapters/codex.mjs';
import { applyTaskMeta } from '../src/adapters/index.mjs';
import { markResults } from '../src/review-batch.mjs';
import { isBusy } from '../src/poll-pace.mjs';
import { isBusy as isWorking } from '../src/handoff.mjs';

const event = (type, extra = {}) => ({ type: 'event_msg', payload: { type, ...extra } });
const START = [event('task_started'), event('user_message', { message: 'Plan it' })];
const ASKED = [...START, event('agent_message', { message: 'A or B? <!-- clef:status=decision | action=Choose A or B -->' }), event('task_complete')];
const APPROVAL = [...START, { type: 'turn_context', payload: { approval_policy: 'on-request', approvals_reviewer: 'user' } },
  { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1',
    arguments: JSON.stringify({ cmd: 'git push', sandbox_permissions: 'require_escalated' }) } }];
const UNKNOWN_FORMAT = Array.from({ length: 12 }, () => ({ type: 'v2', body: {} }));

const python = (script, ...args) => execFileSync('python3', ['-c', `import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1])\n${script}\nc.commit()`, ...args]);

/** `threads`: id -> { records, parent, archived }, all written a minute ago. */
function codexHome(t, threads) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 보관-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const at = Math.floor(Date.now() / 1000) - 60;
  const rows = Object.entries(threads).map(([id, { records, parent = null, archived = 0 }]) => {
    const file = path.join(homeDir, `${id}.jsonl`);
    fs.writeFileSync(file, records.map((r) => JSON.stringify({ timestamp: new Date(at * 1000).toISOString(), ...r })).join('\n') + '\n');
    fs.utimesSync(file, at, at);
    return [id, file, at, archived, parent];
  });
  python(`c.execute('create table threads(id,rollout_path,created_at,updated_at,cwd,tokens_used,archived)')
c.execute('create table thread_spawn_edges(parent_thread_id,child_thread_id)')
for id,file,at,archived,parent in json.loads(sys.argv[2]):
    c.execute('insert into threads values(?,?,?,?,?,?,?)',(id,file,at,at,'/tmp',1000,archived))
    if parent: c.execute('insert into thread_spawn_edges values(?,?)',(parent,id))`, path.join(homeDir, 'state_5.sqlite'), JSON.stringify(rows));
  return {
    homeDir, at,
    collect: async () => {
      const result = await fetchCodexTasks({ homeDir });
      return { ...result, ...Object.fromEntries(result.tasks.map((task) => [task.rawId, task])) };
    },
  };
}

test('a Codex session archived in the app keeps its state, which shows when the user restores it here', async (t) => {
  const { collect } = codexHome(t, { open: { records: ASKED }, put: { records: ASKED, archived: 1 } });
  const { open, put } = await collect();
  assert.deepEqual([open.sourceArchived, put.sourceArchived], [false, true]);
  for (const key of ['status', 'actionType', 'actionHighlight', 'questions', 'nextMessage']) assert.deepEqual(put[key], open[key], key);

  assert.equal(applyTaskMeta(put, { taskMeta: {} }).archived, true, 'it stays in the archive until then');
  const restored = applyTaskMeta(put, { taskMeta: { [put.id]: { archived: false } } });
  assert.deepEqual([restored.archived, restored.status, restored.actionType], [false, 'attention', 'decision']);
});

test('an answered approval of an archived Codex session does not look open', async (t) => {
  const home = codexHome(t, { put: { records: APPROVAL, archived: 1 } });
  assert.match((await home.collect()).put.actionHighlight, /^실행 승인 대기 중: git push/);
  python(`c.execute('create table logs(ts,thread_id,target,feedback_log_body)')
c.execute('insert into logs values(?,?,?,?)',(int(sys.argv[2]),'put','codex_core::session::handlers','operation="exec_approval" op=ExecApproval { id: "c1"'))`,
  path.join(home.homeDir, 'logs_1.sqlite'), String(home.at + 5));
  const { put } = await home.collect();
  assert.equal(put.status, 'running');
});

test('an archived Codex record in an unknown format raises no warning', async (t) => {
  const { state, unreadable, put } = await codexHome(t, { put: { records: UNKNOWN_FORMAT, archived: 1 } }).collect();
  assert.deepEqual([state, unreadable], ['ok', 0]);
  assert.equal(put.actionType, 'unreadable', 'its card still says so');
  assert.equal((await codexHome(t, { open: { records: UNKNOWN_FORMAT } }).collect()).unreadable, 1);
});

test('Codex subagents are archived with their session, or alone', async (t) => {
  // Codex archives the subagents together with the session.
  const { open, put } = await codexHome(t, {
    open: { records: ASKED }, alone: { records: ASKED, parent: 'open', archived: 1 },
    below: { records: ASKED, parent: 'alone', archived: 1 }, live: { records: ASKED, parent: 'open' },
    put: { records: ASKED, archived: 1 }, with: { records: ASKED, parent: 'put', archived: 1 },
  }).collect();
  const states = (task) => (task.workers || []).flatMap((w) => [[w.id, w.status], ...states(w)]).sort();
  assert.deepEqual(states(open), [['codex:alone', 'done'], ['codex:below', 'done'], ['codex:live', 'attention']], 'one put away alone asks nothing');
  assert.deepEqual(states(put), [['codex:with', 'attention']], 'the others keep their state like the session');
});

test('unarchiving a Codex session, which sets its times to now, does not make it newer', async (t) => {
  const { homeDir, at, collect } = codexHome(t, { put: { records: ASKED, archived: 1 }, bare: { records: ASKED.map((r) => ({ ...r, timestamp: undefined })) } });
  const before = (await collect()).put;
  const now = Math.floor(Date.now() / 1000);
  fs.utimesSync(path.join(homeDir, 'put.jsonl'), now, now);
  python("c.execute('update threads set archived=0, updated_at=?',(int(sys.argv[2]),))", path.join(homeDir, 'state_5.sqlite'), String(now));
  const { put, bare } = await collect();
  assert.deepEqual({ ...put, sourceArchived: true }, before);
  assert.equal(put.updatedAt, at * 1000);
  assert.equal(bare.updatedAt, now * 1000, 'records without a time leave only that of the file');
});

test('the usual moment between a Codex record and its file keeps the time that confirmations are stored with', async (t) => {
  const { homeDir, at, collect } = codexHome(t, { open: { records: ASKED } });
  fs.utimesSync(path.join(homeDir, 'open.jsonl'), at + 2.5, at + 2.5);
  assert.equal((await collect()).open.updatedAt, at * 1000 + 2500);
});

test('a Codex result confirmed together with others stays confirmed after the archive and after an update', async (t) => {
  const DONE = [...START, event('agent_message', { message: 'All finished.' }), event('task_complete')];
  const { homeDir, at, collect } = codexHome(t, { put: { records: DONE } });
  const file = path.join(homeDir, 'put.jsonl');
  fs.utimesSync(file, at + 0.004, at + 0.004); // a file is written a moment after its record was made
  const look = async (taskMeta, change = {}) => {
    const task = { ...applyTaskMeta((await collect()).put, { taskMeta }), ...change };
    markResults([task], { taskMeta });
    return task;
  };
  const first = await look({});
  assert.deepEqual([first.status, first.actionType], ['attention', 'review']);
  const old = createHash('sha256').update(JSON.stringify([first.id, first.updatedAt, first.actionHighlight, first.fullSummary])).digest('hex');
  assert.notEqual(first.reviewKey, old);
  assert.equal((await look({ [first.id]: { reviewAck: { key: old } } })).status, 'done', 'as an earlier version stored it');

  const acked = { [first.id]: { reviewAck: { key: first.reviewKey } } };
  assert.equal((await look(acked)).status, 'done');
  assert.equal((await look(acked, { updatedAt: Date.now() })).status, 'attention', 'a later run from here is another result');
  const now = Math.floor(Date.now() / 1000);
  fs.utimesSync(file, now, now);
  python("c.execute('update threads set updated_at=?',(int(sys.argv[2]),))", path.join(homeDir, 'state_5.sqlite'), String(now));
  assert.equal((await look(acked)).status, 'done', 'unarchived');
  fs.appendFileSync(file, DONE.map((r) => JSON.stringify({ timestamp: new Date().toISOString(), ...r })).join('\n') + '\n');
  assert.equal((await look(acked)).status, 'attention', 'the same words again are a new result');
});

test('a Codex session archived with an open turn does not hold up the sessions it is linked to', async (t) => {
  const { open, put, half } = await codexHome(t, { open: { records: APPROVAL }, put: { records: APPROVAL, archived: 1 },
    half: { records: START, archived: 1 } }).collect();
  assert.deepEqual([open.turnActive, put.turnActive, put.status], [true, false, 'attention']);
  assert.deepEqual([half.status, isWorking(half), isWorking({ ...half, sourceArchived: false })], ['running', false, true]);
  for (const agent of ['Claude', 'Gemini']) assert.equal(isWorking({ ...half, agent }), true, `${agent} may go on in the archive`);
  assert.equal(isWorking({ ...half, liveRun: { status: 'running' } }), true, 'a run from here counts');
});

test('an archived session does not keep the dashboard busy, but a run from here does', () => {
  const now = Date.now();
  const task = { status: 'running', turnActive: true, archived: true, updatedAt: now - 3600_000, workers: [{ status: 'running' }] };
  assert.equal(isBusy({ tasks: [task] }, now), false);
  assert.equal(isBusy({ tasks: [{ ...task, archived: false }] }, now), true);
  assert.equal(isBusy({ tasks: [{ ...task, liveRun: { status: 'running' } }] }, now), true);
});
