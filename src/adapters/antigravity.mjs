import { insideFolder } from '../documents.mjs';
import { instruction, resumesTurn, sessionTitle, attachWorkers, workerState } from './family.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  ANTIGRAVITY_HOME,
  getGitInfo,
  normalizeTimestampMs,
  readHeadLines,
  cachedByFile,
  cachedByDb,
  DAY_MS,
  describeQueryError,
  READ_LIMIT,
  isFormatSuspect,
  readTailRecords,
  readFullTurns,
  truncate,
  truncatePreserveLines,
  previewTurn,
  stripMarkdown,
  analyzeAssistantMessage,
  pickRunningDetail,
  stepProgress,
  scanBack,
  formatLogTime,
} from './utils.mjs';
import { readTokenUsage, tokenBudget } from './token-usage.mjs';

const HOME_DIR = os.homedir();
const ESCAPED_HOME = HOME_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const HOME_PATH_RE = new RegExp(`${ESCAPED_HOME}/[^\\s"'<>` + '`' + `()\\[\\]{},;:]+`, 'g');
const IGNORED_PATH_PREFIXES = [
  path.join(HOME_DIR, '.gemini', 'antigravity', 'brain'),
  path.join(HOME_DIR, '.gemini', 'antigravity', 'scratch'),
  path.join(HOME_DIR, '.gemini', 'config'),
  path.join(HOME_DIR, '.codex', 'sessions'),
  path.join(HOME_DIR, '.claude'),
  path.join(HOME_DIR, '.agents'),
];

// Antigravity wraps what the user typed and may put context before or after the wrapper.
function requestText(raw) {
  const start = raw.indexOf('<USER_REQUEST>');
  const end = start < 0 ? -1 : raw.indexOf('</USER_REQUEST>', start);
  return end < 0 ? raw : raw.slice(start + '<USER_REQUEST>'.length, end);
}

function isUserEntry(obj) {
  return obj.source === 'USER_EXPLICIT' || obj.type === 'USER_INPUT' || obj.role === 'user';
}

function isPrompt(obj) {
  return isUserEntry(obj) && Boolean(instruction(requestText(extractTextFromEntry(obj))));
}

/** A prompt, or an event such as a finished background task that gives the model work again. */
function startsTurn(obj) {
  return isPrompt(obj) || (isUserEntry(obj) && resumesTurn(requestText(extractTextFromEntry(obj))));
}

function extractTextFromEntry(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.content === 'string') return obj.content;
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.message === 'string') return obj.message;
  for (const blocks of [obj.parts, obj.content]) {
    if (!Array.isArray(blocks)) continue;
    const texts = blocks.map(part => typeof part === 'string' ? part : part?.text)
      .filter(text => typeof text === 'string' && text.trim());
    if (texts.length) return isUserEntry(obj) ? texts.join('\n') : texts[0];
  }
  return '';
}

function guessWorkspaceFromText(text) {
  if (!text || typeof text !== 'string') return '';
  const matches = text.match(HOME_PATH_RE);
  if (!matches) return '';

  for (const raw of matches) {
    const candidate = raw.replace(/[.,;:)'"`]+$/, '');
    if (IGNORED_PATH_PREFIXES.some((prefix) => candidate.startsWith(prefix))) continue;
    try {
      if (fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        return stat.isDirectory() ? candidate : path.dirname(candidate);
      }
    } catch {
      // ignore
    }
  }
  return '';
}

function guessWorkspaceFromToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return '';
  for (const tc of toolCalls) {
    if (!tc?.args || typeof tc.args !== 'object') continue;
    for (const val of Object.values(tc.args)) {
      if (typeof val !== 'string') continue;
      const found = guessWorkspaceFromText(val);
      if (found) return found;
    }
  }
  return '';
}

function safeJsonParse(val) {
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return val;
  }
}

const PY_SUMMARIES_SCRIPT = `
import json, sqlite3, sys

db_path = sys.argv[1]
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
if "conversation_summaries" not in tables:
    print('{"map": {}}')
    sys.exit(0)

cur.execute("BEGIN")
cols = {r[1] for r in cur.execute("PRAGMA table_info(conversation_summaries)").fetchall()}
wanted = [
    "conversation_id", "title", "workspace_uris", "status",
    "parent_conversation_id", "nesting_depth", "not_fully_idle"
]
select_cols = [c for c in wanted if c in cols]
rows = cur.execute(f"SELECT {', '.join(select_cols)} FROM conversation_summaries").fetchall()

# Side questions (/btw) are not listed above, but their origin is known.
origins = {}
if {"conversation_id", "parent_id"} <= {r[1] for r in cur.execute("PRAGMA table_info(conversation_parents)")}:
    origins = {r[0]: r[1] for r in cur.execute("SELECT conversation_id, parent_id FROM conversation_parents") if r[0] and r[1]}

# The app marks only one of the entries that a conversation has in its search index.
# The index can be in a form that this Python does not read. Then nothing counts as archived, and the titles stay.
indexed = None
archived = []
index_error = None
if "conversations_fts" in tables:
    try:
        if "archived" in {r[1] for r in cur.execute("PRAGMA table_info(conversations_fts)")}:
            indexed = [r[0] for r in cur.execute("SELECT DISTINCT conversation_id FROM conversations_fts")]
            archived = [r[0] for r in cur.execute("SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1")]
    except sqlite3.Error as e:
        if "locked" in str(e):
            raise # this passes, so everything is asked again
        archived = []
        index_error = str(e)
conn.close()

out = {}
for r in rows:
    d = dict(r)
    cid = d.get("conversation_id")
    if cid:
        out[cid] = d
# An unfamiliar or incomplete ID column cannot establish absence.
if "conversation_id" not in cols or len(out) != len(rows):
    indexed = None
print(json.dumps({"map": out, "indexed": indexed, "origins": origins, "archived": archived, "index_error": index_error}, default=str))
`;

const lastSummaries = new Map(); // home folder -> what is known about its conversations

// On failure the previous map keeps subagent transcripts recognizable.
function loadConversationSummaries(homeDir = ANTIGRAVITY_HOME) {
  const dbPath = path.join(homeDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return Promise.resolve({ map: {} });
  return cachedByDb(dbPath, [], () => new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', PY_SUMMARIES_SCRIPT, dbPath],
      { ...READ_LIMIT, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const failed = (error) => resolve({ map: {}, ...lastSummaries.get(homeDir), error });
        if (err || !stdout) return failed(describeQueryError(err, stderr));
        try {
          const { index_error: indexError, ...summaries } = JSON.parse(stdout);
          lastSummaries.set(homeDir, summaries);
          // Not an `error`: the rest was read, and only a change of the file can help.
          resolve({ ...summaries, indexError });
        } catch (e) {
          failed({ reasonCode: 'db', reason: e.message });
        }
      }
    );
  }));
}

function workspaceFromUris(rawUris) {
  if (!rawUris) return '';
  try {
    const arr = typeof rawUris === 'string' ? JSON.parse(rawUris) : rawUris;
    if (!Array.isArray(arr)) return '';
    for (const uri of arr) {
      if (typeof uri !== 'string') continue;
      let p = uri.startsWith('file://') ? decodeURIComponent(uri.slice('file://'.length)) : uri;
      if (p && fs.existsSync(p)) return p;
    }
  } catch {
    // ignore
  }
  return '';
}

const isKnownStep = (obj) => ['USER_EXPLICIT', 'MODEL', 'SYSTEM'].includes(obj.source) ||
  ['USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC'].includes(obj.type);

function isStepsCall(call) {
  const steps = call?.name === 'update_steps' ? safeJsonParse(call.args?.steps) : null;
  return Array.isArray(steps) && steps.length > 0;
}
const listsSteps = (obj) => Array.isArray(obj.tool_calls) && obj.tool_calls.some(isStepsCall);
const isStepsLine = (line) => line.includes('update_steps') || line.includes('USER_EXPLICIT') || line.includes('USER_INPUT');

const PLANNER_FIELDS = new Set(['cache_read_tokens', 'content', 'text', 'message', 'parts', 'created_at', 'timestamp', 'ts',
  'error', 'error_code', 'input_tokens', 'model', 'output_tokens', 'source', 'role', 'status', 'step_index', 'thinking', 'tool_calls',
  'truncated_fields', 'type', 'media']);

/**
 * Steps can keep a shape we know while the part that decides the state was renamed. Look only for
 * what cannot happen as long as the current turn is understood.
 */
function looksChanged(records) {
  let rounds = 0; // times the model went on although none of its calls had a result
  let odd = false; // the last step of the model was taken for something it is not
  for (const obj of records) {
    if (isUserEntry(obj)) {
      const request = requestText(extractTextFromEntry(obj));
      if (instruction(request) || resumesTurn(request)) {
        rounds = 0;
        odd = false;
      }
    } else if (obj.type === 'GENERIC' || obj.error || obj.status === 'ERROR' || /error/i.test(obj.type)) {
      rounds = 0; // a result, or the error that came instead of one
      odd = false;
    } else if (obj.type === 'PLANNER_RESPONSE') {
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (hasTools) rounds++;
      // The model may answer nothing at all. An answer under an unknown name is something else.
      odd = obj.status === 'DONE' && !hasTools && !extractTextFromEntry(obj).trim() &&
        Object.keys(obj).some((key) => !PLANNER_FIELDS.has(key));
    } else if (obj.source === 'MODEL' && obj.type) {
      odd = true; // would be read as an answer
    }
  }
  return odd || rounds >= 2;
}

/** Documents the agent wrote for the user, which are kept in the folder of the conversation. */
function writtenDocuments(obj, folder) {
  return (Array.isArray(obj.tool_calls) ? obj.tool_calls : []).flatMap((call) => {
    const args = call?.args;
    const about = safeJsonParse(args?.ArtifactMetadata);
    const file = safeJsonParse(args?.Path || args?.TargetFile);
    if (!about || typeof about !== 'object' || typeof file !== 'string' || !path.isAbsolute(file)) return [];
    if (!insideFolder(file, folder)) return [];
    if (String(about.UserFacing) === 'false' || !/\.(?:md|markdown|html?)$/i.test(file)) return [];
    return [{ path: file, folder, asks: String(about.RequestFeedback) === 'true',
      summary: typeof about.Summary === 'string' ? truncate(about.Summary, 300) : '' }];
  });
}

function antigravityMessages(obj, folder) {
  const raw = extractTextFromEntry(obj);
  if (isUserEntry(obj)) {
    const text = instruction(requestText(raw));
    return text ? [{ role: 'user', text }] : [];
  }
  const isReply = (obj.type === 'PLANNER_RESPONSE' || obj.source === 'MODEL') && obj.type !== 'GENERIC';
  if (!isReply) return [];
  const docs = writtenDocuments(obj, folder);
  return [...(raw.trim() ? [{ role: 'assistant', text: raw }] : []), ...(docs.length ? [{ role: 'assistant', docs }] : [])];
}

const isAttachment = (part) => Boolean(part && (part.inlineData || part.inline_data || part.fileData || part.file_data || part.media ||
  /image|file|audio|video/i.test(part.type || '')));

/** Was something said here whose text cannot be found, or not in full? */
function isMissed(obj) {
  const isUser = isUserEntry(obj);
  if (!isUser && obj.type !== 'PLANNER_RESPONSE') return false;
  if ([].concat(obj.truncated_fields || []).some((field) => ['content', 'text', 'message', 'parts'].includes(field))) return true;
  if (extractTextFromEntry(obj)) return false;
  // The model may say nothing, with or without a call. Text under an unknown name is something else.
  if (!isUser) {
    return obj.status === 'DONE' && !obj.tool_calls?.length && !obj.error &&
      Object.keys(obj).some((key) => !PLANNER_FIELDS.has(key));
  }
  if ([obj.content, obj.text, obj.message].some((value) => typeof value === 'string') || obj.media) return false;
  const parts = [obj.parts, obj.content].filter(Array.isArray).flat();
  return !parts.length || parts.some((part) => typeof part !== 'string' && typeof part?.text !== 'string' && !isAttachment(part));
}

export function readAntigravityConversation(filePath, { all } = {}) {
  const folder = path.resolve(path.dirname(filePath), '..', '..'); // brain/<id>/.system_generated/logs
  const read = (file) => readFullTurns(file, { all, messages: (obj) => antigravityMessages(obj, folder), isKnown: isKnownStep,
    missed: (records) => records.filter(isMissed).length });
  if (!all) return read(filePath);
  // The CLI cuts long messages in transcript.jsonl and keeps them whole in a file next to it.
  const whole = read(path.join(path.dirname(filePath), 'transcript_full.jsonl'));
  return whole.turns.length ? whole : read(filePath);
}

export function extractAntigravityUsage(obj) {
  if (typeof obj.input_tokens !== 'number' && typeof obj.output_tokens !== 'number') return null;
  const cached = obj.cache_read_tokens || 0;
  return { id: obj.step_index, total: (obj.input_tokens || 0) + cached + (obj.output_tokens || 0), cached };
}

/** Title, folder and start time from the first records. */
function readHead(file) {
  const lines = readHeadLines(file, 32768, 15);
  const head = { empty: lines.length === 0, internal: false, title: '', cwd: '', createdAt: Infinity };
  for (const [i, line] of lines.entries()) {
    try {
      const obj = JSON.parse(line);
      // Internal subagent transcripts start with SYSTEM_MESSAGE rather than USER_INPUT.
      if (i === 0 && (obj.source === 'SYSTEM' || obj.type === 'SYSTEM_MESSAGE')) head.internal = true;
      const ts = normalizeTimestampMs(obj.created_at || obj.timestamp || obj.ts);
      if (ts && ts < head.createdAt) head.createdAt = ts;
      if (!head.cwd && (obj.cwd || obj.workspace)) head.cwd = obj.cwd || obj.workspace;

      const txt = extractTextFromEntry(obj);
      if (!head.cwd && txt) head.cwd = guessWorkspaceFromText(txt);
      if (!head.cwd && obj.tool_calls) head.cwd = guessWorkspaceFromToolCalls(obj.tool_calls);

      const isUser =
        obj.source === 'USER_EXPLICIT' ||
        obj.type === 'USER_INPUT' ||
        String(obj.role || '').toLowerCase() === 'user';

      if (!head.title && isUser && txt) {
        const cleaned = instruction(requestText(txt));
        if (cleaned) head.title = truncate(cleaned, 100);
      }
    } catch {
      // ignore
    }
  }
  return head;
}

export async function fetchAntigravityTasks({ lookbackDays = 14, homeDir = ANTIGRAVITY_HOME, prefix = 'antigravity', keepIds = new Set() } = {}) {
  const brainDir = path.join(homeDir, 'brain');
  if (!fs.existsSync(brainDir)) {
    return { available: false, state: 'missing', reason: `~/.gemini/${path.basename(homeDir)}/brain not found`, tasks: [] };
  }

  const { map: summariesMap, indexed, origins = {}, archived = [], indexError,
    error: summariesError = indexError ? { reasonCode: 'db', reason: indexError } : undefined } = await loadConversationSummaries(homeDir);
  // The app may be rebuilding its search index while the conversation itself
  // is still available. A per-session database always vetoes removal.
  const retained = new Set([...(indexed || []), ...Object.keys(origins)]);
  let canCheck = Boolean(indexed && !summariesError);
  let conversations = path.join(homeDir, 'conversations');
  try {
    for (const name of fs.readdirSync(conversations)) {
      if (name.endsWith('.db')) retained.add(name.slice(0, -3));
    }
  } catch (err) {
    conversations = null;
    if (err.code !== 'ENOENT') canCheck = false;
  }
  const archivedIds = new Set(archived);
  // The app reaches an unlisted side question only through its origin, so both are put away together.
  const isArchived = (id) => {
    const seen = new Set();
    while (!archivedIds.has(id) && !summariesMap[id] && origins[id] && !seen.has(id)) {
      seen.add(id);
      id = origins[id];
    }
    return archivedIds.has(id);
  };
  const activeChildByParent = new Map();
  const workers = new Map();
  for (const meta of Object.values(summariesMap)) {
    const parentId = meta?.parent_conversation_id;
    if (!parentId) continue;
    const childRunning =
      meta.status === 'CASCADE_RUN_STATUS_RUNNING' || Boolean(meta.not_fully_idle);
    workers.set(meta.conversation_id, {
      id: `${prefix}:${meta.conversation_id}`, parentId: `${prefix}:${parentId}`,
      title: sessionTitle(meta.title) || 'Antigravity',
      status: childRunning ? 'running' : 'unknown',
    });
    if (childRunning) {
      activeChildByParent.set(parentId, meta.title || '하위 에이전트');
    }
  }

  const now = Date.now();
  const cutoffMs = now - lookbackDays * 24 * 60 * 60 * 1000;
  const entries = [];
  const activity = new Map(); // conversation id -> last write, also outside the lookback window

  try {
    for (const dirEntry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      const transcriptPath = path.join(
        brainDir,
        dirEntry.name,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      if (!fs.existsSync(transcriptPath)) continue;
      try {
        const stat = fs.statSync(transcriptPath);
        activity.set(dirEntry.name, stat.mtimeMs);
        if (stat.mtimeMs >= cutoffMs || keepIds.has(`${prefix}:${dirEntry.name}`)) {
          entries.push({
            id: dirEntry.name,
            path: transcriptPath,
            mtimeMs: stat.mtimeMs,
            birthtimeMs: stat.birthtimeMs,
          });
        }
      } catch {
        // ignore
      }
    }
  } catch (err) {
    return { available: false, state: 'error', reasonCode: 'permission', reason: err.code || err.message, tasks: [] };
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const tasks = [];
  const budget = tokenBudget();
  let unreadable = 0;
  const readErrors = [];

  for (const item of entries) {
    const worker = workers.get(item.id);
    if (!worker && tasks.length >= 40 && !keepIds.has(`${prefix}:${item.id}`)) continue;

    const summaryMeta = summariesMap[item.id] || null;
    const openedFrom = origins[item.id];
    const sourceArchived = isArchived(item.id);
    if (
      !worker && Number(summaryMeta?.nesting_depth || 0) > 0
    ) {
      continue;
    }

    const tail = cachedByFile(item.path, (file) => {
      const { records, lines, found, complete, capped, failed } = readTailRecords(file, {
        relevant: isKnownStep, isPrompt, want: 30,
      });
      // Keep the cache small: only the most recent steps matter here.
      const prompt = [...records].reverse().find(isPrompt);
      const recent = records.slice(-120);
      // In a long turn the steps may have been set earlier than that, or even before what was read.
      const turnStart = records.findLastIndex(startsTurn);
      const steps = records.slice(turnStart + 1).findLast(listsSteps) ||
        (turnStart < 0 && !complete && scanBack(file, isStepsLine, (obj) => listsSteps(obj) || startsTurn(obj)).find(listsSteps));
      if (steps && !recent.includes(steps)) {
        recent.unshift({ ...steps, content: '', tool_calls: steps.tool_calls.filter(isStepsCall) });
      }
      if (prompt && !recent.includes(prompt)) recent.unshift(prompt);
      const unreadable = capped || (complete && lines >= 10 && found === 0);
      return { head: readHead(file), failed, records: recent, unreadable, suspect: !unreadable && isFormatSuspect(looksChanged, records) };
    });

    // A file that cannot be read still gets its card; an empty one, or one just deleted, does not.
    if (tail.failed === 'ENOENT' || (tail.head.empty && !tail.failed)) continue;
    if (tail.head.internal && !worker) continue;

    const title = sessionTitle(summaryMeta?.title, tail.head.title);
    let cwd = workspaceFromUris(summaryMeta?.workspace_uris) || tail.head.cwd;
    const createdAt = Math.min(item.birthtimeMs || item.mtimeMs, tail.head.createdAt);

    const logs = [];
    const recentTurns = [];
    let lastRole = null;
    let lastPlannerHasTools = false;
    let pendingToolCount = 0;
    let hasRunningStep = false;
    let hasError = false;
    let summary = '';
    let currentTurnSummary = '';
    let fullSummary = '';
    let rawLastAssistant = '';
    let lastUserPrompt = '';
    let currentFocus = '';
    let progress = null;
    let pendingQuestion = '';
    let lastToolName = '';
    let lastToolDetail = '';

    for (const obj of tail.records) {
      try {
        const ts = normalizeTimestampMs(obj.created_at || obj.timestamp || obj.ts);
        const timeTag = ts ? `[${formatLogTime(ts)}]` : '';
        const txt = extractTextFromEntry(obj);

        if (!cwd && txt) cwd = guessWorkspaceFromText(txt);
        if (!cwd && obj.tool_calls) cwd = guessWorkspaceFromToolCalls(obj.tool_calls);

        if (obj.status === 'RUNNING') {
          const isBackgroundTask =
            obj.type === 'GENERIC' &&
            typeof obj.content === 'string' &&
            obj.content.includes('Tool is running as a background task');
          if (!isBackgroundTask) {
            hasRunningStep = true;
          }
        }

        if (isUserEntry(obj)) {
          const request = requestText(txt || '');
          const cleaned = instruction(request);
          if (!cleaned && !resumesTurn(request)) continue;
          lastRole = 'user';
          lastPlannerHasTools = false;
          pendingToolCount = 0;
          hasRunningStep = false;
          hasError = false;
          pendingQuestion = '';
          currentFocus = '';
          progress = null;
          lastToolName = '';
          lastToolDetail = '';
          currentTurnSummary = '';
          if (cleaned) {
            const plainUser = truncate(stripMarkdown(cleaned), 260);
            lastUserPrompt = truncate(plainUser, 100);
            if (plainUser) {
              recentTurns.push({ role: 'user', text: plainUser, time: ts ? formatLogTime(ts) : '' });
            }
            logs.push(`${timeTag} 👤 ${truncate(cleaned, 110)}`.trim());
          }
        } else if (obj.type === 'PLANNER_RESPONSE' || obj.source === 'MODEL') {
          if (obj.type === 'GENERIC') {
            pendingToolCount = Math.max(0, pendingToolCount - 1);
            if (
              obj.status === 'RUNNING' &&
              !(typeof obj.content === 'string' && obj.content.includes('Tool is running as a background task'))
            ) {
              logs.push(`${timeTag} ⏳ 도구 실행 중...`.trim());
            }
            continue;
          }

          lastRole = 'assistant';
          const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
          lastPlannerHasTools = toolCalls.length > 0;
          pendingToolCount = toolCalls.length;
          if (obj.status === 'DONE' && toolCalls.length === 0) {
            hasRunningStep = false;
          }

          for (const tc of toolCalls) {
            if (!tc?.name) continue;
            if (tc.name === 'update_focus' && tc.args?.focus) {
              const parsedFocus = safeJsonParse(tc.args.focus);
              if (typeof parsedFocus === 'string' && parsedFocus.trim()) {
                currentFocus = truncate(parsedFocus, 140);
              }
            } else if (tc.name === 'update_steps' && tc.args?.steps) {
              const parsedSteps = safeJsonParse(tc.args.steps);
              if (Array.isArray(parsedSteps) && parsedSteps.length > 0) {
                progress = stepProgress(parsedSteps, { title: 'title', done: 'done', active: 'in_progress' });
              }
            } else if (tc.name === 'ask_question' && tc.args?.questions) {
              const parsedQs = safeJsonParse(tc.args.questions);
              if (Array.isArray(parsedQs) && parsedQs[0]?.question) {
                pendingQuestion = String(parsedQs[0].question);
              }
            } else {
              lastToolName = tc.name;
              if (tc.args) {
                const pathArg = safeJsonParse(
                  tc.args.Path || tc.args.TargetFile || tc.args.AbsolutePath || tc.args.DirectoryPath || ''
                );
                const summaryArg = safeJsonParse(
                  tc.args.toolSummary || tc.args.Query || tc.args.CommandLine || ''
                );
                if (typeof pathArg === 'string' && pathArg.trim()) {
                  lastToolDetail = path.basename(pathArg.trim()) || pathArg.trim();
                } else if (typeof summaryArg === 'string' && summaryArg.trim()) {
                  lastToolDetail = truncate(summaryArg, 60);
                }
              }
              logs.push(`${timeTag} 🔧 ${tc.name}`.trim());
            }
          }

          if (txt && txt.trim()) {
            hasError = false;
            rawLastAssistant = txt;
            const plainModel = stripMarkdown(txt);
            const msg = truncate(plainModel, 160);
            if (msg) {
              logs.push(`${timeTag} ${msg}`.trim());
              summary = msg;
              currentTurnSummary = msg;
              fullSummary = truncatePreserveLines(txt, 2000);
              recentTurns.push({
                role: 'assistant',
                ...previewTurn(txt, 280),
                time: ts ? formatLogTime(ts) : '',
              });
            }
          }
        } else if (obj.error || String(obj.type || '').toLowerCase().includes('error')) {
          hasError = true;
          const rawErr = obj.error || txt || '실행 오류';
          rawLastAssistant = rawErr;
          const msg = truncate(stripMarkdown(rawErr), 160);
          logs.push(`${timeTag} ❌ ${msg}`.trim());
          summary = msg;
          fullSummary = truncatePreserveLines(rawErr, 2000);
        }
      } catch {
        // ignore
      }
    }

    const ageMs = now - item.mtimeMs;
    const isDbRunning = summaryMeta?.status === 'CASCADE_RUN_STATUS_RUNNING';
    const activeSubagentTitle = activeChildByParent.get(item.id) || '';
    const isWaitingSubagent =
      !isDbRunning &&
      (Boolean(summaryMeta?.not_fully_idle) || Boolean(activeSubagentTitle)) &&
      ageMs < 30 * 60 * 1000;
    // Nothing here says whether the user was asked, so a quiet tool call is only an estimate.
    const isQuietTool =
      pendingToolCount > 0 &&
      ageMs >= 15 * 1000 &&
      ageMs < DAY_MS &&
      (isDbRunning || !summaryMeta);

    let status = 'done';
    if (tail.failed) readErrors.push(tail.failed);
    const isUnreadable = (tail.unreadable || tail.failed) && ageMs < DAY_MS;
    if (isUnreadable) {
      if (!tail.failed && !sourceArchived) unreadable++;
      status = 'attention';
    } else if (pendingQuestion && ageMs < 24 * 60 * 60 * 1000) {
      status = 'attention';
    } else if (isQuietTool) {
      status = 'running';
    } else if (
      isWaitingSubagent ||
      (hasRunningStep && ageMs < 5 * 60 * 1000) ||
      (isDbRunning && ageMs < 15 * 60 * 1000) ||
      (ageMs < 45 * 1000 && (lastRole === 'user' || lastPlannerHasTools))
    ) {
      status = 'running';
    } else if (hasError) {
      status = 'attention';
    } else if (lastRole === 'assistant' && !lastPlannerHasTools && ageMs < 24 * 60 * 60 * 1000) {
      status = 'attention';
    }

    const gitInfo = cwd ? getGitInfo(cwd) : { repo: 'antigravity', branch: '-' };
    const analysis = analyzeAssistantMessage(rawLastAssistant, {
      forcedQuestion: pendingQuestion,
    });
    if (status === 'attention' && !hasError && !isUnreadable && analysis.actionType === 'waiting') {
      status = 'waiting';
    }
    const runningDetail = isWaitingSubagent
      ? activeSubagentTitle && activeSubagentTitle !== '하위 에이전트'
        ? `하위 에이전트 대기 중 · ${truncate(activeSubagentTitle, 60)}`
        : '하위 에이전트 작업 대기 중'
      : pickRunningDetail({
          currentFocus,
          currentStep: progress?.currentStep || '',
          summary: isQuietTool ? '' : currentTurnSummary,
          lastToolName,
          lastToolDetail,
        });

    if (worker) {
      if (title || lastUserPrompt) worker.title = title || lastUserPrompt;
      if (!isUnreadable && (lastRole || hasError || pendingQuestion || status === 'running')) {
        Object.assign(worker, workerState(hasError && ageMs >= DAY_MS ? 'done' : status, analysis, hasError, false));
        worker.updatedAt = item.mtimeMs;
        worker.actionHighlight = status === 'running' ? runningDetail : analysis.actionHighlight || summary;
        worker.progress = progress;
        worker.lastUserPrompt = lastUserPrompt;
      }
      continue;
    }
    const isSuspect = tail.suspect && !tail.failed && !sourceArchived && ageMs < DAY_MS;
    const usage = readTokenUsage(item.path, '_tokens"', extractAntigravityUsage, budget);

    tasks.push({
      id: `${prefix}:${item.id}`,
      rawId: item.id,
      ...(openedFrom && { parentId: `${prefix}:${openedFrom}` }),
      [Symbol.for('clef.transcript')]: item.path,
      agent: 'Gemini',
      title: title || lastUserPrompt || `Antigravity 대화 (${item.id.slice(0, 8)})`,
      summary: summary || 'Antigravity 로컬 대화 세션',
      fullSummary: fullSummary || summary || 'Antigravity 로컬 대화 세션',
      actionType:
        status === 'attention'
          ? isUnreadable
            ? 'unreadable'
            : hasError
              ? 'blocked'
              : analysis.actionType
          : status === 'waiting'
            ? 'waiting'
            : null,
      actionHighlight:
        status === 'running'
          ? runningDetail || '작업 진행 중...'
          : analysis.actionHighlight || summary || 'Antigravity 로컬 대화 세션',
      progress,
      prLinks: analysis.prLinks,
      lastUserPrompt,
      recentTurns: recentTurns.slice(-6),
      status,
      asking: Boolean(pendingQuestion) && status === 'attention' && !isUnreadable,
      readFailed: Boolean(isUnreadable && tail.failed),
      statusBasis: isSuspect ? 'suspect' : status === 'running' && isQuietTool && !isWaitingSubagent ? 'estimate' : null,
      repo: gitInfo.repo,
      branch: gitInfo.branch,
      cwd,
      tokensUsed: usage?.total || 0,
      tokensCached: usage?.cached || 0,
      createdAt,
      updatedAt: item.mtimeMs,
      sourceArchived,
      logs: logs.length > 0 ? logs.slice(-8) : [`[${formatLogTime(item.mtimeMs)}] 세션 로드됨`],
    });
  }

  // The summary may keep saying "running" after a crash. Without a transcript that confirms it,
  // believe it only as long as the parent does: while the child or its parent was written recently.
  for (const [id, worker] of workers) {
    if (worker.updatedAt || worker.status !== 'running') continue;
    const last = Math.max(activity.get(id) || 0, activity.get(worker.parentId.slice(prefix.length + 1)) || 0);
    if (now - last >= 30 * 60 * 1000) worker.status = 'unknown';
  }
  attachWorkers(tasks, [...workers.values()]);
  return {
    available: true, state: unreadable || readErrors.length || summariesError ? 'partial' : 'ok', unreadable,
    readFailed: readErrors.length, readError: readErrors[0],
    reasonCode: summariesError?.reasonCode, reason: summariesError?.reason, reasonLasts: Boolean(indexError),
    inventory: canCheck && {
      dbPath: path.join(homeDir, 'conversation_summaries.db'),
      ids: new Set(Object.keys(summariesMap)), retained, conversations,
    },
    source: 'brain/*/transcript.jsonl', tasks,
  };
}
