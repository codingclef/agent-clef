// Codex lets one process at a time write to a conversation. A follow-up to one that is open
// elsewhere is held back with the reason, instead of failing after the prompt box was emptied.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { codexThreadHolders } from '../src/adapters/codex.mjs';
import { openPage } from './helpers/page.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const servers = new Map(); // app copy -> child
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-lock 한글-'));
  // One hook: a server that still writes would make the removal fail and then outlive the test.
  t.after(async () => {
    const child = servers.get(dir);
    if (child && child.exitCode == null && !child.signalCode) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

test('only a process that has the lock file open counts as a holder',
  { skip: spawnSync('lsof', ['-v']).error && 'lsof is not installed' }, async (t) => {
    const homeDir = tempDir(t);
    assert.deepEqual(await codexThreadHolders('a', { homeDir }), [], 'no lock file');
    fs.mkdirSync(path.join(homeDir, 'thread-writer-locks'));
    const file = path.join(homeDir, 'thread-writer-locks', 'a.lock');
    fs.writeFileSync(file, '');
    assert.deepEqual(await codexThreadHolders('a', { homeDir }), [], 'a leftover file');
    const fd = fs.openSync(file, 'r+');
    try { assert.deepEqual(await codexThreadHolders('a', { homeDir }), [process.pid]); } finally { fs.closeSync(fd); }
    assert.deepEqual(await codexThreadHolders('../a', { homeDir }), []);
  });

// Answers as a resident CLI, and notes its pid as the holder like a real lock would show.
const FAKE_CODEX = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--listen stdio://'); process.exit(); }
if (args[0] === 'exec') { fs.appendFileSync(path.join(__dirname, 'exec.log'), args.join(' ') + '\\n'); process.exit(); }
const out = (m) => console.log(JSON.stringify(m));
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') out({ id, result: {} });
  if (method === 'thread/start') {
    fs.writeFileSync(path.join(__dirname, 'holder'), String(process.pid));
    out({ id, result: { thread: { id: 'mine' } } });
  }
  if (method === 'turn/start') {
    fs.appendFileSync(path.join(__dirname, 'turns.log'), 'turn\\n');
    out({ id, result: { turn: { id: 't' } } });
    out({ method: 'turn/completed', params: { threadId: 'mine', turn: { id: 't', status: 'completed' } } });
  }
});`;

async function serve(t, { lsof = true, delay = 0 } = {}) {
  const dir = tempDir(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(bin, 'codex'), FAKE_CODEX, { mode: 0o755 });
  // Stands in for lsof, which not every test machine has.
  fs.writeFileSync(path.join(bin, 'lsof'), lsof ? `#!/bin/sh\ntrap '' TERM\nsleep ${delay}\ncat '${bin}/holder' 2>/dev/null` : '#!/bin/sh\nexit 1', { mode: 0o755 });
  const codex = path.join(dir, '.codex');
  fs.mkdirSync(path.join(codex, 'thread-writer-locks'), { recursive: true });
  const at = Date.now() - 60000;
  const rows = ['app', 'mine'].map((id) => {
    const file = path.join(codex, `${id}.jsonl`);
    fs.writeFileSync(file, [['task_started', { turn_id: 'a' }], ['user_message', { message: 'q' }], ['agent_message', { message: 'ok' }],
      ['task_complete', { turn_id: 'a' }]].map(([type, more]) => JSON.stringify({ timestamp: new Date(at).toISOString(),
      type: 'event_msg', payload: { type, ...more } }) + '\n').join(''));
    fs.writeFileSync(path.join(codex, 'thread-writer-locks', `${id}.lock`), '');
    return [id, file, Math.floor(at / 1000), Math.floor(at / 1000), dir, id];
  });
  execFileSync('python3', ['-c', `import json,sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute('create table threads (id text, rollout_path text, created_at int, updated_at int, cwd text, title text)')
c.executemany('insert into threads values (?,?,?,?,?,?)', json.loads(sys.argv[2])); c.commit()`, path.join(codex, 'state_5.sqlite'), JSON.stringify(rows)]);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: `${bin}:${process.env.PATH}`, AGENTCLEF_NOTIFY: 'off' } });
  servers.set(dir, child);
  const url = `http://127.0.0.1:${port}`;
  for (const end = Date.now() + 60_000; ;) { // a busy computer takes seconds to start
    try { await fetch(url + '/logo.svg'); break; } catch (err) { if (Date.now() > end || child.exitCode != null || child.signalCode) throw err; await sleep(50); }
  }
  const post = async (target, body) => {
    const res = await fetch(url + target, { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, code: (await res.json()).code };
  };
  const lines = (name) => (fs.existsSync(path.join(bin, name)) ? fs.readFileSync(path.join(bin, name), 'utf8').split('\n').filter(Boolean) : []);
  const until = async (check) => {
    for (let i = 0; i < 100; i++) { if (await check()) return; await sleep(50); }
    assert.fail('timed out');
  };
  return { dir, post, lines, until,
    hold: (pid) => fs.writeFileSync(path.join(bin, 'holder'), pid ? String(pid) : ''),
    prompt: (id, extra) => post(`/api/tasks/codex%3A${id}/prompt`, { prompt: 'next', ...extra }),
    task: async (id) => (await (await fetch(url + '/api/state')).json()).tasks.find((x) => x.rawId === id) };
}

test('a conversation held elsewhere is refused, even with force, and is sent once released', async (t) => {
  const s = await serve(t);
  s.hold(process.pid);
  assert.deepEqual(await s.prompt('app'), { status: 409, code: 'codex_locked' });
  assert.deepEqual(await s.prompt('app', { force: true }), { status: 409, code: 'codex_locked' });
  assert.deepEqual(s.lines('exec.log'), []);
  s.hold(null);
  assert.equal((await s.prompt('app')).status, 202);
  await s.until(() => s.lines('exec.log').length === 1);
});

test('the dashboard is not locked out by its own Codex process', async (t) => {
  const s = await serve(t);
  assert.equal((await s.post('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'x' })).status, 202);
  await s.until(async () => (await s.task('mine'))?.liveRun?.status === 'done');
  assert.ok(Number(s.lines('holder')[0]) > 0, 'its own process holds the lock');
  assert.equal((await s.prompt('mine')).status, 202);
  await s.until(() => s.lines('turns.log').length === 2);
});

test('without lsof, the prompt is sent as before', async (t) => {
  const s = await serve(t, { lsof: false });
  assert.equal((await s.prompt('app')).status, 202);
});

test('a holder that takes seconds to find on a busy computer is still found', async (t) => {
  const s = await serve(t, { delay: 4 });
  s.hold(process.pid);
  assert.deepEqual(await s.prompt('app'), { status: 409, code: 'codex_locked' });
});

test('a check that does not finish in time holds the prompt until the user sends it anyway', async (t) => {
  const s = await serve(t, { delay: 30 });
  assert.equal((await s.post('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'x' })).status, 202);
  await s.until(async () => (await s.task('mine'))?.liveRun?.status === 'done');
  const started = Date.now();
  const [app, mine] = await Promise.all([s.prompt('app', { force: true }), s.prompt('mine')]);
  assert.ok(Date.now() - started < 20000, 'an lsof that ignores being stopped does not prolong the wait');
  assert.deepEqual(app, { status: 409, code: 'codex_unchecked' });
  assert.equal(mine.status, 202, 'its own process holds this one, so nobody else can');
  await s.until(() => s.lines('turns.log').length === 2);
  assert.deepEqual(s.lines('exec.log'), []);
  assert.equal((await s.prompt('app', { skipLockCheck: true })).status, 202);
  await s.until(() => s.lines('exec.log').length === 1);
});

test('the notice for a check that timed out can retry, send anyway, or close', async (t) => {
  const send = 'POST /api/tasks/codex%3Aa/prompt';
  const failure = (code) => Object.assign(new Error(code), { code });
  const page = await openPage(t, { routes: { [send]: failure('codex_unchecked') }, snapshot: { tasks: [{ id: 'codex:a', rawId: 'a',
    agent: 'Codex', title: 'T', cwd: '/w', repo: 'r', branch: 'main', status: 'attention', actionType: 'review', createdAt: 1,
    updatedAt: 2, logTail: [], recentMessages: [] }], epics: [], knownRepos: [], adapters: {}, system: null, setup: { missing: [] }, settings: {} } });
  const note = '#drawer-locked-checked';
  const visible = () => ['#drawer-locked', '#btn-unchecked-send', '#drawer-external', '#btn-send-prompt'].map((x) => page.isVisible(x));
  const last = () => { const { body } = page.sent('POST', '/prompt').at(-1); const b = typeof body === 'string' ? JSON.parse(body) : body;
    return [Boolean(b.force), Boolean(b.skipLockCheck)]; };
  await page.click('[data-task-id="codex:a"]');
  await page.type('#drawer-prompt-input', 'go on');
  await page.click('#btn-send-prompt');
  assert.deepEqual(visible(), [true, true, false, false]);
  assert.match(page.text('#drawer-locked-title'), /확인하지 못했습니다/);
  assert.equal(page.isVisible(note), false);
  await page.click('#btn-locked-retry');
  assert.deepEqual(last(), [false, false], 'a retry checks again');
  assert.match(page.text(note), /^확인하지 못함 · \d\d:\d\d:\d\d$/);
  await page.choose('#lang-select', 'en');
  assert.match(page.text('#drawer-locked-title'), /Could not check/);
  assert.match(page.text(note), /^Not checked · /);
  await page.choose('#lang-select', 'ko');

  page.routes[send] = failure('codex_locked');
  await page.click('#btn-locked-retry');
  assert.deepEqual(visible(), [true, false, false, false], 'a known lock cannot be sent past');
  assert.match(page.text('#drawer-locked-title'), /열어 두고 있습니다/);
  assert.equal(page.isVisible(note), false, 'the reason changed');

  page.routes[send] = failure('codex_unchecked');
  await page.click('#btn-locked-retry');
  let answer;
  page.routes[send] = () => new Promise((_, reject) => { answer = () => reject(failure('external_active')); });
  page.$('#btn-unchecked-send').focus();
  await page.click('#btn-unchecked-send');
  assert.deepEqual(last(), [false, true]);
  assert.deepEqual(['#btn-unchecked-send', '#btn-locked-retry'].map((x) => [page.text(x), page.$(x).disabled]),
    [['전송 중...', true], ['다시 시도', true]]);
  answer();
  await sleep(20);
  assert.deepEqual(visible(), [false, false, true, false]);
  assert.equal(page.$('body').ownerDocument.activeElement.id, 'btn-external-cancel', 'the keyboard focus moves to the new notice');
  page.routes[send] = failure('codex_unchecked');
  await page.click('#btn-external-send');
  assert.deepEqual(last(), [true, true], 'both choices are kept');
  await page.click('#btn-locked-close');
  assert.deepEqual(visible(), [false, false, false, true]);
  assert.equal(page.$('#drawer-prompt-input').value, 'go on');
  await page.click('#btn-send-prompt');
  assert.deepEqual(last(), [false, false], 'closing forgets the choices');
  page.routes[send] = {};
  await page.click('#btn-unchecked-send');
  assert.deepEqual(visible(), [false, false, false, true]);
  assert.equal(page.$('#drawer-prompt-input').value, '');
});

test('the notice keeps the text, offers no way to force, and sends on a retry after release', async (t) => {
  const id = 'codex:a';
  const send = 'POST /api/tasks/codex%3Aa/prompt';
  const task = (over) => ({ id, rawId: 'a', agent: 'Codex', title: 'T', cwd: '/w', repo: 'r', branch: 'main', status: 'attention',
    actionType: 'review', createdAt: 1, updatedAt: 2, logTail: [], recentMessages: [], ...over });
  const locked = Object.assign(new Error('locked'), { code: 'codex_locked' });
  const page = await openPage(t, { routes: { [send]: locked }, snapshot: { tasks: [task(), task({ id: 'codex:b', rawId: 'b' })],
    epics: [], knownRepos: [], adapters: {}, system: null, setup: { missing: [] }, settings: {} } });
  await page.click(`[data-task-id="${id}"]`);
  await page.type('#drawer-prompt-input', 'go on');
  await page.click('#btn-send-prompt');
  const shown = () => ['#drawer-locked', '#drawer-external', '#btn-send-prompt'].map((x) => page.isVisible(x));
  assert.deepEqual(shown(), [true, false, false]);
  assert.equal(page.$('#drawer-prompt-input').value, 'go on');
  await page.push(page.snapshot);
  assert.deepEqual(shown(), [true, false, false], 'a live update keeps the notice');

  const retry = () => { const b = page.$('#btn-locked-retry'); return [b.textContent, b.disabled]; };
  assert.equal(page.isVisible('#drawer-locked-checked'), false, 'the first refusal has nothing to compare with');
  let answer;
  page.routes[send] = () => new Promise((_, reject) => { answer = () => reject(locked); });
  await page.click('#btn-locked-retry');
  assert.deepEqual(retry(), ['확인 중...', true]);
  await page.push(page.snapshot);
  assert.deepEqual(retry(), ['확인 중...', true], 'a live update does not enable it again');
  answer();
  await sleep(20);
  assert.deepEqual(retry(), ['다시 시도', false]);
  assert.match(page.text('#drawer-locked-checked'), /^아직 열려 있습니다 · \d\d:\d\d:\d\d 확인$/);
  assert.equal(page.isVisible('#drawer-locked-checked'), true);
  const nodes = () => ['#btn-locked-retry', '#drawer-locked-checked'].map((x) => page.$(x).childNodes[0]);
  const before = nodes();
  await page.push(page.snapshot);
  nodes().forEach((node, i) => assert.ok(node === before[i], 'a live update does not rewrite the alert'));
  await page.choose('#lang-select', 'en');
  assert.match(page.text('#drawer-locked-checked'), /^Still open · checked \d\d:/);
  assert.equal(retry()[0], 'Try Again');
  await page.choose('#lang-select', 'ko');
  page.routes[send] = locked;

  await page.click('#btn-locked-close');
  assert.deepEqual(shown(), [false, false, true]);
  await page.click('#btn-send-prompt');
  assert.equal(page.isVisible('#drawer-locked-checked'), false, 'closing forgets the earlier result');
  page.routes[send] = Object.assign(new Error('busy'), { code: 'external_active' });
  await page.click('#btn-locked-retry');
  assert.deepEqual(shown(), [false, true, false], 'the notice follows the current reason');
  page.routes[send] = locked;
  await page.click('#btn-external-send');
  assert.deepEqual(shown(), [true, false, false]);

  page.routes[send] = new Error('folder missing');
  await page.click('#btn-locked-retry');
  assert.deepEqual(shown(), [false, false, true], 'another failure does not leave the old reason behind');
  assert.match(page.text('body'), /folder missing/);
  assert.equal(page.$('#drawer-prompt-input').value, 'go on');
  page.routes[send] = locked;
  await page.click('#btn-send-prompt');

  page.routes[send] = () => new Promise((resolve) => { answer = () => resolve({}); });
  await page.click('#btn-locked-retry');
  await page.type('#drawer-prompt-input', 'next one');
  answer();
  await sleep(20);
  assert.equal(page.$('#drawer-prompt-input').value, 'next one', 'text typed while sending is kept');
  await page.type('#drawer-prompt-input', 'go on');
  page.routes[send] = locked;
  await page.push(page.snapshot);
  await page.click('#btn-send-prompt');

  page.routes[send] = {};
  await page.click('#btn-locked-retry');
  assert.deepEqual(shown(), [false, false, true]);
  assert.equal(page.$('#drawer-prompt-input').value, '');
  assert.deepEqual(page.sent('POST', '/prompt').map((r) => (r.body.force ?? JSON.parse(r.body).force)), [false, false, false, false, true, false, false, false, false, false]);
});
