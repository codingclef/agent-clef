// Follow-ups continue the model, effort and permission a task was using. Wider permissions than
// read-only are only named, never chosen for the user.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchClaudeTasks } from '../src/adapters/claude.mjs';
import { extractCodexRolloutSummary } from '../src/adapters/codex.mjs';
import { shutdown, startFollowUp } from '../src/runner.mjs';
import { openPage as open } from './helpers/page.mjs';

function write(t, name, records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-kept-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r) + '\n').join(''));
  return { dir, file };
}

// ---------- Claude transcripts ----------
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const reply = (model, effort, extra = {}) => ({ type: 'assistant', effort,
  message: { role: 'assistant', id: 'm', model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }, ...extra });
async function claude(t, ...records) {
  const { dir } = write(t, 'projects/p/s.jsonl', records);
  return (await fetchClaudeTasks({ homeDir: dir, agents: null })).tasks[0].lastSettings;
}
const settings = (model, reasoningEffort, permissionMode) => ({ model, reasoningEffort, permissionMode });

test('Claude: the last recorded model, effort and permission are read', async (t) => {
  assert.deepEqual(await claude(t, user('a', { permissionMode: 'plan' }), reply('claude-sonnet-5-6', 'low'),
    user('b', { permissionMode: 'auto' }), reply('claude-opus-5-6', 'high')), settings('claude-opus-5-6', 'high', 'auto'));
  assert.deepEqual(await claude(t, user('a'), { type: 'assistant', message: reply('').message }), settings('', '', ''));
});

test('Claude: synthetic notices, subagents and unusable names do not count', async (t) => {
  assert.deepEqual(await claude(t, user('a', { permissionMode: 'plan' }), reply('claude-opus-5-6', 'high'),
    user('x', { isSidechain: true, permissionMode: 'auto' }), reply('claude-haiku-5-5', 'low', { isSidechain: true }),
    reply('--evil flag', 'max'), reply('<synthetic>', undefined)), settings('claude-opus-5-6', 'high', 'readonly'));
});

test('Claude: only modes the dashboard can continue are named', async (t) => {
  for (const [mode, named] of [['plan', 'readonly'], ['acceptEdits', 'workspace_auto'], ['auto', 'auto'],
    ['default', ''], ['bypassPermissions', ''], ['dontAsk', ''], ['constructor', '']]) {
    assert.equal((await claude(t, user('a', { permissionMode: mode }), reply('claude-opus-5-6', 'high'))).permissionMode, named, mode);
  }
});

test('Claude: an approved plan is no longer read-only, a declined one is', async (t) => {
  const exit = { type: 'assistant', message: { role: 'assistant', id: 'p', model: 'claude-opus-5-6', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'e', name: 'ExitPlanMode', input: { plan: '# P' } }] } };
  const answer = (is_error) => user([{ type: 'tool_result', tool_use_id: 'e', content: 'x', is_error }]);
  assert.equal((await claude(t, user('a', { permissionMode: 'plan' }), exit, answer(undefined))).permissionMode, '');
  assert.equal((await claude(t, user('a', { permissionMode: 'plan' }), exit, answer(true))).permissionMode, 'readonly');
});

test('an effort that no CLI would accept is not continued, nor one from another model', async (t) => {
  for (const effort of ['Very High!', 'A B', 7, null]) {
    assert.deepEqual(await claude(t, user('a'), reply('claude-opus-5-6', effort)), settings('claude-opus-5-6', '', ''));
    assert.deepEqual(codex(t, turn('gpt-6', effort, 'read-only')), settings('gpt-6', '', 'readonly'));
  }
  assert.deepEqual(await claude(t, reply('claude-opus-5-6', 'max'), reply('claude-haiku-4-5', undefined)), settings('claude-haiku-4-5', '', ''));
  assert.deepEqual(codex(t, turn('gpt-5', 'max', 'read-only'), turn('gpt-6', null, 'read-only')), settings('gpt-6', '', 'readonly'));
});

const LONG = 'x'.repeat(60_000);
test('settings from before a very long turn are still found', async (t) => {
  const work = Array.from({ length: 40 }, () => reply('claude-opus-5-6', 'high',
    { message: { ...reply('claude-opus-5-6').message, content: [{ type: 'text', text: LONG }] } }));
  assert.deepEqual(await claude(t, user('a', { permissionMode: 'plan' }), ...work), settings('claude-opus-5-6', 'high', 'readonly'));
  const worker = user('x', { isSidechain: true, permissionMode: 'auto' });
  assert.equal((await claude(t, user('a', { permissionMode: 'plan' }), worker, ...work, worker)).permissionMode, 'readonly');
  const said = Array.from({ length: 40 }, () => ({ type: 'event_msg', payload: { type: 'agent_message', message: LONG } }));
  assert.deepEqual(codex(t, turn('gpt-6', 'xhigh', 'read-only'), ...said, { type: 'event_msg', payload: { type: 'task_complete' } }),
    settings('gpt-6', 'xhigh', 'readonly'));
});

// ---------- Codex rollouts ----------
const turn = (model, effort, type, approval_policy = 'on-request') => ({ type: 'turn_context',
  payload: { model, effort, approval_policy, approvals_reviewer: 'user', sandbox_policy: { type } } });
const applied = (thread_settings) => ({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings } });
const codex = (t, ...records) => extractCodexRolloutSummary(write(t, 'r.jsonl', records).file).lastSettings;

test('Codex: the last settings are read, and only a read-only sandbox is named', (t) => {
  assert.deepEqual(codex(t), settings('', '', ''));
  assert.deepEqual(codex(t, turn('gpt-5', 'low', 'workspace-write'), turn('gpt-6', 'high', 'read-only')), settings('gpt-6', 'high', 'readonly'));
  for (const [type, policy] of [['workspace-write', 'never'], ['workspace-write', 'on-request'], ['danger-full-access', 'never']]) {
    assert.deepEqual(codex(t, turn('gpt-5', 'low', 'read-only'), turn('gpt-6', 'high', type, policy)), settings('gpt-6', 'high', ''), type);
  }
});

test('Codex: settings changed after the last turn count', (t) => {
  const profile = (...access) => ({ type: 'managed', file_system: { type: 'restricted', entries: access.map((a) => ({ access: a })) } });
  const after = (permission_profile) => codex(t, turn('gpt-5', 'low', 'read-only'),
    applied({ model: 'gpt-6', reasoning_effort: 'xhigh', permission_profile }));
  assert.deepEqual(after(profile('read')), settings('gpt-6', 'xhigh', 'readonly'));
  assert.deepEqual(after(profile('read', 'write')), settings('gpt-6', 'xhigh', ''));
  assert.deepEqual(after(profile()), settings('gpt-6', 'xhigh', ''), 'an empty profile says nothing');
  assert.deepEqual(after({ type: 'disabled' }), settings('gpt-6', 'xhigh', ''));
});

test('a permission from before what is read is unknown, not the default', async (t) => {
  const big = 'x'.repeat(200_000);
  const said = Array.from({ length: 30 }, () => ({ type: 'event_msg', payload: { type: 'agent_message', message: big } }));
  const lost = codex(t, turn('gpt-6', 'high', 'read-only'), ...said);
  assert.deepEqual([lost.permissionMode, lost.unknown], ['', true]);
  const work = Array.from({ length: 30 }, () => reply('claude-opus-5-6', 'high',
    { message: { ...reply('claude-opus-5-6').message, content: [{ type: 'text', text: big }] } }));
  assert.deepEqual(await claude(t, user('a', { permissionMode: 'plan' }), ...work), { ...settings('claude-opus-5-6', 'high', ''), unknown: true });
  // Older versions did not record it: a file that was read to its start has nothing more to say.
  assert.deepEqual(await claude(t, user('a'), ...work.slice(0, 15)), settings('claude-opus-5-6', 'high', ''));
});

test('a permission is unknown only when its record could not be read', async (t) => {
  const none = settings('', '', ''), unknown = { ...none, unknown: true };
  const odd = Array.from({ length: 12 }, (_, i) => ({ type: 'renamed', i }));
  assert.deepEqual(codex(t, ...odd), unknown);
  assert.deepEqual(codex(t, turn('gpt-6', 'high', 'read-only'), ...odd), settings('gpt-6', 'high', 'readonly'));
  assert.deepEqual(codex(t, turn('gpt-6', 'high', 'workspace-write'), ...odd), settings('gpt-6', 'high', ''));
  assert.deepEqual(await claude(t, ...odd), unknown);
  assert.deepEqual(await claude(t, user('a', { permissionMode: 'dontAsk' }), { type: 'renamed', message: { role: 'user', content: 'b' } }), none);
  assert.deepEqual(extractCodexRolloutSummary(path.join(os.tmpdir(), 'clef-not-there.jsonl')).lastSettings, none);
  if (process.platform === 'win32' || process.getuid() === 0) return;

  const { file } = write(t, 'r.jsonl', [turn('gpt-6', 'high', 'read-only')]);
  fs.chmodSync(file, 0);
  assert.deepEqual(extractCodexRolloutSummary(file).lastSettings, unknown);
  fs.chmodSync(file, 0o600);
  assert.deepEqual(extractCodexRolloutSummary(file).lastSettings, settings('gpt-6', 'high', 'readonly'));
  fs.appendFileSync(file, '\n');
  fs.chmodSync(file, 0);
  assert.deepEqual(extractCodexRolloutSummary(file).lastSettings, settings('gpt-6', 'high', 'readonly'), 'what was read before stays');

  const { dir, file: session } = write(t, 'projects/p/s.jsonl', [user('a', { permissionMode: 'plan' })]);
  fs.chmodSync(session, 0);
  assert.deepEqual((await fetchClaudeTasks({ homeDir: dir, agents: null })).tasks[0].lastSettings, unknown);
});

test('auto is a Claude permission; nothing here accepts a mode that skips approvals', () => {
  const send = (agent, permissionMode) => () => startFollowUp({ id: `${agent}:x`, rawId: 'x', agent, cwd: os.tmpdir() }, 'go', { permissionMode });
  for (const args of [['Codex', 'auto'], ['Claude', 'bypassPermissions'], ['Codex', 'danger-full-access']]) {
    assert.throws(send(...args), { statusCode: 400 }, args.join());
  }
});

test('a resident process and a one-shot run get the same chosen options', { skip: process.platform === 'win32' }, async (t) => {
  const before = process.env.PATH;
  // Registered before the folder's own cleanup: the CLI runs in that folder.
  t.after(async () => { process.env.PATH = before; await shutdown(); });
  const { dir } = write(t, 'package.json', [{ type: 'commonjs' }]);
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'claude'), `#!${process.execPath}
const args = process.argv.slice(2), print = (o) => console.log(JSON.stringify(o));
if (args.includes('--help')) { console.log('--input-format --permission-prompt-tool'); process.exit(); }
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const done = () => print({ type: 'result', session_id: args[args.indexOf('--resume') + 1], result: 'ok' });
if (!args.includes('--input-format')) { process.stdin.resume().on('end', done); return; }
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') print({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
  if (msg.type === 'user') done();
});`, { mode: 0o755 });
  process.env.PATH = dir + path.delimiter + before;
  let n = 0;
  for (const owned of [true, false]) {
    for (const [permissionMode, flag] of [['default', null], ['auto', 'auto'], ['readonly', 'plan'], ['workspace_auto', 'acceptEdits']]) {
      const rawId = `s${++n}`;
      const run = await new Promise((onComplete) => startFollowUp({ id: `claude:${rawId}`, rawId, agent: 'Claude', cwd: dir }, 'go',
        { owned, permissionMode, model: 'opus', reasoningEffort: 'high', onComplete }));
      assert.equal(run.status, 'done', run.error);
      const args = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1));
      const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
      assert.equal(args.includes('--input-format'), owned);
      assert.deepEqual(['--resume', '--model', '--effort', '--permission-mode'].map(value), [rawId, 'opus', 'high', flag]);
    }
  }
});

// ---------- Details ----------
const EFFORTS = ['low', 'high', 'max'];
const LIST = { status: 'ok', defaultEfforts: EFFORTS, models: [
  { value: 'opus', label: 'Opus 9', detail: 'claude-opus-9', efforts: EFFORTS },
  { value: 'haiku', label: 'Haiku 9', detail: 'claude-haiku-9', efforts: ['low'] },
] };
const task = (id, over = {}) => ({
  id, rawId: id.split(':')[1], agent: id.startsWith('codex') ? 'Codex' : 'Claude', title: id, repo: 'shop', branch: 'main', cwd: '/w',
  status: 'done', summary: 's', note: '', prLinks: [], logs: [], recentTurns: [], createdAt: 1, updatedAt: 2, ...over });
const used = (id, ...args) => task(id, { lastSettings: settings(...args) });
const snap = (...tasks) => ({ tasks, epics: [], knownRepos: [], adapters: {}, system: null, setup: { missing: [] }, settings: {} });
const openPage = (t, tasks, list = LIST) => open(t, { snapshot: snap(...tasks),
  routes: { 'GET /api/models?agent=Claude': list, 'GET /api/models?agent=Codex': list } });
const card = (id) => `[data-task-id="${id}"]`;
const FIELDS = ['#drawer-model', '#drawer-effort', '#drawer-permission-mode'];
const chosen = (page) => FIELDS.map((s) => page.$(s).value);
const labels = (page) => FIELDS.map((s) => page.$(s).options.find((o) => o.value === page.$(s).value).textContent);
const modes = (page) => page.$('#drawer-permission-mode').options.map((o) => o.value);
const NOTE = '#drawer-permission-note';
async function send(page) {
  await page.push(page.snapshot); // the button waits for a live update after each prompt
  await page.type('#drawer-prompt-input', 'go');
  await page.click('#btn-send-prompt');
  const { model, reasoningEffort, permissionMode } = page.sent('POST', '/prompt').at(-1).body;
  return [model, reasoningEffort, permissionMode];
}

test('recorded model and effort are chosen, marked and sent; auto is only offered', async (t) => {
  const page = await openPage(t, [used('claude:a', 'claude-opus-9', 'high', 'auto')]);
  await page.click(card('claude:a'));
  assert.deepEqual(labels(page), ['모델: Opus 9 (계속)', '추론: High (계속)', '권한: 기본']);
  assert.equal(page.text(NOTE), '이 작업은 auto 권한을 쓰고 있었습니다. 계속 쓰려면 권한 목록에서 고르세요.');
  assert.deepEqual(modes(page), ['default', 'auto', 'workspace_auto', 'readonly']);
  assert.deepEqual(await send(page), ['opus', 'high', 'default']);

  await page.choose('#drawer-permission-mode', 'auto');
  assert.equal(labels(page)[2], '권한: auto (계속)');
  assert.equal(page.isVisible(NOTE), false);
  assert.deepEqual(await send(page), ['opus', 'high', 'auto']);

  for (const [s, value] of FIELDS.map((s, i) => [s, ['', '', 'default'][i]])) await page.choose(s, value);
  assert.deepEqual(await send(page), ['', '', 'default']);
});

test('read-only is continued, unnamed permissions and missing records stay on the default', async (t) => {
  const page = await openPage(t, [used('claude:plan', 'claude-opus-9', 'max', 'readonly'), used('claude:other', '', '', ''),
    task('claude:none'), used('codex:ro', '', '', 'readonly')]);
  await page.click(card('claude:plan'));
  assert.equal(labels(page)[2], '권한: 읽기 전용 (계속)');
  assert.equal(page.isVisible(NOTE), false);
  assert.deepEqual(await send(page), ['opus', 'max', 'readonly']);
  for (const id of ['claude:other', 'claude:none']) {
    await page.click('#btn-close-drawer');
    await page.click(card(id));
    assert.deepEqual(chosen(page), ['', '', 'default'], id);
    assert.deepEqual(modes(page), ['default', 'workspace_auto', 'readonly'], id);
    assert.equal(page.isVisible(NOTE), false);
    for (const s of FIELDS) assert.ok(page.$(s).options.every((o) => !o.textContent.includes('계속')), s);
  }
  await page.click('#btn-close-drawer');
  await page.click(card('codex:ro'));
  assert.deepEqual(chosen(page), ['', '', 'readonly']);
});

test('with an unknown permission nothing is sent until the user picks one', async (t) => {
  const lost = (id, over) => task(id, { lastSettings: { ...settings('', '', ''), unknown: true }, ...over });
  const done = { status: 'done', prompt: 'p', logs: [], permissionMode: 'readonly' };
  const all = [lost('claude:a'), lost('codex:b'), lost('codex:ran', { liveRun: done }), used('codex:ok', '', '', '')];
  const page = await openPage(t, all);
  const BOX = '#drawer-permission-unknown';
  const mode = () => page.$('#drawer-permission-mode');
  const held = () => [mode().value === '', mode().classList.contains('needs-choice'), page.isVisible(BOX), page.$('#btn-send-prompt').disabled];
  const HELD = [true, true, true, true], FREE = [false, false, false, false];
  const sent = () => page.sent('POST', '/prompt').length;

  for (const [id, pick] of [['claude:a', 'readonly'], ['codex:b', 'default']]) {
    const before = sent();
    await page.click(card(id));
    await page.type('#drawer-prompt-input', 'typed');
    assert.deepEqual(held(), HELD, id);
    assert.equal(mode().options[0].textContent, '권한: 선택하세요');
    assert.equal(mode().getAttribute('aria-describedby'), 'drawer-permission-unknown');
    // Neither a live update nor another language makes the choice or enables the button.
    await page.push(page.snapshot);
    await page.choose('#lang-select', 'en');
    await page.choose('#lang-select', 'ko');
    assert.deepEqual(held(), HELD, id);
    page.$('#drawer-prompt-form').requestSubmit(); // what ⌘+Enter does
    await page.settle();
    assert.equal(sent(), before, id);
    assert.equal(page.document.activeElement, mode());
    assert.equal(page.$('#drawer-prompt-input').value, 'typed');

    await page.choose('#drawer-permission-mode', pick);
    assert.deepEqual(held(), FREE, id);
    assert.equal(mode().getAttribute('aria-describedby'), null);
    await page.push(page.snapshot);
    assert.deepEqual(held(), FREE, id);
    assert.equal((await send(page))[2], pick);
    await page.click('#btn-close-drawer');
  }
  // A run from here tells the permission, and so does a record that can be read.
  for (const [id, value] of [['codex:ran', 'readonly'], ['codex:ok', 'default']]) {
    await page.click(card(id));
    assert.deepEqual(held(), FREE, id);
    assert.equal(mode().value, value, id);
    await page.click('#btn-close-drawer');
  }
});

test('a send that failed after coming back to a session waits for a permission again', async (t) => {
  const lost = task('claude:a', { lastSettings: { ...settings('', '', ''), unknown: true } });
  let fail;
  const page = await open(t, { snapshot: snap(lost, task('claude:b')), routes: {
    'GET /api/models?agent=Claude': LIST, 'GET /api/models?agent=Codex': LIST,
    [`POST /api/tasks/${encodeURIComponent('claude:a')}/prompt`]: () => new Promise((_, reject) => { fail = () => reject(new Error('no')); }) } });
  await page.click(card('claude:a'));
  await page.choose('#drawer-permission-mode', 'readonly');
  await page.type('#drawer-prompt-input', 'go');
  await page.click('#btn-send-prompt');
  await page.click('#btn-close-drawer');
  await page.click(card('claude:b'));
  await page.click('#btn-close-drawer');
  await page.click(card('claude:a'));
  fail();
  await page.settle();
  assert.deepEqual([page.$('#drawer-permission-mode').value, page.$('#btn-send-prompt').disabled], ['', true]);
  await page.choose('#drawer-permission-mode', 'readonly');
  assert.equal(page.$('#btn-send-prompt').disabled, false);
});

test('the last run from here goes before the record, and its wide permission is only named', async (t) => {
  const run = (over) => ({ status: 'done', prompt: 'p', logs: [], model: null, reasoningEffort: null, permissionMode: 'default', ...over });
  const page = await openPage(t, [
    { ...used('claude:a', 'claude-opus-9', 'high', 'auto'), liveRun: run({ model: 'haiku', reasoningEffort: 'low', permissionMode: 'workspace_auto' }) },
    { ...used('claude:b', 'claude-opus-9', 'high', 'readonly'), liveRun: run() },
  ]);
  await page.click(card('claude:a'));
  assert.deepEqual(chosen(page), ['haiku', 'low', 'default']);
  assert.match(page.text(NOTE), /작업공간 자동 승인/);
  assert.deepEqual(modes(page), ['default', 'workspace_auto', 'readonly']);
  await page.click('#btn-close-drawer');
  await page.click(card('claude:b'));
  assert.deepEqual(chosen(page), ['', '', 'default']);
});

test('a model outside the list is kept, an effort the model lacks is dropped with a note', async (t) => {
  const page = await openPage(t, [used('claude:gone', 'claude-old-1', 'high', ''), used('claude:h', 'claude-haiku-9', 'max', '')]);
  await page.click(card('claude:gone'));
  assert.equal(page.$('#drawer-model-custom').value, 'claude-old-1');
  assert.match(page.text('#drawer-model-note'), /claude-old-1/);
  assert.deepEqual(await send(page), ['claude-old-1', 'high', 'default']);
  await page.click('#btn-close-drawer');
  await page.click(card('claude:h'));
  assert.deepEqual(chosen(page), ['haiku', '', 'default']);
  assert.match(page.text('#drawer-model-note'), /Haiku 9[\s\S]*Max/);
});

test('a late list turns the recorded ID into its entry but keeps what the user picked meanwhile', async (t) => {
  for (const pick of [null, 'sonnet']) {
    let answer;
    const late = new Promise((resolve) => { answer = resolve; });
    const list = { ...LIST, models: [...LIST.models, { value: 'sonnet', label: 'Sonnet 9', detail: 'claude-sonnet-9', efforts: EFFORTS }] };
    const page = await openPage(t, [used('claude:a', 'claude-opus-9', 'high', '')], () => late);
    await page.click(card('claude:a'));
    assert.deepEqual(chosen(page), ['claude-opus-9', 'high', 'default']);
    assert.match(labels(page)[0], /claude-opus-9 \(계속\)/);
    if (pick) await page.choose('#drawer-model', pick);
    answer(list);
    await page.settle();
    assert.deepEqual(chosen(page), [pick || 'opus', 'high', 'default']);
    assert.equal(labels(page)[0], pick ? '모델: Sonnet 9' : '모델: Opus 9 (계속)');
  }
});

test('without a list the recorded model stays marked and selectable, and a retry finds its entry', async (t) => {
  const page = await openPage(t, [used('claude:a', 'claude-opus-9', 'high', '')], new Error('down'));
  await page.click(card('claude:a'));
  assert.deepEqual(labels(page).slice(0, 2), ['모델: claude-opus-9 (계속)', '추론: High (계속)']);
  await page.choose('#drawer-model', 'sonnet');
  await page.choose('#lang-select', 'ko');
  assert.equal(page.$('#drawer-model').value, 'sonnet');
  await page.choose('#drawer-model', 'claude-opus-9');
  page.routes['POST /api/models?agent=Claude'] = LIST;
  await page.click('#drawer-model-note button');
  assert.equal(labels(page)[0], '모델: Opus 9 (계속)');
});

test('nothing of the last task reaches one without a record, or the new task form', async (t) => {
  const page = await openPage(t, [used('claude:a', 'claude-opus-9', 'high', 'auto'), task('claude:none')]);
  await page.click(card('claude:a'));
  await page.click('#btn-close-drawer');
  await page.click('#btn-new-task');
  await page.click('[data-new-agent="Claude"]');
  for (const s of ['#new-task-model', '#new-task-effort']) {
    assert.ok(page.$(s).options.length > 2);
    assert.ok(page.$(s).options.every((o) => !o.textContent.includes('계속')), s);
  }
  await page.click('#btn-close-new-task');
  await page.click(card('claude:none'));
  assert.deepEqual(chosen(page), ['', '', 'default']);
  assert.deepEqual(modes(page), ['default', 'workspace_auto', 'readonly']);
  assert.equal(page.isVisible(NOTE), false);
});

test('live updates and a language change keep the choices; another task starts from its own', async (t) => {
  const a = used('claude:a', 'claude-opus-9', 'high', 'auto');
  const b = used('claude:b', 'claude-haiku-9', 'low', 'readonly');
  const page = await openPage(t, [a, b]);
  await page.click(card('claude:a'));
  await page.choose('#drawer-model', 'haiku');
  await page.choose('#drawer-effort', 'low');
  await page.choose('#drawer-permission-mode', 'auto');
  await page.push(snap({ ...a, lastSettings: settings('claude-opus-9', 'max', 'readonly') }, b));
  assert.deepEqual(chosen(page), ['haiku', 'low', 'auto']);
  for (const [lang, mark] of [['en', '(kept)'], ['ja', '(継続)'], ['ko', '(계속)']]) {
    await page.choose('#lang-select', lang);
    assert.deepEqual(chosen(page), ['haiku', 'low', 'auto'], lang);
    assert.ok(labels(page)[2].endsWith(`auto ${mark}`), lang);
  }
  await page.click('#btn-close-drawer');
  await page.click(card('claude:b'));
  assert.deepEqual(chosen(page), ['haiku', 'low', 'readonly']);
  assert.deepEqual(modes(page), ['default', 'workspace_auto', 'readonly']);
});
