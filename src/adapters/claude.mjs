import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getGitInfo,
  normalizeTimestampMs,
  readHeadLines,
  readTailLines,
  truncate,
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

export async function fetchClaudeTasks({ lookbackDays = 14 } = {}) {
  const projectsDir = path.join(CLAUDE_HOME, 'projects');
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
    let createdAt = file.birthtimeMs || file.mtimeMs;

    for (const line of headLines) {
      try {
        const obj = JSON.parse(line);
        if (!cwd && obj.cwd) cwd = obj.cwd;
        if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
        const ts = normalizeTimestampMs(obj.timestamp);
        if (ts && ts < createdAt) createdAt = ts;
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
    let hasError = false;
    let summary = '';

    for (const line of tailLines) {
      try {
        const obj = JSON.parse(line);
        if (!cwd && obj.cwd) cwd = obj.cwd;
        if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
        const ts = normalizeTimestampMs(obj.timestamp);
        const timeTag = ts ? `[${formatLogTime(ts)}]` : '';

        if (obj.type === 'assistant') {
          lastRole = 'assistant';
          const content = obj.message?.content ?? obj.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block?.type === 'tool_use' && block.name) {
                logs.push(`${timeTag} 🔧 ${block.name}`.trim());
              } else if (block?.type === 'text' && block.text) {
                const msg = truncate(block.text, 130);
                logs.push(`${timeTag} ${msg}`.trim());
                summary = msg;
              }
            }
          } else {
            const msg = truncate(extractTextContent(content), 130);
            if (msg) {
              logs.push(`${timeTag} ${msg}`.trim());
              summary = msg;
            }
          }
        } else if (obj.type === 'user') {
          const txt = extractTextContent(obj.message?.content ?? obj.content);
          if (txt && !txt.trim().startsWith('<local-command-') && !txt.trim().startsWith('<command-name>')) {
            lastRole = 'user';
            logs.push(`${timeTag} 👤 ${truncate(txt, 110)}`.trim());
          }
        } else if (obj.type === 'system' && obj.isApiErrorMessage) {
          hasError = true;
          const msg = truncate(obj.content || 'Claude API 오류', 130);
          logs.push(`${timeTag} ❌ ${msg}`.trim());
          summary = msg;
        }
      } catch {
        // ignore
      }
    }

    if (!title && !summary && logs.length === 0) continue;

    const ageMs = now - file.mtimeMs;
    let status = 'done';
    if (ageMs < 45 * 1000) {
      status = 'running';
    } else if (hasError) {
      status = 'blocked';
    } else if (lastRole === 'assistant' && ageMs < 24 * 60 * 60 * 1000) {
      status = 'attention';
    }

    const gitInfo = getGitInfo(cwd);
    const sessionId = path.basename(file.path, '.jsonl');

    tasks.push({
      id: `claude:${sessionId}`,
      rawId: sessionId,
      agent: 'Claude',
      title: title || `Claude 세션 (${sessionId.slice(0, 8)})`,
      summary: summary || `작업 폴더: ${cwd || path.basename(path.dirname(file.path))}`,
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
