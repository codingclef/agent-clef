import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DB_QUERY_TIMEOUT_MS, cachedByDb } from './utils.mjs';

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

// Functions kept for a later script are not run by this one.
const STORED_RE = /\bstore\s*\(\s*["'][^"'\n]*["']\s*,\s*`(?:\\[^]|[^\\`])*`/g;
const COMMENT_RE = /^[ \t]*\/\/[^`\n]*$/gm;
const ESCALATED_RE = /["'`]require_escalated\\*["'`]/g;
const DIRECT_RE = /\bsandbox_permissions["']?\s*:\s*["'`]require_escalated["'`]/g;
const CONDITION_RE = /\b(?:if|switch|catch)\s*\([^()]*(?:\([^()]*\)[^()]*)*\)\s*\{/g;
const count = (text, re) => text.match(re)?.length || 0;

/** Is every request written out in full, at a place that runs at most once? Doubt means no. */
function runsOnce(code, lastRequest) {
  if (count(code, /\bsandbox_permissions\b/g) !== count(code, DIRECT_RE)) return false;
  // Options and functions that are passed on can be used again.
  if (/\.\.\.|\beval\b|\bFunction\b|\bload\b|\bexec_command\b(?!\s*\(\s*\{)/.test(code)) return false;
  const before = code.slice(0, lastRequest);
  if (/=>|\b(?:function|for|while|do)\b/.test(before)) return false;
  // Any other block after a parameter list is a method.
  return count(before, /\)\s*\{/g) === count(before, CONDITION_RE);
}

/** The command that the request at `index` is for, or '' when it is only known when it runs. */
function commandAt(code, commands, index) {
  // It is in the same object, usually before the permission.
  const before = /^[^]*cmd["']?\s*:\s*"#(\d+)"([^]*)$/.exec(code.slice(Math.max(0, index - 2000), index));
  const after = /^[^}]{0,2000}?cmd["']?\s*:\s*"#(\d+)"/.exec(code.slice(index, index + 2100));
  const between = before?.[2].replace(/\{[^{}]*\}/g, '');
  const only = commands.length === 1 && count(code, /\bexec_command\b/g) === 1 && !/[{,]\s*cmd\s*[,}]/.test(code) ? 0 : undefined;
  const found = before && !between.includes('}') ? before[1] : after?.[1] ?? only;
  return found === undefined ? '' : unescape(commands[found]);
}

/** How many approvals a script can ask for (`asks`), and the commands they are for. */
export function readScript(src) {
  const commands = [];
  const code = src.replace(STORED_RE, '')
    .replace(COMMAND_RE, (_, key, quote, text) => `${key}"#${commands.push(text) - 1}"`).replace(COMMENT_RE, '');
  const requests = [...code.matchAll(ESCALATED_RE)].map((m) => m.index);
  if (requests.length === 0) {
    // Functions kept as text by an earlier script can contain anything.
    const stored = /\bload\s*\(/.test(code) && /\b(?:eval|\w*Function)\b/.test(code);
    return { asks: stored ? Infinity : 0, unclear: stored, names: [] };
  }
  return {
    asks: runsOnce(code, requests.at(-1)) && count(code, DIRECT_RE) === requests.length ? requests.length : Infinity,
    unclear: false,
    names: requests.map((index) => commandAt(code, commands, index)),
  };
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

const isKnown = (name) => name && !name.includes('${');
const mayRun = (script, command) => script.names.includes(command) || !script.names.length || !script.names.every(isKnown);

/**
 * Do open calls still wait for the user? `tools` are the open calls outside scripts that need it.
 * Returns the command to name when one waits, or `unknown` when it cannot be told.
 */
export function judgeApprovals(tools, ledger, answered = new Map()) {
  // A plain call is answered under its own id, so another command's answer never applies to it.
  const direct = tools.find((tool) => !answered.has(tool.id));
  if (direct) return { waiting: direct.label };

  const asking = ledger.scripts.filter((tool) => tool.script.asks > 0);
  const own = new Map(asking.map((tool) => [tool, 0]));
  const left = (tool) => tool.script.asks - own.get(tool);
  const shared = []; // answers that several scripts could have got
  const busy = new Set();
  let total = 0;
  for (const [id, ts] of [...answered].sort((a, b) => a[1] - b[1])) {
    if (!id.startsWith('exec-')) continue;
    // An answer names its command, not the script. Log times are whole seconds.
    let owners = asking.filter((tool) => left(tool) > 0 && tool.startedAt &&
      ts >= Math.floor(tool.startedAt / 1000) && (tool.live || ts <= tool.closedAt / 1000));
    if (!owners.length) continue;
    total++;
    const command = ledger.ended.get(id);
    if (command === undefined) for (const tool of owners) busy.add(tool);
    // Once it has ended its text is known, which rules out the scripts that cannot have run it.
    const able = command === undefined ? [] : owners.filter((tool) => mayRun(tool.script, command));
    // A text that no script names exactly may be one that was read wrongly, so it settles nothing.
    const certain = owners.length === 1 || able.some((tool) => tool.script.names.includes(command));
    if (able.length) owners = able;
    if (certain && owners.length === 1) own.set(owners[0], own.get(owners[0]) + 1);
    else shared.push(owners);
  }
  let unknown = Boolean(ledger.unseen);
  // As many answers as there can be requests: nothing is left, whichever answer was whose.
  if (total >= asking.reduce((sum, tool) => sum + tool.script.asks, 0)) return unknown ? { unknown } : {};
  const waiting = [];
  for (const tool of asking.filter((t) => mayStillAsk(t) && left(t) > 0)) {
    // A script of an earlier turn may have ended unnoticed, unless Codex waits for it now.
    if (tool.script.unclear || busy.has(tool) || (tool.carried && !tool.awaited)) unknown = true;
    else waiting.push(tool);
  }
  if (!waiting.length) return unknown ? { unknown } : {};
  // The answers in doubt may have been for exactly these scripts.
  const doubtful = shared.filter((owners) => owners.some((tool) => waiting.includes(tool))).length;
  if (doubtful >= waiting.reduce((sum, tool) => sum + left(tool), 0)) return { unknown: true };

  const finished = new Set(ledger.ended.values());
  const unfinished = (tool) => tool.script.names.filter((name) => !finished.has(name));
  // A script whose command has not been seen to end is the likelier one.
  const tool = waiting.find((t) => unfinished(t).length > 0) || waiting[0];
  const names = unfinished(tool);
  // With a command that is only known when it runs, it cannot be told which one is left.
  const vague = names.length > 1 && own.get(tool) > 0 && !names.every(isKnown);
  return { waiting: (!vague && (names.find(Boolean) || tool.script.names[0])) || tool.name };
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
  let db;
  try { db = findLogDb(codexHome); } catch { /* handled below */ }
  if (!db) return answers;
  const asked = JSON.stringify(Object.fromEntries(waiting));
  const { found } = await cachedByDb(db, [asked], () => new Promise((resolve) => {
    execFile('python3', ['-c', PY_APPROVALS, db, asked], { timeout: DB_QUERY_TIMEOUT_MS }, (err, stdout) => {
      try { resolve(err ? { error: err } : { found: JSON.parse(stdout) }); } catch (error) { resolve({ error }); }
    });
  }));
  for (const [thread, rows] of Object.entries(found || {})) {
    if (!answers.has(thread)) answers.set(thread, new Map());
    for (const [id, ts] of rows) answers.get(thread).set(id, ts);
  }
  return answers;
}
