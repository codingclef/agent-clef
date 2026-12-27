import { fetchCodexTasks } from './codex.mjs';
import { fetchClaudeTasks } from './claude.mjs';
import { fetchAntigravityTasks } from './antigravity.mjs';

export async function collectAllTasks(store) {
  const lookbackDays = store.settings?.lookbackDays || 14;

  const [codex, claude, antigravity] = await Promise.all([
    fetchCodexTasks({ lookbackDays }),
    fetchClaudeTasks({ lookbackDays }),
    fetchAntigravityTasks({ lookbackDays }),
  ]);

  const rawTasks = [...codex.tasks, ...claude.tasks, ...antigravity.tasks];

  const merged = rawTasks.map(task => applyTaskMeta(task, store));

  // Sort by most recently updated first
  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return {
    tasks: merged,
    adapters: {
      Codex: { available: codex.available, count: codex.tasks.length, source: codex.source || codex.reason },
      Claude: { available: claude.available, count: claude.tasks.length, source: claude.source || claude.reason },
      Gemini: { available: antigravity.available, count: antigravity.tasks.length, source: antigravity.source || antigravity.reason },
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
    acknowledgedAt,
    epicId: meta.epicId || null,
    archived,
    note: meta.note || '',
  };
}
