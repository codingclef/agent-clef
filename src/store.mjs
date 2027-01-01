import { withFileLock } from './schedule-store.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const BACKUP_PATH = `${STORE_PATH}.bak`;

const DEFAULT_STORE = {
  epics: [],
  taskMeta: {},
  settings: {
    notifyMacOS: true,
    lookbackDays: Number(process.env.AGENTCLEF_LOOKBACK_DAYS || 14),
  },
};

function ensureStoreFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (fs.existsSync(STORE_PATH)) return;
  const backup = readBackup();
  const restored = backup == null ? null : parseStore(backup);
  if (backup != null && !restored) fs.copyFileSync(BACKUP_PATH, `${BACKUP_PATH}.corrupt-${Date.now()}`);
  writeAtomic(STORE_PATH, restored ? backup : JSON.stringify(DEFAULT_STORE, null, 2));
  if (restored) console.error('[store] store.json이 없어 백업에서 복구했습니다.');
}

function readBackup() {
  try {
    return fs.readFileSync(BACKUP_PATH, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

function writeAtomic(target, text) {
  const tmpPath = `${target}.${process.pid}.tmp`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, target);
}

// The backup is best effort: failing to write it must not fail the user's change.
function writeBackup(text) {
  try {
    writeAtomic(BACKUP_PATH, text);
  } catch (err) {
    console.error(`[store] 백업을 저장하지 못했습니다: ${err.message}`);
  }
}

// Returns null only for damaged content. Read failures (e.g. permissions) still throw.
function parseStore(raw) {
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  try {
    const parsed = JSON.parse(raw);
    if (!isObject(parsed)) return null;
    if (parsed.epics != null && !Array.isArray(parsed.epics)) return null;
    if (parsed.taskMeta != null && !isObject(parsed.taskMeta)) return null;
    if (parsed.settings != null && !isObject(parsed.settings)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function recoverStore() {
  const backup = readBackup();
  const stamp = `corrupt-${Date.now()}`;
  const keptPath = `${STORE_PATH}.${stamp}`;
  const restored = backup == null ? null : parseStore(backup);

  // Keep the damaged originals before overwriting anything; a failure here aborts recovery.
  fs.copyFileSync(STORE_PATH, keptPath);
  if (backup != null && !restored) fs.copyFileSync(BACKUP_PATH, `${BACKUP_PATH}.${stamp}`);

  const next = restored || structuredClone(DEFAULT_STORE);
  const text = JSON.stringify(next, null, 2);
  writeAtomic(STORE_PATH, text);
  if (!restored) writeBackup(text);
  console.error(`[store] store.json이 손상되어 ${restored ? '백업에서 복구' : '초기 상태로 시작'}했습니다. 손상된 원본: ${keptPath}`);
  return next;
}

export function loadStore() {
  // Creating or restoring the file writes it, so another server must not be saving meanwhile.
  return readStore(true) || withStoreLock(() => readStore());
}

/** With `readOnly`, returns null instead of creating or restoring the file. */
function readStore(readOnly = false) {
  if (readOnly && !fs.existsSync(STORE_PATH)) return null;
  ensureStoreFile();
  let raw;
  try {
    raw = fs.readFileSync(STORE_PATH, 'utf8');
  } catch {
    throw new Error('store.json을 읽을 수 없어 변경을 중단했습니다.');
  }
  let parsed = parseStore(raw);
  if (!parsed && readOnly) return null;
  if (!parsed) parsed = recoverStore();
  else if (!fs.existsSync(BACKUP_PATH)) writeBackup(raw);
  return {
    epics: parsed.epics || [],
    taskMeta: parsed.taskMeta || {},
    settings: {
      ...DEFAULT_STORE.settings,
      ...(parsed.settings || {}),
    },
  };
}

function saveStore(store) {
  ensureStoreFile();
  const text = JSON.stringify(store, null, 2);
  writeAtomic(STORE_PATH, text);
  writeBackup(text);
}

export function createEpic({ name, color = '#6366f1', description = '' }) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('Epic name is required');
  return mutateStore(store => {
    const epic = {
      id: `epic_${crypto.randomBytes(4).toString('hex')}`,
      name: trimmed,
      color,
      description: String(description || '').trim(),
      createdAt: new Date().toISOString(),
    };
    store.epics.push(epic);
    return epic;
  });
}

export function deleteEpic(epicId) {
  return mutateStore(store => {
    store.epics = store.epics.filter((e) => e.id !== epicId);
    for (const key of Object.keys(store.taskMeta)) {
      if (store.taskMeta[key]?.epicId === epicId) {
        store.taskMeta[key].epicId = null;
      }
    }
    return true;
  });
}

export function bindLocalTask(taskId, patch) {
  return writeMeta(taskId, patch, true);
}

export function markAgy(taskId, changes) {
  mutateStore(store => {
    const meta = store.taskMeta[taskId];
    if (!taskId.startsWith('agy:') || !meta?.agy || meta.origin !== 'agent-clef') {
      throw new Error('등록되지 않은 Antigravity CLI 세션입니다.');
    }
    Object.assign(meta.agy, changes);
  });
}

export function updateTaskMeta(taskId, patch) {
  return writeMeta(taskId, patch, false);
}

/** A new run settles what the user had decided about the last one, and a refusal that ended it. */
export function markStarted(taskId) {
  return writeMeta(taskId, { acknowledgedAt: null, statusOverride: null }, false, null);
}

/** Keeps when a refusal ended the last run, so that a restart does not forget it. */
export function markDeclined(taskId, declinedAt) {
  return writeMeta(taskId, {}, false, declinedAt);
}

/** Keeps which run the user stopped when the recovery record itself could not be written. */
export function markStopped(taskId, stoppedRun) {
  return mutateStore((store) => { store.taskMeta[taskId] = { ...store.taskMeta[taskId], stoppedRun }; });
}

/** The user put a card without a record away, with every message that waited for it until then. Null: not, or no more. */
export function putAway(taskId, putAwayAt = Date.now()) {
  mutateStore((store) => { store.taskMeta[taskId] = { ...store.taskMeta[taskId], putAwayAt }; });
}

const KEPT_SENDS = 20;
/** The latest messages that arrived, by the ID the page gave them: a page that missed the answer can still tell. */
export const sentIn = (meta) => (Array.isArray(meta?.sent) ? meta.sent.filter((id) => typeof id === 'string') : []);
export const withSent = (meta, sendId) => [...sentIn(meta).filter((id) => id !== sendId), sendId].slice(-KEPT_SENDS);
export function markSent(taskId, sendId) {
  mutateStore((store) => { store.taskMeta[taskId] = { ...store.taskMeta[taskId], sent: withSent(store.taskMeta[taskId], sendId) }; });
}

function writeMeta(taskId, patch, local, declinedAt) {
  return mutateStore(store => {
    const prev = store.taskMeta[taskId] || {};
    const next = { ...prev };
    if ('statusOverride' in patch || 'acknowledgedAt' in patch) delete next.reviewAck;
    if (local) next.origin = 'agent-clef';
    if (local && patch.scheduleRunId) next.scheduleRunId = patch.scheduleRunId;
    if (local && taskId.startsWith('agy:') && patch.agy) next.agy = patch.agy;
    if (local && patch.handoffFrom) next.handoffFrom = patch.handoffFrom;

    if ('epicId' in patch) {
      next.epicId = patch.epicId || null;
    }
    if ('archived' in patch) {
      next.archived = Boolean(patch.archived);
    }
    if ('statusOverride' in patch) {
      next.statusOverride = patch.statusOverride || null;
    }
    if ('acknowledgedAt' in patch) {
      next.acknowledgedAt = typeof patch.acknowledgedAt === 'number' ? patch.acknowledgedAt : null;
    }
    if ('customTitle' in patch) {
      const t = String(patch.customTitle || '').trim().slice(0, 120);
      next.customTitle = t || null;
    }
    if ('note' in patch) {
      next.note = String(patch.note || '').slice(0, 1000);
    }
    if (declinedAt === null) delete next.declinedAt;
    else if (declinedAt) next.declinedAt = declinedAt;
    next.updatedAt = new Date().toISOString();

    store.taskMeta[taskId] = next;
    return next;
  });
}

export function updateSettings(patch) {
  return mutateStore(store => {
    const next = {
      ...store.settings,
      ...patch,
    };
    if ('lookbackDays' in patch) {
      const given = patch.lookbackDays;
      const parsed = typeof given === 'number' || (typeof given === 'string' && given.trim())
        ? Math.round(Number(given)) : NaN;
      const kept = Number(store.settings.lookbackDays) || DEFAULT_STORE.settings.lookbackDays;
      next.lookbackDays = Number.isFinite(parsed) ? Math.max(1, Math.min(365, parsed)) : kept;
    }
    store.settings = next;
    return store.settings;
  });
}

function withStoreLock(operation) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return withFileLock(`${STORE_PATH}.lock`, operation);
}

/** Every change goes through here: reads and saves under one lock, so parallel changes are kept. */
export function mutateStore(operation) {
  return withStoreLock(() => {
    const store = readStore();
    const result = operation(store);
    saveStore(store);
    return result;
  });
}
