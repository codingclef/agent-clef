import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cachedByFile } from './utils.mjs';

/** Where the Claude desktop app keeps one record per session. It is only read, and only exists with the app. */
export const CLAUDE_APP_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');

function readRecord(file) {
  try {
    const { cliSessionId, isArchived, archiveSetAtMs, priorCliSessionIds, priorCliSessionLeftAt, rewindEdges } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { file, id: typeof cliSessionId === 'string' ? cliSessionId : '', archived: isArchived === true,
      at: Number.isFinite(archiveSetAtMs) ? archiveSetAtMs : fs.statSync(file).mtimeMs,
      former: Array.isArray(priorCliSessionIds) ? priorCliSessionIds.filter((id) => id && typeof id === 'string') : [],
      leftAt: Object.fromEntries(Object.entries(priorCliSessionLeftAt || {}).filter(([, at]) => Number.isFinite(at))),
      edits: (Array.isArray(rewindEdges) ? rewindEdges : []).filter((edit) => edit?.parent && edit.child) };
  } catch (err) {
    return { failed: err.code || 'format' };
  }
}

const lastRead = new Map(); // folder -> what it held, for when it cannot be read for a moment

/** What `pick` makes of each entry of a folder. Other folders do not suffer from one that cannot be read. */
function entries(dir, pick, onError) {
  let list = [];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true }).flatMap(pick);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      onError(err.code || err.message);
      return lastRead.get(dir) || [];
    }
  }
  lastRead.set(dir, list);
  return list;
}

const subfolders = (dir, onError) => entries(dir, (entry) => (entry.isDirectory() ? [path.join(dir, entry.name)] : []), onError);

/**
 * What the desktop app knows about sessions. `archived`: session ID -> when. `renamed`: the sessions that
 * have gone on under another ID, each as { ids, leftAt, keptUntil }, the current ID last.
 * `keptUntil`: old ID -> the last record kept of it, when a message after that was edited and sent again. What cannot be read keeps
 * its last known state, and without one nothing is archived or renamed, so that no session disappears.
 * `onError` gets the code of what could not be read. Without the app there is nothing to report.
 */
export function readClaudeApp(dir = CLAUDE_APP_DIR, onError = () => {}) {
  // <account>/<organization>/local_<id>.json
  const records = subfolders(dir, onError).flatMap((account) => subfolders(account, onError)).flatMap((folder) =>
    entries(folder, (entry) => (/^local_.+\.json$/.test(entry.name)
      ? [cachedByFile(path.join(folder, entry.name), readRecord)] : []), onError));
  // A record that is just being written, or was just deleted, is no trouble.
  for (const { failed } of records) if (failed && failed !== 'format' && failed !== 'ENOENT') onError(failed);
  const archived = new Map();
  for (const { id, archived: isArchived, at } of records) {
    if (id && isArchived) archived.set(id, Math.max(at, archived.get(id) ?? 0));
  }
  // Two accounts can list the same session. It is put away only when both have done so.
  for (const { id, archived: isArchived } of records) if (id && !isArchived) archived.delete(id);
  const renamed = records.filter(({ id, former }) => id && former.length)
    .map(({ id, former, leftAt, edits }) => {
      const ids = [...former.filter((other) => other !== id), id];
      // The latest entry counts. Without a string the ID has changed and nothing was edited.
      return { ids, leftAt, keptUntil: Object.fromEntries(edits.filter((edit) => ids.includes(edit.child)).map((edit) => [edit.parent, typeof edit.forkPoint === 'string' ? edit.forkPoint : ''])) };
    });
  // Only a previously identified desktop record can establish removal. An unreadable
  // record might contain the same session under a different filename.
  const files = new Map();
  for (const { id, file } of records) if (id && file) files.set(id, file);
  const inventory = records.some(r => r.failed || !r.id) ? null : {
    files, ids: new Set(files.keys()), retained: new Set(renamed.flatMap(r => r.ids)),
  };
  return { archived, renamed, inventory };
}
