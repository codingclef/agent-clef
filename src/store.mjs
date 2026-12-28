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
  const fd = fs.openSync(tmpPath, 'w');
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
  ensureStoreFile();
  let raw;
  try {
    raw = fs.readFileSync(STORE_PATH, 'utf8');
  } catch {
    throw new Error('store.json을 읽을 수 없어 변경을 중단했습니다.');
  }
  let parsed = parseStore(raw);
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

export function saveStore(store) {
  ensureStoreFile();
  const text = JSON.stringify(store, null, 2);
  writeAtomic(STORE_PATH, text);
  writeBackup(text);
}

export function createEpic({ name, color = '#6366f1', description = '' }) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('Epic name is required');
  const store = loadStore();
  const epic = {
    id: `epic_${crypto.randomBytes(4).toString('hex')}`,
    name: trimmed,
    color,
    description: String(description || '').trim(),
    createdAt: new Date().toISOString(),
  };
  store.epics.push(epic);
  saveStore(store);
  return epic;
}

export function deleteEpic(epicId) {
  const store = loadStore();
  store.epics = store.epics.filter((e) => e.id !== epicId);
  for (const key of Object.keys(store.taskMeta)) {
    if (store.taskMeta[key]?.epicId === epicId) {
      store.taskMeta[key].epicId = null;
    }
  }
  saveStore(store);
  return true;
}

export function bindLocalTask(taskId, patch) {
  return writeMeta(taskId, patch, true);
}

export function updateTaskMeta(taskId, patch) {
  return writeMeta(taskId, patch, false);
}

function writeMeta(taskId, patch, local) {
  const store = loadStore();
  const prev = store.taskMeta[taskId] || {};
  const next = { ...prev };
  if ('statusOverride' in patch || 'acknowledgedAt' in patch) delete next.reviewAck;
  if (local) next.origin = 'agent-clef';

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
  next.updatedAt = new Date().toISOString();

  store.taskMeta[taskId] = next;
  saveStore(store);
  return next;
}

export function updateSettings(patch) {
  const store = loadStore();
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
  saveStore(store);
  return store.settings;
}
