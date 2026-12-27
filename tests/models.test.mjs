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
import { fileURLToPath } from 'node:url';
import { ModelCatalog, cliFingerprint } from '../src/models.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const codexModel = (model, efforts, extra = {}) => ({ id: model, model, displayName: model.toUpperCase(), hidden: false,
  isDefault: false, defaultReasoningEffort: efforts[0], supportedReasoningEfforts: efforts.map(e => ({ reasoningEffort: e, description: '' })), ...extra });
const PAGES = [
  { data: [codexModel('big', ['low', 'high', 'ultra']), codexModel('secret', ['low'], { hidden: true })], nextCursor: 'p2' },
  { data: [codexModel('small', ['low', 'high']), codexModel('--flag', ['low']), codexModel('odd', ['low', 'high', 'a"b'])], nextCursor: null },
];
const CLAUDE = { account: { email: 'private@example.com', organization: 'Private Org' }, models: [
  { value: 'default', displayName: 'Default', supportedEffortLevels: ['low', 'max'] },
  { value: 'opus', displayName: 'Opus 9', resolvedModel: 'claude-opus-9', supportedEffortLevels: ['low', 'max'] },
  { value: 'tiny', displayName: 'Tiny', resolvedModel: 'claude-tiny-1' }] };

// Stands in for both CLIs and records everything it is sent.
const FAKE = `
import fs from 'node:fs'; import { createInterface } from 'node:readline';
const [mode, log, data] = process.argv.slice(2);
const pages = JSON.parse(data), out = m => console.log(JSON.stringify(m));
fs.appendFileSync(log, 'START ' + process.pid + ' ' + JSON.stringify(process.argv.slice(5)) + '\\n');
if (mode === 'exit') process.exit(1);
createInterface({ input: process.stdin }).on('line', line => {
  fs.appendFileSync(log, line + '\\n');
  if (mode === 'hang') return;
  if (mode === 'garbage') return console.log('not json');
  const m = JSON.parse(line);
  if (m.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: pages } });
  if (m.method === 'initialize') { out({ method: 'account/updated', params: {} }); return out({ id: m.id, result: {} }); }
  if (m.method === 'model/list') {
    if (mode === 'old') return out({ id: m.id, error: { code: -32600, message: 'unknown variant' } });
    if (mode === 'empty') return out({ id: m.id, result: { data: [] } });
    if (mode === 'loop') return out({ id: m.id, result: { data: [], nextCursor: 'again' } });
    out({ id: m.id, result: pages[m.params.cursor === 'p2' ? 1 : 0] });
  }
});`;

function setup(t, options = {}) {
  const dir = tmp(t);
  const file = path.join(dir, 'fake.mjs');
  const log = path.join(dir, 'log');
  fs.writeFileSync(file, FAKE);
  fs.writeFileSync(log, '');
  const ctl = { mode: 'ok', time: 0, print: 'v1', log: () => fs.readFileSync(log, 'utf8'),
    starts: () => ctl.log().split('\n').filter(l => l.startsWith('START')).length };
  ctl.catalog = new ModelCatalog({ now: () => ctl.time, fingerprint: () => ctl.print, ...options,
    launch: (cmd, args, opts) => ctl.mode === 'missing' ? spawn(path.join(dir, 'nope'), args, opts)
      : spawn(process.execPath, [file, ctl.mode, log, JSON.stringify(cmd === 'codex' ? PAGES : CLAUDE), ...args], opts) });
  return ctl;
}

test('Codex: follows pages, skips hidden and unsafe entries, never starts a turn', async t => {
  const c = setup(t);
  const r = await c.catalog.get('Codex');
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.models.map(m => [m.value, m.label, m.efforts.join(), m.defaultEffort]),
    [['big', 'BIG', 'low,high,ultra', 'low'], ['small', 'SMALL', 'low,high', 'low'], ['odd', 'ODD', 'low,high', 'low']]);
  assert.deepEqual(r.defaultEfforts, ['low', 'high']);
  assert.doesNotMatch(c.log(), /turn\/|thread\//);
});

test('Claude: keeps only model fields, disables hooks and sends no prompt', async t => {
  const c = setup(t);
  const r = await c.catalog.get('Claude');
  assert.deepEqual(r.models.map(m => [m.value, m.detail, m.efforts.length]), [['opus', 'claude-opus-9', 2], ['tiny', 'claude-tiny-1', 0]]);
  assert.deepEqual(r.defaultEfforts, ['low', 'max']);
  assert.doesNotMatch(JSON.stringify([r, [...c.catalog.entries]]), /private/i);
  assert.match(c.log(), /disableAllHooks/);
  assert.match(c.log(), /--no-session-persistence/);
  assert.doesNotMatch(c.log(), /"type":"user"/);
});

test('caches, shares concurrent lookups and looks again after expiry, update or refresh', async t => {
  const c = setup(t);
  await Promise.all([c.catalog.get('Codex'), c.catalog.get('Codex'), c.catalog.get('Codex', { refresh: true })]);
  await c.catalog.get('Codex');
  assert.equal(c.starts(), 1);
  c.time = 10 * 60000;
  await c.catalog.get('Codex');
  assert.equal(c.starts(), 2);
  c.print = 'v2';
  await c.catalog.get('Codex');
  assert.equal(c.starts(), 3);
  await c.catalog.get('Codex', { refresh: true });
  assert.equal(c.starts(), 4);
});

test('every failure becomes an error result, and the last list survives', async t => {
  await Promise.all(['old', 'empty', 'loop', 'garbage', 'exit', 'missing', 'hang'].map(async mode => {
    const c = setup(t, { timeout: mode === 'hang' ? 700 : 10000 });
    c.mode = mode;
    const r = await c.catalog.get('Codex');
    assert.deepEqual([r.status, r.models], ['error', []], mode);
  }));
  const c = setup(t);
  await c.catalog.get('Codex');
  c.mode = 'exit';
  const stale = await c.catalog.get('Codex', { refresh: true });
  assert.equal(stale.status, 'error');
  assert.equal(stale.models.length, 3);
  c.mode = 'ok';
  assert.equal((await c.catalog.get('Codex')).status, 'error');
  c.time = 30000;
  assert.equal((await c.catalog.get('Codex')).status, 'ok');
});

test('the CLI process is gone after success and after a timeout', async t => {
  for (const mode of ['ok', 'hang']) {
    const c = setup(t, { timeout: 700 });
    c.mode = mode;
    await c.catalog.get('Codex');
    const pid = Number(c.log().match(/START (\d+)/)[1]);
    let alive = true;
    for (let i = 0; i < 60 && alive; i++) {
      try { process.kill(pid, 0); await sleep(50); } catch { alive = false; }
    }
    assert.equal(alive, false, mode);
  }
});

test('effort check follows the chosen model and stays format-only without a current list', async t => {
  const c = setup(t);
  const check = (...args) => c.catalog.checkEffort(...args);
  const bad = err => err.statusCode === 400;
  assert.equal(check('Codex', 'ultra', 'small'), 'ultra');
  assert.throws(() => check('Codex', 'hi"gh'), bad);
  await c.catalog.get('Codex');
  await c.catalog.get('Claude');
  assert.equal(check('Codex', 'ULTRA', 'big'), 'ultra');
  assert.throws(() => check('Codex', 'ultra', 'small'), bad);
  assert.equal(check('Codex', 'ultra', 'my-own-model'), 'ultra');
  assert.throws(() => check('Codex', 'max', 'my-own-model'), bad);
  assert.throws(() => check('Claude', 'low', 'tiny'), bad);
  assert.equal(check('Claude', '', 'tiny'), '');
  c.mode = 'exit';
  await c.catalog.get('Codex', { refresh: true });
  assert.equal(check('Codex', 'newlevel', 'small'), 'newlevel');
  assert.throws(() => check('Codex', 'hi gh'), bad);
});

test('unknown agents are rejected', async () => {
  for (const agent of ['Gemini', '', null, 'constructor', '__proto__']) {
    await assert.rejects(new ModelCatalog().get(agent), err => err.statusCode === 400);
  }
});

test('fingerprint changes when the CLI file is replaced', t => {
  const dir = tmp(t);
  assert.equal(cliFingerprint('demo', [dir]), '');
  fs.writeFileSync(path.join(dir, 'demo'), 'a');
  const first = cliFingerprint('demo', [dir]);
  assert.ok(first);
  assert.equal(cliFingerprint('demo', ['', dir]), first);
  fs.writeFileSync(path.join(dir, 'demo'), 'longer');
  assert.notEqual(cliFingerprint('demo', [dir]), first);
});

test('/api/models serves the list, never looks up on its own and refuses foreign refreshes', async t => {
  const dir = tmp(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dir, 'fake.mjs'), FAKE);
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'codex'),
    `#!/bin/sh\nexec '${process.execPath}' '${dir}/fake.mjs' ok '${log}' '${JSON.stringify(PAGES)}' "$@"\n`, { mode: 0o755 });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir,
    env: { HOME: dir, PORT: String(port), PATH: `${bin}:/usr/bin:/bin`, AGENTCLEF_POLL_MS: '100' } });
  t.after(async () => { child.kill('SIGKILL'); await once(child, 'exit'); });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  for (let i = 0; i < 100 && !output.includes('running at'); i++) await sleep(50);
  const call = (method, agent, headers = {}) => new Promise((resolve, reject) => {
    http.request({ port, host: '127.0.0.1', method, path: `/api/models?agent=${agent}`,
      headers: { Host: `localhost:${port}`, ...headers } }, res => {
      let body = '';
      res.on('data', d => { body += d; }).on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject).end();
  });
  const starts = () => fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('app-server')).length;

  await sleep(400);
  assert.equal(starts(), 0);
  const ok = await call('GET', 'Codex');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.models.length, 3);
  await call('GET', 'Codex');
  assert.equal(starts(), 1);
  assert.equal((await call('POST', 'Codex', { Origin: 'http://evil.example' })).status, 403);
  assert.equal(starts(), 1);
  assert.equal((await call('POST', 'Codex', { Origin: `http://localhost:${port}` })).status, 200);
  assert.equal(starts(), 2);
  assert.equal((await call('GET', 'Claude')).body.status, 'error');
  assert.equal((await call('GET', 'Gemini')).status, 400);
});
