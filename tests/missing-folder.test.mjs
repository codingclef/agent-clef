// A session whose working folder is gone cannot go on: the details say so before anything is sent.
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
import { missingFolder } from '../src/system.mjs';
import { publicTask } from '../src/scheduler.mjs';
import { openPage } from './helpers/page.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 폴더-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('only a folder that is really gone counts as missing', (t) => {
  const home = tempDir(t);
  const file = path.join(home, 'file');
  fs.writeFileSync(file, '');
  assert.equal(missingFolder(home, home), null);
  assert.equal(missingFolder(path.join(home, '없는 폴더'), home), '~/없는 폴더');
  assert.equal(missingFolder(path.join(home, 'gone'), home + '-other'), path.join(home, 'gone'), 'outside the home it is shown in full');
  assert.equal(missingFolder(file, home), '~/file', 'a file is not a folder');
  assert.equal(missingFolder(path.join(file, 'x'), home), '~/file/x');
  for (const none of [null, undefined, '']) assert.equal(missingFolder(none, home), null);
  assert.equal(publicTask({ id: 'claude:1', scheduleRunId: 'r', title: 'N', missingCwd: '~/x' }).missingCwd, '~/x');
});

test('a folder that cannot be looked at is not called missing', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const home = tempDir(t);
  const closed = path.join(home, 'closed');
  fs.mkdirSync(path.join(closed, 'work'), { recursive: true });
  fs.chmodSync(closed, 0);
  try {
    assert.equal(missingFolder(path.join(closed, 'work'), home), null);
  } finally {
    fs.chmodSync(closed, 0o700); // before the folder is removed
  }
});

/** A server of its own with one Claude session that worked in `work`. */
async function serve(t, pollMs) {
  // Registered before the folder's own cleanup: a running server would write into it again.
  let child;
  t.after(async () => { if (child && child.exitCode == null && !child.signalCode) { child.kill('SIGKILL'); await once(child, 'exit'); } });
  const dir = tempDir(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const logs = path.join(dir, '.claude', 'projects', 'p');
  fs.mkdirSync(logs, { recursive: true });
  const id = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(path.join(logs, `${id}.jsonl`), ['user', 'assistant'].map((type) => JSON.stringify({
    type, uuid: type, cwd: work, timestamp: new Date().toISOString(), message: { role: type, content: [{ type: 'text', text: 'hi' }] } })).join('\n') + '\n');

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: '/usr/bin:/bin', AGENTCLEF_NOTIFY: 'off', AGENTCLEF_POLL_MS: String(pollMs) } });
  return { url: `http://127.0.0.1:${port}`, work, id };
}

test('the server reports the missing folder and still refuses to send', { skip: process.platform === 'win32' }, async (t) => {
  const { url, work, id } = await serve(t, 200);
  const reported = async (expected) => {
    let task;
    for (let i = 0; i < 150; i++) {
      try { task = (await (await fetch(url + '/api/state')).json()).tasks.find((x) => x.rawId === id); } catch { /* starting */ }
      if (task && task.missingCwd === expected) return task;
      await sleep(100);
    }
    assert.fail(`missingCwd is ${JSON.stringify(task?.missingCwd)}, not ${JSON.stringify(expected)}`);
  };
  await reported(null);
  fs.rmdirSync(work);
  const task = await reported('~/work');
  const res = await fetch(`${url}/api/tasks/${encodeURIComponent(task.id)}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'go on' }) });
  assert.equal(res.status, 409);
  fs.mkdirSync(work);
  await reported(null);
});

test('opening the details finds the missing folder without waiting for the next collection', { skip: process.platform === 'win32' }, async (t) => {
  const { url, work, id } = await serve(t, 600_000);
  let task;
  for (let i = 0; i < 150 && !task; i++) {
    try { task = (await (await fetch(url + '/api/state')).json()).tasks.find((x) => x.rawId === id); } catch { /* starting */ }
    if (!task) await sleep(100);
  }
  assert.equal(task.missingCwd, null);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(url + '/api/stream', { signal: abort.signal });
  let latest; // what an open page was told last
  (async () => {
    let text = '';
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
      const parts = (text + chunk).split('\n\n');
      text = parts.pop();
      for (const part of parts) if (part.startsWith('data: ')) latest = JSON.parse(part.slice(6)).tasks.find((x) => x.rawId === id);
    }
  })().catch(() => {});
  const told = async (expected) => {
    for (let i = 0; i < 100 && latest?.missingCwd !== expected; i++) await sleep(100);
    assert.equal(latest?.missingCwd, expected);
  };
  const open = async () => { await (await fetch(`${url}/api/tasks/${encodeURIComponent(task.id)}/git`)).text(); };
  await told(null);
  fs.rmdirSync(work);
  await open();
  await told('~/work');
  fs.mkdirSync(work);
  await open();
  await told(null);
});

const MISSING = '~/.agentclef/worktrees/shop/fix <b>';
const task = (over = {}) => ({ id: 'claude:a', rawId: 'a', agent: 'Claude', title: 'T', cwd: '/w', repo: 'r', branch: 'main',
  status: 'attention', actionType: 'review', nextMessage: 'commit it', missingCwd: MISSING, createdAt: 1, updatedAt: 2, ...over });
const snapshot = (tasks, over = {}) => ({ tasks, epics: [], knownRepos: [{ repo: 'shop', branch: 'main', cwd: '/work/shop' }], adapters: {},
  system: null, setup: { missing: [] }, settings: {}, ...over });
const shown = (page) => ['#drawer-missing', '#btn-send-prompt'].map((x) => page.isVisible(x));

test('the notice takes the place of sending and goes away when the folder is back', async (t) => {
  const page = await openPage(t, { snapshot: snapshot([task(), task({ id: 'claude:ok', rawId: 'ok', missingCwd: null })]) });
  await page.click('[data-task-id="claude:ok"]');
  assert.deepEqual(shown(page), [false, true]);
  await page.click('[data-task-id="claude:a"]');
  assert.deepEqual(shown(page), [true, false], 'shown before anything is sent');
  assert.equal(page.text('#drawer-missing-path'), MISSING);
  const hint = page.text('#drawer-prompt-hint');

  await page.click('#btn-use-suggestion');
  await page.press('#drawer-prompt-input', 'Enter', { metaKey: true });
  assert.equal(page.sent('POST', '/prompt').length, 0, 'the shortcut does not send either');
  assert.equal(page.$('#drawer-prompt-input').value, 'commit it');

  await page.push(snapshot([task({ liveRun: { status: 'running', logs: [] } })]));
  assert.equal(shown(page)[0], false, 'a run that is still going is left to finish');
  await page.push(snapshot([task({ missingCwd: null })]));
  assert.deepEqual(shown(page), [false, true]);
  assert.notEqual(page.text('#drawer-prompt-hint'), hint);
  assert.equal(page.$('#drawer-prompt-input').value, 'commit it');
});

test('the new task takes the text and the agent along, but the user picks the folder', async (t) => {
  const page = await openPage(t, { snapshot: snapshot([task()]),
    routes: { 'POST /api/tasks/new': { run: null } } });
  await page.click('[data-task-id="claude:a"]');
  await page.type('#drawer-prompt-input', 'commit globals.css');
  await page.click('#btn-missing-new-task');
  assert.equal(page.isVisible('#new-task-modal'), true);
  assert.equal(page.$('#new-task-prompt').value, 'commit globals.css');
  assert.equal(page.$('#new-task-repo-select').value, '');
  await page.click('#btn-submit-new-task');
  assert.equal(page.sent('POST', '/api/tasks/new').length, 0, 'nothing starts without a folder');

  await page.click('#btn-close-new-task');
  assert.equal(page.$('#drawer-prompt-input').value, 'commit globals.css', 'cancelling loses nothing');
  await page.click('#btn-missing-new-task');
  await page.choose('#new-task-repo-select', '/work/shop');
  await page.click('#btn-submit-new-task');
  const { body } = page.sent('POST', '/api/tasks/new').at(-1);
  assert.deepEqual([body.agent, body.cwd, body.prompt], ['Claude', '/work/shop', 'commit globals.css']);

  await page.click('#btn-new-task');
  assert.equal(page.$('#new-task-prompt').value, '');
  assert.equal(page.$('#new-task-repo-select').value, '/work/shop', 'a plain new task is as before');
});

test('pressing the button again keeps what was changed in the open window', async (t) => {
  const page = await openPage(t, { snapshot: snapshot([task()]) });
  await page.click('[data-task-id="claude:a"]');
  await page.type('#drawer-prompt-input', 'as typed');
  await page.click('#btn-missing-new-task');
  await page.type('#new-task-prompt', 'edited');
  await page.click('#btn-missing-new-task');
  assert.equal(page.$('#new-task-prompt').value, 'edited');
  // There is no layout here, so the class that lies above the details stands for it.
  assert.ok(page.$('#new-task-backdrop').classList.contains('conversation-backdrop'));

  await page.click('#btn-cancel-new-task');
  assert.equal(page.document.activeElement, page.$('#btn-missing-new-task'), 'the keyboard goes on where it was');
});

test('a click beside the window closes it while it holds only what came from the session', async (t) => {
  const page = await openPage(t, { snapshot: snapshot([task({ lastSettings: { model: '', reasoningEffort: '', permissionMode: 'readonly' } })]) });
  await page.click('[data-task-id="claude:a"]');
  await page.type('#drawer-prompt-input', 'as typed');
  const open = () => page.click('#btn-missing-new-task');
  const closes = async () => {
    await page.click('#new-task-backdrop');
    return !page.isVisible('#new-task-modal');
  };
  await open();
  assert.ok(await closes(), 'it is all still in the details');
  assert.equal(page.$('#drawer-prompt-input').value, 'as typed');
  await open();
  await page.click('[data-new-agent="Codex"]');
  assert.equal(await closes(), false, 'this agent would not be chosen again');
  await page.click('[data-new-agent="Claude"]');
  assert.ok(await closes());
  await open();
  await page.type('#new-task-prompt', '');
  assert.equal(await closes(), false, 'removing the text is a change too');
});

test('an image that is still uploading goes along, unless the user moved on', async (t) => {
  const image = [{ name: 'a.png', type: 'image/png', content: 'AAAA' }];
  let finish;
  const page = await openPage(t, { snapshot: snapshot([task(), task({ id: 'claude:b', rawId: 'b' })]),
    routes: { 'POST /api/uploads': () => new Promise((resolve) => { finish = resolve; }), 'POST /api/tasks/new': { run: null } } });
  await page.click('[data-task-id="claude:a"]');
  await page.attach('#drawer-image-file', image);
  await page.click('#btn-missing-new-task');
  await page.click('[data-task-id="claude:b"]');
  finish({ name: 'a.png', path: '/uploads/a.png' });
  await page.settle();
  assert.equal(page.isVisible('#new-task-modal'), false, 'no window opens for a task that was left');

  await page.attach('#drawer-image-file', image);
  await page.type('#drawer-prompt-input', 'see the image');
  await page.click('#btn-missing-new-task');
  finish({ name: 'b.png', path: '/uploads/b.png' });
  await page.settle();
  assert.equal(page.isVisible('#new-task-modal'), true);
  await page.choose('#new-task-repo-select', '/work/shop');
  await page.click('#btn-submit-new-task');
  assert.deepEqual(page.sent('POST', '/api/tasks/new').at(-1).body.images, ['/uploads/b.png']);
});

test('read-only carries over, wider permissions do not, and a plain new task is not affected', async (t) => {
  const used = (permissionMode) => ({ lastSettings: { model: '', reasoningEffort: '', permissionMode } });
  const page = await openPage(t, { snapshot: snapshot([task(used('readonly')), task({ id: 'claude:b', rawId: 'b', ...used('workspace_auto') })]) });
  const agent = () => page.$$('[data-new-agent]').filter((b) => b.classList.contains('active')).map((b) => b.dataset.newAgent);
  await page.click('[data-task-id="claude:a"]');
  await page.click('#btn-missing-new-task');
  assert.deepEqual([page.$('#new-task-permission').value, agent()], ['readonly', ['Claude']]);
  await page.click('[data-new-agent="Codex"]');
  assert.equal(page.$('#new-task-permission').value, 'readonly', 'another agent stays limited as well');
  await page.click('#btn-close-new-task');
  await page.click('#btn-new-task');
  assert.deepEqual([page.$('#new-task-permission').value, agent()], ['default', ['Codex']]);
  await page.click('#btn-close-new-task');
  await page.click('[data-task-id="claude:b"]');
  await page.click('#btn-missing-new-task');
  assert.equal(page.$('#new-task-permission').value, 'default');
});

test('the permission question waits while the folder is missing, and nothing is written twice', async (t) => {
  const unknown = { lastSettings: { unknown: true } };
  const page = await openPage(t, { snapshot: snapshot([task(unknown)]) });
  await page.click('[data-task-id="claude:a"]');
  const asked = () => page.isVisible('#drawer-permission-unknown');
  assert.equal(asked(), false);
  const written = page.$('#drawer-missing-path').childNodes[0];
  await page.push(snapshot([task(unknown)]));
  assert.equal(page.$('#drawer-missing-path').childNodes[0], written, 'an update does not have the path read out again');
  await page.push(snapshot([task({ ...unknown, missingCwd: null })]));
  assert.equal(asked(), true);
  assert.equal(page.$('#btn-send-prompt').disabled, true, 'sending still needs the choice');
  await page.push(snapshot([task(unknown)]));
  assert.equal(asked(), false);
});
