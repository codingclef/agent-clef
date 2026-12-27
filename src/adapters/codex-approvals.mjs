import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const STRING = '(["\'`])((?:\\\\.|(?!\\1)[^\\\\])+)\\1';
export const COMMAND_RE = new RegExp(`\\bcmd["']?\\s*:\\s*${STRING}`);
const TEXT_RE = new RegExp(`\\b(?:cmd|justification)["']?\\s*:\\s*${STRING}`, 'g');
const ESCALATION_RE = /\bsandbox_permissions["']?\s*:\s*["'`]require_escalated/g;
const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

export function commandFromInput(input) {
  const m = COMMAND_RE.exec(String(input || '').slice(0, 20000));
  return m ? m[2].replace(/\\n/g, ' ').replace(/\\(["'`\\])/g, '$1') : '';
}

/**
 * What a tool call may ask the user. A script can run several commands, and only those written out
 * one by one can be counted: `repeats` marks the ones that may ask more often than they are written.
 * Look at the parameter itself, not at command text that merely mentions it.
 */
export function describeEscalations(input) {
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch {
      const count = (text) => text.replace(TEXT_RE, '').match(ESCALATION_RE)?.length || 0;
      const escalations = count(input);
      const commands = input.split(/\bexec_command\s*\(/).slice(1).filter(count).map((call) => oneLine(commandFromInput(call)));
      const repeats = commands.length !== escalations ||
        /=>|\bfunction\b|\b(?:for|while)\s*\(|\bdo\s*\{|\.\.\./.test(input.replace(TEXT_RE, ''));
      return { script: true, escalations, commands, repeats };
    }
  }
  return { script: false, escalations: input?.sandbox_permissions === 'require_escalated' ? 1 : 0, commands: [], repeats: false };
}

/** Commands that ended during a turn, and which of them belong to calls that are already closed. */
export function commandLedger() {
  return { ended: new Map(), spent: new Set(), unsureUntil: 0 };
}

export function commandEnded(ledger, item) {
  // Commands outside a script use the id of their call and are matched by it.
  if (String(item.id).startsWith('exec-')) ledger.ended.set(item.id, oneLine(Array.isArray(item.command) ? item.command.at(-1) : item.command));
}

/** When a script closes, its answers must not be credited to another script that is still open. */
export function scriptClosed(ledger, tool, stillOpen, ts) {
  if (!tool?.script || !tool.escalations) return;
  let own = 0;
  for (const [id, command] of ledger.ended) {
    if (ledger.spent.has(id)) continue;
    const mine = tool.commands.includes(command);
    const others = stillOpen.some((other) => other.commands.includes(command));
    if (others && !mine) continue;
    if (mine && !others) own++;
    ledger.spent.add(id);
  }
  if (tool.repeats || own < tool.escalations) ledger.unsureUntil = ts || Infinity;
}

/**
 * Do the open calls that need the user still wait for an answer? `tools` are those calls.
 * Returns the command to name when one certainly waits, or `unknown` when it cannot be told.
 */
export function judgeApprovals(tools, ledger, answered = new Map()) {
  // A plain call is answered under its own id, so another command's answer never applies to it.
  const direct = tools.find((tool) => !tool.script && !answered.has(tool.id));
  if (direct) return { waiting: direct.label };

  const scripts = tools.filter((tool) => tool.script);
  if (scripts.length === 0) return {};
  // Commands in a script have ids of their own that do not name the script, so scripts that are
  // open together are counted together.
  const since = Math.min(...scripts.map((tool) => (tool.startedAt ? Math.floor(tool.startedAt / 1000) : Infinity)));
  const running = [...answered].filter(([id, ts]) => id.startsWith('exec-') && ts >= since && !ledger.ended.has(id));
  const left = scripts.flatMap((tool) => tool.commands);
  let settled = 0;
  for (const [id, command] of ledger.ended) {
    if (ledger.spent.has(id) || !(answered.get(id) >= since)) continue;
    settled++;
    const i = left.indexOf(command);
    if (i >= 0) left.splice(i, 1);
  }
  const needed = scripts.reduce((sum, tool) => sum + tool.escalations, 0);
  if (running.length === 0) {
    if (settled >= needed) return { unknown: true }; // a loop may ask again
    return { waiting: left.find(Boolean) || scripts[0].name };
  }
  const unsure = settled + running.length < needed || scripts.some((tool) => tool.repeats) ||
    running.some(([, ts]) => ts <= ledger.unsureUntil / 1000);
  return unsure ? { unknown: true } : {};
}

// Codex does not write approvals to its transcript. The answer (not the request) does appear in its
// internal log database a few seconds later. That is undocumented, so any failure here simply means
// "no answer known" and the caller falls back to the transcript alone.
const PY_APPROVALS = `
import json, re, sqlite3, sys
conn = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=1.0)
found = {}
for thread, since in json.loads(sys.argv[2]).items():
    rows = conn.execute(
        "SELECT ts, feedback_log_body FROM logs WHERE thread_id = ? AND ts >= ?"
        " AND target = 'codex_core::session::handlers' AND feedback_log_body LIKE '%operation=\\"exec_approval\\"%'",
        (thread, since)).fetchall()
    ids = [(re.search(r'op=ExecApproval \\{ id: "([^"]+)"', body or ""), ts) for ts, body in rows]
    found[thread] = [[m.group(1), ts] for m, ts in ids if m]
print(json.dumps(found))
`;

// Codex keeps only the latest rows of each thread, so an answer seen once is remembered here.
const answersByHome = new Map(); // Codex home -> thread id -> Map(command id -> seconds)

function findLogDb(codexHome) {
  const versions = fs.readdirSync(codexHome)
    .map((name) => Number(name.match(/^logs_(\d+)\.sqlite$/)?.[1])).filter(Boolean);
  return versions.length ? path.join(codexHome, `logs_${Math.max(...versions)}.sqlite`) : null;
}

/** `waiting` maps thread ids to the time (seconds) from which answers matter. */
export async function answeredApprovals(codexHome, waiting) {
  if (!answersByHome.has(codexHome)) answersByHome.set(codexHome, new Map());
  const answers = answersByHome.get(codexHome);
  for (const id of answers.keys()) if (!waiting.has(id)) answers.delete(id);
  if (waiting.size === 0) return answers;
  const found = await new Promise((resolve) => {
    let db;
    try { db = findLogDb(codexHome); } catch { /* handled below */ }
    if (!db) return resolve({});
    execFile('python3', ['-c', PY_APPROVALS, db, JSON.stringify(Object.fromEntries(waiting))],
      { timeout: 3000 }, (err, stdout) => {
        try { resolve(err ? {} : JSON.parse(stdout)); } catch { resolve({}); }
      });
  });
  for (const [thread, rows] of Object.entries(found)) {
    if (!answers.has(thread)) answers.set(thread, new Map());
    for (const [id, ts] of rows) answers.get(thread).set(id, ts);
  }
  return answers;
}
