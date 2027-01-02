// The schedule editor borrows the model list from app.js, so these open it as a user would.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './helpers/page.mjs';

const model = (value, efforts) => ({ value, label: value.toUpperCase(), efforts });
const list = (...models) => ({ status: 'ok', defaultEfforts: ['low', 'high'], models });
const job = { id: 'job-1', version: 3, name: 'Morning', prompt: 'Check', agent: 'Codex', cwd: '/work/shop', branch: 'main',
  model: 'saved', reasoningEffort: 'high', mode: 'readonly', epicId: '', repeat: 'daily', date: '', time: '09:00',
  weekday: 1, monthday: 1, zone: 'UTC', enabled: false, nextAt: null };

async function openEditor(t, { codex, claude = list(model('opus', ['low'])), jobs = [] } = {}) {
  const page = await openPage(t, {
    snapshot: { schedules: true, tasks: [], epics: [], adapters: {}, system: null, setup: { missing: [] }, settings: {},
      knownRepos: [{ repo: 'shop', branch: 'main', cwd: '/work/shop' }] },
    routes: {
      'GET /api/models?agent=Codex': codex,
      'GET /api/models?agent=Claude': claude,
      'GET /api/schedules': { problem: null, limit: 24, used: 0, now: Date.now(), capacity: 5, zone: 'UTC', jobs },
      'GET /api/schedules/job-1': job,
      'GET /api/schedules/environment': { git: true, python: true, zone: 'UTC', capacity: 5,
        caps: ['Claude', 'Codex'].map(agent => ({ agent, available: true, edit: agent === 'Claude' })) },
      'POST /api/schedules/project': { cwd: '/work/shop', branch: 'main', head: '0123456789' },
    },
  });
  await page.click('#btn-schedules');
  await page.click(`#schedules [data-action="${jobs.length ? 'edit:job-1' : 'new'}"]`);
  return page;
}
const field = name => `#schedules [name="${name}"]`;
const efforts = page => page.$(field('reasoningEffort')).options.map(o => o.value);

test('a new schedule offers the models and efforts of the installed CLI and sends the choice', async t => {
  const page = await openEditor(t, { codex: list(model('new-a', ['low', 'high']), model('new-b', ['low'])) });
  assert.deepEqual(page.$$('#schedule-models option').map(o => o.value), ['new-a', 'new-b']);
  await page.type(field('name'), 'Daily');
  await page.type(field('prompt'), 'Look');
  await page.type(field('model'), 'new-a');
  await page.choose(field('reasoningEffort'), 'high');
  page.$('#schedule-form').requestSubmit();
  await page.settle();
  const { body } = page.sent('POST', '/api/schedules').at(-1);
  assert.deepEqual([body.model, body.reasoningEffort, body.branch], ['new-a', 'high', 'main']);

  await page.click('#schedules [data-action="new"]');
  await page.choose(field('agent'), 'Claude');
  assert.deepEqual(page.$$('#schedule-models option').map(o => o.value), ['opus']);
});

test('the editor follows a language change made after the page was opened', async t => {
  const page = await openEditor(t, { codex: list(model('a', ['low'])) });
  const modes = () => page.$(field('mode')).options.map(o => o.textContent);
  const before = modes();
  await page.click('#schedules [data-action="cancel"]');
  await page.click('#schedules [data-action="close"]');
  for (const [lang, expected] of [['ja', ['読み取り専用', '専用 worktree で編集']], ['en', ['Read only', 'Edit in isolated worktree']]]) {
    assert.notDeepEqual(before, expected);
    await page.choose('#lang-select', lang);
    await page.click('#btn-schedules');
    await page.click('#schedules [data-action="new"]');
    assert.deepEqual(modes(), expected);
    assert.doesNotMatch(page.text('#schedules'), /[가-힣]/);
    await page.click('#schedules [data-action="cancel"]');
    await page.click('#schedules [data-action="close"]');
  }
});

test('a saved model and effort survive a slow or failed list', async t => {
  let answer;
  const page = await openEditor(t, { codex: () => new Promise(resolve => { answer = resolve; }), jobs: [job] });
  assert.equal(page.$(field('reasoningEffort')).value, 'high');
  answer(new Error('offline'));
  await page.settle();
  assert.equal(page.$(field('model')).value, 'saved');
  assert.equal(page.$(field('reasoningEffort')).value, 'high');
  assert.equal(page.text('#schedules .notice'), '');
});

test('an effort the model no longer supports is reset with a notice', async t => {
  let answer;
  const page = await openEditor(t, { codex: () => new Promise(resolve => { answer = resolve; }), jobs: [job] });
  answer(list(model('saved', ['low'])));
  await page.settle();
  assert.deepEqual(efforts(page), ['', 'low']);
  assert.equal(page.$(field('reasoningEffort')).value, '');
  assert.match(page.text('#schedules .notice'), /SAVED.*High/);
  await page.choose(field('reasoningEffort'), 'low');
  assert.equal(page.text('#schedules .notice'), '');
});

test('run now is offered on schedules and on their latest missed run only', async t => {
  const missed = { ...job, id: 'job-1', last: { id: 'r2', status: 'skipped', due: 2 } };
  const fine = { ...job, id: 'job-2', name: 'Weekly', last: { id: 'r3', status: 'done', due: 3 } };
  const moved = { ...job, id: 'job-3', name: 'Moved', moved: true };
  const entry = (id, jobId, status, extra) => ({ ...job, id, jobId, status, due: 2, end: 3, ...extra });
  const rows = [entry('r3', 'job-2', 'done'), entry('r2', 'job-1', 'skipped', { reason: 'late', count: 3 }),
    entry('r1', 'job-1', 'skipped', { reason: 'late' }), entry('r0', 'deleted', 'skipped', { reason: 'late' })];
  const page = await openEditor(t, { codex: list(), jobs: [missed, fine, moved] });
  await page.click('#schedules [data-action="cancel"]');
  const run = id => page.$$(`#schedules [data-action="run:${id}"]`);
  assert.ok(run('job-1')[0].classList.contains('btn-primary'));
  assert.ok(run('job-2')[0].classList.contains('btn-ghost'));
  assert.equal(run('job-3')[0].disabled, true);

  page.routes['GET /api/schedules/history?job=&status=&offset=0'] = { rows, more: false };
  await page.click('#schedules [data-action="history"]');
  assert.equal(run('job-1').length, 1);
  assert.equal(run('job-2').length, 0);
  assert.equal(run('deleted').length, 0);

  page.routes['POST /api/schedules/job-1/run'] = new Error('occupied');
  await page.click('#schedules [data-action="run:job-1"]');
  assert.match(page.text('#schedules .notice'), /실행 중인 예약/);

  page.routes['POST /api/schedules/job-1/run'] = { id: 'r4' };
  page.routes['GET /api/schedules'] = { problem: null, limit: 24, used: 1, now: 4, capacity: 5, zone: 'UTC',
    jobs: [{ ...missed, last: { id: 'r4', status: 'running', due: 4 } }, fine, moved] };
  page.routes['GET /api/schedules/history?job=&status=&offset=0'] = {
    rows: [entry('r4', 'job-1', 'running', { end: undefined, manual: true }), ...rows], more: false };
  await page.click('#schedules [data-action="run:job-1"]');
  assert.deepEqual(page.sent('POST', '/api/schedules/job-1/run').map(r => r.body.version), [3, 3]);
  assert.match(page.$$('#schedules .entry')[0].textContent, /직접 실행/);
  assert.ok(page.$('#schedules [data-action="stop:r4"]'));
  assert.equal(run('job-1').length, 0);

  // The details tell a run started by hand from one at its time.
  await page.click('#schedules [data-action="detail:r4"]');
  assert.match(page.text('#schedules'), /읽기 전용 · 직접 실행/);
  await page.click('#schedules [data-action="close"]');
  await page.click('#schedules [data-action="detail:r3"]');
  assert.doesNotMatch(page.text('#schedules'), /직접 실행/);
});

test('the open list keeps refreshing under a notice, and only a refresh error clears itself', async t => {
  const page = await openEditor(t, { codex: list(), jobs: [job] });
  await page.click('#schedules [data-action="cancel"]');
  const notice = () => page.text('#schedules .notice');
  const answer = (extra, change) => { page.routes['GET /api/schedules'] = { problem: null, limit: 24, used: 0, now: 1,
    capacity: 5, zone: 'UTC', jobs: [{ ...job, ...change }], ...extra }; };
  page.routes['POST /api/schedules/job-1/run'] = new Error('occupied');
  await page.click('#schedules [data-action="run:job-1"]');
  const text = notice();
  assert.match(text, /실행 중인 예약/);
  answer({}, { name: 'Renamed' });
  await page.advance(5000);
  assert.match(page.text('#schedules'), /Renamed/);
  assert.equal(notice(), text);

  await page.click('#schedules [data-action="list"]');
  assert.equal(notice(), '');
  page.routes['GET /api/schedules'] = new Error('storage');
  await page.advance(5000);
  assert.notEqual(notice(), '');
  answer({ problem: 'storage' });
  await page.advance(5000);
  assert.equal(notice(), '');
  assert.equal(page.$('#schedules [data-action="run:job-1"]').disabled, true);
});

/** Esc: the key and then `cancel`, which a browser leaves out if the key was stopped. Each has to keep the text by itself. */
async function escape(page) {
  const event = (type, extra) => ({ type, bubbles: true, preventDefault() { this.defaultPrevented = true; }, ...extra });
  const key = event('keydown', { key: 'Escape' });
  page.document.dispatchEvent(key);
  const cancel = event('cancel', { bubbles: false });
  page.$('#schedules').dispatchEvent(cancel);
  await page.settle();
  // Chrome lets `cancel` be stopped once, and closes on the next Esc. Only a stopped key prevents that.
  assert.ok(cancel.defaultPrevented);
  return { stopped: Boolean(key.defaultPrevented), editing: page.$$('#schedule-form').length === 1 };
}
const stays = { stopped: true, editing: true };
const leaves = { stopped: false, editing: false };

test('Esc leaves the editor of a new or a saved schedule only while nothing was changed', async t => {
  for (const jobs of [[], [job]]) {
    const page = await openEditor(t, { codex: list(model('saved', ['low', 'high'])), jobs });
    const reopen = () => page.click(`#schedules [data-action="${jobs.length ? 'edit:job-1' : 'new'}"]`);
    assert.deepEqual(await escape(page), leaves);
    await reopen();
    const before = page.$(field('prompt')).value;
    await page.type(field('prompt'), 'Look at the logs');
    assert.deepEqual(await escape(page), stays);
    assert.deepEqual(await escape(page), stays, 'also a second time');
    assert.equal(page.$(field('prompt')).value, 'Look at the logs');
    await page.type(field('prompt'), before);
    assert.deepEqual(await escape(page), leaves, 'nothing is changed any more');

    for (const [name, value] of [['agent', 'Claude'], ['repeat', 'monthly'], ['reasoningEffort', 'low']]) {
      await reopen();
      await page.choose(field(name), value);
      assert.deepEqual(await escape(page), stays, name);
      await page.click('#schedules [data-action="cancel"]');
      assert.equal(page.$$('#schedule-form').length, 0, 'the button still leaves');
    }
    await reopen();
    await page.click(field('enabled'));
    assert.deepEqual(await escape(page), stays);
    await page.click('#schedules [data-action="close"]');
    assert.equal(page.$$('#schedule-form').length, 0);
  }
});

test('an effort dropped by a late model list does not count as a change, a chosen one does', async t => {
  for (const choose of [false, true]) {
    let answer;
    const page = await openEditor(t, { codex: () => new Promise(resolve => { answer = resolve; }), jobs: [job] });
    if (choose) await page.choose(field('reasoningEffort'), 'low');
    answer(list(model('saved', ['low'])));
    await page.settle();
    assert.equal(page.$(field('reasoningEffort')).value, choose ? 'low' : '');
    assert.deepEqual(await escape(page), choose ? stays : leaves);
  }
});

test('what is written after Esc, before the list is there, stays', async t => {
  const page = await openEditor(t, { codex: list(), jobs: [job] });
  const answer = page.routes['GET /api/schedules'];
  let finish;
  page.routes['GET /api/schedules'] = () => new Promise(resolve => { finish = () => resolve(answer); });
  await escape(page);
  await page.type(field('prompt'), 'just in time');
  finish();
  await page.settle();
  assert.equal(page.$(field('prompt')).value, 'just in time');
  assert.deepEqual(await escape(page), stays);

  await page.click('#schedules [data-action="cancel"]');
  await page.type(field('prompt'), 'too late');
  finish();
  await page.settle();
  assert.equal(page.$$('#schedule-form').length, 0, 'the button leaves whatever is written');
});

test('the buttons and the branch check go on working while the list is loading after Esc', async t => {
  const page = await openEditor(t, { codex: list(), jobs: [job] });
  const answer = page.routes['GET /api/schedules'];
  const project = page.routes['POST /api/schedules/project'];
  const waiting = [];
  const slow = () => { page.routes['GET /api/schedules'] = () => new Promise(resolve => waiting.push(() => resolve(answer))); };
  const finish = async () => { waiting.splice(0).forEach(done => done()); await page.settle(); };
  const editing = () => page.$$('#schedule-form').length === 1;
  for (const button of ['cancel', 'close']) {
    slow();
    await escape(page);
    await page.type(field('prompt'), 'typed');
    await page.click(`#schedules [data-action="${button}"]`);
    await finish();
    assert.equal(editing(), false, button);
    await page.click('#schedules [data-action="edit:job-1"]');
  }

  // The folder was changed and changed back, so its branch is still being checked.
  let checked;
  page.routes['POST /api/schedules/project'] = () => new Promise(resolve => { checked = () => resolve(project); });
  page.$(field('cwd')).dispatchEvent({ type: 'change', bubbles: true });
  await page.settle();
  await escape(page);
  await page.type(field('prompt'), 'typed');
  page.routes['POST /api/schedules/project'] = project;
  checked();
  await page.settle();
  assert.match(page.text('#schedule-branch'), /main/);
  page.routes['PUT /api/schedules/job-1'] = {};
  page.$('#schedule-form').requestSubmit();
  await page.settle();
  assert.deepEqual(page.sent('PUT', '/api/schedules/job-1').map(r => r.body.prompt), ['typed'], 'saved at the first press');
  await finish();
  assert.equal(editing(), false);
});

test('a list that fails to load after Esc says so only while nothing else was done', async t => {
  const page = await openEditor(t, { codex: list(), jobs: [job] });
  const answer = page.routes['GET /api/schedules'];
  for (const cancel of [false, true]) {
    let fail;
    page.routes['GET /api/schedules'] = () => new Promise(resolve => { fail = () => resolve(new Error('storage')); });
    await escape(page);
    page.routes['GET /api/schedules'] = answer;
    if (cancel) await page.click('#schedules [data-action="cancel"]');
    fail();
    await page.settle();
    assert.equal(page.$$('#schedule-form').length, cancel ? 0 : 1);
    assert.equal(page.text('#schedules .notice') !== '', !cancel);
  }
});

test('unconfirmed write protection warns where allow rules exist, and a write that got through blocks', async t => {
  const page = await openEditor(t, { codex: list(model('a', ['low'])) });
  const warning = /쓰기 차단을 확인하지 못했습니다/;
  const open = async (codex, rules = false) => {
    await page.click('#schedules [data-action="cancel"]');
    page.routes['GET /api/schedules/environment'] = { git: true, python: true, zone: 'UTC', capacity: 5,
      caps: [{ agent: 'Claude', available: true, edit: true }, { agent: 'Codex', available: true, edit: false, ...codex }] };
    page.routes['POST /api/schedules/project'] = { cwd: '/work/shop', branch: 'main', head: '0123456789', rules };
    await page.click('#schedules [data-action="new"]');
    await page.settle();
    return page.text('#schedule-preview');
  };
  assert.doesNotMatch(await open({}, true), warning);
  assert.doesNotMatch(await open({ unproven: true, rules: false }), warning);
  assert.match(await open({ unproven: true, rules: true }), warning);
  assert.match(await open({ unproven: true, rules: false }, true), warning, 'rules of the repository');
  assert.equal(page.$(field('enabled')).disabled, false);
  await page.choose(field('agent'), 'Claude');
  assert.doesNotMatch(page.text('#schedule-preview'), warning);
  assert.match(await open({ available: false, reason: 'writes' }), /쓰기 차단이 작동하지 않아/);
  assert.equal(page.$(field('enabled')).disabled, true);

  await open({ unproven: true, rules: true });
  await page.click('#schedules [data-action="cancel"]');
  await page.click('#schedules [data-action="environment"]');
  assert.match(page.text('#schedules'), warning);
  await page.click('#schedules [data-action="close"]');

  const row = (id, extra) => ({ ...job, id, jobId: 'job-1', status: 'done', due: 2, end: 3, ...extra });
  page.routes['GET /api/schedules/history?job=&status=&offset=0'] = { rows: [row('r2', { unproven: true }), row('r1')], more: false };
  await page.click('#schedules [data-action="history"]');
  assert.deepEqual(page.$$('#schedules .entry').map(entry => warning.test(entry.textContent)), [true, false]);
});
