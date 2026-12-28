import { fetchCodexTasks, readCodexConversation } from './codex.mjs';
import { fetchClaudeTasks, readClaudeConversation } from './claude.mjs';
import { fetchAntigravityTasks, readAntigravityConversation } from './antigravity.mjs';
import { fullTurn } from './utils.mjs';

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

/** Tasks as their sources report them. Add the user's own data with applyTaskMeta. */
export async function collectAllTasks({ lookbackDays = 14 } = {}) {
  const [codex, claude, antigravity] = await Promise.all([
    collect('Codex', fetchCodexTasks, { lookbackDays }),
    collect('Claude', fetchClaudeTasks, { lookbackDays }),
    collect('Gemini', fetchAntigravityTasks, { lookbackDays }),
  ]);

  return {
    tasks: [...codex.tasks, ...claude.tasks, ...antigravity.tasks],
    adapters: {
      Codex: describeAdapter(codex),
      Claude: describeAdapter(claude),
      Gemini: describeAdapter(antigravity),
    },
  };
}

const readers = { Codex: readCodexConversation, Claude: readClaudeConversation, Gemini: readAntigravityConversation };

/** Recent messages of a collected task in full: { turns, failed, partial }. */
export function readConversation(task) {
  const file = task[Symbol.for('clef.transcript')];
  const read = file ? readers[task.agent](file) : { turns: [], failed: null };
  if (read.failed || read.turns.length) return read;
  // A session that has just started, or a scheduled one no longer listed, is known only by its run.
  const run = task.liveRun;
  const turns = run ? [fullTurn('user', run.prompt, run.startedAt), fullTurn('assistant', run.lastMessage, run.endedAt)] : [];
  return { turns: turns.filter(Boolean), failed: null };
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
    ...(task.workers && { workers: task.workers.map(worker => applyTaskMeta(worker, store)) }),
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
