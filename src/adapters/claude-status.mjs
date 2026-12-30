import { execFile } from 'node:child_process';
import { READ_LIMIT } from './utils.mjs';

const FRESH_MS = 3000;
const RETRY_MS = 10 * 60 * 1000;
const GRACE_MS = 60 * 1000;
let support = null; // { ok, at }
let last = null; // { at, sessions }
let lastGood = null; // sessions of the last successful call
let pending = null;

function run(args) {
  const env = process.env.CLAUDE_HOME && !process.env.CLAUDE_CONFIG_DIR
    ? { ...process.env, CLAUDE_CONFIG_DIR: process.env.CLAUDE_HOME }
    : process.env;
  return new Promise((resolve) => {
    const child = execFile('claude', args, { ...READ_LIMIT, maxBuffer: 4 * 1024 * 1024, env },
      (err, stdout) => resolve(err ? null : stdout));
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

// Older CLIs treat an unknown word as a prompt, so never run "agents" before its help confirms it.
async function supported() {
  if (support && (support.ok || Date.now() - support.at < support.retry)) return support.ok;
  const help = await run(['agents', '--help']);
  support = { ok: /Usage: claude agents/.test(help || '') && /--json\s/.test(help), at: Date.now(),
    retry: help === null ? 30 * 1000 : RETRY_MS };
  return support.ok;
}

export function parseClaudeAgents(stdout, checkedAt = Date.now()) {
  let list;
  try { list = JSON.parse(stdout); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const sessions = new Map();
  sessions.checkedAt = checkedAt;
  for (const item of list) {
    if (!item?.sessionId) continue;
    // A status this version does not know still proves that the session is open.
    const status = ['busy', 'idle', 'waiting'].includes(item.status) ? item.status : null;
    const prev = sessions.get(item.sessionId);
    const pids = [...(prev?.pids || []), item.pid].filter(Boolean);
    // The same session can be open twice; the most active process decides its state.
    const rank = [null, 'idle', 'busy', 'waiting'];
    const winner = prev && rank.indexOf(prev.status) >= rank.indexOf(status)
      ? prev : { status, waitingFor: item.waitingFor };
    sessions.set(item.sessionId, {
      status: winner.status, waitingFor: winner.waitingFor || '', pids, checkedAt,
    });
  }
  return sessions;
}

/** Live Claude sessions by id, or null when the CLI cannot report them. */
export async function claudeAgents({ fresh = false, strict = false } = {}) {
  // Recovery must not accept the cached fallback after a failed live lookup.
  if (strict) return await supported() ? parseClaudeAgents(await run(['agents', '--json'])) : null;
  if (!fresh && last && Date.now() - last.at < FRESH_MS) return last.sessions;
  pending ||= (async () => {
    const at = Date.now();
    let sessions = await supported() ? parseClaudeAgents(await run(['agents', '--json']), at) : null;
    // One failed call must not flip every card and back, which would also repeat notifications.
    if (sessions) lastGood = sessions;
    else if (lastGood && at - lastGood.checkedAt < GRACE_MS) sessions = lastGood;
    last = { at: Date.now(), sessions };
    return sessions;
  })().finally(() => { pending = null; });
  return pending;
}
