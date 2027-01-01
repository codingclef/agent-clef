// Texts that can no longer be sent keep a card of their own, where they can be copied or deleted: Codex, Claude and agy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400000;
const AGENTS = ['codex', 'claude', 'agy'];
const NAMES = { codex: 'Codex', claude: 'Claude', agy: 'Gemini' };
const CLI = '#!/bin/sh\ncase "$*" in --version) echo 1.2.3;; "acp --help") echo "--disable-telemetry --stdio";; *--help*|*agents*) exit 1;; *) echo "$0 $*" >> "$HOME/calls"; exit 1;; esac\n';

// One that takes a prompt and answers nothing. The others end before that.
const AGY = `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log('1.2.3');
else if (args === 'acp --help') console.log('--disable-telemetry --stdio');
else (await import('node:readline')).createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const result = { initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } }, 'session/prompt': { stopReason: 'end_turn' } }[method] || {};
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`;

const item = (id, prompt, over) => ({ id, at: 1, prompt, images: [], permissionMode: 'default', model: '', reasoningEffort: '', ...over });
const queue = (...prompts) => ({ held: 'stopped', error: '', items: prompts.map((prompt, i) => item(`q${i + 1}`, prompt)) });

function makeHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clef-unsent-한글 ')));
  const cwd = path.join(dir, 'work');
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  for (const name of ['bin', 'work', 'data/recovery', '.claude/projects/p', '.codex', '.gemini/antigravity-cli/brain']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  for (const name of AGENTS) fs.writeFileSync(path.join(dir, 'bin', name), CLI, { mode: 0o755 });
  const threads = [];
  const write = (file, at, records) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    fs.utimesSync(file, at / 1000, at / 1000);
  };
  const time = (at) => new Date(at).toISOString();
  const session = {
    claude: (id, at) => write(path.join(dir, `.claude/projects/p/${id}.jsonl`), at, [['user', 'GOAL'], ['assistant', [{ type: 'text', text: 'ok' }]]]
      .map(([type, content]) => ({ type, uuid: type + id, timestamp: time(at), cwd, message: { role: type, content, stop_reason: 'end_turn' } }))),
    agy: (id, at) => write(path.join(dir, `.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`), at, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', cwd, content: 'GOAL' }, { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'ok' },
    ].map((record) => ({ created_at: time(at), ...record }))),
    codex: (id, at) => {
      const file = path.join(dir, `.codex/sessions/rollout-${id}.jsonl`);
      write(file, at, [{ type: 'task_started' }, { type: 'user_message', message: 'GOAL' }, { type: 'agent_message', message: 'ok' }, { type: 'task_complete' }]
        .map((payload) => ({ timestamp: time(at), type: 'event_msg', payload })));
      threads.push([id, file, Math.floor(at / 1000), Math.floor(at / 1000), 'cli', cwd, 'GOAL', 'GOAL', 10, 0]);
    },
  };
  const saveThreads = () => execFileSync('python3', ['-c', `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("CREATE TABLE IF NOT EXISTS threads (id TEXT, rollout_path TEXT, created_at INT, updated_at INT, source TEXT, cwd TEXT, title TEXT, first_user_message TEXT, tokens_used INT, archived INT)")
db.execute("DELETE FROM threads")
db.executemany("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?)", json.loads(sys.stdin.read()))
db.commit()`, path.join(dir, '.codex/state_5.sqlite')], { input: JSON.stringify(threads) });
  const storeFile = path.join(dir, 'data/store.json');
  let child;
  const app = {
    dir, cwd, session, saveThreads,
    store: () => JSON.parse(fs.readFileSync(storeFile, 'utf8')).taskMeta,
    calls: () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8') : ''),
    async start(taskMeta, rows = []) {
      saveThreads();
      if (taskMeta) fs.writeFileSync(storeFile, JSON.stringify({ epics: [], settings: { notifyMacOS: false, lookbackDays: 14 }, taskMeta })); // none: it goes on
      if (rows.length) {
        fs.writeFileSync(path.join(dir, 'data/recovery/runs.json'),
          JSON.stringify({ version: 1, rows, check: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }));
      }
      const probe = net.createServer().listen(0, '127.0.0.1');
      await once(probe, 'listening');
      app.origin = `http://127.0.0.1:${probe.address().port}`;
      const { port } = probe.address();
      probe.close();
      await once(probe, 'close');
      child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
        env: { HOME: dir, PORT: String(port), PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`, AGENTCLEF_NOTIFY: 'off', AGENTCLEF_POLL_MS: '500' } });
      await app.until((tasks) => tasks.length);
    },
    async stop() {
      if (child && child.exitCode == null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
    },
    async call(target, body, method = body ? 'POST' : 'GET') {
      const res = await fetch(app.origin + target, { method, headers: { 'content-type': 'application/json', origin: app.origin }, body: body && JSON.stringify(body) });
      return { status: res.status, data: await res.json() };
    },
    async until(check, ms = 30_000) {
      let tasks = [];
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
        tasks = await app.call('/api/state').then((answer) => answer.data.tasks || [], () => []);
        if (check(tasks)) return tasks;
      }
      return assert.fail(`timed out: ${JSON.stringify(tasks.map(({ id, kept, archived, queue: q }) => [id, kept, archived, q?.items.length]))}`);
    },
  };
  t.after(async () => {
    await app.stop();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return app;
}

const by = (tasks, id) => tasks.find((task) => task.id === id);
const url = (id, rest = '') => `/api/tasks/${encodeURIComponent(id)}${rest}`;
const agyMeta = (app, at) => ({ origin: 'agent-clef', agy: { cwd: app.cwd, repo: 'work', branch: '-', createdAt: at, time: at, state: 'done' } });

test('messages that wait for a session without a card can be seen, copied and deleted, and are never sent', { skip: process.platform === 'win32' }, async (t) => {
  const app = makeHome(t);
  const now = Date.now();
  const old = now - 20 * DAY;
  const meta = {};
  const record = (id, over = {}) => ({ owner: 'elsewhere', file: '/nowhere/x', ...over, card: { id, rawId: id.split(':')[1], agent: NAMES[id.split(':')[0]],
    title: 'Payments', repo: 'shop', branch: 'main', cwd: app.cwd, status: 'done', createdAt: old, updatedAt: over.deleted ? old : now - DAY } });
  for (const agent of AGENTS) {
    for (let i = 0; i < (agent === 'codex' ? 82 : 42); i++) app.session[agent](`new${i}`, now - i * 1000);
    app.session[agent]('old', old); // healthy, but past the lookback window and the number of cards
    meta[`${agent}:old`] = { queue: queue('one'), ...(agent === 'agy' && agyMeta(app, old)) };
    app.session[agent]('quiet', old);
    meta[`${agent}:gone`] = { statusOverride: 'done', queue: queue('one', `long ${'x'.repeat(900)}`) };
    meta[`${agent}:unsure`] = { queue: queue('one'), sourceRecord: record(`${agent}:unsure`) };
    meta[`${agent}:deleted`] = { queue: queue('one'), sourceRecord: record(`${agent}:deleted`, { deleted: true }) };
    meta[`${agent}:broken`] = { queue: { items: [null, 5] } };
  }
  const started = Date.now();
  await app.start(meta);
  const first = (await app.call('/api/state')).data.tasks;
  if (Date.now() - started < 9000) assert.equal(first.some((task) => task.kept), false, 'a record can be missing for a moment');

  const tasks = await app.until((all) => AGENTS.every((agent) => by(all, `${agent}:gone`)));
  for (const agent of AGENTS) {
    const { queue: waiting, ...gone } = by(tasks, `${agent}:gone`);
    assert.deepEqual([gone.kept, gone.recoveryOnly, gone.archived, gone.status, gone.agent, Boolean(gone.sourceDeleted)], [true, true, false, 'attention', NAMES[agent], false], agent);
    assert.equal(waiting.items[1].prompt.length, 905, 'the whole text');
    const unsure = by(tasks, `${agent}:unsure`);
    assert.deepEqual([unsure.kept, unsure.title, unsure.repo, Boolean(unsure.sourceDeleted)], [true, 'Payments', 'shop', false], agent);
    const deleted = by(tasks, `${agent}:deleted`);
    assert.deepEqual([deleted.kept, deleted.sourceDeleted, deleted.archived, deleted.queue.items.length], [undefined, true, true, 1], agent);
    const usual = by(tasks, `${agent}:old`);
    assert.deepEqual([usual.kept, usual.recoveryOnly, usual.queue.items.length], [undefined, undefined, 1], agent);
    assert.equal(by(tasks, `${agent}:quiet`), undefined, 'only waiting messages keep an old session');
    assert.equal(by(tasks, `${agent}:broken`), undefined);

    assert.equal((await app.call(url(gone.id, '/prompt'), { prompt: 'x' })).status, 409);
    await app.call(url(gone.id, '/queue/resume'), { held: 'stopped', ended: null, first: 'q1' });
    for (const id of ['q1', 'q2']) assert.equal((await app.call(url(gone.id, `/queue/${id}`), undefined, 'DELETE')).status, 200);
    assert.equal(by((await app.call('/api/state')).data.tasks, gone.id), undefined, 'the card goes with its last text');

    // Its record comes back.
    app.session[agent]('unsure', now);
  }
  app.saveThreads();
  const back = await app.until((all) => AGENTS.every((agent) => by(all, `${agent}:unsure`) && !by(all, `${agent}:unsure`).kept));
  for (const agent of AGENTS) {
    const task = by(back, `${agent}:unsure`);
    assert.deepEqual([task.queue.held, task.queue.items.map(({ prompt }) => prompt)], ['stopped', ['one']], agent);
  }
  assert.equal(app.calls(), '');
});

test('the page can hand over a text for a session whose card is gone', { skip: process.platform === 'win32' }, async (t) => {
  const app = makeHome(t);
  const picture = path.join(app.dir, 'data/uploads/a.png');
  fs.mkdirSync(path.dirname(picture), { recursive: true });
  fs.writeFileSync(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  app.session.claude('other', Date.now());
  await app.start({});
  const back = (id, body) => app.call(url(id, '/queue/return'), body);
  for (const id of ['nobody:x', 'claude:', 'claude:../x', '__proto__']) assert.equal((await back(id, item('d1', 'mine'))).status, 404, id);
  assert.equal((await app.call(url('claude:gone', '/queue'), { prompt: 'x' })).status, 404, 'only a text on its way back');
  for (const [id, agent] of [['codex:gone', 'Codex'], ['claude:gone', 'Claude'], ['agy:gone', 'Gemini'], ['new:1a2b', 'Codex']]) {
    assert.equal((await back(id, { ...item('d1', 'mine'), at: Date.now(), agent, attempt: id })).status, 200, id);
    const task = by((await app.call('/api/state')).data.tasks, id);
    assert.deepEqual([task.kept, task.agent, task.queue.held, task.queue.items[0].prompt], [true, agent, 'restart', 'mine'], 'at once: the page has waited already');
  }
  assert.equal((await back('claude:gone', item('d2', ' '))).status, 400);
  assert.equal((await back('claude:gone', item('d2', '', { images: [picture] }))).status, 200, 'pictures alone count too');
  const { queue: waiting } = by((await app.call('/api/state')).data.tasks, 'claude:gone');
  const [shown] = waiting.items.find(({ id }) => id === 'd2').pictures;
  const res = await fetch(`${app.origin}/api/pictures/${shown.id}`);
  assert.deepEqual([res.status, res.headers.get('content-type')], [200, 'image/png']);
  await res.arrayBuffer();

  // The session can be used again. A message without a text is not sent, whatever is pressed.
  app.session.claude('gone', Date.now());
  const task = by(await app.until((all) => by(all, 'claude:gone')?.kept === undefined && by(all, 'claude:gone')), 'claude:gone');
  assert.equal(task.queue.items[0].id, 'd2', 'the oldest first');
  assert.equal((await app.call(url('claude:gone', '/queue/d2'), {})).status, 400);
  await app.call(url('claude:gone', '/queue/resume'), { held: 'restart', ended: null, first: 'd2' });
  assert.equal(app.store()['claude:gone'].queue.items.length, 2);
  assert.equal(app.calls(), '');
});

test('messages put away with a card that only offers to resume do not come back', { skip: process.platform === 'win32' }, async (t) => {
  const app = makeHome(t);
  app.session.claude('other', Date.now());
  const ids = AGENTS.flatMap((agent) => [`${agent}:skip`, `${agent}:archive`]);
  const start = Date.now() - 90_000;
  await app.start(Object.fromEntries(ids.map((id) => [id, { queue: queue('one') }])), ids.map((id) => ({ id: `run-${id}`, task: id, agent: NAMES[id.split(':')[0]], cwd: app.cwd,
    owner: { pid: 999999, token: 'x', started: 'x' }, pid: 999998, start, sent: start, ended: start + 5000, reason: 'lost', mode: 'default' })));
  const tasks = await app.until((all) => ids.every((id) => by(all, id)));
  assert.ok(ids.every((id) => by(tasks, id).recoveryOnly && !by(tasks, id).kept));
  for (const id of ids) {
    const answer = id.endsWith('skip') ? await app.call(url(id, '/recover'), { id: `run-${id}`, dismiss: true })
      : await app.call(url(id), { archived: true }, 'PATCH');
    assert.equal(answer.status, 200, id);
  }
  await new Promise((resolve) => setTimeout(resolve, 11_500));
  assert.deepEqual((await app.call('/api/state')).data.tasks.filter((task) => ids.includes(task.id)), []);
  assert.ok(ids.every((id) => app.store()[id].queue.items.length === 1), 'nothing is deleted');
  // Undo brings one back, and a text written since is shown.
  await app.call(url('codex:archive'), { archived: false }, 'PATCH');
  assert.ok(by((await app.call('/api/state')).data.tasks, 'codex:archive').recovery);
  await app.call(url('claude:skip', '/queue/return'), { ...item('d1', 'later'), at: Date.now() });
  assert.equal(by((await app.call('/api/state')).data.tasks, 'claude:skip').kept, true);
});

test('what was put away before 0.18.5 stays away, and a text that comes later shows', { skip: process.platform === 'win32' }, async (t) => {
  const app = makeHome(t);
  const now = Date.now();
  const old = now - 20 * DAY;
  app.session.claude('other', now);
  const meta = {};
  const rows = [];
  const row = (id, over) => rows.push({ id: `run-${id}`, task: id, agent: NAMES[id.split(':')[0]], cwd: app.cwd,
    owner: { pid: 999999, token: 'x', started: 'x' }, pid: 999998, start: now - 90_000, sent: now - 90_000, ended: now - 80_000, mode: 'default', reason: 'lost', ...over });
  const ids = (name) => AGENTS.map((agent) => `${agent}:${name}`);
  for (const agent of AGENTS) {
    for (const name of ['skipped', 'archived', 'back']) meta[`${agent}:${name}`] = { queue: queue('one'), ...(name === 'archived' && { archived: true }) };
    for (const name of ['skipped', 'back']) row(`${agent}:${name}`, { closed: now - 60_000, reason: 'dismissed' });
    row(`${agent}:archived`);
    meta[`${agent}:empty`] = { archived: true }; // nothing waited when it was archived
    row(`${agent}:empty`);
    // Its messages were on a card in the archive, so dismissing the run did not put them away.
    meta[`${agent}:deleted`] = { queue: queue('one'), sourceRecord: { owner: 'x', deleted: true, card: { id: `${agent}:deleted`, agent: NAMES[agent], title: 'T', status: 'done', updatedAt: old } } };
    row(`${agent}:deleted`, { closed: now - 15 * DAY, reason: 'dismissed' });
    meta[`${agent}:healthy`] = { queue: queue('one'), putAwayAt: now, ...(agent === 'agy' && agyMeta(app, old)) };
    app.session[agent]('healthy', old);
    app.session[agent]('back', now);
    if (agent === 'agy') meta['agy:back'] = { ...meta['agy:back'], ...agyMeta(app, now) };
  }
  meta['claude:marker'] = { queue: { ...queue('one'), items: [{ ...item('q1', 'one'), at: undefined }] } }; // nobody put this away
  meta['agy:norecord'] = { ...agyMeta(app, old), queue: queue('one') };
  // Damaged, or with the ID of a session that has a card of its own.
  const card = { id: 'claude:bad', agent: 'Claude', title: 'T', status: 'done', updatedAt: now };
  meta['claude:bad'] = { queue: queue('one'), sourceRecord: { owner: 'x', card: { ...card, formerIds: {} } } };
  meta['claude:former'] = { queue: queue('one'), sourceRecord: { owner: 'x', card: { ...card, id: 'claude:former', formerIds: ['claude:other', 'claude:none'] } } };
  await app.start(meta, rows);
  const tasks = await app.until((all) => ['claude:marker', 'claude:bad', 'claude:former', 'agy:norecord'].every((id) => by(all, id)?.kept));
  assert.deepEqual(by(tasks, 'claude:former').formerIds, ['claude:none']);
  assert.deepEqual([by(tasks, 'agy:norecord').repo, by(tasks, 'agy:norecord').recoveryOnly], ['work', true]);
  assert.equal((await app.call(url('agy:norecord', '/prompt'), { prompt: 'x' })).status, 409);
  const hidden = [...ids('skipped'), ...ids('archived'), ...ids('healthy')];
  assert.deepEqual(tasks.filter((task) => hidden.includes(task.id)).map(({ id }) => id), []);
  assert.ok(ids('back').every((id) => by(tasks, id) && !by(tasks, id).kept));

  // Written before the card was put away, but it only arrives now.
  for (const id of ids('skipped')) {
    assert.equal((await app.call(url(id, '/queue/return'), item('d1', 'draft', { at: now - 70_000 }))).status, 200);
    assert.deepEqual(by((await app.call('/api/state')).data.tasks, id)?.queue.items.map(({ prompt }) => prompt), ['one', 'draft'], id);
  }
  for (const id of [...ids('empty'), ...ids('archived')]) {
    assert.equal((await app.call(url(id, '/queue/return'), item('d1', 'draft', { at: now - 70_000 }))).status, 200);
    await app.call(url('claude:other'), { note: id }, 'PATCH'); // one more refresh, which writes down what was put away
    const shown = by((await app.call('/api/state')).data.tasks, id);
    assert.deepEqual([shown?.kept, shown?.queue.items.at(-1).prompt], [true, 'draft'], id);
  }
  assert.ok(ids('deleted').every((id) => by(tasks, id)?.sourceDeleted && by(tasks, id).queue.items.length === 1));
  // Shown on its usual card since, so it is not hidden when the record goes again.
  fs.rmSync(path.join(app.dir, '.claude/projects/p/back.jsonl'));
  await app.until((all) => by(all, 'claude:back')?.kept);
  // Written down for when the journal forgets it, once it is known which sessions were deleted meanwhile.
  await app.until(() => [...ids('skipped'), ...ids('archived')].every((id) => app.store()[id].putAwayAt >= 1), 45_000);
  for (const id of [...ids('skipped'), ...ids('archived')]) assert.equal(by((await app.call('/api/state')).data.tasks, id)?.queue.items.at(-1).prompt, 'draft', id);
  for (const images of ['abc', [5]]) assert.equal((await app.call(url('claude:bad', '/queue/return'), item('d2', '', { images }))).status, 400);
  assert.equal(app.calls(), '');
});

test('a run and a waiting message show the ID that the page gave the attempt', { skip: process.platform === 'win32' }, async (t) => {
  const app = makeHome(t);
  const now = Date.now();
  fs.writeFileSync(path.join(app.dir, 'bin/agy'), AGY, { mode: 0o755 });
  for (const agent of AGENTS) app.session[agent]('s1', now);
  await app.start({ 'agy:s1': agyMeta(app, now) });
  await app.until((all) => AGENTS.every((agent) => by(all, `${agent}:s1`)));
  for (const agent of AGENTS) {
    const id = `${agent}:s1`;
    const answer = await app.call(url(id, '/prompt'), { prompt: 'go', sendId: `send-${agent}`, force: true, skipLockCheck: true });
    assert.equal(answer.status, 202, JSON.stringify(answer.data));
    await app.until((all) => by(all, id).liveRun?.sendId === `send-${agent}`);
  }
  // The run is over and forgotten after a restart, but a page that missed the answer can still tell what arrived.
  await app.stop();
  await app.start(null);
  const tasks = await app.until((all) => AGENTS.every((agent) => by(all, `${agent}:s1`)));
  for (const agent of AGENTS) {
    const id = `${agent}:s1`;
    assert.deepEqual([by(tasks, id).liveRun ?? null, by(tasks, id).sentIds], [null, [`send-${agent}`]]);
    const back = (sendId) => app.call(url(id, '/queue/return'), { ...item('entry', 'go'), attempt: `${agent}-${sendId}`, sendId, sentImages: [] });
    assert.equal((await back('other')).data.code, 'queue_open');
    assert.equal((await back(`send-${agent}`)).status, 200);
    assert.equal(app.store()[id].queue, undefined, 'what arrived does not wait again');
    // An image that was added after it had left did not arrive.
    const kept = `${agent}:gone1`;
    fs.writeFileSync(path.join(app.dir, 'data/store.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(app.dir, 'data/store.json'), 'utf8')), taskMeta: { ...app.store(), [kept]: { sent: ['x'] } } }));
    const rest = { ...item('late', 'go', { images: ['/a.png', '/b.png'] }), attempt: `${agent}-late`, sendId: 'x', sentImages: ['/a.png'] };
    assert.equal((await app.call(url(kept, '/queue/return'), rest)).status, 200);
    assert.deepEqual(app.store()[kept].queue.items.map((entry) => [entry.prompt, entry.images]), [['', ['/b.png']]]);
    // It had left several times with other images, and the second try arrived.
    const tries = [{ id: 'none', images: ['/c.png'] }, { id: 'x2', images: ['/a.png', '/b.png'] }, null, { id: 'x2' }];
    const several = `${agent}:gone4`;
    const before = JSON.parse(fs.readFileSync(path.join(app.dir, 'data/store.json'), 'utf8'));
    before.taskMeta[several] = { sent: ['x', 'x2'] };
    fs.writeFileSync(path.join(app.dir, 'data/store.json'), JSON.stringify(before));
    assert.equal((await app.call(url(several, '/queue/return'), { ...rest, images: ['/a.png', '/b.png', '/c.png'], attempt: `${agent}-several`, messageId: 'x3', tries })).status, 200);
    assert.deepEqual(app.store()[several].queue.items.map((entry) => [entry.prompt, entry.images, entry.tries]), [['', ['/c.png'], undefined]]);
    // The box is there again: only that image goes back to it.
    const open = { ...rest, attempt: `${agent}-open`, sendId: `send-${agent}` };
    const { data: { code, sent } } = await app.call(url(id, '/queue/return'), open);
    assert.deepEqual([code, sent], ['queue_open_sent', ['/a.png']]);
    // It arrived under a former ID of a session that has no card.
    const store = JSON.parse(fs.readFileSync(path.join(app.dir, 'data/store.json'), 'utf8'));
    store.taskMeta[`${agent}:gone3`] = { sourceRecord: { card: { formerIds: [kept] } } };
    fs.writeFileSync(path.join(app.dir, 'data/store.json'), JSON.stringify(store));
    assert.equal((await app.call(url(`${agent}:gone3`, '/queue/return'), { ...rest, images: [], attempt: `${agent}-former` })).status, 200);
    assert.equal(app.store()[`${agent}:gone3`].queue, undefined);
    // One that was taken out to be edited never left, also when an older page still has its ID.
    const edited = `${agent}:gone2`;
    const file = path.join(app.dir, 'data/store.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...stored, taskMeta: { ...stored.taskMeta, [edited]: { sent: ['q'], queue: { items: [item('q1', 'one', { sendId: 'q' })], held: 'stopped', error: '' } } } }));
    await app.until((all) => by(all, edited));
    const { data } = await app.call(url(edited, '/queue/q1'), undefined, 'DELETE');
    assert.deepEqual([data.item.prompt, data.item.sendId], ['one', undefined]);
    assert.equal((await app.call(url(edited, '/queue/return'), { ...data.item, sendId: 'q', prompt: 'one EDITED', attempt: `${agent}-edit` })).status, 200);
    assert.deepEqual(app.store()[edited].queue.items.map((entry) => entry.prompt), ['one EDITED']);
  }
});

test('a message that the CLI never got does not count as one that arrived', { skip: process.platform === 'win32' }, async (t) => {
  const app = makeHome(t);
  const now = Date.now();
  for (const agent of AGENTS) app.session[agent]('s1', now);
  await app.start({ 'agy:s1': agyMeta(app, now) });
  await app.until((all) => AGENTS.every((agent) => by(all, `${agent}:s1`)));
  for (const name of ['codex', 'claude']) fs.rmSync(path.join(app.dir, 'bin', name));
  for (const agent of AGENTS) {
    const id = `${agent}:s1`;
    const answer = await app.call(url(id, '/prompt'), { prompt: 'go', sendId: 'lost', force: true, skipLockCheck: true });
    assert.equal(answer.status, 202, JSON.stringify(answer.data));
    const task = by(await app.until((all) => by(all, id).liveRun?.status === 'error'), id);
    assert.deepEqual([task.liveRun.sendId, task.sentIds, app.store()[id].sent], [undefined, undefined, undefined], id);
    assert.equal((await app.call(url(id, '/queue/return'), { ...item('entry', 'go'), attempt: agent, sendId: 'lost', sentImages: [] })).data.code, 'queue_open');
  }
  // The page cannot say so either.
  await app.call(url('claude:s1'), { sendId: 'fake', note: 'x' }, 'PATCH');
  assert.deepEqual([app.store()['claude:s1'].note, app.store()['claude:s1'].sent], ['x', undefined]);
});

test('one message that two tabs send at once goes out once, the same words as another message go out again', { skip: process.platform === 'win32' }, async (t) => {
  const app = makeHome(t);
  const now = Date.now();
  const calls = path.join(app.dir, 'calls');
  fs.writeFileSync(path.join(app.dir, 'bin/agy'), AGY.replace('  const result =', `  if (method === 'session/prompt') (await import('node:fs')).appendFileSync(${JSON.stringify(calls)}, 'agy\\n');\n  const result =`).replace("'line', (line)", "'line', async (line)"), { mode: 0o755 });
  for (const agent of AGENTS) app.session[agent]('s1', now);
  await app.start({ 'agy:s1': agyMeta(app, now) });
  await app.until((all) => AGENTS.every((agent) => by(all, `${agent}:s1`)));
  for (const agent of AGENTS) {
    const id = `${agent}:s1`;
    fs.rmSync(calls, { force: true });
    const ran = () => app.calls().split('\n').filter((line) => line.includes(agent)).length;
    const over = async (n) => { await app.until((all) => by(all, id).liveRun?.status !== 'running' && ran() >= n); return ran(); };
    const send = (sendId, rest = '/prompt', prompt = 'go') => app.call(url(id, rest), { prompt, sendId, force: true, skipLockCheck: true });
    assert.equal((await send('m1', '/prompt', ' ')).status, 400);
    const both = await Promise.all([send('m1'), send('m1')]);
    const taken = both.filter(({ status, data }) => status === 202 && !data.duplicate);
    assert.equal(taken.length, 1, `one that was refused can be sent again, but only once: ${JSON.stringify(both)}`);
    // The other one hears that it arrived, or that its run is still starting.
    assert.ok(both.some(({ data }) => data.duplicate || data.code === 'send_pending'));
    assert.equal(await over(1), 1, agent);
    for (const rest of ['/prompt', '/queue']) {
      const late = await send('m1', rest);
      assert.deepEqual([late.status, late.data.duplicate, late.data.queued], [202, true, false], rest);
    }
    assert.equal((await send('m2')).data.duplicate, undefined, 'the user sends the same words again');
    assert.equal(await over(2), 2, agent);
  }
});
