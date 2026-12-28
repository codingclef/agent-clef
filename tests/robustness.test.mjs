import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of ['src', 'public', 'package.json']) {
    fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  }
  return dir;
}

async function startServer(t, dir) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');

  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: dir,
    env: { HOME: dir, PORT: String(port), PATH: '/usr/bin:/bin' },
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  servers.set(dir, child);
  for (let i = 0; i < 100 && !output.includes('running at') && child.exitCode == null; i++) await sleep(50);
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
