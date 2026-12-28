import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shutdown, startFollowUp, startNewTask, stopFollowUp } from '../src/runner.mjs';

// Records how it was started. As an app-server it answers just enough to finish a turn.
const FAKE_CODEX = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('stdio://'); process.exit(0); }
const note = line => fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(line) + '\\n');
note({ pid: process.pid, args, cwd: process.cwd() });
const send = msg => console.log(JSON.stringify(msg));
if (args[0] === 'exec') {
  if (process.env.FAKE_CODEX_OLD && args.includes('--ignore-rules')) {
    console.error("error: unexpected argument '--ignore-rules' found");
    process.exit(2);
  }
  process.stdin.resume().on('end', () => {
    send({ type: 'thread.started', thread_id: 't1' });
    send({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } });
  });
} else {
  let thread;
  process.on('SIGTERM', () => { note({ pid: process.pid, ended: true }); process.exit(0); });
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: {} });
    if (method === 'thread/start' || method === 'thread/resume') send({ id, result: { thread: { id: thread = params.threadId || 't1' } } });
    if (method === 'turn/start') {
      send({ id, result: { turn: { id: 'u1' } } });
      send({ method: 'turn/completed', params: { threadId: thread, turn: { id: 'u1', status: 'completed' } } });
    }
  });
}
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-codex-readonly-'));
const log = path.join(dir, 'log');
fs.writeFileSync(path.join(dir, 'codex'), FAKE_CODEX, { mode: 0o755 });
process.env.PATH = dir + path.delimiter + process.env.PATH;
process.env.FAKE_CODEX_LOG = log;

test.beforeEach(() => fs.writeFileSync(log, ''));
test.afterEach(() => { delete process.env.FAKE_CODEX_OLD; });
test.after(async () => {
  await shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
});

const notes = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const starts = () => notes().filter(n => n.args).map(n => n.args);
const completed = begin => new Promise((resolve, reject) => {
  Promise.resolve(begin(resolve)).catch(reject);
});
const create = permissionMode => completed(onComplete =>
  startNewTask({ agent: 'Codex', cwd: dir, prompt: 'x', permissionMode }, { onComplete }));
const followUp = (id, permissionMode, owned = true) => completed(onComplete =>
  startFollowUp({ id: 'codex:' + id, rawId: id, agent: 'Codex', cwd: dir }, 'x', { permissionMode, owned, onComplete }));

function assertConfined(args) {
  assert.equal(args[0], 'exec');
  assert.ok(args.includes('--ignore-rules'), args.join(' '));
  assert.ok(args.includes('sandbox_mode="read-only"'), args.join(' '));
}

test('a space at the end of a folder name picks that folder, and stray spaces are still forgiven', async () => {
  const plain = path.join(dir, 'proj');
  const spaced = plain + ' ';
  const run = cwd => completed(onComplete =>
    startNewTask({ agent: 'Codex', cwd, prompt: 'x', permissionMode: 'readonly' }, { onComplete }));
  fs.mkdirSync(plain);
  await run(spaced);
  fs.writeFileSync(spaced, ''); // a file of that name is not the folder meant
  await run(spaced);
  fs.rmSync(spaced);
  fs.mkdirSync(spaced);
  await run(spaced);
  await run(`  ${plain}  `);
  assert.deepEqual(notes().filter(n => n.args).map(n => path.basename(n.cwd)), ['proj', 'proj', 'proj ', 'proj']);
  await assert.rejects(run('  '), { statusCode: 400 });
  for (const odd of [{ toString: 1 }, [plain], 1, null]) await assert.rejects(run(odd), { statusCode: 400 });

  // A chosen folder that is gone does not become its neighbour.
  fs.rmdirSync(spaced);
  await assert.rejects(startNewTask({ agent: 'Codex', cwd: spaced, exactCwd: true, prompt: 'x' }), { statusCode: 400 });
});

test('a folder that vanishes during the check or cannot be entered is refused before anything starts', async t => {
  const start = cwd => startNewTask({ agent: 'Codex', cwd, prompt: 'x', permissionMode: 'readonly' });
  const follow = async cwd => startFollowUp({ id: 'codex:gone', rawId: 'gone', agent: 'Codex', cwd }, 'x', { permissionMode: 'readonly' });
  const real = { statSync: fs.statSync, realpathSync: fs.realpathSync };
  const restore = () => Object.assign(fs, real);
  t.after(restore);
  const gone = path.join(dir, 'gone');
  // It disappears right before the given call looks at it.
  for (const [name, run, statusCode] of [['statSync', start, 400], ['statSync', follow, 409],
    ['realpathSync', start, 409], ['realpathSync', follow, 409]]) {
    fs.mkdirSync(gone);
    fs[name] = Object.assign((p, ...rest) => {
      if (p === gone) fs.rmSync(gone, { recursive: true, force: true });
      return real[name](p, ...rest);
    }, real[name]);
    await assert.rejects(run(gone), { statusCode }, `${name} ${statusCode}`);
    restore();
    assert.equal(fs.existsSync(gone), false);
  }

  if (process.getuid?.() === 0) return; // root may enter every folder
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked, { mode: 0o000 });
  t.after(() => fs.chmodSync(locked, 0o700));
  await assert.rejects(start(locked), { statusCode: 400 });
  await assert.rejects(follow(locked), { statusCode: 409 });
  assert.equal(starts().length, 0);
});

test('read-only Codex tasks and follow-ups ignore saved allow rules', async () => {
  assert.equal((await create('readonly')).status, 'done');
  assert.equal((await followUp('own', 'readonly')).status, 'done');
  assert.equal((await followUp('external', 'readonly', false)).status, 'done');
  assert.equal(starts().length, 3);
  starts().forEach(assertConfined);
  assert.deepEqual(starts().map(args => args[1] === 'resume'), [false, true, true]);
});

test('other Codex permissions keep the rules and the resident process', async () => {
  assert.equal((await followUp('kept', 'default')).status, 'done');
  assert.equal((await followUp('kept', 'default')).status, 'done');
  await followUp('auto', 'workspace_auto');
  await followUp('outside', 'default', false);
  assert.deepEqual(starts().map(args => args[0]), ['app-server', 'app-server', 'exec']);
  assert.ok(starts().every(args => !args.includes('--ignore-rules')));
});

test('a read-only follow-up first ends the resident process of the same session', async () => {
  assert.equal((await followUp('switch', 'default')).status, 'done');
  assert.equal((await followUp('switch', 'readonly')).status, 'done');
  const [resident, ended, confined] = notes();
  assert.equal(resident.args[0], 'app-server');
  assert.deepEqual(ended, { pid: resident.pid, ended: true });
  assertConfined(confined.args);
  assert.equal((await followUp('switch', 'default')).status, 'done');
  assert.equal(starts().at(-1)[0], 'app-server');
});

test('a Codex without --ignore-rules fails instead of running unprotected', async () => {
  process.env.FAKE_CODEX_OLD = '1';
  const run = await create('readonly');
  assert.equal(run.status, 'error');
  assert.ok(run.logs.some(line => line.includes('--ignore-rules')), run.logs.join('\n'));
  assert.equal(starts().length, 1);
});

test('a scheduled read-only run keeps its own restricted process', async () => {
  const schedule = { id: 'run-1', beforeSend() {},
    policy: { bin: path.join(dir, 'codex'), args: ['app-server', 'scheduled'], env: process.env } };
  const run = completed(async onComplete => {
    await startNewTask({ agent: 'Codex', cwd: dir, prompt: 'x', permissionMode: 'readonly' }, { onComplete, schedule });
    for (let i = 0; i < 100 && !starts().length; i++) await new Promise(resolve => setTimeout(resolve, 50));
    stopFollowUp('new:run-1', 'run-1');
  });
  assert.equal((await run).status, 'stopped');
  assert.deepEqual(starts(), [['app-server', 'scheduled']]);
});
