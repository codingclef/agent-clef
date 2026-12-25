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
  pickRunningDetail,
  formatLogTime,
} from './utils.mjs';

const CLAUDE_HOME = process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude');

function collectJsonlFiles(dir, out = [], depth = 0) {
  if (depth > 3 || !fs.existsSync(dir)) return out;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'subagents') continue;
        collectJsonlFiles(full, out, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.statSync(full);
          out.push({ path: full, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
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

export async function fetchClaudeTasks({ lookbackDays = 14, homeDir = CLAUDE_HOME } = {}) {
  const projectsDir = path.join(homeDir, 'projects');
  if (!fs.existsSync(projectsDir)) {
    return { available: false, reason: '~/.claude/projects not found', tasks: [] };
  }

  const now = Date.now();
  const cutoffMs = now - lookbackDays * 24 * 60 * 60 * 1000;
  const files = collectJsonlFiles(projectsDir)
    .filter((f) => f.mtimeMs >= cutoffMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 40);

  const tasks = [];

  for (const file of files) {
    const headLines = readHeadLines(file.path, 24576, 15);
    const tailLines = readTailLines(file.path, 65536, 25);

    let cwd = '';
    let gitBranch = '';
    let title = '';
    let summaryTitle = '';
    let createdAt = file.birthtimeMs || file.mtimeMs;

    for (const line of headLines) {
      try {
        const obj = JSON.parse(line);
        if (!cwd && obj.cwd) cwd = obj.cwd;
        if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
        const ts = normalizeTimestampMs(obj.timestamp);
        if (ts && ts < createdAt) createdAt = ts;
        if (obj.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
          summaryTitle = obj.summary.trim();
        }
        if (!title && obj.type === 'user') {
          const txt = extractTextContent(obj.message?.content ?? obj.content);
          if (txt && !txt.startsWith('<')) {
            title = truncate(txt, 100);
          }
        }
      } catch {
        // ignore
      }
    }

    const logs = [];
    let lastRole = null;
    let lastAssistantHasToolUse = false;
    let lastEntryIsPendingTool = false;
    let pendingToolLabel = '';
    let hasError = false;
    let summary = '';
    let fullSummary = '';
    let rawLastAssistant = '';
    let lastUserPrompt = '';
    let lastToolName = '';
    let progress = null;

    for (const line of tailLines) {
      try {
        const obj = JSON.parse(line);
        if (!cwd && obj.cwd) cwd = obj.cwd;
        if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
        const ts = normalizeTimestampMs(obj.timestamp);
        const timeTag = ts ? `[${formatLogTime(ts)}]` : '';

        if (obj.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
          summaryTitle = obj.summary.trim();
          continue;
        }
        if (obj.type === 'assistant') {
          lastRole = 'assistant';
          lastAssistantHasToolUse = false;
          lastEntryIsPendingTool = false;
          pendingToolLabel = '';
          const content = obj.message?.content ?? obj.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block?.type === 'tool_use' && block.name) {
                lastAssistantHasToolUse = true;
                lastToolName = block.name;
                if (block.name !== 'TodoWrite') {
                  lastEntryIsPendingTool = true;
                  const label = block.input?.description || block.input?.command || block.name;
                  pendingToolLabel = truncate(String(label), 100);
                }
                if (block.name === 'TodoWrite' && Array.isArray(block.input?.todos) && block.input.todos.length > 0) {
                  const todos = block.input.todos;
                  const doneCount = todos.filter((t) => t.status === 'completed').length;
                  const active = todos.find((t) => t.status === 'in_progress') || todos.find((t) => t.status === 'pending');
                  progress = {
                    done: doneCount,
                    total: todos.length,
                    currentStep: active?.content ? truncate(active.content, 100) : '',
                  };
                }
                logs.push(`${timeTag} 🔧 ${block.name}`.trim());
              } else if (block?.type === 'text' && block.text && block.text.trim()) {
                rawLastAssistant = block.text;
                const msg = truncate(stripMarkdown(block.text), 160);
                if (msg) {
                  logs.push(`${timeTag} ${msg}`.trim());
                  summary = msg;
                  fullSummary = truncatePreserveLines(block.text, 2000);
                }
              }
            }
          } else {
            const rawText = extractTextContent(content);
            const msg = truncate(stripMarkdown(rawText), 160);
            if (msg) {
              rawLastAssistant = rawText;
              logs.push(`${timeTag} ${msg}`.trim());
              summary = msg;
              fullSummary = truncatePreserveLines(rawText, 2000);
            }
          }
        } else if (obj.type === 'user') {
          lastEntryIsPendingTool = false;
          pendingToolLabel = '';
          const txt = extractTextContent(obj.message?.content ?? obj.content);
          if (txt && txt.trim() && !txt.trim().startsWith('<local-command-') && !txt.trim().startsWith('<command-name>')) {
            lastRole = 'user';
            lastAssistantHasToolUse = false;
            hasError = false;
            progress = null;
            lastToolName = '';
            lastUserPrompt = truncate(stripMarkdown(txt), 100);
            logs.push(`${timeTag} 👤 ${truncate(txt, 110)}`.trim());
          }
        } else if (obj.type === 'system' && obj.isApiErrorMessage) {
          lastEntryIsPendingTool = false;
          pendingToolLabel = '';
          hasError = true;
          const rawErr = obj.content || 'Claude API 오류';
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

    if (!title && !summary && logs.length === 0) continue;

    const ageMs = now - file.mtimeMs;
    const isAwaitingApproval =
      lastEntryIsPendingTool &&
      ageMs >= 15 * 1000 &&
      ageMs < 24 * 60 * 60 * 1000;

    let status = 'done';
    if (isAwaitingApproval) {
      status = 'attention';
    } else if (ageMs < 45 * 1000 && (lastRole === 'user' || lastAssistantHasToolUse)) {
      status = 'running';
    } else if (hasError) {
      status = 'blocked';
    } else if (lastRole === 'assistant' && ageMs < 24 * 60 * 60 * 1000) {
      status = 'attention';
    }

    const gitInfo = getGitInfo(cwd);
    const sessionId = path.basename(file.path, '.jsonl');
    const approvalQuestion = isAwaitingApproval
      ? `실행 승인 대기 중: ${pendingToolLabel || lastToolName || '도구 실행'}`
      : '';

    const analysis = analyzeAssistantMessage(rawLastAssistant, {
      forcedQuestion: approvalQuestion,
    });
    const runningDetail = pickRunningDetail({
      currentStep: progress?.currentStep || '',
      summary: lastRole === 'user' ? '' : summary,
      lastToolName,
    });

    tasks.push({
      id: `claude:${sessionId}`,
      rawId: sessionId,
      agent: 'Claude',
      title:
        truncate(stripMarkdown(summaryTitle || title), 100) ||
        `Claude 세션 (${sessionId.slice(0, 8)})`,
      summary: summary || `작업 폴더: ${cwd || path.basename(path.dirname(file.path))}`,
      fullSummary: fullSummary || summary || `작업 폴더: ${cwd || path.basename(path.dirname(file.path))}`,
      actionType: status === 'attention' ? analysis.actionType : status === 'blocked' ? 'blocked' : null,
      actionHighlight:
        status === 'running'
          ? runningDetail || '작업 진행 중...'
          : analysis.actionHighlight || summary || `작업 폴더: ${cwd || path.basename(path.dirname(file.path))}`,
      progress,
      prLinks: analysis.prLinks,
      lastUserPrompt,
      status,
      repo: gitInfo.repo !== 'unknown' ? gitInfo.repo : path.basename(path.dirname(file.path)),
      branch: gitBranch || gitInfo.branch || '-',
      cwd,
      tokensUsed: 0,
      createdAt,
      updatedAt: file.mtimeMs,
      sourceArchived: false,
      logs: logs.slice(-8),
    });
  }

  return { available: true, source: 'projects/*.jsonl', tasks };
}
