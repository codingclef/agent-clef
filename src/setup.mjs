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

export function applyGlobalRules({ homeDir = os.homedir(), lang = 'en' } = {}) {
  const targets = getAgentRuleTargets(homeDir);
  const block = getRuleBlock(lang);
  const updated = [];
  const skipped = [];

  for (const t of targets) {
    if (!fs.existsSync(t.detectDir)) continue;
    fs.mkdirSync(path.dirname(t.rulePath), { recursive: true });
    const prev = fs.existsSync(t.rulePath) ? fs.readFileSync(t.rulePath, 'utf8') : '';
    if (hasClefRule(prev)) {
      skipped.push({ agent: t.agent, rulePath: t.rulePath });
      continue;
    }
    const sep = prev.trim().length > 0 ? '\n\n' : '';
    fs.writeFileSync(t.rulePath, `${prev.trimEnd()}${sep}${block}`, 'utf8');
    updated.push({ agent: t.agent, rulePath: t.rulePath });
  }

  return {
    updated,
    skipped,
    setup: getSetupStatus({ homeDir }),
  };
}
