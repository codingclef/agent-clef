#!/usr/bin/env node
/**
 * Lightweight zero-dependency hook forwarder for Claude Code hooks and Codex notify.
 *
 * Usage:
 * - Claude Code (~/.claude/settings.json hooks):
 *     node /path/to/agent-clef/scripts/clef-hook.mjs claude
 *   (reads Claude hook JSON from stdin)
 * - Codex (~/.codex/config.toml notify):
 *     notify = ["node", "/path/to/agent-clef/scripts/clef-hook.mjs", "codex"]
 *   (reads Codex notify JSON from argv[3], at the end of a turn)
 * - Codex hooks (~/.codex/config.toml [[hooks.UserPromptSubmit]], [[hooks.PermissionRequest]]):
 *     node /path/to/agent-clef/scripts/clef-hook.mjs codex
 *   (reads Codex hook JSON from stdin)
 *
 * Always exits 0 silently if AgentClef is not running so it never disrupts the agent.
 */

const PORT = Number(process.env.AGENTCLEF_PORT || process.env.PORT || 4173);
const ENDPOINT = `http://127.0.0.1:${PORT}/api/hook`;

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    const timer = setTimeout(() => resolve(data), 400);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
}

async function main() {
  const mode = (process.argv[2] || '').toLowerCase();
  let raw = '';

  if (mode === 'codex' && process.argv[3]) {
    raw = process.argv[3];
  } else {
    raw = (await readStdin()).trim();
    if (!raw && process.argv[3]) raw = process.argv[3];
  }

  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const body = {
    agent: mode === 'codex' ? 'Codex' : mode === 'claude' ? 'Claude' : payload.agent || '',
    sessionId:
      payload.session_id ||
      payload['thread-id'] ||
      payload.thread_id ||
      payload.sessionId ||
      '',
    event:
      payload.hook_event_name ||
      payload.type ||
      payload.event ||
      '',
    message:
      payload.message ||
      payload['last-assistant-message'] ||
      payload.tool_name ||
      '',
    toolName: payload.tool_name || '',
    cwd: payload.cwd || '',
  };

  if (!body.agent || !body.sessionId) return;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 800);
  try {
    await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    // AgentClef not running — fail silently
  } finally {
    clearTimeout(timeout);
  }
}

main().catch(() => {});
