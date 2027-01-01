import { pictureFile } from '../pictures.mjs';
import { instruction, resumesTurn, sessionTitle, attachWorkers, workerState } from './family.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getGitInfo,
  normalizeTimestampMs,
  cachedByFile,
  finishSettings,
  DAY_MS,
  isFormatSuspect,
  openTurnStatus,
  readHeadLines,
  readTailRecords,
  scanBack,
  readFullTurns,
  CONVERSATION_TURNS,
  truncate,
  truncatePreserveLines,
  previewTurn,
  stripMarkdown,
  analyzeAssistantMessage,
  askedQuestions,
  suggestedMessage,
  pickRunningDetail,
  stepProgress,
  formatLogTime,
} from './utils.mjs';
import { isEffort, isSafeModelId } from '../models.mjs';
import { claudeAgents } from './claude-status.mjs';
import { CLAUDE_APP_DIR, readClaudeApp } from './claude-app.mjs';
import { readJoinedUsage, tokenBudget } from './token-usage.mjs';

export const CLAUDE_HOME = process.env.CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CLAUDE_SUBAGENT_TOOLS = new Set(['Task', 'Agent']);
// These tools always wait for the user, however quickly they were called.
const CLAUDE_USER_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const CLAUDE_NON_APPROVAL_TOOLS = new Set([
  'TodoWrite',
  'Task',
  'Agent',
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebSearch',
  'WebFetch',
]);

// Record kinds without conversation. Used only to tell "nothing said yet" from "format unknown".
const CLAUDE_META_TYPES = new Set(['system', 'summary', 'attachment', 'progress', 'file-history-snapshot',
  'queue-operation', 'last-prompt', 'custom-title', 'ai-title', 'agent-name', 'mode', 'permission-mode',
  'worktree-state', 'pr-link', 'derived-from', 'relocated', 'session-owner', 'cost-state', 'tools-used',
  'call-started', 'data-flow-records', 'atis-latch', 'api-request', 'api-request-route',
  'api-request-shape', 'api-request-blob']);

const CLAUDE_STEP = { title: 'content', done: 'completed', active: 'in_progress' };
const APP_PLAN_TOOL = 'mcp__ccd_turn__update_plan';

/** The app's list of steps after one more call. Only the first call holds the list, later ones just say what
 *  changed. Null while the list itself is not known: a part of it would show the wrong steps. */
function nextPlan(plan, input) {
  if (Array.isArray(input?.items)) return input.items.length ? input.items : null;
  if (!plan) return null;
  const steps = plan.map((step) => ({ ...step }));
  const set = (index, status) => { if (steps[index]) steps[index].status = status; };
  for (const number of Array.isArray(input?.done) ? input.done : []) set(number - 1, 'completed');
  if (input?.advance) {
    const from = steps.findIndex((step) => step.status === 'in_progress');
    const next = steps.findIndex((step, index) => step.status === 'pending' && index > from);
    set(from, 'completed');
    set(next < 0 ? steps.findIndex((step) => step.status === 'pending') : next, 'in_progress');
  }
  if (input?.start) set(input.start - 1, 'in_progress');
  return steps;
}

const appPlanCalls = (obj) => (obj.type === 'assistant' && Array.isArray(obj.message?.content) ? obj.message.content : [])
  .filter((block) => block?.type === 'tool_use' && block.name === APP_PLAN_TOOL).map((block) => block.input);

/** The steps of the current turn, and whether it changed any. The list itself outlives an instruction given in between. */
function appPlan(records, isInstruction) {
  let plan = null;
  let changed = false;
  for (const obj of records) {
    if (isInstruction(obj)) changed = false;
    for (const input of appPlanCalls(obj)) {
      plan = nextPlan(plan, input);
      changed = true;
    }
  }
  return { steps: changed ? plan : null, changed };
}

// No other line is needed to tell the steps.
const isPlanLine = (line) => line.includes(APP_PLAN_TOOL) ||
  (line.includes('"type":"user"') && !line.includes('"type":"tool_result"'));
const hasAppList = (obj) => appPlanCalls(obj).some((input) => Array.isArray(input?.items));

const listedSessions = new Set(); // sessions the CLI has reported while this process runs

const isTurn = (obj) => obj.type === 'assistant' || obj.type === 'user';
// New bookkeeping kinds appear often and are harmless. A record that has a place in the
// conversation (uuid) and a speaker (message.role) is conversation, whatever its type is called.
const isUnknownTurn = (obj) => !isTurn(obj) && Boolean(obj.uuid) && !CLAUDE_META_TYPES.has(obj.type) &&
  (obj.message?.role === 'assistant' || obj.message?.role === 'user');

function isBrokenTurn(obj) {
  const content = obj.message?.content ?? obj.content;
  if (typeof content !== 'string' && !Array.isArray(content)) return true;
  return Array.isArray(content) && content.some((block) =>
    block?.type === 'tool_use' && (!block.name || (obj.message?.id && !block.id)));
}

const CLAUDE_STOPS = new Set(['end_turn', 'tool_use', 'stop_sequence', 'max_tokens', 'pause_turn', 'refusal',
  'model_context_window_exceeded', 'compaction']);
const CLAUDE_BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use', 'mcp_tool_use',
  'image', 'document', 'search_result', 'tool_reference', 'container_upload', 'compaction', 'fallback']);
const isKnownBlock = (block) => typeof block === 'string' ||
  (block?.type === 'text' ? typeof block.text === 'string'
    : CLAUDE_BLOCKS.has(block?.type) || /(^|_)tool_result$/.test(block?.type || ''));

/**
 * Records can keep a shape we know while the part that decides the state was renamed. New kinds are
 * routine, so an unknown one counts only where something that has to be there is missing.
 */
function looksChanged(records) {
  const commands = commandLog(records);
  let message = {}; // the last one of the model; each of its blocks is a record of its own
  let waiting = new Set(); // messages with calls, none of which has a result
  let resultLost = false;
  for (const obj of records) {
    const content = obj.message?.content ?? obj.content;
    const blocks = Array.isArray(content) ? content : [];
    if (obj.type === 'assistant' && !obj.isApiErrorMessage) {
      const { id, stop_reason: stop } = obj.message || {};
      if (!id || id !== message.id) message = { id, kinds: new Set() };
      if (stop) message.stop = stop;
      if (typeof content === 'string') message.kinds.add('text');
      for (const block of blocks) message.kinds.add(isKnownBlock(block) ? block?.type || 'text' : 'unknown');
      // Without an ID, parallel calls cannot be told from calls made one after the other. A response
      // without a stop reason was cut off while it arrived; it is asked for again, and gets no result.
      if (id && message.stop && message.kinds.has('tool_use')) waiting.add(id);
    } else if (obj.type === 'user') {
      if (blocks.some((block) => block?.type === 'tool_result')) waiting = new Set();
      else if (waiting.size && blocks.length && !blocks.some(isKnownBlock)) resultLost = true;
      // A command or a resumed session: the calls before it were cut off and get no result.
      else waiting = new Set();
      if (isUserPrompt(obj, commands) || startsTurn(obj, content) || promptText(content).trim().startsWith('[Request interrupted')) {
        message = {};
        resultLost = false;
      }
    }
  }
  const { stop, kinds } = message;
  const expected = stop === 'tool_use' ? 'tool_use' : 'text';
  return resultLost || waiting.size >= 2 ||
    Boolean(stop && (!CLAUDE_STOPS.has(stop) || (kinds.has('unknown') && !kinds.has(expected))));
}

// The CLI writes a command with its tags: <command-message> first for a skill, a custom command or one
// of a plugin, which it always sends to the model, and <command-name> first for a command of its own.
const COMMAND = /^(?:<command-message>([^<]*)<\/command-message>\s*)?<command-name>([^<]+)<\/command-name>(?:\s*<command-message>([^<]*)<\/command-message>)?(?:\s*<command-args>([\s\S]*)<\/command-args>)?$/;

// Show it as it was typed. In any other shape the text stays as it is, so that nothing gets lost.
function asTyped(text) {
  const [, before, name = '', after, args = ''] = text.match(COMMAND) || [];
  const typed = name.trim();
  return typed.startsWith('/') && (before ?? after ?? '').trim() === typed.slice(1) ? `${typed} ${args.trim()}`.trim() : text;
}

function rawTexts(content) {
  return (Array.isArray(content) ? content : [content]).map(part => instruction(extractTextContent([part]))).filter(Boolean);
}
const promptText = (content) => rawTexts(content).map(asTyped).join('\n');
const ownCommand = (obj) => {
  const [text = ''] = obj.type === 'user' && !obj.isMeta ? rawTexts(obj.message?.content ?? obj.content) : [];
  return text.startsWith('<command-name>') ? text : '';
};

/**
 * Commands of the CLI itself, such as /model, are no prompts, but some also give the model work: /goal
 * and /plan with a text. Only the records linked to a command tell them apart: one that was just run
 * follows a note, and one that was sent, or its output, is marked as the start of a turn. Prompt IDs
 * do not help: a forked session gives all the records it copied the same one, or none.
 */
function commandLog(records = []) {
  const notes = new Set();
  const started = new Set(); // commands whose output started a turn
  const log = {
    note(obj) {
      if (obj.type !== 'user') return;
      const text = String(extractTextContent(obj.message?.content ?? obj.content)).trimStart();
      if (text.startsWith('<local-command-caveat>')) notes.add(obj.uuid);
      else if (obj.turnPromptId && text.startsWith('<local-command-std')) started.add(obj.parentUuid);
    },
    /** true: sent to the model, false: only run, undefined: the records do not say. */
    wasSent(obj) {
      if (obj.parentUuid && notes.has(obj.parentUuid)) return false;
      return Boolean(obj.turnPromptId || (obj.uuid && started.has(obj.uuid))) || undefined;
    },
  };
  records.forEach(log.note);
  return log;
}

// A record without a human prompt still starts a turn when an event resumed the session, or when
// the CLI says it was submitted as a prompt. Reminders it adds by itself are marked isMeta.
function startsTurn(obj, content) {
  if (obj.isCompactSummary) return false;
  const texts = (Array.isArray(content) ? content : [content])
    .map(part => extractTextContent([part])).filter(text => text.trim());
  return texts.some(resumesTurn) || (texts.length > 0 && !obj.isMeta && Boolean(obj.promptSource));
}

function isUserPrompt(obj, commands) {
  if (obj.type !== 'user' || obj.isMeta || obj.isCompactSummary) return false;
  if (ownCommand(obj)) return commands.wasSent(obj) === true;
  const text = promptText(obj.message?.content ?? obj.content);
  return Boolean(text) && !text.startsWith('<local-command-') &&
    !text.startsWith('<bash-') &&
    !text.startsWith('[Request interrupted');
}

export function extractClaudeUsage(obj) {
  const u = obj.type === 'assistant' && !obj.isSidechain && obj.message?.usage;
  if (!u) return null;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  const cached = n(u.cache_read_input_tokens);
  // One response is written once per content block, each repeating the same usage.
  return { id: obj.message.id ?? obj.uuid, cached,
    total: n(u.input_tokens) + n(u.cache_creation_input_tokens) + cached + n(u.output_tokens) };
}

export function collectJsonlFiles(dir, out = [], depth = 0, onError = () => {}) {
  if (depth > 3) return out;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'subagents') continue;
        collectJsonlFiles(full, out, depth + 1, onError);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.statSync(full);
          out.push({ path: full, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs });
        } catch {
          // ignore
        }
      }
    }
  } catch (err) {
    if (depth === 0) throw err;
    if (err.code !== 'ENOENT') onError(err.code);
  }
  return out;
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') return part;
      if (part?.type === 'text' && part.text) return part.text;
    }
  }
  return '';
}

// A plan is written as a tool call, but to the user it is Claude's answer.
function withPlanText(content) {
  if (!Array.isArray(content)) return content;
  return content.flatMap((block) => (block?.type === 'tool_use' && block.name === 'ExitPlanMode' &&
    typeof block.input?.plan === 'string' && block.input.plan.trim()
    ? [block, { type: 'text', text: block.input.plan, isPlan: true }] : [block]));
}

function parseClaudeTranscript(filePath, { worker = false } = {}) {
  const headLines = readHeadLines(filePath, 65536, 50);
  // Older versions wrote subagent turns into the parent transcript; look past them.
  // While it is read, a command counts as no prompt. At worst that reads a little further back.
  const unknown = commandLog();
  const read = (relevant) => readTailRecords(filePath, { relevant, isPrompt: (obj) => relevant(obj) && isUserPrompt(obj, unknown), want: 25 });
  let tail = read((obj) => isTurn(obj) && !obj.isSidechain);
  if (tail.found === 0 && tail.records.some(isTurn)) tail = read(isTurn);

  let cwd = '';
  let gitBranch = '';
  let title = '';
  let summaryTitle = '';
  let custom = '';
  let generated = '';
  let startedBy = '';
  let otherLaunch = '';
  function metadata(obj) {
    if (obj.sessionId && obj.sessionId !== path.basename(filePath, '.jsonl')) return;
    if (obj.type === 'custom-title') custom = instruction(obj.customTitle);
    if (obj.type === 'ai-title') generated = instruction(obj.aiTitle);
    if (obj.type === 'derived-from' && Array.isArray(obj.sessions)) {
      const launches = obj.sessions.filter(item => item?.via === 'launch' && item.type === 'claude_code_session' &&
        typeof item.id === 'string' && item.id);
      // A fork also lists how the session it was copied from had been started.
      startedBy = launches.find(item => item.started === path.basename(filePath, '.jsonl'))?.id || startedBy;
      otherLaunch = launches[0]?.id || otherLaunch;
    }
  }
  let createdAt = Infinity;
  let lastTurnAt = 0;
  let version = '';

  const headRecords = headLines.flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }).filter((obj) => obj && typeof obj === 'object');
  // A side chat or another fork starts as a copy of the conversation so far. Copied records keep the
  // ID of their own session. They say nothing about the fork: its questions belong to the original.
  const isCopied = (obj) => !worker && typeof obj.sessionId === 'string' && obj.sessionId !== '' &&
    obj.sessionId !== path.basename(filePath, '.jsonl');
  const isTurnRecord = (obj) => isTurn(obj) || isUnknownTurn(obj);
  const copiedFrom = [...headRecords, ...tail.records].findLast((obj) => isTurnRecord(obj) && isCopied(obj))?.sessionId || '';
  // New turns always follow the copied ones, so the last turn tells whether there are any.
  const lastTurn = tail.records.findLast(isTurnRecord);
  const untouchedCopy = Boolean(lastTurn && isCopied(lastTurn));
  const records = untouchedCopy ? tail.records : tail.records.filter((obj) => !isCopied(obj));

  const commands = commandLog([...headRecords, ...tail.records]);
  for (const obj of headRecords) {
    try {
      metadata(obj);
      if (!cwd && obj.cwd) cwd = obj.cwd;
      if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
      if (isCopied(obj) && !untouchedCopy) continue;
      const ts = normalizeTimestampMs(obj.timestamp);
      if (ts && ts < createdAt) createdAt = ts;
      if (obj.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
        summaryTitle = obj.summary.trim();
      }
      if (!title && !obj.isMeta && !obj.isCompactSummary && (obj.type === 'user' || (isUnknownTurn(obj) && obj.message.role === 'user'))) {
        const txt = promptText(obj.message?.content ?? obj.content);
        if (txt && !txt.startsWith('<') && (!ownCommand(obj) || commands.wasSent(obj))) {
          title = truncate(txt, 100);
        }
      }
    } catch {
      // ignore
    }
  }

  const logs = [];
  const recentTurns = [];
  let sent = []; // pictures handed over since the last instruction
  let errorSummary = null; // the summary while it is an error, which has no pictures
  let sentBefore = []; // those of the last turn with an answer
  let lastRole = null;
  // Parallel calls finish one by one, so each call is tracked until its own result arrives.
  const openTools = new Map(); // tool_use id -> { name, label }
  let openMessageId;
  let turnEnded = true;
  let unreadable = 0;
  let unreadableLast = false;
  let hasError = false;
  let summary = '';
  let currentTurnSummary = '';
  let fullSummary = '';
  let rawLastAssistant = '';
  let lastUserPrompt = '';
  let lastToolName = '';
  let lastToolDetail = '';
  let progress = null;
  let interrupted = false;
  let cutOff = false; // the last answer stopped for another reason than being complete

  const inlineSubagents = records.some((obj) => isTurn(obj) && !obj.isSidechain);
  for (const obj of records) {
    if (obj.isSidechain && inlineSubagents) continue;
    try {
      metadata(obj);
      if (isTurn(obj) || isUnknownTurn(obj)) lastTurnAt = Math.max(lastTurnAt, normalizeTimestampMs(obj.timestamp) || 0);
      if (obj.version) version = obj.version;
      if (isUnknownTurn(obj) || (isTurn(obj) && isBrokenTurn(obj))) {
        unreadable++;
        unreadableLast = true;
        continue;
      }
      if (isTurn(obj)) unreadableLast = false;
      if (!cwd && obj.cwd) cwd = obj.cwd;
      if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
      const ts = normalizeTimestampMs(obj.timestamp);
      const timeTag = ts ? `[${formatLogTime(ts)}]` : '';

      if (obj.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
        summaryTitle = obj.summary.trim();
        continue;
      }
      if (obj.isApiErrorMessage && (obj.type === 'system' || obj.type === 'assistant')) {
        openTools.clear();
        turnEnded = true;
        hasError = true;
        const rawErr = extractTextContent(obj.message?.content ?? obj.content) || 'Claude API 오류';
        rawLastAssistant = rawErr;
        const msg = truncate(stripMarkdown(rawErr), 160);
        logs.push(`${timeTag} ❌ ${msg}`.trim());
        summary = msg;
        fullSummary = truncatePreserveLines(rawErr, 2000);
        errorSummary = fullSummary;
      } else if (obj.type === 'assistant') {
        lastRole = 'assistant';
        hasError = false;
        interrupted = false;
        const messageId = obj.message?.id;
        if (!messageId || messageId !== openMessageId) openTools.clear();
        openMessageId = messageId;
        const content = withPlanText(obj.message?.content ?? obj.content);
        const stop = obj.message?.stop_reason;
        cutOff = Boolean(stop) && stop !== 'end_turn' && stop !== 'stop_sequence';
        turnEnded = stop
          ? stop !== 'tool_use' && stop !== 'pause_turn'
          : !(Array.isArray(content) && content.some((b) => b?.type === 'tool_use'));
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'tool_use' && block.name) {
              lastToolName = block.name;
              const handed = sentPictures(block, obj.cwd);
              if (handed.length) {
                sent.push(...handed);
                if (recentTurns.at(-1)?.role !== 'assistant') recentTurns.push({ role: 'assistant', text: '', time: ts ? formatLogTime(ts) : '' });
                recentTurns.at(-1).pictures = (recentTurns.at(-1).pictures || 0) + handed.length;
              }
              const fileArg = block.input?.file_path || block.input?.path || '';
              const descArg = block.input?.description || block.input?.pattern || block.input?.command || '';
              if (typeof fileArg === 'string' && fileArg.trim()) {
                lastToolDetail = path.basename(fileArg.trim()) || fileArg.trim();
              } else if (typeof descArg === 'string' && descArg.trim()) {
                lastToolDetail = truncate(descArg, 60);
              }
              const questions = block.name === 'AskUserQuestion' ? askedQuestions(block.input?.questions).map((q) => ({ ...q, askedAt: ts })) : [];
              openTools.set(block.id || `${openTools.size}`, {
                name: block.name,
                questions,
                label: truncate(String(questions[0]?.question || block.input?.description || block.input?.command || block.name), 100),
              });
              if (block.name === 'TodoWrite' && Array.isArray(block.input?.todos) && block.input.todos.length > 0) {
                progress = stepProgress(block.input.todos, CLAUDE_STEP);
              }
              logs.push(`${timeTag} 🔧 ${block.name}`.trim());
            } else if (block?.type === 'text' && block.text && block.text.trim()) {
              rawLastAssistant = block.text;
              const plainModel = stripMarkdown(block.text);
              const msg = truncate(plainModel, 160);
              if (msg) {
                logs.push(`${timeTag} ${msg}`.trim());
                summary = msg;
                currentTurnSummary = msg;
                fullSummary = truncatePreserveLines(block.text, block.isPlan ? 65536 : 2000);
                recentTurns.push({
                  role: 'assistant',
                  ...previewTurn(block.text, 280),
                  time: ts ? formatLogTime(ts) : '',
                });
              }
            }
          }
        } else {
          const rawText = extractTextContent(content);
          const plainModel = stripMarkdown(rawText);
          const msg = truncate(plainModel, 160);
          if (msg) {
            rawLastAssistant = rawText;
            logs.push(`${timeTag} ${msg}`.trim());
            summary = msg;
            currentTurnSummary = msg;
            fullSummary = truncatePreserveLines(rawText, 2000);
            recentTurns.push({
              role: 'assistant',
              ...previewTurn(rawText, 280),
              time: ts ? formatLogTime(ts) : '',
            });
          }
        }
      } else if (obj.type === 'user') {
        const content = obj.message?.content ?? obj.content;
        const txt = promptText(content);
        for (const block of Array.isArray(content) ? content : []) {
          if (block?.type !== 'tool_result') continue;
          if (block.tool_use_id) openTools.delete(block.tool_use_id);
          else openTools.clear();
        }
        if (txt.trim().startsWith('[Request interrupted')) {
          // Escape, or a plan that was closed from the dashboard: the turn is over, not failed.
          openTools.clear();
          turnEnded = true;
          interrupted = true;
        } else if (isUserPrompt(obj, commands) || (!txt && startsTurn(obj, content))) {
          openTools.clear();
          turnEnded = false;
          lastRole = 'user';
          hasError = false;
          progress = null;
          lastToolName = '';
          lastToolDetail = '';
          if (currentTurnSummary) sentBefore = sent;
          currentTurnSummary = '';
          sent = [];
          if (!txt) continue;
          const plainUser = truncate(stripMarkdown(txt), 260);
          lastUserPrompt = truncate(plainUser, 100);
          if (plainUser) {
            recentTurns.push({
              role: 'user',
              text: plainUser,
              time: ts ? formatLogTime(ts) : '',
            });
          }
          logs.push(`${timeTag} 👤 ${truncate(txt, 110)}`.trim());
        }
      }
    } catch {
      // ignore
    }
  }

  const isInstruction = (obj) => {
    if (obj.type !== 'user') return false;
    const content = obj.message?.content ?? obj.content;
    // A record that cannot be read is no instruction, as above.
    try { return isUserPrompt(obj, commands) || (!promptText(content) && startsTurn(obj, content)); } catch { return false; }
  };
  let app = appPlan(records.filter((obj) => !(obj.isSidechain && inlineSubagents)), isInstruction);
  // A long turn pushes the list out of what was read. Look further back, to the list or the start of the turn.
  if (!app.steps && !worker && !tail.complete && !tail.failed && (app.changed || !records.some(isInstruction))) {
    const own = (obj) => !obj.isSidechain && (untouchedCopy || !isCopied(obj));
    const look = (isStart) => appPlan(scanBack(filePath, isPlanLine, (obj) => own(obj) && isStart(obj)).filter(own), isInstruction);
    // Whether an older command started a turn is not known here, so it ends the search as well.
    if (!app.changed) app = look((obj) => hasAppList(obj) || isInstruction(obj) || Boolean(ownCommand(obj)));
    // The turn goes on with the list of an earlier one.
    if (app.changed && !app.steps) app = look(hasAppList);
  }
  if (app.steps) {
    // The app checks the last step off by itself when the turn ends as it should.
    const finished = turnEnded && lastRole === 'assistant' && !hasError && !interrupted && !cutOff &&
      !app.steps.some((step) => step?.status === 'pending');
    progress = stepProgress(finished ? app.steps.map((step) => ({ ...step, status: 'completed' })) : app.steps, CLAUDE_STEP);
  }

  // Records exist but none of them can be placed: neither conversation nor known bookkeeping.
  const nothingKnown = tail.complete && tail.lines >= 10 &&
    !tail.records.some((obj) => isTurn(obj) || CLAUDE_META_TYPES.has(obj.type));
  if (nothingKnown || tail.capped) {
    unreadable = Math.max(1, unreadable);
    unreadableLast = true;
  }

  const suspect = !unreadableLast && !tail.failed &&
    isFormatSuspect(looksChanged, records.filter((obj) => isTurn(obj) && !(obj.isSidechain && inlineSubagents)));

  // The record that names the starter follows the copied turns, so in a long fork it is not read.
  const parent = startedBy || copiedFrom || otherLaunch;
  return { cwd, gitBranch, parentId: parent ? `claude:${parent}` : undefined, copiedFrom, untouchedCopy,
    named: Boolean(custom || generated || summaryTitle),
    lastTurnIn: lastTurn?.sessionId || '', suspect, title: sessionTitle(custom, generated, summaryTitle, title, lastUserPrompt), createdAt, lastTurnAt, version, logs: logs.slice(-8),
    recentTurns: recentTurns.slice(-6), lastRole,
    // The summary stays that of the last answer until there is a new one, and so do its pictures.
    sent: fullSummary === errorSummary ? [] : currentTurnSummary ? sent : sentBefore, openTools: [...openTools.values()], turnEnded,
    failed: tail.failed, unreadable, unreadableLast, hasError, summary, currentTurnSummary, fullSummary, rawLastAssistant,
    lastUserPrompt, lastToolName, lastToolDetail, progress,
    lastSettings: worker ? null : readSettings(filePath, tail, unreadableLast) };
}

// The dashboard's names for the modes it can continue. Modes it does not offer stay unnamed.
const CLAUDE_MODES = { plan: 'readonly', acceptEdits: 'workspace_auto', auto: 'auto' };

function readSettings(filePath, tail, unreadable) {
  const read = (records) => {
    const settings = { model: '', reasoningEffort: '' };
    const planExits = new Set();
    for (const obj of records) if (isTurn(obj) && !obj.isSidechain) noteSettings(settings, obj, planExits);
    return settings;
  };
  let settings = read(tail.records);
  // The prompt that names the mode can lie before a long turn, outside of what was read.
  if (settings.permissionMode === undefined && !tail.complete) {
    const more = readTailRecords(filePath, { want: 1,
      relevant: (obj) => obj.type === 'user' && !obj.isSidechain && typeof obj.permissionMode === 'string' });
    if (more.found) settings = read(more.records);
    else unreadable ||= !more.complete;
  }
  return finishSettings(settings, unreadable || tail.failed);
}

function noteSettings(settings, obj, planExits) {
  const content = Array.isArray(obj.message?.content) ? obj.message.content : [];
  if (obj.type === 'assistant') {
    // The CLI writes its own notices under the model name <synthetic>.
    if (isSafeModelId(obj.message?.model)) {
      settings.model = obj.message.model;
      settings.reasoningEffort = isEffort(obj.effort) ? obj.effort : '';
    }
    for (const block of content) if (block?.type === 'tool_use' && block.name === 'ExitPlanMode') planExits.add(block.id);
    return;
  }
  if (typeof obj.permissionMode === 'string') {
    settings.permissionMode = Object.hasOwn(CLAUDE_MODES, obj.permissionMode) ? CLAUDE_MODES[obj.permissionMode] : '';
  } else if (content.some((block) => block?.type === 'tool_result' && !block.is_error && planExits.has(block.tool_use_id))) {
    // An approved plan ends plan mode, but the record does not say which mode follows.
    settings.permissionMode = '';
  }
}

/** The pictures a call hands over to the user, as { path, label, cwd }. */
function sentPictures(block, cwd) {
  if (block?.type !== 'tool_use' || !/(^|__)SendUserFile$/.test(block.name || '') || !Array.isArray(block.input?.files)) return [];
  const files = block.input.files.filter((file) => typeof file === 'string' && pictureFile(file, cwd));
  const caption = files.length === 1 && typeof block.input.caption === 'string' ? truncate(block.input.caption, 200) : '';
  return files.map((file) => ({ path: file, label: caption, cwd }));
}

function claudeMessages(obj, commands) {
  if (!isTurn(obj) || isBrokenTurn(obj) || obj.isApiErrorMessage) return [];
  const content = obj.message?.content ?? obj.content;
  if (obj.type === 'user') return isUserPrompt(obj, commands) ? [{ role: 'user', text: promptText(content) }] : [];
  return (Array.isArray(content) ? withPlanText(content) : [{ type: 'text', text: content }])
    .flatMap((block) => {
      if (block?.type === 'text' && block.text?.trim()) return [{ role: 'assistant', text: block.text }];
      const sent = sentPictures(block, obj.cwd);
      return sent.length ? [{ role: 'assistant', sent }] : [];
    });
}

/**
 * Messages that hold blocks of an unknown kind where their text should be, and commands with a text of
 * which nothing says whether it was sent to the model.
 */
function claudeMissed(records, commands) {
  const unclear = (obj) => {
    const text = ownCommand(obj);
    const known = text.match(COMMAND);
    return text && (!known || known[4]?.trim()) && commands.wasSent(obj) === undefined;
  };
  let count = records.filter(unclear).length;
  const answers = new Map(); // message ID -> what its blocks are; each is a record of its own
  for (const obj of records) {
    const content = obj.message?.content ?? obj.content;
    if (!isTurn(obj) || !Array.isArray(content) || obj.isApiErrorMessage || obj.isMeta || obj.isCompactSummary) continue;
    const unknown = content.some((block) => !isKnownBlock(block));
    if (obj.type === 'user') {
      if (unknown && !promptText(content) && !content.some((block) => /(^|_)tool_result$/.test(block?.type || ''))) count++;
      continue;
    }
    const id = obj.message?.id || obj;
    const answer = answers.get(id) || {};
    answers.set(id, answer);
    answer.unknown ||= unknown;
    answer.said ||= content.some((block) => typeof block === 'string' || (block?.type === 'text' && typeof block.text === 'string'));
    answer.stop = obj.message?.stop_reason || answer.stop;
  }
  // New kinds of blocks next to a text or a call are routine.
  for (const { unknown, said, stop } of answers.values()) if (unknown && !said && stop && stop !== 'tool_use') count++;
  return count;
}

function readTranscript(filePath, all, seen) {
  // Older versions wrote subagent turns into the parent transcript. They are not part of the user's
  // conversation, unless the file holds nothing else.
  let ownTurns = false;
  const commands = commandLog();
  // The first prompt of a large file is looked for apart from the rest, record by record.
  if (all) {
    for (const line of readHeadLines(filePath, 4 * 1024 * 1024, Infinity)) {
      if (!line.includes('<local-command-') && !line.includes('<command-name>')) continue;
      try { commands.note(JSON.parse(line)); } catch { /* the last line may be cut */ }
    }
  }
  const read = (included) => readFullTurns(filePath, {
    all,
    // Every record comes by here once while the file is read, and again when the turns are put together.
    messages: (obj) => {
      commands.note(obj);
      return included(obj) ? claudeMessages(obj, commands) : [];
    },
    isKnown: (obj) => (isTurn(obj) && !isBrokenTurn(obj)) || CLAUDE_META_TYPES.has(obj.type),
    isBroken: (obj) => included(obj) && (isUnknownTurn(obj) || (isTurn(obj) && isBrokenTurn(obj))),
    missed: (records) => claudeMissed(records.filter(included), commands),
  });
  const main = read((obj) => {
    if (obj.isSidechain) return false;
    ownTurns ||= isTurn(obj);
    return !seen.has(obj.uuid);
  });
  const nothingFound = main.turns.length === 0 && (!main.failed || main.failed === 'format');
  return nothingFound && !ownTurns ? read((obj) => !seen.has(obj.uuid)) : main;
}

/** The IDs of all records of a transcript, in order. */
function recordIds(filePath) {
  const ids = [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    let rest = '';
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      const text = rest + buf.toString('latin1', 0, n);
      // Quotes inside of a message are escaped, so only the records' own IDs match.
      for (const [, id] of text.matchAll(/"uuid":"([^"\\]+)"/g)) ids.push(id);
      rest = text.slice(-200);
    }
  } finally {
    fs.closeSync(fd);
  }
  return ids;
}

/**
 * `earlier`: the transcripts of the same conversation under its old IDs, oldest first, as { file, keptUntil }.
 * `file` is '' for a deleted one. What was copied counts once. `keptUntil` is there when the user edited a
 * message and sent it again: the first version and its answer stay behind that record. The reader sees them,
 * but `all`, which another agent gets to work with, leaves them out and counts them as `replaced`.
 */
export function readClaudeConversation(filePath, { all, earlier = [] } = {}) {
  const own = readTranscript(filePath, all, new Set());
  if (!earlier.length || own.failed || (!all && own.turns.length >= CONVERSATION_TURNS)) return own;
  const files = [...earlier, { file: filePath }];
  const ids = files.map(({ file }) => { try { return recordIds(file); } catch { return []; } });
  const read = (i, without) => {
    const skip = new Set(without);
    for (const id of ids.slice(0, i).flat()) skip.add(id);
    try { return readTranscript(files[i].file, all, skip); } catch (err) { return { turns: [], failed: err.code || 'format' }; }
  };
  const gone = new Set();
  if (all) {
    const later = new Set(); // what the conversation went on with
    for (let i = files.length - 1; i >= 0; i--) {
      const end = ids[i].lastIndexOf(files[i].keptUntil); // an ID can be listed twice
      if (end >= 0) for (const id of ids[i].slice(end + 1)) if (!later.has(id)) gone.add(id);
      for (const id of ids[i]) if (!gone.has(id)) later.add(id);
    }
  }
  const parts = files.map((_, i) => read(i, gone));
  const turns = parts.flatMap((part) => part.turns);
  const lost = parts.some((part) => part.failed);
  if (!all) return { turns: turns.slice(-CONVERSATION_TURNS), failed: null, partial: lost || parts.some((part) => part.partial) };
  const replaced = gone.size ? files.reduce((n, _, i) => n + read(i, ids[i].filter((id) => !gone.has(id))).turns.length, 0) : 0;
  return { turns, failed: null, replaced, gap: lost || parts.some((part) => part.gap), missed: parts.reduce((n, part) => n + (part.missed || 0), 0) };
}

/** Decide the state from the CLI's own report when there is one, otherwise from the transcript. */
function classifyClaude(s, ageMs, cli, cliAbsent) {
  const finished = () => {
    if (ageMs >= DAY_MS) return { status: 'done' };
    if (s.unreadableLast || s.failed) return { status: 'attention', unreadable: true };
    return { status: s.hasError || s.rawLastAssistant ? 'attention' : 'done' };
  };
  const userTool = s.openTools.find((tool) => CLAUDE_USER_TOOLS.has(tool.name));
  const approvable = s.openTools.find((tool) => !CLAUDE_NON_APPROVAL_TOOLS.has(tool.name));
  const label = (userTool || approvable || s.openTools[0])?.label || s.lastToolName || '도구 실행';
  const ask = userTool?.name === 'AskUserQuestion' ? `답변 대기 중: ${label}` : `실행 승인 대기 중: ${label}`;

  if (cli?.status === 'waiting') {
    const approval = /permission|sandbox|worker/.test(cli.waitingFor);
    return { status: 'attention', turnActive: true,
      question: userTool || approval ? ask : '세션에서 입력을 기다리고 있습니다.' };
  }
  if (cli?.status === 'busy') return { status: 'running', turnActive: true };
  // A prompt is written slightly before the CLI reports that it is busy.
  if (cli?.status === 'idle' && ageMs >= 5000) return finished();

  if (s.failed || s.unreadableLast || s.hasError || (s.turnEnded && s.openTools.length === 0)) return finished();
  // The CLI lists every live session, so a quiet one it does not know has been closed mid-turn.
  if (cliAbsent && ageMs >= (cliAbsent.closed ? 1 : 10) * 60 * 1000) return finished();
  if (userTool && ageMs < DAY_MS) return { status: 'attention', turnActive: true, question: ask };

  const subagentsOnly = s.openTools.length > 0 && s.openTools.every((tool) => CLAUDE_SUBAGENT_TOOLS.has(tool.name));
  const quietAfter = approvable ? 15 * 1000 : subagentsOnly ? 30 * 60 * 1000 : 5 * 60 * 1000;
  const open = openTurnStatus({ ageMs, hasOpenTool: s.openTools.length > 0, quietAfter });
  if (open.status === 'stalled') return finished();
  return { ...open, turnActive: open.status === 'running' && ageMs < 30 * 60 * 1000 };
}

/**
 * The record of a session that its card is made from. The CLI may still add bookkeeping to one that
 * the session has left, so the last turn decides. The time of the file stands in where that is unknown.
 */
function latestRecord(files) {
  const hasTurns = ({ s }) => Boolean(s.summary || s.logs.length || s.unreadable || s.failed);
  // No turn is later than its file: such a time comes from a clock that was wrong.
  const lastAt = ({ file, s }) => Math.min(s.lastTurnAt || Infinity, file.mtimeMs);
  return files.map((file) => ({ file, s: cachedByFile(file.path, parseClaudeTranscript) }))
    .filter((r) => r.s.failed !== 'ENOENT' && (hasTurns(r) || r.s.title)) // deleted since it was listed, or empty
    .sort((a, b) => hasTurns(b) - hasTurns(a) || lastAt(b) - lastAt(a) || b.file.mtimeMs - a.file.mtimeMs)[0];
}

export async function fetchClaudeTasks({ lookbackDays = 14, homeDir = CLAUDE_HOME, agents, inUse = () => false, keepIds = new Set(),
  appDir = homeDir === CLAUDE_HOME ? CLAUDE_APP_DIR : null } = {}) {
  const projectsDir = path.join(homeDir, 'projects');
  let found;
  let folderError = '';
  const readErrors = [];
  try {
    found = collectJsonlFiles(projectsDir, [], 0, (code) => { folderError = code; });
  } catch (err) {
    return err.code === 'ENOENT'
      ? { available: false, state: 'missing', reason: '~/.claude/projects not found', tasks: [] }
      : { available: false, state: 'error', reasonCode: 'permission', reason: err.code || err.message, tasks: [] };
  }

  const now = Date.now();
  const cutoffMs = now - lookbackDays * 24 * 60 * 60 * 1000;
  const files = found
    .filter((f) => f.mtimeMs >= cutoffMs || keepIds.has(`claude:${path.basename(f.path, '.jsonl')}`))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  // A session that moved to another folder leaves its old record behind. Two cards with one ID would
  // overwrite each other's state, so all records of a session count as one.
  const sessions = new Map(); // session ID -> its files
  for (const file of files) {
    const sessionId = path.basename(file.path, '.jsonl');
    if (sessions.has(sessionId)) sessions.get(sessionId).push(file);
    else sessions.set(sessionId, [file]);
  }

  const tasks = [];
  const workers = [];
  const budget = tokenBudget();
  let unreadable = 0;
  let version = '';
  // Another home (tests, other accounts) is unknown to the default CLI, and old files need no lookup.
  if (agents === undefined) {
    agents = homeDir === CLAUDE_HOME && files.some((f) => now - f.mtimeMs < DAY_MS) ? await claudeAgents() : null;
  }

  function subagentFiles(sessionId) {
    const files = [];
    for (const copy of recordsOf.get(sessionId) || []) {
      const workerDir = path.join(path.dirname(copy.path), sessionId, 'subagents');
      if (!fs.existsSync(workerDir)) continue;
      // One folder that cannot be read must not take the other sessions down.
      try {
        files.push(...collectJsonlFiles(workerDir, [], 0, (code) => { folderError = code; }));
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') folderError = err.code || err.message;
      }
    }
    return files;
  }

  const { archived, renamed, inventory } = appDir ? readClaudeApp(appDir, (code) => { folderError ||= code; }) : { archived: new Map(), renamed: [] };
  const recordsOf = new Map(); // session ID -> all its files, also old ones
  for (const file of found) {
    const id = path.basename(file.path, '.jsonl');
    recordsOf.set(id, [...(recordsOf.get(id) || []), file]);
  }
  // Only a conversation that can be read, and goes at least as far, stands in for its copy.
  const isCoveredBy = (sessionId, copy) => {
    const s = latestRecord(recordsOf.get(sessionId) || [])?.s;
    return Boolean(s?.lastRole && !s.failed && !s.unreadableLast && s.lastTurnAt >= copy.lastTurnAt);
  };
  const hidden = new Map(); // unused copy -> its parent
  const isLive = (sessionId) => ['busy', 'waiting'].includes(agents?.get(sessionId)?.status);

  // The app can go on with a conversation under a new ID, in a copy of its recent part. It is one card, which
  // reads all its records. An old one that was used after the app had left it stays a card of its own.
  const goesOnAs = new Map(); // old ID -> new ID
  const named = []; // the same as pairs, since several records can name one
  const left = new Map(); // old ID -> when
  const kept = new Map(); // old ID -> the last record kept of it
  for (const { ids, leftAt, keptUntil } of renamed) {
    for (const [i, id] of ids.slice(0, -1).entries()) {
      const next = ids.slice(i + 1).findLast((other) => sessions.has(other));
      if (!next) continue;
      const old = latestRecord(recordsOf.get(id) || [])?.s; // its file may be gone, but not what the user wrote on its card
      if (old && (old.failed || old.unreadableLast || !(old.lastTurnAt <= leftAt[id] + 10 * 1000))) continue;
      if (isLive(id) || inUse(`claude:${id}`) || latestRecord(sessions.get(next))?.s.untouchedCopy || !isCoveredBy(next, old || { lastTurnAt: 0 })) continue;
      goesOnAs.set(id, next);
      named.push([id, next]);
      left.set(id, leftAt[id] ?? 0);
      if (keptUntil[id]) kept.set(id, keptUntil[id]);
    }
  }
  const latestId = (id) => {
    const seen = new Set();
    while (goesOnAs.has(id) && !seen.has(id)) { seen.add(id); id = goesOnAs.get(id); }
    return id;
  };
  // Two sessions can name the same old one, and damaged records each other. Then every one keeps its card.
  const unclear = named.filter(([id, next]) => latestId(next) !== latestId(id) || goesOnAs.has(latestId(id)));
  for (const [id] of unclear) goesOnAs.delete(id);
  const formerIds = new Map(); // current ID -> its old ones, latest first
  for (const id of [...goesOnAs.keys()].sort((a, b) => left.get(a) - left.get(b))) formerIds.set(latestId(id), [id, ...(formerIds.get(latestId(id)) || [])]);

  for (const sessionId of new Set([...sessions.keys()].map(latestId))) {
    if (tasks.length >= 40 && !keepIds.has(`claude:${sessionId}`)) continue;
    const copies = sessions.get(sessionId);
    const former = formerIds.get(sessionId) || [];
    const record = latestRecord(copies);
    if (!record) continue;
    const { file, s } = record;
    // Opening a side chat already writes the copy. Until something is said in it, there is nothing to
    // show that the card of the original does not show.
    if (s.untouchedCopy && !isLive(sessionId) && isCoveredBy(s.copiedFrom, s)) {
      hidden.set(`claude:${sessionId}`, s.parentId);
      continue;
    }
    if (s.failed) readErrors.push(s.failed);
    // A session that goes on after it was put away, here or in a terminal, comes back to the board.
    const sourceArchived = archived.has(sessionId) && !isLive(sessionId) && s.lastTurnAt <= archived.get(sessionId) + 10 * 1000;
    const { cwd, gitBranch, summary, logs, hasError, progress } = s;
    const before = former.map((id) => latestRecord(recordsOf.get(id) || [])).filter(Boolean); // latest first
    // Without a name of its own the conversation is called after its start, which may not have been copied.
    const title = s.named ? s.title : (before.find((r) => r.s.named) || before.at(-1))?.s.title || s.title;

    const ageMs = now - file.mtimeMs;
    const listed = agents?.get(sessionId);
    if (listed) listedSessions.add(file.path);
    // An older report of "idle" says nothing about a turn that was written after it.
    const cli = listed?.status === 'idle' && file.mtimeMs > listed.checkedAt + 1000 ? null : listed;
    const cliAbsent = agents && !listed
      ? { checkedAt: agents.checkedAt, closed: listedSessions.has(file.path) } : null;
    const state = classifyClaude(s, ageMs, cli, cliAbsent);
    let { status } = state;
    if (s.unreadable && !sourceArchived && ageMs < DAY_MS) {
      unreadable++;
      version ||= s.version;
    }
    // While the CLI itself says what the session does, the state does not come from the transcript.
    const isSuspect = s.suspect && !s.failed && !sourceArchived && ageMs < DAY_MS && cli?.status !== 'busy' && cli?.status !== 'waiting';

    const gitInfo = getGitInfo(cwd);
    const analysis = analyzeAssistantMessage(s.rawLastAssistant, {
      forcedQuestion: state.question || '',
    });
    if (status === 'attention' && !hasError && !state.unreadable && analysis.actionType === 'waiting') {
      status = 'waiting';
    }
    const runningDetail = pickRunningDetail({
      // a quiet command is what the user has to judge
      currentStep: state.statusBasis ? '' : progress?.currentStep || '',
      summary: state.statusBasis ? '' : s.currentTurnSummary,
      lastToolName: s.lastToolName,
      lastToolDetail: s.lastToolDetail,
    });

    // Subagents may still write to the folder that the session has left.
    const children = new Map(); // file name -> its latest record
    const lastTurnOf = (child) => cachedByFile(child.path, (file) => parseClaudeTranscript(file, { worker: true })).lastTurnAt;
    for (const id of [sessionId, ...former]) {
      const files = new Map();
      for (const child of subagentFiles(id)) {
        const name = path.basename(child.path);
        if (name.startsWith('agent-') && !(files.get(name)?.mtimeMs >= child.mtimeMs)) files.set(name, { ...child, sessionId: id });
      }
      // Of an old ID's subagent there can be a copy, which has nothing newer to tell. What was confirmed
      // is stored under the first one.
      for (const [name, child] of files) {
        if (!children.has(name) || lastTurnOf(child) >= lastTurnOf(children.get(name))) children.set(name, child);
      }
    }
    // A fork also gets copies of the subagents so far. They count once, where they worked.
    const originals = new Set(s.copiedFrom && children.size
      ? [s.copiedFrom, s.parentId.slice('claude:'.length)].filter((id) => !former.includes(id)).flatMap(subagentFiles).map((file) => path.basename(file.path)) : []);
    for (const child of children.values()) {
      if (child.mtimeMs < cutoffMs) continue;
      const detail = cachedByFile(child.path, (file) => parseClaudeTranscript(file, { worker: true }));
      // One that went on in the fork has turns of its own.
      if (originals.has(path.basename(child.path)) && detail.lastTurnIn !== sessionId && !detail.failed) continue;
      const childAge = now - child.mtimeMs;
      const phase = classifyClaude(detail, childAge, null, null);
      // A parent may finish before its background work. Only discount an
      // estimated run after the existing active-turn grace period expires.
      const staleTool = phase.statusBasis === 'estimate' && !phase.turnActive &&
        (state.status !== 'running' || cliAbsent?.closed || cli?.status === 'idle');
      const report = analyzeAssistantMessage(detail.rawLastAssistant, { forcedQuestion: phase.question || '' });
      const unknown = staleTool || detail.failed || detail.unreadableLast || (!detail.lastRole && !detail.openTools.length && !detail.hasError);
      workers.push({
        id: 'worker:' + child.sessionId + ':' + path.basename(child.path), parentId: 'claude:' + sessionId,
        title: detail.title || detail.lastUserPrompt || 'Claude',
        ...workerState(phase.status, report, detail.hasError, unknown),
        updatedAt: child.mtimeMs,
        actionHighlight: phase.question || detail.progress?.currentStep || report.actionHighlight || detail.summary,
        progress: detail.progress, lastUserPrompt: detail.lastUserPrompt,
      });
    }
    // What was sent again had been answered, so that answer counts too. Without a record the sum is unknown.
    const oldPaths = former.map((id) => {
      const all = recordsOf.get(id) || [];
      return (latestRecord(all)?.file || all[0])?.path || '';
    });
    const usage = readJoinedUsage([...oldPaths, file.path], '"usage"', extractClaudeUsage, budget);

    tasks.push({
      [Symbol.for('clef.transcript')]: file.path,
      ...(former.length && { [Symbol.for('clef.earlier')]: former.flatMap((id) => {
        const old = recordsOf.has(id) ? latestRecord(recordsOf.get(id))?.file.path : '';
        return old === undefined ? [] : { file: old, keptUntil: kept.get(id) };
      }).reverse() }),
      id: `claude:${sessionId}`,
      rawId: sessionId,
      ...(former.length && { formerIds: former.map((id) => `claude:${id}`) }),
      parentId: s.parentId,
      agent: 'Claude',
      title: title ||
        `Claude 세션 (${sessionId.slice(0, 8)})`,
      summary: summary || `작업 폴더: ${cwd || path.basename(path.dirname(file.path))}`,
      fullSummary: s.fullSummary || summary || `작업 폴더: ${cwd || path.basename(path.dirname(file.path))}`,
      // Only while the card itself says that an answer is awaited.
      questions: (state.question && s.openTools.find((tool) => tool.questions.length)?.questions) || [],
      // Without text in the current turn, the last answer belongs to an earlier instruction.
      nextMessage: status !== 'running' && s.currentTurnSummary && !state.question && !hasError ? suggestedMessage(s.rawLastAssistant) : '',
      actionType:
        status === 'attention'
          ? state.unreadable
            ? 'unreadable'
            : hasError && !state.question
              ? 'blocked'
              : analysis.actionType
          : status === 'waiting'
            ? 'waiting'
            : null,
      actionHighlight:
        status === 'running'
          ? runningDetail || '작업 진행 중...'
          : analysis.actionHighlight || summary || `작업 폴더: ${cwd || path.basename(path.dirname(file.path))}`,
      progress,
      prLinks: analysis.prLinks,
      lastUserPrompt: s.lastUserPrompt,
      recentTurns: s.recentTurns,
      [Symbol.for('clef.sent')]: s.sent,
      lastSettings: s.lastSettings,
      status,
      statusBasis: isSuspect ? 'suspect' : state.statusBasis || null,
      ...(isSuspect && { cliVersion: s.version }),
      turnActive: Boolean(state.turnActive),
      readFailed: Boolean(state.unreadable && s.failed),
      cli: cli?.status ? cli : null,
      cliAbsent,
      repo: gitInfo.repo !== 'unknown' ? gitInfo.repo : path.basename(path.dirname(file.path)),
      branch: gitBranch || gitInfo.branch || '-',
      cwd,
      tokensUsed: usage?.total || 0,
      tokensCached: usage?.cached || 0,
      createdAt: Math.min(s.createdAt, file.birthtimeMs || file.mtimeMs,
        ...before.map((r) => r.s.createdAt)),
      updatedAt: file.mtimeMs,
      sourceArchived,
      logs,
    });
  }

  // What was opened from an unused copy belongs to the session that the copy stands for, and what was
  // opened under an old ID to the current one, which itself belongs to whatever had started the old one.
  const standsFor = (task, parent) => {
    const id = parent.slice('claude:'.length);
    if (task.formerIds?.includes(parent)) return latestRecord(recordsOf.get(id) || [])?.s.parentId;
    return goesOnAs.has(id) ? `claude:${goesOnAs.get(id)}` : hidden.has(parent) ? hidden.get(parent) : parent;
  };
  for (const task of tasks) {
    const seen = new Set([task.id]);
    let parent = task.parentId;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const next = standsFor(task, parent);
      if (next === parent) break;
      parent = next;
      if (seen.has(parent)) parent = undefined; // damaged records that name each other
    }
    task.parentId = parent;
  }
  attachWorkers(tasks, workers);
  return { available: true, state: unreadable || folderError || readErrors.length ? 'partial' : 'ok', unreadable, version,
    readFailed: readErrors.length, readError: readErrors[0],
    ...(folderError && { reasonCode: 'permission', reason: folderError }), inventory: !folderError && inventory && { ...inventory, isLive }, source: 'projects/*.jsonl', tasks };
}
