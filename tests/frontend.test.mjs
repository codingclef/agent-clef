// What the user sees and what the server is asked to do, so these tests survive moving code
// between files. Fixed wording is avoided: other work may change it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { publicTask } from '../src/scheduler.mjs';
import { openPage as open } from './helpers/page.mjs';

const HOUR = 3600_000;
const T0 = Date.now() - HOUR;
const HANGUL = /[가-힣]/;

// What /api/models answers unless a test brings its own list.
const EFFORTS = ['low', 'high'];
const models = { status: 'ok', defaultEfforts: EFFORTS, models: [{ value: 'model-a', label: 'Model A', efforts: EFFORTS }] };
const openPage = (t, { routes, ...options }) => open(t, {
  ...options,
  routes: { 'GET /api/models?agent=Codex': models, 'GET /api/models?agent=Claude': models, ...routes },
});

function task(id, over = {}) {
  return {
    id, rawId: id.split(':')[1], agent: 'Claude', title: `Title ${id}`, repo: 'shop', branch: 'main',
    cwd: '/work/shop', status: 'done', actionType: null, actionHighlight: null, summary: `Summary ${id}`,
    note: '', archived: false, epicId: null, prLinks: [], logs: [], recentTurns: [],
    createdAt: T0 - HOUR, updatedAt: T0, ...over,
  };
}

function snap(tasks, over = {}) {
  return {
    tasks,
    epics: [],
    knownRepos: [{ repo: 'shop', branch: 'main', cwd: '/work/shop' }, { repo: 'api', branch: 'dev', cwd: '/work/api' }],
    adapters: { Codex: { available: true, count: 1, source: 'x' }, Claude: { available: true, count: 1, source: 'y' } },
    system: null,
    setup: { missing: [] },
    settings: { notifyMacOS: true, lookbackDays: 14 },
    ...over,
  };
}

const url = (id, rest = '') => `/api/tasks/${encodeURIComponent(id)}${rest}`;
const card = (id) => `[data-task-id="${id}"]`;
const board = (page) => page.$$('#board-root [data-task-id]').map((el) => el.dataset.taskId);
const kpis = (page) => ['attention', 'running', 'waiting', 'done'].map((k) => Number(page.text(`#kpi-${k}`)));
const undo = (page) => page.click('.toast-undo-btn');

/** Compare only the named fields: later work may send more. */
function assertBody(request, expected) {
  assert.ok(request, 'a request was sent');
  const actual = Object.fromEntries(Object.keys(expected).map((key) => [key, request.body[key]]));
  assert.deepEqual(actual, expected);
}

const mixed = () => snap([
  task('claude:done', { updatedAt: T0 + 9 }),
  task('claude:review-old', { status: 'attention', actionType: 'review', updatedAt: T0 + 1 }),
  task('claude:review-new', { status: 'attention', actionType: 'review', updatedAt: T0 + 8 }),
  task('codex:wait', { agent: 'Codex', repo: 'api', status: 'waiting', updatedAt: T0 + 7 }),
  task('codex:run', { agent: 'Codex', repo: 'api', status: 'running', updatedAt: T0 + 6 }),
  task('claude:decision', { status: 'attention', actionType: 'decision', updatedAt: T0 + 5 }),
  task('gemini:blocked', { agent: 'Gemini', status: 'attention', actionType: 'blocked', updatedAt: T0 + 4 }),
  task('claude:archived', { status: 'attention', archived: true }),
]);

test('board groups by status, puts the most urgent first and leaves archived tasks out', async (t) => {
  const page = await openPage(t, { snapshot: mixed() });
  assert.deepEqual(board(page), ['gemini:blocked', 'claude:decision', 'claude:review-new', 'claude:review-old',
    'codex:run', 'codex:wait', 'claude:done']);
  assert.deepEqual(kpis(page), [4, 1, 1, 1]);
  assert.equal(page.text('#archive-count'), '1');
  assert.match(page.document.title, /4/);

  await page.click('[data-view="archive"]');
  assert.deepEqual(board(page), ['claude:archived']);
});

test('repo and epic views keep groups together and the chosen view survives a reload', async (t) => {
  const snapshot = mixed();
  snapshot.epics = [{ id: 'e1', name: 'Billing', color: '#123456', description: '' }];
  snapshot.tasks[0].epicId = 'e1';
  snapshot.tasks[1].epicId = 'deleted-epic';
  const page = await openPage(t, { snapshot });
  await page.click('[data-view="repo"]');
  assert.equal(board(page).length, 7);
  const repos = board(page).map((id) => snapshot.tasks.find((x) => x.id === id).repo);
  assert.deepEqual(repos, ['shop', 'shop', 'shop', 'shop', 'shop', 'api', 'api']);
  assert.deepEqual(board(page).slice(-3), ['claude:done', 'codex:run', 'codex:wait']);

  await page.click('[data-view="epic"]');
  assert.equal(board(page)[0], 'claude:done');
  assert.equal(board(page).length, 7, 'a task whose epic is gone is still listed');
  assert.match(page.text('#board-root'), /Billing/);

  const again = await openPage(t, { snapshot, local: page.local });
  assert.deepEqual(board(again), board(page));
});

test('status, agent and text filters combine, survive updates and can be cleared', async (t) => {
  const snapshot = mixed();
  snapshot.tasks[2].note = 'JIRA-77 Refund';
  const page = await openPage(t, { snapshot });
  await page.click('.kpi-card[data-status="attention"]');
  assert.equal(board(page).length, 4);
  await page.click('.chip[data-agent="Claude"]');
  assert.deepEqual(board(page), ['claude:decision', 'claude:review-new', 'claude:review-old']);
  await page.type('#search-input', '  refund ');
  assert.deepEqual(board(page), ['claude:review-new']);
  assert.deepEqual(kpis(page), [4, 1, 1, 1], 'totals ignore filters');

  await page.push(snapshot);
  assert.deepEqual(board(page), ['claude:review-new']);
  assert.equal(page.$('#search-input').value, '  refund ');

  await page.click('#btn-clear-filters');
  assert.equal(board(page).length, 7);
  assert.equal(page.$('#search-input').value, '');
  assert.equal(page.isVisible('#btn-clear-filters'), false);

  await page.click('.kpi-card[data-status="done"]');
  await page.click('.kpi-card[data-status="done"]');
  assert.equal(board(page).length, 7, 'clicking a status again removes it');
});

test('search covers title, repo, branch, summary and note', async (t) => {
  const fields = ['title', 'repo', 'branch', 'summary', 'note'];
  const page = await openPage(t, {
    snapshot: snap(fields.map((field) => task(`claude:${field}`, { [field]: `Needle-${field}` }))),
  });
  for (const field of fields) {
    await page.type('#search-input', `needle-${field}`);
    assert.deepEqual(board(page), [`claude:${field}`], field);
  }
});

test('session text is shown as text and never becomes markup', async (t) => {
  const evil = `"><img data-evil src=x onerror="hack()"><b data-evil>'&amp;`;
  const id = `claude:${evil}`;
  const hostile = task(id, {
    title: `T${evil}`, repo: `R${evil}`, branch: `B${evil}`, cwd: `/w/${evil}`, status: 'attention', actionType: 'decision',
    actionHighlight: `H${evil}`, summary: `S${evil}`, lastUserPrompt: `P${evil}`, epicId: 'e',
    prLinks: [{ url: `https://example.test/${evil}`, label: `L${evil}` }], logs: [`G${evil}`],
    recentTurns: [{ role: 'user', text: `U${evil}`, time: evil }, { role: 'assistant', text: `A${evil}`, time: evil }],
    liveRun: { status: 'done', prompt: `Q${evil}`, logs: [`V${evil}`], model: evil, permissionMode: 'default' },
  });
  const page = await openPage(t, {
    snapshot: snap([hostile], {
      epics: [{ id: 'e', name: `E${evil}`, color: evil, description: `D${evil}` }],
      knownRepos: [{ repo: `K${evil}`, branch: evil, cwd: evil }],
      adapters: { Claude: { available: true, count: 1, source: evil } },
    }),
    routes: {
      [`GET ${url(id, '/git')}`]: { isGitRepo: true, totalFiles: 1, counts: { modified: 1 }, files: [{ code: 'M', path: `F${evil}` }] },
      [`GET ${url(id, `/git/diff?file=${encodeURIComponent(`F${evil}`)}`)}`]: { path: 'F', diff: `+X${evil}\n-Y${evil}\n Z${evil}` },
    },
  });
  const clean = () => assert.deepEqual(page.$$('[data-evil], [onerror]').map((el) => el.localName), []);
  const shows = (where, prefixes) => {
    for (const p of prefixes) assert.ok(page.text(where).includes(p + evil), `${where} shows ${p}`);
  };
  clean();
  shows('#board-root', ['T', 'R', 'B', 'H', 'P', 'L', 'E']);
  for (const view of ['repo', 'epic']) {
    await page.click(`[data-view="${view}"]`);
    clean();
  }
  shows('#board-root', ['D']);

  await page.click('#board-root [data-task-id]');
  await page.click('#drawer-git-files [data-diff-file]');
  clean();
  shows('#detail-drawer', ['T', 'R', 'S', 'G', 'U', 'A', 'V', 'E', 'F', 'X', 'Y', 'Z']);
  await page.click('#btn-close-drawer');

  await page.click('#btn-new-task');
  clean();
  assert.equal(page.$('#new-task-repo-select').value, evil);
});

test('acknowledge and wait on a card send the change without opening it, and undo restores it', async (t) => {
  const before = task('claude:a', { status: 'attention', actionType: 'review', statusOverride: 'attention' });
  const page = await openPage(t, { snapshot: snap([before, task('claude:w', { status: 'waiting' }),
    task('claude:r', { status: 'running' }), task('claude:d')]) });

  await page.click('[data-ack-id="claude:a"]');
  const patches = () => page.sent('PATCH', url('claude:a'));
  assertBody(patches()[0], { acknowledgedAt: before.updatedAt, statusOverride: null });
  assert.equal(page.isVisible('#detail-drawer'), false);
  await undo(page);
  assertBody(patches()[1], { acknowledgedAt: null, statusOverride: 'attention' });
  await page.advance(60_000);
  assert.equal(page.$$('#toast-container button').length, 0, 'the undo offer expires');

  await page.push(page.snapshot);
  await page.click('[data-wait-id="claude:a"]');
  assertBody(patches()[2], { statusOverride: 'waiting', acknowledgedAt: null });
  await undo(page);
  assertBody(patches()[3], { acknowledgedAt: null, statusOverride: 'attention' });

  assert.deepEqual(page.$$('[data-ack-id]').map((el) => el.dataset.ackId), ['claude:a', 'claude:w']);
  assert.deepEqual(page.$$('[data-wait-id]').map((el) => el.dataset.waitId), ['claude:a']);
});

test('a card opens its details, and changed files open their diff', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, {
    snapshot: snap([task(id, { fullSummary: 'Long summary', logs: ['log line'], recentTurns: [{ role: 'user', text: 'Hello turn', time: '10:00' }] }),
      task('gemini:g', { agent: 'Gemini' })]),
    routes: {
      [`GET ${url(id, '/git')}`]: { isGitRepo: true, totalFiles: 1, counts: { modified: 1 }, files: [{ code: 'M', path: 'src/a b.js' }] },
      [`GET ${url(id, '/git/diff?file=src%2Fa%20b.js')}`]: { path: 'src/a b.js', diff: '@@ -1 +1 @@\n-old\n+new' },
    },
  });
  assert.equal(page.isVisible('#detail-drawer'), false);
  await page.click(card(id));
  assert.equal(page.isVisible('#detail-drawer'), true);
  for (const text of [`Title ${id}`, 'shop', 'main', '/work/shop', 'Long summary', 'log line', 'Hello turn', 'src/a b.js']) {
    assert.ok(page.text('#detail-drawer').includes(text), text);
  }
  assert.equal(page.isVisible('#drawer-prompt-form'), true);

  await page.click('[data-diff-file]');
  assert.match(page.text('#drawer-git-diff-body'), /-old[\s\S]*\+new/);
  await page.click('#btn-close-diff');
  assert.equal(page.isVisible('#drawer-git-diff-body'), false);

  await page.click('#btn-close-drawer');
  assert.equal(page.isVisible('#detail-drawer'), false);
  await page.click(card('gemini:g'));
  assert.equal(page.isVisible('#drawer-prompt-form'), false, 'Gemini app sessions cannot receive follow-ups');
});

test('a slow git answer for a previous task does not replace the current one', async (t) => {
  let answerA;
  const page = await openPage(t, {
    snapshot: snap([task('claude:a'), task('claude:b')]),
    routes: {
      [`GET ${url('claude:a', '/git')}`]: () => new Promise((resolve) => { answerA = resolve; }),
      [`GET ${url('claude:b', '/git')}`]: { isGitRepo: true, totalFiles: 1, counts: {}, files: [{ code: 'M', path: 'b.js' }] },
    },
  });
  await page.click(card('claude:a'));
  await page.click('#btn-close-drawer');
  await page.click(card('claude:b'));
  answerA({ isGitRepo: true, totalFiles: 1, counts: {}, files: [{ code: 'M', path: 'a.js' }] });
  await page.settle();
  assert.match(page.text('#drawer-git-files'), /b\.js/);
  assert.doesNotMatch(page.text('#drawer-git-files'), /a\.js/);
});

test('detail edits send only that change and can be undone', async (t) => {
  const id = 'claude:a';
  const now = task(id, { status: 'attention', actionType: 'review', epicId: 'e1', customTitle: 'Mine', acknowledgedAt: 5 });
  const page = await openPage(t, { snapshot: snap([now], { epics: [{ id: 'e1', name: 'One' }, { id: 'e2', name: 'Two' }] }) });
  const patched = async (expected, reverted) => {
    const all = page.sent('PATCH', url(id));
    assertBody(all[all.length - 1], expected);
    await undo(page);
    const after = page.sent('PATCH', url(id));
    assert.equal(after.length, all.length + 1);
    assertBody(after[after.length - 1], reverted);
    await page.advance(60_000);
  };
  await page.click(card(id));
  assert.equal(page.$('#drawer-epic-select').value, 'e1');
  await page.choose('#drawer-epic-select', 'e2');
  await patched({ epicId: 'e2' }, { epicId: 'e1' });
  await page.choose('#drawer-status-select', 'waiting');
  await patched({ statusOverride: 'waiting' }, { statusOverride: null, acknowledgedAt: 5 });

  await page.click('#btn-edit-title');
  assert.equal(page.$('#drawer-title-input').value, now.title);
  await page.type('#drawer-title-input', ' New name ');
  await page.click('#drawer-title-form [type="submit"]');
  assert.equal(page.text('#drawer-title-text'), 'New name');
  await patched({ customTitle: 'New name' }, { customTitle: 'Mine' });

  await page.click('#btn-drawer-done');
  assert.equal(page.isVisible('#detail-drawer'), false);
  await patched({ acknowledgedAt: now.updatedAt, statusOverride: null }, { acknowledgedAt: 5, statusOverride: null });

  await page.click(card(id));
  await page.click('#btn-drawer-archive');
  assert.equal(page.isVisible('#detail-drawer'), false);
  await patched({ archived: true }, { archived: false });
});

test('a note is saved once after typing stops', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('claude:a', { note: 'old' })]) });
  await page.click(card('claude:a'));
  assert.equal(page.$('#drawer-note').value, 'old');
  await page.type('#drawer-note', 'new');
  await page.type('#drawer-note', 'new note');
  assert.equal(page.sent('PATCH').length, 0);
  await page.advance(5000);
  assert.deepEqual(page.sent('PATCH').map((r) => [r.path, r.body.note]), [[url('claude:a'), 'new note']]);
});

test('notes of two tasks written in quick succession are both saved', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('claude:a', { note: 'old' }), task('claude:b')]) });
  await page.click(card('claude:a'));
  await page.type('#drawer-note', 'for a');
  await page.click(card('claude:b'));
  assert.equal(page.$('#drawer-note').value, '');
  await page.type('#drawer-note', 'for b');
  await page.click(card('claude:a'));
  assert.equal(page.$('#drawer-note').value, 'for a', 'the unsaved note is still there');
  await page.advance(5000);
  assert.deepEqual(page.sent('PATCH').map((r) => [r.path, r.body.note]),
    [[url('claude:a'), 'for a'], [url('claude:b'), 'for b']]);
  await page.click(card('claude:b'));
  assert.equal(page.$('#drawer-note').value, 'for b');
});

test('a note typed just before a new session gets its real ID is saved there', async (t) => {
  const run = { status: 'running', prompt: 'x', logs: [], temporaryId: 'codex:new' };
  const page = await openPage(t, { snapshot: snap([task('codex:new', { agent: 'Codex', liveRun: run, branch: 'main', cwd: '' })]) });
  await page.click(card('codex:new'));
  assert.equal(page.$('#btn-copy-cwd').disabled, true);
  await page.type('#drawer-note', 'keep');
  await page.push(snap([task('codex:real', { agent: 'Codex', liveRun: run, branch: 'feature', cwd: '/work/tree' })]));
  await page.advance(5000);
  assert.deepEqual(page.sent('PATCH').map((r) => [r.path, r.body.note]), [[url('codex:real'), 'keep']]);
  assert.match(page.text('#drawer-repo-branch'), /feature/);
  assert.equal(page.text('#drawer-cwd'), '/work/tree');
  assert.equal(page.$('#btn-copy-cwd').disabled, false);
});

test('an image that finishes uploading late is not added to another task or form', async (t) => {
  let finish;
  const page = await openPage(t, { snapshot: snap([task('claude:a'), task('claude:b')]),
    routes: { 'POST /api/uploads': () => new Promise((resolve) => { finish = resolve; }) } });
  const image = [{ name: 'a.png', type: 'image/png', content: 'AAAA' }];
  const uploaded = { name: 'a.png', path: '/uploads/a.png' };
  await page.click(card('claude:a'));
  await page.attach('#drawer-image-file', [...image, ...image]);
  await page.click(card('claude:b'));
  finish(uploaded);
  await page.settle();
  assert.equal(page.$$('#drawer-image-list .image-chip').length, 0);
  finish(uploaded);
  await page.settle();
  await page.attach('#drawer-image-file', image);
  finish(uploaded);
  await page.settle();
  assert.equal(page.$$('#drawer-image-list .image-chip').length, 1);
  await page.click(card('claude:a'));
  assert.equal(page.$$('#drawer-image-list .image-chip').length, 2, 'both wait in the box they were attached to');

  await page.click('#btn-new-task');
  await page.attach('#new-task-image-file', image);
  await page.click('#btn-close-new-task');
  await page.click('#btn-new-task');
  finish(uploaded);
  await page.settle();
  assert.equal(page.$$('#new-task-image-list .image-chip').length, 0);
});

test('an image on its way is kept when its details are closed or its message is sent', async (t) => {
  const finishes = [];
  const local = {};
  let answer;
  const image = [{ name: 'a.png', type: 'image/png', content: 'AAAA' }];
  const finish = async (page, name) => { finishes.shift()({ name, path: `/uploads/${name}` }); await page.settle(); };
  const routes = { 'POST /api/uploads': () => new Promise((resolve) => { finishes.push(resolve); }),
    [`POST ${url('claude:a', '/prompt')}`]: () => new Promise((resolve) => { answer = resolve; }) };
  const snapshot = snap([task('claude:a', { lastSettings: { permissionMode: 'default', model: '', reasoningEffort: '' } }), task('claude:b')], SOURCES);
  const page = await openPage(t, { snapshot, local, routes });
  const chips = (p = page) => p.$$('#drawer-image-list .image-chip').length;
  // Nothing else was written: the choices of the box are kept with it.
  await page.click(card('claude:a'));
  await page.choose('#drawer-permission-mode', 'readonly');
  await page.attach('#drawer-image-file', image);
  await page.click('#btn-close-drawer');
  await finish(page, '1.png');
  const next = await openPage(t, { snapshot, local });
  await next.click(card('claude:a'));
  assert.deepEqual([chips(next), next.$('#drawer-permission-mode').value], [1, 'readonly']);
  // Opened again before the image is there, the box still says what was picked, and another tab's text stays as it is.
  const shared = {};
  const [one, two] = [await openPage(t, { snapshot, local: shared, routes }), await openPage(t, { snapshot, local: shared })];
  await one.click(card('claude:a'));
  await one.choose('#drawer-permission-mode', 'readonly');
  await one.attach('#drawer-image-file', image);
  await one.click('#btn-close-drawer');
  await one.click(card('claude:a'));
  assert.equal(one.$('#drawer-permission-mode').value, 'readonly');
  await one.click('#btn-close-drawer');
  await two.click(card('claude:a'));
  await two.type('#drawer-prompt-input', 'of two');
  await finish(one, '0.png');
  await two.storageChanged();
  assert.deepEqual([chips(two), two.$('#drawer-prompt-input').value, draftKeys(shared).length], [0, 'of two', 2]);
  // Its box is open again, with a text that was written meanwhile.
  await page.click(card('claude:a'));
  await page.attach('#drawer-image-file', image);
  await page.click(card('claude:b'));
  await page.click(card('claude:a'));
  await page.type('#drawer-prompt-input', 'go');
  await finish(page, '2.png');
  assert.deepEqual([chips(), page.$('#drawer-prompt-input').value], [2, 'go']);
  // It was not ready when the message left, whether the box stays open or not.
  for (const leave of [false, true]) {
    await page.type('#drawer-prompt-input', 'go');
    await page.click('#btn-send-prompt');
    await page.attach('#drawer-image-file', image);
    if (leave) {
      await finish(page, 'early.png');
      await page.click('#btn-close-drawer');
    }
    answer({ ok: true });
    await page.settle();
    if (!leave) await finish(page, '3.png');
    await page.push(snapshot);
    if (leave) await page.click(card('claude:a'));
    assert.deepEqual([chips(), page.$('#drawer-prompt-input').value], [1, ''], String(leave));
  }
  // An image that left with the message does not come back with the one that is still on its way.
  await page.type('#drawer-prompt-input', 'go');
  await page.attach('#drawer-image-file', image);
  await page.click('#btn-send-prompt');
  await page.click('#btn-close-drawer');
  answer({ ok: true });
  await page.settle();
  await page.push(snapshot);
  await page.click(card('claude:a'));
  assert.equal(chips(), 0);
  await finish(page, '4.png');
  assert.deepEqual([chips(), page.$('#drawer-prompt-input').value], [1, '']);
  // Another tab sent what was there already. Only the image on its way comes, and the others keep their previews.
  const both = {};
  const [left, right] = [await openPage(t, { snapshot, local: both, routes }), await openPage(t, { snapshot, local: both })];
  await left.click(card('claude:a'));
  await left.type('#drawer-prompt-input', 'hello');
  await left.attach('#drawer-image-file', image);
  await finish(left, 'x.png');
  await left.attach('#drawer-image-file', image);
  await left.click('#btn-close-drawer');
  await right.click(card('claude:a'));
  await right.click('#btn-send-prompt');
  assert.deepEqual(right.sent('POST', '/prompt')[0].body.images, ['/uploads/x.png']);
  await left.storageChanged();
  await left.click(card('claude:a'));
  assert.equal(chips(left), 0);
  await finish(left, 'late.png');
  assert.deepEqual([chips(left), left.$('#drawer-prompt-input').value], [1, '']);
  await left.attach('#drawer-image-file', image);
  await left.click('#btn-close-drawer');
  await finish(left, 'later.png');
  await left.click(card('claude:a'));
  assert.equal(left.$$('#drawer-image-list .image-chip img').length, 2);
  // The box never holds more than four.
  for (let i = 0; i < 3; i++) { await page.attach('#drawer-image-file', image); await finish(page, `x${i}.png`); }
  assert.equal(chips(), 4);
  // Its session takes no messages any more: it joins the ones that wait for it.
  await page.click(card('claude:b'));
  await page.attach('#drawer-image-file', image);
  await page.click('#btn-close-drawer');
  await page.push(snap([task('claude:a'), task('claude:b', GONE.sourceDeleted)], SOURCES));
  await finish(page, 'late.png');
  const back = page.sent('POST', '/queue/return').map((r) => [r.path, r.body.prompt, r.body.images]);
  assert.deepEqual(back, [[url('claude:b', '/queue/return'), '', ['/uploads/late.png']]]);
});

test('a live update while sending does not allow the same follow-up twice', async (t) => {
  const id = 'claude:a';
  let finish;
  const page = await openPage(t, { snapshot: snap([task(id), task('claude:b')]),
    routes: { [`POST ${url(id, '/prompt')}`]: () => new Promise((resolve) => { finish = resolve; }) } });
  await page.click(card(id));
  await page.type('#drawer-prompt-input', 'once');
  await page.click('#btn-send-prompt');
  await page.push(page.snapshot);
  assert.equal(page.$('#btn-send-prompt').disabled, true);
  await page.press('#drawer-prompt-input', 'Enter', { metaKey: true });
  assert.equal(page.sent('POST', '/prompt').length, 1);

  await page.click(card('claude:b'));
  assert.equal(page.$('#btn-send-prompt').disabled, false, 'another task can be used meanwhile');
  await page.click(card(id));
  assert.equal(page.$('#btn-send-prompt').disabled, true);
  finish(new Error('offline'));
  await page.settle();
  assert.equal(page.$('#btn-send-prompt').disabled, false);
});

test('the first load is tried again until the server answers', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('claude:a')]), routes: { 'GET /api/state': new Error('offline') } });
  assert.deepEqual(board(page), []);
  await page.advance(3000);
  assert.deepEqual(board(page), []);
  delete page.routes['GET /api/state'];
  await page.advance(3000);
  assert.deepEqual(board(page), ['claude:a']);
  await page.push(snap([task('claude:b')]));
  assert.deepEqual(board(page), ['claude:b']);
});

test('live updates refresh the open details without touching what is being written', async (t) => {
  const id = 'codex:a';
  const first = task(id, { agent: 'Codex', status: 'running', fullSummary: 'Before' });
  const page = await openPage(t, { snapshot: snap([first]) });
  await page.click(card(id));
  await page.type('#drawer-note', 'half a note');
  await page.click('#btn-edit-title');
  await page.type('#drawer-title-input', 'half a title');
  const effort = page.$('#drawer-effort').options.find((o) => o.value).value;
  await page.choose('#drawer-effort', effort);
  await page.choose('#drawer-permission-mode', 'readonly');
  await page.choose('#drawer-model', '__custom__');
  await page.type('#drawer-model-custom', 'my-model');
  await page.type('#drawer-prompt-input', 'half a prompt');
  const prompt = page.$('#drawer-prompt-input');
  prompt.setSelectionRange(2, 6);

  for (const step of [1, 2]) {
    await page.push(snap([{ ...first, title: `Renamed ${step}`, fullSummary: `After ${step}`, status: 'attention', actionType: 'review' }]));
  }
  assert.match(page.text(card(id)), /Renamed 2/);
  assert.equal(page.text('#drawer-title-text'), 'Renamed 2');
  assert.match(page.text('#drawer-summary'), /After 2/);
  assert.equal(page.$('#drawer-prompt-input'), prompt, 'the field itself is not rebuilt');
  assert.equal(page.document.activeElement, prompt);
  assert.deepEqual([prompt.value, prompt.selectionStart, prompt.selectionEnd], ['half a prompt', 2, 6]);
  const values = ['#drawer-note', '#drawer-title-input', '#drawer-effort', '#drawer-permission-mode', '#drawer-model', '#drawer-model-custom'];
  assert.deepEqual(values.map((s) => page.$(s).value), ['half a note', 'half a title', effort, 'readonly', '__custom__', 'my-model']);
  assert.equal(page.isVisible('#drawer-title-input'), true);
  assert.equal(page.isVisible('#drawer-model-custom'), true);
});

test('live updates keep a half-filled new task form', async (t) => {
  const page = await openPage(t, { snapshot: snap([], { epics: [{ id: 'e1', name: 'One' }] }) });
  await page.click('#btn-new-task');
  await page.click('[data-new-agent="Claude"]');
  await page.choose('#new-task-repo-select', '/work/api');
  await page.choose('#new-task-epic', 'e1');
  await page.choose('#new-task-permission', 'readonly');
  await page.type('#new-task-prompt', 'half a task');
  await page.push(snap([task('claude:x')], { knownRepos: [{ repo: 'other', branch: 'main', cwd: '/other' }] }));
  assert.deepEqual(['#new-task-repo-select', '#new-task-epic', '#new-task-permission', '#new-task-prompt'].map((s) => page.$(s).value),
    ['/work/api', 'e1', 'readonly', 'half a task']);
  assert.equal(page.isVisible('#new-task-modal'), true);
});

test('another task starts with an empty prompt and never inherits automatic approval', async (t) => {
  const run = (permissionMode) => ({ status: 'done', prompt: 'p', logs: [], permissionMode });
  const page = await openPage(t, { snapshot: snap([
    task('claude:a'),
    task('claude:auto', { liveRun: run('workspace_auto') }),
    task('claude:ro', { liveRun: run('readonly') }),
  ]) });
  await page.click(card('claude:a'));
  await page.type('#drawer-prompt-input', 'for a');
  await page.choose('#drawer-permission-mode', 'workspace_auto');
  for (const [id, mode] of [['claude:auto', 'default'], ['claude:ro', 'readonly']]) {
    await page.click('#btn-close-drawer');
    await page.click(card(id));
    assert.equal(page.$('#drawer-prompt-input').value, '');
    assert.equal(page.$('#drawer-permission-mode').value, mode, id);
  }
});

test('a follow-up sends the text and chosen settings, then clears', async (t) => {
  const id = 'codex:a';
  const page = await openPage(t, {
    snapshot: snap([task(id, { agent: 'Codex' })]),
    routes: { 'POST /api/uploads': (body) => ({ name: body.name, path: `/uploads/${body.name}` }) },
  });
  await page.click(card(id));
  await page.type('#drawer-prompt-input', '   ');
  await page.press('#drawer-prompt-input', 'Enter', { metaKey: true });
  assert.equal(page.sent('POST').length, 0, 'blank text is not sent');

  const pick = (selector) => page.$(selector).options.find((o) => o.value && o.value !== '__custom__').value;
  const [model, reasoningEffort] = [pick('#drawer-model'), pick('#drawer-effort')];
  await page.choose('#drawer-model', model);
  await page.choose('#drawer-effort', reasoningEffort);
  await page.choose('#drawer-permission-mode', 'workspace_auto');
  await page.attach('#drawer-image-file', [{ name: 'a.png', type: 'image/png', content: 'AAAA' }, { name: 'b.txt', type: 'text/plain' }]);
  assert.match(page.sent('POST', '/api/uploads')[0].body.dataUrl, /^data:image\/png/);
  await page.type('#drawer-prompt-input', '  go on\nplease ');
  await page.press('#drawer-prompt-input', 'Enter');
  assert.equal(page.sent('POST', '/prompt').length, 0, 'a bare Enter does not send');
  await page.press('#drawer-prompt-input', 'Enter', { ctrlKey: true });

  assert.deepEqual(page.sent('POST', '/prompt').map((r) => r.path), [url(id, '/prompt')]);
  assertBody(page.sent('POST', '/prompt')[0],
    { prompt: 'go on\nplease', permissionMode: 'workspace_auto', model, reasoningEffort, images: ['/uploads/a.png'] });
  assert.equal(page.$('#drawer-prompt-input').value, '');
  assert.equal(page.isVisible('#drawer-image-list'), false);
});

test('a failed follow-up keeps the text and image so it can be sent again', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, {
    snapshot: snap([task(id)]),
    routes: {
      'POST /api/uploads': { name: 'a.png', path: '/uploads/a.png' },
      [`POST ${url(id, '/prompt')}`]: new Error('CLI missing'),
    },
  });
  await page.click(card(id));
  await page.choose('#drawer-model', '__custom__');
  await page.type('#drawer-prompt-input', 'try this');
  await page.click('#btn-send-prompt');
  assert.equal(page.sent('POST', '/prompt').length, 0, 'a custom model needs a name');
  await page.type('#drawer-model-custom', ' my-model ');
  await page.attach('#drawer-image-file', [{ name: 'a.png', type: 'image/png', content: 'AAAA' }]);
  await page.click('#btn-send-prompt');
  assert.match(page.text('#toast-container'), /CLI missing/);
  assert.equal(page.$('#drawer-prompt-input').value, 'try this');

  page.routes[`POST ${url(id, '/prompt')}`] = {};
  await page.click('#btn-send-prompt');
  const sent = page.sent('POST', '/prompt');
  assert.equal(sent.length, 2);
  for (const request of sent) assertBody(request, { prompt: 'try this', model: 'my-model', images: ['/uploads/a.png'] });
});

test('an image attached while a follow-up is being sent is kept for the next one', async (t) => {
  const id = 'claude:a';
  let finish;
  let uploads = 0;
  const page = await openPage(t, { snapshot: snap([task(id)]), routes: {
    'POST /api/uploads': () => { uploads += 1; return { name: `${uploads}.png`, path: `/uploads/${uploads}.png` }; },
    [`POST ${url(id, '/prompt')}`]: () => new Promise((resolve) => { finish = resolve; }),
  } });
  const image = [{ name: 'a.png', type: 'image/png', content: 'AAAA' }];
  await page.click(card(id));
  await page.type('#drawer-prompt-input', 'first');
  await page.attach('#drawer-image-file', image);
  await page.click('#btn-send-prompt');
  await page.attach('#drawer-image-file', image);
  finish({});
  await page.settle();
  assert.deepEqual(page.$$('#drawer-image-list .image-chip-name').map((el) => el.textContent), ['2.png']);
  await page.push(page.snapshot);
  await page.type('#drawer-prompt-input', 'second');
  await page.click('#btn-send-prompt');
  finish({});
  await page.settle();
  assert.equal(page.$$('#drawer-image-list .image-chip').length, 0);
  const [first, second] = page.sent('POST', '/prompt');
  assertBody(first, { prompt: 'first', images: ['/uploads/1.png'] });
  assertBody(second, { prompt: 'second', images: ['/uploads/2.png'] });
});

const runningTask = (id, over = {}) => task(id, { status: 'running',
  liveRun: { status: 'running', prompt: 'working on it', logs: ['step 1'], permissionMode: 'default' }, ...over });
const waiting = (held, ...prompts) => ({ held, ended: 7, error: '', max: 5, items: prompts.map((prompt, i) => ({ id: `q${i + 1}`, prompt, images: 0 })) });

test('a follow-up to a running task waits in the queue, and the run can be stopped', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, { snapshot: snap([runningTask(id)]), routes: { [`POST ${url(id, '/queue')}`]: { ok: true } } });
  await page.click(card(id));
  assert.equal(page.isVisible('#drawer-queue'), false);
  assert.match(page.text('#drawer-live-run'), /working on it[\s\S]*step 1/);
  await page.type('#drawer-prompt-input', 'later');
  await page.click('#btn-send-prompt');
  assertBody(page.sent('POST', url(id, '/queue'))[0], { prompt: 'later', permissionMode: 'default', images: [] });
  assert.equal(page.$('#drawer-prompt-input').value, '');
  assert.equal(page.$('#btn-send-prompt').disabled, false, 'another one can follow');
  await page.click('#btn-stop-run');
  assert.equal(page.sent('POST', url(id, '/stop')).length, 1);

  await page.push(snap([task(id, { status: 'attention', liveRun: { ...runningTask(id).liveRun, status: 'stopped' } })]));
  assert.equal(page.isVisible('#btn-stop-run'), false);
  await page.type('#drawer-prompt-input', 'next');
  await page.click('#btn-send-prompt');
  assert.equal(page.sent('POST', '/prompt').length, 1, 'without a run it is sent at once');
});

test('"deliver now" sends one waiting message to the run, and only when the run can take it', async (t) => {
  const id = 'claude:a';
  const queue = waiting(null, 'one', 'two', 'three');
  queue.items.forEach((item, i) => { item.permissionMode = i === 2 ? 'readonly' : 'default'; });
  const show = (live, over = {}) => {
    const shown = runningTask(id, { queue: { ...queue, ...over } });
    Object.assign(shown.liveRun, { steerable: true }, live);
    return snap([shown]);
  };
  const buttons = () => page.$$('[data-queue-now]').map((el) => el.disabled);
  const note = () => page.text('#drawer-queue .queue-head .muted');
  const page = await openPage(t, { snapshot: show(), routes: { [`POST ${url(id, '/queue/q2')}`]: { ok: true } } });
  await page.click(card(id));
  assert.deepEqual(buttons(), [false, false, true], 'another permission waits for the end');
  // The reason is text on the page, for whoever cannot hover: it comes before the button and describes it.
  const reasons = () => page.$$('#drawer-queue .queue-why');
  const explained = () => {
    assert.equal(reasons().length, 1, 'only where the permission differs');
    const [why] = reasons();
    assert.match(why.textContent, /읽기 전용.*권한이 달라/);
    const row = why.closest('li');
    assert.match(row.textContent, /three/);
    const button = row.querySelector('[data-queue-now]');
    assert.equal(button.getAttribute('aria-describedby'), why.id);
    assert.ok(row.children.indexOf(why) < row.children.indexOf(button));
  };
  explained();
  const order = note();
  await page.click('[data-queue-now="q2"]');
  assert.equal(page.sent('POST', url(id, '/queue/q2')).length, 1);

  await page.push(show({}, { items: queue.items.map((item, i) => (i === 1 ? { ...item, now: true } : item)) }));
  const going = page.$('#drawer-queue .is-going');
  assert.match(going.textContent, /two/);
  assert.equal(going.querySelectorAll('button').length, 0, 'nothing more can be done with it');
  assert.equal(buttons().length, 2);
  assert.notEqual(note(), order);

  const notes = new Set([order, note()]);
  for (const kind of [undefined, 'question']) {
    await page.push(show({ approval: { kind, detail: 'ls', token: 'x', questions: kind && [{ question: 'Which?', options: [{ label: 'A' }] }] } }));
    assert.deepEqual(buttons(), [true, true, true]);
    explained(); // an answer does not enable this one
    assert.equal(page.$('[data-queue-edit="q1"]').disabled, false);
    notes.add(note());
  }
  assert.equal(notes.size, 4, 'each state says why');

  await page.push(show({ steerable: false }));
  assert.deepEqual([buttons(), reasons().length], [[], 0]);
  await page.push(show({}, { held: 'stopped' }));
  assert.deepEqual([buttons(), reasons().length], [[], 0]);
});

test('a scheduled run still takes no follow-up', async (t) => {
  const id = 'claude:a';
  const running = runningTask(id);
  running.liveRun.scheduleRunId = 'r1';
  const page = await openPage(t, { snapshot: snap([running]) });
  await page.click(card(id));
  assert.equal(page.$('#drawer-prompt-input').disabled, true);
  assert.equal(page.$('#btn-send-prompt').disabled, true);
});

test('a task that a schedule started shows its waiting messages, which the list leaves out', async (t) => {
  const id = 'claude:a';
  const listed = runningTask(id, { scheduleRunId: 'r1' });
  const page = await openPage(t, { snapshot: snap([listed]), routes: { [`GET ${url(id, '/detail')}`]: { ...listed, queue: waiting(null, 'one') } } });
  await page.click(card(id));
  assert.equal(page.$$('#drawer-queue .queue-text').length, 1);
  await page.push(snap([listed]));
  assert.equal(page.$$('#drawer-queue .queue-text').length, 1);
  await page.type('#drawer-prompt-input', 'two');
  await page.click('#btn-send-prompt');
  assert.equal(page.sent('POST', url(id, '/queue')).length, 1);
});

test('waiting messages are shown in order, and a full queue takes no more', async (t) => {
  const id = 'claude:a';
  const queue = waiting(null, '<b>one</b>', 'two');
  const page = await openPage(t, { snapshot: snap([runningTask(id, { queue })]) });
  await page.click(card(id));
  assert.deepEqual(page.$$('#drawer-queue .queue-text').map((el) => el.textContent), ['<b>one</b>', 'two']);
  assert.equal(page.$$('[data-queue-resume]').length, 0);
  // Between two runs the order still counts.
  await page.push(snap([task(id, { queue })]));
  await page.type('#drawer-prompt-input', 'three');
  await page.click('#btn-send-prompt');
  assert.equal(page.sent('POST', '/prompt').length, 0);
  assert.equal(page.sent('POST', '/queue').length, 1);
  await page.push(snap([runningTask(id, { queue: waiting(null, '1', '2', '3', '4', '5') })]));
  assert.equal(page.$('#btn-send-prompt').disabled, true);
});

test('held messages say why, let the question be answered first and go on when asked', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, { snapshot: snap([task(id, { status: 'attention', queue: waiting('question', 'go ahead') })]) });
  const resume = `POST ${url(id, '/queue/resume')}`;
  page.routes[resume] = { ok: true };
  await page.click(card(id));
  assert.ok(page.$('#drawer-queue').classList.contains('is-held'));
  const reasons = new Set();
  for (const held of ['question', 'stopped', 'error', 'restart', 'external', 'unsure', 'refused']) {
    await page.push(snap([task(id, { status: 'attention', queue: { ...waiting(held, 'go ahead'), error: held === 'refused' ? 'WHY' : '' } })]));
    reasons.add(page.text('#drawer-queue .queue-reason'));
  }
  assert.equal(reasons.size, 7);
  assert.match([...reasons].at(-1), /WHY/);
  await page.type('#drawer-prompt-input', 'the answer');
  await page.click('#btn-send-prompt');
  assertBody(page.sent('POST', '/prompt')[0], { prompt: 'the answer' });
  await page.click('[data-queue-resume]');
  assert.equal(page.sent('POST', url(id, '/queue/resume')).length, 1);
  assertBody(page.sent('POST', url(id, '/queue/resume'))[0], { held: 'refused', first: 'q1', ended: 7 });
});

test('editing brings a waiting message back with its choices, deleting drops it', async (t) => {
  const id = 'claude:a';
  const item = { id: 'q1', prompt: 'one', images: ['/uploads/a.png'], permissionMode: 'readonly', model: 'model-a', reasoningEffort: 'high' };
  const page = await openPage(t, { snapshot: snap([runningTask(id, { queue: waiting(null, 'one', 'two') })]), routes: {
    [`DELETE ${url(id, '/queue/q1')}`]: { item }, [`DELETE ${url(id, '/queue/q2')}`]: { item: { ...item, id: 'q2', prompt: 'two' } },
  } });
  await page.click(card(id));
  await page.click('[data-queue-delete="q2"]');
  assert.equal(page.$('#drawer-prompt-input').value, '');
  await page.click('[data-queue-edit="q1"]');
  assert.equal(page.$('#drawer-prompt-input').value, 'one');
  await page.click('#btn-send-prompt');
  assertBody(page.sent('POST', '/queue')[0], { prompt: 'one', images: ['/uploads/a.png'], permissionMode: 'readonly', model: 'model-a', reasoningEffort: 'high' });

  await page.type('#drawer-prompt-input', 'mine');
  await page.click('[data-queue-edit="q1"]');
  assert.equal(page.$('#drawer-prompt-input').value, 'mine\none', 'what was being written stays');
});

test('a card whose record is gone shows its waiting messages to copy or delete, never to send', async (t) => {
  const cards = [['claude:a', 'Claude'], ['codex:b', 'Codex'], ['agy:c', 'Gemini']].flatMap(([id, agent]) => [
    task(id, { agent, status: 'attention', recoveryOnly: true, recovery: { id: 'r', ready: false, reason: 'history' } }),
    task(`${id}2`, { agent, source: id.startsWith('agy') ? 'agy' : undefined, archived: true, sourceDeleted: true, sourceUnavailable: true }),
  ]);
  const show = (held, ...prompts) => snap(cards.map((item) => ({ ...item, queue: waiting(held, ...prompts) })));
  const page = await openPage(t, { snapshot: show('restart', '<b>one</b>\nmore', 'two') });
  const kinds = new Set();
  for (const { id, archived } of cards) {
    await page.push(show('restart', '<b>one</b>\nmore', 'two'));
    await page.click(`[data-view="${archived ? 'archive' : 'status'}"]`);
    await page.click(card(id));
    page.routes[`DELETE ${url(id, '/queue/q1')}`] = { item: { id: 'q1', prompt: 'one' } };
    page.routes[`DELETE ${url(id, '/queue/q2')}`] = { item: { id: 'q2', prompt: 'two' } };
    assert.equal(page.isVisible('#drawer-prompt-form'), false, id);
    assert.equal(page.isVisible('#drawer-queue'), true, id);
    assert.deepEqual(page.$$('#drawer-queue .queue-text').map((el) => el.textContent), ['<b>one</b>\nmore', 'two']);
    assert.equal(page.$$('[data-queue-resume], [data-queue-edit], [data-queue-now]').length, 0, id);
    kinds.add(page.text('#drawer-queue .queue-reason'));
    await page.click('[data-queue-copy="q1"]');
    assert.equal(page.clipboard, '<b>one</b>\nmore');
    assert.equal(page.sent('DELETE', url(id, '/queue/q1')).length, 0, 'copying keeps it');
    page.$('[data-queue-delete="q1"]').focus();
    await page.click('[data-queue-delete="q1"]');
    assert.equal(page.sent('DELETE', url(id, '/queue/q1')).length, 1);
    assert.equal(page.document.activeElement.id, 'drawer-queue', 'the prompt box is hidden');
    await page.push(show('restart', 'two'));
    await page.click('[data-queue-delete="q1"]');
    assert.equal(page.sent('DELETE', url(id, '/queue/q1')).length, 1, 'a double click does not delete what moved into its place');
    await page.advance(500);
    page.$('[data-queue-delete="q1"]').focus();
    await page.click('[data-queue-delete="q1"]');
    assert.equal(page.document.activeElement.id, 'drawer-title');
    assert.equal(page.sent('DELETE', url(id, '/queue/q1')).length, 2);
    await page.advance(500);
    await page.push(snap(cards));
    assert.equal(page.isVisible('#drawer-queue'), false, id);
  }
  assert.equal(kinds.size, 2, 'each kind of card says why');
  // The stand-in focuses anything; a browser needs this to focus the list.
  assert.equal(page.$('#drawer-queue').getAttribute('tabindex'), '-1');
});

test('only a list that just moved ignores Delete, not a slow answer or another task', async (t) => {
  const [a, b] = ['claude:a', 'codex:b'];
  const list = (...ids) => ({ ...waiting('stopped'), items: ids.map((id) => ({ id, prompt: id, images: 0 })) });
  const show = (...ids) => snap([task(a, { queue: list(...ids) }), task(b, { agent: 'Codex', queue: list('b1', 'b2') })]);
  const page = await openPage(t, { snapshot: show('a1', 'a2', 'a3') });
  const press = async (id, item) => {
    await page.click(`[data-queue-delete="${item}"]`);
    return page.sent('DELETE', url(id, `/queue/${item}`)).length;
  };
  for (const item of ['a1', 'a2']) page.routes[`DELETE ${url(a, `/queue/${item}`)}`] = () => new Promise(() => {});
  await page.click(card(a));
  assert.equal(await press(a, 'a1'), 1);
  assert.equal(await press(a, 'a2'), 1, 'the first request was never answered');
  await page.push(show('a2', 'a3'));
  assert.equal(await press(a, 'a3'), 0, 'the list has moved');
  await page.click(card(b));
  page.routes[`DELETE ${url(b, '/queue/b1')}`] = { item: { id: 'b1', prompt: 'b1' } };
  assert.equal(await press(b, 'b1'), 1, 'another task is not held up');
  await page.click(card(a));
  await page.push(show('a3'));
  await page.advance(499);
  assert.equal(await press(a, 'a3'), 0);
  await page.advance(1);
  assert.equal(await press(a, 'a3'), 1);
});

test('a card without a prompt box that can be sent to again does not offer its waiting messages', async (t) => {
  const handed = task('agy:a', { agent: 'Gemini', source: 'agy', handed: true, queue: waiting('stopped', 'one') });
  const page = await openPage(t, { snapshot: snap([handed], { adapters: { Gemini: { available: true, cli: { available: true, terminal: true } } } }) });
  await page.click(card('agy:a'));
  assert.equal(page.isVisible('#drawer-queue'), false);
});

test('unsent text keeps its permission and model, and joined texts get the stricter permission', async (t) => {
  const [a, b] = ['claude:a', 'claude:b'];
  const item = { id: 'q1', prompt: 'one', images: [], permissionMode: 'readonly', model: 'model-a', reasoningEffort: 'high' };
  const page = await openPage(t, { snapshot: snap([runningTask(a, { queue: waiting(null, 'one') }), task(b)]), routes: {
    [`DELETE ${url(a, '/queue/q1')}`]: { item } } });
  const again = async () => { await page.click(card(b)); await page.click(card(a)); };
  await page.click(card(a));
  await page.click('[data-queue-edit="q1"]');
  await page.click(card(b));
  assert.equal(page.$('#drawer-permission-mode').value, 'default', 'it does not follow to the other task');
  await page.click(card(a));
  await page.click('#btn-send-prompt');
  assertBody(page.sent('POST', '/queue')[0], { prompt: 'one', permissionMode: 'readonly', model: 'model-a', reasoningEffort: 'high' });

  await page.choose('#drawer-permission-mode', 'default');
  await page.type('#drawer-prompt-input', 'mine');
  await page.click('[data-queue-edit="q1"]');
  await again();
  await page.click('#btn-send-prompt');
  assertBody(page.sent('POST', '/queue')[1], { prompt: 'mine\none', permissionMode: 'readonly' });
});

test('editing keeps the images that are attached or still on their way, and asks for room first', async (t) => {
  const id = 'claude:a';
  const queue = waiting(null, 'one', 'two');
  queue.items[0].images = 1;
  queue.items[1].images = 3;
  let uploaded;
  const page = await openPage(t, { snapshot: snap([runningTask(id, { queue })]), routes: {
    'POST /api/uploads': () => new Promise((resolve) => { uploaded = resolve; }),
    [`DELETE ${url(id, '/queue/q1')}`]: { item: { id: 'q1', prompt: 'one', images: ['/uploads/q.png'], permissionMode: 'default' } } } });
  await page.click(card(id));
  await page.attach('#drawer-image-file', [{ name: 'mine.png', type: 'image/png' }]);
  await page.click('[data-queue-edit="q1"]');
  uploaded({ name: 'mine.png', path: '/uploads/mine.png' });
  await page.settle();
  await page.click('[data-queue-edit="q2"]');
  assert.equal(page.sent('DELETE', '/queue/q2').length, 0, 'five images do not fit');
  await page.click('#btn-send-prompt');
  assertBody(page.sent('POST', '/queue')[0], { images: ['/uploads/q.png', '/uploads/mine.png'] });
});

test('a strict permission in the box stays when a wider message joins it', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, { snapshot: snap([runningTask(id, { queue: waiting(null, 'one') })]), routes: {
    [`DELETE ${url(id, '/queue/q1')}`]: { item: { id: 'q1', prompt: 'one', images: [], permissionMode: 'workspace_auto' } } } });
  await page.click(card(id));
  await page.type('#drawer-prompt-input', 'only look');
  await page.choose('#drawer-permission-mode', 'readonly');
  await page.click('[data-queue-edit="q1"]');
  assert.equal(page.$('#drawer-permission-mode').value, 'readonly');
});

test('a message taken out for editing and unsent text survive opening another task', async (t) => {
  const [a, b] = ['claude:a', 'claude:b'];
  let answer;
  const page = await openPage(t, { snapshot: snap([runningTask(a, { queue: waiting(null, 'one') }), task(b)]), routes: {
    [`DELETE ${url(a, '/queue/q1')}`]: () => new Promise((resolve) => { answer = resolve; }),
  } });
  await page.click(card(a));
  await page.type('#drawer-prompt-input', 'draft');
  await page.click('[data-queue-edit="q1"]');
  await page.click(card(b));
  assert.equal(page.$('#drawer-prompt-input').value, '');
  answer({ item: { id: 'q1', prompt: 'one', images: [], permissionMode: 'default' } });
  await page.settle();
  assert.equal(page.$('#drawer-prompt-input').value, '');
  await page.click(card(a));
  assert.equal(page.$('#drawer-prompt-input').value, 'draft\none');
});

// The record of a session can go away while one of its waiting messages is being edited.
const GONE = { recoveryOnly: { status: 'attention', recoveryOnly: true, recovery: { id: 'r', ready: false, reason: 'history' } },
  sourceDeleted: { archived: true, sourceDeleted: true, sourceUnavailable: true } };
const EDITED = [['claude:a', { agent: 'Claude' }], ['codex:b', { agent: 'Codex' }], ['agy:c', { agent: 'Gemini', source: 'agy' }]]
  .flatMap(([id, over]) => Object.keys(GONE).map((kind) => ({ id, kind, over, item: { id: 'q1', at: 5, prompt: 'one', permissionMode: 'default', model: '', reasoningEffort: '',
    images: [], ...(over.source ? {} : { images: ['/uploads/a.png'], permissionMode: 'workspace_auto', model: 'model-a', reasoningEffort: 'high' }) } })));
const AGY = { adapters: { Gemini: { available: true, cli: { available: true, terminal: true } } } };

for (const { id, kind, over, item } of EDITED) {
  test(`a message taken out of the queue goes back when its card can no longer send (${id}, ${kind})`, async (t) => {
    const back = `POST ${url(id, '/queue/return')}`;
    const alive = (queue) => snap([task(id, { ...over, queue }), task('claude:z')], AGY);
    const gone = (queue) => snap([task(id, { ...over, ...(kind === 'recoveryOnly' && { source: undefined }), ...GONE[kind], queue }), task('claude:z')], AGY);
    let answer;
    const page = await openPage(t, { snapshot: alive(waiting('stopped', 'one', 'two')), routes: { [back]: { ok: true },
      [`DELETE ${url(id, '/queue/q1')}`]: () => new Promise((resolve) => { answer = resolve; }) } });
    const returned = () => page.sent('POST', '/queue/return').map(({ body: { attempt, ...message } }) => message);
    const input = () => page.$('#drawer-prompt-input').value;
    const edit = async () => { await page.click('[data-queue-edit="q1"]'); answer({ item }); await page.settle(); };

    // The card changes before the answer.
    await page.click(card(id));
    await page.click('[data-queue-edit="q1"]');
    await page.push(gone(waiting('stopped', 'one', 'two')));
    answer({ item });
    await page.settle();
    assert.deepEqual(returned(), [item], 'exactly as it was');
    assert.equal(input(), '');

    // The card changes while the text is being changed.
    await page.push(alive(waiting('stopped', 'one', 'two')));
    await edit();
    assert.equal(input(), 'one');
    await page.type('#drawer-prompt-input', 'one, changed');
    assert.equal(returned().length, 1);
    await page.push(gone(waiting('stopped', 'two')));
    assert.deepEqual(returned()[1], { ...item, prompt: 'one, changed' });
    assert.equal(input(), '');
    await page.push(gone(waiting('stopped', 'one, changed', 'two')));
    assert.equal(returned().length, 2, 'once');

    // The same while another task is open.
    await page.push(alive(waiting('stopped', 'one', 'two')));
    await edit();
    await page.type('#drawer-prompt-input', 'again');
    await page.click(card('claude:z'));
    await page.push(gone(waiting('stopped', 'two')));
    assert.deepEqual(returned()[2], { ...item, prompt: 'again' });
    await page.push(alive(waiting('restart', 'again', 'two')));
    await page.click(card(id));
    assert.equal(input(), '', 'it is in the list now, not in both places');
    assert.equal(page.sent('POST', '/prompt').length, 0);
  });
}

test('a message that could not go back is kept and tried again until the server has it', async (t) => {
  const id = 'claude:a';
  const { item } = EDITED[0];
  const back = `POST ${url(id, '/queue/return')}`;
  const alive = snap([task(id, { queue: waiting('stopped', 'one') })]);
  const gone = snap([task(id, GONE.sourceDeleted)]);
  const page = await openPage(t, { snapshot: alive, routes: { [`DELETE ${url(id, '/queue/q1')}`]: { item }, [back]: new Error('disk full') } });
  const tries = () => page.sent('POST', '/queue/return').map((request) => request.body);
  await page.click(card(id));
  await page.click('[data-queue-edit="q1"]');
  await page.type('#drawer-prompt-input', 'mine');
  await page.push(gone);
  assert.match(page.text('#toast-container'), /disk full/);
  await page.advance(3000);
  assert.equal(tries().length, 2);
  // The server says that messages can be sent again. The page follows once it has heard so too.
  page.routes[back] = Object.assign(new Error('open'), { code: 'queue_open' });
  await page.advance(3000);
  assert.equal(page.$('#drawer-prompt-input').value, '');
  await page.push(alive);
  page.$('#drawer-note').focus();
  await page.advance(3000);
  assert.equal(page.$('#drawer-prompt-input').value, 'mine');
  assert.equal(page.document.activeElement.id, 'drawer-note', 'the user goes on where they are');
  page.routes[back] = { ok: true };
  await page.push(gone);
  assert.equal(tries().length, 5);
  assert.ok(tries().every((body) => body.id === 'q1' && body.prompt === 'mine' && body.images.length === 1));
  assert.deepEqual(new Set(tries().map((body) => body.attempt)).size, 2, 'trying again is the same attempt, a later change of the card is not');
  await page.advance(9000);
  assert.equal(tries().length, 5);
});

test('a reload goes on with a message that could not go back', async (t) => {
  const id = 'claude:a';
  const { item } = EDITED[0];
  const local = {};
  const gone = snap([task(id, GONE.sourceDeleted)]);
  const routes = { [`DELETE ${url(id, '/queue/q1')}`]: { item }, [`POST ${url(id, '/queue/return')}`]: new Error('disk full') };
  const page = await openPage(t, { snapshot: snap([task(id, { queue: waiting('stopped', 'one') })]), local, routes });
  await page.click(card(id));
  await page.click('[data-queue-edit="q1"]');
  await page.type('#drawer-prompt-input', 'mine');
  await page.push(gone);
  const [{ body }] = page.sent('POST', '/queue/return');
  const again = await openPage(t, { snapshot: gone, local, routes: { ...routes, [`POST ${url(id, '/queue/return')}`]: { ok: true } } });
  assert.deepEqual(again.sent('POST', '/queue/return').map((request) => request.body), [body], 'the same attempt');
  assert.equal(body.prompt, 'mine');
  assert.equal('agentclef_returning' in local, false);
});

for (const damaged of ['not json', '5', '[]', '{"x":null}', '{"x":{}}', '{"x":5}']) {
  test(`a damaged record of messages on their way back stops nothing (${damaged})`, async (t) => {
    const id = 'claude:a';
    const local = { agentclef_returning: damaged };
    const page = await openPage(t, { snapshot: snap([task(id, { queue: waiting('stopped', 'one') })]), local,
      routes: { [`DELETE ${url(id, '/queue/q1')}`]: { item: EDITED[0].item }, [`POST ${url(id, '/queue/return')}`]: new Error('disk full') } });
    assert.equal(page.sent('POST', '/queue/return').length, 0);
    if (damaged === 'not json') assert.equal(local.agentclef_returning_damaged, damaged, 'it can still be looked at');
    await page.click(card(id));
    await page.click('[data-queue-edit="q1"]');
    await page.type('#drawer-prompt-input', 'mine');
    await page.push(snap([task(id, GONE.sourceDeleted)]));
    assert.ok(local.agentclef_returning.includes('"mine"'), 'the next message is kept again');
  });
}

test('a message goes back as itself: its choices unless changed, the strictest permission, its own place', async (t) => {
  const id = 'codex:a';
  const over = { agent: 'Codex', lastSettings: { permissionMode: '', unknown: true } };
  const items = { q1: { id: 'q1', at: 1, prompt: 'one', images: [], permissionMode: 'workspace_auto', model: 'odd', reasoningEffort: 'max' },
    q2: { id: 'q2', at: 2, prompt: 'two', images: [], permissionMode: 'readonly', model: '', reasoningEffort: '' } };
  const alive = snap([task(id, { ...over, queue: waiting('stopped', 'one', 'two') })]);
  const gone = snap([task(id, { ...over, ...GONE.sourceDeleted })]);
  const page = await openPage(t, { snapshot: alive, routes: { [`POST ${url(id, '/queue/return')}`]: { ok: true },
    ...Object.fromEntries(Object.values(items).map((item) => [`DELETE ${url(id, `/queue/${item.id}`)}`, () => ({ item })])) } });
  const back = async () => {
    await page.push(gone);
    const { attempt, ...message } = page.sent('POST', '/queue/return').at(-1).body;
    await page.push(alive);
    return message;
  };
  const edit = (name) => page.click(`[data-queue-edit="${name}"]`);
  await page.click(card(id));
  await edit('q1');
  assert.deepEqual(await back(), items.q1, 'nothing was changed');
  await edit('q1');
  await page.choose('#drawer-permission-mode', 'readonly');
  assert.deepEqual(await back(), { ...items.q1, permissionMode: 'readonly' });
  await edit('q1');
  await edit('q2');
  assert.deepEqual(await back(), { ...items.q1, prompt: 'one\ntwo', permissionMode: 'readonly' });
  await edit('q1');
  await page.type('#drawer-prompt-input', '');
  await edit('q2');
  assert.deepEqual(await back(), items.q2, 'not in the place of the one that was dropped');
});

test('an attached image counts too: the stricter permission that is shown goes back with the message', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, { snapshot: snap([task(id, { queue: waiting('stopped', 'one') })]), routes: {
    'POST /api/uploads': { name: 'mine.png', path: '/uploads/mine.png' }, [`POST ${url(id, '/queue/return')}`]: { ok: true },
    [`DELETE ${url(id, '/queue/q1')}`]: { item: { id: 'q1', at: 1, prompt: 'one', images: [], permissionMode: 'workspace_auto' } } } });
  await page.click(card(id));
  await page.choose('#drawer-permission-mode', 'readonly');
  await page.attach('#drawer-image-file', [{ name: 'mine.png', type: 'image/png' }]);
  await page.click('[data-queue-edit="q1"]');
  assert.equal(page.$('#drawer-permission-mode').value, 'readonly');
  await page.push(snap([task(id, GONE.sourceDeleted)]));
  const { body } = page.sent('POST', '/queue/return')[0];
  assert.deepEqual([body.permissionMode, body.images], ['readonly', ['/uploads/mine.png']]);
});

test('what is being sent or was sent does not go to the queue', async (t) => {
  const id = 'claude:a';
  const { item } = EDITED[0];
  let answer;
  const alive = snap([task(id, { queue: waiting('stopped', 'one') })]);
  const gone = snap([task(id, GONE.sourceDeleted)]);
  const page = await openPage(t, { snapshot: alive, routes: { [`DELETE ${url(id, '/queue/q1')}`]: { item },
    [`POST ${url(id, '/prompt')}`]: () => new Promise((resolve) => { answer = resolve; }) } });
  const returned = () => page.sent('POST', '/queue/return').length;
  await page.click(card(id));
  for (const [result, count] of [[{ ok: true }, 0], [new Error('refused'), 1]]) {
    await page.push(alive);
    await page.click('[data-queue-edit="q1"]');
    await page.click('#btn-send-prompt');
    await page.push(gone);
    assert.equal(returned(), 0, 'not while the answer is open');
    answer(result);
    await page.settle();
    assert.equal(returned(), count);
  }
});

// What is written but not sent yet, for each agent that takes follow-ups.
const WRITERS = [['claude:a', { agent: 'Claude' }], ['codex:b', { agent: 'Codex' }], ['agy:c', { agent: 'Gemini', source: 'agy' }]];
const SOURCES = { adapters: { Codex: { available: true }, Claude: { available: true }, ...AGY.adapters } };
const draftKeys = (local) => Object.keys(local).filter((key) => key.startsWith('agentclef_draft/'));

for (const [id, over] of WRITERS) {
  test(`a text that is not sent yet outlives a reload, and moves to the list once it cannot be sent (${id})`, async (t) => {
    const alive = snap([task(id, over), task('claude:z')], SOURCES);
    const local = {};
    const routes = { [`POST ${url(id, '/queue/return')}`]: { ok: true }, [`POST ${url(id, '/prompt')}`]: { ok: true },
      'POST /api/uploads': { name: 'a.png', path: '/uploads/a.png' } };
    const open = () => openPage(t, { snapshot: alive, local, routes });
    let page = await open();
    await page.click(card(id));
    assert.equal(page.$$('.badge-draft').length, 0);
    await page.type('#drawer-prompt-input', 'half a');
    assert.equal(page.$$(`${card(id)} .badge-draft`).length, 1);
    await page.type('#drawer-prompt-input', 'half a thought');
    if (!over.source) {
      await page.choose('#drawer-permission-mode', 'readonly');
      await page.attach('#drawer-image-file', [{ name: 'a.png', type: 'image/png', content: 'x'.repeat(50) }]);
    }
    assert.equal(draftKeys(local).length, 1);
    assert.equal(local[draftKeys(local)[0]].includes('xxxxx'), false, 'the preview is not stored');

    page = await open();
    assert.equal(page.$$(`${card(id)} .badge-draft`).length, 1);
    await page.click(card(id));
    assert.equal(page.$('#drawer-prompt-input').value, 'half a thought');
    if (!over.source) {
      assert.equal(page.$('#drawer-permission-mode').value, 'readonly');
      assert.equal(page.$$('.image-chip').length, 1);
    }
    assert.equal(page.sent('POST').length, 0, 'nothing is sent by itself');

    for (const kind of Object.keys(GONE)) {
      await page.push(snap([task(id, { ...over, ...GONE[kind] }), task('claude:z')], SOURCES));
      const [{ body }, ...more] = page.sent('POST', '/queue/return');
      assert.equal(more.length, 0, 'once');
      assertBody({ body }, { prompt: 'half a thought', images: over.source ? [] : ['/uploads/a.png'], permissionMode: over.source ? 'default' : 'readonly', model: '' });
      assert.ok(body.id && body.at);
      assert.equal(page.$('#drawer-prompt-input').value, '');
      assert.deepEqual(draftKeys(local), []);
    }

    // Sending or clearing the text forgets it.
    await page.push(alive);
    await page.type('#drawer-prompt-input', 'send this');
    await page.click('#btn-send-prompt');
    assert.deepEqual(draftKeys(local), []);
    await page.type('#drawer-prompt-input', 'x');
    await page.type('#drawer-prompt-input', '');
    assert.deepEqual([draftKeys(local), page.$$('.badge-draft').length], [[], 0]);
  });

  test(`the text for a card that stays away moves after a while, but not when its source cannot be read (${id})`, async (t) => {
    const alive = snap([task(id, over), task('claude:z')], SOURCES);
    const without = snap([task('claude:z')], SOURCES);
    const failed = snap([task('claude:z')], { adapters: { ...SOURCES.adapters, [over.agent]: { ...SOURCES.adapters[over.agent], state: 'error' } } });
    const local = {};
    const page = await openPage(t, { snapshot: alive, local, routes: { [`POST ${url(id, '/queue/return')}`]: { ok: true } } });
    const returned = () => page.sent('POST', '/queue/return').map((request) => request.body.prompt);
    await page.click(card(id));
    await page.type('#drawer-prompt-input', 'mine');
    await page.push(without);
    await page.advance(9000);
    await page.push(alive);
    await page.advance(9000);
    assert.deepEqual(returned(), [], 'it was only away for a moment');
    await page.push(failed);
    await page.advance(20_000);
    await page.push(failed);
    assert.deepEqual([returned(), draftKeys(local).length], [[], 1]);
    await page.push(without);
    await page.advance(10_000);
    assert.deepEqual(returned(), ['mine']);
    await page.push(without);
    await page.advance(10_000);
    assert.deepEqual([returned().length, draftKeys(local).length], [1, 0]);
  });
}

test('two tabs that write to the same task keep both texts', async (t) => {
  const id = 'claude:a';
  const local = {};
  const snapshot = snap([task(id)], SOURCES);
  const routes = { [`POST ${url(id, '/queue/return')}`]: { ok: true }, [`POST ${url(id, '/prompt')}`]: { ok: true } };
  const [a, b] = [await openPage(t, { snapshot, local, routes }), await openPage(t, { snapshot, local, routes })];
  const value = (page) => page.$('#drawer-prompt-input').value;
  await a.click(card(id));
  await b.click(card(id));
  await a.type('#drawer-prompt-input', 'from a');
  await b.type('#drawer-prompt-input', 'from b');
  await a.type('#drawer-prompt-input', 'from a, more');
  assert.equal(draftKeys(local).length, 2);

  // A third tab goes on with the last text. What it changes shows in the tab that has the same one.
  const c = await openPage(t, { snapshot, local, routes });
  await c.click(card(id));
  assert.match(value(c), /^from (b|a, more)$/);
  const [same, other] = value(c) === 'from b' ? [b, a] : [a, b];
  const before = value(other);
  await c.type('#drawer-prompt-input', 'from c');
  for (const page of [a, b]) await page.storageChanged();
  assert.deepEqual([value(same), value(other)], ['from c', before]);
  await c.click('#btn-send-prompt');
  for (const page of [a, b]) await page.storageChanged();
  assert.deepEqual([value(same), value(other)], ['', before], 'what was sent is not offered again');

  await other.push(snap([task(id, GONE.sourceDeleted)], SOURCES));
  await same.push(snap([task(id, GONE.sourceDeleted)], SOURCES));
  assert.deepEqual([other, same].map((page) => page.sent('POST', '/queue/return').map((request) => request.body.prompt)), [[before], []]);
});

for (const [id, over] of WRITERS) {
  test(`the other texts of a task can be looked through (${id})`, async (t) => {
    const entry = (text, more) => JSON.stringify({ text, images: [], at: 1, agent: over.agent, choices: { permissionMode: 'default', model: '', reasoningEffort: '' }, picked: [], ...more });
    const agy = over.source === 'agy';
    const usual = task(id, { ...over, lastSettings: { permissionMode: 'default', model: '', reasoningEffort: '' } });
    const snapshot = snap([usual, task('claude:z')], SOURCES);
    const local = { [`agentclef_draft/a/${id}`]: entry('one', { at: 9 }), 'agentclef_draft/d/claude:z': entry('of z') };
    let answer;
    const routes = { [`POST ${url(id, '/prompt')}`]: () => new Promise((resolve, reject) => { answer = { resolve, reject }; }) };
    const page = await openPage(t, { snapshot, local, routes });
    const button = page.$('#btn-next-draft');
    const shown = () => [page.$('#drawer-prompt-input').value, page.$('#drawer-more-drafts').classList.contains('hidden') ? '' : page.$('#drawer-more-drafts-note').textContent];
    const more = (n) => `✎ 쓰던 글이 ${n}건 더 있습니다`;
    await page.click(card(id));
    assert.deepEqual(shown(), ['one', ''], 'one text alone needs no note');
    // Another tab writes two more.
    local[`agentclef_draft/b/${id}`] = entry('two', agy ? {} : { choices: { permissionMode: 'readonly', model: '', reasoningEffort: '' }, picked: ['permissionMode'] });
    local[`agentclef_draft/c/${id}`] = entry('three');
    await page.storageChanged();
    assert.deepEqual(shown(), ['one', more(2)]);
    await page.type('#drawer-prompt-input', 'one, changed');
    await page.click('#btn-next-draft');
    assert.deepEqual(shown(), ['two', more(2)]);
    if (!agy) assert.equal(page.$('#drawer-permission-mode').value, 'readonly', 'each text has its own choices');
    await page.click('#btn-next-draft');
    assert.deepEqual(shown(), ['three', more(2)]);
    assert.equal(page.$('#drawer-permission-mode').value, 'default');
    await page.click('#btn-next-draft');
    assert.deepEqual(shown(), ['one, changed', more(2)]);
    assert.deepEqual([page.sent('POST').length, draftKeys(local).length], [0, 4], 'nothing is sent, deleted or joined');
    // The text on its way stays in the box until the answer is there.
    await page.click('#btn-send-prompt');
    assert.equal(button.disabled, true);
    await page.push(snapshot);
    assert.equal(button.disabled, true);
    answer.resolve({ ok: true });
    await page.settle();
    assert.deepEqual([...shown(), button.disabled], ['', more(2), false]);
    await page.click('#btn-next-draft');
    assert.deepEqual(shown(), ['two', more(1)]);
    await page.type('#drawer-prompt-input', '');
    assert.deepEqual(shown(), ['', more(1)]);
    await page.click('#btn-next-draft');
    assert.deepEqual(shown(), ['three', '']);
    assert.equal(draftKeys(local).length, 2);
    // A text that storage has no room for is only in the box, so nothing may take its place.
    local[`agentclef_draft/e/${id}`] = entry('four');
    await page.storageChanged();
    page.storageFull = true;
    await page.type('#drawer-prompt-input', 'only here');
    assert.deepEqual([...shown(), button.disabled], ['only here', more(1), true]);
    page.storageFull = false;
    await page.type('#drawer-prompt-input', 'stored');
    assert.equal(button.disabled, false);
  });
}

for (const [id, over] of WRITERS.filter(([, { source }]) => source !== 'agy')) {
  const entry = (text, permissionMode, picked = []) => JSON.stringify({ text, images: [], at: 1, agent: over.agent, ...(permissionMode !== undefined && { choices: { permissionMode, model: '', reasoningEffort: '' }, picked }) });
  const lastSettings = { permissionMode: 'default', model: '', reasoningEffort: '' };

  test(`the permission of one text never counts for the next (${id})`, async (t) => {
    const open = async (two, settings) => {
      const local = { [`agentclef_draft/a/${id}`]: entry('one', 'default'), [`agentclef_draft/b/${id}`]: two };
      const page = await openPage(t, { snapshot: snap([task(id, { ...over, ...settings })], SOURCES), local });
      await page.click(card(id));
      if (page.$('#drawer-prompt-input').value !== 'one') await page.click('#btn-next-draft');
      await page.choose('#drawer-permission-mode', 'workspace_auto');
      await page.click('#btn-next-draft');
      assert.equal(page.$('#drawer-prompt-input').value, 'two');
      return page.$('#drawer-permission-mode').value;
    };
    // It was picked once, but the session does not offer it any more. Or the text has no choices at all.
    for (const two of [entry('two', 'auto', ['permissionMode']), entry('two')]) assert.equal(await open(two, { lastSettings }), 'default');
    // Where the user has to say it, every text asks.
    for (const mode of ['auto', 'default']) assert.equal(await open(entry('two', mode), { lastSettings: { unknown: true } }), '');
  });

  test(`a late image does not join another text of the task (${id})`, async (t) => {
    for (const act of ['sent', 'cleared']) {
      const local = { [`agentclef_draft/b/${id}`]: entry('two', 'default') };
      const uploads = [];
      let answer;
      const page = await openPage(t, { snapshot: snap([task(id, { ...over, lastSettings })], SOURCES), local, routes: {
        'POST /api/uploads': () => new Promise((resolve) => { uploads.push(resolve); }), [`POST ${url(id, '/prompt')}`]: () => new Promise((resolve) => { answer = resolve; }) } });
      await page.click(card(id));
      local[`agentclef_draft/a/${id}`] = entry('one', 'default');
      await page.storageChanged();
      await page.click('#btn-next-draft');
      assert.equal(page.$('#drawer-prompt-input').value, 'one');
      await page.attach('#drawer-image-file', [{ name: 'a.png', type: 'image/png', content: 'AAAA' }]);
      await page.attach('#drawer-image-file', ['b', 'c', 'd', 'e', 'f'].map((name) => ({ name: `${name}.png`, type: 'image/png', content: 'AAAA' })));
      if (act === 'sent') await page.click('#btn-send-prompt');
      else await page.type('#drawer-prompt-input', '');
      await page.click('#btn-close-drawer');
      answer?.({ ok: true });
      await page.settle();
      await page.click(card(id));
      assert.equal(page.$('#drawer-prompt-input').value, 'two');
      for (let i = 0; i < 6; i++) {
        uploads.shift()({ name: 'late.png', path: `/uploads/late${i}.png` });
        await page.settle();
        if (i !== 1) continue;
        // The first ones are one text, next to the one that is shown.
        assert.deepEqual(draftKeys(local).map((key) => JSON.parse(local[key]).images.length).sort(), [0, 2], act);
      }
      assert.equal(page.$$('#drawer-image-list .image-chip').length, 0, act);
      // A message takes four at most, and the server drops the others.
      assert.match(page.$('#drawer-more-drafts-note').textContent, /2건/);
      assert.deepEqual(draftKeys(local).map((key) => JSON.parse(local[key]).images.length).sort(), [0, 2, 4], act);
    }
  });
}

for (const [id, over] of WRITERS) {
  test(`what another tab has just sent is not kept again (${id})`, async (t) => {
    const entry = (text) => JSON.stringify({ text, images: [], at: 1, agent: over.agent });
    const local = { [`agentclef_draft/a/${id}`]: entry('one'), [`agentclef_draft/b/${id}`]: entry('two') };
    const page = await openPage(t, { snapshot: snap([task(id, over)], SOURCES), local });
    await page.click(card(id));
    const [sent, left] = page.$('#drawer-prompt-input').value === 'one' ? ['a', 'two'] : ['b', 'one'];
    delete local[`agentclef_draft/${sent}/${id}`]; // the event that tells it is still on its way
    page.$('#btn-next-draft').focus();
    await page.click('#btn-next-draft');
    assert.deepEqual([page.$('#drawer-prompt-input').value, draftKeys(local).length], [left, 1]);
    assert.equal(page.document.activeElement?.id, 'drawer-prompt-input', 'the button is gone, the focus is not');
  });
}

for (const [id, over] of WRITERS) {
  test(`a text that two tabs bring back is there once (${id})`, async (t) => {
    const item = { id: 'x', prompt: 'do it', images: [], permissionMode: 'default', model: '', reasoningEffort: '' };
    for (const sent of [false, true]) {
      const local = { agentclef_returning: JSON.stringify({ 'one-attempt': { id, item } }) };
      const snapshot = snap([task(id, over)], SOURCES);
      const refusals = [];
      const routes = { [`POST ${url(id, '/queue/return')}`]: () => new Promise((resolve, reject) => { refusals.push(() => reject(Object.assign(new Error('open'), { code: 'queue_open' }))); }), [`POST ${url(id, '/prompt')}`]: { ok: true } };
      const pages = [await openPage(t, { snapshot, local, routes }), await openPage(t, { snapshot, local, routes })];
      for (const page of pages) await page.push(snapshot);
      await pages[0].click(card(id));
      assert.equal(refusals.length, 2);
      refusals[0]();
      await pages[0].settle();
      assert.equal(pages[0].$('#drawer-prompt-input').value, 'do it');
      if (sent) await pages[0].click('#btn-send-prompt');
      refusals[1]();
      await pages[1].settle();
      await pages[1].advance(6000);
      assert.deepEqual(draftKeys(local).map((key) => JSON.parse(local[key]).text), sent ? [] : ['do it']);
      assert.equal(refusals.length, 2, 'the other tab does not try again');
    }
    // There is room for a few bytes, but not for the text: the other tab keeps it too.
    const local = { agentclef_returning: JSON.stringify({ 'one-attempt': { id, item } }) };
    const snapshot = snap([task(id, over)], SOURCES);
    const routes = { [`POST ${url(id, '/queue/return')}`]: Object.assign(new Error('open'), { code: 'queue_open' }) };
    const pages = [await openPage(t, { snapshot, local, routes }), await openPage(t, { snapshot, local, routes })];
    for (const page of pages) {
      page.storageFull = (key) => key.startsWith('agentclef_draft/');
      await page.push(snapshot);
      await page.click(card(id));
      await page.advance(3000);
      await page.settle();
      assert.equal(page.$('#drawer-prompt-input').value, 'do it');
    }
  });

  test(`a text that gets another ID never takes the place of one (${id})`, async (t) => {
    const entry = (text) => JSON.stringify({ text, images: [], at: 1, agent: over.agent });
    const real = `${id}-next`;
    const local = { [`agentclef_draft/a/${id}`]: entry('old'), [`agentclef_draft/a/${real}`]: entry('changed by the user') };
    const page = await openPage(t, { snapshot: snap([task(id, over)], SOURCES), local });
    await page.push(snap([task(real, { ...over, formerIds: [id] })], SOURCES));
    assert.deepEqual(draftKeys(local).map((key) => [key.endsWith(real), JSON.parse(local[key]).text]).sort(), [[true, 'changed by the user'], [true, 'old']]);
  });
}

test('what says that a message is back goes after a week, unless the message is still noted', async (t) => {
  const old = String(Date.now() - 8 * 86400_000);
  const local = { agentclef_returning: JSON.stringify({ noted: { id: 'claude:a', item: { id: 'x', prompt: 'do it', images: [], permissionMode: 'default' } } }),
    'agentclef_returned/noted': old, 'agentclef_returned/old': old, 'agentclef_returned/new': String(Date.now()) };
  const page = await openPage(t, { snapshot: snap([task('claude:a')], SOURCES), local });
  await page.advance(6000);
  assert.deepEqual(Object.keys(local).filter((key) => key.startsWith('agentclef_returned/')).sort(), ['agentclef_returned/new', 'agentclef_returned/noted']);
  assert.deepEqual([page.sent('POST', '/queue/return').length, draftKeys(local).length, 'agentclef_returning' in local], [0, 0, false]);
});

test('a new session that gets its ID while a message is on its way does not send it twice', async (t) => {
  for (const answered of ['ok', 'failed']) {
    const run = { status: 'running', prompt: 'p', logs: [], permissionMode: 'default', temporaryId: 'new:1' };
    const settle = {};
    const local = {};
    const page = await openPage(t, { snapshot: snap([task('new:1', { liveRun: run })], SOURCES), local, routes: { [`POST ${url('new:1', '/queue')}`]: () => new Promise((resolve, reject) => Object.assign(settle, { ok: () => resolve({ ok: true }), failed: () => reject(new Error('no')) })) } });
    await page.click(card('new:1'));
    await page.type('#drawer-prompt-input', 'next');
    await page.click('#btn-send-prompt');
    await page.push(snap([task('claude:real', { liveRun: run })], SOURCES));
    assert.equal(page.$('#btn-send-prompt').disabled, true);
    settle[answered]();
    await page.settle();
    assert.deepEqual([page.$('#drawer-prompt-input').value, draftKeys(local).length, page.$('#btn-send-prompt').disabled], answered === 'ok' ? ['', 0, false] : ['next', 1, false], answered);
  }
});

test('an image on its way stays with the text it was attached to', async (t) => {
  const finishes = [];
  const entry = (text) => JSON.stringify({ text, images: [], at: 1, agent: 'Claude' });
  const local = { 'agentclef_draft/a/claude:a': entry('one'), 'agentclef_draft/b/claude:a': entry('two') };
  const page = await openPage(t, { snapshot: snap([task('claude:a'), task('claude:z')], SOURCES), local, routes: { 'POST /api/uploads': () => new Promise((resolve) => { finishes.push(resolve); }) } });
  const texts = () => Object.fromEntries(draftKeys(local).map((key) => JSON.parse(local[key])).map((draft) => [draft.text, draft.images.length]));
  for (const again of [false, true]) { // also once its details were closed meanwhile
    await page.click(card('claude:a'));
    const before = page.$('#drawer-prompt-input').value;
    await page.attach('#drawer-image-file', [{ name: 'a.png', type: 'image/png', content: 'AAAA' }]);
    if (again) for (const id of ['claude:z', 'claude:a']) await page.click(card(id));
    await page.click('#btn-next-draft');
    await page.click('#btn-next-draft');
    assert.equal(page.$('#drawer-prompt-input').value, before);
    finishes.shift()({ name: 'a.png', path: `/uploads/${before}.png` });
    await page.settle();
    assert.notEqual(page.$('#drawer-prompt-input').value, before, 'it goes on once, when the image is there');
    assert.equal(texts()[before], 1);
  }
  assert.deepEqual(texts(), { one: 1, two: 1 });
});

test('texts work without storage, and a damaged one is left alone', async (t) => {
  const id = 'claude:a';
  const local = { 'agentclef_draft/x/claude:a': 'not json' };
  const page = await openPage(t, { snapshot: snap([task(id), task('claude:z')], SOURCES), local, routes: { [`POST ${url(id, '/queue/return')}`]: { ok: true } } });
  page.storageFull = true;
  await page.click(card(id));
  assert.equal(page.$('#drawer-prompt-input').value, '');
  await page.type('#drawer-prompt-input', 'only here');
  await page.click(card('claude:z'));
  await page.click(card(id));
  assert.equal(page.$('#drawer-prompt-input').value, 'only here');
  await page.push(snap([task(id, GONE.sourceDeleted)], SOURCES));
  assert.deepEqual(page.sent('POST', '/queue/return').map((request) => request.body.prompt), ['only here']);
  assert.equal(local['agentclef_draft/x/claude:a'], 'not json');
});

for (const [id, over] of WRITERS) {
  test(`an empty box never touches the text that another tab has for the task (${id})`, async (t) => {
    const alive = snap([task(id, over), task('claude:z')], SOURCES);
    for (const act of ['close', 'other', 'type', 'gone']) {
      const local = {};
      const routes = { [`POST ${url(id, '/queue/return')}`]: { ok: true } };
      const [a, b] = [await openPage(t, { snapshot: alive, local, routes }), await openPage(t, { snapshot: alive, local, routes })];
      for (const page of [a, b]) await page.click(card(id));
      await b.type('#drawer-prompt-input', 'precious');
      await a.storageChanged();
      for (const page of [a, b]) await page.push(alive);
      if (act === 'close') await a.click('#btn-close-drawer');
      if (act === 'other') await a.click(card('claude:z'));
      if (act === 'type') await a.type('#drawer-prompt-input', 'mine');
      if (act === 'gone') {
        for (const page of [a, b]) await page.push(snap([task('claude:z')], SOURCES));
        await a.advance(10_000);
        await b.storageChanged();
        await b.advance(10_000);
        assert.deepEqual([a, b].flatMap((page) => page.sent('POST', '/queue/return').map((request) => request.body.prompt)), ['precious']);
        continue;
      }
      await b.storageChanged();
      assert.equal(b.$('#drawer-prompt-input').value, 'precious', act);
      assert.equal(draftKeys(local).length, act === 'type' ? 2 : 1, act);
    }
  });

  test(`a reload while a message is being sent does not offer it again once it arrived (${id})`, async (t) => {
    const before = task(id, over);
    const run = (sendId) => task(id, { ...over, status: 'running', liveRun: { status: 'running', prompt: 'do it', startedAt: 9, logs: [], sendId } });
    const send = async (local) => {
      const page = await openPage(t, { snapshot: snap([before, task('claude:z')], SOURCES), local, routes: { [`POST ${url(id, '/prompt')}`]: () => new Promise(() => {}) } });
      await page.click(card(id));
      await page.type('#drawer-prompt-input', 'do it');
      await page.click('#btn-send-prompt');
      return page;
    };
    for (const [arrives, kept] of [[() => before, true], [run, false], [() => run('another'), true], [() => run(undefined), true],
      [(sendId) => ({ ...run('another'), queue: { ...waiting(null, 'do it'), items: [{ id: 'q1', prompt: 'do it', images: 0, sendId }] } }), false],
      [(sendId) => ({ ...before, sentIds: ['other', sendId] }), false], [() => ({ ...before, sentIds: ['other'] }), true]]) {
      for (const closed of ['no', 'before', 'after']) {
        const local = {};
        const page = await send(local);
        const { sendId } = page.sent('POST', '/prompt')[0].body;
        assert.match(sendId, /^\w{10,64}$/);
        if (closed === 'before') await page.click('#btn-close-drawer');
        const next = await openPage(t, { snapshot: snap([before, task('claude:z')], SOURCES), local });
        await next.click(card(id));
        assert.equal(next.$('#drawer-prompt-input').value, 'do it', 'nothing tells yet');
        if (closed === 'after') await next.click('#btn-close-drawer');
        await next.push(snap([arrives(sendId), task('claude:z')], SOURCES));
        assert.equal(draftKeys(local).length, kept ? 1 : 0, closed);
        if (closed !== 'after') assert.equal(next.$('#drawer-prompt-input').value, kept ? 'do it' : '');
      }
    }
    if (!over.source) { // an image that was added after the message had left was not sent with it
      const local = {};
      const page = await send(local);
      page.routes['POST /api/uploads'] = { name: 'late.png', path: '/uploads/late.png' };
      await page.attach('#drawer-image-file', [{ name: 'late.png', type: 'image/png', content: 'x' }]);
      const next = await openPage(t, { snapshot: snap([run(page.sent('POST', '/prompt')[0].body.sendId)], SOURCES), local });
      await next.click(card(id));
      assert.deepEqual([next.$$('.image-chip').length, next.$('#drawer-prompt-input').value], [1, ''], 'only what was not sent');
      // The same with the details closed, seen first by a reload, by another tab, or by nobody before the session is gone.
      for (const seen of ['reload', 'tab', 'gone']) {
        const shared = {};
        let finish, answer;
        const tab = await openPage(t, { snapshot: snap([before], SOURCES), local: shared, routes: { [`POST ${url(id, '/prompt')}`]: () => new Promise((resolve) => { answer = resolve; }),
          'POST /api/uploads': () => new Promise((resolve) => { finish = resolve; }) } });
        await tab.click(card(id));
        await tab.type('#drawer-prompt-input', 'do it');
        await tab.attach('#drawer-image-file', [{ name: 'late.png', type: 'image/png', content: 'x' }]);
        await tab.click('#btn-send-prompt');
        const { sendId, images } = tab.sent('POST', '/prompt')[0].body;
        assert.deepEqual(images, []);
        await tab.click('#btn-close-drawer');
        finish({ name: 'late.png', path: '/uploads/late.png' });
        await tab.settle();
        const other = await openPage(t, { snapshot: snap([seen === 'gone' ? { ...before, ...GONE.sourceDeleted } : { ...before, sentIds: [sendId] }], SOURCES), local: shared });
        await other.push(other.snapshot);
        if (seen === 'gone') {
          const { body } = other.sent('POST', '/queue/return')[0];
          assert.deepEqual([body.sendId, body.sentImages, body.images], [sendId, [], ['/uploads/late.png']]);
          continue;
        }
        if (seen === 'tab') {
          answer({ ok: true });
          await tab.settle();
          assert.equal(draftKeys(shared).length, 1, 'one entry for one image');
        }
        await other.click(card(id));
        assert.deepEqual([other.$$('.image-chip').length, other.$('#drawer-prompt-input').value], [1, ''], seen);
      }
    }
    // A second tab with the same text closes while the first one sends it.
    const shared = {};
    let answer;
    const routes = { [`POST ${url(id, '/prompt')}`]: () => new Promise((resolve) => { answer = resolve; }) };
    const [a, b] = [await openPage(t, { snapshot: snap([before], SOURCES), local: shared, routes }), await openPage(t, { snapshot: snap([before], SOURCES), local: shared })];
    await a.click(card(id));
    await a.type('#drawer-prompt-input', 'do it');
    await b.click(card(id));
    await a.click('#btn-send-prompt');
    await b.storageChanged();
    await b.click('#btn-close-drawer');
    answer({ ok: true });
    await a.settle();
    assert.deepEqual(draftKeys(shared), []);
    // One that failed is an ordinary text again, also when the same words run later.
    const local = {};
    const page = await openPage(t, { snapshot: snap([before], SOURCES), local, routes: { [`POST ${url(id, '/prompt')}`]: new Error('refused') } });
    await page.click(card(id));
    await page.type('#drawer-prompt-input', 'do it');
    await page.click('#btn-send-prompt');
    await page.push(snap([run('another')], SOURCES));
    assert.equal(page.$('#drawer-prompt-input').value, 'do it');
    // Unless it is this very message that runs: another tab has sent it then, or only the answer got lost.
    await page.push(snap([run(page.sent('POST', '/prompt')[0].body.sendId)], SOURCES));
    assert.deepEqual([page.$('#drawer-prompt-input').value, draftKeys(local)], ['', []]);
  });

  test(`the only copy stays until the server has it when storage is full (${id})`, async (t) => {
    const local = {};
    let refuse = true;
    const page = await openPage(t, { snapshot: snap([task(id, over)], SOURCES), local,
      routes: { [`POST ${url(id, '/queue/return')}`]: () => (refuse === true ? new Error('no') : refuse || { ok: true }) } });
    await page.click(card(id));
    await page.type('#drawer-prompt-input', 'mine');
    page.storageFull = true;
    const gone = snap([task(id, { ...over, ...GONE.sourceDeleted })], SOURCES);
    await page.push(gone);
    await page.push(gone);
    assert.equal(draftKeys(local).length, 1);
    assert.equal(page.sent('POST', '/queue/return').length, 1, 'one attempt at a time');
    refuse = false;
    await page.advance(3000);
    assert.deepEqual([page.sent('POST', '/queue/return').length, draftKeys(local).length], [2, 0]);

    // The session takes messages again meanwhile: the text is back in the box, and saved once there is room.
    refuse = Object.assign(new Error('open'), { code: 'queue_open' });
    page.storageFull = false;
    await page.push(snap([task(id, over)], SOURCES));
    await page.type('#drawer-prompt-input', 'again');
    page.storageFull = true;
    await page.push(gone);
    await page.push(snap([task(id, over)], SOURCES));
    page.storageFull = false;
    await page.advance(3000);
    assert.deepEqual([page.$('#drawer-prompt-input').value, draftKeys(local).length], ['again', 1]);
  });
}

// Two tabs of one browser. `server` answers what they send, each ID once, as the real one does.
async function twoTabs(t, id, over, { server, run = {}, entry } = {}) {
  const local = entry ? { [`agentclef_draft/x/${id}`]: JSON.stringify(entry) } : {};
  const snapshot = snap([task(id, { ...over, ...run }), task('claude:z')], SOURCES);
  const routes = { 'POST /api/uploads': { name: 'late.png', path: '/uploads/late.png' } };
  for (const rest of ['/prompt', '/queue']) routes[`POST ${url(id, rest)}`] = (body) => server(body, rest);
  const pages = [await openPage(t, { snapshot, local, routes }), await openPage(t, { snapshot, local, routes })];
  return { local, snapshot, pages, sent: () => pages.flatMap((page) => [...page.sent('POST', '/prompt'), ...page.sent('POST', '/queue')].map(({ body }) => body)) };
}
const box = (page) => page.$('#drawer-prompt-input').value;

for (const [id, over] of WRITERS) {
  test(`a text that another tab is sending goes out as the same message (${id})`, async (t) => {
    for (const rest of ['/prompt', '/queue']) {
      for (const first of ['seen', 'at once']) { // does the second tab know already that the first one sends?
        const answers = [];
        const { local, snapshot, pages: [a, b], sent } = await twoTabs(t, id, over, { server: () => new Promise((resolve) => answers.push(resolve)),
          ...(rest === '/queue' && { run: { status: 'running', liveRun: { status: 'running', prompt: 'x', startedAt: 9, logs: [] } } }) });
        const hint = `${rest} ${first}`;
        await a.click(card(id));
        await a.type('#drawer-prompt-input', 'do it');
        await b.click(card(id));
        await a.click('#btn-send-prompt');
        if (first === 'seen') await b.storageChanged();
        assert.equal(b.$('#btn-send-prompt').disabled, false, 'never locked: the first tab may be gone');
        await b.click('#btn-send-prompt');
        await a.storageChanged();
        const [one, two] = sent();
        assert.ok(one.sendId && one.sendId === two.sendId, hint);
        answers[0]({ ok: true });
        await a.settle();
        await b.storageChanged();
        answers[1]({ ok: true, duplicate: true, queued: rest === '/queue' });
        for (const page of [a, b]) { await page.settle(); await page.storageChanged(); }
        assert.deepEqual([box(a), box(b), draftKeys(local)], ['', '', []], hint);
        for (const page of [a, b]) assert.equal(page.$$('.badge-draft').length, 0, hint);
        assert.match(b.text('#btn-send-prompt'), rest === '/queue' ? /대기/ : /전송$/, 'the button does not wait for another update');
        // The same words on purpose are another message.
        await b.type('#drawer-prompt-input', 'do it');
        await b.click('#btn-send-prompt');
        assert.notEqual(sent().at(-1).sendId, one.sendId, hint);
        answers.at(-1)({ ok: true });
        await b.settle();
        for (const page of [a, b]) await page.push(snapshot);
        assert.deepEqual(draftKeys(local), [], hint);
      }
    }
  });

  test(`a refusal leaves one text in both tabs, and it can be sent once (${id})`, async (t) => {
    for (const order of [[0, 1], [1, 0]]) {
      let answers = [];
      const { local, pages, sent } = await twoTabs(t, id, over, { server: () => new Promise((resolve) => answers.push(resolve)) });
      const [a, b] = pages;
      await a.click(card(id));
      await a.type('#drawer-prompt-input', 'do it');
      await b.click(card(id));
      for (const page of pages) await page.click('#btn-send-prompt');
      for (const i of order) {
        answers[i](Object.assign(new Error('busy'), { code: 'external_active' }));
        await pages[i].settle();
        await pages[1 - i].storageChanged();
      }
      for (const page of pages) { await page.settle(); await page.storageChanged(); }
      assert.deepEqual([box(a), box(b), draftKeys(local).length], ['do it', 'do it', 1]);
      answers = [];
      for (const page of pages) await page.click('#btn-external-send');
      const [one, two] = sent().filter(({ force }) => force);
      assert.deepEqual([one.force, two.force, one.sendId === two.sendId], [true, true, true], '"send anyway" in both is one message too');
      // The first tab gets no answer, the other one does.
      answers[0](Promise.reject(new TypeError('Failed to fetch')));
      await a.settle();
      answers[1]({ ok: true });
      await b.settle();
      for (const page of pages) await page.storageChanged();
      assert.deepEqual([box(a), box(b), draftKeys(local)], ['', '', []]);
    }
  });

  test(`a message that arrived is known as the same one after changes around it (${id})`, async (t) => {
    const arrived = (sendId) => snap([task(id, { ...over, sentIds: [sendId] }), task('claude:z')], SOURCES);
    // Only spaces around it: that is what the server gets in any case.
    const answers = [];
    const spaces = await twoTabs(t, id, over, { server: () => new Promise((resolve) => answers.push(resolve)) });
    let [a, b] = spaces.pages;
    await a.click(card(id));
    await a.type('#drawer-prompt-input', 'do it');
    await b.click(card(id));
    await a.click('#btn-send-prompt');
    await b.storageChanged();
    for (const text of ['do it ', 'do it']) await b.type('#drawer-prompt-input', text);
    await b.click('#btn-send-prompt');
    assert.equal(new Set(spaces.sent().map(({ sendId }) => sendId)).size, 1);

    // While its run is still starting, the text stays, as the same message.
    answers[1](Object.assign(new Error('running'), { code: 'send_pending' }));
    await b.settle();
    assert.equal(box(b), 'do it');
    await b.push(arrived(spaces.sent()[0].sendId));
    assert.deepEqual([box(b), draftKeys(spaces.local)], ['', []]);

    // The same when the first tab has its answer already, and has forgotten the text.
    for (const closed of [false, true]) {
      const open = [];
      const starting = await twoTabs(t, id, over, { server: () => new Promise((resolve) => open.push(resolve)) });
      [a, b] = starting.pages;
      await a.click(card(id));
      await a.type('#drawer-prompt-input', 'do it');
      await b.click(card(id));
      for (const page of [a, b]) await page.click('#btn-send-prompt');
      if (closed) await b.click('#btn-close-drawer');
      open[0]({ ok: true });
      await a.settle();
      assert.deepEqual(draftKeys(starting.local), []);
      await b.storageChanged();
      open[1](Object.assign(new Error('running'), { code: 'send_pending' }));
      await b.settle();
      await b.storageChanged();
      assert.equal(draftKeys(starting.local).length, 1);
      if (!closed) assert.equal(box(b), 'do it');
      const { sendId } = starting.sent()[0];
      await b.push(arrived(sendId));
      assert.deepEqual([closed || box(b), draftKeys(starting.local)], [closed || '', []]);
    }
    if (over.source) return; // no images
    const image = [{ name: 'late.png', type: 'image/png', content: 'x' }];

    // A refusal here leaves alone what another tab has picked meanwhile.
    let refuse;
    const picked = await twoTabs(t, id, over, { server: () => new Promise((resolve) => { refuse = () => resolve(Object.assign(new Error('busy'), { code: 'external_active' })); }) });
    [a, b] = picked.pages;
    await a.click(card(id));
    await a.type('#drawer-prompt-input', 'do it');
    await b.click(card(id));
    await a.click('#btn-send-prompt');
    await b.storageChanged();
    await b.choose('#drawer-permission-mode', 'readonly');
    await a.storageChanged();
    refuse();
    await a.settle();
    for (const page of [a, b]) {
      await page.storageChanged();
      assert.equal(page.$('#drawer-permission-mode').value, 'readonly');
    }
    assert.equal(draftKeys(picked.local).length, 1);

    // Refused, sent again with an image, and another one is added before anything tells that it arrived.
    const added = [];
    const more = await twoTabs(t, id, over, { server: () => new Promise((resolve) => added.push(resolve)) });
    [a, b] = more.pages;
    await a.click(card(id));
    await a.type('#drawer-prompt-input', 'do it');
    await a.click('#btn-send-prompt');
    added[0](new Error('busy'));
    await a.settle();
    await a.attach('#drawer-image-file', image);
    await a.click('#btn-send-prompt');
    a.routes['POST /api/uploads'] = { name: 'last.png', path: '/uploads/last.png' };
    await a.attach('#drawer-image-file', image);
    const { body: twice } = a.sent('POST', '/prompt')[1];
    assert.deepEqual(twice.images, ['/uploads/late.png']);
    await b.push(snap([task(id, { ...over, sentIds: [twice.sendId, twice.messageId] })], SOURCES));
    assert.deepEqual(draftKeys(more.local).map((key) => JSON.parse(more.local[key]).images.map(({ path }) => path)), [['/uploads/last.png']]);

    // Nothing tells that it arrived before its session takes no messages any more.
    for (const writes of [true, false]) {
      const local = { [`agentclef_draft/x/${id}`]: JSON.stringify({ text: 'do it', images: [{ path: '/uploads/late.png', name: 'late.png' }], at: 5, agent: over.agent, sending: 'old1', sentImages: [] }) };
      const page = await openPage(t, { snapshot: snap([task(id, over)], SOURCES), local, routes: { [`POST ${url(id, '/queue/return')}`]: { ok: true } } });
      await page.click(card(id));
      if (writes) await page.choose('#drawer-permission-mode', 'readonly'); // this tab writes it again
      await page.push(snap([task(id, { ...over, ...GONE.sourceDeleted })], SOURCES));
      const { body } = page.sent('POST', '/queue/return')[0];
      assert.deepEqual([body.sendId, body.messageId, body.sentImages], ['old1', 'x_5', []]);
    }

    // Sent again with one more image, the server tells whether that one arrived too.
    const ran = (ids) => ({ status: 'running', liveRun: { status: 'running', prompt: 'do it', startedAt: 9, logs: [], ...ids } });
    for (const [whole, shown] of [[true, { sentIds: ['old1', 'x_5'] }], [false, { sentIds: ['old1'] }], [true, ran({ sendId: 'old1', messageId: 'x_5' })], [false, ran({ sendId: 'old1' })]]) {
      const local = { [`agentclef_draft/x/${id}`]: JSON.stringify({ text: 'do it', images: [{ path: '/uploads/late.png', name: 'late.png' }], at: 5, agent: over.agent, sending: 'old1', sentImages: [] }) };
      const page = await openPage(t, { snapshot: snap([task(id, over)], SOURCES), local, routes: { [`POST ${url(id, '/prompt')}`]: () => Promise.reject(new TypeError('Failed to fetch')) } });
      await page.click(card(id));
      await page.click('#btn-send-prompt');
      const { body } = page.sent('POST', '/prompt')[0];
      assert.deepEqual([body.sendId, body.messageId, body.images], ['old1', 'x_5', ['/uploads/late.png']]);
      await page.push(snap([task(id, { ...over, ...shown })], SOURCES));
      assert.deepEqual([box(page), page.$$('#drawer-image-list .image-chip').length, draftKeys(local).length], whole ? ['', 0, 0] : ['', 1, 1]);
    }

    // An image that is added to it does not make it one that was not sent: while the answer gets lost ...
    let fail;
    const lost = await twoTabs(t, id, over, { server: () => new Promise((resolve, reject) => { fail = reject; }) });
    [a] = lost.pages;
    await a.click(card(id));
    await a.type('#drawer-prompt-input', 'do it');
    await a.click('#btn-send-prompt');
    await a.attach('#drawer-image-file', image);
    fail(new TypeError('Failed to fetch'));
    await a.settle();
    assert.equal(box(a), 'do it');
    await a.push(arrived(lost.sent()[0].sendId));
    assert.deepEqual([box(a), a.$$('#drawer-image-list .image-chip').length], ['', 1]);

    // ... or while another tab sends it.
    const late = await twoTabs(t, id, over, { server: () => ({ ok: true }) });
    [a, b] = late.pages;
    let finish;
    b.routes['POST /api/uploads'] = () => new Promise((resolve) => { finish = resolve; });
    await a.click(card(id));
    await a.type('#drawer-prompt-input', 'do it');
    await b.click(card(id));
    await b.attach('#drawer-image-file', image);
    await a.click('#btn-send-prompt');
    await b.storageChanged();
    finish({ name: 'late.png', path: '/uploads/late.png' });
    await b.settle();
    await b.push(arrived(late.sent()[0].sendId));
    assert.deepEqual([box(b), b.$$('#drawer-image-list .image-chip').length, draftKeys(late.local).length], ['', 1, 1]);
  });

  test(`a message goes on as the same one after its tab was closed (${id})`, async (t) => {
    const local = {};
    const open = (answer) => openPage(t, { snapshot: snap([task(id, over)], SOURCES), local, routes: { [`POST ${url(id, '/prompt')}`]: answer,
      'POST /api/uploads': { name: 'late.png', path: '/uploads/late.png' } } });
    const a = await open(() => new Promise(() => {}));
    await a.click(card(id));
    await a.type('#drawer-prompt-input', 'do it');
    await a.click('#btn-send-prompt');
    const { sendId } = a.sent('POST', '/prompt')[0].body;
    for (const duplicate of [false, true]) {
      const shared = { ...local };
      const b = await openPage(t, { snapshot: snap([task(id, over)], SOURCES), local: shared, routes: { [`POST ${url(id, '/prompt')}`]: { ok: true, ...(duplicate && { duplicate, queued: false, whole: false }) },
        'POST /api/uploads': { name: 'late.png', path: '/uploads/late.png' } } });
      await b.click(card(id));
      assert.equal(b.sent('POST').length, 0, 'nothing is sent by itself');
      if (!over.source) await b.attach('#drawer-image-file', [{ name: 'late.png', type: 'image/png', content: 'x' }]);
      await b.click('#btn-send-prompt');
      assert.equal(b.sent('POST', '/prompt')[0].body.sendId, sendId);
      // An image that was added since did not leave with the message that had arrived.
      const left = duplicate && !over.source ? 1 : 0;
      assert.deepEqual([box(b), b.$$('#drawer-image-list .image-chip').length, draftKeys(shared).length], ['', left, left]);
      if (!left) continue;
      await b.type('#drawer-prompt-input', 'do it');
      await b.click('#btn-send-prompt');
      const { body } = b.sent('POST', '/prompt')[1];
      assert.deepEqual([body.sendId === sendId, body.images], [false, ['/uploads/late.png']]);
    }
    // Another text in the same box is another message.
    const c = await open({ ok: true });
    await c.click(card(id));
    await c.type('#drawer-prompt-input', 'do that');
    await c.click('#btn-send-prompt');
    assert.notEqual(c.sent('POST', '/prompt')[0].body.sendId, sendId);
  });
}

for (const [id, over] of WRITERS.filter(([, { source }]) => source !== 'agy')) {
  const LATE = [{ name: 'late.png', type: 'image/png', content: 'x' }];
  const busy = () => Object.assign(new Error('busy'), { code: 'external_active' });
  const stored = (local) => draftKeys(local).map((key) => JSON.parse(local[key]));
  const modes = (local) => stored(local).map(({ choices }) => choices.permissionMode);
  const mode = (page) => page.$('#drawer-permission-mode').value;
  const model = (page) => page.$('#drawer-model').value;
  /** Both tabs have the text, and `a` is sending it: until the answer it does not follow the other one. */
  const sendingTabs = async (t, permissionMode = 'default') => {
    const answers = [];
    const tabs = await twoTabs(t, id, over, { server: () => new Promise((resolve, reject) => answers.push({ resolve, reject })),
      entry: { text: 'do it', images: [], at: 1, agent: over.agent, choices: { permissionMode, model: '', reasoningEffort: '' }, picked: ['permissionMode'] } });
    const [a, b] = tabs.pages;
    for (const page of [a, b]) await page.click(card(id));
    await a.click('#btn-send-prompt');
    await b.storageChanged();
    return { ...tabs, a, b, answers };
  };

  test(`a choice in one tab keeps the ones that another tab made for the same text (${id})`, async (t) => {
    // Stricter or wider: the last choice of the user counts, in the text that is kept and in what is sent.
    for (const [first, then] of [['default', 'readonly'], ['readonly', 'workspace_auto']]) {
      const { local, a, b, answers, sent } = await sendingTabs(t, first);
      await b.choose('#drawer-permission-mode', then);
      await a.storageChanged();
      await a.choose('#drawer-model', 'model-a');
      assert.deepEqual([modes(local), mode(a), model(a)], [[then], then, 'model-a']);
      assert.equal(stored(local)[0].choices.model, 'model-a');
      answers[0].resolve(busy());
      await a.settle();
      await b.storageChanged();
      assert.deepEqual([mode(a), mode(b), model(b)], [then, then, 'model-a']);
      await a.click('#btn-external-send');
      assert.deepEqual([sent().at(-1).permissionMode, sent().at(-1).model], [then, 'model-a']);
    }
    // The other way round: the permission picked here counts, and the model picked there stays.
    for (const picked of ['readonly', 'workspace_auto']) {
      const { local, a, b } = await sendingTabs(t);
      await b.choose('#drawer-permission-mode', 'readonly');
      await b.choose('#drawer-model', 'model-a');
      await b.choose('#drawer-effort', 'high');
      await a.choose('#drawer-permission-mode', picked);
      assert.deepEqual([modes(local), mode(a), model(a), a.$('#drawer-effort').value], [[picked], picked, 'model-a', 'high']);
      // What was picked last there counts again.
      await b.storageChanged();
      await b.choose('#drawer-permission-mode', 'default');
      await a.choose('#drawer-effort', 'low');
      assert.deepEqual([modes(local), mode(a)], [['default'], 'default']);
    }
  });

  test(`a text is never sent or kept with a wider permission than the user picked in another tab (${id})`, async (t) => {
    // The other tab has not been heard of yet when this one sends. What is shown here is not widened either.
    for (const [first, then] of [['default', 'readonly'], ['readonly', 'workspace_auto']]) {
      const { a, b, answers, sent } = await sendingTabs(t, first);
      answers[0].resolve(busy());
      await a.settle();
      await b.choose('#drawer-permission-mode', then);
      await a.click('#btn-external-send');
      assert.equal(sent().at(-1).permissionMode, 'readonly');
      assert.equal(mode(a), 'readonly', 'the box shows what is sent');
      // A wider permission on purpose stays with the text of the tab where it was picked.
      answers[1].resolve(busy());
      for (const page of [a, b]) { await page.settle(); await page.storageChanged(); }
      assert.deepEqual([mode(a), mode(b)], ['readonly', then]);
    }
    // Other words: each text is kept, and neither allows more than what was picked for the one they come from.
    const words = await sendingTabs(t);
    await words.b.choose('#drawer-permission-mode', 'readonly');
    await words.a.type('#drawer-prompt-input', 'do it now');
    assert.deepEqual([stored(words.local).map(({ text }) => text).sort(), modes(words.local)], [['do it', 'do it now'], ['readonly', 'readonly']]);
    const wider = await sendingTabs(t, 'readonly');
    await wider.b.choose('#drawer-permission-mode', 'workspace_auto');
    await wider.a.type('#drawer-prompt-input', 'do it now');
    assert.deepEqual(stored(wider.local).map(({ text, choices }) => `${text}: ${choices.permissionMode}`).sort(), ['do it now: readonly', 'do it: workspace_auto']);
    // The tab that picks does not know yet that the other one sends: it stays one text.
    const unaware = await sendingTabs(t);
    unaware.answers[0].resolve(busy());
    await unaware.a.settle();
    const c = await openPage(t, { snapshot: unaware.snapshot, local: unaware.local });
    await c.click(card(id));
    await unaware.a.attach('#drawer-image-file', LATE);
    await c.storageChanged();
    await unaware.a.click('#btn-external-send');
    await c.choose('#drawer-permission-mode', 'readonly');
    assert.deepEqual(modes(unaware.local), ['readonly']);
    // It could not be stored here for a while, and is once another text has left.
    const gone = { ...over, ...GONE.sourceDeleted };
    const full = {};
    for (const [key, to] of [['x', id], ['y', 'claude:z']]) full[`agentclef_draft/${key}/${to}`] = JSON.stringify({ text: 'do it', images: [], at: 1, agent: 'Claude' });
    let taken;
    const [one, two] = [await openPage(t, { snapshot: unaware.snapshot, local: full, routes: { [`POST ${url('claude:z', '/queue/return')}`]: () => new Promise((resolve) => { taken = resolve; }) } }),
      await openPage(t, { snapshot: unaware.snapshot, local: full })];
    for (const page of [one, two]) await page.click(card(id));
    one.storageFull = true;
    await one.type('#drawer-prompt-input', 'do it, and more');
    await two.choose('#drawer-permission-mode', 'readonly');
    await one.push(snap([task(id, over), task('claude:z', { ...gone, agent: 'Claude' })], SOURCES));
    one.storageFull = false;
    taken({ ok: true });
    await one.settle();
    assert.deepEqual([modes(full), mode(one), box(one)], [['readonly', 'readonly'], 'readonly', 'do it, and more']);
    // The text comes back after the other tab had it forgotten: with the permission that was picked last, wherever.
    for (const where of ['a', 'b', 'closed']) {
      const back = await sendingTabs(t);
      if (where === 'closed') await back.a.click('#btn-close-drawer');
      await back[where === 'a' ? 'a' : 'b'].choose('#drawer-permission-mode', 'readonly');
      const [key] = draftKeys(back.local);
      if (where !== 'a') await back.a.storageChanged(key, back.local[key]);
      delete back.local[key];
      await back.a.storageChanged(key);
      back.answers[0].resolve(Object.assign(new Error('running'), { code: 'send_pending' }));
      await back.a.settle();
      assert.deepEqual(modes(back.local), ['readonly'], where);
      if (where !== 'closed') assert.equal(mode(back.a), 'readonly', where);
    }
  });

  test(`choices of another tab count while this one cannot follow it (${id})`, async (t) => {
    const entry = (permissionMode, over2) => ({ text: 'do it', images: [], at: 1, agent: over.agent, choices: { permissionMode, model: '', reasoningEffort: '' }, picked: ['permissionMode'], ...over2 });
    const open = async (permissionMode, { uploads, ...rest } = {}) => {
      const answers = [];
      const tabs = await twoTabs(t, id, over, { server: () => new Promise((resolve) => answers.push(resolve)), entry: entry(permissionMode), ...rest });
      const [a, b] = tabs.pages;
      for (const page of [a, b]) await page.click(card(id));
      let finish;
      if (uploads) {
        a.routes['POST /api/uploads'] = () => new Promise((resolve) => { finish = () => resolve({ name: 'late.png', path: '/uploads/late.png' }); });
        await a.attach('#drawer-image-file', LATE);
      }
      return { ...tabs, a, b, answers, finish: async () => { finish(); await a.settle(); } };
    };
    // While an image is on its way: what is picked there is shown here at once, and goes out.
    for (const [first, then] of [['default', 'readonly'], ['readonly', 'workspace_auto']]) {
      const { a, b, sent, answers, local } = await open(first, { uploads: true });
      await b.choose('#drawer-permission-mode', then);
      await a.storageChanged();
      assert.equal(mode(a), then);
      await a.click('#btn-send-prompt');
      assert.equal(sent()[0].permissionMode, then);
      answers[0](busy());
      await a.settle();
      await b.storageChanged();
      assert.deepEqual([mode(b), new Set(modes(local))], [then, new Set([then])]);
    }
    // The other tab also wrote something and took it back. This one sends before it hears of it: what it shows counts.
    for (const act of ['#drawer-permission-mode', '#drawer-model']) {
      const { a, b, sent, answers } = await open('readonly');
      for (const text of ['do it!', 'do it']) await b.type('#drawer-prompt-input', text);
      await b.choose(act, act === '#drawer-model' ? 'model-a' : 'workspace_auto');
      await a.click('#btn-send-prompt');
      assert.deepEqual([sent()[0].permissionMode, sent()[0].model, mode(a), model(a)], ['readonly', '', 'readonly', '']);
      answers[0](busy());
      for (const page of [a, b]) { await page.settle(); await page.storageChanged(); }
      assert.deepEqual([mode(a), mode(b), model(b)], ['readonly', ...(act === '#drawer-model' ? ['readonly', 'model-a'] : ['workspace_auto', ''])]);
    }
    // One of two entries of the same message arrives: neither is left.
    const both = await open('readonly');
    await both.b.choose('#drawer-permission-mode', 'workspace_auto');
    await both.a.click('#btn-send-prompt');
    assert.equal(stored(both.local).length, 2);
    both.answers[0]({ ok: true });
    for (const page of [both.a, both.b]) { await page.settle(); await page.storageChanged(); }
    assert.deepEqual([box(both.a), box(both.b), draftKeys(both.local)], ['', '', []]);
    // The same when the other one got an image before the answer, or was changed and changed back: nothing goes out twice.
    for (const act of ['image', 'words']) {
      const two = await open('readonly');
      if (act === 'words') for (const text of ['do it!', 'do it']) await two.b.type('#drawer-prompt-input', text);
      await two.b.choose('#drawer-permission-mode', 'workspace_auto');
      await two.a.click('#btn-send-prompt');
      await two.b.storageChanged();
      assert.equal(mode(two.b), 'workspace_auto');
      if (act === 'image') await two.b.attach('#drawer-image-file', LATE);
      two.answers[0]({ ok: true });
      for (const page of [two.a, two.b]) { await page.settle(); await page.storageChanged(); }
      const left = act === 'image' ? 1 : 0;
      assert.deepEqual([box(two.a), box(two.b), two.b.$$('#drawer-image-list .image-chip').length, draftKeys(two.local).length], ['', '', left, left], act);
    }
    // Two tabs that both wait follow each other without storing anything in turn.
    const turns = await open('default', { entry: entry('default', { picked: [] }) });
    for (const page of [turns.a, turns.b]) { await page.click('#btn-send-prompt'); await turns.a.storageChanged(); await turns.b.storageChanged(); }
    for (const [page, other, control, value] of [[turns.b, turns.a, '#drawer-model', 'model-a'], [turns.a, turns.b, '#drawer-permission-mode', 'readonly'], [turns.b, turns.a, '#drawer-effort', 'high']]) {
      await page.choose(control, value);
      const before = JSON.stringify(turns.local);
      for (const one of [other, page, other]) await one.storageChanged();
      assert.equal(JSON.stringify(turns.local), before);
      assert.equal(other.$(control).value, value);
    }
    // Other words there, with a stricter permission, and then the text is gone.
    const words = await open('workspace_auto', { uploads: true });
    await words.b.storageChanged();
    await words.b.type('#drawer-prompt-input', 'do it now');
    await words.b.choose('#drawer-permission-mode', 'readonly');
    await words.a.storageChanged();
    await words.b.type('#drawer-prompt-input', '');
    await words.a.storageChanged();
    await words.finish();
    assert.deepEqual([modes(words.local), box(words.a), mode(words.a)], [['readonly'], 'do it', 'readonly']);
    // The stricter one is shown, but the user picks the wider one again here: that is the last choice.
    for (const full of [false, true]) {
      const again = await open('workspace_auto', { uploads: true });
      await again.b.storageChanged();
      again.a.storageFull = full;
      await again.b.type('#drawer-prompt-input', 'do it now');
      await again.b.choose('#drawer-permission-mode', 'readonly');
      await again.a.storageChanged();
      assert.equal(mode(again.a), 'readonly');
      await again.a.choose('#drawer-permission-mode', 'workspace_auto');
      await again.b.type('#drawer-prompt-input', 'do it now!');
      await again.a.storageChanged();
      assert.equal(mode(again.a), 'workspace_auto');
      await again.a.click('#btn-send-prompt');
      assert.deepEqual([again.sent()[0].permissionMode, mode(again.b)], ['workspace_auto', 'readonly']);
    }
    // The other tab sent the text and forgot it while an image was on its way here. Sent from here too, it is kept until it arrived.
    for (const then of ['close', 'late image', 'reload']) {
      const sending = await open('default', { uploads: true });
      await sending.b.storageChanged();
      await sending.b.click('#btn-send-prompt');
      await sending.a.storageChanged();
      sending.answers[0]({ ok: true });
      await sending.b.settle();
      await sending.a.storageChanged();
      assert.deepEqual([box(sending.a), draftKeys(sending.local)], ['do it', []]);
      await sending.a.click('#btn-send-prompt');
      assert.equal(new Set(sending.sent().map(({ sendId }) => sendId)).size, 1);
      if (then === 'reload') {
        const next = await openPage(t, { snapshot: sending.snapshot, local: { ...sending.local } });
        await next.click(card(id));
        assert.equal(box(next), 'do it');
        continue;
      }
      await sending.a.click('#btn-close-drawer');
      if (then === 'late image') await sending.finish();
      sending.answers[1](Object.assign(new Error('running'), { code: 'send_pending' }));
      await sending.a.settle();
      assert.deepEqual(stored(sending.local).map(({ text, images }) => [text, images.length]), [['do it', then === 'late image' ? 1 : 0]], then);
    }
    // The other tab forgot the words, and left the image that was added since: the text comes back with it, and leaves it again.
    for (const extra of [false, true]) {
      const rest = await open('default');
      await rest.b.click('#btn-send-prompt');
      await rest.b.attach('#drawer-image-file', LATE);
      await rest.a.storageChanged();
      await rest.a.click('#btn-send-prompt');
      if (extra) {
        rest.b.routes['POST /api/uploads'] = { name: 'more.png', path: '/uploads/more.png' };
        await rest.b.storageChanged();
        await rest.b.attach('#drawer-image-file', LATE);
      }
      rest.answers[0]({ ok: true });
      await rest.b.settle();
      rest.answers[1](Object.assign(new Error('running'), { code: 'send_pending' }));
      await rest.a.settle();
      assert.ok(stored(rest.local).some(({ text, images }) => text === 'do it' && images.length >= 1), `extra: ${extra}`);
      const [{ sendId }] = rest.sent();
      await rest.a.push(snap([task(id, { ...over, sentIds: [sendId] })], SOURCES));
      const left = stored(rest.local);
      assert.deepEqual([left.some(({ text }) => text), new Set(left.flatMap(({ images }) => images.map(({ name }) => name)))], [false, new Set(extra ? ['late.png', 'more.png'] : ['late.png'])]);
    }
    // The same words there, written anew: the last choice counts, whoever makes it, and one message is left of it.
    for (const last of ['here', 'there']) {
      const turn = await open('workspace_auto', { uploads: true });
      await turn.b.storageChanged();
      for (const text of ['do it!', 'do it']) await turn.b.type('#drawer-prompt-input', text);
      await turn.b.choose('#drawer-permission-mode', 'readonly');
      await turn.a.storageChanged();
      await turn.a.choose('#drawer-permission-mode', 'workspace_auto');
      await turn.b.storageChanged();
      assert.deepEqual([modes(turn.local), mode(turn.b)], [['workspace_auto'], 'workspace_auto']);
      if (last === 'there') await turn.b.choose('#drawer-permission-mode', 'readonly');
      await turn.a.storageChanged();
      await turn.a.click('#btn-send-prompt');
      assert.equal(turn.sent()[0].permissionMode, last === 'there' ? 'readonly' : 'workspace_auto');
      turn.answers[0]({ ok: true });
      for (const page of [turn.a, turn.b]) { await page.settle(); await page.storageChanged(); }
      assert.deepEqual([box(turn.a), box(turn.b), draftKeys(turn.local)], ['', '', []]);
    }
    // So it does while the text is on its way from here, and when it is refused and sent again.
    for (const last of ['here', 'there']) {
      const turn = await open('workspace_auto');
      await turn.a.click('#btn-send-prompt');
      await turn.b.storageChanged();
      for (const text of ['do it!', 'do it']) await turn.b.type('#drawer-prompt-input', text);
      await turn.b.choose('#drawer-permission-mode', 'readonly');
      await turn.a.storageChanged();
      await turn.a.choose('#drawer-permission-mode', 'workspace_auto');
      await turn.b.storageChanged();
      assert.deepEqual([modes(turn.local), mode(turn.b)], [['workspace_auto'], 'workspace_auto']);
      if (last === 'there') for (const value of ['default', 'readonly']) await turn.b.choose('#drawer-permission-mode', value);
      await turn.a.storageChanged();
      turn.answers[0](busy());
      await turn.a.settle();
      await turn.a.click('#btn-external-send');
      const [first, again] = turn.sent();
      assert.deepEqual([again.permissionMode, again.sendId], [last === 'there' ? 'readonly' : 'workspace_auto', first.sendId]);
      turn.answers[1]({ ok: true });
      for (const page of [turn.a, turn.b]) { await page.settle(); await page.storageChanged(); }
      assert.deepEqual([box(turn.a), box(turn.b), draftKeys(turn.local)], ['', '', []]);
    }
    // An image is on its way in both tabs, and the first one to send has not got its own yet: the text goes out once.
    for (const change of [null, ['#drawer-permission-mode', 'readonly'], ['#drawer-model', 'model-a']]) {
      const both = await open('default', { uploads: true });
      let late;
      both.b.routes['POST /api/uploads'] = () => new Promise((resolve) => { late = () => resolve({ name: 'two.png', path: '/uploads/two.png' }); });
      await both.b.attach('#drawer-image-file', LATE);
      if (change) await both.b.choose(...change);
      await both.a.storageChanged();
      await both.finish();
      await both.b.click('#btn-send-prompt');
      both.answers[0]({ ok: true });
      await both.b.settle();
      await both.a.storageChanged();
      assert.deepEqual([box(both.a), both.a.$$('#drawer-image-list .image-chip').length], ['', 1], String(change));
      late();
      await both.b.settle();
      const images = stored(both.local).flatMap((draft) => draft.images.map(({ name }) => name));
      assert.deepEqual([new Set(images), stored(both.local).some(({ text }) => text)], [new Set(['late.png', 'two.png']), false]);
    }
    // The words come back to an image for which a stricter permission was picked since.
    for (const how of ['cleared', 'sent']) {
      const strict = await open('workspace_auto');
      if (how === 'sent') await strict.b.click('#btn-send-prompt');
      await strict.b.attach('#drawer-image-file', LATE);
      await strict.a.storageChanged();
      await strict.a.click('#btn-send-prompt');
      await strict.b.storageChanged();
      if (how === 'sent') {
        strict.answers[0]({ ok: true });
        await strict.b.settle();
      } else await strict.b.type('#drawer-prompt-input', '');
      await strict.b.choose('#drawer-permission-mode', 'readonly');
      strict.answers.at(-1)(Object.assign(new Error('running'), { code: 'send_pending' }));
      await strict.a.settle();
      await strict.b.storageChanged();
      assert.ok(stored(strict.local).some(({ text }) => text === 'do it'), how);
      assert.deepEqual([new Set(modes(strict.local)), mode(strict.b)], [new Set(['readonly']), 'readonly'], how);
    }
    // The other tab left only an image of it while another one was on its way here.
    for (const then of ['close', 'reload']) {
      const image = await open('default', { uploads: true });
      await image.b.storageChanged();
      await image.b.click('#btn-send-prompt');
      await image.b.attach('#drawer-image-file', LATE);
      await image.a.storageChanged();
      image.answers[0]({ ok: true });
      await image.b.settle();
      await image.a.storageChanged();
      await image.a.click('#btn-send-prompt');
      if (then === 'close') {
        await image.a.click('#btn-close-drawer');
        image.answers[1](Object.assign(new Error('running'), { code: 'send_pending' }));
        await image.a.settle();
      }
      const next = await openPage(t, { snapshot: image.snapshot, local: { ...image.local } });
      await next.click(card(id));
      assert.ok(stored(image.local).some(({ text }) => text === 'do it'), then);
      assert.ok(stored(image.local).some(({ images }) => images.length === 1), then);
    }
    // Each tab got an image of its own, so there are two entries. One arrived, and the other is not known to.
    const split = await open('default');
    await split.b.click('#btn-send-prompt');
    await split.a.storageChanged();
    await split.a.attach('#drawer-image-file', LATE);
    split.b.routes['POST /api/uploads'] = { name: 'two.png', path: '/uploads/two.png' };
    await split.b.attach('#drawer-image-file', LATE);
    await split.a.click('#btn-send-prompt');
    split.answers[1]({ ok: true });
    await split.a.settle();
    split.answers[0](Object.assign(new Error('running'), { code: 'send_pending' }));
    await split.b.settle();
    assert.deepEqual(stored(split.local).filter(({ text }) => text).map(({ text }) => text), ['do it']);
    assert.ok(stored(split.local).some(({ images }) => images.some(({ name }) => name === 'two.png')));
    // Nothing is sent where the permission is still to be chosen, and the text stays one.
    const ask = await open('', { entry: entry('', { picked: [] }), run: { lastSettings: { unknown: true } } });
    await ask.b.choose('#drawer-permission-mode', 'readonly');
    await ask.a.press('#drawer-prompt-input', 'Enter', { metaKey: true });
    assert.deepEqual([ask.sent().length, modes(ask.local)], [0, ['readonly']]);
    // The other tab picked a stricter one and then forgot the text, while an image was on its way or the text was.
    for (const closed of [false, true]) {
      const { a, b, local, finish } = await open('workspace_auto', { uploads: true });
      if (closed) await a.click('#btn-close-drawer');
      await b.choose('#drawer-permission-mode', 'readonly');
      await a.storageChanged();
      await b.type('#drawer-prompt-input', '');
      await a.storageChanged();
      await finish();
      assert.deepEqual([modes(local), stored(local)[0].images.length], [['readonly'], 1], `closed: ${closed}`);
    }
    const cleared = await open('workspace_auto');
    await cleared.a.click('#btn-send-prompt');
    await cleared.b.choose('#drawer-permission-mode', 'readonly');
    await cleared.a.storageChanged();
    await cleared.b.type('#drawer-prompt-input', '');
    await cleared.a.choose('#drawer-model', 'model-a');
    assert.deepEqual(modes(cleared.local), ['readonly']);
    // The card is missing for a moment.
    const missing = await open('workspace_auto');
    await missing.a.push(snap([task('claude:z')], SOURCES));
    await missing.b.choose('#drawer-permission-mode', 'readonly');
    await missing.a.storageChanged();
    assert.equal(mode(missing.a), 'readonly');
    await missing.a.type('#drawer-prompt-input', 'do it now');
    await missing.a.push(missing.snapshot);
    await missing.a.click('#btn-send-prompt');
    assert.deepEqual([missing.sent()[0].permissionMode, modes(missing.local)], ['readonly', ['readonly']]);
    // The session has another permission by now, which only the tab opened later offers.
    const narrower = await open('workspace_auto');
    const auto = snap([task(id, { ...over, lastSettings: { permissionMode: 'auto', model: '', reasoningEffort: '' } })], SOURCES);
    const late = await openPage(t, { snapshot: auto, local: narrower.local });
    await late.click(card(id));
    await late.choose('#drawer-permission-mode', 'auto');
    await narrower.a.storageChanged();
    await narrower.a.click('#btn-send-prompt');
    assert.equal(narrower.sent()[0].permissionMode, 'default');
    // A waiting message that was taken out goes back with what was picked last, also where nothing is picked yet.
    const from = (permissionMode) => ({ id: 'q1', at: 5, prompt: 'do it', images: [], permissionMode, model: '', reasoningEffort: '' });
    const back = await open('', { entry: entry('', { picked: [], from: from('workspace_auto') }), run: { lastSettings: { unknown: true } } });
    await back.b.choose('#drawer-permission-mode', 'readonly');
    await back.a.type('#drawer-prompt-input', 'do it now');
    assert.deepEqual(stored(back.local).map((one) => one.from.permissionMode), ['readonly', 'readonly']);
    const turned = await open('default', { entry: entry('default', { from: from('auto') }) });
    await turned.a.click('#btn-send-prompt');
    for (const one of ['readonly', 'default']) await turned.b.choose('#drawer-permission-mode', one);
    await turned.a.choose('#drawer-model', 'model-a');
    assert.deepEqual(stored(turned.local).map((one) => [one.from.permissionMode, one.from.model]), [['default', 'model-a']]);
  });

  test(`images that left in several tries do not stay, whichever try arrived (${id})`, async (t) => {
    const upload = async (page, name) => {
      page.routes['POST /api/uploads'] = { name, path: `/uploads/${name}` };
      await page.attach('#drawer-image-file', LATE);
    };
    const chips = (page) => page.$$('#drawer-image-list .image-chip-name').map((el) => el.textContent);
    // Sent without an image, then with 1, then with 1 and 2. Each answer gets lost but the last one.
    const tried = async (n, last = () => Promise.reject(new TypeError('Failed to fetch')), full = false) => {
      const local = {};
      const page = await openPage(t, { snapshot: snap([task(id, over), task('claude:z')], SOURCES), local, routes: { [`POST ${url(id, '/queue/return')}`]: { ok: true },
        [`POST ${url(id, '/prompt')}`]: (body) => (page.sent('POST', '/prompt').length < n ? Promise.reject(new TypeError('Failed to fetch')) : last(body)) } });
      await page.click(card(id));
      page.storageFull = full;
      await page.type('#drawer-prompt-input', 'do it');
      await page.click('#btn-send-prompt');
      for (let i = 1; i < n; i++) {
        await upload(page, `${i}.png`);
        await page.click('#btn-send-prompt');
      }
      return { page, local, sent: page.sent('POST', '/prompt').map(({ body }) => body) };
    };
    for (const [nth, rest] of [[1, ['2.png', '3.png']], [2, ['3.png']], [0, ['1.png', '2.png', '3.png']]]) {
      // An update says which one arrived ...
      const { page, local, sent } = await tried(3);
      await upload(page, '3.png');
      const ids = [sent[0].sendId, sent[nth].messageId].filter(Boolean);
      await page.push(snap([task(id, { ...over, sentIds: ids }), task('claude:z')], SOURCES));
      assert.deepEqual([box(page), chips(page), draftKeys(local).length], ['', rest, 1]);
      // ... or the server does when the text is sent once more ...
      const answered = await tried(4, (body) => ({ ok: true, duplicate: true, queued: false, whole: false, arrived: [body.tries[nth - 1]].filter(Boolean) }));
      const { sendId, tries, messageId } = answered.sent[3];
      assert.deepEqual([tries, new Set([sendId, messageId, ...tries]).size], [answered.sent.slice(1, 3).map((body) => body.messageId), 4]);
      assert.deepEqual([box(answered.page), chips(answered.page), draftKeys(answered.local).length], ['', rest, 1]);
      // ... and the queue is told all of it once the session is gone.
      const gone = await tried(3);
      await upload(gone.page, '3.png');
      await gone.page.push(snap([task(id, { ...over, ...GONE.sourceDeleted })], SOURCES));
      const { body } = gone.page.sent('POST', '/queue/return')[0];
      assert.deepEqual([body.sentImages, body.tries], [[], gone.sent.slice(1).map(({ messageId: one, images }) => ({ id: one, images }))]);
    }
    // Without room in storage this page still knows its own tries.
    const noRoom = await tried(3, (body) => ({ ok: true, duplicate: true, queued: false, whole: false, arrived: body.tries || [] }), true);
    assert.deepEqual([box(noRoom.page), chips(noRoom.page)], ['', ['2.png']]);
    // What version 0.18.6 kept of the last try still counts.
    const local = { [`agentclef_draft/x/${id}`]: JSON.stringify({ text: 'do it', at: 5, agent: over.agent, message: 'm3', sending: 'm1', sentImages: [], again: { id: 'm2', images: ['/uploads/1.png'] },
      images: ['1', '2'].map((name) => ({ name: `${name}.png`, path: `/uploads/${name}.png` })) }) };
    const [old, mixed] = [{ ...local }, { ...local }];
    const seen = await openPage(t, { snapshot: snap([task(id, { ...over, sentIds: ['m1', 'm2'] })], SOURCES), local });
    await seen.push(seen.snapshot);
    assert.deepEqual(stored(local).map(({ text, images }) => [text, images.map(({ name }) => name)]), [['', ['2.png']]]);
    const again = await openPage(t, { snapshot: snap([task(id, over)], SOURCES), local: old, routes: { [`POST ${url(id, '/prompt')}`]: { ok: true, duplicate: true, queued: false, whole: false, arrived: ['m2'] } } });
    await again.click(card(id));
    await again.click('#btn-send-prompt');
    assert.deepEqual([again.sent('POST', '/prompt')[0].body.tries, box(again), chips(again)], [['m2'], '', ['2.png']]);
    // Only the images that had not arrived come back to the box.
    assert.deepEqual(await (async () => { // that version may still be open in another tab, and adds its own note
      const both = { [`agentclef_draft/x/${id}`]: JSON.stringify({ ...JSON.parse(Object.values(mixed)[0]), tries: [{ id: 'm2', images: ['/uploads/1.png'] }], again: { id: 'm3', images: ['/uploads/2.png'] }, message: 'm4' }) };
      const page = await openPage(t, { snapshot: snap([task(id, { ...over, sentIds: ['m1', 'm3'] })], SOURCES), local: both });
      await page.push(page.snapshot);
      return stored(both).map(({ images }) => images.map(({ name }) => name));
    })(), [['1.png']]);
    const back = await openPage(t, { snapshot: snap([task(id, { ...over, ...GONE.sourceDeleted })], SOURCES), local: { [`agentclef_draft/x/${id}`]: JSON.stringify({ text: 'do it', at: 5, agent: over.agent, message: 'm3', sending: 'm1', sentImages: [],
      tries: [{ id: 'm2', images: ['/uploads/1.png'] }], images: ['1', '2'].map((name) => ({ name: `${name}.png`, path: `/uploads/${name}.png` })) }) },
      routes: { [`POST ${url(id, '/queue/return')}`]: () => new Promise((resolve, reject) => { back.refuse = reject; }) } });
    await back.push(back.snapshot);
    await back.push(snap([task(id, over)], SOURCES));
    back.refuse(Object.assign(new Error('open'), { code: 'queue_open_sent', sent: ['/uploads/1.png'] }));
    await back.settle();
    await back.click(card(id));
    assert.deepEqual([box(back), chips(back)], ['', ['2.png']]);
  });
}

for (const [id, over] of WRITERS) {
  test(`a text comes back when nothing says that it arrived, also in a box that was opened again (${id})`, async (t) => {
    for (const act of ['space', ...(over.source ? [] : ['permission', 'image'])]) {
      for (const renamed of [false, true]) {
        let answer;
        const { local, pages: [a, b] } = await twoTabs(t, id, over, { server: () => new Promise((resolve) => { answer = resolve; }) });
        await a.click(card(id));
        await a.type('#drawer-prompt-input', 'do it');
        await b.click(card(id));
        await a.click('#btn-send-prompt');
        await b.storageChanged();
        await a.click('#btn-close-drawer');
        if (act === 'space') await b.type('#drawer-prompt-input', 'do it ');
        else if (act === 'permission') await b.choose('#drawer-permission-mode', 'readonly');
        else await b.attach('#drawer-image-file', [{ name: 'late.png', type: 'image/png', content: 'x' }]);
        await a.click(card(id));
        const [key] = draftKeys(local);
        const raw = local[key];
        delete local[key];
        const moved = key.replace(id, `${id}-real`);
        if (renamed) local[moved] = raw; // the other tab learned the real ID of the session first
        await a.storageChanged(key);
        answer(Object.assign(new Error('running'), { code: 'send_pending' }));
        await a.settle();
        assert.deepEqual(draftKeys(local), [renamed ? moved : key], act);
        const { text, images, choices } = JSON.parse(local[renamed ? moved : key]);
        assert.deepEqual([text.trim(), images.length], ['do it', act === 'image' ? 1 : 0]);
        if (act === 'permission') assert.equal(choices.permissionMode, 'readonly');
        if (!renamed) assert.equal(box(a).trim(), 'do it', act);
      }
    }
  });
}

test('a kept text brings back only the choices that the user made, and never a wider permission', async (t) => {
  for (const [id, over] of WRITERS.slice(0, 2)) {
    const ran = (permissionMode, model = '') => snap([task(id, { ...over, lastSettings: { permissionMode, model, reasoningEffort: '' } })], SOURCES);
    for (const [first, picked, then, expected] of [['default', [], 'readonly', 'readonly'], ['readonly', [], 'default', 'readonly'],
      ['readonly', ['default', 'readonly'], 'default', 'readonly'], ['default', ['workspace_auto'], 'readonly', 'workspace_auto']]) {
      const local = {};
      let page = await openPage(t, { snapshot: ran(first, 'model-a'), local });
      await page.click(card(id));
      for (const mode of picked) await page.choose('#drawer-permission-mode', mode);
      await page.type('#drawer-prompt-input', 'text');
      for (let i = 0; i < 2; i++) { // what was not picked stays so when the text goes on
        page = await openPage(t, { snapshot: ran(then, 'model-b'), local });
        await page.click(card(id));
        assert.equal(page.$('#drawer-permission-mode').value, expected, `${id} ${first} ${picked}`);
        assert.match(JSON.stringify([page.$('#drawer-model').value, page.$('#drawer-model-custom').value]), /model-b/);
        await page.type('#drawer-prompt-input', `text ${i}`);
      }
    }
  }
});

test('the list tells of a scheduled task what waits and what arrived, but not its content', async (t) => {
  const items = [{ id: 'q1', prompt: 'secret', images: 0, sendId: 'mine' }, { id: 'q2', prompt: 'secret', images: 0 }];
  const full = task('claude:a', { scheduleRunId: 'r', sentIds: ['old'], liveRun: { status: 'running', prompt: 'secret', sendId: 'run', logs: [] }, queue: { ...waiting(null, 'x'), items } });
  const shown = publicTask(full);
  assert.deepEqual([shown.queued, shown.liveRun.sendId, JSON.stringify(shown).includes('secret')], [['mine', null], 'run', false]);
  for (const sending of ['mine', 'run', 'old', 'other']) {
    const local = { 'agentclef_draft/x/claude:a': JSON.stringify({ text: 'go', images: [], at: 1, sending }) };
    const page = await openPage(t, { snapshot: snap([shown], SOURCES), local });
    await page.push(snap([shown], SOURCES));
    assert.equal(draftKeys(local).length, sending === 'other' ? 1 : 0, sending);
  }
  const page = await openPage(t, { snapshot: snap([publicTask({ ...full, ...GONE.sourceDeleted, liveRun: null })], SOURCES) });
  await page.click('.view-tab[data-view="archive"]');
  assert.match(page.text(card('claude:a')), /보내지 못한 글 2건/);
});

for (const [id, over] of [['claude:a'], ['codex:b', { agent: 'Codex' }], ['agy:c', { agent: 'Gemini', source: 'agy' }]]) {
  test(`a text that comes back to its box can be changed and is kept again (${id})`, async (t) => {
    const usual = task(id, over);
    const gone = { ...usual, ...GONE.sourceDeleted };
    for (const [code, text, images] of [['queue_open', 'do it', 2], ['queue_open_sent', '', 1]]) {
      const local = { [`agentclef_draft/x/${id}`]: JSON.stringify({ text: 'do it', at: 1, agent: usual.agent, sending: 'X', sentImages: ['/uploads/a.png'],
        images: ['a', 'b'].map((name) => ({ name, path: `/uploads/${name}.png` })) }) };
      let answer;
      const page = await openPage(t, { snapshot: snap([usual], SOURCES), local, routes: { [`POST ${url(id, '/queue/return')}`]: () => new Promise((resolve, reject) => { answer = { resolve, reject }; }) } });
      const returned = () => page.sent('POST', '/queue/return').map((request) => request.body);
      await page.push(snap([gone], SOURCES));
      assert.deepEqual([returned()[0].sendId, returned()[0].sentImages], ['X', ['/uploads/a.png']]);
      await page.push(snap([usual], SOURCES));
      answer.reject(Object.assign(new Error('open'), { code }));
      await page.settle();
      await page.click(card(id));
      assert.deepEqual([page.$('#drawer-prompt-input').value, page.$$('#drawer-image-list .image-chip').length], [text, images], code);
      await page.type('#drawer-prompt-input', 'rewritten');
      await page.push(snap([gone], SOURCES));
      assert.deepEqual([returned()[1].prompt, returned()[1].images.length, returned()[1].sendId, returned()[1].sentImages], ['rewritten', images, undefined, undefined]);
    }
    // More images than one message takes: nothing is dropped.
    const draft = (text, names) => JSON.stringify({ text, at: 1, agent: usual.agent, images: names.map((name) => ({ name, path: `/uploads/${name}.png` })) });
    for (const full of [false, true]) {
    const local = { [`agentclef_draft/x/${id}`]: draft('do it', ['a', 'b']) };
    let refuse;
    const page = await openPage(t, { snapshot: snap([usual], SOURCES), local, routes: { [`POST ${url(id, '/queue/return')}`]: () => new Promise((resolve, reject) => { refuse = reject; }) } });
    await page.push(snap([gone], SOURCES));
    local[`agentclef_draft/y/${id}`] = draft('other', ['c', 'd', 'e']);
    await page.push(snap([usual], SOURCES));
    refuse(Object.assign(new Error('open'), { code: 'queue_open' }));
    const note = local.agentclef_returning;
    page.storageFull = full;
    await page.settle();
    if (full) { // it waits for room
      assert.equal(draftKeys(local).length, 1);
      page.storageFull = false;
      await page.advance(3000);
      // A tab that is opened meanwhile goes on with it too.
      local.agentclef_returning = note; // it fits again where it has just been
      const second = await openPage(t, { snapshot: snap([usual], SOURCES), local, routes: { [`POST ${url(id, '/queue/return')}`]: Object.assign(new Error('open'), { code: 'queue_open' }) } });
      await second.advance(3000);
      await second.settle();
      assert.equal(draftKeys(local).length, 2);
      refuse(Object.assign(new Error('open'), { code: 'queue_open' }));
      await page.settle();
    }
    assert.deepEqual(draftKeys(local).map((key) => JSON.parse(local[key])).map((entry) => [entry.text, entry.images.length]).sort(), [['do it', 2], ['other', 3]]);
    }
  });
}

test('the choices stay picked when another tab sends the text', async (t) => {
  const id = 'claude:a';
  const local = {};
  const snapshot = snap([task(id, { lastSettings: { permissionMode: 'default', model: '', reasoningEffort: '' } })], SOURCES);
  const page = await openPage(t, { snapshot, local });
  await page.click(card(id));
  await page.choose('#drawer-permission-mode', 'workspace_auto');
  await page.type('#drawer-prompt-input', 'one');
  for (const key of draftKeys(local)) delete local[key];
  await page.storageChanged();
  assert.deepEqual([page.$('#drawer-prompt-input').value, page.$('#drawer-permission-mode').value], ['', 'workspace_auto']);
  await page.type('#drawer-prompt-input', 'two');
  const next = await openPage(t, { snapshot, local });
  await next.click(card(id));
  assert.equal(next.$('#drawer-permission-mode').value, 'workspace_auto');
});

test('another tab does not replace a text that could not be saved, or an image on its way', async (t) => {
  const id = 'claude:a';
  const local = {};
  const snapshot = snap([task(id)], SOURCES);
  const first = await openPage(t, { snapshot, local });
  await first.click(card(id));
  await first.type('#drawer-prompt-input', 'text');
  let uploaded;
  const [a, b] = [await openPage(t, { snapshot, local }),
    await openPage(t, { snapshot, local, routes: { 'POST /api/uploads': () => new Promise((resolve) => { uploaded = resolve; }) } })];
  for (const page of [a, b]) await page.click(card(id));
  b.storageFull = true;
  await b.type('#drawer-prompt-input', 'text that is much longer');
  await a.type('#drawer-prompt-input', 'txt');
  await b.storageChanged();
  assert.equal(b.$('#drawer-prompt-input').value, 'text that is much longer');
  b.storageFull = false;
  await b.type('#drawer-prompt-input', 'text that is much longer.');
  assert.equal(draftKeys(local).length, 2);

  const c = await openPage(t, { snapshot, local });
  await c.click(card(id));
  await b.attach('#drawer-image-file', [{ name: 'a.png', type: 'image/png', content: 'x' }]);
  const same = c.$('#drawer-prompt-input').value === 'txt' ? a : c;
  await same.type('#drawer-prompt-input', 'changed');
  await b.storageChanged();
  uploaded({ name: 'a.png', path: '/uploads/a.png' });
  await b.settle();
  assert.ok(Object.values(local).some((raw) => raw.includes('/uploads/a.png') && raw.includes('much longer.')), 'the text goes on with its image');
});

test('a text stays in the box when another tab learns the real ID first, and a damaged entry has no badge', async (t) => {
  const run = { status: 'running', prompt: 'p', logs: [], permissionMode: 'default', temporaryId: 'new:1' };
  const local = { 'agentclef_draft/x/claude:z': 'not json' };
  const [early, late] = [snap([task('new:1', { liveRun: run }), task('claude:z')], SOURCES), snap([task('claude:real', { liveRun: run }), task('claude:z')], SOURCES)];
  const [a, b] = [await openPage(t, { snapshot: early, local }), await openPage(t, { snapshot: early, local })];
  assert.equal(a.$$('.badge-draft').length, 0);
  await b.click(card('new:1'));
  await b.type('#drawer-prompt-input', 'next');
  await a.push(late);
  await b.storageChanged();
  assert.equal(b.$('#drawer-prompt-input').value, 'next');
  await b.type('#drawer-prompt-input', 'next one');
  await b.push(late);
  await b.click('#btn-close-drawer');
  const texts = draftKeys(local).filter((key) => key.endsWith('claude:real')).map((key) => JSON.parse(local[key]).text);
  assert.deepEqual(texts, ['next one']);
});

test('a text follows a new session to its real ID', async (t) => {
  const run = { status: 'running', prompt: 'p', logs: [], permissionMode: 'default', temporaryId: 'new:1' };
  const local = {};
  const page = await openPage(t, { snapshot: snap([task('new:1', { liveRun: run })], SOURCES), local });
  await page.click(card('new:1'));
  await page.type('#drawer-prompt-input', 'next');
  await page.push(snap([task('claude:real', { liveRun: run })], SOURCES));
  assert.deepEqual(draftKeys(local).map((key) => key.split('/')[2]), ['claude:real']);
  assert.equal(page.$('#drawer-prompt-input').value, 'next');
  await page.type('#drawer-prompt-input', 'next one');
  assert.equal(draftKeys(local).length, 1);
});

test('a card without a record shows its texts and pictures, and closes with the last one', async (t) => {
  for (const [id, over] of WRITERS) {
    const queue = { ...waiting('restart', '<b>one</b>', ''), items: [
      { id: 'q1', prompt: '<b>one</b>', images: 1, pictures: [{ id: 'p1', version: 'v', name: 'a.png' }] }, { id: 'q2', prompt: '', images: 1, pictures: [{ id: 'p2', version: 'v', name: 'b.png' }] }] };
    const kept = task(id, { ...over, ...(over.source && { source: 'agy-kept' }), status: 'attention', actionType: 'review', recoveryOnly: true, kept: true, queue });
    const page = await openPage(t, { snapshot: snap([kept, task('claude:z')], SOURCES) });
    assert.match(page.text(card(id)), /기록 확인 안 됨[\s\S]*보내지 못한 글 2건[\s\S]*<b>one<\/b>[\s\S]*확인하지 못했습니다/);
    assert.equal(page.$$(`${card(id)} [data-ack-id]`).length, 0);
    await page.click(card(id));
    assert.deepEqual(['#drawer-prompt-form', '#drawer-prompt-unsupported', '#btn-drawer-done', '#drawer-queue'].map((el) => page.isVisible(el)), [false, false, false, true], id);
    assert.doesNotMatch(page.text('#drawer-queue'), /삭제되어/);
    assert.deepEqual([page.$$('[data-queue-copy]').length, page.$$('[data-queue-delete]').length, page.$$('#drawer-queue [data-picture]').length], [1, 2, 2]);

    // Its record is back while the details are open.
    await page.push(snap([task(id, { ...over, lastSettings: { permissionMode: 'workspace_auto' }, queue }), task('claude:z')], SOURCES));
    assert.equal(page.isVisible('#drawer-prompt-form'), true);
    if (!over.source) assert.equal(page.isVisible('#drawer-permission-note'), true, 'as if it had just been opened');
    await page.push(snap([kept, task('claude:z')], SOURCES));
    await page.push(snap([task('claude:z')], SOURCES));
    assert.equal(page.$('#detail-drawer').getAttribute('aria-hidden'), 'true');
  }
});

test('an approval shows the command and sends one answer for that request', async (t) => {
  const id = 'claude:a';
  const waiting = (token, detail) => snap([task(id, {
    status: 'attention', actionType: 'decision',
    liveRun: { status: 'running', prompt: 'p', logs: [], permissionMode: 'default', approval: { token, detail, cwd: '/work/shop', reason: 'why' } },
  })]);
  let answer;
  const route = `POST ${url(id, '/approval')}`;
  const page = await openPage(t, { snapshot: waiting('t1', 'rm <old>'), routes: { [route]: () => new Promise((resolve) => { answer = resolve; }) } });
  await page.click(card(id));
  assert.match(page.text('#drawer-approval-banner'), /why[\s\S]*rm <old>[\s\S]*\/work\/shop/);

  await page.click('[data-allow="yes"]');
  await page.push(waiting('t1', 'rm <old>'));
  assert.deepEqual(['yes', 'no'].map((v) => page.$(`[data-allow="${v}"]`).disabled), [true, true], 'an update does not allow a second answer');
  answer(new Error('try again'));
  await page.settle();
  assert.match(page.text('#toast-container'), /try again/);
  page.routes[route] = {};
  await page.click('[data-allow="yes"]');
  assert.deepEqual(page.sent('POST', '/approval').map((r) => [r.body.token, r.body.allow]), [['t1', true], ['t1', true]]);

  await page.push(waiting('t2', 'second command'));
  assert.match(page.text('#drawer-approval-banner'), /second command/);
  await page.click('[data-allow="no"]');
  assertBody(page.sent('POST', '/approval')[2], { token: 't2', allow: false });
  await page.push(snap([task(id)]));
  assert.equal(page.isVisible('#drawer-approval-banner'), false);
});

test('a new task is sent as filled in, and its details follow the real session ID', async (t) => {
  const temp = 'codex:new-1';
  const real = 'codex:real-1';
  const run = { status: 'running', prompt: 'build it', logs: [], permissionMode: 'default', temporaryId: temp };
  const page = await openPage(t, { snapshot: snap([], { epics: [{ id: 'e1', name: 'One' }] }) });
  page.routes['POST /api/tasks/new'] = () => {
    page.snapshot = snap([task(temp, { agent: 'Codex', status: 'running', liveRun: run })]);
    return { run: { taskId: temp } };
  };
  await page.click('#btn-new-task');
  await page.click('[data-new-agent="Codex"]');
  await page.type('#new-task-title', ' Short ');
  await page.type('#new-task-prompt', ' build it ');
  await page.press('#new-task-prompt', 'Enter', { metaKey: true });
  assertBody(page.sent('POST', '/api/tasks/new')[0], {
    agent: 'Codex', cwd: '/work/shop', useWorktree: false, title: 'Short', epicId: null, prompt: 'build it',
    permissionMode: 'default', model: '', reasoningEffort: '', images: [],
  });
  assert.equal(page.isVisible('#new-task-modal'), false);
  assert.equal(page.isVisible('#detail-drawer'), true);
  assert.equal(page.text('#drawer-title-text'), `Title ${temp}`);

  await page.type('#drawer-note', 'keep me');
  await page.advance(5000);
  await page.push(snap([task(real, { agent: 'Codex', status: 'attention', actionType: 'review', liveRun: { ...run, status: 'done' } })]));
  assert.equal(page.isVisible('#detail-drawer'), true);
  assert.equal(page.text('#drawer-title-text'), `Title ${real}`);
  assert.equal(page.$('#drawer-note').value, 'keep me');
  assert.equal(page.sent('GET', url(real, '/git')).length, 1);

  await page.type('#drawer-prompt-input', 'more');
  await page.push(page.snapshot);
  assert.equal(page.$('#drawer-prompt-input').value, 'more');
  await page.click('#btn-send-prompt');
  assert.deepEqual(page.sent('POST', '/prompt').map((r) => r.path), [url(real, '/prompt')]);
});

test('an instruction not sent yet follows a session that went on under a new ID', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('claude:old'), task('claude:b')]) });
  await page.click('[data-task-id="claude:old"]');
  await page.type('#drawer-prompt-input', 'not sent yet');
  await page.click('#btn-close-drawer');
  await page.click('[data-task-id="claude:b"]');
  await page.click('#btn-close-drawer');
  await page.push(snap([task('claude:now', { formerIds: ['claude:old'] }), task('claude:b')]));
  await page.click('[data-task-id="claude:now"]');
  assert.equal(page.$('#drawer-prompt-input').value, 'not sent yet');
});

test('open details follow a session that went on under a new ID', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('claude:old', { statusOverride: 'done' })]) });
  await page.click('[data-task-id="claude:old"]');
  assert.equal(page.$('#drawer-status-select').value, 'done');
  await page.type('#drawer-prompt-input', 'not sent yet');
  await page.push(snap([task('claude:now', { formerIds: ['claude:old'] })]));
  assert.equal(page.isVisible('#detail-drawer'), true);
  assert.equal(page.text('#drawer-title-text'), 'Title claude:now');
  assert.equal(page.$('#drawer-status-select').value, '');
  assert.equal(page.$('#drawer-prompt-input').value, 'not sent yet');
  await page.click('#btn-send-prompt');
  assert.deepEqual(page.sent('POST', '/prompt').map((r) => r.path), [url('claude:now', '/prompt')]);
});

test('details open even when the real session ID arrives before the new task answer', async (t) => {
  const page = await openPage(t, { snapshot: snap([]) });
  page.routes['POST /api/tasks/new'] = () => {
    page.snapshot = snap([task('claude:real', { liveRun: { status: 'running', prompt: 'x', logs: [], temporaryId: 'claude:new' } })]);
    return { run: { taskId: 'claude:new' } };
  };
  await page.click('#btn-new-task');
  await page.type('#new-task-prompt', 'x');
  await page.click('#btn-submit-new-task');
  assert.equal(page.text('#drawer-title-text'), 'Title claude:real');
});

test('a new task needs a folder and branch, sends every option and keeps the form on failure', async (t) => {
  const page = await openPage(t, {
    snapshot: snap([], { knownRepos: [], epics: [{ id: 'e1', name: 'One' }] }),
    routes: { 'POST /api/tasks/new': new Error('no such folder') },
  });
  const posts = () => page.sent('POST', '/api/tasks/new');
  await page.click('#btn-new-task');
  await page.click('[data-new-agent="Claude"]');
  await page.type('#new-task-prompt', 'do it');
  await page.click('#btn-submit-new-task');
  assert.equal(posts().length, 0, 'folder missing');
  await page.type('#new-task-cwd-custom', ' ~/work/x ');
  await page.click('#new-task-worktree');
  await page.click('#btn-submit-new-task');
  assert.equal(posts().length, 0, 'branch missing');
  await page.type('#new-task-branch', ' feat/x ');
  await page.choose('#new-task-model', '__custom__');
  await page.click('#btn-submit-new-task');
  assert.equal(posts().length, 0, 'model name missing');
  await page.type('#new-task-model-custom', 'my-model');
  await page.choose('#new-task-epic', 'e1');
  await page.choose('#new-task-permission', 'readonly');
  await page.click('#btn-submit-new-task');
  assertBody(posts()[0], {
    agent: 'Claude', cwd: ' ~/work/x ', useWorktree: true, branchName: 'feat/x', epicId: 'e1', prompt: 'do it',
    permissionMode: 'readonly', model: 'my-model',
  });
  assert.match(page.text('#toast-container'), /no such folder/);
  assert.equal(page.isVisible('#new-task-modal'), true);
  assert.equal(page.$('#new-task-prompt').value, 'do it');
  assert.equal(page.$('#btn-submit-new-task').disabled, false);

  await page.click('#btn-close-new-task');
  await page.click('#btn-new-task');
  assert.equal(page.$('#new-task-permission').value, 'default', 'permission is chosen again each time');
  assert.equal(page.$('#new-task-prompt').value, '');
});

test('a folder can be picked in Finder, and cancel or failure keeps what was typed', async (t) => {
  const pick = 'POST /api/pick-folder';
  const page = await openPage(t, { snapshot: snap([], { knownRepos: [{ cwd: '/w/a', repo: 'a', branch: 'main' }] }) });
  const cwd = () => page.$('#new-task-cwd-custom').value;
  await page.click('#btn-new-task');
  assert.equal(page.isVisible('#btn-pick-folder'), false, 'a listed repository needs no path');
  await page.choose('#new-task-repo-select', '__custom__');
  await page.type('#new-task-cwd-custom', '~/typed');

  page.routes[pick] = { path: null };
  await page.click('#btn-pick-folder');
  assert.equal(cwd(), '~/typed');
  assert.equal(page.text('#toast-container'), '');

  page.routes[pick] = new Error('no display');
  await page.click('#btn-pick-folder');
  assert.equal(cwd(), '~/typed');
  assert.match(page.text('#toast-container'), /직접 입력/);

  page.routes[pick] = () => {
    assert.equal(page.$('#btn-pick-folder').disabled, true, 'waits for the open dialog');
    return { path: '/Users/me/내 프로젝트/repo' };
  };
  await page.click('#btn-pick-folder');
  assert.equal(page.$('#btn-pick-folder').disabled, false);
  assert.equal(cwd(), '/Users/me/내 프로젝트/repo');

  // Browsers drop the focus of a button that gets disabled.
  page.routes[pick] = () => { page.document.focused = null; return { path: null }; };
  await page.click('#btn-pick-folder');
  assert.ok(page.document.activeElement === page.$('#new-task-cwd-custom'));
  page.routes[pick] = () => { page.$('#new-task-prompt').focus(); return { path: null }; };
  await page.click('#btn-pick-folder');
  assert.ok(page.document.activeElement === page.$('#new-task-prompt'), 'the user has moved on');

  page.routes[pick] = () => { page.$('#new-task-cwd-custom').value = '/typed/later'; return { path: '/picked' }; };
  await page.click('#btn-pick-folder');
  assert.equal(cwd(), '/typed/later', 'newer typing wins');
  page.routes[pick] = () => { page.$('#new-task-cwd-custom').value = ''; return { path: '/Users/me/내 프로젝트/repo' }; };
  await page.click('#btn-pick-folder');
  await page.type('#new-task-prompt', 'go');
  await page.click('#btn-submit-new-task');
  const sent = () => page.sent('POST', '/api/tasks/new').at(-1).body;
  assert.deepEqual([sent().cwd, sent().exactCwd], ['/Users/me/내 프로젝트/repo', true]);

  // Only a chosen folder is taken literally. A typed path may carry stray spaces.
  for (const [repo, typed, exact] of [['__custom__', '/typed ', undefined], ['/w/a', '', true]]) {
    page.routes['POST /api/tasks/new'] = new Error('stay open');
    if (!page.isVisible('#new-task-modal')) await page.click('#btn-new-task');
    await page.choose('#new-task-repo-select', repo);
    if (typed) await page.type('#new-task-cwd-custom', typed);
    await page.type('#new-task-prompt', 'go');
    await page.click('#btn-submit-new-task');
    assert.deepEqual([sent().cwd, sent().exactCwd], [typed || repo, exact]);
  }
});

test('changing language translates the page, keeps drafts and is remembered', async (t) => {
  const page = await openPage(t, { snapshot: mixed() });
  const labels = () => page.$$('[data-i18n]');
  await page.click(card('claude:decision'));
  const effort = page.$('#drawer-effort').options.find((o) => o.value).value;
  await page.choose('#drawer-effort', effort);
  await page.type('#drawer-prompt-input', 'draft');
  const korean = page.text('#board-root');
  assert.match(korean, HANGUL);

  for (const lang of ['en', 'ja']) {
    await page.choose('#lang-select', lang);
    assert.equal(page.document.documentElement.lang, lang);
    assert.doesNotMatch(page.text('#board-root'), HANGUL, lang);
    assert.doesNotMatch(page.text('#detail-drawer'), HANGUL, lang);
    for (const el of labels()) {
      assert.doesNotMatch(el.textContent, HANGUL, `${lang}: ${el.dataset.i18n}`);
      assert.notEqual(el.textContent, el.dataset.i18n, `${lang}: missing text`);
    }
    for (const el of page.$$('[data-i18n-placeholder]')) assert.doesNotMatch(el.placeholder, HANGUL, lang);
    for (const el of page.$$('[title]')) assert.doesNotMatch(el.title, HANGUL, lang);
    for (const el of page.$$('[aria-label]')) assert.doesNotMatch(el.getAttribute('aria-label'), HANGUL, lang);
  }
  assert.equal(page.$('#drawer-prompt-input').value, 'draft');
  assert.equal(page.$('#drawer-effort').value, effort);

  const again = await openPage(t, { snapshot: mixed(), local: page.local });
  assert.equal(again.$('#lang-select').value, 'ja');
  assert.doesNotMatch(again.text('#board-root'), HANGUL);
  await again.choose('#lang-select', 'ko');
  assert.equal(again.text('#board-root'), korean);
});

test('a dropped live stream reconnects and shows new tasks', async (t) => {
  const page = await openPage(t, { snapshot: snap([task('claude:a')]) });
  assert.equal((await page.dropStream()).closed, true);
  await page.advance(30_000);
  await page.push(snap([task('claude:a'), task('claude:b')]));
  assert.deepEqual(board(page), ['claude:a', 'claude:b']);
});

test('header settings and new epics reach the server, and appearance is remembered', async (t) => {
  const page = await openPage(t, { snapshot: snap([]) });
  await page.click('#btn-toggle-notify');
  await page.choose('#lookback-select', '30');
  assert.deepEqual(page.sent('PATCH', '/api/settings').map((r) => r.body), [{ notifyMacOS: false }, { lookbackDays: 30 }]);

  await page.click('#btn-new-epic');
  await page.type('#epic-name', ' Billing ');
  await page.click('#epic-form [type="submit"]');
  assertBody(page.sent('POST', '/api/epics')[0], { name: 'Billing', description: '' });
  assert.equal(page.isVisible('#epic-modal'), false);

  const root = (p) => ['data-theme', 'data-accent'].map((name) => p.document.documentElement.getAttribute(name));
  await page.click('#btn-theme');
  await page.click('.accent-dot[data-accent="amber"]');
  assert.deepEqual(root(page), ['light', 'amber']);
  assert.deepEqual(root(await openPage(t, { snapshot: snap([]), local: page.local })), ['light', 'amber']);
});

const CODEX_LIST = { status: 'ok', defaultEfforts: ['low'], models: [
  { value: 'big', label: 'Big', efforts: ['low', 'high', 'ultra'], defaultEffort: 'low' },
  { value: 'small', label: 'Small', efforts: ['low', 'high'], defaultEffort: 'low' },
  { value: 'plain', label: 'Plain', efforts: [] },
] };
const CLAUDE_LIST = { status: 'ok', defaultEfforts: ['low'], models: [
  { value: 'opus', label: 'Opus', detail: 'claude-opus-9', efforts: ['low', 'max'] },
] };
const listRoutes = (codex = CODEX_LIST, claude = CLAUDE_LIST) => (
  { 'GET /api/models?agent=Codex': codex, 'GET /api/models?agent=Claude': claude });
const later = () => {
  let answer;
  const promise = new Promise((resolve) => { answer = resolve; });
  return { route: () => promise, answer };
};
const optionValues = (page, selector) => page.$(selector).options.map((o) => o.value);
const chosen = (page, form) => [page.$(`#${form}-model`).value, page.$(`#${form}-effort`).value];
const warnings = (page, form) => page.$$(`#${form}-model-note .model-note-warn`).map((el) => el.textContent).join('\n');
/** Typing alone does not finish an edit; leaving the field does. */
const typeAndLeave = async (page, selector, value) => {
  await page.type(selector, value);
  page.$(selector).dispatchEvent({ type: 'change', bubbles: true });
  await page.settle();
};
const openNewTask = async (t, agent, options = {}) => {
  const page = await openPage(t, { snapshot: snap([]), routes: listRoutes(), ...options });
  await page.click('#btn-new-task');
  await page.click(`[data-new-agent="${agent}"]`);
  return page;
};

test('changing the model keeps a supported effort and explains a dropped one', async (t) => {
  const page = await openNewTask(t, 'Codex');
  await page.choose('#new-task-model', 'big');
  await page.choose('#new-task-effort', 'high');
  await page.choose('#new-task-model', 'small');
  assert.deepEqual(chosen(page, 'new-task'), ['small', 'high']);
  assert.equal(warnings(page, 'new-task'), '');

  await page.choose('#new-task-model', 'big');
  await page.choose('#new-task-effort', 'ultra');
  await page.choose('#new-task-model', 'small');
  assert.deepEqual(chosen(page, 'new-task'), ['small', '']);
  assert.deepEqual(optionValues(page, '#new-task-effort'), ['', 'low', 'high']);
  assert.match(warnings(page, 'new-task'), /Small[\s\S]*Ultra/);
});

test('typing a listed model ID checks the effort like choosing it', async (t) => {
  const page = await openNewTask(t, 'Codex');
  await page.choose('#new-task-model', 'big');
  await page.choose('#new-task-effort', 'ultra');
  await page.choose('#new-task-model', '__custom__');
  assert.equal(page.$('#new-task-effort').value, 'ultra', 'an unknown model may support it');
  await typeAndLeave(page, '#new-task-model-custom', 'big');
  assert.equal(page.$('#new-task-effort').value, 'ultra');
  assert.equal(warnings(page, 'new-task'), '');
  await typeAndLeave(page, '#new-task-model-custom', 'small');
  assert.equal(page.$('#new-task-effort').value, '');
  assert.match(warnings(page, 'new-task'), /Small[\s\S]*Ultra/);
});

test('a previous model missing from the list stays filled in with a note, a known full ID has none', async (t) => {
  const run = (model, reasoningEffort) => ({ status: 'done', prompt: 'p', logs: [], permissionMode: 'default', model, reasoningEffort });
  const page = await openPage(t, { routes: listRoutes(), snapshot: snap([
    task('codex:gone', { agent: 'Codex', liveRun: run('gone-model', 'high') }),
    task('claude:full', { liveRun: run('claude-opus-9', 'max') }),
  ]) });
  await page.click(card('codex:gone'));
  assert.deepEqual(chosen(page, 'drawer'), ['__custom__', 'high']);
  assert.equal(page.isVisible('#drawer-model-custom'), true);
  assert.equal(page.$('#drawer-model-custom').value, 'gone-model');
  assert.match(warnings(page, 'drawer'), /gone-model/);

  await page.click('#btn-close-drawer');
  await page.click(card('claude:full'));
  assert.equal(page.$('#drawer-model-custom').value, 'claude-opus-9');
  assert.equal(page.$('#drawer-effort').value, 'max');
  assert.equal(warnings(page, 'drawer'), '');
});

test('a list that arrives late keeps the model being typed and earlier choices', async (t) => {
  const typing = later();
  const page = await openNewTask(t, 'Codex', { routes: listRoutes(typing.route) });
  await page.choose('#new-task-effort', 'high');
  await page.choose('#new-task-model', '__custom__');
  // On the way to a longer ID, the text can match a listed model.
  await page.type('#new-task-model-custom', 'big');
  typing.answer(CODEX_LIST);
  await page.settle();
  assert.ok(optionValues(page, '#new-task-model').includes('small'), 'the list has arrived');
  assert.deepEqual(chosen(page, 'new-task'), ['__custom__', 'high']);
  assert.equal(page.$('#new-task-model-custom').value, 'big');
  assert.equal(page.document.activeElement, page.$('#new-task-model-custom'));

  const previous = later();
  const id = 'codex:a';
  const details = await openPage(t, { routes: listRoutes(previous.route), snapshot: snap([task(id, { agent: 'Codex',
    liveRun: { status: 'done', prompt: 'p', logs: [], permissionMode: 'default', model: 'big', reasoningEffort: 'ultra' } })]) });
  await details.click(card(id));
  assert.deepEqual(chosen(details, 'drawer'), ['big', 'ultra']);
  assert.equal(warnings(details, 'drawer'), '');
  previous.answer(CODEX_LIST);
  await details.settle();
  assert.ok(optionValues(details, '#drawer-model').includes('small'));
  assert.deepEqual(chosen(details, 'drawer'), ['big', 'ultra']);
  assert.equal(warnings(details, 'drawer'), '');
});

test('a slow Codex list does not replace the choices of the agent now selected', async (t) => {
  const slow = later();
  const page = await openNewTask(t, 'Codex', { routes: listRoutes(slow.route) });
  await page.click('[data-new-agent="Claude"]');
  await page.choose('#new-task-model', 'opus');
  await page.choose('#new-task-effort', 'max');
  slow.answer(CODEX_LIST);
  await page.settle();
  assert.deepEqual(optionValues(page, '#new-task-model'), ['', 'opus', '__custom__']);
  assert.deepEqual(chosen(page, 'new-task'), ['opus', 'max']);
  await page.click('[data-new-agent="Codex"]');
  assert.deepEqual(optionValues(page, '#new-task-model'), ['', 'big', 'small', 'plain', '__custom__']);
});

test('a failed lookup leaves usable choices or the last list, and can be retried', async (t) => {
  const page = await openNewTask(t, 'Codex', { routes: listRoutes(new Error('down'), new Error('down')) });
  const retry = '#new-task-model-note button';
  assert.deepEqual(optionValues(page, '#new-task-model'), ['', '__custom__']);
  assert.notEqual(warnings(page, 'new-task'), '');
  await page.click('[data-new-agent="Claude"]');
  assert.deepEqual(optionValues(page, '#new-task-model'), ['', 'opus', 'sonnet', 'haiku', '__custom__']);
  assert.notEqual(warnings(page, 'new-task'), '');

  page.routes['POST /api/models?agent=Claude'] = CLAUDE_LIST;
  await page.click(retry);
  assert.deepEqual(optionValues(page, '#new-task-model'), ['', 'opus', '__custom__']);
  assert.equal(warnings(page, 'new-task'), '');

  for (const answer of [new Error('down'), { ...CLAUDE_LIST, status: 'error' }]) {
    await page.choose('#new-task-model', 'opus');
    page.routes['POST /api/models?agent=Claude'] = answer;
    await page.click(retry);
    assert.deepEqual(optionValues(page, '#new-task-model'), ['', 'opus', '__custom__']);
    assert.equal(page.$('#new-task-model').value, 'opus');
    assert.notEqual(warnings(page, 'new-task'), '', 'the old list is marked');
    assert.equal(page.isVisible(retry), true);
  }
});

test('a dropped effort note follows the language and goes away after choosing again', async (t) => {
  const page = await openNewTask(t, 'Codex');
  await page.choose('#new-task-model', 'big');
  await page.choose('#new-task-effort', 'ultra');
  await page.choose('#new-task-model', 'small');
  const korean = warnings(page, 'new-task');
  assert.match(korean, HANGUL);
  for (const lang of ['en', 'ja']) {
    await page.choose('#lang-select', lang);
    assert.match(warnings(page, 'new-task'), /Small[\s\S]*Ultra|Ultra[\s\S]*Small/, lang);
    assert.doesNotMatch(page.text('#new-task-model-note'), HANGUL, lang);
  }
  await page.choose('#new-task-effort', 'high');
  assert.equal(warnings(page, 'new-task'), '');
  assert.deepEqual(chosen(page, 'new-task'), ['small', 'high']);
});

test('a model without reasoning levels locks the effort choice', async (t) => {
  const page = await openNewTask(t, 'Codex');
  await page.choose('#new-task-model', 'big');
  await page.choose('#new-task-effort', 'high');
  await page.choose('#new-task-model', 'plain');
  assert.equal(page.$('#new-task-effort').disabled, true);
  assert.equal(page.$('#new-task-effort').value, '');
  assert.match(warnings(page, 'new-task'), /Plain/);
  await page.choose('#new-task-model', 'small');
  assert.equal(page.$('#new-task-effort').disabled, false);
});

test('sending to a session open elsewhere asks first, then sends the chosen model and effort', async (t) => {
  const id = 'codex:a';
  const send = `POST ${url(id, '/prompt')}`;
  const page = await openPage(t, { snapshot: snap([task(id, { agent: 'Codex' })]),
    routes: { ...listRoutes(), [send]: Object.assign(new Error('busy'), { code: 'external_active' }) } });
  await page.click(card(id));
  await page.choose('#drawer-model', 'big');
  await page.choose('#drawer-effort', 'ultra');
  await page.type('#drawer-prompt-input', 'go on');
  await page.click('#btn-send-prompt');
  assert.equal(page.isVisible('#drawer-external'), true);
  await page.push(page.snapshot);
  assert.deepEqual(chosen(page, 'drawer'), ['big', 'ultra']);

  page.routes[send] = {};
  await page.click('#btn-external-send');
  const requests = page.sent('POST', '/prompt');
  assertBody(requests[0], { force: false, model: 'big', reasoningEffort: 'ultra' });
  assertBody(requests[1], { force: true, prompt: 'go on', model: 'big', reasoningEffort: 'ultra' });
  assert.equal(page.isVisible('#drawer-external'), false);
});

for (const readOnly of [false, true]) {
  test(`${readOnly ? 'read-only' : 'scheduled'} subsessions stay on the parent card after filtering`, async t => {
    const parent = task('claude:root', { status: 'running' });
    const child = task('claude:child', {
      parentId: parent.id, status: 'attention', actionType: 'decision',
      scheduleRunId: readOnly ? undefined : 'run', actionHighlight: 'PRIVATE',
    });
    const tasks = [parent, child].map(item => publicTask(item, readOnly));
    assert.doesNotMatch(JSON.stringify(tasks), /PRIVATE/);
    const page = await openPage(t, { snapshot: snap(tasks, { settings: { readOnly } }) });
    assert.deepEqual(board(page), [parent.id]);
    assert.ok(page.$('.badge-row .badge-decision'));
    await page.click('.family-toggle');
    assert.deepEqual(page.$$('.family-child').map(row => row.dataset.childId), [child.id]);
  });
}

test('linked sessions share one urgent slot, keep their disclosure and open the correct drawer', async t => {
  const parent = task('claude:root', { status: 'running' });
  const child = task('claude:child', { parentId: parent.id, status: 'attention', actionType: 'decision',
    title: 'Confirm <merge>', actionHighlight: 'Merge PR?', lastUserPrompt: 'Check green tests' });
  const snapshot = snap([child, parent, task('claude:leaf', { parentId: child.id })]);
  const page = await openPage(t, { snapshot });
  assert.deepEqual(board(page), [parent.id]);
  assert.deepEqual(kpis(page), [1, 0, 0, 0]);
  assert.match(page.text('.family-alert'), /Merge PR/);
  await page.click('.family-alert');
  await page.push(snapshot);
  assert.equal(page.$$('.family-child').length, 2);
  assert.match(page.text('.family'), /Check green tests/);
  await page.click('.family-toggle');
  assert.ok(page.$('.family-alert'));
  await page.type('#search-input', 'green tests');
  assert.deepEqual(board(page), [parent.id]);
  await page.click('.family-toggle');
  assert.ok(page.$('.family-alert'));
  await page.click('.family-alert');
  await page.click('[data-child-id="claude:child"]');
  assert.equal(page.text('#drawer-title-text'), child.title);
});

test('a card listed for its children says why first and clears one question at a time', async t => {
  const parent = task('claude:root', { status: 'waiting' });
  const ask = (id, text, extra) => task(id, { parentId: parent.id, status: 'attention', actionType: 'decision',
    title: 'Title ' + id, actionHighlight: text, ...extra });
  const one = ask('claude:one', 'Merge <PR>?', { acknowledgedAt: 5 });
  const two = ask('claude:two', 'Which name?');
  const page = await openPage(t, { snapshot: snap([parent, one, two]) });
  const ackChild = '.family-alert [data-ack-id]';
  const firstBadge = () => page.$$('.badge-row .badge')[0];
  assert.match(firstBadge().textContent, /2/);
  assert.ok(firstBadge().classList.contains('badge-decision'));
  assert.match(page.text('.family-alert'), /Title claude:one\s+Merge <PR>\?/);

  await page.click(ackChild);
  assertBody(page.sent('PATCH', url(one.id))[0], { acknowledgedAt: T0, statusOverride: null });
  assert.equal(page.sent('PATCH', url(parent.id)).length, 0, 'the parent keeps its own state');
  assert.equal(page.isVisible('#detail-drawer'), false);
  assert.equal(page.$$('.family-child').length, 0, 'the list stays folded');
  await undo(page);
  assertBody(page.sent('PATCH', url(one.id))[1], { acknowledgedAt: 5 });

  const seen = { ...one, status: 'done', actionType: null };
  await page.push(snap([parent, seen, two]));
  assert.match(firstBadge().textContent, /1/);
  assert.match(page.text('.family-alert'), /Which name/);
  await page.push(snap([parent, seen, { ...two, status: 'done', actionType: null }]));
  assert.equal(page.$$('.family-alert').length, 0);
  assert.equal(page.$$('.badge-decision').length, 0);

  // A CLI is blocked on these two, and an archived card has nothing left to clear.
  for (const extra of [{ liveRun: { status: 'running', approval: { token: 'x', detail: 'npm test' } } },
    { actionHighlight: '실행 승인 대기 중: npm test' }]) {
    await page.push(snap([parent, { ...two, ...extra }]));
    assert.ok(page.$('.family-view'));
    assert.equal(page.$$(ackChild).length, 0);
  }
  await page.push(snap([{ ...parent, archived: true }, { ...two, archived: true }]));
  await page.click('[data-view="archive"]');
  assert.ok(page.$('.family-view'));
  assert.equal(page.$$(ackChild).length, 0);
});

test('the details list the steps behind the count on the card', async t => {
  const steps = [{ title: '<b>수정</b>', status: 'done' }, { title: 'PR 생성', status: 'active' }, { title: '병합', status: 'pending' }];
  const one = extra => task('claude:a', { status: 'running', progress: { done: 1, total: 3, steps }, ...extra });
  const page = await openPage(t, { snapshot: snap([one()]) });
  const hidden = () => page.$('#drawer-steps-section').classList.contains('hidden');
  assert.equal(page.text('.progress-label'), '1/3 완료');
  await page.click('[data-task-id="claude:a"]');
  assert.equal(hidden(), false);
  assert.equal(page.text('#drawer-steps-count'), '3단계 중 1개 완료');
  assert.deepEqual(page.$$('#drawer-steps li').map(el => el.className), ['is-done', 'is-active', 'is-pending']);
  assert.match(page.text('#drawer-steps'), /<b>수정<\/b>/, 'a title is text, not markup');
  assert.equal(page.text('#drawer-steps small'), '진행 중');
  await page.push(snap([one({ status: 'attention', actionType: 'review' })]));
  assert.equal(page.$$('#drawer-steps li').length, 3);
  assert.equal(page.$$('#drawer-steps small').length, 0, 'nothing is in progress once the work has stopped');
  for (const progress of [null, { done: 1, total: 3 }, { done: 1, total: 3, steps: [] }]) {
    await page.push(snap([one({ progress })]));
    assert.equal(hidden(), true);
  }
});

test('internal agents stay under their parent and do not expose resume controls', async t => {
  const workers = [{ status: 'running', title: 'Verify', progress: { done: 2, total: 5 } },
    { status: 'unknown', title: 'Layout' }];
  const page = await openPage(t, { snapshot: snap([task('codex:a', { agent: 'Codex', workers }),
    task('claude:orphan', { parentId: 'claude:missing' })]) });
  assert.deepEqual(board(page), ['codex:a', 'claude:orphan']);
  await page.click('.family-toggle');
  assert.match(page.text('.family'), /2\/5/);
  assert.equal(page.$$('[data-child-id]').length, 0);
  await page.click('[data-view="repo"]');
  assert.equal(page.$$('.family-child').length, 2);
});

test('subsessions and subagents are counted and labelled apart, and only a subsession offers to open', async t => {
  const agent = (id, extra) => ({ id, parentId: 'claude:root', title: id, updatedAt: T0, status: 'done', ...extra });
  const asks = { status: 'attention', actionType: 'decision', actionHighlight: 'Which?' };
  const root = workers => task('claude:root', { status: 'running', workers });
  const child = extra => task('claude:child', { parentId: 'claude:root', title: 'child', status: 'running', ...extra });
  const badges = () => page.$$('.badge-row .badge-decision').map(el => el.textContent);
  const heading = () => page.text('.family-toggle').trim().split('\n')[0];
  const page = await openPage(t, { snapshot: snap([root([agent('a', asks), agent('b')]), child(asks)]) });
  assert.equal(heading(), '하위 세션 1 · 하위 에이전트 2');
  assert.deepEqual(badges(), ['💬 하위 세션 결정 필요 1건', '💬 하위 에이전트 결정 필요 1건']);
  await page.click('.family-toggle');
  for (const row of page.$$('.family-child')) {
    const session = row.dataset.childId === 'claude:child';
    assert.equal(row.querySelector('.family-kind').textContent, session ? '세션' : '에이전트');
    assert.equal(row.querySelector('.family-open').textContent, session ? '›' : '');
  }
  // A kind that is absent is left out instead of being counted as 0.
  await page.push(snap([root([agent('a', asks)])]));
  assert.equal(heading(), '하위 에이전트 1');
  assert.deepEqual(badges(), ['💬 하위 에이전트 결정 필요 1건']);
  await page.push(snap([root([]), child()]));
  assert.equal(heading(), '하위 세션 1');
  assert.deepEqual(badges(), []);
});

test('a decision moves its branch with it and internal results can be acknowledged', async t => {
  const parent = task('claude:root', { status: 'running' });
  const nested = task('claude:branch', { parentId: parent.id, workers: [
    { id: 'worker:one', parentId: 'claude:branch', title: 'Question', updatedAt: T0, status: 'attention', actionType: 'decision' },
  ] });
  const snapshot = snap([parent, task('claude:other', { parentId: parent.id, status: 'running' }), nested]);
  const page = await openPage(t, { snapshot });
  await page.click('.family-alert');
  assert.deepEqual(page.$$('.family-child').map(el => el.dataset.childId), [nested.id, undefined, 'claude:other']);
  await page.click('[data-ack-id="worker:one"]');
  assertBody(page.requests.find(req => req.method === 'PATCH'), { acknowledgedAt: T0 });
});

test('the toast stays in the top bar, off the cards, and only the latest one is shown', async (t) => {
  const review = { status: 'attention', actionType: 'review' };
  const page = await openPage(t, { snapshot: snap([task('claude:a', review), task('claude:b', review)]) });
  const rect = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
  page.$('.view-tabs').rect = rect(20, 74, 270, 107);
  page.$('.topbar-primary-actions').rect = rect(834, 77, 980, 104);
  const box = page.$('#toast-container');
  box.rect = rect(0, 0, 223, 37);

  await page.click('[data-ack-id="claude:a"]');
  assert.deepEqual([box.style.left, box.style.top], ['389px', '72px'], 'centred between the tabs and the buttons');
  await page.advance(4000);
  await page.click('[data-ack-id="claude:b"]');
  assert.equal(page.$$('.toast').length, 1);
  await page.advance(4000);
  assert.equal(page.$$('.toast').length, 1, 'the replaced toast does not take the new one with it');

  page.$('.topbar-primary-actions').rect = rect(520, 77, 666, 104);
  page.resize(780);
  assert.equal(box.style.left, '279px', 'kept clear of the tabs');
  page.resize(390);
  assert.deepEqual([box.style.left, box.style.top], ['20px', '10px'], 'over the logo when there is no room');

  await undo(page);
  assertBody(page.sent('PATCH', url('claude:b')).at(-1), { acknowledgedAt: null });
});

test('every toast can be closed with the X at its end, which keeps the change', async (t) => {
  const id = 'claude:a';
  const root = task('claude:root');
  const leaf = task('claude:leaf', { parentId: root.id, status: 'attention', actionType: 'review', reviewKey: 'key' });
  const page = await openPage(t, {
    snapshot: snap([task(id, { status: 'attention', actionType: 'review' }),
      task('claude:b', { status: 'attention', actionType: 'review' }), root, leaf]),
    routes: { 'POST /api/reviews/ack': { batch: 'batch-1', count: 1 } },
  });
  const close = async () => {
    const buttons = page.$$('.toast button');
    assert.equal(buttons.at(-1).className, 'toast-close-btn', 'the X comes last');
    assert.equal(buttons.at(-1).getAttribute('aria-label'), '닫기');
    await page.click('.toast-close-btn');
    assert.equal(page.$$('.toast').length, 0);
  };

  await page.click(`[data-ack-id="${id}"]`);
  assert.equal(page.$$('.toast-undo-btn').length, 1);
  await close();
  assert.equal(page.sent('PATCH', url(id)).length, 1, 'closing does not undo');

  await page.click('.bulk-review');
  assert.equal(page.$$('.bulk-toast').length, 1);
  await close();
  assert.equal(page.sent('POST', '/api/reviews/undo').length, 0);

  page.routes[`PATCH ${url('claude:b')}`] = new Error('offline');
  await page.click('[data-ack-id="claude:b"]');
  assert.equal(page.$$('.toast-undo-btn').length, 0, 'a plain message');
  await close();
});

test('bulk confirmation includes only displayed results and offers undo for the actual batch', async t => {
  const parent = task('claude:main', { status: 'running', workers: [
    { id: 'agent:a', title: 'Agent A', parentId: 'claude:main', status: 'attention', actionType: 'review', reviewKey: 'one', updatedAt: T0 },
    { id: 'agent:b', title: 'Agent B', parentId: 'claude:main', status: 'attention', actionType: 'blocked', updatedAt: T0 },
  ] });
  const child = (id, actionType, key) => task(id, { parentId: parent.id, status: 'attention', actionType, reviewKey: key });
  const snapshot = snap([parent, child('claude:b', 'review', 'two'), child('claude:c', 'decision')]);
  const page = await openPage(t, { snapshot, routes: {
    'POST /api/reviews/ack': { batch: 'batch-1', count: 1 }, 'POST /api/reviews/undo': { count: 1 },
  } });
  assert.match(page.text('.bulk-review'), /2/);
  await page.click('.bulk-review');
  assertBody(page.sent('POST', '/api/reviews/ack')[0], { rootId: parent.id, keys: ['one', 'two'] });
  assert.match(page.text('.bulk-toast'), /1/);
  assert.equal(page.isVisible('#detail-drawer'), false);
  assert.equal(page.$$('.family-alert').length, 1);
  await undo(page);
  assertBody(page.sent('POST', '/api/reviews/undo')[0], { batch: 'batch-1' });
  await page.push(snap([{ ...parent, workers: [], status: 'attention', actionType: 'review', reviewKey: 'parent' },
    child('claude:b', 'review', 'two')]));
  assert.match(page.text('.bulk-review'), /2/);
  await page.push(snap([parent, child('claude:c', 'decision')]));
  assert.match(page.text('.bulk-review'), /1/);
  await page.push(snap([{ ...parent, workers: [] }, child('claude:c', 'decision')]));
  assert.equal(page.$$('.bulk-review').length, 0);
});

test('a stale or failed batch does not show an undo offer', async t => {
  const route = 'POST /api/reviews/ack';
  const page = await openPage(t, { snapshot: snap([task('root'), task('leaf', { parentId: 'root', status: 'attention',
    actionType: 'review', reviewKey: 'key' })]), routes: { [route]: { count: 0 } } });
  await page.click('.bulk-review');
  assert.equal(page.$$('.toast-undo-btn').length, 0);
  page.routes[route] = new Error('Could not save');
  await page.click('.bulk-review');
  assert.match(page.text('#toast-container'), /Could not save/);
  assert.equal(page.$('.bulk-review').disabled, false);
});

test('the epic view lists a child under its own epic without changing the counts', async t => {
  const parent = task('claude:root', { status: 'running', epicId: 'e2' });
  const child = task('claude:child', { parentId: parent.id, epicId: 'e1', status: 'attention', actionType: 'review' });
  const snapshot = snap([parent, child, task('claude:leaf', { parentId: child.id }), task('claude:same', { parentId: parent.id, epicId: 'e2' }),
    task('claude:gone', { parentId: parent.id, epicId: 'deleted' })],
    { epics: [{ id: 'e1', name: 'Billing', color: '#123456' }, { id: 'e2', name: 'Search', color: '#654321' }] });
  const page = await openPage(t, { snapshot });
  assert.deepEqual(board(page), [parent.id]);
  const before = kpis(page);
  await page.click('[data-view="epic"]');
  assert.deepEqual(board(page), [child.id, parent.id]);
  assert.deepEqual(kpis(page), before);
  assert.match(page.$$('.section-group')[0].textContent, /Billing/);
  assert.ok(page.$$('.section-group')[0].querySelector(card(child.id)));
  assert.match(page.$$('.family-toggle')[0].textContent, /1/);
  assert.match(page.$$('.family-toggle')[1].textContent, /2/);
});

const turn = (role, text, over) => ({ role, text, time: '10:00:00', ...over });
const talk = (id, over) => task(id, { recentTurns: [turn('user', 'short')], ...over });

test('the conversation window shows full text safely and only changes on refresh', async (t) => {
  const id = 'claude:a';
  const route = `GET ${url(id, '/conversation')}`;
  let answer;
  const page = await openPage(t, { snapshot: snap([talk(id)]), routes: { [route]: () => new Promise((resolve) => { answer = resolve; }) } });
  await page.click(card(id));
  page.$('#conversation-list').scrollHeight = 900;
  await page.click('#btn-open-conversation');
  assert.equal(page.isVisible('#conversation-modal'), true);
  assert.equal(page.document.activeElement.id, 'btn-close-conversation');
  const loading = page.text('#conversation-list').trim();
  assert.ok(loading);

  answer({ turns: [turn('user', 'line 1\n\n  line 2'), turn('assistant', '<img src=x onerror=1>', { truncated: true })] });
  await page.settle();
  assert.deepEqual(page.$$('#conversation-list .conversation-text').map((el) => el.textContent), ['line 1\n\n  line 2', '<img src=x onerror=1>']);
  assert.equal(page.$$('#conversation-list img').length, 0);
  assert.equal(page.$$('#conversation-list .conversation-cut').length, 1);
  assert.match(page.text('#conversation-subtitle'), new RegExp(`Title ${id}.*2`));
  assert.equal(page.$('#conversation-list').scrollTop, 900, 'the latest message is in view');

  page.$('#conversation-list').scrollTop = 100;
  await page.push(snap([talk(id, { title: 'New title', recentTurns: [turn('user', 'newer')] })]));
  assert.equal(page.$('#conversation-list').scrollTop, 100);
  assert.match(page.text('#conversation-list'), /line 1/);
  assert.equal(page.sent('GET', '/conversation').length, 1);

  await page.click('#btn-refresh-conversation');
  assert.match(page.text('#conversation-list'), /line 1/, 'the text stays while refreshing');
  answer(new Error('no'));
  await page.settle();
  assert.match(page.text('#conversation-list'), /line 1/);
  assert.equal(page.isVisible('#conversation-note'), true);
  assert.notEqual(page.text('#conversation-note'), loading);

  await page.click('#btn-refresh-conversation');
  answer({ turns: [turn('user', 'fresh')] });
  await page.settle();
  assert.deepEqual(page.$$('#conversation-list .conversation-text').map((el) => el.textContent), ['fresh']);
  assert.equal(page.isVisible('#conversation-note'), false);

  await page.click('#conversation-backdrop');
  assert.equal(page.isVisible('#conversation-modal'), false);
  assert.equal(page.isVisible('#detail-drawer'), true);
  assert.equal(page.document.activeElement.id, 'btn-open-conversation');
});

test('answers are formatted in the conversation and the summary, and what the user wrote is not', async (t) => {
  const id = 'codex:a';
  const text = '**굵게**\n\n| a | b |\n|---|---|\n| 1 | 2 |';
  const shown = (over) => snap([talk(id, { fullSummary: text, recentTurns: [turn('assistant', 'short', { tables: 1 })], ...over })]);
  const page = await openPage(t, { snapshot: shown(),
    routes: { [`GET ${url(id, '/conversation')}`]: { turns: [turn('user', text), turn('assistant', text)] } } });
  await page.click(card(id));
  assert.equal(page.$$('#drawer-summary td').length, 2);
  assert.equal(page.text('#drawer-summary strong'), '굵게');
  assert.match(page.text('#drawer-timeline .turn-chip'), /1/);
  const cell = page.$('#drawer-summary td');
  await page.push(shown({ updatedAt: Date.now() }));
  assert.equal(page.$('#drawer-summary td'), cell, 'an update with the same answer leaves the text alone');
  await page.push(shown({ fullSummary: '다음', recentTurns: [turn('assistant', 'short')] }));
  assert.equal(page.text('#drawer-summary'), '다음');
  assert.equal(page.$$('#drawer-timeline .turn-chip').length, 0);

  await page.click('#btn-open-conversation');
  const [asked, answered] = page.$$('#conversation-list .conversation-text');
  assert.equal(asked.textContent, text);
  assert.equal(answered.querySelectorAll('td').length, 2);
});

test('pictures of an answer are shown, enlarged on a click and explained when they are missing', async (t) => {
  const id = 'claude:a';
  const pictures = [{ id: 'P1', version: '7', label: '전', name: 'a.png', target: '/x/a.png' }, { id: 'P2', label: '보낸 시안', name: 'b.png' }];
  const page = await openPage(t, { snapshot: snap([talk(id, { fullSummary: '글\n\n![전](/x/a.png)', pictures, recentTurns: [turn('assistant', '글', { pictures: 2 })] })]),
    routes: { 'GET /api/pictures/P2': new Error('gone') } });
  await page.click(card(id));
  assert.deepEqual(page.$$('#drawer-summary .pic').map((el) => el.dataset.label), ['전', '보낸 시안']);
  assert.match(page.text('#drawer-timeline .turn-chip'), /2/);
  await page.click('#drawer-summary .pic');
  assert.equal(page.$('#picture-viewer').hasAttribute('open'), true);
  assert.match(page.$('#picture-large').src, /\/api\/pictures\/P1\?v=7$/);
  assert.equal(page.text('#picture-name'), '전 · a.png');
  page.$('#btn-close-picture').focus();
  await page.click('#btn-close-picture');
  assert.equal(page.$('#picture-viewer').hasAttribute('open'), false);
  assert.equal(page.document.activeElement.id, 'btn-close-drawer', 'the focus is not left in the closed window');

  page.$$('#drawer-summary .pic img')[1].dispatchEvent({ type: 'error', bubbles: true });
  await page.settle();
  assert.equal(page.$$('#drawer-summary .pic').length, 1);
  assert.match(page.text('#drawer-summary .pic-gone'), /보낸 시안 · ./);
});

test('documents of an answer have a card and open from it and from their link', async (t) => {
  const id = 'gemini:a';
  const doc = (over) => ({ title: '개선안', name: 'a.md', summary: '비교한 문서', asks: false, kind: 'text', targets: [], card: true, ...over });
  const page = await openPage(t, { snapshot: snap([talk(id)]), routes: {
    [`GET /api/tasks/${encodeURIComponent(id)}/conversation`]: { turns: [turn('assistant', '[여기](file:///b/a.md) <b>', { documents: [
      doc({ id: 'D1', asks: true, targets: ['file:///b/a.md'] }), doc({ title: '정리', name: 'b.html', kind: 'html' }), doc({ title: '옛 문서', name: 'c.md', kind: 'missing' }), doc({ id: 'D2', title: '숨김', card: false })] })] },
    'GET /api/documents/D1': { title: '개선안', name: 'a.md', text: '## 문제\n\n<img src=x>\n\n![전](a.png)', pictures: [{ id: 'P1', label: '전', name: 'a.png', target: 'a.png' }] },
  } });
  await page.click(card(id));
  await page.click('#btn-open-conversation');
  const cards = page.$$('#conversation-list .doc');
  assert.equal(cards.length, 3);
  assert.equal(cards[0].querySelectorAll('.doc-asks').length, 1);
  assert.deepEqual(cards.map((el) => el.querySelectorAll('[data-document]').length), [1, 0, 0]);
  assert.match(cards[1].textContent, /b\.html · ./);
  assert.match(cards[2].textContent, /c\.md · ./);
  for (const from of ['#conversation-list .doc-link', '#conversation-list .doc .btn']) {
    await page.click(from);
    assert.equal(page.$('#document-viewer').hasAttribute('open'), true);
    assert.equal(page.text('#document-title'), '개선안');
    assert.equal(page.$$('#document-body .pic').length, 1);
    assert.equal(page.$$('#document-body img').length, 1, 'HTML in a document stays text');
    await page.click('#btn-close-document');
    assert.equal(page.$('#document-viewer').hasAttribute('open'), false);
  }
});

test('loading, no messages and a failed read are told apart, and a failure can be retried', async (t) => {
  const id = 'claude:a';
  const route = `GET ${url(id, '/conversation')}`;
  const page = await openPage(t, { snapshot: snap([talk(id)]), routes: { [route]: new Error('no') } });
  await page.click(card(id));
  await page.click('#btn-open-conversation');
  const failed = page.text('#conversation-list').trim();
  page.routes[route] = { turns: [] };
  await page.click('#btn-refresh-conversation');
  const empty = page.text('#conversation-list').trim();
  page.routes[route] = () => new Promise(() => {});
  await page.click('#btn-refresh-conversation');
  const loading = page.text('#conversation-list').trim();
  assert.equal(new Set([failed, empty, loading, '']).size, 4);
});

test('a late conversation never appears in the window of another task', async (t) => {
  const answers = {};
  const wait = (id) => ({ [`GET ${url(id, '/conversation')}`]: () => new Promise((resolve) => { (answers[id] ||= []).push(resolve); }) });
  const page = await openPage(t, { snapshot: snap([talk('claude:a'), talk('claude:b')]), routes: { ...wait('claude:a'), ...wait('claude:b') } });
  await page.click(card('claude:a'));
  await page.click('#btn-open-conversation');
  await page.click('#btn-close-conversation');
  await page.click('#btn-close-drawer');
  await page.click(card('claude:b'));
  await page.click('#btn-open-conversation');
  answers['claude:a'][0]({ turns: [turn('user', 'from A')] });
  await page.settle();
  assert.doesNotMatch(page.text('#conversation-modal'), /from A|claude:a/);
  await page.click('#btn-refresh-conversation');
  answers['claude:b'][1]({ turns: [turn('user', 'newest B')] });
  await page.settle();
  answers['claude:b'][0]({ turns: [turn('user', 'older B')] });
  await page.settle();
  assert.match(page.text('#conversation-list'), /newest B/);
  assert.doesNotMatch(page.text('#conversation-list'), /older B/);

  // A late failure is as foreign to the window as a late answer.
  await page.click('#btn-refresh-conversation');
  await page.click('#btn-refresh-conversation');
  answers['claude:b'][3]({ turns: [turn('user', 'last B')], partial: true });
  await page.settle();
  const note = page.text('#conversation-note');
  assert.ok(note, 'missing messages are mentioned');
  answers['claude:b'][2](new Error('late'));
  await page.settle();
  assert.match(page.text('#conversation-list'), /last B/);
  assert.equal(page.text('#conversation-note'), note);
});

const toast = (page) => page.text('#toast-container');
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

test('a card says so when a change is not saved, and its button works again', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, {
    snapshot: snap([task(id, { status: 'attention', actionType: 'review' })]),
    routes: { [`PATCH ${url(id)}`]: offline },
  });
  for (const button of ['.btn-ack', '.btn-wait']) {
    await page.click(`${card(id)} ${button}`);
    assert.match(toast(page), /저장하지 못했습니다/);
    assert.equal(page.$$('.toast-undo-btn').length, 0, 'nothing to undo');
    assert.equal(page.$(`${card(id)} ${button}`).disabled, false);
  }
  page.routes[`PATCH ${url(id)}`] = {};
  await page.click(`${card(id)} .btn-ack`);
  assert.doesNotMatch(toast(page), /저장하지 못했습니다/);
  assert.equal(page.sent('PATCH', url(id)).length, 3);
});

test('details that are not saved say so, keep what was typed and leave the drawer open', async (t) => {
  const id = 'claude:a';
  const page = await openPage(t, {
    snapshot: snap([task(id, { status: 'attention', actionType: 'review', epicId: 'e1' }), task('claude:b')],
      { epics: [{ id: 'e1', name: 'One' }, { id: 'e2', name: 'Two' }] }),
    routes: { [`PATCH ${url(id)}`]: offline },
  });
  const failed = async (act) => {
    await act();
    assert.match(toast(page), /저장하지 못했습니다/);
    assert.equal(page.isVisible('#detail-drawer'), true);
    await page.advance(4000);
    assert.equal(toast(page), '');
  };
  await page.click(card(id));
  await failed(() => page.choose('#drawer-epic-select', 'e2'));
  assert.equal(page.$('#drawer-epic-select').value, 'e1');
  await failed(() => page.choose('#drawer-status-select', 'waiting'));
  assert.equal(page.$('#drawer-status-select').value, '');
  await failed(() => page.click('#btn-drawer-done'));
  await failed(() => page.click('#btn-drawer-archive'));
  await page.click('#btn-edit-title');
  await page.type('#drawer-title-input', 'New name');
  await failed(() => page.click('#drawer-title-form [type="submit"]'));
  assert.equal(page.isVisible('#drawer-title-form'), true);
  assert.equal(page.$('#drawer-title-input').value, 'New name');
  await page.type('#drawer-note', 'keep me');
  await failed(() => page.advance(500));
  await page.click('#btn-close-drawer');
  await page.click(card('claude:b'));
  await page.click('#btn-close-drawer');
  await page.click(card(id));
  assert.equal(page.$('#drawer-note').value, 'keep me');
});

test('settings and epics that are not saved say so', async (t) => {
  const page = await openPage(t, {
    snapshot: snap([task('claude:a')], { epics: [{ id: 'e1', name: 'One' }] }),
    routes: { 'PATCH /api/settings': offline, 'POST /api/epics': offline, 'DELETE /api/epics/e1': offline, 'POST /api/notify/test': offline },
  });
  const failed = async (act, text = /저장하지 못했습니다/) => {
    await act();
    assert.match(toast(page), text);
    await page.advance(4000);
  };
  await failed(() => page.click('#btn-toggle-notify'));
  await failed(() => page.choose('#lookback-select', '30'));
  assert.equal(page.$('#lookback-select').value, '14');
  await failed(() => page.click('#btn-test-notify'), /알림 발송 실패/);
  await page.click('#btn-new-epic');
  await page.type('#epic-name', 'Billing');
  await failed(() => page.click('#epic-form [type="submit"]'));
  assert.equal(page.isVisible('#epic-modal'), true);
  assert.equal(page.$('#epic-name').value, 'Billing');
  await page.click('#btn-close-epic-modal');
  await page.click('[data-view="epic"]');
  page.confirmAnswer = true;
  await failed(() => page.click('.btn-delete-epic'));
});

test('a started task is never reported as failed when only the refresh fails', async (t) => {
  const page = await openPage(t, { snapshot: snap([]), routes: { 'POST /api/tasks/new': { run: { taskId: 'claude:new-1' } } } });
  page.routes['GET /api/state'] = offline;
  await page.click('#btn-new-task');
  await page.click('[data-new-agent="Claude"]');
  await page.type('#new-task-prompt', 'do it');
  await page.click('#btn-submit-new-task');
  assert.match(toast(page), /Claude 새 Task를 시작했습니다\. 목록은 연결되면 갱신됩니다\./);
  assert.doesNotMatch(toast(page), /실패/);
  assert.equal(page.isVisible('#new-task-modal'), false);
  assert.equal(page.$('#btn-submit-new-task').disabled, false);
});

test('the archive does not show the status filter it ignores', async (t) => {
  const page = await openPage(t, { snapshot: mixed() });
  const active = () => page.$$('.kpi-card.active').map((el) => el.dataset.status);
  await page.click('.kpi-card[data-status="running"]');
  await page.click('[data-view="archive"]');
  assert.deepEqual(board(page), ['claude:archived']);
  assert.deepEqual(active(), []);
  assert.equal(page.isVisible('#filter-banner'), false);
  await page.click('.chip[data-agent="Claude"]');
  assert.equal(page.text('#filter-banner-text'), 'Claude');
  await page.click('[data-view="status"]');
  assert.deepEqual(active(), ['running']);
  assert.match(page.text('#filter-banner-text'), /진행 중/);
});

test('a schedule that was cut off says why on its card', async (t) => {
  const cut = (id, scheduleReason) => task(id, { status: 'attention', actionType: 'blocked', scheduleRunId: 'r', scheduleReason, actionHighlight: '' });
  const page = await openPage(t, { snapshot: snap([cut('claude:t', 'timeout'), cut('claude:e', 'expired'), cut('claude:f', null)]) });
  assert.match(page.text(card('claude:t')), /30분 안에 끝나지 않아 중지했습니다/);
  assert.match(page.text(card('claude:e')), /승인 대기 시간이 지나 중지했습니다/);
  assert.doesNotMatch(page.text(card('claude:f')), /중지했습니다/);
});

test('without a preview the drawer still offers the full conversation, and nothing old stays behind', async (t) => {
  const PROMPT = 'PROMPT OF THE RUN';
  const started = (id) => task(id, { recentTurns: undefined, status: 'running' });
  const page = await openPage(t, {
    snapshot: snap([talk('claude:a'), task('claude:b'), started('new:c')]),
    routes: { [`GET ${url('claude:b', '/conversation')}`]: { turns: [turn('user', PROMPT)] } },
  });
  const isEmpty = (label) => {
    assert.equal(page.isVisible('#drawer-timeline-section'), true, label);
    assert.equal(page.isVisible('#btn-open-conversation'), true, label);
    assert.equal(page.text('#drawer-timeline-count'), '', label);
    assert.equal(page.$$('#drawer-timeline .timeline-turn').length, 0, label);
    assert.equal(page.$$('#drawer-timeline .timeline-empty').length, 1, label);
    return page.text('#drawer-timeline').trim();
  };
  const isFilled = (text) => {
    assert.match(page.text('#drawer-timeline'), new RegExp(text));
    assert.match(page.text('#drawer-timeline-count'), /1/);
    assert.equal(page.$$('#drawer-timeline .timeline-empty').length, 0);
  };
  await page.click(card('claude:a'));
  isFilled('short');
  await page.click('#btn-close-drawer');
  await page.click(card('claude:b'));
  const hint = isEmpty('another task');
  assert.ok(hint);

  await page.click('#btn-open-conversation');
  assert.match(page.text('#conversation-list'), new RegExp(PROMPT));
  await page.click('#btn-close-conversation');

  // Tool output can push the last messages out of the preview, and a reply brings one back.
  await page.push(snap([talk('claude:a'), task('claude:b', { recentTurns: [turn('assistant', 'arrived')] }), started('new:c')]));
  isFilled('arrived');
  await page.push(snap([talk('claude:a'), task('claude:b'), started('new:c')]));
  assert.equal(isEmpty('after an update'), hint);

  const hints = new Set([hint]);
  for (const lang of ['en', 'ja']) {
    await page.choose('#lang-select', lang);
    hints.add(isEmpty(lang));
    assert.doesNotMatch(page.text('#drawer-timeline'), HANGUL);
  }
  assert.equal(hints.size, 3);

  await page.click('#btn-close-drawer');
  await page.click(card('new:c'));
  isEmpty('a task that has just started');
});

test('a scheduled task never claims to have no preview while its details are on the way', async (t) => {
  const id = 'claude:s';
  const listed = (over) => snap([task(id, { scheduleRunId: 'r1', ...over })]); // the list leaves the content out
  const full = (text) => task(id, { scheduleRunId: 'r1', recentTurns: [turn('user', text)] });
  const route = `GET ${url(id, '/detail')}`;
  const page = await openPage(t, { snapshot: listed(), routes: { [route]: full('first') } });
  const shows = (text) => {
    assert.match(page.text('#drawer-timeline'), new RegExp(text));
    assert.equal(page.$$('#drawer-timeline .timeline-empty').length, 0);
  };
  page.$('#drawer-timeline').scrollHeight = 500;
  await page.click(card(id));
  shows('first');
  assert.equal(page.$('#drawer-timeline').scrollTop, 500, 'the latest message is in view');

  let answer;
  page.routes[route] = () => new Promise((resolve) => { answer = resolve; });
  await page.push(listed({ updatedAt: T0 + 1 }));
  shows('first');
  answer(full('second'));
  await page.settle();
  shows('second');
  page.routes[route] = new Error('no');
  await page.push(listed({ updatedAt: T0 + 2 }));
  shows('second');

  // With an unreadable store.json the server gives out no content, and what it gave out before goes away too.
  page.routes[route] = () => new Promise((resolve) => { answer = resolve; });
  await page.push(listed({ updatedAt: T0 + 3 }));
  await page.push({ ...listed(), settings: { readOnly: true } });
  answer(full('third'));
  await page.settle();
  assert.doesNotMatch(page.text('#drawer-timeline'), /second|third/);
  await page.click('#btn-close-drawer');
  await page.click(card(id));
  assert.equal(page.isVisible('#detail-drawer'), true, 'opens like any other task in this mode');

  await page.click('#btn-close-drawer');
  await page.push(listed());
  await page.click(card(id));
  await page.push({ ...listed(), settings: { readOnly: true } });
  answer(full('fourth'));
  await page.settle();
  assert.doesNotMatch(page.text('#drawer-timeline'), /fourth/, 'the settings became unreadable while it opened');
});

const asked = [{ question: 'Where <b>to</b>?', header: 'Scope', multiSelect: false,
  options: [{ label: 'Front', description: 'Only <i>there</i>' }, { label: 'Back', description: '' }] },
{ question: 'Name?', header: '', multiSelect: false, options: [] }];

test('questions from an app are shown on the card and in the details, without anything to choose', async (t) => {
  const id = 'codex:q';
  const open = (over) => snap([task(id, { agent: 'Codex', status: 'attention', actionType: 'decision', actionHighlight: 'x', questions: asked, ...over })]);
  const page = await openPage(t, { snapshot: open() });
  const choices = () => page.$$(`${card(id)} .callout-options li`).map((el) => el.textContent);
  assert.match(page.text(card(id)), /2.*Where <b>to<\/b>\?/);
  assert.deepEqual(choices(), ['Front', 'Back']);

  await page.click(card(id));
  assert.equal(page.isVisible('#question-panel'), true);
  for (const text of ['Codex', 'Scope', 'Where <b>to</b>?', 'Only <i>there</i>', 'Back', 'Name?']) assert.ok(page.text('#question-panel').includes(text), text);
  assert.equal(page.$$('#question-panel input, #question-panel button').length, 0);

  for (const [lang, own, elsewhere] of [['ko', /AgentClef에서 시작.*아래 입력창/, /시작한 앱이나 터미널/],
    ['ja', /AgentClef で開始.*下の入力欄/, /開始したアプリまたはターミナル/], ['en', /started in AgentClef.*box below/, /app or terminal where this task was started/]]) {
    await page.push(open({ startedHere: true }));
    await page.choose('#lang-select', lang);
    assert.match(page.text('#question-panel'), own);
    await page.push(open());
    assert.match(page.text('#question-panel'), elsewhere);
    assert.doesNotMatch(page.text('#question-panel'), own);
  }

  await page.push(open({ status: 'running', actionType: null, actionHighlight: 'Working on it' }));
  assert.match(page.text(card(id)), /Working on it[\s\S]*Where/, 'Codex works on after asking');
  assert.equal(page.isVisible('#question-panel'), true);
  for (const over of [{ status: 'done' }, { questions: [] }, { liveRun: { status: 'running', logs: [] } }, { liveRun: { status: 'stopped', startedAt: T0 - 5000, endedAt: T0, logs: [] } }]) {
    await page.push(open(over));
    assert.deepEqual([choices(), page.isVisible('#question-panel')], [[], false], JSON.stringify(over));
  }
  for (const [startedAt, endedAt] of [[T0 - 60_000, T0 - 50_000], [T0 + 5000, T0 + 6000]]) {
    await page.push(open({ updatedAt: T0, liveRun: { status: 'done', startedAt, endedAt, logs: [] } }));
    assert.equal(page.isVisible('#question-panel'), true, 'asked elsewhere, after or before our own run');
  }
  // The run failed without answering, so the task is as new as its end, but the first question is not from it.
  const run = { status: 'error', startedAt: T0 - 5000, endedAt: T0, logs: [] };
  await page.push(open({ actionType: 'blocked', actionHighlight: 'exit 1', liveRun: run, questions: [{ ...asked[0], askedAt: T0 - 60_000 }, { ...asked[1], askedAt: T0 - 2000 }] }));
  assert.equal(page.$$('#question-panel .question-item').length, 1, 'only what the run did not ask itself');
  assert.match(page.text('#question-panel'), /Where/);
  await page.push(open({ liveRun: run, questions: [{ ...asked[1], askedAt: T0 + 60_000 }] }));
  assert.match(page.text('#question-panel'), /Name\?/, 'asked in a terminal after the run');
  await page.push(open({ actionHighlight: '실행 승인 대기 중: rm' }));
  assert.deepEqual(choices(), [], 'an approval comes first on the card');
});

test('a suggested message goes into the box without being sent or replacing text', async (t) => {
  const id = 'claude:n';
  const open = (over) => snap([task(id, { status: 'attention', actionType: 'decision', nextMessage: 'Go <on>\nplease', ...over })]);
  const page = await openPage(t, { snapshot: open() });
  await page.click(card(id));
  assert.equal(page.text('#suggestion-text'), 'Go <on>\nplease');
  await page.click('#btn-copy-suggestion');
  assert.equal(page.clipboard, 'Go <on>\nplease');
  await page.click('#btn-use-suggestion');
  await page.click('#btn-use-suggestion');
  assert.equal(page.$('#drawer-prompt-input').value, 'Go <on>\nplease', 'not added twice');
  await page.type('#drawer-prompt-input', 'Mine ');
  await page.click('#btn-use-suggestion');
  assert.equal(page.$('#drawer-prompt-input').value, 'Mine\nGo <on>\nplease');
  await page.type('#drawer-prompt-input', 'Do not Go <on>\nplease yet');
  await page.click('#btn-use-suggestion');
  assert.equal(page.$('#drawer-prompt-input').value, 'Do not Go <on>\nplease yet\nGo <on>\nplease', 'a similar text is not the same message');
  assert.equal(page.sent('POST').length, 0);

  for (const over of [{ nextMessage: '' }, { status: 'running' }, { agent: 'Gemini' }]) {
    await page.push(open(over));
    assert.equal(page.isVisible('#drawer-suggestion'), false, JSON.stringify(over));
  }
});

test('deleted cards show a badge and no prompt, restored cards regain their own controls', async t => {
  const cards = [
    task('claude:a'), task('codex:b',{agent:'Codex'}),
    task('antigravity:c',{agent:'Gemini'}), task('agy:d',{agent:'Gemini',source:'agy'}),
  ].map(item=>({...item,archived:true}));
  const snapshot = tasks => snap(tasks,{adapters:{Gemini:{available:true,cli:{available:true,terminal:true}}}});
  const deleted = snapshot(cards.map(item=>({...item,sourceDeleted:true,sourceUnavailable:true})));
  const page = await openPage(t,{snapshot:deleted});
  await page.click('[data-view="archive"]');
  assert.equal(page.$$('#board-root .badge-deleted').length,4);
  for (const item of cards) {
    await page.click(card(item.id));
    assert.equal(page.isVisible('#drawer-badges .badge-deleted'),true,item.id);
    assert.equal(page.isVisible('#drawer-prompt-form'),false,item.id);
    assert.equal(page.isVisible('#drawer-prompt-unsupported'),true,item.id);
    assert.ok(page.$('#btn-open-resume').disabled,item.id);
    assert.ok(page.$('#btn-drawer-archive').disabled,item.id);
    await page.push(snapshot(cards));
    assert.equal(page.isVisible('#drawer-prompt-form'),item.id!=='antigravity:c',item.id);
    assert.ok(!page.$('#btn-drawer-archive').disabled,item.id);
    await page.push(deleted);
  }
});

test('a click beside the new task window closes it only while nothing was changed', async (t) => {
  let finish;
  const page = await openPage(t, { snapshot: snap([], { epics: [{ id: 'e1', name: 'One' }],
    adapters: { Gemini: { cli: { available: true, version: '1.2.3' } } },
    knownRepos: [{ repo: 'shop', branch: 'main', cwd: '/work/shop' }, { repo: 'api', branch: 'main', cwd: '/work/api' }] }),
  routes: { 'POST /api/uploads': () => new Promise((resolve) => { finish = resolve; }) } });
  const closes = async () => {
    await page.click('#new-task-backdrop');
    return !page.isVisible('#new-task-modal');
  };
  for (const agent of ['Codex', 'Claude', 'Antigravity']) {
    await page.click('#btn-new-task');
    await page.click(`[data-new-agent="${agent}"]`);
    assert.ok(await closes(), `${agent}: the agent alone is kept for next time`);
    await page.click('#btn-new-task');
    assert.ok(page.$(`[data-new-agent="${agent}"]`).classList.contains('active'));
    await page.type('#new-task-prompt', 'do it');
    assert.equal(await closes(), false, agent);
    assert.equal(page.$('#new-task-prompt').value, 'do it');
    await page.type('#new-task-prompt', ' ');
    assert.ok(await closes(), 'nothing is written any more');

    for (const change of [
      () => page.type('#new-task-title', 'Short'),
      () => page.choose('#new-task-repo-select', '/work/api'),
      () => page.choose('#new-task-epic', 'e1'),
      () => page.click('#new-task-worktree'),
      ...(agent === 'Antigravity' ? [] : [() => page.choose('#new-task-permission', 'readonly'),
        () => page.choose('#new-task-model', '__custom__')]),
    ]) {
      await page.click('#btn-new-task');
      await change();
      assert.equal(await closes(), false, `${agent}: ${change}`);
      await page.click('#btn-cancel-new-task');
      assert.equal(page.isVisible('#new-task-modal'), false, 'the button still closes');
    }
  }

  await page.click('#btn-new-task');
  await page.click('[data-new-agent="Claude"]');
  await page.attach('#new-task-image-file', [{ name: 'a.png', type: 'image/png', content: 'AAAA' }]);
  assert.equal(await closes(), false, 'the image is on its way');
  finish({ name: 'a.png', path: '/uploads/a.png' });
  await page.settle();
  assert.equal(await closes(), false);
  await page.click('#new-task-image-list .image-chip-remove');
  assert.ok(await closes());
});

test('a click beside the epic window closes it only while nothing is written', async (t) => {
  const page = await openPage(t, { snapshot: snap([]) });
  const closes = async () => {
    await page.click('#epic-modal-backdrop');
    return !page.isVisible('#epic-modal');
  };
  await page.click('#btn-new-epic');
  const color = page.$$('.color-swatch')[2];
  await page.click(color);
  assert.ok(await closes());
  await page.click('#btn-new-epic');
  assert.ok(page.$$('.color-swatch')[2].classList.contains('selected'), 'the color is kept for next time');
  for (const id of ['#epic-name', '#epic-desc']) {
    await page.type(id, 'Billing');
    assert.equal(await closes(), false, id);
    assert.equal(page.$(id).value, 'Billing');
    await page.type(id, '');
  }
  assert.ok(await closes());
  for (const button of ['#btn-close-epic-modal', '#btn-cancel-epic']) {
    await page.click('#btn-new-epic');
    await page.type('#epic-name', 'Billing');
    await page.click(button);
    assert.equal(page.isVisible('#epic-modal'), false);
  }
});

test('a folder being picked keeps the new task window open, and never reaches another opening of it', async (t) => {
  let finish;
  const page = await openPage(t, { snapshot: snap([], { knownRepos: [] }),
    routes: { 'POST /api/pick-folder': () => new Promise((resolve) => { finish = (path) => resolve({ path }); }) } });
  const open = () => page.isVisible('#new-task-modal');
  const answer = async (path) => { finish(path); await page.settle(); };
  await page.click('#btn-new-task');
  await page.click('#btn-pick-folder');
  await page.click('#new-task-backdrop');
  assert.ok(open());
  await answer('');
  await page.click('#new-task-backdrop');
  assert.equal(open(), false, 'nothing was picked');

  await page.click('#btn-new-task');
  await page.click('#btn-pick-folder');
  await page.click('#new-task-backdrop');
  await answer('/work/picked');
  assert.equal(page.$('#new-task-cwd-custom').value, '/work/picked');
  await page.click('#new-task-backdrop');
  assert.ok(open(), 'the folder is a change');
  await page.click('#btn-cancel-new-task');

  await page.click('#btn-new-task');
  await page.click('#btn-pick-folder');
  await page.click('#btn-cancel-new-task');
  await page.click('#btn-new-task');
  await answer('/work/old');
  assert.equal(page.$('#new-task-cwd-custom').value, '');
  assert.equal(page.$('#btn-pick-folder').disabled, false);
  await page.click('#new-task-backdrop');
  assert.equal(open(), false);
});
