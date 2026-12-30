import { createHash, randomUUID } from 'node:crypto';
import { mutateStore } from './store.mjs';

const resultKey = (task, at) => createHash('sha256').update(JSON.stringify([
  task.id, at, task.actionHighlight, task.fullSummary || task.summary,
])).digest('hex');

// Unlike the single-session acknowledgement, a bulk action must never cover
// another outcome recorded at the same time (some sources use whole seconds).
export function markResults(tasks, store) {
  for (const task of tasks) {
    if (task.sourceUnavailable) continue;
    if (task.workers) markResults(task.workers, store);
    if (task.status !== 'attention' || task.actionType !== 'review' || task.statusOverride ||
        task.liveRun?.approval || task.liveRun?.status === 'running' || task.readFailed ||
        !Number.isFinite(task.updatedAt) || task.updatedAt <= 0) continue;
    // The time of a file can change without a new result, that of its last record cannot.
    // Unless a run from here has set another time, the result is the one in the record.
    const recorded = task[Symbol.for('clef.recorded')];
    const key = resultKey(task, recorded?.shownAs === task.updatedAt ? recorded.at : task.updatedAt);
    const seen = store.taskMeta[task.id]?.reviewAck?.key;
    // Earlier versions stored the key with the time that is shown.
    if (seen && (seen === key || seen === resultKey(task, task.updatedAt))) task.status = 'done';
    else task.reviewKey = key;
  }
}

// Only traverse the active family named by the button, which can be a branch of a larger one when
// the Epic view shows a child in its own Epic. Internal workers have
// no independent controls, so they live inside their owner's snapshot.
export function familyMembers(tasks, rootId) {
  const children = new Map();
  const active = tasks.filter(t => !t.archived && !t.sourceUnavailable);
  const root = active.find(t => t.id === rootId);
  if (!root) return [];
  for (const task of active) {
    if (!task.parentId || task.agent !== root.agent) continue;
    if (!children.has(task.parentId)) children.set(task.parentId, []);
    children.get(task.parentId).push(task);
  }
  // A set, so that damaged records which name each other as parent do not go round forever.
  const result = new Set([root]);
  for (const member of result) {
    for (const child of [...(children.get(member.id) || []), ...(member.workers || [])]) result.add(child);
  }
  return [...result];
}

export function acknowledgeResults(tasks, { rootId, keys } = {}) {
  if (!Array.isArray(keys) || !keys.length || typeof rootId !== 'string') {
    throw Object.assign(new Error('Invalid result selection'), { statusCode: 400 });
  }
  const requested = new Set(keys);
  const members = familyMembers(tasks, rootId);
  const batch = randomUUID();
  return mutateStore(store => {
    let count = 0;
    for (const task of members) {
      if (!task.reviewKey || !requested.has(task.reviewKey)) continue;
      const meta = store.taskMeta[task.id] ??= {};
      if (meta.reviewAck?.key === task.reviewKey || meta.statusOverride || meta.archived) continue;
      meta.reviewAck = { key: task.reviewKey, batch };
      count++;
    }
    return { batch, count };
  });
}

export function undoResults(batch) {
  if (typeof batch !== 'string' || !batch) throw Object.assign(new Error('Invalid batch'), { statusCode: 400 });
  return mutateStore(store => {
    let count = 0;
    for (const meta of Object.values(store.taskMeta)) {
      if (meta?.reviewAck?.batch !== batch) continue;
      delete meta.reviewAck;
      count++;
    }
    return { count };
  });
}
