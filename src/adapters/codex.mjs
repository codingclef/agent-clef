import { instruction, sessionTitle, attachWorkers, workerState } from './family.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  getGitInfo,
  normalizeTimestampMs,
  cachedByFile,
  finishSettings,
  cachedByDb,
  CONVERSATION_BYTES,
  CONVERSATION_HEAD_BYTES,
  MAX_TAIL_BYTES,
  DAY_MS,
  describeQueryError,
  READ_LIMIT,
  fileEnds,
  isFormatSuspect,
  openTurnStatus,
  readFullTurns,
  truncate,
  truncatePreserveLines,
  previewTurn,
  stripMarkdown,
  analyzeAssistantMessage,
  askedQuestions,
  suggestedMessage,
  pickRunningDetail,
  formatLogTime,
  writtenAt,
} from './utils.mjs';
import { isLasting, unpackEnds } from './zstd.mjs';
import { isEffort, isSafeModelId } from '../models.mjs';
import {
  answeredApprovals, callClosed, callStarted, commandEnded, commandFromInput, commandLedger, describeEscalations,
  judgeApprovals, mayStillAsk, nextTurn, noteWaits,
} from './codex-approvals.mjs';

export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const CODEX_SUBAGENT_TOOLS = new Set(['spawn_agent', 'wait', 'wait_agent']);
const CODEX_NON_APPROVAL_TOOLS = new Set([
  'update_plan',
  'spawn_agent',
  'wait',
  'wait_agent',
  'send_input',
  'read_file',
  'list_dir',
  'grep_files',
  'request_user_input',
  'request_user_input_async',
]);

export function findLatestStateDb(codexHome) {
  if (!fs.existsSync(codexHome)) return null;
  // An unreadable folder throws, so that it is not reported as "not installed".
  const entries = fs.readdirSync(codexHome);
  const stateDbs = entries
    .map((name) => {
      const m = name.match(/^state_(\d+)\.sqlite$/);
      return m ? { version: Number(m[1]), fullPath: path.join(codexHome, name) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.version - a.version);
  return stateDbs[0]?.fullPath || null;
}

const PY_QUERY_SCRIPT = `
import json, sqlite3, sys

db_path = sys.argv[1]
lookback_days = int(sys.argv[2])
limit = int(sys.argv[3])
kept = json.loads(sys.argv[4])

conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)
conn.row_factory = sqlite3.Row
cur = conn.cursor()
# Sorting long prompts in a temporary file can wait on a busy disk past the caller's time limit.
cur.execute("PRAGMA temp_store = MEMORY")

tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
if "threads" not in tables:
    print(json.dumps({"schema": sorted(tables)[:5]}))
    sys.exit(0)

cur.execute("BEGIN")
cols = {r[1] for r in cur.execute("PRAGMA table_info(threads)").fetchall()}
wanted = [
    "id", "rollout_path", "created_at", "updated_at", "source",
    "model_provider", "cwd", "name", "first_user_message", "agent_nickname", "title", "tokens_used", "archived",
    "archived_at", "git_sha", "git_branch", "git_origin_url", "attached_thread_parent_id"
]
select_cols = [c for c in wanted if c in cols]
# A prompt can be very long. The request may follow project instructions (32 KB by default), so read past them.
LONG = ("title", "first_user_message")

def field(col, table="threads"):
    return f"substr({table}.{col}, 1, 40000) AS {col}" if col in LONG else f"{table}.{col}"

fields = ", ".join(field(c) for c in select_cols)

if "source" in cols:
    rows = cur.execute(
        f"SELECT {fields} FROM threads WHERE source IS NULL OR source NOT LIKE ? ORDER BY threads.updated_at DESC LIMIT ?",
        ('{"subagent"%', limit)
    ).fetchall()
else:
    rows = cur.execute(
        f"SELECT {fields} FROM threads ORDER BY threads.updated_at DESC LIMIT ?",
        (limit,)
    ).fetchall()

# Sessions that messages still wait for keep their card, however many newer ones there are.
listed = {row["id"] for row in rows}
kept = [id for id in kept if id not in listed][:500]
if kept:
    more = f"SELECT {fields} FROM threads WHERE id IN ({','.join('?' for _ in kept)})"
    if "source" in cols:
        rows += cur.execute(more + " AND (source IS NULL OR source NOT LIKE ?)", (*kept, '{"subagent"%')).fetchall()
    else:
        rows += cur.execute(more, kept).fetchall()

workers = []
if "thread_spawn_edges" in tables:
    edge_cols = {r[1] for r in cur.execute("PRAGMA table_info(thread_spawn_edges)")}
    if {"parent_thread_id", "child_thread_id"}.issubset(edge_cols):
        roots = [row["id"] for row in rows]
        child_fields = ", ".join(field(c, "t") for c in select_cols)
        if roots:
            query = f"""
              WITH RECURSIVE family(id) AS (
                SELECT id FROM threads WHERE id IN ({','.join('?' for _ in roots)})
                UNION SELECT child_thread_id FROM thread_spawn_edges JOIN family ON parent_thread_id=family.id
              )
              SELECT {child_fields}, e.parent_thread_id FROM thread_spawn_edges e
              JOIN threads t ON t.id=e.child_thread_id JOIN family ON family.id=e.parent_thread_id
              ORDER BY t.updated_at DESC LIMIT 1000
            """
            workers = [dict(r) for r in cur.execute(query, roots)]
            nested = {r["id"] for r in workers}
            rows = [r for r in rows if r["id"] not in nested]

receipts = {}
if "thread_read_receipts" in tables:
    rcols = {r[1] for r in cur.execute("PRAGMA table_info(thread_read_receipts)").fetchall()}
    if {"thread_id", "first_unread_turn", "last_published_turn"}.issubset(rcols):
        for r in cur.execute("SELECT thread_id, first_unread_turn, last_published_turn FROM thread_read_receipts").fetchall():
            receipts[r["thread_id"]] = {
                "first_unread_turn": r["first_unread_turn"],
                "last_published_turn": r["last_published_turn"]
            }

threads = [dict(r) for r in rows] + workers
# Many long prompts together must not exceed what the caller accepts. The newest come first.
budget = 4000000
for row in threads:
    for col in LONG:
        if isinstance(row.get(col), str):
            if budget <= 0:
                row[col] = row[col][:1000]
            budget -= len(row[col])

# Presence must not depend on the card limit or the lookback window.
ids = [r[0] for r in cur.execute("SELECT id FROM threads")]
conn.close()
print(json.dumps({
    "ids": ids,
    "threads": threads,
    "receipts": receipts
}, default=str))
`;

// A session is known by the name of its plain file, in whichever form it is stored (see readEitherForm).
const plainPath = (rolloutPath) => rolloutPath?.replace(/\.jsonl\.zst$/, '.jsonl');

function queryCodexDb(dbPath, lookbackDays = 14, limit = 80, kept = []) {
  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', PY_QUERY_SCRIPT, dbPath, String(lookbackDays), String(limit), JSON.stringify(kept)],
      { ...READ_LIMIT, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err || !stdout) return resolve({ error: describeQueryError(err, stderr) });
        try {
          const out = JSON.parse(stdout);
          for (const row of out.threads || []) row.rollout_path = plainPath(row.rollout_path);
          resolve(out.threads ? out : { error: { reasonCode: 'schema', reason: 'threads table not found' } });
        } catch (e) {
          resolve({ error: { reasonCode: 'db', reason: e.message } });
        }
      }
    );
  });
}

const TURN_EVENTS = new Set(['task_started', 'task_complete', 'turn_aborted', 'user_message', 'agent_message', 'error']);

function isCodexTurn(obj) {
  const p = obj.payload;
  if (!p) return false;
  if (obj.type === 'event_msg') {
    return TURN_EVENTS.has(p.type) || (p.type === 'item_completed' && /^(User|Agent)Message$/.test(p.item?.type));
  }
  return obj.type === 'response_item' && ((p.type === 'message' && p.role === 'assistant') || isCall(p) || isCallOutput(p));
}
// Tool records are recognized by shape: Codex renames its tools and adds new call kinds.
const isCall = (p) => p.type === 'function_call' || (/_call$/.test(p.type || '') && Boolean(p.call_id));
const isCallOutput = (p) => /_call_output$/.test(p.type || '');
const isTurnBoundary = (obj) => obj.type === 'event_msg' &&
  ['task_started', 'task_complete', 'turn_aborted'].includes(obj.payload?.type);
const QUESTION_REPLY_RE = /<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>/i;

// An answer does not end the search for the instruction: the same turn may have asked more than was answered.
const isCodexPrompt = (obj) => {
  if (obj.type !== 'event_msg' || (obj.payload?.type !== 'user_message' && obj.payload?.item?.type !== 'UserMessage')) return false;
  const raw = obj.payload.item ? itemText(obj.payload.item) : obj.payload.message;
  return Boolean(instruction(raw)) && !QUESTION_REPLY_RE.test(raw);
};

function itemText(item) {
  return (Array.isArray(item?.content) ? item.content : [])
    .map((part) => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
}

// `request_user_input` holds the turn until it is answered. The asynchronous one returns at once and
// Codex works on; the answer comes later as a user message that names the question.
const ASK_TOOLS = new Set(['request_user_input', 'request_user_input_async']);

/** The questions of `asked` that are still open after the user wrote `raw`. */
function unanswered(asked, raw) {
  const reply = String(raw || '').match(QUESTION_REPLY_RE);
  // Any other instruction moves on from the questions, also one that is only an image. Machine notes do not.
  if (!reply) return instruction(raw) || !raw?.trim() ? [] : asked;
  try {
    const ids = JSON.parse(reply[1]).map((item) => JSON.parse(item.questionItemId));
    return asked.filter((q) => !ids.some(([, callId, index]) => callId === q.callId && index === q.index));
  } catch {
    return [];
  }
}

export function extractCodexRolloutSummary(rolloutPath) {
  return rolloutPath ? cachedByFile(rolloutPath, parseCodexRollout) : parseCodexRollout('');
}

const SUMMARY_BYTES = 32 * 1024 * 1024;
const FIRST_LINE_BYTES = 512 * 1024; // it also holds the instructions, which can be long

/**
 * Codex compresses a rollout to .jsonl.zst a week after it was last written, and unpacks it before
 * the thread goes on. The database mostly keeps naming the .jsonl, but it can name the .zst, so the
 * path is made plain when it is read. The new file always appears before the old one goes, so when
 * neither is found the plain one has just come back, or both were deleted.
 */
async function readEitherForm(rolloutPath, readPlain, readPacked) {
  const isGone = (result) => result.missing || result.failed === 'ENOENT';
  const plain = readPlain(rolloutPath);
  if (!rolloutPath || !isGone(plain)) return plain;
  const packed = await readPacked(`${rolloutPath}.zst`);
  return isGone(packed) ? readPlain(rolloutPath) : packed;
}

const summarizeRollout = (rolloutPath) => readEitherForm(rolloutPath, extractCodexRolloutSummary,
  (packed) => cachedByFile(packed, parsePackedRollout, rolloutPath));

async function parsePackedRollout(packed) {
  const result = emptyRollout();
  try {
    // The compressed file keeps the time of the original.
    result.lastActivityMs = fs.statSync(packed).mtimeMs;
    return parseRecords(result, await unpackEnds(packed, { head: FIRST_LINE_BYTES, tail: SUMMARY_BYTES }));
  } catch (err) {
    const failed = err.code || 'EIO';
    return { ...unreadRollout(result, failed), lasting: isLasting(failed) };
  }
}

// Thread settings carry a permission profile instead of the sandbox policy that turns have.
function isReadOnly({ sandbox_policy: sandbox, permission_profile: profile }) {
  if (sandbox) return sandbox.type === 'read-only';
  const files = profile?.type === 'managed' && profile.file_system;
  return Boolean(files) && files.type === 'restricted' && Array.isArray(files.entries) && files.entries.length > 0 &&
    files.entries.every((entry) => ['read', 'none', 'deny'].includes(entry?.access));
}

const threadSettings = (obj) => (obj.type === 'turn_context' ? obj.payload : obj.payload?.thread_settings);

function readSettings(ends, tail, unreadable) {
  let { records } = tail;
  // Settings are written when a turn starts, so a long turn can leave them outside of what was read.
  if (!tail.complete && !records.some(threadSettings)) {
    const more = ends.tail({ relevant: (obj) => Boolean(threadSettings(obj)), want: 1 });
    records = more.records;
    unreadable ||= !more.found && !more.complete;
  }
  const last = { model: '', reasoningEffort: '' };
  for (const settings of records.map(threadSettings)) if (settings) noteSettings(last, settings);
  return finishSettings(last, unreadable);
}

function noteSettings(last, settings) {
  if (isSafeModelId(settings.model)) {
    const effort = settings.effort ?? settings.reasoning_effort;
    last.model = settings.model;
    last.reasoningEffort = isEffort(effort) ? effort : '';
  }
  // Wider sandboxes depend on folders and reviewers that a follow-up cannot repeat exactly, so they are not named.
  if (settings.sandbox_policy || settings.permission_profile) last.permissionMode = isReadOnly(settings) ? 'readonly' : '';
}

function emptyRollout() {
  return {
    logs: [],
    recentTurns: [],
    lastActivityMs: 0, // when the file was written
    lastRecordMs: 0, // what the records say themselves
    hasError: false,
    lastRole: null,
    turnCompleted: false,
    lastEntryIsPendingTool: false,
    lastEntryIsSubagentWait: false,
    pendingToolLabel: '',
    summary: '',
    currentTurnSummary: '',
    fullSummary: '',
    rawLastAssistant: '',
    lastUserPrompt: '',
    lastToolName: '',
    lastToolDetail: '',
    progress: null,
    turnStarted: false, // true only when the record marks where turns begin and end
    openTools: [],
    commands: commandLedger(),
    asksUser: false,
    unreadable: false,
    suspect: false,
    asked: [], // { callId, index, blocking, ...question } without an answer
    version: '',
    cachedShare: 0,
    lastSettings: { model: '', reasoningEffort: '', permissionMode: '' },
  };
}

const unreadRollout = (result, failed) => ({ ...result, failed, lastSettings: { ...result.lastSettings, unknown: true } });

function parseCodexRollout(rolloutPath) {
  const result = emptyRollout();
  if (!rolloutPath) return result;

  try {
    const stat = fs.statSync(rolloutPath, { throwIfNoEntry: false });
    // A deleted rollout has nothing to say; one that cannot be read must not look finished.
    if (!stat) return { ...result, missing: true };
    result.lastActivityMs = stat.mtimeMs;
  } catch (err) {
    return unreadRollout(result, err.code);
  }
  return parseRecords(result, fileEnds(rolloutPath));
}

/** Fills `result` with what the records at the end of a rollout say. */
function parseRecords(result, ends) {
  const tail = ends.tail({ relevant: isCodexTurn, isPrompt: isCodexPrompt, want: 30,
    // Up to the start of the turn, also when it has ended: it may have asked something early on.
    isBoundary: (obj) => isTurnBoundary(obj) && obj.payload.type === 'task_started',
    // A turn that began with an answer needs the one before it, however much was written since.
    promptBytes: MAX_TAIL_BYTES });
  if (tail.failed) return unreadRollout(result, tail.failed);
  // Without a boundary in a partly read file, the current turn is longer than what was read.
  const longTurn = !tail.complete && !tail.records.some(isTurnBoundary);
  const hasBoundaries = longTurn || tail.records.some(isTurnBoundary);
  result.turnStarted = longTurn;
  const parsedLogs = [];
  const openTools = new Map(); // call_id -> { name, label, startedAt, ...describeEscalations() }
  let policy = '';
  let reviewer = '';

  function say(role, text, ts, timeTag) {
    const plain = stripMarkdown(text);
    if (!plain) return;
    if (role === 'user') {
      const plainUser = truncate(plain, 260);
      // The same prompt can be recorded both as an event and as an item.
      const last = result.recentTurns.at(-1);
      result.lastUserPrompt = truncate(plainUser, 100);
      if (last?.role === 'user' && last.text === plainUser) return;
      result.recentTurns.push({ role, text: plainUser, time: ts ? formatLogTime(ts) : '' });
      parsedLogs.push(`${timeTag} 👤 ${truncate(text, 110)}`.trim());
      return;
    }
    const msg = truncate(plain, 160);
    const turn = previewTurn(text, 280);
    result.rawLastAssistant = text;
    result.summary = msg;
    result.currentTurnSummary = msg;
    result.fullSummary = truncatePreserveLines(text, 2000);
    const last = result.recentTurns.at(-1);
    if (last?.role === 'assistant' && last.text === turn.text && last.tables === turn.tables && last.pictures === turn.pictures) return;
    result.recentTurns.push({ role, ...turn, time: ts ? formatLogTime(ts) : '' });
    parsedLogs.push(`${timeTag} ${msg}`.trim());
  }

  function beginUserTurn() {
    result.lastRole = 'user';
    result.turnCompleted = false;
    result.hasError = false;
    result.progress = null;
    result.lastToolName = '';
    result.lastToolDetail = '';
    result.currentTurnSummary = '';
    // A message sent while a command runs steers the same turn; the command goes on.
    if (!hasBoundaries) {
      openTools.clear();
      result.commands = commandLedger();
    }
  }

  for (const obj of tail.records) {
    try {
      const ts = normalizeTimestampMs(obj.timestamp || obj.ts || obj.created_at);
      result.lastRecordMs = Math.max(result.lastRecordMs, ts);
      const timeTag = ts ? `[${formatLogTime(ts)}]` : '';
      const settings = threadSettings(obj);
      if (settings) {
        policy = typeof settings.approval_policy === 'string' ? settings.approval_policy : policy;
        reviewer = settings.approvals_reviewer || reviewer;
      }

      if (obj.type === 'event_msg' && obj.payload) {
        const p = obj.payload;
        if (p.type === 'turn_aborted' && p.reason === 'interrupted') {
          // The user pressed Escape: the turn is over, not failed.
          result.turnCompleted = true;
          result.asked = [];
          openTools.clear();
          result.commands = commandLedger(); // this also stops scripts in the background
          parsedLogs.push(`${timeTag} ⏹ 중단됨`.trim());
        } else if (p.type === 'error' || p.type === 'turn_aborted') {
          result.hasError = true;
          if (p.type === 'turn_aborted') result.turnCompleted = true;
          openTools.clear();
          result.commands = p.type === 'error' ? nextTurn(result.commands, ts) : commandLedger();
          const rawMsg = p.message || p.reason || p.type;
          result.rawLastAssistant = rawMsg;
          const msg = truncate(stripMarkdown(rawMsg), 160);
          parsedLogs.push(`${timeTag} ❌ ${msg}`.trim());
          result.summary = msg;
          result.fullSummary = truncatePreserveLines(rawMsg, 2000);
        } else if (p.type === 'token_count') {
          const usage = p.info?.total_token_usage;
          if (usage?.total_tokens > 0) result.cachedShare = (usage.cached_input_tokens || 0) / usage.total_tokens;
        } else if (p.type === 'item_completed' && p.item?.type === 'CommandExecution') {
          commandEnded(result.commands, p.item);
        } else if (p.type === 'task_started') {
          result.turnStarted = true;
          result.turnCompleted = false;
          openTools.clear();
          result.commands = nextTurn(result.commands, ts);
        } else if (p.type === 'agent_message' || (p.type === 'item_completed' && p.item?.type === 'AgentMessage')) {
          const text = p.item ? itemText(p.item) : p.message;
          if (text?.trim()) {
            result.lastRole = 'assistant';
            result.hasError = false;
            say('assistant', text, ts, timeTag);
          }
        } else if (p.type === 'user_message' || (p.type === 'item_completed' && p.item?.type === 'UserMessage')) {
          const raw = p.item ? itemText(p.item) : p.message;
          const text = instruction(raw);
          result.asked = unanswered(result.asked, raw);
          if (text) {
            beginUserTurn();
            say('user', text, ts, timeTag);
          }
        } else if (p.type === 'task_complete') {
          result.lastRole = 'assistant';
          result.turnStarted = true;
          result.turnCompleted = true;
          result.hasError = false;
          openTools.clear();
          parsedLogs.push(`${timeTag} ✅ 작업 턴 완료`.trim());
        }
      } else if (obj.type === 'response_item' && obj.payload) {
        const p = obj.payload;
        if (p.type === 'message' && p.role === 'assistant') {
          result.lastRole = 'assistant';
          const textPart = Array.isArray(p.content)
            ? p.content.find((c) => c.type === 'output_text' || c.type === 'text')?.text
            : '';
          if (textPart?.trim()) say('assistant', textPart, ts, timeTag);
        } else if (isCallOutput(p)) {
          if (p.call_id) {
            const closed = openTools.get(p.call_id);
            // The result is the answer, unless it only confirms that the user is being asked.
            const waits = /accepted\W+true/.test(JSON.stringify(p.output) || '');
            result.asked = result.asked.filter((q) => q.callId !== p.call_id || (!q.blocking && waits));
            openTools.delete(p.call_id);
            callClosed(result.commands, closed, p.output, ts);
          }
          else if ([...openTools.keys()].every((id) => id.startsWith('#'))) openTools.clear();
        } else if (isCall(p)) {
          const name = p.name || p.type.replace(/_call$/, '');
          const input = p.arguments ?? p.input;
          const tool = { name, label: name, id: p.call_id, startedAt: ts, ...describeEscalations(input, name) };
          openTools.set(p.call_id || `#${openTools.size}`, tool);
          callStarted(result.commands, tool);
          result.hasError = false; // still working after a retried error
          result.lastToolName = name;
          result.lastToolDetail = '';
          let args = input;
          try { if (typeof input === 'string') args = JSON.parse(input); } catch { args = { cmd: commandFromInput(input) }; }
          if (ASK_TOOLS.has(name)) {
            const blocking = name === 'request_user_input';
            // The position in the call is what an answer refers to.
            const list = Array.isArray(args?.questions) ? args.questions : [];
            result.asked.push(...list.flatMap((q, index) =>
              askedQuestions([q]).map((question) => ({ ...question, askedAt: ts, callId: p.call_id, index, blocking }))));
          }
          if (name === 'update_plan' && Array.isArray(args?.plan) && args.plan.length > 0) {
            const doneCount = args.plan.filter((s) => s.status === 'completed').length;
            const active = args.plan.find((s) => s.status === 'in_progress') || args.plan.find((s) => s.status === 'pending');
            result.progress = {
              done: doneCount,
              total: args.plan.length,
              currentStep: active?.step ? truncate(active.step, 100) : '',
            };
          } else if (args?.cmd || args?.command) {
            const cmdText = Array.isArray(args.command) ? args.command.join(' ') : String(args.cmd || args.command);
            tool.label = truncate(cmdText, 100);
            result.lastToolDetail = truncate(cmdText, 60);
          } else if (typeof args?.path === 'string' && args.path.trim()) {
            result.lastToolDetail = path.basename(args.path.trim()) || args.path.trim();
          }
          parsedLogs.push(`${timeTag} 🔧 ${name}`.trim());
        }
      }
    } catch {
      // skip malformed line
    }
  }

  result.asksUser = reviewer === 'user' && Boolean(policy) && policy !== 'never';
  for (const tool of openTools.values()) {
    // Only a call that must leave the sandbox, reviewed by the user, stops for an approval.
    tool.approval = !policy || !reviewer ? 'unknown'
      : tool.escalated && result.asksUser ? 'user' : 'none';
  }
  result.openTools = [...openTools.values()];
  noteWaits(result.commands, result.openTools);
  const approvable = result.openTools.find((tool) => !CODEX_NON_APPROVAL_TOOLS.has(tool.name));
  result.lastEntryIsPendingTool = Boolean(approvable);
  result.lastEntryIsSubagentWait = result.openTools.length > 0 && !approvable &&
    result.openTools.some((tool) => CODEX_SUBAGENT_TOOLS.has(tool.name));
  result.pendingToolLabel = (result.openTools.find((tool) => tool.approval === 'user') || approvable)?.label || '';
  // New event kinds are routine; a transcript in which no turn can be found at all is not.
  result.unreadable = tail.capped || (tail.complete && tail.lines >= 10 && tail.found === 0);
  result.lastSettings = readSettings(ends, tail, result.unreadable);
  result.suspect = !result.unreadable && isFormatSuspect(looksChanged, tail.records);
  if (result.suspect) result.version = readVersion(ends);
  result.logs = parsedLogs.slice(-8);
  result.recentTurns = result.recentTurns.slice(-6);
  return result;
}

function codexMessages(obj) {
  const p = obj.payload;
  if (obj.type === 'response_item' && p?.type === 'message' && p.role === 'assistant') {
    const text = itemText(p);
    return text.trim() ? [{ role: 'assistant', text }] : [];
  }
  if (obj.type !== 'event_msg' || !p) return [];
  const item = p.type === 'item_completed' ? p.item : null;
  const raw = item ? itemText(item) : p.message;
  if (p.type === 'agent_message' || item?.type === 'AgentMessage') {
    return raw?.trim() ? [{ role: 'assistant', text: raw }] : [];
  }
  if (p.type !== 'user_message' && item?.type !== 'UserMessage') return [];
  const text = instruction(raw);
  return text ? [{ role: 'user', text }] : [];
}

// Calls whose results have a name we know. How other kinds report theirs, or whether they do, is not known.
const CALLS_WITH_OUTPUT = new Set(['function_call', 'custom_tool_call']);

/**
 * Records can keep a shape we know while the part that decides the state was renamed. Unknown kinds
 * are routine, so look only for what cannot happen as long as the current turn is understood.
 */
function looksChanged(records) {
  let open = false; // a turn started and has not ended
  let unfinished = 0; // turns in a row that were answered and followed by another one without having ended
  let replied = false; // the model wrote something and called nothing after it
  let answered = false; // and that response was complete, so the turn has to end
  let startSeen = false;
  let any = false;
  let said = false;
  let oddEnd = false;
  let calls = new Set();
  let newRound = true;
  let rounds = 0; // times the model went on although none of its calls had a result
  let orphans = 0;
  for (const obj of records) {
    const p = obj.payload;
    if (!p) continue;
    if (isTurnBoundary(obj)) {
      const starts = p.type === 'task_started';
      // A turn that was cut off before its answer is a crash, not a change.
      unfinished = starts && open && answered ? unfinished + 1 : 0;
      replied = answered = false;
      open = starts;
      startSeen ||= starts;
      // The end repeats the answer, so the answer itself must have been found before it.
      oddEnd = p.type === 'task_complete' && any && !said && hasText(p.last_agent_message);
      said = false;
      calls = new Set();
      newRound = true;
      rounds = orphans = 0;
    } else if (obj.type === 'event_msg' && !TURN_EVENTS.has(p.type) && hasText(p.last_agent_message)) {
      oddEnd = true; // the end of a turn under another name
    } else if (p.type === 'token_count') {
      newRound = true; // a response of the model is complete; the next one needs the results of its calls
      answered = replied;
    } else if (obj.type === 'response_item' && isCallOutput(p)) {
      if (calls.has(p.call_id)) rounds = 0;
      else if (p.call_id && startSeen) orphans++;
      replied = answered = false;
    } else if (obj.type === 'response_item' && isCall(p) && p.call_id) {
      calls.add(p.call_id);
      replied = answered = false;
      if (CALLS_WITH_OUTPUT.has(p.type)) {
        if (newRound) rounds++;
        newRound = false;
      }
    } else if (codexMessages(obj).some((message) => message.role === 'assistant')) {
      said = replied = true;
    }
    any ||= isCodexTurn(obj);
  }
  // Once can be a crash at an odd moment. Twice in a row is a pattern.
  return oddEnd || unfinished >= 2 || rounds >= 2 || orphans >= 2;
}

const hasText = (value) => typeof value === 'string' && Boolean(value.trim());

function readVersion(ends) {
  for (const line of ends.head(FIRST_LINE_BYTES, 1)) {
    try {
      const version = JSON.parse(line).payload?.cli_version;
      if (typeof version === 'string') return version;
    } catch {
      // cut off or not JSON
    }
  }
  return '';
}

// Which message a record holds, and whether its text can be found. Null for any other record.
function codexCopy(obj) {
  const p = obj.payload;
  if (obj.type === 'response_item' && p?.type === 'message' && p.role === 'assistant') {
    return { role: 'assistant', kind: 'response', known: isKnownContent(p.content) };
  }
  if (obj.type !== 'event_msg' || !p) return null;
  const item = p.type === 'item_completed' ? p.item : null;
  if (p.type === 'user_message' || p.type === 'agent_message') {
    return { role: p.type === 'user_message' ? 'user' : 'assistant', kind: 'event',
      known: typeof p.message === 'string' || Boolean(p.images?.length || p.local_images?.length) };
  }
  if (item?.type !== 'UserMessage' && item?.type !== 'AgentMessage') return null;
  return { role: item.type === 'UserMessage' ? 'user' : 'assistant', kind: 'item', known: isKnownContent(item.content) };
}

// Only an attachment may come without text.
const isKnownContent = (content) => Array.isArray(content) && (content.length === 0 ||
  content.some((part) => typeof part?.text === 'string') || content.every((part) => /image|file|audio/i.test(part?.type || '')));

/** Messages none of whose copies can be read. Copies stand together, each recorded in its own way. */
function codexMissed(records) {
  let count = 0;
  let copies = new Map(); // kind of record -> whether that copy of the current message can be read
  let role = '';
  const next = () => {
    if (copies.size && ![...copies.values()].some(Boolean)) count++;
    copies = new Map();
  };
  for (const obj of records) {
    const copy = codexCopy(obj);
    if (!copy) {
      if (isTurnBoundary(obj) || (obj.type === 'response_item' && obj.payload && isCall(obj.payload))) next();
      continue;
    }
    if (copy.role !== role || copies.has(copy.kind)) next();
    role = copy.role;
    copies.set(copy.kind, copy.known);
  }
  next();
  return count;
}

export function readCodexConversation(rolloutPath, { all } = {}) {
  // The same message can be recorded as an event, as an item and as a response.
  const options = { all, messages: codexMessages, isKnown: isCodexTurn, missed: codexMissed, copies: 3 };
  return readEitherForm(rolloutPath, (file) => {
    const read = readFullTurns(file, options);
    // Both ends are read one after the other. If it was compressed in between, the start is missing.
    return fs.existsSync(file) ? read : { turns: [], failed: 'ENOENT' };
  }, async (packed) => {
    try {
      const ends = await unpackEnds(packed, { head: CONVERSATION_HEAD_BYTES, tail: CONVERSATION_BYTES });
      return readFullTurns(packed, { ...options, ends });
    } catch (err) {
      return { turns: [], failed: err.code || 'EIO' };
    }
  });
}

const ASK_AFTER_MS = 15 * 1000;
const waitingFor = (question) => `답변 대기 중: ${question.question}`;

const plainAsks = (rollout) => rollout.openTools.filter((tool) => tool.approval === 'user' && !tool.script);

function classifyCodex(rollout, ageMs, hasUnread, answered = new Map()) {
  if (rollout.unreadable || rollout.failed) {
    if (ageMs < DAY_MS) return { status: 'attention', unreadable: true };
    return { status: hasUnread ? 'attention' : 'done' }; // unread is what the database says
  }
  const finished = () => ({ status: rollout.hasError || hasUnread ||
    (rollout.lastRole === 'assistant' && ageMs < DAY_MS) ? 'attention' : 'done' });
  if (rollout.turnCompleted || rollout.hasError) return finished();

  const hasOpenTool = rollout.openTools.length > 0;
  const blocking = rollout.asked.find((q) => q.blocking);
  if (blocking && ageMs < DAY_MS) return { status: 'attention', turnActive: true, question: waitingFor(blocking) };
  if (ageMs >= ASK_AFTER_MS && ageMs < DAY_MS) {
    const { waiting, unknown } = rollout.asksUser ? judgeApprovals(plainAsks(rollout), rollout.commands, answered) : {};
    if (waiting) return { status: 'attention', turnActive: true, question: `실행 승인 대기 중: ${truncate(waiting, 100)}` };
    // Scripts in the background say nothing about a turn that stopped without an open tool.
    if (unknown && (hasOpenTool || ageMs < 5 * 60 * 1000)) return { status: 'running', statusBasis: 'estimate', turnActive: true };
  }
  const mayAsk = rollout.lastEntryIsPendingTool && rollout.openTools.some((tool) => tool.approval === 'unknown');
  // Older records do not mark turn boundaries, so a reply there may already be the final one.
  const quietAfter = mayAsk ? 15 * 1000 : hasOpenTool ? 30 * 60 * 1000
    : rollout.turnStarted || rollout.lastRole === 'user' ? 5 * 60 * 1000 : 45 * 1000;
  const open = openTurnStatus({ ageMs, hasOpenTool, quietAfter });
  if (open.status === 'stalled' || open.status === 'done') return finished();
  return { ...open, turnActive: ageMs < 30 * 60 * 1000 };
}

/**
 * PIDs of the processes that keep this thread open. Codex lets one process at a time write to a
 * thread and holds a lock file open for as long as it is loaded, even between turns, so resuming
 * it from another process fails. Returns [] when nobody holds it or lsof is missing,
 * and null when lsof did not answer in time. It takes well under a second, but several on a very busy computer.
 */
export function codexThreadHolders(rawId, { homeDir = CODEX_HOME, strict = false } = {}) {
  const file = path.join(homeDir, 'thread-writer-locks', `${rawId}.lock`);
  if (!/^[a-zA-Z0-9_-]+$/.test(String(rawId || ''))) return Promise.resolve(strict ? null : []);
  try { fs.statSync(file); }
  catch (err) { return Promise.resolve(strict && err.code!=='ENOENT' ? null : []); }
  // A login service may start without /usr/sbin, where macOS keeps lsof.
  const env = { ...process.env, PATH: `${process.env.PATH || ''}${path.delimiter}/usr/sbin` };
  return new Promise((resolve) => {
    execFile('lsof', ['-t', '--', file], { env, timeout: 10000, killSignal: 'SIGKILL' }, (err, stdout) => {
      const pids = String(stdout || '').split('\n').map(Number).filter((pid) => pid > 0);
      resolve((err?.killed || (strict && err && err.code !== 1)) && !pids.length ? null : pids);
    });
  });
}

/**
 * When something last happened in the session. Codex sets the times of the file and in the database to
 * now when a session is unarchived. An old question must not become a new one by that. Otherwise the
 * times are at most a moment apart, and that of the file stays the one that confirmations refer to.
 */
function lastActive(row, rollout) {
  const touched = Math.max(normalizeTimestampMs(row.updated_at) || normalizeTimestampMs(row.created_at), rollout.lastActivityMs || 0);
  return rollout.lastRecordMs && touched - rollout.lastRecordMs > 5000 ? rollout.lastRecordMs : touched;
}

let listedRollouts = [];
/** The rollouts of all sessions and subagents in the database, also of those that are not shown. */
export const codexRollouts = () => listedRollouts;

/** Nothing was said in this thread yet. A record that is gone says nothing against it, one that cannot be read does. */
function isUntouched(row, rollout) {
  if (row.first_user_message || Number(row.tokens_used) > 0 || rollout.unreadable) return false;
  if (rollout.failed && rollout.failed !== 'ENOENT') return false;
  return !(rollout.lastRole || rollout.turnStarted || rollout.openTools.length || rollout.hasError);
}

/** `keepIds` holds the IDs of cards that stay whatever their age, because messages wait for them. */
export async function fetchCodexTasks({ lookbackDays = 14, homeDir = CODEX_HOME, keepIds = new Set() } = {}) {
  const failed = ({ reasonCode, reason }) => ({ available: false, state: 'error', reasonCode, reason, tasks: [] });
  let dbPath;
  try {
    dbPath = findLatestStateDb(homeDir);
  } catch (err) {
    return failed({ reasonCode: 'permission', reason: err.code || err.message });
  }
  if (!dbPath) {
    return { available: false, state: 'missing', reason: '~/.codex/state_*.sqlite not found', tasks: [] };
  }

  const keptIds = [...keepIds].filter((id) => id.startsWith('codex:')).map((id) => id.slice('codex:'.length)).sort();
  const { threads: rows, receipts, ids, error } = await cachedByDb(dbPath, [lookbackDays, 80, keptIds],
    () => queryCodexDb(dbPath, lookbackDays, 80, keptIds));
  if (error) {
    return failed(error);
  }
  listedRollouts = rows.map((row) => row.rollout_path).filter(Boolean);

  const now = Date.now();
  const cutoffMs = now - lookbackDays * DAY_MS;
  // Apply the same window before both approval lookup and transcript reads.
  // A live rollout can be newer than the thread index.
  const isShown = async (row) => {
    const updated = normalizeTimestampMs(row.updated_at) || normalizeTimestampMs(row.created_at);
    if (!updated || updated >= cutoffMs) return true;
    if (!row.parent_thread_id) return Boolean(row.archived) || keepIds.has(`codex:${row.id}`);
    if (row.archived || !row.rollout_path) return false;
    try {
      if (writtenAt(row.rollout_path) < cutoffMs) return false;
      const live = await summarizeRollout(row.rollout_path);
      return !live.turnCompleted && !live.hasError && (live.turnStarted || live.openTools.length > 0 || live.lastRole === 'user');
    } catch {
      return false;
    }
  };
  const threads = [];
  // Parents are changed below, and the query result is shared.
  for (const row of rows) if (await isShown(row)) threads.push({ ...row });
  // An expired session in between is not shown, but its live descendants move up to the nearest one that is.
  const kept = new Set(threads.map(row => row.id));
  const parentOf = new Map(rows.map(row => [row.id, row.parent_thread_id]));
  for (const row of threads) {
    const seen = new Set([row.id]);
    let parent = row.parent_thread_id;
    while (parent && !kept.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      parent = parentOf.get(parent);
    }
    if (parent && kept.has(parent)) row.parent_thread_id = parent;
  }
  // Codex archives the subagents together with their session. One that was archived alone asks nothing.
  const byId = new Map(threads.map((row) => [row.id, row]));
  const isPutAway = (row) => {
    if (!row.archived) return false;
    let root = row;
    for (const seen = new Set(); byId.has(root.parent_thread_id) && !seen.has(root.id);) {
      seen.add(root.id);
      root = byId.get(root.parent_thread_id);
    }
    return !root.archived;
  };
  const tasks = [];
  const workers = [];
  let unreadable = 0;
  const readErrors = [];
  let lasting = 0;

  // Answers are looked up and kept for as long as the call is open, also while the session is busy.
  const waiting = new Map();
  for (const row of threads) {
    const rollout = await summarizeRollout(row.rollout_path);
    const { turnCompleted } = rollout;
    const age = now - lastActive(row, rollout);
    const asked = (rollout.asksUser ? [...plainAsks(rollout), ...rollout.commands.scripts.filter(mayStillAsk)] : [])
      .filter((tool) => tool.startedAt);
    if (turnCompleted || !asked.length || age >= DAY_MS) continue;
    waiting.set(row.id, Math.floor(Math.min(...asked.map((tool) => tool.startedAt)) / 1000));
  }
  const answers = await answeredApprovals(homeDir, waiting);

  for (const row of threads) {
    const createdAt = normalizeTimestampMs(row.created_at);

    const rollout = await summarizeRollout(row.rollout_path);
    // A side chat is a thread of its own, attached to the one it was opened from.
    const openedFrom = !row.parent_thread_id && row.attached_thread_parent_id;
    if (openedFrom && isUntouched(row, rollout)) continue;
    const effectiveUpdatedAt = lastActive(row, rollout);
    const recorded = { at: rollout.lastRecordMs || effectiveUpdatedAt, shownAs: effectiveUpdatedAt };
    const ageMs = now - effectiveUpdatedAt;

    const receipt = receipts[row.id];
    const hasUnread =
      receipt &&
      receipt.first_unread_turn != null &&
      receipt.last_published_turn != null &&
      Number(receipt.first_unread_turn) <= Number(receipt.last_published_turn);


    const sourceArchived = Boolean(row.archived);

    // The state is that of the session also while it is archived: the user can restore the card here.
    const state = isPutAway(row) ? { status: 'done' } : classifyCodex(rollout, ageMs, hasUnread, answers.get(row.id));
    let { status } = state;
    if (rollout.failed) {
      readErrors.push(rollout.failed);
      if (rollout.lasting) lasting++;
    } else if (state.unreadable && !sourceArchived) unreadable++;

    // An open question outlives the turn that asked it.
    const asked = rollout.hasError || state.unreadable ? [] : rollout.asked;
    const analysis = analyzeAssistantMessage(rollout.rawLastAssistant, {
      forcedQuestion: state.question || (status === 'attention' && asked.length ? waitingFor(asked[0]) : ''),
    });
    if (status === 'attention' && !rollout.hasError && !state.unreadable && analysis.actionType === 'waiting') {
      status = 'waiting';
    }
    const runningDetail = pickRunningDetail({
      currentStep: rollout.progress?.currentStep || '',
      summary: state.statusBasis ? '' : rollout.currentTurnSummary,
      lastToolName: rollout.lastToolName,
      lastToolDetail: rollout.lastToolDetail,
    });

    const title = sessionTitle(row.name, row.title, row.first_user_message, rollout.lastUserPrompt, row.agent_nickname) || '제목 없는 Codex 세션';
    if (row.parent_thread_id) {
      const unknown = rollout.failed || rollout.unreadable || !(rollout.lastRole || rollout.turnStarted || rollout.openTools.length || rollout.hasError);
      workers.push({
        id: 'codex:' + row.id, parentId: 'codex:' + row.parent_thread_id, title,
        ...workerState(rollout.hasError && ageMs >= DAY_MS ? 'done' : status, analysis, rollout.hasError, unknown),
        updatedAt: effectiveUpdatedAt,
        [Symbol.for('clef.recorded')]: recorded,
        actionHighlight: status === 'running' ? runningDetail : analysis.actionHighlight || rollout.summary,
        progress: rollout.progress, lastUserPrompt: rollout.lastUserPrompt,
      });
      continue;
    }
    const isSuspect = rollout.suspect && !rollout.failed && ageMs < DAY_MS;
    const gitInfo = getGitInfo(row.cwd);
    const branch = row.git_branch || gitInfo.branch || (row.git_sha ? String(row.git_sha).slice(0, 7) : '-');
    tasks.push({
      id: `codex:${row.id}`,
      rawId: row.id,
      ...(openedFrom && { parentId: `codex:${openedFrom}` }),
      [Symbol.for('clef.transcript')]: row.rollout_path,
      [Symbol.for('clef.recorded')]: recorded,
      agent: 'Codex',
      title,
      summary:
        rollout.summary ||
        (hasUnread ? '새 응답이 도착해 확인을 기다리고 있습니다.' : `작업 폴더: ${row.cwd || '-'}`),
      fullSummary:
        rollout.fullSummary ||
        rollout.summary ||
        (hasUnread ? '새 응답이 도착해 확인을 기다리고 있습니다.' : `작업 폴더: ${row.cwd || '-'}`),
      questions: status === 'done' ? [] : asked.map(({ callId, index, blocking, ...question }) => question),
      nextMessage: status !== 'running' && rollout.currentTurnSummary && !state.question && !rollout.hasError
        ? suggestedMessage(rollout.rawLastAssistant) : '',
      actionType:
        status === 'attention'
          ? state.unreadable
            ? 'unreadable'
            : rollout.hasError
              ? 'blocked'
              : analysis.actionType
          : status === 'waiting'
            ? 'waiting'
            : null,
      actionHighlight:
        status === 'running'
          ? runningDetail || '작업 진행 중...'
          : analysis.actionHighlight ||
            rollout.summary ||
            (hasUnread ? '새 응답이 도착해 확인을 기다리고 있습니다.' : `작업 폴더: ${row.cwd || '-'}`),
      progress: rollout.progress,
      prLinks: analysis.prLinks,
      lastUserPrompt: rollout.lastUserPrompt,
      recentTurns: rollout.recentTurns,
      lastSettings: rollout.lastSettings,
      status,
      statusBasis: isSuspect ? 'suspect' : state.statusBasis || null,
      ...(isSuspect && { cliVersion: rollout.version }), // the one it was created with
      turnActive: Boolean(state.turnActive) && !sourceArchived, // archiving closes the session
      readFailed: Boolean(state.unreadable && rollout.failed),
      repo: gitInfo.repo,
      branch,
      cwd: row.cwd || '',
      tokensUsed: Number(row.tokens_used || 0),
      tokensCached: Math.round(Number(row.tokens_used || 0) * rollout.cachedShare),
      createdAt,
      updatedAt: effectiveUpdatedAt,
      sourceArchived,
      logs: rollout.logs.length > 0 ? rollout.logs : [`[${formatLogTime(effectiveUpdatedAt)}] 세션 메타데이터 로드됨`],
    });
  }

  attachWorkers(tasks, workers);
  return { available: true, state: unreadable || readErrors.length ? 'partial' : 'ok', unreadable,
    readFailed: readErrors.length, lasting, readError: readErrors[0], inventory: { dbPath, ids: new Set(ids) }, source: path.basename(dbPath), tasks };
}
