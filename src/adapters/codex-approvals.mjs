import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fits, oneLine, scriptSteps } from './codex-script.mjs';

/** Everything a turn has run from scripts, to tell whose answer an answer is. */
export function commandLedger() {
  return { scripts: [], ended: new Map(), ties: new Set() };
}

/** What a tool call may ask the user. */
export function describeEscalations(input, name) {
  let args = input;
  if (typeof input === 'string') {
    try { args = JSON.parse(input); } catch {
      if (name !== 'exec' && !/\btools\s*\./.test(input)) return { steps: null, escalated: false }; // a patch, for example
      const steps = scriptSteps(input);
      return { steps, escalated: steps.some((step) => step.asks !== 'no') };
    }
  }
  return { steps: null, escalated: args?.sandbox_permissions === 'require_escalated', cell: args?.cell_id };
}

export function callStarted(ledger, tool) {
  if (tool.steps) ledger.scripts.push(Object.assign(tool, { live: true, done: new Set() }));
}

/** A script goes on in the background when its output says so, until a later wait ends it. */
export function callClosed(ledger, tool, output, ts) {
  const text = typeof output === 'string' ? output : Array.isArray(output) ? output.map((o) => o?.text || '').join('\n') : '';
  const cell = /^Script running with cell ID (\S+)/.exec(text)?.[1];
  const script = tool?.steps ? tool : ledger.scripts.find((s) => s.live && s.background === String(tool?.cell));
  if (!script) return;
  if (cell) {
    script.background = cell;
  } else {
    script.live = false;
    // Its last answer can still be on the way to a command that has not been seen to end.
    script.closedAt = /^Script (completed|failed|terminated)/.test(text) ? ts : 0;
  }
}

const unended = (script) => script.steps.filter((step) => step.repeats || !script.done.has(step));

export function commandEnded(ledger, item) {
  // Commands outside a script use the id of their call and are matched by it.
  if (!String(item.id).startsWith('exec-')) return;
  const command = oneLine(Array.isArray(item.command) ? item.command.at(-1) : item.command);
  ledger.ended.set(item.id, command);
  let best = { score: 0 };
  let others = false;
  for (const script of ledger.scripts) {
    if (!script.live && script.closedAt) continue;
    const step = unended(script).map((s) => ({ script, step: s, score: fits(s, command) }))
      .reduce((a, b) => (b.score > a.score ? b : a), { score: 0 });
    if (step.score && step.score === best.score) others = true;
    if (step.score > best.score) { best = step; others = false; }
  }
  if (!best.score) return;
  best.script.done.add(best.step);
  // The same command in two scripts: which one ended is only known once both have.
  if (others) ledger.ties.add(command);
  else ledger.ties.delete(command);
}

export const mayStillAsk = (script) => script.live && unended(script).some((step) => step.asks !== 'no');

/** 'no', 'maybe', or the step that certainly waits. `running` counts answered, unfinished commands. */
function judgeScript(script, running, shared, tied) {
  const { steps, done } = script;
  const lastDone = steps.findLastIndex((step) => done.has(step) && !step.repeats);
  const rest = steps.filter((step, i) => step.repeats || (i > lastDone && !done.has(step)) ||
    (lastDone >= 0 && step.stage === steps[lastDone].stage && !done.has(step)));
  if (!rest.some((step) => step.asks !== 'no')) return 'no';
  // A command that ran long may have been left in the background with its answer still counted.
  const passed = steps.filter((step) => !rest.includes(step) && !done.has(step) && step.asks !== 'no').length;
  const active = Math.max(0, running - passed);

  // Plain steps are taken in order. From the first one that may be skipped or repeated, any can be next.
  const ordered = !rest[0].loose && !rest.some((step) => step.repeats && steps.indexOf(step) < steps.indexOf(rest[0]));
  const next = ordered ? rest.filter((step) => step.stage === rest[0].stage && !step.loose) : rest;
  const asking = next.filter((step) => step.asks === 'yes');
  const certain = ordered ? asking.length > 0 : asking.length === next.length;
  const later = rest.some((step) => step.asks !== 'no' && !asking.includes(step));
  if (!certain || shared || tied) return 'maybe';
  if (active === 0) return ordered || next.length === 1 ? asking[0] : { text: '' };
  if (ordered && active < asking.length && rest.every((step) => next.includes(step))) return { text: '' };
  return active >= asking.length && !later && !asking.some((step) => step.repeats) ? 'no' : 'maybe';
}

/**
 * Do open calls still wait for the user? `tools` are the open calls outside scripts that need it.
 * Returns the command to name when one certainly waits, or `unknown` when it cannot be told.
 */
export function judgeApprovals(tools, ledger, answered = new Map()) {
  // A plain call is answered under its own id, so another command's answer never applies to it.
  const direct = tools.find((tool) => !answered.has(tool.id));
  if (direct) return { waiting: direct.label };

  const running = new Map();
  const shared = new Set();
  for (const [id, ts] of answered) {
    if (!id.startsWith('exec-') || ledger.ended.has(id)) continue;
    // An answer names its command, not the script. Log times are whole seconds.
    const owners = ledger.scripts.filter((script) => script.startedAt && ts >= Math.floor(script.startedAt / 1000) &&
      (script.live || !script.closedAt || ts <= script.closedAt / 1000) &&
      unended(script).some((step) => step.asks !== 'no'));
    if (owners.length === 1) running.set(owners[0], (running.get(owners[0]) || 0) + 1);
    else for (const script of owners) shared.add(script);
  }
  let unknown = false;
  for (const script of ledger.scripts.filter(mayStillAsk)) {
    const tied = [...ledger.ties].some((command) => script.steps.some((step) => fits(step, command)));
    const state = judgeScript(script, running.get(script) || 0, shared.has(script), tied);
    if (state === 'maybe') unknown = true;
    else if (state !== 'no') return { waiting: state.text || script.name };
  }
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
