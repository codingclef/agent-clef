import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  RULE_BLOCKS, applyGlobalRules, previewGlobalRules, removeGlobalRules, replaceFile, stripRuleBlocks,
} from '../src/setup.mjs';

// The block as commit 5c88191 and 82df2ae wrote it, before the "waiting" line was added.
const OLD_KO = `## AgentClef 상태 보고

- 진행 상태(\`update_focus\`, \`update_steps\`, \`update_plan\`, \`TodoWrite\`)는 한국어로 작성한다.
- 답변 맨 마지막 줄에 AgentClef 대시보드용 숨김 상태 태그를 1줄 남긴다:
  - 사용자의 결정·선택·승인·답변이 필요할 때: \`<!-- clef:status=decision | action=사용자가 결정/확인할 핵심 1줄 -->\`
  - 작업 완료 보고나 단순 안내일 때: \`<!-- clef:status=review | summary=완료된 핵심 결과 1줄 -->\`
`;

function home(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Agent Clef 규칙 '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const agent of ['.codex', '.claude', '.gemini/antigravity']) fs.mkdirSync(path.join(dir, agent), { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return { dir, read: (name) => fs.readFileSync(path.join(dir, name), 'utf8') };
}

test('released blocks are unchanged, or their old text is still known to removal', () => {
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);
  assert.deepEqual(Object.values(RULE_BLOCKS).map(hash), ['721c0093eb8a', 'fa9f6df03a8b', 'a74ad5d38041'],
    'A rule changed: add the previous text to KNOWN_BLOCKS in src/setup.mjs, then update this list.');
});

test('the blocks up to 0.12.0, without the "next" line, are still removed', () => {
  const old = Object.values(RULE_BLOCKS).map((block) => block.split('\n').filter((line) => !line.includes('| next=')).join('\n'));
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);
  assert.deepEqual(old.map(hash), ['6bd2267038a9', 'd38d94e53cfd', 'a6fa76890ab9'], 'this is the released text');
  for (const block of old) assert.equal(stripRuleBlocks(`# A\n\n${block}`).content, '# A\n');
});

test('adding and then removing the rule restores the file in every language', (t) => {
  for (const lang of ['en', 'ko', 'ja']) {
    const mine = '# My rules\r\n\r\n- 한글 유지\r\n';
    const { dir, read } = home(t, { '.codex/AGENTS.md': '# Codex\n\n- keep\n', '.claude/CLAUDE.md': mine });
    applyGlobalRules({ homeDir: dir, lang });
    assert.match(read('.codex/AGENTS.md'), /clef:status=waiting/);
    const result = removeGlobalRules({ homeDir: dir });
    assert.deepEqual(result.removed.map((r) => [r.agent, r.empty]), [['Gemini', true], ['Codex', false], ['Claude', false]]);
    assert.equal(read('.codex/AGENTS.md'), '# Codex\n\n- keep\n');
    assert.equal(read('.claude/CLAUDE.md'), mine);
    assert.equal(read('.gemini/GEMINI.md'), '');
    assert.equal(removeGlobalRules({ homeDir: dir }).absent.length, 3);
  }
});

test('blocks from earlier versions are removed with the text around them kept', () => {
  for (const block of [OLD_KO, ...Object.values(RULE_BLOCKS)]) {
    for (const [before, after] of [['# A\n\n', '\n# B\n\n- b\n'], ['', '\n# B\n'], ['# A\n\n\n', ''], ['# A\n\n', '# B\n']]) {
      const { content, removed, kept } = stripRuleBlocks(before + block + after);
      assert.equal(removed, 1);
      assert.deepEqual(kept, []);
      assert.equal(content.replace(/\n+/g, '\n'), (before + after).replace(/\n+/g, '\n').replace(/^\n/, ''));
    }
  }
  assert.equal(stripRuleBlocks(`# A\n\n${OLD_KO}\n# B\n`).content, '# A\n\n# B\n');
  assert.equal(stripRuleBlocks(`# A\n\n${RULE_BLOCKS.en}\n${RULE_BLOCKS.ko}`).content, '# A\n');
  // An editor that saves with CRLF, or without a final newline, does not make it "edited".
  assert.equal(stripRuleBlocks(`# A\n\n${RULE_BLOCKS.ja}`.replace(/\n/g, '\r\n')).content, '# A\r\n');
  assert.equal(stripRuleBlocks(`# A\n\n${RULE_BLOCKS.ja.trimEnd()}`).content, '# A\n');
});

test('edited, extended or quoted blocks stay and are reported by line', () => {
  const block = RULE_BLOCKS.en;
  for (const [content, line] of [
    [`# A\n\n${block.replace('preferred language', 'own language')}`, 3],
    [`${block}- my own line\n`, 1],
    [`${block}  - my own nested line\n\n# B\n`, 1],
    [block.replace('## AgentClef Status Reporting', '## Status'), 5],
    [`# A\n\n\`\`\`markdown\n${block}\n\`\`\`\n`, 4],
    ['See "## AgentClef Status Reporting".\n', 1],
  ]) {
    const result = stripRuleBlocks(content);
    assert.equal(result.removed, 0, content);
    assert.equal(result.content, content);
    assert.deepEqual(result.kept, [line], content);
  }
  const mixed = stripRuleBlocks(`${block}\n${OLD_KO.replace('1줄 남긴다', '꼭 남긴다')}`);
  assert.equal(mixed.removed, 1);
  assert.deepEqual(mixed.kept, [1 + block.split('\n').length]);
});

test('preview changes nothing and matches what setup then does', (t) => {
  const { dir, read } = home(t, { '.codex/AGENTS.md': '# Codex\n', '.claude/CLAUDE.md': OLD_KO });
  const preview = previewGlobalRules({ homeDir: dir });
  assert.deepEqual(preview.pending.map((p) => [p.agent, p.exists]), [['Gemini', false], ['Codex', true]]);
  assert.deepEqual(preview.configured.map((p) => p.agent), ['Claude']);
  assert.equal(read('.codex/AGENTS.md'), '# Codex\n');
  assert.equal(fs.existsSync(path.join(dir, '.gemini/GEMINI.md')), false);
  assert.deepEqual(applyGlobalRules({ homeDir: dir }).updated.map((u) => u.agent), ['Gemini', 'Codex']);
});

test('a symbolic link stays a link, also when two agents share one file', (t) => {
  const { dir, read } = home(t, { 'shared 규칙.md': '# Shared\n' });
  for (const name of ['.codex/AGENTS.md', '.claude/CLAUDE.md']) fs.symlinkSync(path.join(dir, 'shared 규칙.md'), path.join(dir, name));
  assert.deepEqual(previewGlobalRules({ homeDir: dir }).pending.map((p) => p.agent), ['Gemini', 'Codex']);
  applyGlobalRules({ homeDir: dir });
  assert.equal(read('shared 규칙.md').match(/## AgentClef/g).length, 1);
  removeGlobalRules({ homeDir: dir });
  assert.equal(read('shared 규칙.md'), '# Shared\n');
  for (const name of ['.codex/AGENTS.md', '.claude/CLAUDE.md']) assert.ok(fs.lstatSync(path.join(dir, name)).isSymbolicLink());
});

test('a file that cannot be read is never overwritten and does not stop the others', (t) => {
  const { dir, read } = home(t, { '.claude/CLAUDE.md': Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]) });
  fs.mkdirSync(path.join(dir, '.codex/AGENTS.md')); // reading a directory fails for every user, root included
  assert.deepEqual(previewGlobalRules({ homeDir: dir }).failed.map((f) => f.agent), ['Codex', 'Claude']);
  assert.throws(() => applyGlobalRules({ homeDir: dir }), (err) => {
    assert.match(err.message, /Codex: .*Claude: /);
    assert.deepEqual(err.result.updated.map((u) => u.agent), ['Gemini']);
    return true;
  });
  const removed = removeGlobalRules({ homeDir: dir });
  assert.deepEqual(removed.failed.map((f) => f.agent), ['Codex', 'Claude']);
  assert.deepEqual(removed.removed.map((r) => r.agent), ['Gemini']);
  assert.deepEqual([...fs.readFileSync(path.join(dir, '.claude/CLAUDE.md'))], [0x23, 0x20, 0xff, 0xfe, 0x0a]);
  assert.equal(read('.gemini/GEMINI.md'), '');
});

test('removal also covers an agent whose folder is gone', (t) => {
  const { dir, read } = home(t, { '.gemini/GEMINI.md': `# G\n\n${RULE_BLOCKS.en}` });
  fs.rmdirSync(path.join(dir, '.gemini/antigravity'));
  assert.deepEqual(removeGlobalRules({ homeDir: dir }).removed.map((r) => r.agent), ['Gemini']);
  assert.equal(read('.gemini/GEMINI.md'), '# G\n');
});

test('removal gives back the exact bytes, whatever the file ended with', (t) => {
  for (const mine of ['# A', '# A\n', '# A\n\n', '# A\n\n\n', '# A  \n', '# A\n  ', '\n', ' ', '# A\r\n', '# A\r\nb', '# A\r\n\r\n', '# A\r', '\r', '# A\r\nb\r',
    '# A\n\n```sh\nnever closed\n', '```\na\n```\n\n~~~\nb']) {
    for (const lang of ['en', 'ko', 'ja']) {
      const { dir, read } = home(t, { '.codex/AGENTS.md': mine });
      applyGlobalRules({ homeDir: dir, lang });
      assert.ok(read('.codex/AGENTS.md').startsWith(mine));
      removeGlobalRules({ homeDir: dir });
      assert.equal(read('.codex/AGENTS.md'), mine, JSON.stringify(mine));
    }
  }
});

test('a write that fails halfway leaves the rule file complete', { skip: process.platform === 'win32' }, (t) => {
  const mine = `# Mine\n\n${'- keep this line\n'.repeat(500)}`;
  const setup = new URL('../src/setup.mjs', import.meta.url).href;
  // The file size limit (4 blocks) makes the write itself fail partway, like a full disk.
  const limited = (dir, call) => spawnSync('bash', ['-c', 'ulimit -f 4; exec "$0" --input-type=module -e "$1"', process.execPath,
    `import * as setup from ${JSON.stringify(setup)};
     let r; try { r = setup.${call}({ homeDir: ${JSON.stringify(dir)} }); } catch (err) { r = err.result; }
     process.stdout.write(JSON.stringify(r.failed.map((f) => f.agent)));`], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });

  const add = home(t, { '.claude/CLAUDE.md': mine });
  assert.equal(limited(add.dir, 'applyGlobalRules').stdout, '["Claude"]');
  assert.equal(add.read('.claude/CLAUDE.md'), mine);
  assert.deepEqual(fs.readdirSync(path.join(add.dir, '.claude')), ['CLAUDE.md']);

  const remove = home(t, { '.claude/CLAUDE.md': `${mine}\n${RULE_BLOCKS.en}` });
  assert.equal(limited(remove.dir, 'removeGlobalRules').stdout, '["Claude"]');
  assert.equal(remove.read('.claude/CLAUDE.md'), `${mine}\n${RULE_BLOCKS.en}`);
  assert.deepEqual(fs.readdirSync(path.join(remove.dir, '.claude')), ['CLAUDE.md']);
});

test('replacing a file keeps its permissions and links, and never a change made meanwhile', { skip: process.platform === 'win32' }, (t) => {
  const { dir, read } = home(t, { 'real.md': 'old' });
  const at = (name) => path.join(dir, name);
  fs.chmodSync(at('real.md'), 0o640);
  fs.symlinkSync('../real.md', at('.claude/CLAUDE.md'));
  replaceFile(at('.claude/CLAUDE.md'), 'old', 'new');
  assert.equal(read('real.md'), 'new');
  assert.equal(fs.statSync(at('real.md')).mode & 0o777, 0o640);
  assert.equal(fs.readlinkSync(at('.claude/CLAUDE.md')), '../real.md');

  assert.throws(() => replaceFile(at('real.md'), 'old', 'mine'), /Another program/);
  assert.throws(() => replaceFile(at('real.md'), null, 'mine'), /Another program/);
  assert.equal(read('real.md'), 'new');

  // A link to a file that does not exist yet, through a linked folder.
  fs.mkdirSync(at('dots/claude'), { recursive: true });
  fs.symlinkSync('dots/claude', at('linked'));
  fs.symlinkSync('../later.md', at('dots/claude/CLAUDE.md'));
  replaceFile(at('linked/CLAUDE.md'), null, 'created');
  assert.equal(read('dots/later.md'), 'created');
  assert.ok(fs.lstatSync(at('dots/claude/CLAUDE.md')).isSymbolicLink());

  if (process.getuid() !== 0) {
    fs.chmodSync(at('real.md'), 0o440);
    assert.throws(() => replaceFile(at('real.md'), 'new', 'mine'), { code: 'EACCES' });
    assert.equal(read('real.md'), 'new');
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('agentclef')), []);
});

test('a file that already has the rule is skipped even if it is not valid UTF-8', (t) => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from(RULE_BLOCKS.en)]);
  const { dir } = home(t, { '.claude/CLAUDE.md': bytes });
  assert.deepEqual(previewGlobalRules({ homeDir: dir }).failed, []);
  assert.deepEqual(applyGlobalRules({ homeDir: dir }).skipped.map((s) => s.agent), ['Claude']);
  assert.deepEqual(removeGlobalRules({ homeDir: dir }).failed.map((f) => f.agent), ['Claude']);
  assert.ok(fs.readFileSync(path.join(dir, '.claude/CLAUDE.md')).equals(bytes));
});

test('a rule quoted in any kind of code fence stays, fences elsewhere do not matter', () => {
  const block = RULE_BLOCKS.en;
  for (const [before, after] of [
    ['```x``` is inline\n\n```\n', '\n```\n'],
    ['    ```\n', '\n    ```\n'],
    ['- item\n\n    ```md\n', '\n    ```\n'],
    ['- ```md\n', '\n  ```\n'],
    ['> ~~~\n', '\n> ~~~\n'],
    ['````\n```\n', '\n```\n````\n'],
    ['```\nnever closed\n\n', '\nmore text\n'],
  ]) {
    const content = before + block + after;
    const result = stripRuleBlocks(content);
    assert.equal(result.content, content, JSON.stringify(before));
    assert.deepEqual(result.kept, [before.split('\n').length], JSON.stringify(before));
  }
  for (const [before, after] of [
    ['```x``` is inline\n\n', ''], ['```\na\n```\n\n', '\n```\nb\n```\n'], ['- a\n\n    ```\n    b\n    ```\n\n', '\n# B\n'],
  ]) {
    const result = stripRuleBlocks(before + block + after);
    assert.equal(result.content, before.slice(0, -1) + after, JSON.stringify(before));
    assert.deepEqual(result.kept, []);
  }
});
