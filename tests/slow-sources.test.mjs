// What the agents' own programs answer can take seconds on a busy computer, and one that hangs even
// ignores being asked to stop. This file has its own process, since it changes PATH and HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 느림-'));
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
const PATH = process.env.PATH;
Object.assign(process.env, { HOME: home, PATH: `${bin}${path.delimiter}${PATH}` });
test.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 }));

const { fetchCodexTasks } = await import('../src/adapters/codex.mjs');
const { answeredApprovals } = await import('../src/adapters/codex-approvals.mjs');
const { fetchAntigravityTasks } = await import('../src/adapters/antigravity.mjs');
const { claudeAgents } = await import('../src/adapters/claude-status.mjs');
const { detectAgy } = await import('../src/agy.mjs');

const stub = (name, script) => {
  fs.rmSync(path.join(bin, name), { force: true });
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
};
const AGENTS_HELP = `if [ "$2" = --help ]; then echo 'Usage: claude agents --json list'; exit; fi`;
/** A home of each source whose database only the stand-in for python3 reads. */
function sources() {
  const dir = fs.mkdtempSync(path.join(home, 'home-'));
  fs.mkdirSync(path.join(dir, 'brain'));
  for (const name of ['state_5.sqlite', 'logs_2.sqlite', 'conversation_summaries.db']) fs.writeFileSync(path.join(dir, name), 'x');
  return dir;
}

test('an answer that takes seconds on a busy computer still counts, for every agent', async () => {
  const homeDir = sources();
  stub('python3', `sleep 5\ncase "$2" in\n  *op=ExecApproval*) echo '{"t":[["c",7]]}' ;;\n  *conversation_summaries*) echo '{"map":{},"origins":{},"archived":[]}' ;;\n  *) echo '{"threads":[],"receipts":{}}' ;;\nesac`);
  stub('claude', `${AGENTS_HELP}\nsleep 5\necho '[{"sessionId":"s","status":"waiting","pid":1}]'`);
  stub('agy', `sleep 5\necho '1.6.4 --disable-telemetry --stdio'`);
  const [codex, approvals, app, cli, claude, agy] = await Promise.all([
    fetchCodexTasks({ homeDir }), answeredApprovals(sources(), new Map([['t', 1]])),
    fetchAntigravityTasks({ homeDir }), fetchAntigravityTasks({ homeDir: sources(), prefix: 'agy' }), claudeAgents(), detectAgy(),
  ]);
  assert.deepEqual({ codex: codex.reasonCode, approvals: approvals.get('t')?.get('c'), app: app.reasonCode, cli: cli.reasonCode,
    claude: claude?.get('s')?.status, agy: agy.version },
  { codex: undefined, approvals: 7, app: undefined, cli: undefined, claude: 'waiting', agy: '1.6.4' });
});

test('a program that hangs and ignores being stopped is given up, for every agent', async () => {
  const homeDir = sources();
  // It ends by itself, should the test fail to stop it.
  const hang = `trap '' TERM\ni=0\nwhile [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done`;
  stub('python3', hang);
  stub('claude', `${AGENTS_HELP}\n${hang}`);
  stub('agy', hang);
  const started = Date.now();
  const limit = (name, read) => Promise.race([read, sleep(30_000, null, { ref: false }).then(() => assert.fail(`${name} goes on`))]);
  const [codex, , app, cli, claude, agy] = await Promise.all([
    limit('Codex', fetchCodexTasks({ homeDir })), limit('Codex approvals', answeredApprovals(sources(), new Map([['t', 1]]))),
    limit('Antigravity', fetchAntigravityTasks({ homeDir })), limit('Antigravity CLI', fetchAntigravityTasks({ homeDir: sources(), prefix: 'agy' })),
    limit('Claude', claudeAgents({ strict: true })), limit('agy', detectAgy()),
  ]);
  assert.deepEqual([codex.reasonCode, app.reasonCode, cli.reasonCode, claude, agy.reason], ['timeout', 'timeout', 'timeout', null, 'agy_unsupported']);
  assert.ok(Date.now() - started < 30_000);
});

// Answers as a resident CLI that writes for a while and then waits, without ending the turn.
const FAKE_CODEX = (log) => `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--listen stdio://'); process.exit(); }
const out = (m) => console.log(JSON.stringify(m));
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') out({ id, result: {} });
  if (method === 'thread/start') out({ id, result: { thread: { id: 'mine' } } });
  if (method !== 'turn/start') return;
  out({ id, result: { turn: { id: 't' } } });
  let left = 40;
  const timer = setInterval(() => {
    if (!left--) { clearInterval(timer); fs.appendFileSync(${JSON.stringify(log)}, 'last\\n'); }
    out({ method: 'item/started', params: { threadId: 'mine', turnId: 't', item: { type: 'commandExecution', id: 'i' + left, command: 'step ' + left } } });
  }, 250);
});`;

test('the updates of a run share one collection and end with one of the last state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 갱신-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode == null && !child.signalCode) { child.kill('SIGKILL'); await once(child, 'exit'); }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const own = path.join(dir, 'bin');
  const log = path.join(dir, 'reads');
  fs.mkdirSync(own);
  fs.mkdirSync(path.join(dir, '.codex'));
  fs.writeFileSync(path.join(dir, '.codex', 'state_5.sqlite'), 'x');
  fs.writeFileSync(path.join(own, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(own, 'codex'), FAKE_CODEX(log), { mode: 0o755 });
  fs.writeFileSync(path.join(own, 'python3'), `#!/bin/sh\necho start >> '${log}'\nsleep 2\necho end >> '${log}'\necho no\n`, { mode: 0o755 });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  let output = '';
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir,
    env: { HOME: dir, PORT: String(port), PATH: `${own}:/usr/bin:/bin`, AGENTCLEF_POLL_MS: '600000', AGENTCLEF_NOTIFY: 'off' } });
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const until = async (check, ms) => {
    for (const end = Date.now() + ms; !check() && Date.now() < end && child.exitCode == null && !child.signalCode;) await sleep(50);
    return check();
  };
  assert.ok(await until(() => output.includes('running at'), 60_000), output);
  fs.writeFileSync(log, '');
  const lines = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const res = await fetch(`http://127.0.0.1:${port}/api/tasks/new`, { method: 'POST',
    body: JSON.stringify({ agent: 'Codex', cwd: dir, prompt: 'x' }) });
  assert.equal(res.status, 202, await res.text());
  assert.ok(await until(() => lines().includes('last'), 60_000), 'the run writes');
  assert.ok(await until(() => lines().lastIndexOf('start') > lines().indexOf('last'), 20_000), 'what came last is collected');
  let open = 0;
  const depths = lines().filter((line) => line !== 'last').map((line) => { open += line === 'start' ? 1 : -1; return open; });
  // The start of a run also refreshes twice by itself.
  assert.ok(Math.max(...depths) <= 3, depths.join(' '));
});
