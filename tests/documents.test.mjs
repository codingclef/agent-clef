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
import { readDocument, withDocuments } from '../src/documents.mjs';
import { readAntigravityConversation } from '../src/adapters/antigravity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('rest')]);
const ID = '11111111-1111-4111-8111-111111111111';

function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clef 문서-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** A conversation as Antigravity keeps it. The values of a call are JSON inside of JSON. */
function conversation(home, steps) {
  const folder = path.join(home, '.gemini/antigravity/brain', ID);
  const file = path.join(folder, '.system_generated/logs/transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, steps(folder).map((step, i) => JSON.stringify({ step_index: i, status: 'DONE', created_at: new Date().toISOString(), ...step })).join('\n') + '\n');
  return { folder, file };
}
const ask = (content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const say = (content) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content });
const write = (file, about = {}, over = {}) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: '', ...over, tool_calls: [{ name: 'write_file',
  args: { Path: JSON.stringify(file), ArtifactMetadata: JSON.stringify({ Summary: '요약', UserFacing: true, RequestFeedback: false, ...about }) } }] });

test('documents belong to the last answer of their turn, once and with the latest details', (t) => {
  const { file, folder } = conversation(temp(t), (dir) => [
    ask('비교해줘'), write(`${dir}/a.md`, { Summary: '초안' }), say('작업 중'), write(`${dir}/a.md`, { RequestFeedback: true }), say(`[개선안](file://${dir}/a.md) 확인`),
    ask('정리해줘'), write(`${dir}/b.html`), ask('다시'), write(`${dir}/inner.md`, { UserFacing: false }), write(`${dir}/code.js`), say(`[이전](file://${dir}/a.md)`)]);
  fs.writeFileSync(path.join(folder, 'a.md'), '# **개선안** 제목\n\n본문');
  fs.writeFileSync(path.join(folder, 'b.html'), '<p>x</p>');
  const turns = withDocuments(readAntigravityConversation(file).turns);
  assert.ok(turns.every((turn) => !('docs' in turn)));
  assert.deepEqual(turns.map(({ role, documents }) => [role, documents?.map((d) => [d.title, d.name, d.summary, d.asks, d.kind, d.card, d.targets.length, Boolean(d.id)])]), [
    ['user', undefined], ['assistant', undefined], ['assistant', [['개선안 제목', 'a.md', '요약', true, 'text', true, 1, true]]],
    ['user', undefined], ['assistant', [['b.html', 'b.html', '요약', false, 'html', true, 0, false]]],
    ['user', undefined], ['assistant', [['개선안 제목', 'a.md', '요약', true, 'text', false, 1, true]]]]);
  assert.doesNotMatch(JSON.stringify(readAntigravityConversation(file, { all: true })), /"docs"/, 'a hand-off is not changed');
});

test('only documents in the folder of the conversation are opened', async (t) => {
  const home = temp(t);
  const secret = path.join(home, 'secret.md');
  fs.writeFileSync(secret, '# secret');
  const { file, folder } = conversation(home, (dir) => [ask('?'), write(secret), write(`${dir}/../../../../secret.md`), write(`${dir}/link.md`), write(`${dir}/gone.md`), write(`${dir}/ok.md`), say('끝')]);
  fs.symlinkSync(secret, path.join(folder, 'link.md'));
  const ok = path.join(folder, 'ok.md');
  fs.writeFileSync(ok, '\uFEFF# 제목\r\n\r\n![그림](shot.png)\r\n');
  const { documents } = withDocuments(readAntigravityConversation(file).turns).at(-1);
  assert.deepEqual(documents.map((d) => [d.name, d.kind]), [['gone.md', 'missing'], ['ok.md', 'text']]);
  const { id } = documents[1];
  const found = await readDocument(id);
  assert.deepEqual([found.title, found.name, found.text, found.pictures.map((p) => p.name)], ['제목', 'ok.md', '![그림](shot.png)', ['shot.png']]);
  for (const other of ['x', secret, '__proto__']) assert.deepEqual(await readDocument(other), { status: 404 });
  fs.truncateSync(ok, 512 * 1024 + 1);
  assert.deepEqual(await readDocument(id), { status: 413 });
  fs.rmSync(ok);
  assert.deepEqual(await readDocument(id), { status: 410 });
  fs.symlinkSync(secret, ok);
  const sub = path.join(folder, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'secret.md'), '# in');
  const [inner] = withDocuments([{ role: 'assistant', text: '', docs: [{ path: path.join(sub, 'secret.md'), folder }] }])[0].documents;
  assert.equal((await readDocument(inner.id)).title, 'in');
  fs.rmSync(sub, { recursive: true });
  fs.symlinkSync(home, sub);
  assert.deepEqual(await readDocument(inner.id), { status: 403 }, 'nor is one in place of its folder');
  assert.deepEqual(await readDocument(id), { status: 403 }, 'a link that took its place is not followed');
});

test('documents open when the folder of Antigravity is reached through a link', async (t) => {
  const home = temp(t);
  fs.mkdirSync(path.join(home, 'dotfiles/gemini'), { recursive: true });
  fs.symlinkSync(path.join(home, 'dotfiles/gemini'), path.join(home, '.gemini'));
  const { file, folder } = conversation(home, (dir) => [ask('?'), write(`${dir}/a.md`), say('끝')]);
  for (const [first, title] of [['# app_config.md 정리', 'app_config.md 정리'], ['# C#', 'C#'], ['# **개선안** `a` ##', '개선안 a'], ['# #', 'a.md']]) {
    fs.writeFileSync(path.join(folder, 'a.md'), `${first}\n\n본문`);
    const [doc] = withDocuments(readAntigravityConversation(file).turns).at(-1).documents;
    assert.equal(doc.title, title);
    assert.match((await readDocument(doc.id)).text, /본문$/);
  }
});

test('a broken call loses no answer, a document from elsewhere leaves no empty one, and a long title is quick', async (t) => {
  const { file, folder } = conversation(temp(t), () => [ask('?'), { ...say('답'), tool_calls: [null, {}] }, ask('또'), write('/elsewhere/plan.md')]);
  assert.deepEqual(withDocuments(readAntigravityConversation(file).turns).map((turn) => turn.text), ['?', '답', '또']);
  const long = path.join(folder, 'long.md');
  fs.writeFileSync(long, `#${' '.repeat(100000)}${'x'.repeat(340)} #`);
  const [doc] = withDocuments([{ role: 'assistant', text: '', docs: [{ path: long, folder }] }])[0].documents;
  const start = performance.now();
  await readDocument(doc.id);
  assert.ok(performance.now() - start < 500);
});

test('the server hands a document and its pictures to its own page', async (t) => {
  // Registered before the folder's own cleanup: a running server would write into it again.
  let child;
  t.after(async () => { if (child && child.exitCode == null && !child.signalCode) { child.kill('SIGKILL'); await once(child, 'exit'); } });
  const dir = temp(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const { folder } = conversation(dir, (at) => [ask('비교해줘'), write(`${at}/review.md`, { RequestFeedback: true }), say('비교했습니다')]);
  fs.writeFileSync(path.join(folder, 'review.md'), '# 검토\n\n![그림](shot.png)');
  fs.writeFileSync(path.join(folder, 'shot.png'), PNG);
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: '/usr/bin:/bin', AGENTCLEF_NOTIFY: 'off' } });
  const url = `http://127.0.0.1:${port}`;
  let task;
  for (let i = 0; !task && i < 150; i++) {
    try { task = (await (await fetch(url + '/api/state')).json()).tasks[0]; } catch { /* starting */ }
    if (!task) await sleep(100);
  }
  const { turns } = await (await fetch(`${url}/api/tasks/${encodeURIComponent(task.id)}/conversation`)).json();
  const [doc] = turns.at(-1).documents;
  assert.deepEqual([doc.title, doc.asks], ['검토', true]);
  assert.doesNotMatch(JSON.stringify(turns), /\/brain\//, 'no path reaches the page');
  const target = `${url}/api/documents/${doc.id}`;
  const found = await (await fetch(target, { headers: { 'sec-fetch-site': 'same-origin' } })).json();
  assert.equal(found.text, '![그림](shot.png)');
  assert.equal((await fetch(`${url}/api/pictures/${found.pictures[0].id}`)).status, 200);
  assert.equal((await fetch(target, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(`${url}/api/documents/${encodeURIComponent(path.join(folder, 'review.md'))}`)).status, 404);
  fs.rmSync(path.join(folder, 'review.md'));
  const gone = await fetch(target);
  assert.deepEqual([gone.status, (await gone.json()).code], [410, 'gone']);
});
