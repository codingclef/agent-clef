// The PR view as the user sees it, and the server's answers behind it with a gh that is not the real one.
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
import { openPage } from './helpers/page.mjs';

const pr = (number, group, extra = {}) => ({
  url: `https://github.com/o/r/pull/${number}`, number, group, title: `제목 ${number} <b>`, repo: 'r', repoFull: 'o/r',
  branch: 'feat', base: 'main', draft: false, updatedAt: Date.now(), approvals: 0, approvedBy: [], required: 2, changesBy: [],
  changesRequested: false, checks: { failed: [], pending: 0, total: 1 }, conflict: false, behind: false, newCount: 0,
  comments: [], latest: 0, unread: false, ...extra,
});
const prs = (extra) => ({ enabled: true, approvals: 2, interval: 300000, checkedAt: Date.now(), error: null, checking: false, items: [], ...extra });
const snapshot = (extra) => ({ tasks: [], epics: [], knownRepos: [], adapters: {}, system: null, setup: { missing: [] }, settings: {}, prs: prs(extra) });
const open = (t, extra, routes) => openPage(t, { snapshot: snapshot(extra), routes, local: { agentclef_view: 'pr' } });

test('the PR view groups cards, counts what needs the user and marks comments read', async (t) => {
  const items = [
    pr(1, 'action', { newCount: 1, latest: 5, unread: true, comments: [{ author: 'a', where: 'x.ts:1', text: '<img>' }] }),
    pr(2, 'ready', { approvals: 2, unread: true }),
    pr(3, 'waiting', { approvals: 1, approvedBy: ['a'] }),
  ];
  const page = await open(t, { items }, { 'POST /api/prs/seen': { prs: prs({ items: [items[1]] }) } });
  assert.equal(page.text('#pr-count'), '2');
  const board = page.text('#board-root');
  for (const text of ['대응 필요', '머지 가능', '리뷰 대기', '@a · x.ts:1 “<img>”', '제목 1 <b>', '승인 1개 더 필요']) {
    assert.ok(board.includes(text), text);
  }
  assert.equal(page.isVisible('#lookback-select'), false);
  assert.equal(page.isVisible('#pr-toolbar'), true);
  await page.click('[data-pr-seen="https://github.com/o/r/pull/1"]');
  assert.deepEqual(page.requests.at(-1), { method: 'POST', path: '/api/prs/seen', body: { url: items[0].url, latest: 5 } });
  assert.equal(page.text('#pr-count'), '1');
});

test('off, failed and checked-empty are different screens, in every language', async (t) => {
  const off = await open(t, { enabled: false, checkedAt: 0 });
  assert.ok(off.text('#board-root').includes('PR 감시가 꺼져 있습니다'));
  assert.equal(off.isVisible('#pr-toolbar'), false);
  const failed = await open(t, { error: 'login', checkedAt: 0 });
  assert.ok(failed.text('#board-root').includes('gh auth login'));
  assert.ok(!failed.text('#board-root').includes('열린 PR이 없습니다'));
  const empty = await open(t, {});
  assert.ok(empty.text('#board-root').includes('열린 PR이 없습니다'));
  for (const [lang, title] of [['en', 'No open pull requests'], ['ja', 'オープンなPRはありません']]) {
    await empty.choose('#lang-select', lang);
    assert.ok(empty.text('#board-root').includes(title));
  }
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the server asks gh only when turned on, and a missing or signed-out gh leaves the rest working', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef PR서버-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode == null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'notify.mjs'), `import fs from 'node:fs';
export async function sendMacNotification(n) { fs.appendFileSync(${JSON.stringify(path.join(dir, 'notes.log'))}, n.title + ' | ' + n.subtitle + '\\n'); return {}; }`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: bin, AGENTCLEF_NOTIFY: 'off' } });
  const url = `http://127.0.0.1:${port}`;
  for (const end = Date.now() + 60_000; ;) {
    try { await fetch(`${url}/logo.svg`); break; } catch (err) { if (Date.now() > end) throw err; await sleep(50); }
  }
  const post = async (target, body = {}, headers = {}) => {
    const res = await fetch(url + target, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  const state = async () => (await fetch(`${url}/api/state`)).json();
  const gh = (script) => fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$@" >> "${dir}/gh.log"\n${script}\n`, { mode: 0o755 });

  assert.equal((await state()).prs.enabled, false);
  assert.equal((await post('/api/prs/check')).prs.checkedAt, 0);
  assert.equal((await post('/api/prs/settings', { enabled: true }, { origin: 'http://evil.example' })).status, 403);

  await post('/api/prs/settings', { enabled: true }); // there is no gh yet
  assert.equal((await post('/api/prs/check')).prs.error, 'missing');
  assert.ok((await state()).adapters, 'the rest of the dashboard answers');

  gh('echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4');
  assert.equal((await post('/api/prs/check')).prs.error, 'login');

  const answer = { data: { viewer: { login: 'me', pullRequests: { pageInfo: { hasNextPage: false }, nodes: [{
    number: 7, title: '제목', url: 'https://github.com/o/r/pull/7', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    headRefName: 'feat', baseRefName: 'main', repository: { name: 'r', nameWithOwner: 'o/r' },
  }] } } } };
  fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify(answer));
  gh(`case "$2" in graphql) /bin/cat "${dir}/answer.json";; *) echo '[]';; esac`);
  const checked = (await post('/api/prs/check')).prs;
  assert.deepEqual([checked.error, checked.items[0].number, checked.items[0].group], [null, 7, 'waiting']);
  assert.equal((await post('/api/prs/settings', { approvals: 0 })).prs.items[0].group, 'ready');

  // A conflict that appears after the first look is told once; with notifications off, nothing is.
  const notes = () => (fs.existsSync(path.join(dir, 'notes.log')) ? fs.readFileSync(path.join(dir, 'notes.log'), 'utf8') : '');
  assert.equal(notes(), '');
  const set = (mergeable) => {
    answer.data.viewer.pullRequests.nodes[0].mergeable = mergeable;
    fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify(answer));
    return post('/api/prs/check');
  };
  await set('CONFLICTING');
  await set('CONFLICTING');
  assert.equal(notes(), 'AgentClef · 충돌 | r #7\n');
  await fetch(`${url}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"notifyMacOS":false}' });
  await set('MERGEABLE');
  await set('CONFLICTING');
  assert.equal(notes().trim().split('\n').length, 1);

  const asked = fs.readFileSync(path.join(dir, 'gh.log'), 'utf8');
  await post('/api/prs/settings', { enabled: false });
  await post('/api/prs/check');
  assert.equal(fs.readFileSync(path.join(dir, 'gh.log'), 'utf8'), asked);
  assert.doesNotMatch(asked, /mutation|-X (POST|PATCH|PUT|DELETE)/);
});
