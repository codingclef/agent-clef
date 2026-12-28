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
import { cachedByDb } from '../src/adapters/utils.mjs';
import { fetchCodexTasks } from '../src/adapters/codex.mjs';
import { fetchAntigravityTasks } from '../src/adapters/antigravity.mjs';
import { answeredApprovals } from '../src/adapters/codex-approvals.mjs';
import { PollPace, isBusy } from '../src/poll-pace.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETTLE = 2100; // a file that changed less than two seconds ago is always read again

function tempDir(t, stop = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 폴링-'));
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

/** Puts a python3 in front that counts its starts and fails while `broken` exists. */
function countPython(t) {
  const dir = tempDir(t);
  const real = execFileSync('python3', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'python3'),
    `#!/bin/sh\necho x >> "${dir}/log"\n[ -e "${dir}/broken" ] && { echo locked >&2; exit 1; }\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${saved}`;
  t.after(() => { process.env.PATH = saved; });
  return {
    real,
    count: () => (fs.existsSync(`${dir}/log`) ? fs.readFileSync(`${dir}/log`, 'utf8').length / 2 : 0),
    broken: (on) => (on ? fs.writeFileSync(`${dir}/broken`, '') : fs.rmSync(`${dir}/broken`)),
  };
}

/** A program that keeps the database open in WAL mode, as Codex does, and runs each line it is sent. */
async function walWriter(t, real, db, setup) {
  const child = spawn(real, ['-u', '-c', `import sqlite3,sys
c=sqlite3.connect(sys.argv[1]);c.execute('pragma journal_mode=wal');c.execute('pragma wal_autocheckpoint=0')
c.executescript(sys.argv[2]);c.commit();print('ok')
for line in sys.stdin:
    c.execute(line);c.commit();print('ok')`, db, setup]);
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  return async (sql) => {
    child.stdin.write(sql + '\n');
    await once(child.stdout, 'data');
  };
}

test('a query result is reused until the database, its -wal file or an argument changes', async (t) => {
  const db = path.join(tempDir(t), 'a.sqlite');
  let runs = 0;
  const read = (args = [14], during = () => {}) => cachedByDb(db, args, async () => { runs++; during(); return { runs }; });
  fs.writeFileSync(db, 'one');
  await read();
  await read();
  assert.equal(runs, 2, 'a file that has just changed is not trusted yet');
  await sleep(SETTLE);
  await read();
  await read();
  assert.equal(runs, 3);
  await read([30]);
  assert.equal(runs, 4, 'another argument');
  fs.writeFileSync(db + '-wal', '');
  await read([30]);
  assert.equal(runs, 4, 'an empty -wal file holds nothing');
  fs.writeFileSync(db + '-wal', 'commit');
  await sleep(SETTLE);
  assert.equal((await read([30])).runs, 5, 'only the -wal file changed');
  await read([30]);
  assert.equal(runs, 5);

  // Changed while it was read: the result may be the old one, so it must not pass for the new file.
  await read([1], () => fs.writeFileSync(db + '-wal', 'commit 2'));
  await sleep(SETTLE);
  await read([1]);
  assert.equal(runs, 7);
});

test('a failed query is not kept', async (t) => {
  const db = path.join(tempDir(t), 'a.sqlite');
  fs.writeFileSync(db, 'x');
  await sleep(SETTLE);
  assert.deepEqual(await cachedByDb(db, [], async () => ({ error: 'locked' })), { error: 'locked' });
  assert.deepEqual(await cachedByDb(db, [], async () => ({ rows: 1 })), { rows: 1 });
  assert.deepEqual(await cachedByDb(db, [], async () => ({ error: 'not asked again' })), { rows: 1 });
});

test('Codex threads are read again after a commit in the -wal file and after a failure', async (t) => {
  const python = countPython(t);
  const homeDir = tempDir(t);
  const now = Math.floor(Date.now() / 1000);
  const run = await walWriter(t, python.real, path.join(homeDir, 'state_5.sqlite'),
    `create table threads(id,created_at,updated_at,title); insert into threads values('x',${now},${now},'처음')`);
  const read = async () => {
    const { state, tasks } = await fetchCodexTasks({ homeDir });
    return state === 'ok' ? tasks[0].title : state;
  };
  await sleep(SETTLE);
  python.broken(true);
  assert.equal(await read(), 'error');
  python.broken(false);
  assert.deepEqual([await read(), await read(), await read()], ['처음', '처음', '처음']);
  assert.equal(python.count(), 2, 'one failure, one success');
  await run("update threads set title='바뀜'");
  assert.equal(await read(), '바뀜');
});

test('a reused Codex result keeps the same family of sessions', async (t) => {
  const python = countPython(t);
  const homeDir = tempDir(t);
  const rollout = path.join(homeDir, 'r.jsonl');
  fs.writeFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  const now = Math.floor(Date.now() / 1000);
  // root <- old (expired) <- live: the live one moves up to the root
  await walWriter(t, python.real, path.join(homeDir, 'state_5.sqlite'), `
    create table threads(id,rollout_path,created_at,updated_at,title);
    create table thread_spawn_edges(parent_thread_id,child_thread_id);
    insert into threads values('root','',${now},${now},'r'),('old','',1700000000,1700000000,'o'),('live','${rollout}',${now},${now},'l');
    insert into thread_spawn_edges values('root','old'),('old','live')`);
  await sleep(SETTLE);
  const workers = async () => (await fetchCodexTasks({ homeDir })).tasks[0].workers.map((w) => [w.id, w.parentId]);
  const first = await workers();
  assert.deepEqual(first, [['codex:live', 'codex:root']]);
  assert.deepEqual(await workers(), first);
  assert.equal(python.count(), 1);
});

test('Codex answers and Antigravity titles are read again only when something changed', async (t) => {
  const python = countPython(t);
  const homeDir = tempDir(t);
  const answer = (id) => `insert into logs values(100,'codex_core::session::handlers','operation="exec_approval" op=ExecApproval { id: "${id}"','x')`;
  const log = await walWriter(t, python.real, path.join(homeDir, 'logs_2.sqlite'),
    'create table logs(ts,target,feedback_log_body,thread_id);' + answer('a'));
  const transcript = path.join(homeDir, 'brain', 'g', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: 'USER_INPUT', content: '질문' }) + '\n');
  const titles = await walWriter(t, python.real, path.join(homeDir, 'conversation_summaries.db'),
    "create table conversation_summaries(conversation_id,title); insert into conversation_summaries values('g','처음')");
  await sleep(SETTLE);

  const answers = async (since) => [...((await answeredApprovals(homeDir, new Map([['x', since]]))).get('x')?.keys() || [])];
  assert.deepEqual([await answers(50), await answers(50)], [['a'], ['a']]);
  assert.equal(python.count(), 1);
  await answers(60);
  assert.equal(python.count(), 2, 'another start time is another question');
  await log(answer('b'));
  assert.deepEqual(await answers(60), ['a', 'b']);

  const before = python.count();
  const title = async () => (await fetchAntigravityTasks({ homeDir })).tasks[0].title;
  assert.deepEqual([await title(), await title()], ['처음', '처음']);
  assert.equal(python.count(), before + 1);
  await titles("update conversation_summaries set title='바뀜'");
  assert.equal(await title(), '바뀜');
});

test('the pace slows down only when nothing can change unnoticed, and returns at once', () => {
  const now = Date.now();
  const old = { status: 'attention', actionType: 'review', updatedAt: now - 3600_000 };
  const quiet = { tasks: [old], adapters: {} };
  for (const [label, tasks, adapters, busy] of [
    ['finished work', [old], {}, false],
    ['state chosen by hand', [{ ...old, status: 'running', statusOverride: 'running' }], {}, false],
    ['running', [{ ...old, status: 'running' }], {}, true],
    ['waits for an approval', [{ ...old, turnActive: true }], {}, true],
    ['own run waits for an approval', [{ ...old, liveRun: { status: 'done', approval: {} } }], {}, true],
    ['recent activity', [{ ...old, updatedAt: now - 60_000 }], {}, true],
    ['nested worker runs', [{ ...old, workers: [{ status: 'done', workers: [{ status: 'running' }] }] }], {}, true],
    ['database unreadable', [old], { Codex: { reasonCode: 'db' } }, true],
    ['python missing', [old], { Codex: { reasonCode: 'no_python' } }, false],
  ]) assert.equal(isBusy({ tasks, adapters }, now), busy, label);

  const pace = new PollPace({ base: 4000, idle: 30_000 });
  const due = (after, { snapshot = quiet, stamp = 'a' } = {}) => pace.isDue(snapshot, () => stamp, now + after);
  assert.equal(due(0), true, 'the first tick always collects');
  pace.started('a', now);
  assert.equal(due(4000), true, 'a poll that did not finish is tried again');
  pace.finished(quiet, now);
  assert.deepEqual([4000, 8000, 24_000].map((ms) => due(ms)), [false, false, false]);
  assert.equal(due(28_000), true, 'never more than 30 seconds apart');
  assert.equal(due(4000, { stamp: 'b' }), true, 'a file changed');
  assert.equal(due(4000, { snapshot: { tasks: [{ ...old, turnActive: true }] } }), true, 'a hook or a run reported work');
  assert.equal(due(-60_000), true, 'the clock was set back');

  // The page may fetch the end of a turn first; the poll that notifies must still follow.
  pace.started('a', now);
  pace.finished({ tasks: [{ ...old, status: 'running' }] }, now);
  assert.equal(due(4000), true);

  const chosen = new PollPace({ base: 10_000, idle: 10_000 });
  chosen.started('a', now);
  chosen.finished(quiet, now);
  assert.equal(chosen.isDue(quiet, () => 'a', now), true, 'an interval the user set is used as it is');
});

// ---------- Server ----------
async function serve(t, env = {}) {
  let child;
  const dir = tempDir(t, async () => {
    if (!child || child.exitCode != null || child.signalCode) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'notify.mjs'), `import fs from 'node:fs';
export async function sendMacNotification(n) { fs.appendFileSync(${JSON.stringify(path.join(dir, 'notes.log'))}, n.title + '\\n'); return {}; }`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // Every collection asks the CLI once, so its calls show when the server collected.
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
if [ "$2" = --help ]; then printf 'Usage: claude agents [options]\\n  --json  Print\\n'; else echo x >> "${dir}/calls"; cat "${dir}/agents"; fi\n`, { mode: 0o755 });
  const setStatus = (status) => fs.writeFileSync(path.join(dir, 'agents'), JSON.stringify([{ sessionId: 's', pid: 1, status, waitingFor: 'permission' }]));
  setStatus('idle');
  const transcript = path.join(dir, '.claude', 'projects', 'p', 's.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const add = (type, content) => fs.appendFileSync(transcript, JSON.stringify({ type, uuid: 'u', cwd: dir, message: { role: type, content } }) + '\n');
  add('user', '시작');
  add('assistant', [{ type: 'text', text: '끝' }]);
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(transcript, old, old);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: `${bin}:/usr/bin:/bin`, AGENTCLEF_NOTIFY: 'off', ...env } });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { await fetch(url + '/logo.svg'); break; } catch (err) { if (i > 100) throw err; await sleep(50); }
  }
  const read = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '');
  return { url, add, setStatus, calls: () => read('calls').length / 2, notes: () => read('notes.log') };
}

async function until(check, ms) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(100);
  return check();
}

test('an idle server waits, a session that goes on is noticed at the next tick and still notifies', { skip: process.platform === 'win32' }, async (t) => {
  const s = await serve(t);
  await sleep(6000); // the first tick always collects
  const idle = s.calls();
  await sleep(9000);
  assert.equal(s.calls(), idle, 'nothing is collected while nothing happens');

  // Opening the live stream refreshes at once, and the open page keeps getting the load of this Mac.
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(s.url + '/api/stream', { signal: abort.signal });
  let events = 0;
  (async () => { for await (const chunk of stream.body) events += Buffer.from(chunk).toString().split('data: ').length - 1; })().catch(() => {});
  assert.ok(await until(() => s.calls() > idle, 2000), 'a new page refreshes');
  const seen = events;
  const calls = s.calls();
  assert.ok(await until(() => events > seen + 1, 10_000), 'the page is still updated');
  assert.equal(s.calls(), calls);

  s.setStatus('busy');
  s.add('user', '계속');
  assert.ok(await until(() => s.calls() > calls, 6000), 'the transcript changed');
  s.setStatus('waiting'); // this leaves no trace in any file
  assert.ok(await until(() => /내 차례/.test(s.notes()), 10_000), 'the approval notifies at the usual pace');
});

test('an interval set by the user is used all the time', { skip: process.platform === 'win32' }, async (t) => {
  const s = await serve(t, { AGENTCLEF_POLL_MS: '3500' });
  await sleep(1000);
  const before = s.calls();
  await sleep(11_000);
  assert.ok(s.calls() >= before + 2, String(s.calls() - before));
});
