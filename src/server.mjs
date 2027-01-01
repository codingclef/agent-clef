import { reconcileSources, validRecord } from './source-history.mjs';
import { Recovery } from './recovery.mjs';
import { Scheduler, scheduleApi, attachScheduledTasks, publicTask } from './scheduler.mjs';
import { markResults, acknowledgeResults, undoResults } from './review-batch.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadStore, bindLocalTask,
  createEpic,
  deleteEpic,
  markDeclined,
  markStarted,
  markSent,
  updateTaskMeta,
  putAway,
  markStopped,
  updateSettings,
  sentIn,
} from './store.mjs';
import { applyTaskMeta, collectAllTasks, conversationStamp, mergeAgyTasks, newerAgyTranscript, readConversation, settleSuspect, sourceStamp } from './adapters/index.mjs';
import { currentIds, DAY_MS, DECLINED_TEXT, truncate } from './adapters/utils.mjs';
import { codexThreadHolders } from './adapters/codex.mjs';
import { claudeAgents } from './adapters/claude-status.mjs';
import { sendMacNotification } from './notify.mjs';
import {
  getPendingNewTasks,
  resolveFolder,
  getRunState,
  startFollowUp,
  startNewTask,
  stopFollowUp, requireAgy, messageState, assertAgyTask, reclaimAgy, answerApproval, residentAvailable, handOff, withWorktreeLock, shutdown, observeTranscript, ownsProcesses, hasResident, checkFollowUp, whyHold, neverDelivered, checkDeliver, deliverNow,
} from './runner.mjs';
import {
  closePicker,
  getSystemMetrics,
  getTaskGitFileDiff,
  getTaskGitSummary,
  isAllowedLocalRequest,
  isManagedWorktree,
  missingFolder,
  pickFolder,
  removeManagedWorktree,
} from './system.mjs';
import {
  addToQueue, holdLeftovers, holdQueue, queueOf, queueView, releaseQueue, removeFromQueue, returnToQueue, settleNow, settleSending, takeFirst, takeNow, waitingIn, writePending,
} from './queue.mjs';
import { PollPace } from './poll-pace.mjs';
import { PrWatch } from './pr-watch.mjs';
import { canReceive, PrSend, saidInTranscript } from './pr-send.mjs';
import { checkoutOf, PrPlaces } from './pr-place.mjs';
import { modelCatalog } from './models.mjs';
import { listPictures, readPicture } from './pictures.mjs';
import { readDocument, withDocuments } from './documents.mjs';
import { agentName, attachHandoffs, buildHandoff, conversationDigest, HANDOFF_PROMPT_CHARS, isBusy } from './handoff.mjs';
import { applyGlobalRules, getSetupStatus } from './setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const UPLOADS_DIR = path.resolve(__dirname, '../data/uploads');
const PORT = Number(process.env.PORT || 4173);
const POLL_INTERVAL_MS = Number(process.env.AGENTCLEF_POLL_MS || 4000);
// An interval the user chose is kept as it is. Otherwise nothing is collected for up to this long while idle.
const IDLE_POLL_MS = process.env.AGENTCLEF_POLL_MS ? POLL_INTERVAL_MS : 30 * 1000;
// Longer than any collection takes, whose programs are all stopped after a while. One that still never
// ends is no longer waited for.
const STUCK_MS = 30 * 1000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

let latestSnapshot = {
  tasks: [],
  epics: [],
  knownRepos: [],
  adapters: {},
  system: null,
  setup: null,
  settings: {},
  host: os.hostname(),
  updatedAt: Date.now(),
};

const prevStatuses = new Map();
const sseClients = new Set();
const sockets = new Set();
const openResponses = new Set();
let closing = false;
const hookSignals = new Map(); // taskId -> { status, actionType, actionHighlight, receivedAt }

function applyHookEvent({ agent, sessionId, event, message = '', toolName = '' }) {
  const prefix =
    String(agent).toLowerCase() === 'codex'
      ? 'codex'
      : String(agent).toLowerCase() === 'claude'
        ? 'claude'
        : '';
  if (!prefix || !sessionId) return null;

  const taskId = `${prefix}:${sessionId}`;
  const ev = String(event || '').toLowerCase();
  const now = Date.now();

  // Claude repeats an open request as a notification a few seconds later. That is not a new one.
  const open = hookSignals.get(taskId);
  if (ev === 'notification' && open?.acknowledged && now - open.receivedAt < 60 * 1000) {
    return { taskId, signal: open };
  }

  if (ev === 'permissionrequest' || ev === 'permission_request' || (ev === 'notification' && /permission|approv|허용|승인/i.test(message))) {
    const signal = {
      status: 'attention',
      actionType: 'decision',
      actionHighlight: `실행 승인 대기 중: ${toolName || message || '도구 실행'}`,
      toolName: toolName || (ev === 'notification' && open?.toolName) || '', // a notification does not name the tool
      receivedAt: now,
    };
    hookSignals.set(taskId, signal);
    return { taskId, signal };
  }

  if (ev === 'userpromptsubmit' || ev === 'pretooluse' || ev === 'pre_tool_use') {
    const signal = {
      status: 'running',
      actionType: null,
      actionHighlight: toolName ? `도구 실행 중 (${toolName})` : '',
      receivedAt: now,
    };
    hookSignals.set(taskId, signal);
    return { taskId, signal };
  }

  if (ev === 'stop' || ev === 'agent-turn-complete' || ev === 'turn_complete' || ev === 'notification') {
    // Clear any stale running/permission signal so adapter immediately evaluates the finished turn
    hookSignals.delete(taskId);
    return { taskId, cleared: true };
  }

  return null;
}

// The newest report wins: a hook fires at once, while the CLI state is polled and also shows
// when an approval was answered. The transcript stays silent until the tool has finished.
function isHookCurrent(hook, task, liveRun) {
  if (!hook || (task.updatedAt || 0) > hook.receivedAt + 3000) return false;
  if (task.cli && task.cli.checkedAt > hook.receivedAt + 3000) return false;
  // Our own run answers for itself: its approvals arrive directly, and its end settles them.
  // A hook is a program of its own, so the last one of a run can arrive just after its end.
  if (liveRun?.endedAt + 1000 >= hook.receivedAt || (liveRun?.status === 'running' && hasResident(task.id))) return false;
  const age = Date.now() - hook.receivedAt;
  // The CLI no longer lists a session it knew: it was closed. One it never listed may just be unlisted.
  if (task.cliAbsent?.closed && task.cliAbsent.checkedAt > hook.receivedAt + 3000) return false;
  const lifetime = hook.status === 'attention' && !task.cliAbsent ? DAY_MS : 10 * 60 * 1000;
  return age < lifetime;
}

// After a restart, a refusal that ended the last run is judged like that run. Antigravity CLI tasks keep their own state.
function declinedRun(meta) {
  const at = meta?.declinedAt;
  const age = typeof at === 'number' ? Date.now() - at : -1;
  return age >= 0 && age <= DAY_MS ? { status: 'done', declined: true, saved: true, endedAt: at } : null;
}

function keepRefusal({ taskId, declined, endedAt }) {
  if (!declined || taskId.startsWith('agy:')) return;
  try {
    markDeclined(taskId, endedAt);
  } catch (err) {
    console.error(`[store] ${err.message}`); // the card is right until a restart
  }
}

// Is another program (a terminal or a desktop app) in the middle of a turn in this session?
function isActiveElsewhere(task, liveRun, hook) {
  if (!task.turnActive || liveRun?.status === 'running') return false;
  if (task.cli) return !ownsProcesses(task.id, task.cli.pids);
  // A current hook is newer than our run and comes before the transcript goes on. A terminal that was
  // killed never takes its request back, so without a word in the transcript this holds only for a while.
  if (hook && Date.now() - hook.receivedAt < 30 * 60 * 1000) return true;
  // A stopped dashboard run can leave an unfinished turn behind in the transcript.
  return !(liveRun?.endedAt && task.updatedAt <= liveRun.endedAt + 1000);
}

function collectKnownRepos(tasks) {
  const byCwd = new Map();
  for (const t of tasks) {
    if (!t.cwd || byCwd.has(t.cwd)) continue;
    // Skip ephemeral worktree paths so users start from main repo roots when choosing a repo
    if (t.cwd.includes('/.gemini/antigravity/worktrees/') || t.cwd.includes('/.agentclef/worktrees/')) {
      continue;
    }
    try {
      if (!fs.existsSync(t.cwd) || !fs.statSync(t.cwd).isDirectory()) continue;
      byCwd.set(t.cwd, {
        repo: t.repo || path.basename(t.cwd),
        cwd: t.cwd,
        branch: t.branch || '-',
        updatedAt: t.updatedAt || 0,
      });
    } catch {
      // ignore
    }
  }
  return [...byCwd.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 15);
}

let refreshTimer;
const scheduler = new Scheduler({
  change() {
    if (!refreshTimer) refreshTimer=setTimeout(() => {
      refreshTimer=null;
      refreshState().catch(console.error);
    }, 300);
  },
  notice(event) {
    if (latestSnapshot.settings?.notifyMacOS) sendMacNotification({title:'AgentClef · 예약 봇',
      message:({approval:'실행 승인 대기 중',skipped:'예약 건너뜀',unknown:'결과 확인 필요',
        expired:'승인 대기 시간 초과',timeout:'예약 실행 시간 초과',stopped:'실행 중지',done:'응답 완료'})[event] || '예약 실행 실패'});
  },
});
const prWatch = new PrWatch({
  // Only the server that has the port may ask GitHub and notify, like the schedules.
  mayAct: () => server.listening,
  change: () => {
    broadcastSse(latestSnapshot);
    prSend.locate().catch(() => {});
  },
  checked: (open, me) => prSend.checked(open, me),
  notify({ pr, events }) {
    if (dashboardStore().settings.notifyMacOS) {
      sendMacNotification({ title: `AgentClef · ${events.join(' · ')}`, subtitle: `${pr.repo} #${pr.number}`, message: pr.title });
    }
  },
});

// Why a message about a pull request cannot go to this session now: { wait } or { fail }, or neither. `out` is
// there only when it is sent later, while nobody is looking: then more has to be certain.
function prBlock(task, out) {
  const run = getRunState(task.id);
  const seen = task.status === 'done';
  const held = out && !run?.scheduleRunId ? whyHold(task.id) : '';
  if (['error', 'stopped'].includes(held) && run.endedAt > out.at) return { fail: 'ended' };
  // It would read as the answer to what the session has asked.
  if (run?.approval || (task.status === 'attention' && task.actionType === 'decision') || (held === 'question' && !seen)) return { wait: 'ask' };
  if (scheduler.protectedTask(task)) return { wait: 'schedule' };
  if (run?.status === 'running' || isAdvancing(task.id)) return { wait: 'here' };
  if (isBusy(task) || task.handoff?.busy) return { wait: 'busy' };
  if (queueOf(task.id).items.length) return { wait: 'queue' };
  return out && task.status === 'attention' && task.actionType === 'blocked' && task.updatedAt > out.at ? { fail: 'ended' } : {};
}

function prTarget(out) {
  const task = prSend.taskOf(out.taskId);
  if (task?.sourceUnavailable) return { wait: 'unchecked' };
  if (!task || !canReceive(task)) return { fail: 'gone' };
  // What was approved is about the branch the folder was on then.
  return (checkoutOf(task.cwd)?.branch || '') === out.branch ? { task } : { fail: 'branch' };
}

const prPlaces = new PrPlaces();
const prSend = new PrSend({
  watch: prWatch,
  places: prPlaces,
  tasks: () => latestSnapshot.tasks,
  closing: () => closing,
  change: () => broadcastSse(latestSnapshot),
  check: checkFollowUp,
  stateOf: (task) => prBlock(task).wait || 'ready',
  recheck(out, manual) {
    if (dashboardStore().settings.readOnly) return { wait: 'unchecked' };
    const { task, ...block } = prTarget(out);
    return task ? prBlock(task, manual ? undefined : out) : block;
  },
  async probe(out, manual) {
    const { task, ...block } = prTarget(out);
    if (!task) return block;
    if (task.agent === 'Claude') {
      const sessions = await claudeAgents({ fresh: true, strict: !manual });
      const cli = sessions?.get(task.rawId);
      // Without an answer nobody knows that the session is free. A click counts as knowing.
      if (!manual && (!sessions || (cli && !cli.status))) return { wait: 'unchecked' };
      if (!manual && cli && cli.status !== 'idle') return { wait: cli.status === 'waiting' ? 'ask' : 'busy' };
    }
    await refreshState();
    const { task: now, ...gone } = prTarget(out);
    return now ? prBlock(now, manual ? undefined : out) : gone;
  },
  async deliver(out, { take }) {
    const { id } = prSend.taskOf(out.taskId);
    const { prompt, permissionMode, model, reasoningEffort } = out;
    const answer = await sendPrompt(id, { prompt, permissionMode, model, reasoningEffort }, { take });
    // A run that started meanwhile is waited for like any other.
    if (answer.status === 409 && !answer.data.code && isAdvancing(id)) answer.data.wait = 'here';
    return answer;
  },
  async launch(out, { place, head, take, bound }) {
    const agy = out.start.agent === 'Antigravity' ? await requireAgy() : undefined;
    const folder = place.folder || await prPlaces.createWorktree(place, head);
    await claudeAgents({ fresh: true });
    const { tasks } = await refreshState();
    const refuse = (error) => { throw Object.assign(new Error(error), { statusCode: 409, code: 'pr_folder' }); };
    if (scheduler.protectedTask({ id: '', cwd: folder })) refuse('예약 실행 중');
    if (tasks.some((t) => isBusy(t) && checkoutOf(t.cwd)?.root === checkoutOf(folder)?.root)) refuse('이 폴더에서 다른 세션이 실행 중이라 시작하지 않았습니다.');
    if (checkoutOf(folder)?.branch !== head.branch) refuse('작업 폴더의 브랜치가 바뀌어 시작하지 않았습니다.');
    out.folder = folder;
    const settle = take();
    try {
      return await launchNewTask({
        agent: out.start.agent, prompt: out.prompt, cwd: folder, exactCwd: true, title: out.to.title,
        permissionMode: out.permissionMode, model: out.model, reasoningEffort: out.reasoningEffort,
      }, { agy, settle, bound });
    } catch (err) {
      settle(false, { error: err.message });
      throw err;
    }
  },
  refresh: () => refreshState(),
  timesSaid: saidInTranscript,
});
const prView = () => {
  const view = prWatch.view();
  return { ...view, items: view.items.map((pr) => ({ ...pr, send: prSend.view(pr.url) })) };
};

// If the metadata store is damaged, even apparently external sessions may be scheduled.
const publicSnapshot = snap => ({
  ...snap, schedules:true, prs:prView(), tasks:snap.tasks.map(task => shortPrompt(withPictures(publicTask(task, snap.settings?.readOnly)))),
});
// A task whose content is hidden has no full summary, and so no pictures either.
function withPictures(task) {
  if (!task.fullSummary) return task;
  const pictures = listPictures(task.fullSummary, task.cwd, task[Symbol.for('clef.sent')]);
  return pictures.length ? { ...task, pictures } : task;
}
// Every update repeats the prompt of a run, and one that hands over a conversation is long.
function shortPrompt(task) {
  if (!(task.liveRun?.prompt?.length > 2000)) return task;
  return { ...task, liveRun: { ...task.liveRun, prompt: truncate(task.liveRun.prompt, 2000) } };
}
let refreshNumber = 0;
let lastApplied = 0;
function dashboardStore() {
  try {
    const store=loadStore();
    scheduler.hold(false);
    return store;
  } catch {
    scheduler.hold(true);
    return {epics:[],taskMeta:{},settings:{notifyMacOS:false,lookbackDays:14,readOnly:true}};
  }
}

let retryAfter = 0;

// While another process keeps the store locked, one try blocks for more than half a second.
function retryPending(write = writePending) {
  const start = Date.now();
  if (start < retryAfter) return;
  try {
    write();
  } catch {
    retryAfter = Date.now() + 20 * (Date.now() - start);
  }
}

/**
 * Until when the user put the waiting messages of a task away together with a card that only offered to resume.
 * Before 0.18.5 only the journal, or the archived mark on such a card, tells that. It can only mean messages from then,
 * which have no `came`, and never those of a deleted session: its card is in the archive.
 */
function putAwayTime(id, meta, rows) {
  if (meta.putAwayAt !== undefined) return meta.putAwayAt || 0;
  if (meta.sourceRecord?.deleted) return 0;
  const own = rows.filter((row) => row.task === id && !row.guard && !row.userStop);
  if (meta.archived && own.some((row) => !row.closed)) return Math.max(0, ...waitingIn(meta).map((item) => (item.came ? 0 : item.at || 0)));
  return Math.max(0, ...own.filter((row) => row.reason === 'dismissed').map((row) => row.closed));
}
function journalRows() {
  try { return journal.read(); } catch { return []; }
}

/** The tasks with a message that waits and was not put away. */
function waitingIds(taskMeta) {
  const all = Object.keys(taskMeta).filter((id) => waitingIn(taskMeta[id]).length);
  const rows = all.length ? journalRows() : [];
  return new Set(all.filter((id) => {
    const items = waitingIn(taskMeta[id]);
    const until = putAwayTime(id, taskMeta[id], rows);
    return !until || items.some((item) => (item.came || item.at || 0) > until);
  }));
}

/** Writes down what putAwayTime found out, before the journal forgets it. A session that is back shows its messages again. */
const SETTLED_AFTER_MS = 30 * 1000; // by then it is known which sessions were deleted while no server ran
function keepPutAway(tasks, store) {
  const usual = new Set(tasks.filter((task) => !task.recoveryOnly && !task.sourceUnavailable).map((task) => task.id));
  const waiting = Object.entries(store.taskMeta).filter(([, meta]) => waitingIn(meta).length);
  const rows = waiting.length ? journalRows() : [];
  for (const [id, meta] of waiting) {
    const until = putAwayTime(id, meta, rows);
    if (until && (usual.has(id) || (meta.putAwayAt === undefined && Date.now() - startedAt > SETTLED_AFTER_MS))) putAway(id, usual.has(id) ? null : until);
  }
}

// A record can be unreadable for a moment. Only one that stays away gets a card of its own.
const GONE_AFTER_MS = 10 * 1000;
const absentSince = new Map(); // ID of a task with waiting messages but no card -> when that was first seen
let absentCheck = null;

/**
 * Messages that wait for a session without a card get one, where they can be copied or deleted. It never says
 * that the original was deleted: nothing here can tell. Those the user put away together with their card stay away.
 */
function addKept(tasks, store) {
  const shown = new Set(tasks.flatMap((task) => [task.id, task.liveRun?.temporaryId, ...(task.formerIds || [])]));
  const now = Date.now();
  let soon = false;
  const waiting = waitingIds(store.taskMeta);
  for (const id of absentSince.keys()) if (shown.has(id) || !waiting.has(id)) absentSince.delete(id);
  for (const id of waiting) {
    if (shown.has(id)) continue;
    const meta = store.taskMeta[id];
    const items = waitingIn(meta);
    if (!absentSince.has(id)) absentSince.set(id, now);
    if (now - absentSince.get(id) < GONE_AFTER_MS) {
      soon = true;
      continue;
    }
    const [prefix] = id.split(':');
    const rawId = id.slice(prefix.length + 1);
    const agent = { codex: 'Codex', claude: 'Claude' }[prefix] || items.find((item) => item.agent)?.agent || 'Gemini';
    const { agy } = meta;
    const card = validRecord(meta.sourceRecord, id) ? { ...meta.sourceRecord.card }
      : agy ? { cwd: agy.cwd, repo: agy.repo, branch: agy.branch, createdAt: agy.createdAt, updatedAt: agy.time } : {};
    // A former ID can be a session of its own again. Its card is not this one.
    if (card.formerIds) card.formerIds = card.formerIds.filter((former) => !shown.has(former) && !waiting.has(former));
    const at = card.updatedAt || items.at(-1).at || 0;
    tasks.push({
      ...applyTaskMeta({ agent, title: `${agent} · ${rawId.slice(0, 8)}`, repo: '-', branch: '-', cwd: '', createdAt: at, updatedAt: at, ...card,
        id, rawId, logs: [], recentTurns: [], prLinks: [], summary: '', ...(agent === 'Gemini' && { source: 'agy-kept' }) }, store),
      status: 'attention', actionType: 'review', statusBasis: null, recoveryOnly: true, kept: true,
    });
  }
  if (!soon || absentCheck) return;
  absentCheck = setTimeout(() => {
    absentCheck = null;
    refreshForRun();
  }, GONE_AFTER_MS);
  absentCheck.unref();
}

const journal = new Recovery();
journal.keepStop = markStopped;
async function refreshState({ notifyTransitions = false } = {}) {
  const generation = ++refreshNumber;
  const { settings, taskMeta } = dashboardStore();
  // Messages still wait under this ID, or it runs from here, so its card has to stay.
  const inUse = (id) => Boolean(taskMeta[id]?.queue) || prSend.uses(id) || getRunState(id)?.status === 'running';
  const [{ tasks: collectedTasks, cliRecords, adapters, inventories }, system] = await Promise.all([
    collectAllTasks({ lookbackDays: settings.lookbackDays || undefined, inUse, keepIds: waitingIds(taskMeta) }),
    getSystemMetrics(),
  ]);

  if (generation < lastApplied) return latestSnapshot;
  lastApplied = generation;
  // Only the server that has the port may touch what a former one left.
  if (server.listening) retryPending();
  // Read after collecting: meanwhile a new task may have got its real ID, or the user changed something.
  const store = dashboardStore();
  const keepIds = waitingIds(store.taskMeta);
  const cliTasks = mergeAgyTasks(store, cliRecords, store.settings.lookbackDays || 14, Date.now(), keepIds);
  const originals = new Map([...collectedTasks, ...cliTasks].map(task => [task.id, task]));
  const mergedCollected = [...originals.values()].map((collected) => {
    const liveRun = getRunState(collected.id);
    // A finished schedule gives up its run details; how it ended still decides what the card says.
    let run = liveRun || declinedRun(store.taskMeta[collected.id]) || scheduler.ended(collected.id);
    const task = applyTaskMeta(run ? settleSuspect(collected, run) : collected, store);
    observeTranscript(task);
    const hook = hookSignals.get(task.id);
    if (adapters[collected.agent]?.state==='error' || collected.statusBasis==='suspect' || collected.actionType==='unreadable') task[Symbol.for('clef.invalidHistory')]=true;
    let next = task;
    const hookIsCurrent = Boolean(hook) && isHookCurrent(hook, task, run);
    if (hookIsCurrent) task[Symbol.for('clef.liveHook')]=true;
    if (run?.saved && hookIsCurrent) run = scheduler.ended(task.id); // the session went on after that refusal
    const asks = hookIsCurrent && hook.status === 'attention' && !hook.acknowledged && !task.statusOverride;

    if (hookIsCurrent && task.statusOverride) {
      next = { ...next, turnActive: true }; // the user has decided what this card says
    } else if (hookIsCurrent && hook.acknowledged) {
      next = { ...next, status: 'done', statusBasis: null, turnActive: true };
    } else if (hookIsCurrent) {
      next = {
        ...next,
        status: hook.status || next.status,
        statusBasis: hook.status === 'attention' ? null : next.statusBasis,
        turnActive: true,
        actionType: hook.actionType ?? next.actionType,
        // Claude also asks permission for its question tool. The question says more than the tool's name.
        actionHighlight: hook.status === 'attention' && next.actionType === 'decision' && next.questions?.length
          && ['', 'AskUserQuestion'].includes(hook.toolName)
          ? next.actionHighlight : hook.actionHighlight || next.actionHighlight,
      };
    } else if (hook) {
      hookSignals.delete(task.id);
    }

    const externalActive = isActiveElsewhere(next, run, hookIsCurrent && hook);
    const agy = task.source === 'agy';
    // Something newer than our run is in the transcript, so the run no longer describes the task.
    if (!run || (agy && run.endedAt != null && newerAgyTranscript(task.updatedAt, run.endedAt))) {
      return { ...next, externalActive, isManagedWorktree: isManagedWorktree(next.cwd) };
    }
    if (agy && run.status === 'running') {
      const summary = run.lastMessage || 'Antigravity CLI';
      next = { ...next, summary, fullSummary: summary, actionHighlight: '', actionType: null };
    } else if (agy && run.status === 'done' && !run.declined && run.lastMessage && next.updatedAt <= run.endedAt) {
      next = { ...next, summary: run.lastMessage.slice(0, 160), fullSummary: run.lastMessage };
    }
    if (run.declined && !agy && !hookIsCurrent && !next.statusOverride && next.updatedAt <= run.endedAt + 1000
        && Date.now() - run.endedAt <= DAY_MS) {
      // The refusal ended the turn, so the transcript only has what was said before it.
      const seen = next.acknowledgedAt >= run.endedAt;
      next = { ...next, declined: true, status: seen ? 'done' : 'attention', statusBasis: null, actionType: seen ? null : 'decision',
        summary: DECLINED_TEXT, fullSummary: DECLINED_TEXT, actionHighlight: DECLINED_TEXT, updatedAt: Math.max(next.updatedAt, run.endedAt) };
    }
    if (run.approval) {
      next = { ...next, status: 'attention', statusBasis: null, actionType: 'decision',
        actionHighlight: '실행 승인 대기 중: ' + run.approval.detail.slice(0, 120) };
    } else if (run.status === 'running' && !asks) {
      next = { ...next, status: 'running', statusBasis: null };
    } else if (!hookIsCurrent && !next.statusOverride && next.updatedAt <= run.endedAt + 1000
        && (run.status === 'error' || run.cutOff || next.status === 'running') && !(run.status === 'unknown' && next.cli)) {
      if (next.acknowledgedAt >= run.endedAt) {
        // The transcript still looks unfinished, but the user has already seen how the run ended.
        if (next.status === 'running') next = { ...next, status: 'done', statusBasis: null };
      } else {
        const failed = run.status === 'error' || run.status === 'unknown' || run.cutOff;
        // Acknowledging the card stores this time, so it has to cover the end of the run.
        next = { ...next, status: run.status === 'stopped' && !run.cutOff ? 'done' : 'attention', statusBasis: null,
          updatedAt: Math.max(next.updatedAt, run.endedAt),
          actionType: failed ? 'blocked' : 'review', scheduleReason: run.cutOff, actionHighlight: run.error || run.lastMessage };
      }
    }
    return {
      ...next,
      externalActive,
      isManagedWorktree: isManagedWorktree(next.cwd),
      ...(liveRun && { liveRun }),
    };
  });

  const existingIds = new Set(mergedCollected.map((t) => t.id));
  const pendingNew = getPendingNewTasks(existingIds).map(task => {
    const next = applyTaskMeta(task, store);
    if (task.liveRun.status === 'running') {
      next.status = task.status;
      next.actionType = task.actionType;
    }
    return { ...next, isManagedWorktree: isManagedWorktree(task.cwd) };
  });
  const tasks = [...pendingNew, ...mergedCollected];
  reconcileSources(tasks, inventories, store, { originals, persist: server.listening, keepIds });
  attachScheduledTasks(scheduler,tasks,store,isManagedWorktree);
  attachHandoffs(tasks, store);
  // After the schedules: they add cards and live runs that decide what counts as a result.
  journal.attach(tasks,store,task=>task.scheduleRunId && scheduler.protectedTask(task,true));
  markResults(tasks, store);
  if (server.listening && !store.settings.readOnly) retryPending(() => keepPutAway(tasks, store));
  addKept(tasks, store);
  // Only sessions started here keep a process that can relay questions and plans.
  for (const task of tasks) {
    const own = task.id.startsWith('new:') || store.taskMeta[task.id]?.origin === 'agent-clef';
    task.startedHere = own;
    task.interactive = own && residentAvailable(task.agent);
    const queue = queueView(task.id, store.taskMeta[task.id], isAdvancing(task.id), endedAt(task.id),
      Boolean(task.recoveryOnly || task.sourceDeleted));
    if (queue) task.queue = queue;
    const sent = [task.id, ...(task.formerIds || [])].flatMap((id) => sentIn(store.taskMeta[id]));
    if (sent.length) task.sentIds = sent;
    task.missingCwd = missingFolder(task.cwd); // a session cannot go on without its folder
  }
  tasks.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  // An unreadable transcript is shown on its card, but it is not a known request to the user.
  const alertKey = (task) => (task.actionType === 'unreadable' && task.status === 'attention' ? 'unreadable' : task.status);
  if (notifyTransitions && store.settings?.notifyMacOS) {
    for (const task of tasks) {
      if (task.archived || task.kept || task.sourceUnavailable || (task.scheduleRunId && (!task.liveRun || task.liveRun.scheduleRunId))) continue;
      const prev = prevStatuses.get(task.id);
      if (prev && prev !== alertKey(task)) {
        if (alertKey(task) === 'attention') {
          const isError = task.actionType === 'blocked';
          sendMacNotification({
            title: isError
              ? `AgentClef — ${task.agent} 오류 / 중단`
              : `AgentClef — ${task.agent} 내 차례`,
            subtitle: task.scheduleRunId ? 'AgentClef' : `${task.repo} · ${task.branch}`,
            message: task.scheduleRunId ? '후속 작업을 확인하세요.' : task.title,
          });
        }
      }
    }
  }

  for (const task of tasks) {
    if (task.sourceUnavailable) continue;
    if (notifyTransitions || alertKey(task) !== 'attention' || !prevStatuses.has(task.id)) {
      // A card that is unreadable for a moment and then asks again is not a new request.
      if (alertKey(task) === 'unreadable' && prevStatuses.get(task.id) === 'attention') continue;
      prevStatuses.set(task.id, alertKey(task));
    }
  }

  latestSnapshot = {
    tasks,
    epics: store.epics,
    knownRepos: collectKnownRepos(tasks),
    adapters,
    system,
    setup: getSetupStatus(),
    settings: journal.failed ? {...store.settings,recoveryFailed:true} : store.settings,
    host: os.hostname(),
    updatedAt: Date.now(),
  };

  broadcastSse(latestSnapshot);
  prSend.locate().catch(() => {});
  return latestSnapshot;
}

// A run can report several times a second, faster than a busy Mac collects. Its reports share the
// collection under way, and one more follows for what that one may have missed.
let updating = null; // { at, again }
function refreshForRun() {
  if (underway(updating)) {
    updating.again = true;
    return;
  }
  const own = updating = { at: performance.now(), again: false };
  refreshState({ notifyTransitions: true }).catch(() => {}).finally(() => {
    if (updating !== own) return;
    updating = null;
    if (own.again) refreshForRun();
  });
}

// Starts a new session and keeps its card up to date.
async function launchNewTask(options, { agy, handoffFrom, settle, bound }) {
  const run = await startNewTask(options, {
    journal,
    agy,
    handoffFrom,
    onSessionBound: (realTaskId, record) => {
      const patch = {};
      if (record.customTitle) patch.customTitle = record.customTitle;
      if (record.epicId) patch.epicId = record.epicId;
      if (record.handoffFrom) patch.handoffFrom = record.handoffFrom;
      if (record.agy) {
        patch.agy = {cwd:record.cwd, repo:record.repo, branch:record.branch,
          createdAt:record.startedAt, time:record.startedAt, state:'running', handed:false};
      }
      bindLocalTask(realTaskId, patch);
      prevStatuses.set(realTaskId, 'running');
      bound?.(realTaskId);
      refreshState({ notifyTransitions: false }).catch(() => {});
    },
    onUpdate: run => {
      const current = latestSnapshot.tasks.find(t => t.id === run.taskId);
      if (current?.source === 'agy' && !current.liveRun?.approval && !run.approval) {
        current.liveRun = run;
        broadcastSse(latestSnapshot);
      } else refreshForRun();
    },
    onDelivered: () => settle?.(true, { assumed: true }),
    onComplete: (run) => endRun(run, settle),
  });

  await refreshState({ notifyTransitions: false }).catch(() => {}); // it has started, whatever the list says
  return run;
}

const advancing = new Map(); // taskId -> what happened while its next message was being checked

function trySettle(taskId, delivered) {
  try { settleSending(taskId, delivered); } catch (err) { console.error(`[queue] ${err.message}`); }
}

function tryHold(taskId, reason) {
  try { holdQueue(taskId, reason); } catch (err) { console.error(`[queue] ${err.message}`); }
}

function endRun(run, settle) {
  if (neverDelivered(run.taskId)) settle?.(false, { error: run.error });
  else settle?.ended?.(run);
  runEnded(run);
}

// The next message goes out only from here and only after a run of ours, never from a poll.
function runEnded(run) {
  keepRefusal(run);
  // For example, the CLI was just being updated. Such a run ends as an error or stopped, which holds the queue.
  if (neverDelivered(run.taskId)) trySettle(run.taskId, false);
  let waiting = false;
  try {
    waiting = !closing && queueOf(run.taskId).items.length > 0;
  } catch {
    tryHold(run.taskId, 'restart');
  }
  if (waiting) advanceQueue(run.taskId, { ended: true });
  else refreshState({ notifyTransitions: true }).catch(() => {});
}

/** One at a time for each task, so that two events at once cannot send two messages. */
async function advanceQueue(taskId, event) {
  if (advancing.has(taskId)) return advancing.set(taskId, event);
  try {
    for (let next = event; next; next = advancing.get(taskId)) {
      advancing.set(taskId, null);
      await sendNext(taskId, next);
    }
  } catch (err) {
    console.error(`[queue] ${err.message}`);
    tryHold(taskId, 'restart'); // how the run ended was not judged
  } finally {
    advancing.delete(taskId);
  }
  await refreshState({ notifyTransitions: true }).catch(() => {});
}

async function sendNext(taskId, { ended, force }) {
  if (ended) {
    let reason = whyHold(taskId);
    if (!reason) {
      // The transcript also knows questions that are not in the last message.
      const look = async () => (await refreshState()).tasks.find((t) => t.id === taskId);
      let task = await look();
      // The CLI's report is kept for a few seconds. One from before the end may name a request that has been
      // answered since. The first new call may join one that was already on its way, so ask up to twice.
      const outdated = () => task?.cli?.status === 'waiting' && task.cli.checkedAt <= endedAt(taskId);
      for (let i = 0; i < 2 && outdated(); i++) {
        await claudeAgents({ fresh: true });
        task = await look();
      }
      if (outdated()) reason = 'restart'; // the CLI gives no newer report: how the run ended is not known
      else if (task?.status === 'attention') reason = { decision: 'question', blocked: 'error' }[task.actionType] || '';
    }
    if (reason) return holdQueue(taskId, reason);
  }
  const { items: [first], held } = queueOf(taskId);
  if (!first || held || closing) return;
  let refused;
  let reason = 'refused';
  try {
    const { status, data } = await sendPrompt(taskId, { ...first, force }, { take: () => {
      if (closing) throw Object.assign(new Error('closing'), { code: 'queue_changed' });
      takeFirst(taskId, first.id);
      return (delivered) => trySettle(taskId, delivered);
    } });
    if (status !== 202) refused = data.error;
    if (data.code === 'external_active') reason = 'external';
  } catch (err) {
    // The user removed it or stopped meanwhile. Look again at what is left.
    if (err.code === 'queue_changed') return advancing.get(taskId) || advancing.set(taskId, {});
    refused = err.message;
  }
  // A run that started meanwhile sends it when it ends.
  if (refused && getRunState(taskId)?.status !== 'running') holdQueue(taskId, reason, refused);
}

const startedAt = Date.now();
// When our last run ended, or null while it goes on. Without one, a page from before a restart must not match.
const endedAt = (taskId) => {
  const run = getRunState(taskId);
  return run ? run.endedAt : startedAt;
};
const isAdvancing = (taskId) => advancing.has(taskId) || getRunState(taskId)?.status === 'running';

const unavailable = { status: 409, data: { code: 'source_unavailable', error: '원본 세션을 확인할 수 없습니다.' } };

/** Hands one waiting message to the run in progress instead of sending it afterwards. */
function deliverQueued(taskId, itemId) {
  const item = queueOf(taskId).items.find((entry) => entry.id === itemId) || {};
  if (item.prompt?.trim() === '') throw Object.assign(new Error('전송할 프롬프트를 입력해 주세요.'), { statusCode: 400 });
  checkDeliver(taskId, item);
  const message = takeNow(taskId, itemId);
  const settle = (delivered) => {
    // It may have been read or not, so only the user can decide whether to send it again.
    if (delivered === null) tryHold(taskId, 'unsure');
    try { settleNow(taskId, itemId, delivered === true); } catch (err) { console.error(`[queue] ${err.message}`); }
  };
  try {
    deliverNow(taskId, message, (delivered) => { settle(delivered); refreshForRun(); });
  } catch (err) {
    settle(false);
    throw err;
  }
}

/**
 * Adds (no `itemId`), removes (no `body`), releases (the ID "resume"), puts back (the ID "return") or delivers
 * waiting messages: { status, data }.
 */
async function changeQueue(id, itemId, body) {
  // A window opened right after the start still asks with the temporary ID.
  let task = latestSnapshot.tasks.find((t) => t.id === id) || latestSnapshot.tasks.find((t) => t.liveRun?.temporaryId === id);
  // The page has a text for a session whose card is gone. It has waited for the card already, so the text shows at once.
  const gone = !task && itemId === 'return' && body && Object.keys(latestSnapshot.adapters).length && /^(codex|claude|agy|new):[\w.-]{1,200}$/.test(id);
  if (gone) task = { id, recoveryOnly: true, formerIds: [loadStore().taskMeta[id]?.sourceRecord?.card?.formerIds || []].flat() };
  if (!task) return { status: 404, data: { error: 'Task not found' } };
  const refuse = (error, code) => ({ status: 409, data: { error, code } });
  if (body && task.sourceUnavailable && itemId !== 'return') return unavailable;
  let data = { ok: true };
  if (!body) {
    if (!itemId) return { status: 405, data: { error: 'Method Not Allowed' } };
    data = { item: removeFromQueue(task.id, itemId) };
  } else if (itemId === 'return') {
    returnToQueue(task.id, body, !task.recoveryOnly && !task.sourceDeleted, task.formerIds);
    if (gone) absentSince.set(id, 0);
  } else if (itemId === 'resume') {
    // The notice said that it seems to run elsewhere, and the user goes on: the same choice as for a direct message.
    const force = releaseQueue(task.id, body, endedAt(task.id)) === 'external';
    if (!isAdvancing(task.id)) await advanceQueue(task.id, { force });
  } else if (itemId) {
    deliverQueued(task.id, itemId);
  } else {
    if (task.id.startsWith('new:')) return refuse('아직 시작 중인 세션입니다. 잠시 뒤 다시 시도해 주세요.');
    const run = getRunState(task.id);
    if (run?.status === 'running' && run.scheduleRunId) return refuse('예약 실행 중');
    // It may just have ended. Sending now is the user's choice: the answer may hold a question.
    if (!isAdvancing(task.id)) return refuse('작업이 방금 끝나 대기열에 넣지 않았습니다. 결과를 확인한 뒤 전송해 주세요.', 'queue_idle');
    const message = { ...checkFollowUp(task, body), sendId: sendIdOf(body), messageId: messageIds(body)[1] };
    const before = answerAgain(task.id, body);
    if (before) return before;
    addToQueue(task.id, message);
  }
  await refreshState();
  return { status: body && !itemId ? 202 : 200, data };
}

const sends = new Map(); // ID of a message -> the request that is sending it

/** The answer for a message that was sent or queued before, from whatever tab. Nothing if it was not. */
function answerAgain(taskId, body) {
  const task = latestSnapshot.tasks.find((t) => t.id === taskId || t.liveRun?.temporaryId === taskId);
  const { taskMeta } = loadStore();
  const ids = [taskId, task?.id, ...(task?.formerIds || [])];
  const waits = (sent) => ids.some((id) => waitingIn(taskMeta[id]).some((item) => [item.sendId, item.messageId].includes(sent)));
  const arrived = (sent) => waits(sent) || ids.some((id) => messageState(id, sent) === 'arrived' || sentIn(taskMeta[id]).includes(sent));
  const all = messageIds(body);
  // `whole`: with the images that it has by now, not only those that it had when it left first.
  if (all.some(arrived)) return { status: 202, data: { ok: true, duplicate: true, queued: all.some(waits), whole: arrived(all.at(-1)), arrived: triesIn(body).filter(arrived) } };
  // The run may still end before the CLI gets it, so the page keeps the text until it has arrived.
  if (all.some((sent) => ids.some((id) => messageState(id, sent) === 'pending'))) return { status: 409, data: { code: 'send_pending', error: '이미 실행 중입니다.' } };
  return null;
}

/**
 * Two tabs can have the same text, and send it under the same ID. The second one waits for the first: what that one
 * sent or queued is not taken again, and what was refused is tried as usual. A first one that is stuck does not keep
 * the others: whichever goes on, sendPrompt and changeQueue look again right before the message leaves.
 */
async function sendOnce(taskId, body, send) {
  const ids = body ? messageIds(body) : [];
  if (!ids.length) return send();
  const underWay = () => ids.map((id) => sends.get(id)).find(Boolean);
  let timer;
  const stuck = new Promise((resolve) => { timer = setTimeout(resolve, STUCK_MS, true); });
  while (underWay() && !await Promise.race([underWay(), stuck]));
  clearTimeout(timer);
  const before = answerAgain(taskId, body);
  if (before) return before;
  const answer = send();
  const done = answer.then(() => {}, () => {});
  for (const id of ids) sends.set(id, done);
  try { return await answer; } finally { for (const id of ids) if (sends.get(id) === done) sends.delete(id); }
}

/** The page's own ID of one attempt to send. The run or the waiting message shows it, so the page can tell that it arrived. */
const sendIdOf = (body) => (typeof body.sendId === 'string' && /^[\w-]{1,64}$/.test(body.sendId) ? body.sendId : undefined);
/** That ID, and a second one if the message has other images by now than when it left first. */
const messageIds = (body) => [sendIdOf(body), sendIdOf({ sendId: body.messageId })].filter(Boolean);

/** The IDs under which it left in between, each time with other images. They only tell which images arrived. */
const triesIn = (body) => (Array.isArray(body.tries) ? body.tries : []).map((sendId) => sendIdOf({ sendId })).filter(Boolean);

/**
 * Sends a follow-up after every check that applies right now: { status, data }. `take` runs once nothing
 * can hold the message back any more, and returns what to call with whether the CLI got it.
 * With `recover`, `body` names the interrupted run to go on with, and the journal supplies the message.
 */
async function sendPrompt(taskId, body, { take, recover = false } = {}) {
  const answer = (status, data) => ({ status, data });
  let task = latestSnapshot.tasks.find((t) => t.id === taskId);
  if (!task) return answer(404, { error: 'Task not found' });
  if (task.sourceUnavailable) return unavailable;
  const request = body;
  if (recover) body = {};
  if (task.recoveryOnly) return answer(409, { error: '복구 상태가 바뀌었습니다. 다시 확인해 주세요.' });

  const preBoot = Symbol.for('clef.preBoot');
  const verify = Boolean(task[preBoot] && !body.force);
  let idle = false;
  if (task.agent === 'Codex' && !body.skipLockCheck && getRunState(task.id)?.status !== 'running') {
    // Codex refuses a second writer, so `force` cannot help here. skipLockCheck is for a check that timed out.
    const holders = await codexThreadHolders(task.rawId,{strict:recover || verify});
    idle = holders?.length === 0;
    // A conversation loaded in this dashboard's own process can be held by nobody else.
    if (!holders && (recover || !hasResident(task.id))) {
      return answer(409, { code: 'codex_unchecked', error: '다른 곳에서 열려 있는지 확인하지 못해 보내지 않았습니다.' });
    }
    if (holders?.length > 0 && !ownsProcesses(task.id, holders)) {
      return answer(409, { code: 'codex_locked', error: '다른 곳의 Codex가 이 대화를 열어 두고 있어 보낼 수 없습니다.' });
    }
  }

  // Asked first: it may wait for the CLI, and nothing may change after the checks below.
  const agy = task.source === 'agy' ? await requireAgy() : null;
  if (getRunState(task.id)?.status !== 'running') {
    // Decide on the state right now, not on a snapshot that may be several seconds old.
    if ((!body.force || (task.handoff && !body.skipHandoffCheck)) && (task.agent === 'Claude' || task.handoff)) {
      const sessions = await claudeAgents({ fresh:true, strict:recover || verify });
      if (task.agent==='Claude') {
        idle = Boolean(sessions && !sessions.has(task.rawId));
        // A cached snapshot must never overrule the fresh session list.
        if (verify && !idle) return answer(409,{code:'external_active',error:'다른 곳에서 실행 중인 세션입니다.'});
      }
      if (recover && task.agent==='Claude' && (!sessions || sessions.has(task.rawId))) {
        return answer(409,{error:'다른 곳에서 열려 있는지 확인하지 못해 보내지 않았습니다.'});
      }
    }
    const snapshot = await refreshState({ notifyTransitions: false });
    task = snapshot.tasks.find((t) => t.id === taskId) || (recover ? null : task);
    if (task?.sourceUnavailable) return unavailable;
    if (recover) {
      if (!task || snapshot.settings.readOnly || scheduler.protectedTask(task,true) ||
          snapshot.tasks.some(t=>t.id!==task.id && t.cwd===task.cwd && (t.externalActive || t.liveRun?.status==='running'))) {
        return answer(409,{error:'복구 상태가 바뀌었습니다. 다시 확인해 주세요.'});
      }
      body = journal.options(task,request);
    }
    // An unfinished pre-reboot turn is not a live process. Only a fresh,
    // successful CLI check may clear this estimate for a manual follow-up.
    const stale = verify && idle && snapshot.tasks.includes(task) && task[preBoot];
    if (!body.force && task.externalActive && !stale) {
      return answer(409, { code: 'external_active', error: '다른 곳에서 실행 중인 세션입니다.' });
    }
    if (!body.skipHandoffCheck && task.handoff?.busy) {
      return answer(409, { code: 'handoff_active', error: '연결된 세션이 같은 폴더에서 작업 중입니다.', peer: task.handoff.busy });
    }
  }

  // Checked after the waits above, so a schedule that started meanwhile is seen. A waiting message (`take`) has been
  // noted as sent since it was queued.
  const before = !take && answerAgain(task.id, body);
  if (before) return before;
  if (scheduler.protectedTask(task) || getRunState(task.id)?.status === 'running') return answer(409, { error: '이미 실행 중입니다.' });
  const settle = take?.();
  let run;
  try {
    run = startFollowUp(task, body.prompt, {
      journal,
      recovery: recover ? {
        ...body.recovery,
        check: () => !closing && !scheduler.protectedTask(task,true) &&
          !isHookCurrent(hookSignals.get(task.id),task,getRunState(task.id)) &&
          !loadStore().taskMeta[task.id]?.archived,
      } : undefined,
      agy,
      sendId: sendIdOf(body),
      messageId: messageIds(body)[1],
      owned: loadStore().taskMeta[task.id]?.origin === 'agent-clef',
      images: body.images || [],
      permissionMode: body.permissionMode || 'default',
      model: body.model || '',
      reasoningEffort: body.reasoningEffort || '',
      onUpdate: run => {
        const current = latestSnapshot.tasks.find(t => t.id === taskId);
        if (run.approval || current?.liveRun?.approval || !current) {
          refreshForRun();
          return;
        }
        current.status = 'running';
        current.liveRun = run;
        latestSnapshot.updatedAt = Date.now();
        broadcastSse(latestSnapshot);
      },
      onComplete: (run) => endRun(run, settle),
      onDelivered: () => {
        settle?.(true, { assumed: true });
        // Without the note the run still tells it, until the next one.
        for (const sent of messageIds(body)) try { markSent(taskId, sent); } catch (err) { console.error(`[sent] ${err.message}`); }
        if (sendIdOf(body)) refreshForRun();
      },
    });
  } catch (err) {
    settle?.(false);
    throw err;
  }

  markStarted(taskId);
  prevStatuses.set(taskId, 'running');
  await refreshState({ notifyTransitions: false });
  return answer(202, { run });
}

async function guarded(task, operation) {
  const release = journal.guard(fs.realpathSync(task.cwd),task.id);
  try { return await operation(); } finally { release(); }
}

/** Shows or sends what another agent is told about a task. */
async function handOver(id, { body, lang }) {
  const refuse = (status, error, code) => ({ status, data: { error, code } });
  if (latestSnapshot.settings?.readOnly) return refuse(503, 'store.json 읽기 실패 · 읽기 전용 관제');
  // Asked first: it may wait for the CLI, and nothing may change after the checks below.
  const agy = body?.agent === 'Antigravity' ? await requireAgy() : undefined;
  // Reading may take a moment too, and the session can go on meanwhile.
  const seen = (await refreshState()).tasks.find((t) => t.id === id);
  const stamp = seen && conversationStamp(seen);
  const conversation = seen && await readConversation(seen, { all: true });
  await claudeAgents({ fresh: true });
  const { tasks } = await refreshState();
  const task = seen && tasks.find((t) => t.id === id);
  if (!task || task.recoveryOnly) return refuse(404, 'Task not found');
  // A temporary ID leads nowhere once the session has its own.
  if (id.startsWith('new:')) return refuse(409, '아직 시작 중인 세션입니다. 잠시 뒤 다시 시도해 주세요.');
  if (isBusy(task)) return refuse(409, '실행 중에는 넘길 수 없습니다. 작업이 끝나거나 중단한 뒤 넘겨 주세요.', 'handoff_running');
  if (task.handoff?.busy) return refuse(409, '연결된 세션이 같은 폴더에서 작업 중입니다. 끝난 뒤 넘겨 주세요.', 'handoff_running');
  if (!task.cwd || !fs.existsSync(task.cwd)) return refuse(409, '유효한 작업 폴더 경로가 없습니다.');
  if (scheduler.protectedTask(task) || scheduler.protectedTask({ id: '', cwd: fs.realpathSync(task.cwd) })) {
    return refuse(409, '예약 실행 중');
  }
  const git = body ? null : await getTaskGitSummary(task.cwd);
  const { turns, failed, gap, missed, replaced } = conversation;
  if (failed) return refuse(500, '대화 기록을 읽지 못했습니다.', 'unreadable');
  if (!turns.length) return refuse(409, '넘길 대화가 없습니다.');
  if (!body) return { status: 200, data: buildHandoff({ turns, agent: agentName(task), git, lang, gap, missed, replaced, received: Boolean(task.handoff?.from) }) };

  // The user approved the text on the screen, so an outdated one is not replaced silently.
  if (body.digest !== conversationDigest(turns, { gap, missed }) || conversationStamp(task) !== stamp) return refuse(409, '미리보기 이후 대화가 바뀌었습니다.', 'handoff_changed');
  if (String(body.prompt || '').length > HANDOFF_PROMPT_CHARS) return refuse(413, '보낼 내용이 너무 깁니다. 추가 지시를 줄여 주세요.');
  const run = await guarded(task, () => launchNewTask({
    agent: body.agent, prompt: body.prompt, permissionMode: body.permissionMode, model: body.model,
    reasoningEffort: body.reasoningEffort, cwd: task.cwd, exactCwd: true, title: task.title, epicId: task.epicId,
  }, { agy, handoffFrom: { id: task.id, agent: agentName(task), to: agy ? 'Antigravity CLI' : body.agent, at: Date.now() } }));
  return { status: 202, data: { run } };
}

function broadcastSse(payload) {
  if (sseClients.size === 0) return;
  const data = `data: ${JSON.stringify(publicSnapshot(payload))}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) {
        chunks.push(chunk);
      } else {
        chunks = [];
        const err = new Error('요청 크기가 너무 큽니다.');
        err.statusCode = 413;
        reject(err);
      }
    });
    req.on('end', () => {
      // Decode once: a multi-byte character can be split across chunks.
      const body = Buffer.concat(chunks).toString('utf8');
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        e.statusCode = 400;
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function saveUploadedImage({ name = 'image.png', dataUrl = '' }) {
  const match = String(dataUrl).match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    const err = new Error('지원하는 이미지 형식(PNG, JPG, WebP, GIF)만 첨부할 수 있습니다.');
    err.statusCode = 400;
    throw err;
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 15 * 1024 * 1024) {
    const err = new Error('이미지 크기는 장당 15MB 이하만 가능합니다.');
    err.statusCode = 413;
    throw err;
  }
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const filename = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const fullPath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(fullPath, buf);
  return {
    name: path.basename(String(name || filename)).slice(0, 80),
    path: fullPath,
    size: buf.length,
  };
}

function runExecFile(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5000 }, (err) => {
      if (err) return reject(err);
      resolve({ ok: true });
    });
  });
}

function shellQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

function escapeAppleScript(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function openTaskTarget(task, target) {
  const hasValidCwd = Boolean(task.cwd && fs.existsSync(task.cwd));

  if (target === 'finder') {
    if (!hasValidCwd) throw new Error('유효한 작업 폴더 경로가 없습니다.');
    await runExecFile('open', [task.cwd]);
    return { ok: true, message: 'Finder에서 작업 폴더를 열었습니다.' };
  }

  if (target === 'terminal') {
    if (!hasValidCwd) throw new Error('유효한 작업 폴더 경로가 없습니다.');
    await runExecFile('open', ['-a', 'Terminal', task.cwd]);
    return { ok: true, message: '터미널에서 작업 폴더를 열었습니다.' };
  }

  if (target === 'resume') {
    const agy = task.source === 'agy' ? await requireAgy() : null;
    if (agy) {
      if (process.platform !== 'darwin') throw new Error('macOS에서만 터미널 인계를 지원합니다.');
      assertAgyTask(task);
    } else if (task.source === 'agy-external') {
      throw new Error('외부 CLI 세션은 조회만 가능합니다.');
    } else if (task.agent === 'Gemini') {
      const args = hasValidCwd ? ['-a', 'Antigravity', task.cwd] : ['-a', 'Antigravity'];
      await runExecFile('open', args);
      return { ok: true, message: 'Antigravity를 열었습니다.' };
    }

    const safeId = String(task.rawId || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) {
      throw new Error('유효한 세션 ID가 아닙니다.');
    }

    const cliCmd = agy ? `${shellQuote(agy.file)} --conversation ${safeId}` : task.agent === 'Codex' ? `codex resume ${safeId}` : `claude --resume ${safeId}`;
    const fullCmd = `cd ${shellQuote(task.cwd || '')} && ${cliCmd}`;
    const script = `tell application "Terminal"
      activate
      do script "${escapeAppleScript(fullCmd)}"
    end tell`;
    await guarded(task, () => handOff(task, () => runExecFile('osascript', ['-e', script])));
    return { ok: true, message: `터미널에서 ${agy ? 'Antigravity CLI' : task.agent} 세션을 이어서 열었습니다.` };
  }

  throw new Error('지원하지 않는 열기 대상입니다.');
}

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) || !fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
}

function parseRequestUrl(raw) {
  // Prefixing the origin keeps "//host" a path instead of a new authority.
  if (!raw?.startsWith('/')) return null;
  try {
    const url = new URL(`http://localhost:${PORT}${raw}`);
    decodeURIComponent(url.pathname);
    return url;
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  if (closing) return; // it follows a request still being answered, whose connection then closes
  openResponses.add(res);
  res.once('close', () => openResponses.delete(res));
  if (
    !isAllowedLocalRequest({
      method: req.method,
      host: req.headers.host,
      origin: req.headers.origin,
      port: PORT,
    })
  ) {
    return sendJson(res, 403, { error: 'Forbidden: cross-origin local request blocked' });
  }

  const url = parseRequestUrl(req.url);
  if (!url) return sendJson(res, 400, { error: 'Bad Request' });
  // An open window can still ask with the ID that the session had before.
  const pathname = url.pathname.replace(/^(\/api\/tasks\/)([^/]+)/, (whole, start, id) => {
    try { return start + encodeURIComponent(currentIds(latestSnapshot?.tasks || [])(decodeURIComponent(id))); } catch { return whole; }
  });

  try {
    if (req.method!=='GET' && latestSnapshot.settings?.readOnly && !pathname.endsWith('/stop')) {
      return sendJson(res,503,{error:'store.json 읽기 실패 · 읽기 전용 관제'});
    }
    if (pathname==='/api/schedules' || pathname.startsWith('/api/schedules/')) {
      if (req.method!=='GET' && (req.headers.origin!=='http://'+req.headers.host ||
          !/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))) {
        return sendJson(res,403,{error:'origin'});
      }
      const input=req.method==='GET' ? null : await readJsonBody(req,160000);
      try { return sendJson(res,200,await scheduleApi(scheduler,req.method,url,input)); }
      catch (err) { return sendJson(res,err.statusCode || 400,{error:err.statusCode ? err.message : 'invalid'}); }
    }
    if (req.method==='GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/detail')) {
      const id=decodeURIComponent(pathname.slice('/api/tasks/'.length,-'/detail'.length));
      const task=latestSnapshot.tasks.find(t=>t.id===id);
      if (!task?.scheduleRunId) return sendJson(res,404,{error:'Task not found'});
      // The dashboard hides session content in this mode, so it is not handed out here either.
      if (latestSnapshot.settings?.readOnly) return sendJson(res,503,{error:'store.json 읽기 실패 · 읽기 전용 관제'});
      return sendJson(res,200,{...withPictures(task),liveRun:getRunState(id)||task.liveRun});
    }
    if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/conversation')) {
      const id = decodeURIComponent(pathname.slice('/api/tasks/'.length, -'/conversation'.length));
      // A window opened right after the start still asks with the temporary ID.
      const task = latestSnapshot.tasks.find((t) => t.id === id)
        || latestSnapshot.tasks.find((t) => t.liveRun?.temporaryId === id);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      if (latestSnapshot.settings?.readOnly) return sendJson(res, 503, { error: 'store.json 읽기 실패 · 읽기 전용 관제' });
      const { turns, failed, partial } = await readConversation(task);
      if (failed) return sendJson(res, 500, { error: '대화 기록을 읽지 못했습니다.', code: 'unreadable' });
      return sendJson(res, 200, { partial: Boolean(partial), turns: withDocuments(turns).map(({ sent, ...turn }) => {
        const pictures = turn.role === 'assistant' ? listPictures(turn.text, task.cwd, sent) : [];
        return pictures.length ? { ...turn, pictures } : turn;
      }) });
    }
    if (req.method === 'GET' && /^\/api\/(?:pictures|documents)\//.test(pathname)) {
      // Another website could otherwise show a file from here. Older browsers do not send this header.
      if (!['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'])) return sendJson(res, 403, { error: 'Forbidden' });
      if (latestSnapshot.settings?.readOnly) return sendJson(res, 503, { error: 'store.json 읽기 실패 · 읽기 전용 관제' });
      const id = pathname.split('/')[3];
      if (pathname.startsWith('/api/documents/')) {
        const { status, ...found } = await readDocument(id);
        return status ? sendJson(res, status, { error: 'Document not available', code: status === 410 ? 'gone' : 'unreadable' }) : sendJson(res, 200, found);
      }
      const { status, type, data } = await readPicture(id);
      if (status) return sendJson(res, status, { error: 'Picture not available' });
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      return res.end(data);
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      const snap = await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, publicSnapshot(snap));
    }

    if (req.method === 'GET' && pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify(publicSnapshot(latestSnapshot))}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      // A page that reconnects does not ask for the state first.
      // One collection under way is enough: its result goes to every page.
      if (!underway(polling) && Date.now() - latestSnapshot.updatedAt >= 4000) poll().catch(() => {});
      return;
    }

    if (req.method === 'POST' && pathname === '/api/epics') {
      const body = await readJsonBody(req);
      const epic = createEpic(body);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 201, { epic });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/epics/')) {
      const epicId = decodeURIComponent(pathname.slice('/api/epics/'.length));
      deleteEpic(epicId);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/git/diff')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/git/diff'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      const file = url.searchParams.get('file') || '';
      const diff = await getTaskGitFileDiff(task.cwd, file);
      return sendJson(res, 200, diff);
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/worktree/remove')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/worktree/remove'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      if (task.source === 'agy-external') return sendJson(res, 403, { error: '외부 CLI 세션은 조회만 가능합니다.' });
      const body = await readJsonBody(req);
      if (scheduler.protectedTask(task,true)) return sendJson(res,409,{error:'예약 실행을 먼저 확인하세요.'});
      const result = await guarded(task, () => withWorktreeLock(task.cwd, () => {
        if (scheduler.protectedTask(task,true)) throw Object.assign(new Error('예약 실행 중'),{statusCode:409});
        return removeManagedWorktree(task.cwd, { force: Boolean(body.force) });
      }));
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/git')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/git'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      // Asked whenever the details open. While idle the next collection may be half a minute away.
      if (missingFolder(task.cwd) !== task.missingCwd) refreshState({ notifyTransitions: false }).catch(() => {});
      const git = await getTaskGitSummary(task.cwd);
      return sendJson(res, 200, git);
    }

    if (req.method === 'POST' && pathname === '/api/setup/rules') {
      const body = await readJsonBody(req);
      const lang = ['en', 'ko', 'ja'].includes(body.lang) ? body.lang : 'en';
      const result = applyGlobalRules({ lang });
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/hook') {
      const body = await readJsonBody(req);
      const applied = applyHookEvent(body);
      await refreshState({ notifyTransitions: true });
      return sendJson(res, 200, { ok: true, applied });
    }

    // POST skips the cache, so it stays behind the Origin check.
    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/models') {
      return sendJson(res, 200, await modelCatalog.get(url.searchParams.get('agent'), { refresh: req.method === 'POST' }));
    }

    if (req.method === 'POST' && pathname === '/api/pick-folder') {
      return sendJson(res, 200, { path: await pickFolder() });
    }

    if (req.method === 'POST' && pathname === '/api/uploads') {
      const body = await readJsonBody(req, 25 * 1024 * 1024);
      const saved = saveUploadedImage(body);
      return sendJson(res, 201, saved);
    }

    if (req.method === 'POST' && pathname === '/api/tasks/new') {
      const body = await readJsonBody(req);
      const agy = body.agent === 'Antigravity' ? await requireAgy() : undefined; // may wait, so before the check
      const folder = resolveFolder(body.cwd, { exact: body.exactCwd === true }); // the one the task would run in
      if (folder && scheduler.protectedTask({id:'',cwd:folder})) return sendJson(res,409,{error:'예약 실행 중'});
      const run = await launchNewTask(body, { agy });
      return sendJson(res, 202, { run });
    }

    if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/handoff') && ['GET', 'POST'].includes(req.method)) {
      const id = decodeURIComponent(pathname.slice('/api/tasks/'.length, -'/handoff'.length));
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      const answer = await handOver(id, { body, lang: url.searchParams.get('lang') });
      return sendJson(res, answer.status, answer.data);
    }

    const recover = pathname.endsWith('/recover');
    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && (recover || pathname.endsWith('/prompt'))) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, recover ? -'/recover'.length : -'/prompt'.length)
      );
      if (!latestSnapshot.tasks.some((t) => t.id === taskId)) return sendJson(res, 404, { error: 'Task not found' });
      const body = await readJsonBody(req);
      if (recover) {
        if (req.headers.origin !== 'http://'+req.headers.host || !/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) {
          return sendJson(res,403,{error:'origin'});
        }
        if (!body || typeof body.id!=='string') return sendJson(res,400,{error:'Bad Request'});
        if (body.dismiss === true) {
          const only = latestSnapshot.tasks.find((t) => t.id === taskId)?.recoveryOnly;
          journal.dismiss(taskId,body.id);
          if (only) putAway(taskId);
          await refreshState({notifyTransitions:false});
          return sendJson(res,200,{ok:true});
        }
        if (journal.read().some(r=>r.task===taskId && r.previous===body.id && (r.sent || !r.closed) && r.requestId && r.requestId===body.requestId)) {
          return sendJson(res,200,{ok:true});
        }
      }
      const answer = recover ? await sendPrompt(taskId, body, { recover }) : await sendOnce(taskId, body, () => sendPrompt(taskId, body));
      return sendJson(res, answer.status, answer.data);
    }

    if (pathname.startsWith('/api/tasks/') && /\/queue(\/[^/]+)?$/.test(pathname) && ['POST', 'DELETE'].includes(req.method)) {
      const [, id, itemId] = pathname.match(/^\/api\/tasks\/(.+)\/queue(?:\/([^/]+))?$/).map((part) => part && decodeURIComponent(part));
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      const answer = itemId ? await changeQueue(id, itemId, body) : await sendOnce(id, body, () => changeQueue(id, itemId, body));
      return sendJson(res, answer.status, answer.data);
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/approval')) {
      const taskId = decodeURIComponent(pathname.slice('/api/tasks/'.length, -'/approval'.length));
      const { token, allow, answer } = (await readJsonBody(req, 64 * 1024)) || {};
      if (getRunState(taskId)?.scheduleRunId) return sendJson(res,409,{error:'runId required'});
      answerApproval(taskId, token, answer ?? allow);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/stop')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/stop'.length)
      );
      if (getRunState(taskId)?.scheduleRunId) return sendJson(res,409,{error:'runId required'});
      // Held before the CLI hears of it: whatever this run still answers, the next message must not follow a stop.
      const result = stopFollowUp(taskId, null, () => {
        try { holdQueue(taskId, 'stopped'); } catch { /* stopping works without the store, and the hold counts anyway */ }
      });
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/open')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/open'.length)
      );
      let task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      const body = await readJsonBody(req);
      if (['resume','reclaim'].includes(body.target)) {
        task = (await refreshState()).tasks.find(t => t.id === taskId);
        if (!task || task.sourceUnavailable) return sendJson(res, unavailable.status, unavailable.data);
      }
      if (body.target === 'resume' && task.recoveryOnly) return sendJson(res,409,{error:'복구 상태가 바뀌었습니다. 다시 확인해 주세요.'});
      if (body.target === 'resume' && task.handoff && !body.skipHandoffCheck) {
        await claudeAgents({ fresh: true });
        const { tasks } = await refreshState();
        task = tasks.find((t) => t.id === taskId) || task;
        if (task.sourceUnavailable) return sendJson(res, unavailable.status, unavailable.data);
        if (task.handoff?.busy) {
          return sendJson(res, 409, { code: 'handoff_active', error: '연결된 세션이 같은 폴더에서 작업 중입니다.', peer: task.handoff.busy });
        }
      }
      if (body.target==='resume' && scheduler.protectedTask(task)) return sendJson(res,409,{error:'예약 실행을 먼저 확인하세요.'});
      if (body.target === 'reclaim') {
        if (task.source !== 'agy') return sendJson(res, 400, { error:'Not an agy session' });
        reclaimAgy(task);
        // The user has just done this, so there is nothing to notify about. Set before a poll can see the change.
        if (task.status === 'running') prevStatuses.set(task.id, 'attention');
        await refreshState();
        return sendJson(res, 200, {ok:true});
      }
      const result = await openTaskTarget(task, body.target);
      if (task.source === 'agy') await refreshState();
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/reviews/ack') {
      const body = await readJsonBody(req);
      const snapshot = await refreshState();
      const result = acknowledgeResults(snapshot.tasks, body || {});
      if (result.count) await refreshState();
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/reviews/undo') {
      const result = undoResults((await readJsonBody(req))?.batch);
      if (result.count) await refreshState();
      return sendJson(res, 200, result);
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/tasks/')) {
      const taskId = decodeURIComponent(pathname.slice('/api/tasks/'.length));
      const body = await readJsonBody(req);
      const meta = updateTaskMeta(taskId, body);
      if ('archived' in body) {
        // Archiving a card that only offers to resume hides what waits for it too, as the card says.
        const shown = latestSnapshot.tasks.find((t) => t.id === taskId);
        if (!body.archived) {
          if (loadStore().taskMeta[taskId]?.putAwayAt) putAway(taskId, null);
        } else if (shown?.recoveryOnly && !shown.kept) putAway(taskId);
      }
      const hook = hookSignals.get(taskId);
      if (hook && 'acknowledgedAt' in body) {
        // Undo sends back the previous value, which may be an acknowledgement of an earlier turn.
        const current = latestSnapshot.tasks.find((t) => t.id === taskId);
        hook.acknowledged = hook.status === 'attention' && meta.acknowledgedAt != null
          && meta.acknowledgedAt >= (current?.updatedAt || 0);
      }
      await refreshState({ notifyTransitions: false });
      const { sourceRecord, ...publicMeta } = meta;
      return sendJson(res, 200, { meta: publicMeta });
    }

    if (req.method === 'PATCH' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const settings = updateSettings(body);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, { settings });
    }

    if (req.method === 'GET' && pathname === '/api/prs/send') {
      return sendJson(res, 200, await prSend.preview(url.searchParams.get('url'), url.searchParams.get('lang')));
    }

    if (req.method === 'POST' && pathname.startsWith('/api/prs/')) {
      const body = await readJsonBody(req, 512 * 1024);
      if (dashboardStore().settings.readOnly) return sendJson(res, 503, { error: 'store.json 읽기 실패 · 읽기 전용 관제' });
      if (pathname === '/api/prs/settings') prWatch.configure(body || {});
      else if (pathname === '/api/prs/check') await prWatch.check();
      else if (pathname === '/api/prs/seen') {
        if (!prWatch.see(body?.url, body?.latest)) return sendJson(res, 404, { error: 'Not Found' });
      } else if (pathname === '/api/prs/send') {
        const { run } = await prSend.submit(body || {});
        return sendJson(res, 200, { prs: prView(), run });
      } else if (pathname === '/api/prs/send/cancel') prSend.cancel(body?.url, body?.id);
      else if (pathname === '/api/prs/send/retry') await prSend.retry(body?.url, body?.id);
      else if (pathname === '/api/prs/send/arrived') prSend.arrived(body?.url, body?.id);
      else return sendJson(res, 404, { error: 'Not Found' });
      return sendJson(res, 200, { prs: prView() });
    }

    if (req.method === 'POST' && pathname === '/api/notify/test') {
      const result = await sendMacNotification({
        title: 'AgentClef 알림 테스트',
        subtitle: os.hostname(),
        message: 'macOS 시스템 알림이 정상적으로 연결되었습니다.',
      });
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    sendJson(res, 405, { error: 'Method Not Allowed' });
  } catch (err) {
    if (res.headersSent) return res.destroy();
    sendJson(res, err.statusCode || 500, {
      error: err.message || 'Internal Server Error',
      code: /^(queue|pr)_/.test(err.code) ? err.code : undefined,
      needsForce: Boolean(err.needsForce),
      sent: err.sent, // the images that had arrived
    });
  }
});

server.on('connection', (socket) => {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
});

await refreshState({ notifyTransitions: false });

const pace = new PollPace({ base: POLL_INTERVAL_MS, idle: IDLE_POLL_MS });
let polling = null; // the latest poll until it ends: { at }
// The clock of the Mac can be set back, this one cannot.
const underway = (work) => Boolean(work) && performance.now() - work.at < STUCK_MS;
// Reading the store also holds the schedules back at once when it cannot be read.
const currentStamp = () => JSON.stringify(dashboardStore()) + journal.lastChange() + sourceStamp(latestSnapshot.tasks);

async function poll() {
  const own = polling = { at: performance.now() };
  try {
    // Taken first: what changes while collecting must count as a change at the next tick.
    pace.started(currentStamp());
    pace.finished(await refreshState({ notifyTransitions: true }));
  } finally {
    if (polling === own) polling = null;
  }
}

async function tick() {
  journal.retry(); // also while nothing else would be collected
  prSend.tick();
  // A collection can outlast the interval when this Mac is busy. More of them at once would only slow it
  // further. One that hangs must not stop the updates for good.
  if (underway(polling)) return;
  if (pace.isDue(latestSnapshot, currentStamp)) return poll();
  if (!sseClients.size) return;
  // Nothing to collect, but an open page shows the load of this Mac live.
  const system = await getSystemMetrics();
  latestSnapshot.system = system; // read again: a refresh may have replaced it meanwhile
  broadcastSse(latestSnapshot);
}

const pollTimer = setInterval(() => tick().catch(() => {}), POLL_INTERVAL_MS);

server.listen(PORT, '127.0.0.1', async () => {
  if (dashboardStore().settings.readOnly) console.warn('store.json 읽기 실패 · 읽기 전용 관제');
  // Only the server that got the port may own the schedules. Then show their Tasks.
  scheduler.open();
  prWatch.start();
  try { holdLeftovers(); } catch { /* tried again before anything is sent */ }
  await refreshState({notifyTransitions:false});
  console.log(`\n  🎼 AgentClef running at http://localhost:${PORT}`);
  console.log(`  Adapters:`, Object.entries(latestSnapshot.adapters)
    .map(([k, v]) => `${k}(${v.available ? v.count : 'off'})`)
    .join(' · '));
  console.log(`  Press Ctrl+C to stop.\n`);
});

// A client that stopped sending its body or reading its answer would keep the server forever.
// Local clients need milliseconds, stopping the CLIs takes about 3 seconds and launchd kills after 20.
// The timeout of a socket starts over while a body arrives or an answer that was already written drains.
const STALL_LIMIT_MS = 5000;
function cutStalled(socket) {
  const { bytesRead } = socket;
  setImmediate(() => { // a busy server first takes in what has arrived meanwhile
    const working = [...openResponses].some((res) => res.req.socket === socket && res.req.complete && !res.headersSent);
    if (working || socket.bytesRead !== bytesRead) socket.setTimeout(STALL_LIMIT_MS);
    else socket.destroy();
  });
}

function closeServer() {
  closing = true;
  clearInterval(pollTimer);
  prWatch.stop({ keepLock: true });
  server.close();
  // close() leaves kept connections open, and a page would reconnect to this server through them.
  // Ending a stream would also keep its connection, so it is cut. Other answers are finished first.
  for (const client of sseClients) {
    openResponses.delete(client);
    client.destroy();
  }
  const answering = new Set();
  for (const res of openResponses) {
    answering.add(res.req.socket);
    if (!res.headersSent) res.setHeader('Connection', 'close');
    res.once('finish', () => { const { socket } = res.req; socket.end(() => socket.destroy()); });
  }
  server.on('timeout', cutStalled); // without a listener Node would also cut a request still being worked on
  for (const socket of sockets) {
    if (answering.has(socket)) socket.setTimeout(STALL_LIMIT_MS);
    else socket.destroy();
  }
  modelCatalog.shutdown();
  closePicker();
  journal.retry(true); // the last chance to save what the disk refused; runs that end now save their own
  Promise.all([scheduler.close(),shutdown()]).catch(console.error).finally(() => prWatch.free());
}

// Ctrl+C under `npm start` arrives twice: from the terminal and, moments later, passed on by npm.
const STOP_SIGNALS = ['SIGTERM', 'SIGINT'];
const REPEAT_SIGNAL_MS = 1000;
function onStopSignal() {
  if (closing) return;
  console.log('\n  Stopping AgentClef. Press Ctrl+C again to stop right away.');
  closeServer();
  // Without a listener the system itself ends the server at the next signal, even if it hangs by then.
  // A busy server handles signals late. Those that waited are handled before the immediate runs.
  setTimeout(() => setImmediate(() => {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, onStopSignal);
  }), REPEAT_SIGNAL_MS).unref();
}
for (const signal of STOP_SIGNALS) process.on(signal, onStopSignal);
