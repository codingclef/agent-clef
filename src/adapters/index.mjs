import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validAgyId, detectAgy } from '../agy.mjs';
import { ANTIGRAVITY_HOME, DAY_MS, DECLINED_TEXT, dbStamp, fullTurn, writtenAt } from './utils.mjs';
import { CODEX_HOME, codexRollouts, fetchCodexTasks, findLatestStateDb, readCodexConversation } from './codex.mjs';
import { CLAUDE_HOME, collectJsonlFiles, fetchClaudeTasks, readClaudeConversation } from './claude.mjs';
import { fetchAntigravityTasks, readAntigravityConversation } from './antigravity.mjs';

const AGY_HOME = path.join(os.homedir(), '.gemini', 'antigravity-cli');

// Allow for the CLI flushing its own transcript just after the prompt completes.
export function newerAgyTranscript(updatedAt, runTime) {
  return updatedAt > runTime + 3000;
}

const lastWritten = ({ updatedAt, workers = [] }) => Math.max(updatedAt || 0, ...workers.map(lastWritten));

// Keep the legacy Gemini filter, but never infer control rights from a badge or a file.
export function mergeAgyTasks(store, records, days, now = Date.now(), keepIds = new Set()) {
  const tasks = new Map();
  for (const record of records) {
    if (!validAgyId(record.rawId)) continue;
    const id = 'agy:' + record.rawId;
    tasks.set(id, { ...record, id, source:'agy-external' });
  }
  for (const [id, meta] of Object.entries(store.taskMeta || {})) {
    if (!id.startsWith('agy:') || !validAgyId(id.slice(4)) || meta?.origin !== 'agent-clef' || !meta.agy) continue;
    const a = meta.agy;
    let record = tasks.get(id);
    // Taking the session back says the terminal is done, so a turn it broke off does not go on any more.
    // While subagents work, only their own transcripts tell that the terminal is still open after all.
    if (record?.status === 'running' && !a.handed && a.reclaimedAt &&
        !newerAgyTranscript(lastWritten(record), a.reclaimedAt)) {
      record = { ...record, status: 'attention', actionType: 'review', actionHighlight: record.summary,
        statusBasis: record.statusBasis === 'suspect' ? 'suspect' : null };
    }
    const updatedAt = Math.max(record?.updatedAt || 0, a.time);
    // Past that, only a conversation that is still there keeps its usual card.
    if (!a.handed && a.state !== 'running' && !(record && keepIds.has(id)) && now - updatedAt > days * 86400000) continue;
    // Still "running" here: the server went away in the middle, so what was written later is no result.
    // Only what the terminal wrote after a hand-off counts again.
    const newer = record && newerAgyTranscript(record.updatedAt, a.time) &&
      (a.state !== 'running' || (a.handed && record.updatedAt > (a.handedAt ?? a.time)));
    // An answer missing from the transcript makes it look settled, but nobody has seen the result yet.
    const recent = now - updatedAt <= DAY_MS;
    // The same goes for one that looks unfinished only because its format may have changed.
    const suspect = record?.statusBasis === 'suspect';
    const finished = a.state === 'done' && record && !(recent && (record.status === 'done' || (suspect && record.status === 'running')));
    const failed = a.state === 'running' || a.state === 'error';
    const localMessage = a.state === 'running' ? '결과 미확인 · 이전 실행을 확인해 주세요.' :
      a.state === 'error' ? 'Antigravity CLI 실행 오류' :
      a.state === 'declined' ? DECLINED_TEXT :
      a.state === 'stopped' ? '중단됨' : null;
    const useLocalMessage = !newer && localMessage != null;
    const summary = useLocalMessage ? localMessage : record?.summary || 'Antigravity CLI';
    tasks.set(id, {
      ...record, id, rawId:id.slice(4), source:'agy', handed:!!a.handed,
      agent:'Gemini', title:meta.customTitle || 'Antigravity CLI', cwd:a.cwd, repo:a.repo, branch:a.branch,
      createdAt:a.createdAt, updatedAt, summary, fullSummary:useLocalMessage ? summary : record?.fullSummary || summary,
      status: newer || finished ? record.status :
        a.state === 'stopped' || (['done', 'declined'].includes(a.state) && !recent) ? 'done' : 'attention',
      actionType: newer || finished ? record.actionType : failed ? 'blocked' : a.state === 'stopped' || !recent ? null :
        a.state === 'declined' ? 'decision' : record?.actionType || 'review',
      actionHighlight: useLocalMessage ? summary : record?.actionHighlight || summary,
      // How a run from here ended is known without the transcript.
      statusBasis: newer || (finished && !suspect) ? record.statusBasis : null,
      // No hooks of agy arrive here, so only what was written after our run tells of a turn in a terminal.
      // A session handed over to the terminal is refused by that mark, and taking it back says the terminal is done.
      turnActive: Boolean(record && !a.handed && newerAgyTranscript(record.updatedAt, Math.max(a.time, a.reclaimedAt || 0)) &&
        (record.asking || (record.status === 'running' && now - record.updatedAt < 30 * 60 * 1000))),
      logs:record?.logs || [], recentTurns:record?.recentTurns || [], prLinks:record?.prLinks || [],
    });
  }
  return [...tasks.values()];
}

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
    state: a.state, reasonCode: a.reasonCode || null, reason: a.reason || '', reasonLasts: a.reasonLasts || false,
    lastReadAt: a.lastReadAt || null, unreadable: a.unreadable || 0,
    readFailed: a.readFailed || 0, lasting: a.lasting || 0, readError: a.readError || '', version: a.version || '',
  };
}

const isTrouble = a => a.state === 'error' || a.state === 'partial';

// The app and the CLI keep separate histories, shown under one name. Trouble with either one is reported.
export function describeGemini(app, cli, agy) {
  const info = describeAdapter([app, cli].find(a => a.state === 'error') || [app, cli].find(isTrouble) ||
    [app, cli].find(a => a.available) || app);
  const sum = key => (app[key] || 0) + (cli[key] || 0);
  // Unreadable files of the one do not hide what is wrong with the other.
  const { reasonCode, reason, reasonLasts } = [info, describeAdapter(app), describeAdapter(cli)].find(a => a.reasonCode) || info;
  return {
    ...info, reasonCode, reason, reasonLasts,
    available: app.available || cli.available || !!agy.file,
    count: app.tasks.length + cli.tasks.length,
    source: app.source || cli.source || (agy.file ? 'Antigravity CLI' : info.source),
    unreadable: sum('unreadable'), readFailed: sum('readFailed'), readError: app.readError || cli.readError || '',
  };
}

/**
 * Tasks as their sources report them. Add the user's own data with applyTaskMeta. CLI conversations
 * come apart in cliRecords: mergeAgyTasks needs the user's data to tell which ones were started here.
 * Cards whose IDs are in `keepIds` are listed whatever their age.
 */
export async function collectAllTasks({ lookbackDays = 14, inUse, keepIds } = {}) {
  const [codex, claude, antigravity, cliHistory, agy] = await Promise.all([
    collect('Codex', fetchCodexTasks, { lookbackDays, keepIds }),
    collect('Claude', fetchClaudeTasks, { lookbackDays, inUse, keepIds }),
    collect('Gemini', fetchAntigravityTasks, { lookbackDays }),
    collect('Antigravity CLI', fetchAntigravityTasks, { lookbackDays, homeDir: AGY_HOME, prefix: 'agy', keepIds }),
    detectAgy(),
  ]);

  return {
    tasks: [...codex.tasks, ...claude.tasks, ...antigravity.tasks],
    cliRecords: cliHistory.tasks,
    inventories: { codex: codex.inventory, claude: claude.inventory,
      antigravity: antigravity.inventory, agy: cliHistory.inventory },
    adapters: {
      Codex: describeAdapter(codex),
      Claude: describeAdapter(claude),
      Gemini: {
        ...describeGemini(antigravity, cliHistory, agy),
        cli: { available: !!agy.file, version: agy.version, reason: agy.reason, terminal: process.platform === 'darwin' },
      },
    },
  };
}

/**
 * Changes when any session goes on or a new one appears, also one that has no card: its next
 * request can only notify if it was seen before. It looks at file times alone, so it is cheap
 * enough to ask often.
 */
export function sourceStamp(tasks) {
  const parts = [];
  const add = (read) => {
    try { parts.push(read()); } catch (err) { parts.push(err.code || 'error'); }
  };
  const file = (name) => add(() => {
    const stat = fs.statSync(name, { throwIfNoEntry: false });
    return stat ? `${stat.size}:${stat.mtimeMs}` : '-';
  });
  // Codex shows only what its database lists, so other rollouts do not matter. A compressed one is
  // not written to: before the session goes on, the plain file comes back.
  codexRollouts().forEach(file);
  add(() => {
    const db = findLatestStateDb(CODEX_HOME);
    return db ? dbStamp(db).key : '-';
  });
  let records = [];
  add(() => {
    records = collectJsonlFiles(path.join(CLAUDE_HOME, 'projects'), [], 0, (code) => parts.push(code));
    return records.map((f) => f.mtimeMs).join(':');
  });
  // A subagent can ask while the record of its parent stays as it is. Only those of cards are shown,
  // also from a folder that the session has left.
  const cards = new Set(tasks.filter((task) => task.agent === 'Claude')
    .flatMap((task) => [task.rawId, ...(task.formerIds || []).map((id) => id.slice('claude:'.length))]));
  for (const { path: record } of records) {
    if (!cards.has(path.basename(record, '.jsonl'))) continue;
    add(() => collectJsonlFiles(path.join(record.replace(/\.jsonl$/, ''), 'subagents'), [], 0, (code) => parts.push(code))
      .map((f) => f.mtimeMs).join(':'));
  }
  for (const home of [ANTIGRAVITY_HOME, AGY_HOME]) {
    const brain = path.join(home, 'brain');
    add(() => {
      const names = fs.readdirSync(brain);
      for (const name of names) file(path.join(brain, name, '.system_generated', 'logs', 'transcript.jsonl'));
      return names.length;
    });
    add(() => dbStamp(path.join(home, 'conversation_summaries.db')).key);
  }
  // Without python3 no database can be read. Nothing else tells that it was installed.
  for (const dir of (process.env.PATH || '').split(path.delimiter)) file(path.join(dir, 'python3'));
  return parts.join('|');
}

const readers = { Codex: readCodexConversation, Claude: readClaudeConversation, Gemini: readAntigravityConversation };

/** Changes when something is added to the conversation of a task, but not when its record is only compressed. */
export function conversationStamp(task) {
  const file = task[Symbol.for('clef.transcript')];
  let at;
  try { at = file && writtenAt(file); } catch (err) { at = err.code; }
  return [file, at, task.liveRun?.startedAt, task.liveRun?.endedAt].join('|');
}

/** Recent messages of a collected task in full: { turns, failed, partial }, or `all` of them: { turns, failed, gap, missed }. */
export async function readConversation(task, options) {
  const file = task[Symbol.for('clef.transcript')];
  const read = file ? await readers[task.agent](file, { ...options, earlier: task[Symbol.for('clef.earlier')] }) : { turns: [], failed: null };
  if (read.failed || read.turns.length) return read;
  // A session that has just started, or a scheduled one no longer listed, is known only by its run.
  const run = task.liveRun;
  const max = options?.all ? Infinity : undefined;
  const turns = run ? [fullTurn('user', run.prompt, run.startedAt, max), fullTurn('assistant', run.lastMessage, run.endedAt, max)] : [];
  return { turns: turns.filter(Boolean), failed: null };
}

/**
 * A finished run from here is known without the transcript, so a doubt about the format does not
 * matter. Call this before applyTaskMeta: the user confirms the state that comes out of here.
 */
export function settleSuspect(task, run) {
  if (task.statusBasis !== 'suspect' || !run.endedAt || run.status === 'unknown') return task;
  // Someone went on elsewhere. The CLI writes the last records shortly after the end.
  const newer = task.source === 'agy' ? newerAgyTranscript(task.updatedAt, run.endedAt) : task.updatedAt > run.endedAt + 1000;
  if (newer) return task;
  // How a run that failed or was stopped shows is decided where runs and transcripts are put together.
  if (run.status !== 'done' && task.status === 'running') return task;
  // Without its end or its answer the session looks unfinished or settled, but there is a result to see.
  const unseen = run.status === 'done' && (task.status === 'done' || task.status === 'running');
  return { ...task, statusBasis: null,
    ...(unseen && { status: 'attention', actionType: 'review', actionHighlight: run.lastMessage || task.actionHighlight }) };
}

export function applyTaskMeta(task, store) {
  const meta = store.taskMeta?.[task.id] || {};
  // What the user wrote under an old ID of the session stays until it is changed here. The state does not:
  // the session has gone on since.
  const written = [meta, ...(task.formerIds || []).map((id) => store.taskMeta?.[id] || {})];
  const kept = (key) => written.find((entry) => key in entry)?.[key];
  const acknowledgedAt = typeof meta.acknowledgedAt === 'number' ? meta.acknowledgedAt : null;
  const rawOverride = meta.statusOverride === 'blocked' ? 'attention' : meta.statusOverride || null;
  const isSeen = acknowledgedAt != null && (task.updatedAt || 0) <= acknowledgedAt;
  const isAcknowledged = !rawOverride && isSeen && (task.status === 'attention' || task.status === 'waiting');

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
    title: kept('customTitle') || task.title,
    originalTitle: task.title,
    customTitle: kept('customTitle') || null,
    status: effectiveStatus,
    actionType: effectiveActionType,
    statusOverride: rawOverride,
    // Whoever set or confirmed the state knows it; the record no longer matters.
    statusBasis: rawOverride || (isSeen && effectiveStatus === 'done') ? null : task.statusBasis || null,
    acknowledgedAt,
    epicId: kept('epicId') || null,
    archived,
    note: kept('note') || '',
  };
}
