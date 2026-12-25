import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RULE_MARKER = '## AgentClef 상태 보고';

export const AGENTCLEF_RULE_BLOCK = `## AgentClef 상태 보고

- 진행 상태(\`update_focus\`, \`update_steps\`, \`update_plan\`, \`TodoWrite\`)는 한국어로 작성한다.
- 답변 맨 마지막 줄에 AgentClef 대시보드용 숨김 상태 태그를 1줄 남긴다:
  - 사용자의 결정·선택·승인·답변이 필요할 때: \`<!-- clef:status=decision | action=사용자가 결정/확인할 핵심 1줄 -->\`
  - 작업 완료 보고나 단순 안내일 때: \`<!-- clef:status=review | summary=완료된 핵심 결과 1줄 -->\`
`;

function getAgentRuleTargets(homeDir = os.homedir()) {
  const codexHome = process.env.CODEX_HOME && homeDir === os.homedir()
    ? process.env.CODEX_HOME
    : path.join(homeDir, '.codex');
  const claudeHome = process.env.CLAUDE_HOME && homeDir === os.homedir()
    ? process.env.CLAUDE_HOME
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
        configured = content.includes(RULE_MARKER);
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

export function applyGlobalRules({ homeDir = os.homedir() } = {}) {
  const targets = getAgentRuleTargets(homeDir);
  const updated = [];
  const skipped = [];

  for (const t of targets) {
    if (!fs.existsSync(t.detectDir)) continue;
    fs.mkdirSync(path.dirname(t.rulePath), { recursive: true });
    const prev = fs.existsSync(t.rulePath) ? fs.readFileSync(t.rulePath, 'utf8') : '';
    if (prev.includes(RULE_MARKER)) {
      skipped.push({ agent: t.agent, rulePath: t.rulePath });
      continue;
    }
    const sep = prev.trim().length > 0 ? '\n\n' : '';
    fs.writeFileSync(t.rulePath, `${prev.trimEnd()}${sep}${AGENTCLEF_RULE_BLOCK}`, 'utf8');
    updated.push({ agent: t.agent, rulePath: t.rulePath });
  }

  return {
    updated,
    skipped,
    setup: getSetupStatus({ homeDir }),
  };
}
