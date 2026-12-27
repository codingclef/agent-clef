import { fetchCodexTasks } from './codex.mjs';
import { fetchClaudeTasks } from './claude.mjs';
import { fetchAntigravityTasks } from './antigravity.mjs';

const lastGood = new Map(); // agent -> { at, tasks }

// One source must not take the others down, and a failed read must not make its cards vanish.
async function collect(agent, fetchTasks, options) {
  let result;
  try {
    result = await fetchTasks(options);
  } catch (err) {
    result = { available: false, state: 'error', reasonCode: 'db', reason: err.message, tasks: [] };
  }
  if (result.state === 'error') {
    const good = lastGood.get(agent);
    return { ...result, tasks: good?.tasks || [], lastReadAt: good?.at || null };
  }
  lastGood.set(agent, { at: Date.now(), tasks: result.tasks });
  return result;
}

function describeAdapter(a) {
  return {
    available: a.available, count: a.tasks.length, source: a.source || a.reason,
    state: a.state, reasonCode: a.reasonCode || null, reason: a.reason || '',
    lastReadAt: a.lastReadAt || null, unreadable: a.unreadable || 0,
    readFailed: a.readFailed || 0, readError: a.readError || '', version: a.version || '',
  };
}

export async function collectAllTasks(store) {
  const lookbackDays = store.settings?.lookbackDays || 14;

  const [codex, claude, antigravity] = await Promise.all([
    collect('Codex', fetchCodexTasks, { lookbackDays }),
    collect('Claude', fetchClaudeTasks, { lookbackDays }),
    collect('Gemini', fetchAntigravityTasks, { lookbackDays }),
  ]);

  const rawTasks = [...codex.tasks, ...claude.tasks, ...antigravity.tasks];

  const merged = rawTasks.map(task => applyTaskMeta(task, store));

  // Sort by most recently updated first
  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return {
    tasks: merged,
    adapters: {
      Codex: describeAdapter(codex),
      Claude: describeAdapter(claude),
      Gemini: describeAdapter(antigravity),
    },
  };
}

export function applyTaskMeta(task, store) {
  const meta = store.taskMeta?.[task.id] || {};
  const acknowledgedAt = typeof meta.acknowledgedAt === 'number' ? meta.acknowledgedAt : null;
  const rawOverride = meta.statusOverride === 'blocked' ? 'attention' : meta.statusOverride || null;
  const isAcknowledged =
    !rawOverride &&
    acknowledgedAt != null &&
    (task.status === 'attention' || task.status === 'waiting') &&
    (task.updatedAt || 0) <= acknowledgedAt;

  const effectiveStatus = rawOverride || (isAcknowledged ? 'done' : task.status);
  const effectiveActionType =
    meta.statusOverride === 'blocked'
      ? 'blocked'
      : effectiveStatus === 'waiting'
        ? 'waiting'
        : task.actionType;
  const archived = 'archived' in meta ? Boolean(meta.archived) : Boolean(task.sourceArchived);

  return {
    ...task,
    title: meta.customTitle || task.title,
    originalTitle: task.title,
    customTitle: meta.customTitle || null,
    status: effectiveStatus,
    actionType: effectiveActionType,
    statusOverride: rawOverride,
    statusBasis: rawOverride ? null : task.statusBasis || null,
    acknowledgedAt,
    epicId: meta.epicId || null,
    archived,
    note: meta.note || '',
  };
}
