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
`,
  ko: `## AgentClef 상태 보고

- 진행 상태(\`update_focus\`, \`update_steps\`, \`update_plan\`, \`TodoWrite\`)는 한국어로 작성한다.
- 답변 맨 마지막 줄에 AgentClef 대시보드용 숨김 상태 태그를 1줄 남긴다:
  - 사용자의 결정·선택·승인·답변이 필요할 때: \`<!-- clef:status=decision | action=사용자가 결정/확인할 핵심 1줄 -->\`
  - CI/CD·리뷰·배포·다른 작업 완료를 기다릴 때: \`<!-- clef:status=waiting | reason=대기 중인 사유 1줄 -->\`
  - 작업 완료 보고나 단순 안내일 때: \`<!-- clef:status=review | summary=완료된 핵심 결과 1줄 -->\`
`,
  ja: `## AgentClef ステータス報告

- 進捗ステータス（\`update_focus\`, \`update_steps\`, \`update_plan\`, \`TodoWrite\`）は日本語で記述する。
- 応答の最終行に AgentClef ダッシュボード用の隠しステータスタグを1行追加する:
  - ユーザーの判断・選択・承認・返信が必要なとき: \`<!-- clef:status=decision | action=ユーザーが判断・確認すべき要点1行 -->\`
  - CI/CD・レビュー・デプロイ・他タスク待ちのとき: \`<!-- clef:status=waiting | reason=待機理由1行 -->\`
  - 作業完了報告や一般案内のとき: \`<!-- clef:status=review | summary=完了した要点1行 -->\`
`,
};

// Every block a released version has written. The first version (Korean only) and the
// EN/KO/JA one after it had no "waiting" line. When RULE_BLOCKS changes, keep the old
// text here so that removal still recognizes it.
const KNOWN_BLOCKS = Object.values(RULE_BLOCKS).flatMap((block) => {
  const lines = block.trimEnd().split('\n');
  return [lines, lines.filter((line) => !line.includes('clef:status=waiting'))];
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
  if (!Buffer.from(text, 'utf8').equals(raw)) throw new Error(`Not valid UTF-8: ${file}`);
  return text;
}

// Two agents may share one file through a symbolic link.
function realFile(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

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
      result.failed.push({ agent, rulePath, error: err.message });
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
      const prev = readRules(rulePath) ?? '';
      if (hasClefRule(prev)) {
        skipped.push({ agent, rulePath });
        continue;
      }
      fs.mkdirSync(path.dirname(rulePath), { recursive: true });
      const sep = prev.trim().length > 0 ? '\n\n' : '';
      fs.writeFileSync(rulePath, `${prev.trimEnd()}${sep}${block}`, 'utf8');
      updated.push({ agent, rulePath });
    } catch (err) {
      failed.push({ agent, rulePath, error: err.message });
    }
  }

  const result = { updated, skipped, failed, setup: getSetupStatus({ homeDir }) };
  if (failed.length > 0) {
    throw Object.assign(new Error(failed.map((f) => `${f.agent}: ${f.error}`).join(' / ')), { result });
  }
  return result;
}

/**
 * Cuts out blocks that are exactly what AgentClef wrote. Anything else that looks like the
 * rule (edited, extended, quoted in a code fence) stays, and its 1-based line is in `kept`.
 */
export function stripRuleBlocks(content) {
  const lines = content.split('\n'); // a CRLF file keeps its \r at the end of each line
  const text = lines.map((line) => line.replace(/\r$/, ''));
  const blank = (i) => i >= text.length || text[i].trim() === '';
  const out = [];
  const kept = [];
  let removed = 0;
  let fence = '';
  let reported = false; // one report per section

  for (let i = 0; i < lines.length; i += 1) {
    const block = !fence && KNOWN_BLOCKS.find((known) => {
      const end = i + known.length;
      return known.every((line, n) => text[i + n] === line)
        && (blank(end) || text[end].startsWith('#'));
    });
    if (block) {
      removed += 1;
      reported = false;
      i += block.length - 1;
      // Drop the one blank line that separated the block, never more of the user's own.
      if (blank(i + 1)) {
        if (out.length === 0) i += 1;
        else if (out.at(-1).trim() === '') out.pop();
      }
      // The block ended the file: keep the final newline of the text before it.
      if (i + 1 >= lines.length && out.length > 0) out.push('');
      continue;
    }
    const marker = RULE_MARKERS.some((m) => text[i].includes(m));
    const mark = text[i].match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (!fence && !marker && text[i].startsWith('#')) reported = false;
    if (marker || (!reported && text[i].includes('<!-- clef:status='))) {
      kept.push(i + 1);
      reported = true;
    }
    if (!fence && mark) fence = mark;
    else if (fence && mark?.startsWith(fence) && text[i].trim() === mark) fence = '';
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
        fs.writeFileSync(rulePath, next.content, 'utf8'); // writes through a symbolic link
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
