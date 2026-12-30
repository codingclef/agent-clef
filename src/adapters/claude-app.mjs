import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cachedByFile } from './utils.mjs';

/** Where the Claude desktop app keeps one record per session. It is only read, and only exists with the app. */
export const CLAUDE_APP_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');

function readRecord(file) {
  try {
    const { cliSessionId, isArchived, archiveSetAtMs } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { id: typeof cliSessionId === 'string' ? cliSessionId : '', archived: isArchived === true,
      at: Number.isFinite(archiveSetAtMs) ? archiveSetAtMs : fs.statSync(file).mtimeMs };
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
 * Sessions archived in the desktop app: session ID -> when. What cannot be read keeps its last known
 * state, and without one it counts as not archived, so that no session disappears because of it.
 * `onError` gets the code of what could not be read. Without the app there is nothing to report.
 */
export function archivedInApp(dir = CLAUDE_APP_DIR, onError = () => {}) {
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
  return archived;
}
