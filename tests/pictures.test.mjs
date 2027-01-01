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
import { fileURLToPath } from 'node:url';
import { listPictures, pictureFile, readPicture } from '../src/pictures.mjs';
import { fetchClaudeTasks, readClaudeConversation } from '../src/adapters/claude.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('rest of the picture')]);

function folder(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clef 사진-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('only local pictures are listed, with an ID instead of their path', () => {
  const text = '[글](https://a.example/x) ![a](/x/a.png) [b](file:///x/b%20c.JPG) ![c](https://a.example/c.png) ' +
    '[d](/x/d.txt) ![e](rel/e.webp) ![f](data:image/png;base64,x.png) ![a](/x/a.png) ![g](file://host/g.png)';
  const list = listPictures(text, '/work', [{ path: 'sent.png', label: '보냄', cwd: '/sent' }]);
  assert.deepEqual(list.map(({ name, label, target }) => [name, label, target]), [
    ['a.png', 'a', '/x/a.png'], ['b c.JPG', 'b', 'file:///x/b%20c.JPG'], ['e.webp', 'e', 'rel/e.webp'], ['sent.png', '보냄', undefined]]);
  assert.equal(new Set(list.map(({ id }) => id)).size, 4);
  assert.ok(list.every(({ id }) => /^[\w-]{32}$/.test(id)));
  assert.equal(listPictures('![a](/x/a.png)')[0].id, list[0].id, 'the same file keeps its ID');
  assert.deepEqual(listPictures('![e](rel/e.png)', ''), []);
  assert.equal(pictureFile('~/a.png'), path.join(os.homedir(), 'a.png'));
  assert.equal(pictureFile('/x/a\0.png'), null);
  assert.equal(pictureFile('/x/a%00.png'), null);
  assert.equal(pictureFile('/x/secret%2Epng%2F..%2Fsecret'), null, 'the name is checked after decoding');
});

test('a file is handed out only when it holds a picture', async (t) => {
  const dir = folder(t);
  const read = (name) => readPicture(listPictures(`![x](<${path.join(dir, name)}>)`)[0].id);
  fs.writeFileSync(path.join(dir, '한글 이름.png'), PNG);
  assert.deepEqual(await read('한글 이름.png'), { type: 'image/png', data: PNG });
  fs.writeFileSync(path.join(dir, 'secret'), 'password');
  fs.symlinkSync(path.join(dir, 'secret'), path.join(dir, 'link.png'));
  fs.writeFileSync(path.join(dir, 'page.png'), '<svg onload=alert(1)>');
  fs.writeFileSync(path.join(dir, 'empty.png'), '');
  fs.mkdirSync(path.join(dir, 'folder.png'));
  execFileSync('mkfifo', [path.join(dir, 'pipe.png')]);
  for (const name of ['link.png', 'page.png', 'empty.png', 'folder.png', 'pipe.png']) assert.deepEqual(await read(name), { status: 415 }, name);
  fs.writeFileSync(path.join(dir, 'huge.png'), PNG);
  fs.truncateSync(path.join(dir, 'huge.png'), 31 * 1024 * 1024);
  assert.deepEqual(await read('huge.png'), { status: 413 });
  assert.deepEqual(await read('gone.png'), { status: 410 });
  for (const id of ['x', '__proto__', path.join(dir, 'secret'), '../../etc/passwd']) assert.deepEqual(await readPicture(id), { status: 404 });
});

const say = (role, content, over) => JSON.stringify({ type: role, uuid: 'u', timestamp: new Date().toISOString(), message: { role, content }, ...over });
const text = (value) => ({ type: 'text', text: value });
const send = (files, caption) => ({ type: 'tool_use', id: 't', name: 'SendUserFile', input: { files, caption, status: 'normal' } });

test('files Claude hands over belong to the answer before them and stay out of a hand-off', (t) => {
  const file = path.join(folder(t), 's.jsonl');
  const cwd = '/work';
  fs.writeFileSync(file, [say('user', '보여줘'), say('assistant', [text('만들었습니다')], { cwd }), say('assistant', [send(['a.png', '/x/notes.txt'], '시안')], { cwd }),
    say('user', '다시'), say('assistant', [send(['/x/b.png', '/x/c.png'], '둘')], { cwd }), say('assistant', [text('끝')], { cwd })].join('\n'));
  const { turns } = readClaudeConversation(file);
  assert.deepEqual(turns.map(({ role, text: said, sent }) => [role, said, sent?.map((item) => [item.path, item.label])]), [
    ['user', '보여줘', undefined], ['assistant', '만들었습니다', [['a.png', '시안']]],
    ['user', '다시', undefined], ['assistant', '', [['/x/b.png', ''], ['/x/c.png', '']]], ['assistant', '끝', undefined]]);
  assert.deepEqual(readClaudeConversation(file, { all: true }).turns.map((turn) => turn.text), ['보여줘', '만들었습니다', '다시', '끝']);
});

test('a picture made anew gets another version, and one answer lists a limited number', (t) => {
  const file = path.join(folder(t), 'a.png');
  const list = () => listPictures(`![a](<${file}>)`)[0];
  const gone = list();
  fs.writeFileSync(file, PNG);
  const first = list();
  fs.writeFileSync(file, Buffer.concat([PNG, PNG]));
  assert.equal(new Set([gone.version, first.version, list().version]).size, 3);
  assert.equal(first.id, list().id);
  assert.equal(listPictures(Array.from({ length: 6000 }, (_, i) => `![a](/x/${i}.png)`).join(' ')).length, 200);
});

test('the summary keeps the pictures of its own answer until there is a new one', async (t) => {
  const home = folder(t);
  const dir = path.join(home, 'projects/p');
  fs.mkdirSync(dir, { recursive: true });
  const read = async (...lines) => {
    fs.writeFileSync(path.join(dir, 's.jsonl'), lines.join('\n') + '\n');
    const { tasks: [task] } = await fetchClaudeTasks({ homeDir: home });
    return [task.fullSummary, task[Symbol.for('clef.sent')].map((item) => item.path)];
  };
  const old = [say('user', '하나', { cwd: home }), say('assistant', [text('옛 답')]), say('assistant', [send(['/x/old.png'])]), say('user', '둘')];
  assert.deepEqual(await read(...old, say('assistant', [send(['/x/new.png'])])), ['옛 답', ['/x/old.png']]);
  assert.deepEqual(await read(...old, say('assistant', [send(['/x/new.png'])]), say('assistant', [text('새 답')])), ['새 답', ['/x/new.png']]);
  assert.deepEqual(await read(...old, say('assistant', [text('API Error: 500')], { isApiErrorMessage: true })), ['API Error: 500', []]);
  assert.deepEqual(await read(say('user', '하나', { cwd: home }), say('assistant', [text('답')]), say('assistant', [text('API Error: 500')], { isApiErrorMessage: true }),
    say('assistant', [send(['/x/new.png'])])), ['API Error: 500', []]);
});

test('the server gives pictures to its own page only', async (t) => {
  // Registered before the folder's own cleanup: a running server would write into it again.
  let child;
  t.after(async () => { if (child && child.exitCode == null && !child.signalCode) { child.kill('SIGKILL'); await once(child, 'exit'); } });
  const dir = folder(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const picture = path.join(dir, '시안.png');
  fs.writeFileSync(picture, PNG);
  const session = path.join(dir, '.claude/projects/p/s.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(session, [say('user', '보여줘', { cwd: dir }), say('assistant', [send([picture], '첫 시안')], { cwd: dir }),
    say('assistant', [text(`결과 ![그림](${picture})`)], { cwd: dir })].join('\n') + '\n');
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
  assert.deepEqual(task.pictures.map(({ label, target }) => [label, target]), [['그림', picture], ['첫 시안', undefined]]);
  assert.deepEqual(task.recentTurns.filter((turn) => turn.role === 'assistant').map((turn) => turn.pictures), [1, 1]);
  const { turns } = await (await fetch(`${url}/api/tasks/${encodeURIComponent(task.id)}/conversation`)).json();
  assert.deepEqual(turns.map((turn) => turn.pictures?.length || 0), [0, 1, 1]);
  assert.doesNotMatch(JSON.stringify(turns), /"sent"/);

  const target = `/api/pictures/${task.pictures[0].id}`;
  const get = (headers = {}, to = target) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: to, headers }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject);
  });
  const own = await get({ 'sec-fetch-site': 'same-origin' });
  assert.equal(own.status, 200);
  assert.deepEqual(own.body, PNG);
  assert.equal(own.headers['content-type'], 'image/png');
  assert.equal(own.headers['x-content-type-options'], 'nosniff');
  assert.match(own.headers['content-security-policy'], /sandbox/);
  assert.equal(own.headers['cross-origin-resource-policy'], 'same-origin');
  for (const site of ['cross-site', 'same-site']) assert.equal((await get({ 'sec-fetch-site': site })).status, 403, site);
  assert.equal((await get({ host: 'evil.example' })).status, 403);
  assert.equal((await get({}, `/api/pictures/${encodeURIComponent(picture)}`)).status, 404);
  fs.rmSync(picture);
  assert.equal((await get()).status, 410);
});
