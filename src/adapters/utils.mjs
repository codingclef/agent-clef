import fs from 'node:fs';
import path from 'node:path';

export function normalizeTimestampMs(val) {
  if (val == null) return 0;
  if (typeof val === 'number') {
    if (val > 1e15) return Math.floor(val / 1e6); // nanoseconds
    if (val > 1e12) return Math.floor(val);       // milliseconds
    if (val > 1e9) return Math.floor(val * 1000); // seconds
    return 0;
  }
  const num = Number(val);
  if (!Number.isNaN(num) && num > 1e9) {
    return normalizeTimestampMs(num);
  }
  const parsed = Date.parse(String(val));
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function readHeadLines(filePath, maxBytes = 24576, maxLines = 20) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      return text.split(/\r?\n/).filter((l) => l.trim()).slice(0, maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

export function readTailLines(filePath, maxBytes = 65536, maxLines = 30) {
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    if (size === 0) return [];
    const readSize = Math.min(size, maxBytes);
    const offset = size - readSize;
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, offset);
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      // Drop potentially truncated first line if we started mid-file
      if (offset > 0 && lines.length > 1) {
        lines.shift();
      }
      return lines.slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/**
 * Resolve repo name and git branch from a working directory without spawning git.
 * Supports both regular repos (.git/HEAD) and git worktrees (.git file with gitdir: ...).
 */
export function getGitInfo(cwd) {
  if (!cwd || typeof cwd !== 'string') {
    return { repo: 'unknown', branch: '-' };
  }

  let current = cwd;
  for (let depth = 0; depth < 8; depth++) {
    const gitPath = path.join(current, '.git');
    try {
      if (fs.existsSync(gitPath)) {
        const stat = fs.statSync(gitPath);
        let gitDir = gitPath;
        if (stat.isFile()) {
          const content = fs.readFileSync(gitPath, 'utf8');
          const match = content.match(/gitdir:\s*(.+)/i);
          if (match) {
            gitDir = path.resolve(current, match[1].trim());
          }
        }
        const headPath = path.join(gitDir, 'HEAD');
        let branch = '-';
        if (fs.existsSync(headPath)) {
          const head = fs.readFileSync(headPath, 'utf8').trim();
          if (head.startsWith('ref: refs/heads/')) {
            branch = head.slice('ref: refs/heads/'.length);
          } else if (head.startsWith('ref: ')) {
            branch = head.slice('ref: '.length);
          } else if (head.length >= 7) {
            branch = head.slice(0, 7);
          }
        }

        // For worktrees under ~/.codex/worktrees/... try to infer real repo name from commondir
        let repo = path.basename(current);
        const commonDirFile = path.join(gitDir, 'commondir');
        if (fs.existsSync(commonDirFile)) {
          const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
          const commonGitDir = path.resolve(gitDir, relCommon);
          const parentRepo = path.basename(path.dirname(commonGitDir));
          if (parentRepo && parentRepo !== '.git') {
            repo = parentRepo;
          }
        }
        return { repo, branch };
      }
    } catch {
      // ignore permission errors while walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return {
    repo: path.basename(cwd) || cwd,
    branch: '-',
  };
}

function decodeBasicEntities(str) {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function truncate(str, maxLen = 140) {
  const clean = decodeBasicEntities(String(str ?? '')).replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function formatLogTime(tsMs) {
  if (!tsMs) return '--:--:--';
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
