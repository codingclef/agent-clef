import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RULE_MARKER = '## AgentClef Status Reporting';

export const RULE_MARKERS = [
  '## AgentClef Status Reporting',
  '## AgentClef 상태 보고',
  '## AgentClef ステータス報告',
];

export const RULE_BLOCKS = {
  en: `## AgentClef Status Reporting

- Write progress updates (\`update_focus\`, \`update_steps\`, \`update_plan\`, \`TodoWrite\`) in the user's preferred language.
- Append one hidden status tag at the very end of every response for the AgentClef dashboard:
  - When user decision, choice, approval, or reply is required: \`<!-- clef:status=decision | action=One-line action or question for the user -->\`
  - When waiting on external CI/CD, review, deploy, or another task: \`<!-- clef:status=waiting | reason=One-line waiting reason -->\`
  - When reporting completed work or general info: \`<!-- clef:status=review | summary=One-line summary of the completed result -->\`
  - If there is an obvious next message for the user to send, add it as the last field: \`| next=The full message, ready to send as written\`. Otherwise leave it out.
`,
  ko: `## AgentClef 상태 보고

- 진행 상태(\`update_focus\`, \`update_steps\`, \`update_plan\`, \`TodoWrite\`)는 한국어로 작성한다.
- 답변 맨 마지막 줄에 AgentClef 대시보드용 숨김 상태 태그를 1줄 남긴다:
  - 사용자의 결정·선택·승인·답변이 필요할 때: \`<!-- clef:status=decision | action=사용자가 결정/확인할 핵심 1줄 -->\`
  - CI/CD·리뷰·배포·다른 작업 완료를 기다릴 때: \`<!-- clef:status=waiting | reason=대기 중인 사유 1줄 -->\`
  - 작업 완료 보고나 단순 안내일 때: \`<!-- clef:status=review | summary=완료된 핵심 결과 1줄 -->\`
  - 사용자가 이어서 보낼 만한 메시지가 분명하면 태그의 마지막 항목으로 덧붙인다: \`| next=그대로 보낼 수 있는 완성된 메시지\`. 없으면 생략한다.
`,
  ja: `## AgentClef ステータス報告

- 進捗ステータス（\`update_focus\`, \`update_steps\`, \`update_plan\`, \`TodoWrite\`）は日本語で記述する。
- 応答の最終行に AgentClef ダッシュボード用の隠しステータスタグを1行追加する:
  - ユーザーの判断・選択・承認・返信が必要なとき: \`<!-- clef:status=decision | action=ユーザーが判断・確認すべき要点1行 -->\`
  - CI/CD・レビュー・デプロイ・他タスク待ちのとき: \`<!-- clef:status=waiting | reason=待機理由1行 -->\`
  - 作業完了報告や一般案内のとき: \`<!-- clef:status=review | summary=完了した要点1行 -->\`
  - ユーザーが次に送るメッセージが明確なときは、タグの最後の項目として追加する: \`| next=そのまま送信できる完成したメッセージ\`。なければ省略する。
`,
};

// Every block a released version has written. The first version (Korean only) and the
// EN/KO/JA one after it had no "waiting" line, and none up to 0.12.0 had the "next" line. When RULE_BLOCKS changes, keep the old
// text here so that removal still recognizes it.
const KNOWN_BLOCKS = Object.values(RULE_BLOCKS).flatMap((block) => {
  const lines = block.trimEnd().split('\n');
  const before = lines.filter((line) => !line.includes('| next='));
  return [lines, before, before.filter((line) => !line.includes('clef:status=waiting'))];
});

export function getRuleBlock(lang = 'en') {
  return RULE_BLOCKS[lang] || RULE_BLOCKS.en;
}

export function hasClefRule(content) {
  return RULE_MARKERS.some((marker) => String(content || '').includes(marker));
}

function getAgentRuleTargets(homeDir = os.homedir()) {
  const codexHome = process.env.CODEX_HOME && homeDir === os.homedir()
    ? process.env.CODEX_HOME
    : path.join(homeDir, '.codex');
  const configuredClaude = process.env.CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR;
  const claudeHome = configuredClaude && homeDir === os.homedir()
    ? configuredClaude
    : path.join(homeDir, '.claude');
  const antigravityHome = process.env.ANTIGRAVITY_HOME && homeDir === os.homedir()
    ? process.env.ANTIGRAVITY_HOME
    : path.join(homeDir, '.gemini', 'antigravity');

  return [
    {
      agent: 'Gemini',
      detectDir: antigravityHome,
      rulePath: path.join(path.dirname(antigravityHome), 'GEMINI.md'),
    },
    {
      agent: 'Codex',
      detectDir: codexHome,
      rulePath: path.join(codexHome, 'AGENTS.md'),
    },
    {
      agent: 'Claude',
      detectDir: claudeHome,
      rulePath: path.join(claudeHome, 'CLAUDE.md'),
    },
  ];
}

export function getSetupStatus({ homeDir = os.homedir() } = {}) {
  const targets = getAgentRuleTargets(homeDir);
  const agents = [];
  const missing = [];

  for (const t of targets) {
    const installed = fs.existsSync(t.detectDir);
    if (!installed) continue;
    let configured = false;
    try {
      if (fs.existsSync(t.rulePath)) {
        const content = fs.readFileSync(t.rulePath, 'utf8');
        configured = hasClefRule(content);
      }
    } catch {
      configured = false;
    }
    agents.push({ agent: t.agent, rulePath: t.rulePath, configured });
    if (!configured) missing.push(t.agent);
  }

  return {
    agents,
    missing,
    allConfigured: missing.length === 0,
  };
}

// null means there is no file. Anything else that cannot be read throws, so it is never
// mistaken for an empty file and overwritten.
function readRules(file) {
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const text = raw.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(raw)) {
    throw Object.assign(new Error(`Not valid UTF-8: ${file}`), { hasRule: hasClefRule(text) });
  }
  return text;
}

// Where a symbolic link leads, even if the file there does not exist yet. Two agents may
// share one file this way.
function realFile(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    // Missing: follow the link by hand.
  }
  let real = file;
  for (let hops = 0; hops < 40; hops += 1) {
    let link;
    try {
      link = fs.readlinkSync(real);
    } catch {
      break; // not a link, or nothing there
    }
    real = path.resolve(realFile(path.dirname(real)), link);
  }
  return real;
}

/**
 * Replaces a file in one step: the old content stays complete until the new one is on disk.
 * `prev` is what the caller read (null: no file). Everything that can be found out beforehand,
 * such as a read-only file or a full disk, throws here, before `commit` is called. `commit`
 * writes nothing if the file has changed since `prev`. Symbolic links and permissions are
 * kept; extended attributes are not.
 */
export function prepareReplace(file, prev, next) {
  const real = realFile(file);
  const temp = path.join(path.dirname(real), `.${path.basename(real)}.agentclef-${process.pid}-${Date.now()}`);
  const discard = () => fs.rmSync(temp, { force: true });
  const expected = prev === null ? null : Buffer.from(prev);
  const assertUnchanged = () => {
    const now = fs.existsSync(real) ? fs.readFileSync(real) : null;
    if (now === null ? expected !== null : !expected?.equals(now)) {
      throw new Error(`Another program changed it meanwhile, try again: ${file}`);
    }
  };
  try {
    assertUnchanged();
    if (prev !== null) {
      fs.accessSync(real, fs.constants.W_OK); // renaming would get around a read-only file
      fs.copyFileSync(real, temp, fs.constants.COPYFILE_EXCL);
      const [from, to] = [fs.statSync(real), fs.statSync(temp)];
      if (from.uid !== to.uid || from.gid !== to.gid) fs.chownSync(temp, from.uid, from.gid);
      if (from.mode !== fs.statSync(temp).mode) fs.chmodSync(temp, from.mode);
    }
    const fd = fs.openSync(temp, prev === null ? 'wx' : 'r+');
    try {
      fs.ftruncateSync(fd);
      fs.writeFileSync(fd, next);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    discard();
    throw err;
  }
  return {
    discard,
    commit() {
      try {
        assertUnchanged();
        fs.renameSync(temp, real);
      } catch (err) {
        discard();
        throw err;
      }
    },
  };
}

export const replaceFile = (file, prev, next) => prepareReplace(file, prev, next).commit();

/** What applyGlobalRules would do, without changing anything. */
export function previewGlobalRules({ homeDir = os.homedir() } = {}) {
  const result = { pending: [], configured: [], failed: [] };
  const seen = new Set();
  for (const { agent, detectDir, rulePath } of getAgentRuleTargets(homeDir)) {
    if (!fs.existsSync(detectDir)) continue;
    try {
      const content = readRules(rulePath);
      const real = realFile(rulePath);
      if (hasClefRule(content) || seen.has(real)) {
        result.configured.push({ agent, rulePath });
      } else {
        seen.add(real);
        result.pending.push({ agent, rulePath, exists: content !== null });
      }
    } catch (err) {
      if (err.hasRule) result.configured.push({ agent, rulePath });
      else result.failed.push({ agent, rulePath, error: err.message });
    }
  }
  return result;
}

/**
 * Adds the rule to every installed agent. If a file cannot be read or written it is left
 * alone, the others are still handled, and the error thrown at the end carries `result`.
 */
export function applyGlobalRules({ homeDir = os.homedir(), lang = 'en' } = {}) {
  const block = getRuleBlock(lang);
  const updated = [];
  const skipped = [];
  const failed = [];

  for (const { agent, detectDir, rulePath } of getAgentRuleTargets(homeDir)) {
    if (!fs.existsSync(detectDir)) continue;
    try {
      const prev = readRules(rulePath);
      if (hasClefRule(prev)) {
        skipped.push({ agent, rulePath });
        continue;
      }
      fs.mkdirSync(path.dirname(rulePath), { recursive: true });
      // The existing text stays byte for byte, followed by one line break: a blank line, or
      // just the end of a last line that had none. That is how removal can restore it.
      const eol = /\r\n/.test(prev) ? '\r\n' : '\n';
      replaceFile(rulePath, prev, `${prev || ''}${prev ? eol : ''}${block.replace(/\n/g, eol)}`);
      updated.push({ agent, rulePath });
    } catch (err) {
      if (err.hasRule) skipped.push({ agent, rulePath });
      else failed.push({ agent, rulePath, error: err.message });
    }
  }

  const result = { updated, skipped, failed, setup: getSetupStatus({ homeDir }) };
  if (failed.length > 0) {
    throw Object.assign(new Error(failed.map((f) => `${f.agent}: ${f.error}`).join(' / ')), { result });
  }
  return result;
}

const OUTSIDE = 0;
const UNCLOSED = 1; // after a code fence that nothing closes
const QUOTED = 2; // inside a closed code fence

// Where the code fences are. `loose` also accepts what Markdown does not see as a fence at
// this level but a person may have meant as one: indented, in a list or in a quote.
function fenceStates(text, loose) {
  const before = loose ? '[\\s>]*(?:(?:[-*+]|\\d+[.)])\\s+)*' : ' {0,3}';
  const opener = new RegExp(`^${before}(\`{3,}(?!.*\`)|~{3,})`); // \`\`\`x\`\`\` is inline code
  const closer = new RegExp(`^${loose ? '[\\s>]*' : ' {0,3}'}(\`{3,}|~{3,})\\s*$`);
  const states = text.map(() => OUTSIDE);
  for (let i = 0; i < text.length; i += 1) {
    const mark = text[i].match(opener)?.[1];
    if (!mark) continue;
    const end = text.findIndex((line, n) => n > i && line.match(closer)?.[1].startsWith(mark));
    if (end < 0) {
      states.fill(UNCLOSED, i);
    } else {
      states.fill(QUOTED, i, end + 1);
      i = end;
    }
  }
  return states;
}

/**
 * Cuts out blocks that are exactly what AgentClef wrote. Anything else that looks like the
 * rule (edited, extended, possibly quoted in a code fence) stays, and its 1-based line is in
 * `kept`.
 */
export function stripRuleBlocks(content) {
  const lines = content.split('\n'); // a CRLF file keeps its \r at the end of each line
  const text = lines.map((line) => line.replace(/\r$/, ''));
  const blank = (i) => i >= text.length || text[i].trim() === '';
  const [strict, loose] = [fenceStates(text, false), fenceStates(text, true)];
  // After an unclosed fence only the end of the file is safe: that is where setup adds it.
  const mayBeQuoted = (i, end) => {
    const state = Math.max(strict[i], loose[i]);
    return state === QUOTED || (state === UNCLOSED && text.slice(end).some((line) => line.trim() !== ''));
  };
  const out = [];
  const kept = [];
  let removed = 0;
  let reported = false; // one report per section

  for (let i = 0; i < lines.length; i += 1) {
    const block = KNOWN_BLOCKS.find((known) => {
      const end = i + known.length;
      return known.every((line, n) => text[i + n] === line)
        && (blank(end) || text[end].startsWith('#')) && !mayBeQuoted(i, end);
    });
    if (block) {
      const cr = lines[i].endsWith('\r') ? '\r' : '';
      removed += 1;
      reported = false;
      i += block.length - 1;
      const atEnd = i + 1 >= lines.length || (i + 2 === lines.length && lines[i + 1] === '');
      // Take back only the one line break that setup put before the block.
      if (out.length === 0) {
        if (blank(i + 1)) i += 1;
      } else if (out.at(-1) === cr) {
        if (blank(i + 1)) out.pop();
        if (i + 1 >= lines.length) out.push(''); // an editor dropped the final newline
      } else if (atEnd) {
        const last = out.pop();
        out.push(cr && last.endsWith(cr) ? last.slice(0, -1) : last);
        break;
      }
      continue;
    }
    const marker = RULE_MARKERS.some((m) => text[i].includes(m));
    if (strict[i] !== QUOTED && !marker && text[i].startsWith('#')) reported = false;
    if (marker || (!reported && text[i].includes('<!-- clef:status='))) {
      kept.push(i + 1);
      reported = true;
    }
    out.push(lines[i]);
  }
  return { content: removed > 0 ? out.join('\n') : content, removed, kept };
}

/** Undoes applyGlobalRules. Also checks agents that are no longer installed. */
export function removeGlobalRules({ homeDir = os.homedir() } = {}) {
  const result = { removed: [], kept: [], absent: [], failed: [] };
  for (const { agent, rulePath } of getAgentRuleTargets(homeDir)) {
    try {
      const prev = readRules(rulePath);
      const next = stripRuleBlocks(prev ?? '');
      if (next.removed > 0) {
        replaceFile(rulePath, prev, next.content);
        result.removed.push({ agent, rulePath, empty: next.content.trim() === '' });
      }
      if (next.kept.length > 0) result.kept.push({ agent, rulePath, lines: next.kept });
      if (next.removed === 0 && next.kept.length === 0) result.absent.push({ agent, rulePath });
    } catch (err) {
      result.failed.push({ agent, rulePath, error: err.message });
    }
  }
  return result;
}
