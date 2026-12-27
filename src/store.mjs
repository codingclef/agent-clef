import { withFileLock } from './schedule-store.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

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
  if (!fs.existsSync(STORE_PATH)) {
    try { fs.writeFileSync(STORE_PATH, JSON.stringify(DEFAULT_STORE, null, 2), {flag:'wx',mode:0o600}); }
    catch (e) { if(e.code!=='EEXIST') throw e; }
  }
}

export function loadStore() {
  ensureStoreFile();
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      epics: Array.isArray(parsed.epics) ? parsed.epics : [],
      taskMeta: parsed.taskMeta && typeof parsed.taskMeta === 'object' ? parsed.taskMeta : {},
      settings: {
        ...DEFAULT_STORE.settings,
        ...(parsed.settings || {}),
      },
    };
  } catch {
    throw new Error('store.json을 읽을 수 없어 변경을 중단했습니다.');
  }
}

export function saveStore(store) {
  ensureStoreFile();
  const tmpPath = `${STORE_PATH}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), {flag:'wx',mode:0o600});
  fs.renameSync(tmpPath, STORE_PATH);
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

export function updateTaskMeta(taskId, patch) {
  return writeMeta(taskId, patch, false);
}

function writeMeta(taskId, patch, local) {
  return mutateStore(store => {
    const prev = store.taskMeta[taskId] || {};
    const next = { ...prev };
    if (local) next.origin = 'agent-clef';
    if (local && patch.scheduleRunId) next.scheduleRunId = patch.scheduleRunId;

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
      const parsed = Math.round(Number(patch.lookbackDays));
      if (Number.isFinite(parsed)) {
        next.lookbackDays = Math.max(1, Math.min(365, parsed));
      }
    }
    store.settings = next;
    return store.settings;
  });
}


function mutateStore(operation) {
  ensureStoreFile();
  return withFileLock(STORE_PATH+'.lock',()=>{
    const store=loadStore();
    const result=operation(store);
    saveStore(store);
    return result;
  });
}
