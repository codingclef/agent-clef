import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getGitInfo,
  normalizeTimestampMs,
  readHeadLines,
  readTailLines,
  truncate,
  truncatePreserveLines,
  stripMarkdown,
  analyzeAssistantMessage,
  formatLogTime,
} from './utils.mjs';

const ANTIGRAVITY_HOME =
  process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity');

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

function cleanUserText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const reqMatch = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  let text = reqMatch ? reqMatch[1] : raw;
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '');
  text = text.replace(/<\/?USER_REQUEST>/g, '');
  return text.trim();
}

function extractTextFromEntry(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.content === 'string') return obj.content;
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.message === 'string') return obj.message;
  if (Array.isArray(obj.parts)) {
    const t = obj.parts.find((p) => typeof p?.text === 'string')?.text;
    if (t) return t;
  }
  if (Array.isArray(obj.content)) {
    const t = obj.content.find((p) => typeof p?.text === 'string')?.text;
    if (t) return t;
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

export async function fetchAntigravityTasks({ lookbackDays = 14 } = {}) {
  const brainDir = path.join(ANTIGRAVITY_HOME, 'brain');
  if (!fs.existsSync(brainDir)) {
    return { available: false, reason: '~/.gemini/antigravity/brain not found', tasks: [] };
  }

  const now = Date.now();
  const cutoffMs = now - lookbackDays * 24 * 60 * 60 * 1000;
  const entries = [];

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
        if (stat.mtimeMs >= cutoffMs) {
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
  } catch {
    return { available: false, reason: 'cannot read brain directory', tasks: [] };
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const tasks = [];

  for (const item of entries) {
    if (tasks.length >= 40) break;

    const headLines = readHeadLines(item.path, 32768, 15);
    if (headLines.length === 0) continue;

    // Skip internal subagent transcripts (which start with SYSTEM_MESSAGE rather than USER_INPUT)
    try {
      const firstObj = JSON.parse(headLines[0]);
      if (firstObj.source === 'SYSTEM' || firstObj.type === 'SYSTEM_MESSAGE') {
        continue;
      }
    } catch {
      // continue parsing
    }

    const tailLines = readTailLines(item.path, 65536, 30);

    let title = '';
    let cwd = '';
    let createdAt = item.birthtimeMs || item.mtimeMs;

    for (const line of headLines) {
      try {
        const obj = JSON.parse(line);
        const ts = normalizeTimestampMs(obj.created_at || obj.timestamp || obj.ts);
        if (ts && ts < createdAt) createdAt = ts;
        if (!cwd && (obj.cwd || obj.workspace)) cwd = obj.cwd || obj.workspace;

        const txt = extractTextFromEntry(obj);
        if (!cwd && txt) cwd = guessWorkspaceFromText(txt);
        if (!cwd && obj.tool_calls) cwd = guessWorkspaceFromToolCalls(obj.tool_calls);

        const isUser =
          obj.source === 'USER_EXPLICIT' ||
          obj.type === 'USER_INPUT' ||
          String(obj.role || '').toLowerCase() === 'user';

        if (!title && isUser && txt) {
          const cleaned = cleanUserText(txt);
          if (cleaned) title = truncate(cleaned, 100);
        }
      } catch {
        // ignore
      }
    }

    const logs = [];
    let lastRole = null;
    let lastPlannerHasTools = false;
    let hasRunningStep = false;
    let hasError = false;
    let summary = '';
    let fullSummary = '';
    let rawLastAssistant = '';
    let lastUserPrompt = '';
    let currentFocus = '';
    let progress = null;
    let pendingQuestion = '';
    let lastToolName = '';
    let tokensUsed = 0;

    for (const line of tailLines) {
      try {
        const obj = JSON.parse(line);
        const ts = normalizeTimestampMs(obj.created_at || obj.timestamp || obj.ts);
        const timeTag = ts ? `[${formatLogTime(ts)}]` : '';
        const txt = extractTextFromEntry(obj);

        if (!cwd && txt) cwd = guessWorkspaceFromText(txt);
        if (!cwd && obj.tool_calls) cwd = guessWorkspaceFromToolCalls(obj.tool_calls);

        if (obj.status === 'RUNNING') {
          hasRunningStep = true;
        }

        if (obj.source === 'USER_EXPLICIT' || obj.type === 'USER_INPUT') {
          lastRole = 'user';
          lastPlannerHasTools = false;
          hasError = false;
          pendingQuestion = '';
          const cleaned = cleanUserText(txt);
          if (cleaned) {
            lastUserPrompt = truncate(stripMarkdown(cleaned), 100);
            logs.push(`${timeTag} 👤 ${truncate(cleaned, 110)}`.trim());
          }
        } else if (obj.type === 'PLANNER_RESPONSE' || obj.source === 'MODEL') {
          if (obj.type === 'GENERIC') {
            if (obj.status === 'RUNNING') {
              logs.push(`${timeTag} ⏳ 도구 실행 중...`.trim());
            }
            continue;
          }

          lastRole = 'assistant';
          const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
          lastPlannerHasTools = toolCalls.length > 0;

          if (typeof obj.input_tokens === 'number' || typeof obj.output_tokens === 'number') {
            tokensUsed =
              (obj.input_tokens || 0) + (obj.cache_read_tokens || 0) + (obj.output_tokens || 0);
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
                const doneCount = parsedSteps.filter((s) => s.status === 'done').length;
                const activeStep =
                  parsedSteps.find((s) => s.status === 'in_progress') ||
                  parsedSteps.find((s) => s.status === 'pending');
                progress = {
                  done: doneCount,
                  total: parsedSteps.length,
                  currentStep: activeStep?.title ? truncate(activeStep.title, 100) : '',
                };
              }
            } else if (tc.name === 'ask_question' && tc.args?.questions) {
              const parsedQs = safeJsonParse(tc.args.questions);
              if (Array.isArray(parsedQs) && parsedQs[0]?.question) {
                pendingQuestion = String(parsedQs[0].question);
              }
            } else {
              lastToolName = tc.name;
              logs.push(`${timeTag} 🔧 ${tc.name}`.trim());
            }
          }

          if (txt) {
            hasError = false;
            rawLastAssistant = txt;
            const msg = truncate(stripMarkdown(txt), 160);
            logs.push(`${timeTag} ${msg}`.trim());
            summary = msg;
            fullSummary = truncatePreserveLines(txt, 2000);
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
    let status = 'done';
    if (pendingQuestion && ageMs < 24 * 60 * 60 * 1000) {
      status = 'attention';
    } else if (
      (hasRunningStep && ageMs < 5 * 60 * 1000) ||
      (ageMs < 45 * 1000 && (lastRole === 'user' || lastPlannerHasTools))
    ) {
      status = 'running';
    } else if (hasError) {
      status = 'blocked';
    } else if (lastRole === 'assistant' && !lastPlannerHasTools && ageMs < 24 * 60 * 60 * 1000) {
      status = 'attention';
    }

    const gitInfo = cwd ? getGitInfo(cwd) : { repo: 'antigravity', branch: '-' };
    const analysis = analyzeAssistantMessage(rawLastAssistant, { forcedQuestion: pendingQuestion });
    const runningDetail =
      currentFocus ||
      progress?.currentStep ||
      (lastToolName ? `도구 실행 중 (${lastToolName})` : '') ||
      summary;

    tasks.push({
      id: `antigravity:${item.id}`,
      rawId: item.id,
      agent: 'Gemini',
      title: truncate(stripMarkdown(title), 100) || `Antigravity 대화 (${item.id.slice(0, 8)})`,
      summary: summary || 'Antigravity 로컬 대화 세션',
      fullSummary: fullSummary || summary || 'Antigravity 로컬 대화 세션',
      actionType: status === 'attention' ? analysis.actionType : status === 'blocked' ? 'blocked' : null,
      actionHighlight:
        status === 'running'
          ? runningDetail || '작업 진행 중...'
          : analysis.actionHighlight || summary || 'Antigravity 로컬 대화 세션',
      progress,
      prLinks: analysis.prLinks,
      lastUserPrompt,
      status,
      repo: gitInfo.repo,
      branch: gitInfo.branch,
      cwd,
      tokensUsed,
      createdAt,
      updatedAt: item.mtimeMs,
      sourceArchived: false,
      logs: logs.length > 0 ? logs.slice(-8) : [`[${formatLogTime(item.mtimeMs)}] 세션 로드됨`],
    });
  }

  return { available: true, source: 'brain/*/transcript.jsonl', tasks };
}
