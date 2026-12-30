// A Codex approval that can only be refused by ending the turn: the server and the card.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { openPage } from './helpers/page.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAID = '거절한 요청은 실행하지 않았습니다. 계속하려면 다음 지시를 보내 주세요.';

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
if (process.argv.includes('--help')) { console.log('stdio://'); process.exit(); }
if (process.argv.includes('--version')) { console.log('codex-cli 0.180.0'); process.exit(); }
const send = data => console.log(JSON.stringify(data));
const file = home + '/.codex/sessions/rollout-abc.jsonl';
const record = payload => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\\n');
const say = text => {
  record({ type: 'agent_message', message: text });
  send({ method: 'item/completed', params: { threadId: 'abc', turnId: turn, item: { type: 'agentMessage', text } } });
};
const end = status => send({ method: 'turn/completed', params: { threadId: 'abc', turn: { id: turn, status } } });
let turn, count = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') send({ id, result: { thread: { id: 'abc' } } });
  if (method === 'turn/start') {
    turn = 'turn' + ++count;
    const text = params.input[0].text;
    record({ type: 'task_started' });
    record({ type: 'user_message', message: text });
    send({ id, result: { turn: { id: turn } } });
    if (text === 'answer') {
      say('earlier answer');
      record({ type: 'task_complete' });
      return end('completed');
    }
    if (text === 'talk') say('I will ask.');
    send({ id: 'ask', method: 'item/commandExecution/requestApproval', params: { threadId: 'abc', turnId: turn, command: 'touch x.txt',
      availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['touch'] } }, 'cancel'] } });
  }
  if (result) fs.appendFileSync(home + '/decisions', JSON.stringify(result.decision) + '\\n');
  if (result?.decision === 'cancel' || method === 'turn/interrupt') {
    if (method) send({ id, result: {} });
    record({ type: 'turn_aborted', reason: 'interrupted' });
    end('interrupted');
  }
});`;

async function startServer(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clef-codex-')));
  let child;
  t.after(async () => {
    if (child && child.exitCode == null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const bin = path.join(dir, 'bin');
  const sessions = path.join(dir, '.codex', 'sessions');
  for (const folder of [bin, sessions]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(bin, 'codex'), FAKE_CODEX, { mode: 0o755 });
  const rollout = path.join(sessions, 'rollout-abc.jsonl');
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: 'abc', cwd: dir } }) + '\n');
  execFileSync('python3', ['-c', `
import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
db.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INT, updated_at INT, source TEXT, cwd TEXT, title TEXT, first_user_message TEXT, tokens_used INT, archived INT)")
db.execute("INSERT INTO threads VALUES ('abc', ?, ?, ?, 'vscode', ?, 'T', 'T', 0, 0)", (sys.argv[2], int(time.time()), int(time.time()), sys.argv[3]))
db.commit()`, path.join(dir, '.codex', 'state_5.sqlite'), rollout, dir]);
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { AGENTCLEF_NOTIFY: 'off', HOME: dir, PORT: String(port), PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') } });
  const call = async (target, body, method = 'POST') => {
    const res = await fetch(`http://127.0.0.1:${port}${target}`, body && { method,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { http: res.status, ...(await res.json()) };
  };
  const until = async (check) => {
    for (let i = 0; i < 300; i++) {
      const found = await call('/api/state').then(check, () => null);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('timed out');
  };
  await until((state) => state.adapters);
  return { dir, call, until, at: (check) => until((state) => state.tasks.find((x) => x.id === 'codex:abc' && x.liveRun && check(x.liveRun, x))) };
}

test('a Codex request refused by ending the turn leaves the next step, not a finished task',
  { skip: process.platform === 'win32' }, async (t) => {
    const s = await startServer(t);
    const created = await s.call('/api/tasks/new', { agent: 'Codex', cwd: s.dir, prompt: 'answer' });
    assert.equal(created.http, 202, created.error);
    await s.at((run) => run.status === 'done');
    // Without a word before the request, the transcript only offers the earlier answer.
    for (const prompt of ['quiet', 'talk']) {
      assert.equal((await s.call('/api/tasks/codex%3Aabc/prompt', { prompt })).http, 202);
      const asking = await s.at((run) => run.prompt === prompt && run.approval);
      assert.deepEqual([asking.status, asking.actionType, asking.liveRun.approval.detail], ['attention', 'decision', 'touch x.txt']);
      await s.call('/api/tasks/codex%3Aabc/approval', { token: asking.liveRun.approval.token, allow: false });
      const task = await s.at((run) => run.prompt === prompt && run.endedAt);
      assert.deepEqual([task.status, task.actionType, task.summary, task.fullSummary, task.actionHighlight],
        ['attention', 'decision', SAID, SAID, SAID]);
      assert.deepEqual([task.liveRun.status, task.liveRun.declined, task.liveRun.error], ['done', true, null]);
      await s.call('/api/tasks/codex%3Aabc', { acknowledgedAt: task.updatedAt }, 'PATCH');
      const seen = await s.at((run, x) => x.status === 'done');
      assert.equal(seen.summary, SAID);
    }
    assert.equal(fs.readFileSync(path.join(s.dir, 'decisions'), 'utf8'), '"cancel"\n"cancel"\n');
    // A stop is not a refusal, and the next answer takes the place of the message.
    await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'talk' });
    await s.at((run) => run.approval);
    await s.call('/api/tasks/codex%3Aabc/stop', {});
    const stopped = await s.at((run) => run.endedAt && run.status === 'stopped');
    assert.deepEqual([stopped.liveRun.declined, stopped.summary], [false, 'I will ask.']);
    await s.call('/api/tasks/codex%3Aabc/prompt', { prompt: 'answer' });
    const next = await s.at((run, x) => run.prompt === 'answer' && run.endedAt && x.summary !== 'I will ask.');
    assert.deepEqual([next.actionType, next.summary], ['review', 'earlier answer']);
  });

test('the card of a declined Codex run follows the language of the page', async (t) => {
  const task = { id: 'codex:a', rawId: 'a', agent: 'Codex', title: 'T', status: 'attention', actionType: 'decision', summary: SAID, fullSummary: SAID,
    actionHighlight: SAID, repo: 'r', branch: '-', cwd: '/w', createdAt: 1, updatedAt: Date.now(), logs: [], prLinks: [],
    liveRun: { status: 'done', declined: true, startedAt: 1, endedAt: 2, logs: [] } };
  const page = await openPage(t, { local: { agentclef_lang: 'en' }, snapshot: { tasks: [task], epics: [], adapters: {}, settings: {}, repos: [], updatedAt: 1 } });
  assert.match(page.text('[data-task-id="codex:a"]'), /The declined request was not run/);
});
