import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Codex can run several commands from one JavaScript tool call. The order in which they run is not
// guessed: a script that can still ask counts as waiting unless an answer in Codex's log says otherwise.

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const COMMAND_RE = /(\bcmd["']?\s*:\s*)(["'`])((?:\\[^]|(?!\2)[^\\])+)\2/g;
const unescape = (text) => oneLine(text.replace(/\\([^])/g, (_, c) => ('ntr\n'.includes(c) ? ' ' : c)));

/** The first command written in a script, for display. */
export function commandFromInput(input) {
  const [m] = String(input || '').slice(0, 20000).matchAll(COMMAND_RE);
  return m ? unescape(m[3]) : '';
}

// Text that this script does not run: whole-line comments and functions kept for a later script.
const INERT_RE = /^[ \t]*\/\/.*$|\bstore\s*\(\s*["'][^"'\n]*["']\s*,\s*`(?:\\[^]|[^\\`])*`/gm;
const ESCALATED_RE = /["'`]require_escalated["'`]/g;
// Anything through which one written request can run more than once: a loop or function that opens
// before it, or options and functions that are passed on.
const REPEATED_RE = /=>|\b(?:function|for|while|do)\b|[,{]\s*\w+\s*\([^()]*\)\s*\{/;
const REUSED_RE = /\.\.\.|\beval\b|\bexec_command\b(?!\s*\(\s*\{)/;

/** How many approvals a script can ask for (`asks`), and the commands they are for. */
export function readScript(src) {
  const commands = [];
  const code = src.replace(INERT_RE, '').replace(COMMAND_RE, (_, key, quote, text) => `${key}"#${commands.push(text) - 1}"`);
  const mentions = [...code.matchAll(ESCALATED_RE)];
  if (mentions.length === 0) {
    // Functions kept as text by an earlier script can contain anything.
    const stored = /\bload\s*\(/.test(code) && /\b(?:eval|Function)\s*\(/.test(code);
    return { asks: stored ? Infinity : 0, unclear: stored, names: [] };
  }
  const direct = code.match(/\bsandbox_permissions["']?\s*:\s*["'`]require_escalated["'`]/g)?.length;
  const names = mentions.map(({ index }) => {
    // The command is in the same object, usually before the permission.
    const before = /^[^]*cmd["']?\s*:\s*"#(\d+)"([^]*)$/.exec(code.slice(Math.max(0, index - 2000), index));
    const after = /^[^}]{0,2000}?cmd["']?\s*:\s*"#(\d+)"/.exec(code.slice(index, index + 2100));
    const found = before && !before[2].includes('}') ? before : after;
    const command = commands.length === 1 ? commands[0] : found && commands[found[1]];
    return command ? unescape(command) : '';
  });
  const once = direct === mentions.length && !REUSED_RE.test(code) && !REPEATED_RE.test(code.slice(0, mentions.at(-1).index));
  return { asks: once ? direct : Infinity, unclear: false, names };
}

/** The scripts and finished commands of a turn, to tell whose answer an answer is. */
export function commandLedger() {
  return { scripts: [], ended: new Map() };
}

/** Scripts in the background go on, and can still ask, in the turns that follow. */
export function nextTurn(ledger, ts) {
  if (!ledger.scripts.some((script) => script.live && script.background)) return commandLedger();
  for (const script of ledger.scripts) {
    if (script.live && script.background) script.carried = true;
    else if (script.live) Object.assign(script, { live: false, closedAt: ts });
  }
  return ledger;
}

/** Which background scripts the open calls wait for, and whether one was started out of sight. */
export function noteWaits(ledger, openTools) {
  for (const { cell } of openTools) {
    if (cell === undefined) continue;
    const script = ledger.scripts.find((s) => s.live && s.background === String(cell));
    if (script) script.awaited = true;
    else ledger.unseen = true;
  }
}

/** What a tool call may ask the user. */
export function describeEscalations(input, name) {
  let args = input;
  if (typeof input === 'string') {
    try { args = JSON.parse(input); } catch {
      if (name === 'apply_patch') return { escalated: false };
      const script = readScript(input);
      return { script, escalated: script.asks > 0 };
    }
  }
  return { escalated: args?.sandbox_permissions === 'require_escalated', cell: args?.cell_id };
}

export function callStarted(ledger, tool) {
  if (tool.script) ledger.scripts.push(Object.assign(tool, { live: true }));
}

/** A script goes on in the background when its output says so, until a later wait ends it. */
export function callClosed(ledger, tool, output, ts) {
  const text = typeof output === 'string' ? output : Array.isArray(output) ? output.map((o) => o?.text || '').join('\n') : '';
  const cell = /^Script running with cell ID (\S+)/.exec(text)?.[1];
  const script = tool?.script ? tool : ledger.scripts.find((s) => s.live && s.background === String(tool?.cell));
  if (!script) return;
  if (cell) {
    // Numbers start again when Codex is restarted, which also ended the older script.
    for (const other of ledger.scripts) {
      if (other !== script && other.live && other.background === cell) Object.assign(other, { live: false, closedAt: ts });
    }
    script.background = cell;
  } else Object.assign(script, { live: false, closedAt: ts });
}

export function commandEnded(ledger, item) {
  ledger.ended.set(item.id, oneLine(Array.isArray(item.command) ? item.command.at(-1) : item.command));
}

export const mayStillAsk = (tool) => tool.live && tool.script.asks > 0;

/**
 * Do open calls still wait for the user? `tools` are the open calls outside scripts that need it.
 * Returns the command to name when one waits, or `unknown` when an answered command is still
 * running and it cannot be told whether another one waits beside it.
 */
export function judgeApprovals(tools, ledger, answered = new Map()) {
  // A plain call is answered under its own id, so another command's answer never applies to it.
  const direct = tools.find((tool) => !answered.has(tool.id));
  if (direct) return { waiting: direct.label };

  const asking = ledger.scripts.filter((tool) => tool.script.asks > 0);
  const own = new Map(asking.map((tool) => [tool, 0]));
  const busy = new Set();
  let count = 0;
  for (const [id, ts] of [...answered].sort((a, b) => a[1] - b[1])) {
    if (!id.startsWith('exec-')) continue;
    // An answer names its command, not the script. Log times are whole seconds.
    const owners = asking.filter((tool) => own.get(tool) < tool.script.asks &&
      tool.startedAt && ts >= Math.floor(tool.startedAt / 1000) && (tool.live || ts <= tool.closedAt / 1000));
    if (owners.length > 0) count++;
    if (owners.length === 1) own.set(owners[0], own.get(owners[0]) + 1);
    if (!ledger.ended.has(id)) for (const tool of owners) busy.add(tool);
  }
  let unknown = Boolean(ledger.unseen);
  // As many answers as there can be requests: nothing is left, whichever answer was whose.
  if (count >= asking.reduce((sum, tool) => sum + tool.script.asks, 0)) return unknown ? { unknown } : {};
  let waiting = null;
  const finished = new Set(ledger.ended.values());
  for (const tool of asking.filter(mayStillAsk)) {
    const { asks, unclear, names } = tool.script;
    if (own.get(tool) >= asks) continue; // every request it can make has been answered
    // A script of an earlier turn may have ended unnoticed, unless Codex waits for it now.
    if (unclear || busy.has(tool) || (tool.carried && !tool.awaited)) unknown = true;
    else {
      const left = names.filter((name) => !finished.has(name));
      // With a command that is only known when it runs, it cannot be told which one is left.
      const vague = left.length > 1 && own.get(tool) > 0 && left.some((name) => !name || name.includes('${'));
      const name = (!vague && (left.find(Boolean) || names[0])) || tool.name;
      // A script whose command has not been seen to end is the likelier one.
      if (left.length > 0) return { waiting: name };
      waiting ||= name;
    }
  }
  if (waiting) return { waiting };
  return unknown ? { unknown } : {};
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
