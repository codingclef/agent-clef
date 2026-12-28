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
