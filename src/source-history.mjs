import fs from 'node:fs';
import path from 'node:path';
import { applyTaskMeta } from './adapters/index.mjs';
import { markResults } from './review-batch.mjs';
import { mutateStore } from './store.mjs';

const pending = new Map();
const transcript = Symbol.for('clef.transcript');
const fields = ['id', 'rawId', 'agent', 'source', 'formerIds', 'parentId', 'repo', 'branch', 'cwd',
  'createdAt', 'updatedAt', 'status', 'actionType', 'sourceArchived'];

// A replacement database or a different installation/account says nothing about
// what happened to the old session. Cache only within this collection.
function identity(file, cache) {
  if (!cache.has(file)) {
    const stat = fs.statSync(file);
    cache.set(file, [file, stat.dev, stat.ino, stat.birthtimeMs].join(':'));
  }
  return cache.get(file);
}

// Keep the card, never the transcript. Local names and status overrides remain
// independently editable, even after the last log has gone.
function snapshot(task, original, store) {
  const card = Object.fromEntries(fields.filter(k => task[k] !== undefined).map(k => [k, task[k]]));
  card.title = task.source === 'agy' ? 'Antigravity CLI' : task.originalTitle ?? task.title;
  if (task.statusOverride || task.acknowledgedAt != null) {
    card.status = original.status;
    card.actionType = original.actionType;
  }
  if (store.taskMeta[task.id]?.reviewAck) {
    const copy = { ...task, ...card, workers: undefined };
    markResults([copy], store);
    card.status = copy.status;
  }
  return card;
}

// Missing from the visible list is never evidence. Require a successful read of
// the same full inventory that once contained this particular session.
function observe(index, previous, task, rawId, cache) {
  if (index && index.ids.has(rawId)) return 'present';
  if (previous && !task?.readFailed && task?.updatedAt > previous.card.updatedAt) return 'resumed';
  // Activity can outlive the session in the CLI cache. Wait for a fresh
  // observation without dropping the last known source or reviving a missing card.
  if (previous && (index?.isLive?.(rawId) || task?.[Symbol.for('clef.liveHook')])) {
    return task ? 'retained' : 'unknown';
  }
  if (!index) return 'unknown';
  try {
    if (!previous) return 'unknown';
    if (index.retained?.has(rawId)) return 'retained';
    const owner = identity(index.dbPath || path.dirname(previous.file), cache);
    if (owner !== previous.owner || task?.readFailed) return 'unknown';
    if (previous.conversations && previous.conversations !== identity(index.conversations, cache)) return 'unknown';
    if (previous.file && fs.statSync(previous.file, { throwIfNoEntry: false })) return 'unknown';
    return 'missing';
  } catch { return 'unknown'; }
}

export function validRecord(record, id) {
  const card = record?.card;
  return typeof record?.owner === 'string' && card?.id === id && Number.isFinite(card.updatedAt) &&
    typeof card.title === 'string' && typeof card.agent === 'string' && typeof card.status === 'string' &&
    (!card.formerIds || Array.isArray(card.formerIds)) && (!record.file || typeof record.file === 'string');
}

export function reconcileSources(tasks, inventories, store, {
  originals, now = Date.now(), persist = true, save = mutateStore, keepIds = new Set(),
} = {}) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const former = new Set(tasks.flatMap(task => task.formerIds || []));
  const cache = new Map();
  const changes = [];
  const ids = new Set([...byId.keys(), ...Object.keys(store.taskMeta).filter(id => store.taskMeta[id]?.sourceRecord)]);
  for (const id of ids) {
    const task = byId.get(id);
    const previous = store.taskMeta[id]?.sourceRecord;
    if (previous && !validRecord(previous, id)) continue;
    const prefix = id.split(':')[0];
    const index = inventories[prefix];
    const rawId = id.slice(prefix.length + 1);
    if (task?.liveRun?.status === 'running' || former.has(id)) {
      pending.delete(id);
      if (previous && former.has(id)) changes.push([id, previous, null]);
      continue;
    }
    const state = observe(index, previous, task, rawId, cache);
    if (state !== 'missing') pending.delete(id);
    let record = previous;
    if (state === 'present' && task?.[transcript] && !task.readFailed) {
      const file = index.files?.get(rawId);
      try {
        const owner = identity(index.dbPath || path.dirname(file), cache);
        const conversations = index.conversations ? identity(index.conversations, cache) : previous?.conversations;
        record = { owner, ...(file && { file }), ...(conversations && { conversations }),
          card: snapshot(task, originals?.get(id) || task, store) };
      } catch { continue; }
    } else if (state === 'resumed') {
      record = null; // No further inference until this ID is listed again.
    } else if ((state === 'present' || state === 'retained') && previous?.deleted) {
      record = { ...previous, deleted: false };
    } else if (state === 'missing' && !previous.deleted) {
      // Apps can replace a record in several writes. Require two healthy reads.
      if (!pending.has(id)) pending.set(id, now);
      if (now - pending.get(id) >= 10000) {
        record = { ...previous, deleted: true };
        pending.delete(id);
      }
    }
    if (record !== previous && JSON.stringify(record) !== JSON.stringify(previous)) changes.push([id, previous, record]);
    if (!record || (!record.deleted && state !== 'missing')) continue;
    if (!task && !keepIds.has(id) && record.card.updatedAt < now - store.settings.lookbackDays * 86400000) continue;
    const card = applyTaskMeta({ logs: [], recentTurns: [], prLinks: [], summary: '', ...task, ...record.card }, store);
    // A previous Claude ID can become a separate session again when its app
    // record disappears. Never redirect that card's edits to this archive.
    if (card.formerIds) card.formerIds = card.formerIds.filter(old => !byId.has(old) && !former.has(old));
    card.sourceUnavailable = true;
    if (record.deleted) {
      card.sourceDeleted = true;
      card.archived = true;
      card.turnActive = false;
      card.externalActive = false;
    }
    if (task) Object.assign(task, card);
    else tasks.push(card);
  }
  if (!changes.length || !persist || store.settings.readOnly) return;
  try {
    save(current => {
      for (const [id, before, record] of changes) {
        const meta = current.taskMeta[id] ||= {};
        if (JSON.stringify(meta.sourceRecord) !== JSON.stringify(before)) continue;
        if (record) meta.sourceRecord = record;
        else delete meta.sourceRecord;
      }
    });
  } catch (err) { console.error('[source-history]', err.message); }
}
