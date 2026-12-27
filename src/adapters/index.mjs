import os from 'node:os';
import path from 'node:path';
import { validAgyId, detectAgy } from '../agy.mjs';
import { fetchCodexTasks } from './codex.mjs';
import { fetchClaudeTasks } from './claude.mjs';
import { fetchAntigravityTasks } from './antigravity.mjs';

// Allow for the CLI flushing its own transcript just after the prompt completes.
export function newerAgyTranscript(updatedAt, runTime) {
  return updatedAt > runTime + 3000;
}

// Keep the legacy Gemini filter, but never infer control rights from a badge or a file.
export function mergeAgyTasks(store, records, days, now = Date.now()) {
  const tasks = new Map();
  for (const record of records) {
    if (!validAgyId(record.rawId)) continue;
    const id = 'agy:' + record.rawId;
    tasks.set(id, { ...record, id, source:'agy-external' });
  }
  for (const [id, meta] of Object.entries(store.taskMeta || {})) {
    if (!id.startsWith('agy:') || !validAgyId(id.slice(4)) || meta?.origin !== 'agent-clef' || !meta.agy) continue;
    const a = meta.agy;
    const record = tasks.get(id);
    const updatedAt = Math.max(record?.updatedAt || 0, a.time);
    if (!a.handed && a.state !== 'running' && now - updatedAt > days * 86400000) continue;
    const newer = record && newerAgyTranscript(record.updatedAt, a.time);
    const failed = a.state === 'running' || a.state === 'error';
    const localMessage = a.state === 'running' ? '결과 미확인 · 이전 실행을 확인해 주세요.' :
      a.state === 'error' ? 'Antigravity CLI 실행 오류' :
      a.state === 'stopped' ? '중단됨' : null;
    const useLocalMessage = !newer && localMessage != null;
    const summary = useLocalMessage ? localMessage : record?.summary || 'Antigravity CLI';
    tasks.set(id, {
      ...record, id, rawId:id.slice(4), source:'agy', handed:!!a.handed,
      agent:'Gemini', title:meta.customTitle || 'Antigravity CLI', cwd:a.cwd, repo:a.repo, branch:a.branch,
      createdAt:a.createdAt, updatedAt, summary, fullSummary:useLocalMessage ? summary : record?.fullSummary || summary,
      status: newer ? record.status : a.state === 'stopped' ? 'done' : 'attention',
      actionType: newer ? record.actionType : failed ? 'blocked' : a.state === 'stopped' ? null : record?.actionType || 'review',
      actionHighlight: useLocalMessage ? summary : record?.actionHighlight || summary,
      logs:record?.logs || [], recentTurns:record?.recentTurns || [], prLinks:record?.prLinks || [],
    });
  }
  return [...tasks.values()];
}

export async function collectAllTasks(store) {
  const lookbackDays = store.settings?.lookbackDays || 14;

  const [codex, claude, antigravity, cli, agy] = await Promise.all([
    fetchCodexTasks({ lookbackDays }),
    fetchClaudeTasks({ lookbackDays }),
    fetchAntigravityTasks({ lookbackDays }),
    fetchAntigravityTasks({ lookbackDays, homeDir:path.join(os.homedir(), '.gemini','antigravity-cli') }),
    detectAgy(),
  ]);

  const cliTasks = mergeAgyTasks(store, cli.tasks, lookbackDays);
  const rawTasks = [...codex.tasks, ...claude.tasks, ...antigravity.tasks, ...cliTasks];

  const merged = rawTasks.map(task => applyTaskMeta(task, store));

  // Sort by most recently updated first
  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return {
    tasks: merged,
    adapters: {
      Codex: { available: codex.available, count: codex.tasks.length, source: codex.source || codex.reason },
      Claude: { available: claude.available, count: claude.tasks.length, source: claude.source || claude.reason },
      Gemini: {
        available: antigravity.available || !!agy.file || !!cliTasks.length,
        count: antigravity.tasks.length + cliTasks.length,
        source: antigravity.source || (cliTasks.length || agy.file ? 'Antigravity CLI' : antigravity.reason),
        cli: { available:!!agy.file, version:agy.version, reason:agy.reason, terminal:process.platform === 'darwin' },
      },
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
