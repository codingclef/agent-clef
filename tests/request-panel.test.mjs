// Answering Claude's questions and plans in the drawer, on the real page scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './helpers/page.mjs';

const ID = 'claude:a';
const OTHER = 'claude:b';
const NOW = Date.now();
const option = (label) => ({ label, description: `about ${label}` });
const QUESTIONS = [
  { question: 'Which color?', header: 'Color', multiSelect: false, options: [option('Red'), option('Blue')] },
  { question: 'Which parts?', header: 'Parts', multiSelect: true, options: [option('Header'), option('Footer')] },
];
const ask = (token, questions = QUESTIONS) => ({ kind: 'question', token, detail: questions[0].question, questions, cwd: '/w' });
const plan = (token, over = {}) => ({ kind: 'plan', token, detail: 'Add retries', plan: '# Add retries', canApprove: true,
  readonly: true, modes: ['default', 'workspace_auto'], cwd: '/w', ...over });

function task(approval, { id = ID, run = {}, ...over } = {}) {
  return {
    id, rawId: id, agent: 'Claude', title: `Title ${id}`, repo: 'shop', branch: 'main', cwd: '/w', summary: 'Summary',
    status: approval ? 'attention' : 'running', actionType: approval ? 'decision' : null, actionHighlight: '', note: '',
    archived: false, epicId: null, prLinks: [], logs: [], recentTurns: [], interactive: true, createdAt: NOW, updatedAt: NOW,
    liveRun: { status: 'running', prompt: 'p', logs: [], permissionMode: 'readonly', startedAt: 1, answered: [], approval, ...run },
    ...over,
  };
}
const snap = (...tasks) => ({ tasks, epics: [], knownRepos: [], adapters: {}, system: null, setup: { missing: [] },
  settings: { notifyMacOS: true, lookbackDays: 14 } });

const PANEL = '#request-panel';
const SEND = `${PANEL} [type="submit"]`;
const pick = (name, value) => `${PANEL} [name="${name}"][value="${value}"]`;
const route = (id = ID) => `POST /api/tasks/${encodeURIComponent(id)}/approval`;
const sent = (page) => page.sent('POST', '/approval').map((r) => r.body);
const enabled = (page) => !page.$(SEND).disabled;

async function open(t, snapshot, options = {}) {
  const page = await openPage(t, { ...options, snapshot, routes: { [route()]: {}, ...options.routes } });
  await page.click(`[data-task-id="${ID}"]`);
  return page;
}

test('all questions must be answered, and choices are sent by position with typed text', async (t) => {
  const page = await open(t, snap(task(ask('t1'))));
  assert.match(page.text(PANEL), /Which color\?[\s\S]*about Red[\s\S]*Which parts\?/);
  assert.equal(page.isVisible('#drawer-approval-banner'), false, 'the command banner stays away');
  await page.click(pick('q0', '1'));
  assert.equal(enabled(page), false);
  await page.click(pick('q1', '0'));
  await page.click(pick('q1', 'other'));
  assert.equal(enabled(page), false, 'an empty text is no answer');
  await page.type(`${PANEL} [name="t1"]`, 'Sidebar');
  await page.click(SEND);
  assert.deepEqual(sent(page), [{ token: 't1', answer: { answers: [{ choices: [1], text: null }, { choices: [0], text: 'Sidebar' }] } }]);
  await page.push(snap(task(null, { run: { answered: ['t1'] } })));
  assert.equal(page.isVisible(PANEL), false);
});

test('questions can be declined', async (t) => {
  const page = await open(t, snap(task(ask('t1'))));
  await page.click(`${PANEL} [data-skip]`);
  assert.deepEqual(sent(page), [{ token: 't1', answer: { skip: true } }]);
});

test('a plan never grants writing unless that step is chosen', async (t) => {
  const page = await open(t, snap(task(plan('p1'))));
  assert.match(page.text(`${PANEL} .request-plan`), /# Add retries/);
  assert.equal(page.$(pick('step', 'finish')).checked, true);
  await page.click(SEND);
  assert.deepEqual(sent(page)[0].answer, { step: 'finish' });

  await page.push(snap(task(plan('p2'))));
  await page.click(pick('step', 'revise'));
  assert.equal(enabled(page), false);
  await page.type(`${PANEL} [name="feedback"]`, 'add tests');
  await page.click(SEND);
  assert.deepEqual(sent(page)[1], { token: 'p2', answer: { step: 'revise', feedback: 'add tests' } });

  await page.push(snap(task(plan('p3'))));
  assert.equal(page.$(pick('step', 'finish')).checked, true, 'a new plan starts from the safe step');
  await page.click(pick('step', 'workspace_auto'));
  await page.click(SEND);
  assert.deepEqual(sent(page)[2].answer, { step: 'approve', permissionMode: 'workspace_auto' });
});

test('a plan that cannot be shown offers no approval', async (t) => {
  const page = await open(t, snap(task(plan('p1', { plan: '', canApprove: false }))));
  assert.deepEqual(page.$$(`${PANEL} [name="step"]`).map((el) => el.value), ['finish', 'revise']);
  assert.equal(page.$$(`${PANEL} .request-plan`).length, 0);
});

test('text from Claude never becomes markup', async (t) => {
  const evil = '<img src=x onerror=1> $&';
  const questions = [{ question: evil, header: evil, multiSelect: false, options: [option(evil), option('B')] }];
  const page = await open(t, snap(task(ask('t1', questions)), task(plan('p1', { plan: evil, detail: evil }), { id: OTHER })));
  assert.equal(page.$$(`${PANEL} img`).length, 0);
  assert.ok(page.text(PANEL).includes(evil));
  assert.ok(page.text(`[data-task-id="${ID}"]`).includes(evil));
  await page.click('#btn-close-drawer');
  await page.click(`[data-task-id="${OTHER}"]`);
  assert.equal(page.text(`${PANEL} .request-plan`), evil);
  assert.equal(page.$$(`${PANEL} img`).length, 0);
});

test('updates leave the answer, focus and caret alone, and it survives other tasks, languages and a reload', async (t) => {
  const session = {};
  const state = () => snap(task(ask('t1')), task(plan('p1'), { id: OTHER }));
  const page = await open(t, state(), { session });
  await page.click(pick('q0', 'other'));
  const text = `${PANEL} [name="t0"]`;
  await page.type(text, 'green');
  const field = page.$(text);
  field.setSelectionRange(2, 2);
  await page.push(state());
  assert.equal(page.$(text), field, 'the form is not rebuilt');
  assert.equal(page.document.activeElement, field);
  assert.equal(field.selectionStart, 2);

  await page.click('#btn-close-drawer');
  await page.click(`[data-task-id="${OTHER}"]`);
  await page.click('#btn-close-drawer');
  await page.click(`[data-task-id="${ID}"]`);
  assert.equal(page.$(text).value, 'green');
  await page.choose('#lang-select', 'en');
  assert.equal(page.$(text).value, 'green');

  const again = await open(t, state(), { session });
  assert.equal(again.$(text).value, 'green');
  assert.equal(again.$(pick('q0', 'other')).checked, true);
});

test('only a deliberate shortcut sends', async (t) => {
  const page = await open(t, snap(task(ask('t1', QUESTIONS.slice(0, 1)))));
  const red = pick('q0', '0');
  await page.press(red, 'Enter', { metaKey: true });
  assert.equal(sent(page).length, 0, 'nothing is chosen yet');
  await page.click(red);
  await page.press(red, 'Enter');
  await page.press(red, 'Enter', { metaKey: true, isComposing: true });
  assert.equal(sent(page).length, 0);
  await page.press(red, 'Enter', { ctrlKey: true });
  assert.equal(sent(page).length, 1);
});

test('a failed send keeps the answer and can be repeated, also after the form was redrawn', async (t) => {
  const answers = [];
  const slow = { [route()]: () => new Promise((resolve) => answers.push(resolve)) };
  const page = await open(t, snap(task(ask('t1', QUESTIONS.slice(0, 1)))), { routes: slow });
  await page.click(pick('q0', '1'));
  await page.click(SEND);
  assert.equal(enabled(page), false, 'one answer at a time');
  answers[0](new Error('no network'));
  await page.settle();
  assert.match(page.text('#toast-container'), /no network/);
  assert.equal(enabled(page), true);

  await page.click(SEND);
  await page.click('#btn-close-drawer');
  answers[1](new Error('no network'));
  await page.settle();
  await page.click(`[data-task-id="${ID}"]`);
  assert.equal(enabled(page), true, 'closed while sending');

  await page.click(SEND);
  await page.choose('#lang-select', 'ja');
  answers[2](new Error('no network'));
  await page.settle();
  assert.equal(enabled(page), true, 'language changed while sending');
  assert.equal(page.$(pick('q0', '1')).checked, true);
});

test('an expired request says so, keeps the typed text over a reload, and leaves with the next run', async (t) => {
  const session = {};
  const page = await open(t, snap(task(ask('t1'))), { session });
  await page.click(pick('q0', 'other'));
  await page.type(`${PANEL} [name="t0"]`, 'green');
  const over = () => snap(task(null));
  await page.push(over());
  const title = page.text('#request-title');
  assert.match(page.text(`${PANEL} .request-answers`), /Which color\?[\s\S]*green/);
  assert.equal(page.$$(SEND).length, 0, 'a late answer cannot be sent');
  await page.click(`${PANEL} [data-copy]`);
  assert.match(page.clipboard, /green/);

  const again = await open(t, over(), { session });
  assert.equal(again.text('#request-title'), title);
  assert.match(again.text(PANEL), /green/);
  await again.push(snap(task(null, { run: { startedAt: 2 } })));
  assert.equal(again.isVisible(PANEL), false);
  assert.deepEqual(Object.keys(session).filter((key) => key.startsWith('clef-request:')), []);

  await page.click(`${PANEL} [data-close]`);
  await page.push(over());
  assert.equal(page.isVisible(PANEL), false, 'closed for good');
});

test('an answer given in another window is not called expired', async (t) => {
  const elsewhere = () => snap(task(null, { run: { answered: ['t1'] } }));
  const page = await open(t, snap(task(ask('t1'))));
  await page.push(elsewhere());
  assert.equal(page.isVisible(PANEL), false, 'nothing was typed here');

  const expired = await open(t, snap(task(ask('t1'))));
  const typed = await open(t, snap(task(ask('t1'))));
  for (const p of [expired, typed]) await p.click(pick('q0', '0'));
  await expired.push(snap(task(null)));
  await typed.push(elsewhere());
  assert.match(typed.text(`${PANEL} .request-answers`), /Red/);
  assert.notEqual(typed.text('#request-title'), expired.text('#request-title'));
});

test('a request follows its task to the real session id', async (t) => {
  const page = await open(t, snap(task(ask('t1', QUESTIONS.slice(0, 1)))), { routes: { [route('claude:real')]: {} } });
  await page.click(pick('q0', '0'));
  await page.push(snap(task(ask('t1', QUESTIONS.slice(0, 1)), { id: 'claude:real' })));
  await page.click('#btn-close-drawer');
  await page.click('[data-task-id="claude:real"]');
  assert.equal(page.$(pick('q0', '0')).checked, true);
  await page.click(SEND);
  assert.deepEqual(page.sent('POST', '/approval').map((r) => r.path), [route('claude:real').slice(5)]);
});

test('keyboard focus stays in the drawer when the panel goes away', async (t) => {
  const page = await open(t, snap(task(ask('t1', QUESTIONS.slice(0, 1)))));
  await page.click(pick('q0', '0'));
  page.$(pick('q0', '0')).focus();
  await page.press(pick('q0', '0'), 'Enter', { metaKey: true });
  await page.push(snap(task(null, { run: { answered: ['t1'] } })));
  assert.equal(page.document.activeElement.id, 'drawer-title');
});

test('sessions that cannot relay requests say so only for read-only prompts', async (t) => {
  const idle = (over) => snap(task(null, { status: 'done', liveRun: undefined, ...over }));
  const page = await open(t, idle({ interactive: false }));
  const usual = page.text('#drawer-prompt-hint');
  await page.choose('#drawer-permission-mode', 'readonly');
  assert.notEqual(page.text('#drawer-prompt-hint'), usual);
  await page.choose('#drawer-permission-mode', 'default');
  assert.equal(page.text('#drawer-prompt-hint'), usual);
  const own = await open(t, idle({ interactive: true }));
  await own.choose('#drawer-permission-mode', 'readonly');
  assert.equal(own.text('#drawer-prompt-hint'), usual);
});
