import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
