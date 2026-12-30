import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('no external npm packages or install/build lifecycle', () => {
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies',
    'optionalDependencies', 'bundledDependencies', 'bundleDependencies', 'workspaces']) {
    assert.deepEqual(Object.keys(pkg[key] ?? {}), [], key);
  }
  assert.equal(pkg.scripts.start, 'node src/server.mjs');
  assert.equal(pkg.scripts.test, 'node --test tests/*.test.mjs');
  for (const key of Object.keys(pkg.scripts)) {
    assert.doesNotMatch(key, /^(pre|post)?(install|prepare|build)(:|$)|^(pre|post)(start|setup|test)$/);
  }
});

test('one-command installer remains valid without npm install or build', () => {
  const script = read('scripts/install.sh');
  execFileSync('bash', ['-n'], { input: script });
  assert.doesNotMatch(script, /\b(npx|npm\s+(i|install|ci|exec|run\s+build))\b/);
  for (const step of ['git clone', 'npm run setup', 'npm run autostart:install']) {
    assert.ok(script.includes(step), step);
  }
});

test('all agent instructions point to the owner-controlled principles', () => {
  for (const file of ['CLAUDE.md', 'GEMINI.md']) {
    assert.equal(read(file).trim(), '@AGENTS.md', file);
  }
  for (const file of ['AGENTS.md', 'docs/PRINCIPLES.md']) {
    const contents = read(file);
    assert.match(contents, /@codingclef/, file);
    if (!file.startsWith('docs/')) assert.ok(contents.includes('docs/PRINCIPLES.md'), file);
  }
});

test('every task covers all three agents and is verified for real', () => {
  const rules = read('AGENTS.md');
  for (const heading of ['## 대상은 언제나 코덱스·클로드·안티그래비티 전부', '## 검증은 실제로 한다']) {
    assert.ok(rules.includes(heading), heading);
  }
  assert.ok(read('docs/PRINCIPLES.md').includes('## 세 에이전트와 실제 검증'));
});
