import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const servers = new Map(); // app copy -> child
async function stopServer(dir) {
  const child = servers.get(dir);
  if (!child || child.exitCode != null || child.signalCode) return;
  child.kill('SIGKILL');
  await once(child, 'exit');
}

// A disposable copy keeps the developer's data/ directory and home out of the tests.
function copyApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-robust-'));
  // One hook: a server that still writes would make the removal fail and then outlive the test.
  t.after(async () => {
    await stopServer(dir);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of ['src', 'public', 'package.json']) {
    fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  }
  return dir;
}

async function startServer(t, dir, { args = [], bin, reuse = 0, preload } = {}) {
  if (preload) { // stands in for a condition of the machine or Node
    fs.writeFileSync(path.join(dir, 'preload.cjs'), preload);
    args = ['--require', './preload.cjs', ...args];
  }
  const probe = net.createServer().listen(reuse, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');

  const child = spawn(process.execPath, [...args, 'src/server.mjs'], {
    cwd: dir,
    env: { HOME: dir, PORT: String(port), PATH: (bin ? bin + ':' : '') + '/usr/bin:/bin', AGENTCLEF_NOTIFY: 'off' },
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  servers.set(dir, child);
  // A busy computer takes seconds to start. A server that crashed ends the wait at once.
  for (const until = Date.now() + 60000; Date.now() < until && !output.includes('running at') && child.exitCode == null && !child.signalCode;) await sleep(50);
  assert.match(output, /running at/, output);

  // Raw sockets send request targets and chunk boundaries that fetch would normalize.
  async function raw(...parts) {
    const socket = net.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.setNoDelay(true);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('data', (d) => { reply += d; });
    socket.on('error', () => {});
    const closed = once(socket, 'close');
    for (const part of parts) {
      socket.write(part);
      await sleep(60);
    }
    await closed;
    return { status: Number(reply.split(' ')[1]), reply };
  }
  const get = (target, host = `localhost:${port}`) =>
    raw(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  const post = (target, ...body) =>
    raw(`POST ${target} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\nContent-Length: ${Buffer.concat(body).length}\r\n\r\n`, ...body);
  return { child, port, get, post };
}

function splitInside(text, char) {
  const buf = Buffer.from(text);
  const at = buf.indexOf(Buffer.from(char)) + 1;
  return [buf.subarray(0, at), buf.subarray(at)];
}

test('servers started by tests never send real macOS notifications', async t => {
  const folder = path.join(ROOT, 'tests');
  for (const name of fs.readdirSync(folder).filter(n => n.endsWith('.test.mjs'))) {
    const text = fs.readFileSync(path.join(folder, name), 'utf8');
    const starts = text.match(/spawn\(process\.execPath,\s*\[[^\]]*'src\/server\.mjs'\]/g) || [];
    const muted = text.match(/AGENTCLEF_NOTIFY:\s*'off'/g) || [];
    assert.ok(muted.length >= starts.length, `${name} starts a server without AGENTCLEF_NOTIFY set to off`);
  }
  if (process.platform !== 'darwin') return; // elsewhere there is nothing to send
  const { port } = await startServer(t, copyApp(t));
  const res = await fetch(`http://127.0.0.1:${port}/api/notify/test`, { method: 'POST' });
  assert.deepEqual(await res.json(), { sent: false, reason: 'disabled' });
});

test('malformed request targets get an error response and never stop the server', async (t) => {
  const { child, get } = await startServer(t, copyApp(t));
  for (const [target, status] of [['//', 404], ['///', 404], ['//evil.example/x', 404], ['/%', 400],
    ['/api/tasks/%E0%A4%A/git', 400], ['*', 400], ['http://evil.example/', 400]]) {
    assert.equal((await get(target)).status, status, target);
    assert.equal(child.exitCode, null, `server exited after ${target}`);
  }
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/app.js?v=1')).status, 200);
});

test('the folder picker answers through the server, only for this page, and never blocks a stop', async (t) => {
  const dir = copyApp(t);
  const bin = path.join(dir, 'bin');
  const at = (name) => path.join(dir, name);
  fs.mkdirSync(bin);
  // Stands in for the macOS dialog on any system: notes that it opened, then waits for an answer or for the folder to go.
  fs.writeFileSync(path.join(bin, 'osascript'),
    `#!/bin/sh\necho $$ >> '${at('opened')}'\nwhile [ ! -f '${at('answer')}' ]; do [ -f '${at('opened')}' ] || exit 1; sleep 0.05; done\ncat '${at('answer')}'\n`, { mode: 0o755 });
  fs.writeFileSync(at('mac.cjs'), "Object.defineProperty(process, 'platform', { value: 'darwin' });");
  const { child, port } = await startServer(t, dir, { args: ['--require', at('mac.cjs')], bin });
  const pick = (origin = `http://localhost:${port}`) => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/pick-folder', agent: false,
      headers: { Host: `localhost:${port}`, Origin: origin } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; }).on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject).end();
  });
  const opened = async (count) => {
    const pids = () => fs.existsSync(at('opened')) ? fs.readFileSync(at('opened'), 'utf8').split('\n').slice(0, -1) : []; // whole lines only
    for (let i = 0; i < 200 && pids().length < count; i++) await sleep(50);
    assert.equal(pids().length, count);
    const pid = Number(pids().at(-1));
    assert.ok(Number.isInteger(pid) && pid > 0, 'a signal to 0 would go to the tests themselves');
    return pid;
  };

  assert.equal((await pick('http://evil.example')).status, 403);
  assert.equal(fs.existsSync(at('opened')), false, 'no dialog for another site');

  const answer = pick();
  await opened(1);
  fs.writeFileSync(at('answer.new'), '/Users/me/내 프로젝트/\n');
  fs.renameSync(at('answer.new'), at('answer')); // the dialog reads it as soon as it is there
  assert.deepEqual(JSON.parse((await answer).body), { path: '/Users/me/내 프로젝트' });

  fs.rmSync(at('answer'));
  const unanswered = pick().catch(() => {});
  const dialog = await opened(2);
  child.kill('SIGTERM');
  assert.ok(await Promise.race([once(child, 'exit').then(() => true), sleep(10000, false, { ref: false })]), 'the server stops');
  await unanswered;
  assert.throws(() => process.kill(dialog, 0), 'the dialog closes with it');
});

test('foreign Host headers cannot read the page, state or live stream', async (t) => {
  const { port, get } = await startServer(t, copyApp(t));
  for (const target of ['/', '/api/state', '/api/stream', '//']) {
    assert.equal((await get(target, `evil.example:${port}`)).status, 403, target);
  }
  assert.equal((await get('/api/state', `127.0.0.1:${port}`)).status, 200);
});

test('request bodies keep Korean split across chunks and reject bad or oversized input', async (t) => {
  const { get, post, port } = await startServer(t, copyApp(t));
  const created = await post('/api/epics', ...splitInside(JSON.stringify({ name: '한글 이름' }), '글'));
  assert.equal(created.status, 201);
  assert.match(created.reply, /한글 이름/);
  assert.equal((await post('/api/epics', Buffer.from('{bad'))).status, 400);

  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/epics' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end(Buffer.alloc(1024 * 1024 + 1, 'a'));
  });
  assert.equal(status, 413);
  assert.equal((await get('/')).status, 200);
});

test('one-shot CLI output keeps Korean split across chunks', async (t) => {
  const dir = copyApp(t);
  fs.writeFileSync(path.join(dir, 'claude'), `#!${process.execPath}
if (process.argv.includes('--help')) process.exit();
process.stdin.resume();
const split = (stream, text, char) => {
  const buf = Buffer.from(text + '\\n');
  const at = buf.indexOf(Buffer.from(char)) + 1;
  stream.write(buf.subarray(0, at));
  setTimeout(() => stream.write(buf.subarray(at)), 100);
};
split(process.stderr, '경고 메시지', '고');
split(process.stdout, JSON.stringify({ type: 'result', session_id: 'abc', result: '가나다라' }), '다');
`, { mode: 0o755 });
  const probe = `
    import { startFollowUp, shutdown } from './src/runner.mjs';
    const task = { agent: 'Claude', title: 't', id: 'claude:abc', rawId: 'abc', cwd: process.cwd() };
    const run = await new Promise(onComplete => startFollowUp(task, 'x', { onComplete }));
    console.log(JSON.stringify(run));
    await shutdown();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: dir, env: { HOME: dir, PATH: [dir, '/usr/bin', '/bin'].join(path.delimiter) },
  });
  const chunks = [];
  child.stdout.on('data', (d) => chunks.push(d));
  await once(child, 'close');
  const run = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal(run.status, 'done');
  assert.equal(run.lastMessage, '가나다라');
  assert.ok(run.logs.some((line) => line.includes('경고 메시지')), run.logs.join('\n'));
});

async function openStore(t) {
  const dir = copyApp(t);
  const store = await import(pathToFileURL(path.join(dir, 'src', 'store.mjs')));
  const data = path.join(dir, 'data');
  return {
    store,
    file: path.join(data, 'store.json'),
    backup: path.join(data, 'store.json.bak'),
    corrupt: () => fs.readdirSync(data).filter((f) => f.includes('.corrupt-')).sort(),
    data,
  };
}

test('damaged store is restored from backup with the latest change and the original kept', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const damage of ['', '{"epics": [', 'null', '[]', '{"epics":{}}', '{"taskMeta":[]}']) {
    const { store, file, corrupt, data } = await openStore(t);
    store.createEpic({ name: '첫 번째' });
    store.updateTaskMeta('claude:a', { note: '마지막 변경' });
    fs.writeFileSync(file, damage);

    const loaded = store.loadStore();
    assert.equal(loaded.epics[0].name, '첫 번째', damage);
    assert.equal(loaded.taskMeta['claude:a'].note, '마지막 변경', damage);
    assert.equal(corrupt().length, 1);
    assert.equal(fs.readFileSync(path.join(data, corrupt()[0]), 'utf8'), damage);
    store.loadStore();
    assert.equal(corrupt().length, 1, 'recovery runs once');
  }
});

test('existing stores gain a backup on first load', async (t) => {
  const { store, file, backup, data } = await openStore(t);
  fs.mkdirSync(data);
  fs.writeFileSync(file, JSON.stringify({ epics: [{ id: 'e', name: '기존' }] }));
  assert.equal(store.loadStore().epics[0].name, '기존');
  assert.equal(JSON.parse(fs.readFileSync(backup, 'utf8')).epics[0].name, '기존');
});

test('a missing store is restored from its backup, and bad settings keep the old value', async (t) => {
  const { store, file, backup } = await openStore(t);
  store.createEpic({ name: '보존' });
  fs.rmSync(file);
  assert.equal(store.loadStore().epics[0].name, '보존');
  store.updateSettings({ lookbackDays: 30 });
  assert.equal(JSON.parse(fs.readFileSync(backup, 'utf8')).epics.length, 1);
  for (const bad of ['abc', null, '', []]) assert.equal(store.updateSettings({ lookbackDays: bad }).lookbackDays, 30);
  assert.equal(store.updateSettings({ lookbackDays: '7' }).lookbackDays, 7);
});

test('without a usable backup the store starts empty and both damaged files are kept', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { store, file, backup, corrupt } = await openStore(t);
  store.createEpic({ name: 'x' });
  fs.writeFileSync(file, 'bad main');
  fs.writeFileSync(backup, 'bad backup');
  assert.deepEqual(store.loadStore().epics, []);
  assert.equal(corrupt().length, 2);
  store.createEpic({ name: '새로 저장' });
  assert.equal(store.loadStore().epics[0].name, '새로 저장');
});

test('an unreadable store is reported instead of being replaced', async (t) => {
  const { store, file, corrupt } = await openStore(t);
  store.createEpic({ name: 'x' });
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.throws(() => store.loadStore(), /store\.json/);
  assert.equal(corrupt().length, 0);
});

test('server starts and serves recovered data when store.json is damaged', async (t) => {
  const dir = copyApp(t);
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'store.json'), '{bad');
  fs.writeFileSync(path.join(dir, 'data', 'store.json.bak'), JSON.stringify({ epics: [{ id: 'e', name: '복구됨' }] }));
  const { get } = await startServer(t, dir);
  assert.match((await get('/api/state')).reply, /복구됨/);
});

test('one family batch protects approvals, errors and later results and only undoes its own writes', async t => {
  const dir = copyApp(t);
  const folder = path.join(dir, '.claude', 'projects', 'demo');
  const write = (id, action, text) => {
    const file = path.join(folder, id + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const records = [
      { type: 'user', message: { content: 'Test' } },
      { type: 'assistant', message: { content: text + ' <!-- clef:status=' + action + ' | action=' + text + ' -->' } },
    ];
    if (id === 'child') records.unshift({ type: 'derived-from', sessions: [{ type: 'claude_code_session', via: 'launch', id: 'root' }] });
    fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n'));
    const stamp = new Date(Date.now() - 60000);
    stamp.setMilliseconds(0);
    fs.utimesSync(file, stamp, stamp);
  };
  write('root', 'review', 'parent');
  write('child', 'review', 'child');
  write('other', 'review', 'unrelated');
  const worker = id => 'child/subagents/agent-' + id;
  for (const id of ['review', 'decision', 'blocked', 'waiting']) write(worker(id), id, id);
  const { port } = await startServer(t, dir);
  const request = async (route, body) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/' + route, body ?
      { method: 'POST', body: JSON.stringify(body) } : {});
    assert.equal(res.status, 200);
    return res.json();
  };
  const state = async () => Object.fromEntries((await request('state')).tasks.map(task => [task.rawId, task]));
  const { root, child, other } = await state();
  assert.ok(root.reviewKey && child.reviewKey && other.reviewKey);
  const review = child.workers.find(w => w.actionType === 'review');
  assert.ok(review.reviewKey);
  assert.equal(child.workers.filter(w => w.reviewKey).length, 1);
  const selection = { rootId: root.id, keys: [root.reviewKey, child.reviewKey, review.reviewKey, other.reviewKey] };
  write('child', 'decision', 'new question');
  const first = await request('reviews/ack', selection);
  assert.equal(first.count, 2);
  assert.equal((await request('reviews/ack', selection)).count, 0);
  const now = await state();
  assert.equal(now.root.status, 'done');
  assert.equal(now.child.actionType, 'decision');
  assert.equal(now.child.status, 'attention');
  assert.equal(now.other.status, 'attention');
  assert.equal(now.child.workers.find(w => w.id === review.id).status, 'done');
  const file = path.join(folder, 'root.jsonl');
  const stamp = fs.statSync(file).mtime;
  write('root', 'review', 'a new report with a different length');
  fs.utimesSync(file, stamp, stamp);
  const fresh = await state();
  assert.equal(fresh.root.status, 'attention');
  assert.notEqual(fresh.root.reviewKey, root.reviewKey);
  const second = await request('reviews/ack', { rootId: root.id, keys: [fresh.root.reviewKey] });
  assert.equal(second.count, 1);
  assert.equal((await request('reviews/undo', first)).count, 1);
  const after = await state();
  assert.equal(after.root.status, 'done');
  assert.equal(after.child.workers.find(w => w.id === review.id).status, 'attention');
  assert.equal((await request('reviews/undo', first)).count, 0);
  assert.equal((await request('reviews/undo', second)).count, 1);
  assert.equal((await state()).root.status, 'attention');
  // The Epic view can show the child as a card of its own; its button stays within that branch.
  const branch = await request('reviews/ack', { rootId: child.id, keys: [review.reviewKey, fresh.root.reviewKey] });
  assert.equal(branch.count, 1);
  assert.equal((await state()).root.status, 'attention');
});

test('a scheduled session with later agents is grouped, acknowledged and restored as one', async t => {
  const dir = copyApp(t);
  const folder = path.join(dir, '.claude', 'projects', 'demo');
  for (const [id, action] of [['root', 'review'], ['root/subagents/agent-a', 'review'], ['root/subagents/agent-b', 'decision']]) {
    const file = path.join(folder, id + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      { type: 'user', message: { content: 'PRIVATE' } },
      { type: 'assistant', message: { content: 'PRIVATE <!-- clef:status=' + action + ' | action=PRIVATE -->' } },
    ].map(r => JSON.stringify(r)).join('\n'));
    const stamp = new Date(Date.now() - 60000);
    fs.utimesSync(file, stamp, stamp);
  }
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'store.json'), JSON.stringify({
    taskMeta: { 'claude:root': { origin: 'agent-clef', scheduleRunId: 'r1', note: 'kept' } },
  }));
  const { port } = await startServer(t, dir);
  const request = async (route, body) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/' + route, body ?
      { method: 'POST', body: JSON.stringify(body) } : {});
    assert.equal(res.status, 200);
    return res.text();
  };
  const card = async () => {
    const text = await request('state');
    assert.doesNotMatch(text, /PRIVATE/);
    return JSON.parse(text).tasks.find(task => task.id === 'claude:root');
  };
  const states = task => [task.status, ...task.workers.map(w => w.actionType + ':' + w.status).sort()];
  const before = await card();
  assert.equal(before.scheduleRunId, 'r1');
  assert.deepEqual(states(before), ['attention', 'decision:attention', 'review:attention']);
  const keys = [before, ...before.workers].map(member => member.reviewKey).filter(Boolean);
  assert.equal(keys.length, 2);
  const { batch, count } = JSON.parse(await request('reviews/ack', { rootId: before.id, keys }));
  assert.equal(count, 2);
  assert.deepEqual(states(await card()), ['done', 'decision:attention', 'review:done']);
  assert.equal(JSON.parse(await request('reviews/undo', { batch })).count, 2);
  assert.deepEqual(states(await card()), states(before));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'store.json'))).taskMeta['claude:root'];
  assert.deepEqual([meta.origin, meta.scheduleRunId, meta.note, meta.reviewAck], ['agent-clef', 'r1', 'kept', undefined]);
});

test('a scheduled session that was cut off leaves "running" and keeps what the user decided', async t => {
  const dir = copyApp(t);
  const folder = path.join(dir, '.claude', 'projects', 'demo');
  fs.mkdirSync(folder, { recursive: true });
  const end = Date.now() - 60000;
  // The transcript stops in the middle of a command, as after a killed CLI.
  const write = (id, when) => {
    const file = path.join(folder, id + '.jsonl');
    fs.writeFileSync(file, [
      { type: 'user', cwd: dir, message: { content: 'PRIVATE' } },
      { type: 'assistant', cwd: dir, message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'PRIVATE' } }] } },
    ].map(r => JSON.stringify(r)).join('\n'));
    fs.utimesSync(file, new Date(when), new Date(when));
  };
  const runs = [];
  const add = (id, run, when = end - 500) => {
    write(id, when);
    if (run) runs.push({ id: 'r-' + id, jobId: 'j', due: end - 1000, claimed: end - 1000, sent: end - 900, end, taskId: 'claude:' + id,
      name: 'Name', agent: 'Claude', cwd: dir, root: dir + '/' + id, branch: 'main', zone: 'UTC', ...run });
  };
  add('plain');
  add('failed', { status: 'failed', reason: 'failed' });
  add('killed', { status: 'unknown', reason: 'disconnected' });
  add('restarted', { status: 'running', end: undefined });
  add('checked', { status: 'unknown', reason: 'disconnected', checked: end });
  add('stopped', { status: 'stopped', reason: 'user' });
  add('timeout', { status: 'stopped', reason: 'timeout' });
  add('expired', { status: 'stopped', reason: 'expired' });
  add('resumed', { status: 'stopped', reason: 'timeout' }, end + 5000);
  add('done', { status: 'done' });
  add('chosen', { status: 'failed', reason: 'failed' });
  add('continued', { status: 'failed', reason: 'failed' }, end + 5000);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  // The same for Codex, whose card comes from its database.
  runs.push({ ...runs[1], id: 'r-codex', taskId: 'codex:cut', agent: 'Codex', root: '/codex' });
  const rollout = path.join(dir, '.codex', 'cut.jsonl');
  fs.mkdirSync(path.dirname(rollout));
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date(end - 500).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  fs.utimesSync(rollout, new Date(end - 500), new Date(end - 500));
  execFileSync('python3', ['-c', `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute('create table threads(id,rollout_path,created_at,updated_at,source,cwd,title)')
for id in ('cut','open'): c.execute('insert into threads values(?,?,?,?,?,?,?)',(id,sys.argv[2],int(sys.argv[3])-9,int(sys.argv[3])-1,'cli','/tmp','t'))
c.commit()`, path.join(dir, '.codex', 'state_5.sqlite'), rollout, String(Math.floor(end / 1000))]);
  fs.writeFileSync(path.join(dir, 'data', 'schedules.json'), JSON.stringify({ schema: 1, jobs: [], runs, archives: [], high: 0 }));
  fs.writeFileSync(path.join(dir, 'data', 'store.json'), JSON.stringify({ taskMeta: { 'claude:chosen': { statusOverride: 'waiting' } } }));
  const { port } = await startServer(t, dir);
  const call = async (method, route, body) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/' + route, { method, body: body && JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  };
  const cards = async () => {
    const { text } = await call('GET', 'state');
    return Object.fromEntries(JSON.parse(text).tasks.map(task => [task.rawId, task]));
  };
  const shown = await cards();
  const look = task => [task.status, task.status === 'attention' ? task.actionType : null, task.externalActive];
  assert.deepEqual(Object.fromEntries(Object.entries(shown).map(([id, task]) => [id, look(task)])), {
    plain: ['running', null, true],
    failed: ['attention', 'blocked', false],
    killed: ['attention', 'blocked', false],
    restarted: ['attention', 'blocked', false],
    checked: ['done', null, false],
    stopped: ['done', null, false],
    timeout: ['attention', 'blocked', false],
    expired: ['attention', 'blocked', false],
    resumed: ['running', null, true],
    done: ['attention', 'review', false],
    chosen: ['waiting', null, false],
    continued: ['running', null, true],
    open: ['running', null, true],
    cut: ['attention', 'blocked', false],
  });
  // The card says why its schedule was cut off. A stop by the user needs no explanation.
  assert.deepEqual(['timeout', 'expired', 'stopped', 'failed', 'resumed'].map(id => shown[id].scheduleReason ?? null),
    ['timeout', 'expired', null, null, null]);
  assert.ok(shown.done.reviewKey);
  assert.equal(shown.failed.reviewKey, undefined);
  assert.doesNotMatch(JSON.stringify(shown.failed), /PRIVATE/);
  // The card stays acknowledged although the transcript still looks unfinished.
  for (const id of ['failed', 'restarted', 'timeout', 'expired']) {
    await call('PATCH', 'tasks/' + encodeURIComponent('claude:' + id), { acknowledgedAt: shown[id].updatedAt, statusOverride: null });
    assert.equal((await cards())[id].status, 'done', id);
  }
  // New activity in a terminal wins again.
  write('failed', Date.now());
  assert.equal((await cards()).failed.status, 'running');
  // Without a CLI the follow-up cannot run, but it is no longer refused as active elsewhere.
  const refused = await call('POST', 'tasks/claude%3Acontinued/prompt', { prompt: 'x' });
  assert.equal(JSON.parse(refused.text).code, 'external_active');
  const accepted = await call('POST', 'tasks/claude%3Akilled/prompt', { prompt: 'x' });
  assert.equal(accepted.status, 202, accepted.text);
});

test('bulk acknowledgements outlive process-local run details but never suppress a different state', async () => {
  const { markResults } = await import('../src/review-batch.mjs');
  const result = { id: 'claude:one', status: 'attention', actionType: 'review', updatedAt: 1000, summary: 'report' };
  const live = { ...result, liveRun: { status: 'done', endedAt: 1001 } };
  markResults([live], { taskMeta: {} });
  const store = { taskMeta: { [live.id]: { reviewAck: { batch: 'first', key: live.reviewKey } } } };
  const restarted = { ...result };
  markResults([restarted], store);
  assert.equal(restarted.status, 'done');
  for (const patch of [{ actionType: 'decision' }, { actionType: 'blocked' }, { actionType: 'unreadable' },
    { status: 'waiting' }, { status: 'running' }, { status: 'unknown' }, { liveRun: { approval: {} } }]) {
    const task = { ...result, ...patch };
    markResults([task], store);
    assert.equal(task.status, patch.status || 'attention');
    assert.equal(task.reviewKey, undefined);
  }
});

test('a conversation is read by task ID only, and a failed read is not an empty one', { skip: process.getuid?.() === 0 }, async t => {
  const dir = copyApp(t);
  const folder = path.join(dir, '.claude', 'projects', 'demo');
  fs.mkdirSync(folder, { recursive: true });
  const long = '첫 줄\n\n  둘째 줄 ' + '가'.repeat(400);
  const lines = [
    { type: 'user', message: { content: '질문' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: long }] } },
  ].map(r => JSON.stringify(r)).join('\n');
  for (const id of ['plain', 'planned']) fs.writeFileSync(path.join(folder, id + '.jsonl'), lines);
  fs.writeFileSync(path.join(folder, 'quiet.jsonl'), JSON.stringify({ type: 'custom-title', customTitle: 'Quiet' }));
  fs.writeFileSync(path.join(dir, 'secret.jsonl'), lines);
  fs.mkdirSync(path.join(dir, 'data'));
  const store = path.join(dir, 'data', 'store.json');
  fs.writeFileSync(store, JSON.stringify({ taskMeta: { 'claude:planned': { origin: 'agent-clef', scheduleRunId: 'r1' } } }));
  const { port } = await startServer(t, dir);
  const request = async (id, query = '') => {
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks/${encodeURIComponent(id)}/conversation${query}`);
    return { status: res.status, ...(await res.json()) };
  };
  const state = async () => (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  const listed = await state();
  assert.ok(listed.tasks.find(x => x.id === 'claude:plain').recentTurns[1].text.length <= 280, 'the list stays short');

  for (const id of ['claude:plain', 'claude:planned']) {
    const { status, turns } = await request(id);
    assert.equal(status, 200);
    assert.deepEqual(turns.map(x => [x.role, x.text]), [['user', '질문'], ['assistant', long]], id);
  }
  assert.deepEqual(await request('claude:quiet'), { status: 200, turns: [], partial: false });
  for (const id of ['claude:none', '../secret', 'claude:../../../secret']) {
    assert.equal((await request(id, '?file=' + encodeURIComponent(path.join(dir, 'secret.jsonl')))).status, 404, id);
  }

  fs.chmodSync(path.join(folder, 'plain.jsonl'), 0o000);
  const denied = await request('claude:plain');
  assert.deepEqual([denied.status, denied.code, denied.turns], [500, 'unreadable', undefined]);
  fs.rmSync(path.join(folder, 'planned.jsonl'));
  assert.equal((await request('claude:planned')).status, 500, 'a deleted record is not an empty conversation');

  // With damaged metadata the dashboard hides content, because any session may be a scheduled one.
  fs.writeFileSync(store, '{bad');
  fs.writeFileSync(store + '.bak', '{bad');
  fs.chmodSync(store, 0o000);
  assert.equal((await state()).settings.readOnly, true);
  assert.equal((await request('claude:quiet')).status, 503);
  fs.chmodSync(store, 0o600);
});

test('a stopped server drops kept connections, finishes a running save and hands the page to the next server', { timeout: 30000 }, async (t) => {
  const dir = copyApp(t);
  const { child, port } = await startServer(t, dir);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const open = (options) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, agent, ...options }, resolve).on('error', reject);
  });
  const text = async (res) => { let all = ''; for await (const d of res.setEncoding('utf8')) all += d; return all; };

  const stream = await open({ path: '/api/stream' });
  stream.on('error', () => {}).resume();
  const stalled = await open({ path: '/api/stream' }); // a page that stopped reading
  stalled.on('error', () => {});
  await text(await open({ path: '/api/state' })); // leaves an idle connection

  // The save has reached the server, but half of its body is still on the way.
  const body = JSON.stringify({ name: '종료 중 저장', color: '#123456' });
  const save = http.request({ host: '127.0.0.1', port, agent, path: '/api/epics', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } });
  const answered = once(save, 'response');
  save.write(body.slice(0, 5));
  await sleep(200);

  const exited = once(child, 'exit');
  const cut = new Promise((resolve) => stream.once('close', resolve)); // once() would reject on the abort
  child.kill('SIGTERM');
  await cut;
  assert.equal(child.exitCode, null, 'the running save keeps the server until it is answered');
  await assert.rejects(open({ path: '/api/stream' }), 'the old server takes no new stream');
  save.end(body.slice(5));
  save.socket.write(`GET /api/stream HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`); // on the same connection
  const [saved] = await answered;
  assert.equal(saved.statusCode, 201);
  assert.equal(saved.headers.connection, 'close');
  await text(saved);
  const late = await Promise.race([exited, sleep(3000, 'late', { ref: false })]);
  assert.notEqual(late, 'late', 'the server ends without waiting for the keep-alive timeout');
  assert.deepEqual(late, [0, null]);

  const next = await startServer(t, dir, { reuse: port });
  const again = await open({ path: '/api/stream' });
  again.on('error', () => {}).setEncoding('utf8');
  let seen = '';
  again.on('data', (d) => { seen += d; });
  const change = await fetch(`http://127.0.0.1:${next.port}/api/settings`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notifyMacOS: false }),
  });
  assert.equal(change.status, 200);
  for (let i = 0; i < 40 && !seen.includes('"notifyMacOS":false'); i++) await sleep(50);
  assert.match(seen, /"notifyMacOS":false/, 'the page follows changes of the next server');
  assert.match(seen, /종료 중 저장/, 'the save made during the stop is kept');
});

// Sends the start of a save; finish() sends the rest and returns the whole answer.
async function halfSave(port, name) {
  const body = Buffer.from(JSON.stringify({ name }));
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  let reply = '';
  socket.setEncoding('utf8').on('data', (d) => { reply += d; }).on('error', () => {});
  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.write(`POST /api/epics HTTP/1.1\r\nHost: localhost:${port}\r\nContent-Length: ${body.length}\r\n\r\n`);
  let sent = 0;
  const send = (count) => { socket.write(body.subarray(sent, sent += count)); };
  send(5);
  await sleep(200);
  return { send, closed, finish: async () => { send(body.length); await closed; return reply; } };
}
const savedNames = (dir) => {
  const file = path.join(dir, 'data', 'store.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')).epics || []).map((e) => e.name) : [];
};

test('a stop signal repeated at once does not cut the stop short, a later one does', { timeout: 30000 }, async (t) => {
  for (const [first, second] of [['SIGINT', 'SIGINT'], ['SIGTERM', 'SIGTERM'], ['SIGINT', 'SIGTERM']]) {
    const dir = copyApp(t);
    const { child, port } = await startServer(t, dir);
    const save = await halfSave(port, '중복 신호');
    const exited = once(child, 'exit');
    child.kill(first);
    await sleep(100); // npm passes the signal of the terminal on
    child.kill(second);
    await sleep(100);
    assert.match(await save.finish(), /^HTTP\/1\.1 201 /, `${first} ${second}`);
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(savedNames(dir), ['중복 신호']);
    assert.equal(fs.existsSync(path.join(dir, 'data', 'schedules.lock')), false);
  }

  const { child, port } = await startServer(t, copyApp(t));
  await halfSave(port, '기다리는 저장');
  const exited = once(child, 'exit');
  child.kill('SIGINT');
  await sleep(1500);
  assert.equal(child.exitCode ?? child.signalCode, null);
  child.kill('SIGINT');
  const end = await Promise.race([exited, sleep(2000, 'late', { ref: false })]);
  assert.deepEqual(end, [null, 'SIGINT']);
});

test('stalled clients cannot hold a stopping server, but a body that still arrives is saved', { timeout: 40000 }, async (t) => {
  const dir = copyApp(t);
  fs.writeFileSync(path.join(dir, 'public', 'big.txt'), Buffer.alloc(64 * 1024 * 1024)); // more than the buffers hold
  const { child, port } = await startServer(t, dir);
  const stalled = await halfSave(port, '멈춘 저장');
  const slow = await halfSave(port, '느린 저장');
  const unread = net.connect(port, '127.0.0.1'); // asks for the file and reads nothing
  t.after(() => unread.destroy());
  await once(unread, 'connect');
  unread.on('error', () => {}).pause();
  unread.write(`GET /big.txt HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`);
  await sleep(300);

  const exited = once(child, 'exit');
  const begin = Date.now();
  child.kill('SIGTERM');
  const cut = stalled.closed.then(() => Date.now() - begin);
  for (let i = 0; i < 7; i++) {
    await sleep(1000);
    slow.send(1);
  }
  const waited = await Promise.race([cut, sleep(0, 'held')]);
  assert.ok(waited > 4000 && waited < 7000, `the stalled save was cut after ${waited} ms`);
  assert.match(await slow.finish(), /^HTTP\/1\.1 201 /);
  const end = await Promise.race([exited, sleep(12000, 'late', { ref: false })]);
  assert.deepEqual(end, [0, null]);
  assert.deepEqual(savedNames(dir), ['느린 저장']);
});

test('a repeated signal that waited while the server was busy is not taken for a later one', { timeout: 30000 }, async (t) => {
  const dir = copyApp(t);
  const { child, port } = await startServer(t, dir, { preload: `process.once('SIGINT', () => setImmediate(() => {
    const until = Date.now() + 1800;
    while (Date.now() < until);
  }));` });
  const save = await halfSave(port, '바쁜 서버');
  const exited = once(child, 'exit');
  child.kill('SIGINT');
  await sleep(100);
  child.kill('SIGINT');
  await sleep(2400);
  assert.equal(child.exitCode ?? child.signalCode, null, 'the save keeps the server');
  assert.match(await save.finish(), /^HTTP\/1\.1 201 /);
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(savedNames(dir), ['바쁜 서버']);
});

test('a large answer that is still being read is finished by a stopping server', { timeout: 60000 }, async (t) => {
  const dir = copyApp(t);
  const name = 'x'.repeat(24 * 1024 * 1024);
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'store.json'), JSON.stringify({ epics: [{ id: 'e', name }] }));
  // Node 18 does not close such a connection in server.close(); later versions do.
  const { child, port } = await startServer(t, dir, { preload: "require('http').Server.prototype.closeIdleConnections = () => {};" });
  const res = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/state', agent: false }, resolve).on('error', reject);
  });
  const chunks = [];
  let failure;
  res.on('error', (err) => { failure = err; });
  const exited = once(child, 'exit');
  const begin = Date.now();
  child.kill('SIGTERM');
  while (!res.readableEnded && !failure) {
    const chunk = res.read();
    if (chunk) chunks.push(chunk);
    await sleep(20);
  }
  assert.equal(failure, undefined, `cut after ${Date.now() - begin} ms`);
  assert.equal(JSON.parse(Buffer.concat(chunks)).epics[0].name.length, name.length);
  assert.deepEqual(await exited, [0, null]);
});

test('a request still being worked on is answered, however long the work takes', { timeout: 30000 }, async (t) => {
  const dir = copyApp(t);
  // Holds the answer back for longer than the limit for stalled connections.
  const { child, port } = await startServer(t, dir, { preload: `const { ServerResponse } = require('http');
    const { writeHead } = ServerResponse.prototype;
    const end = ServerResponse.prototype.end;
    ServerResponse.prototype.writeHead = function (...args) {
      if (this.req.url !== '/api/epics') return writeHead.apply(this, args);
      this.late = args;
      return this;
    };
    ServerResponse.prototype.end = function (...args) {
      if (!this.late) return end.apply(this, args);
      setTimeout(() => { writeHead.apply(this, this.late); this.late = null; end.apply(this, args); }, 6500);
      return this;
    };` });
  const save = await halfSave(port, '오래 걸리는 처리');
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await sleep(100);
  assert.match(await save.finish(), /^HTTP\/1\.1 201 /);
  assert.deepEqual(await exited, [0, null]);
});

test('a later signal ends a server that hangs while it stops', { timeout: 30000 }, async (t) => {
  const { child, port } = await startServer(t, copyApp(t), { preload:
    "process.once('SIGINT', () => setTimeout(() => { console.log('hangs'); while (true); }, 1600));" });
  await halfSave(port, '기다리는 저장');
  const exited = once(child, 'exit');
  child.kill('SIGINT');
  await sleep(2600);
  assert.equal(child.exitCode ?? child.signalCode, null);
  child.kill('SIGINT');
  const end = await Promise.race([exited, sleep(3000, 'late', { ref: false })]);
  assert.deepEqual(end, [null, 'SIGINT']);
});
