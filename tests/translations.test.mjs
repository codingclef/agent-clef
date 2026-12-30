// Every text exists in the three languages, and no Korean is written straight into the page scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { openPage } from './helpers/page.mjs';

const read = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const HANGUL = /[가-힣]/;
// app.js and everything split out of it. schedule-ui.js keeps its three languages side by side.
const parts = new URL('../public/app/', import.meta.url);
const scripts = ['public/app.js', ...(fs.existsSync(parts) ? fs.readdirSync(parts).map((name) => `public/app/${name}`) : [])];
const app = scripts.map(read).join('\n');
const window = {};
vm.runInNewContext(read('public/i18n.js'), { window });
const { ko, ja, en } = window.AGENTCLEF_I18N;
const server = window.AGENTCLEF_SERVER_TEXT;
const slots = (text) => (text.match(/\{\w+\}/g) || []).sort().join();

test('every text has a Japanese and an English version with the same placeholders', () => {
  for (const [name, dict] of Object.entries({ ja, en })) {
    assert.deepEqual(Object.keys(dict).sort(), Object.keys(ko).sort(), name);
    for (const [key, text] of Object.entries(dict)) {
      assert.doesNotMatch(text, HANGUL, `${name}.${key}`);
      assert.equal(slots(text), slots(ko[key]), `${name}.${key}`);
    }
  }
  for (const [source, dict] of Object.entries(server)) {
    for (const lang of ['ja', 'en']) {
      assert.doesNotMatch(dict[lang], HANGUL, source);
      assert.equal(slots(dict[lang]), slots(source), source);
    }
  }
});

test('texts used by the page exist', () => {
  const used = [...app.matchAll(/\bt\('(\w+)'(?!\s*\+)/g), ...read('public/index.html').matchAll(/data-i18n(?:-\w+)?="(\w+)"/g)];
  assert.ok(used.length > 100);
  for (const [, key] of used) assert.ok(key in ko, key);
});

test('the page scripts show no Korean of their own', () => {
  const lines = app.split('\n').filter((line) => HANGUL.test(line.replace(/\/\/.*/, '')));
  // Elapsed time in Korean, and two checks of what the server wrote.
  const known = /formatElapsed|\$\{(sec|min|hr)\}|startsWith\('실행 승인 대기 중'\)|original\?\.includes/;
  assert.deepEqual(lines.filter((line) => !known.test(line)), []);
});

test('every message the server answers with can be translated', () => {
  const missing = [];
  for (const name of ['server', 'runner', 'session-manager', 'system', 'interaction', 'models', 'transports', 'store', 'queue']) {
    for (const line of read(`src/${name}.mjs`).split('\n')) {
      const found = line.match(/(?:Error|conflict|invalid|reject)\((['`])(.*?)\1|\b(?:error|reason|diff): ?(['`])(.*?)\3|ok: true.*message: (['`])(.*?)\5/);
      const text = found?.[2] ?? found?.[4] ?? found?.[6];
      if (!text || !HANGUL.test(text)) continue;
      const source = text.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '{x}');
      if (!(source in server)) missing.push(`${name}: ${source}`);
    }
  }
  // Every Korean text here reaches the page: as an answer, or on the card of a CLI task.
  const merge = read('src/adapters/index.mjs').match(/export function mergeAgyTasks[\s\S]*?\n}/)[0];
  for (const [, , text] of (read('src/agy.mjs') + merge).matchAll(/(['`])((?:(?!\1).)*[가-힣](?:(?!\1).)*)\1/g)) {
    if (!(text in server)) missing.push(`agy: ${text}`);
  }
  assert.deepEqual(missing, []);
});

test('server messages follow the language, and unknown ones stay as they are', async (t) => {
  const id = 'claude:a';
  const task = { id, rawId: 'a', agent: 'Claude', title: 'T', repo: 'r', branch: 'b', cwd: '/w', status: 'done', summary: 's',
    logs: [], recentTurns: [], prLinks: [], createdAt: 1, updatedAt: 2 };
  const open = `POST /api/tasks/${encodeURIComponent(id)}/open`;
  const page = await openPage(t, {
    snapshot: { tasks: [task], epics: [], knownRepos: [], adapters: {}, system: null, setup: { missing: [] }, settings: {} },
    local: { agentclef_lang: 'en' },
    routes: { [open]: { message: '터미널에서 Claude 세션을 이어서 열었습니다.' } },
  });
  const press = async (answer) => {
    if (answer) page.routes[open] = answer;
    await page.click('#btn-open-resume');
    return page.text('.toast-msg');
  };
  await page.click(`[data-task-id="${id}"]`);
  assert.equal(await press(), 'Resumed the Claude session in Terminal.');
  assert.match(await press(new Error('예약 실행을 먼저 확인하세요.')), /Check the scheduled run first/);
  assert.match(await press(new Error('small에서 지원하지 않는 추론 레벨입니다: max')), /small does not support this reasoning level: max/);
  assert.match(await press(new Error('fatal: $& went wrong')), /fatal: \$& went wrong/);
});
