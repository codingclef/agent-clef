import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const MANAGED_WORKTREES_DIR = path.resolve(os.homedir(), '.agentclef', 'worktrees');

export function isManagedWorktree(cwd, baseDir = MANAGED_WORKTREES_DIR) {
  if (!cwd || typeof cwd !== 'string') return false;
  const resolved = path.resolve(cwd);
  return resolved.startsWith(path.resolve(baseDir) + path.sep);
}

/** The folder as shown to the user when it no longer exists, otherwise null. Other read errors are not called missing. */
export function missingFolder(cwd, home = os.homedir()) {
  if (!cwd || typeof cwd !== 'string') return null;
  try {
    if (fs.statSync(cwd).isDirectory()) return null;
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return null;
  }
  return cwd.startsWith(home + path.sep) ? '~' + cwd.slice(home.length) : cwd;
}

export function isAllowedLocalRequest({ method = 'GET', host = '', origin = '', port = 4173 }) {
  // Reads expose transcripts and diffs, so DNS rebinding must be blocked for every method.
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  if (Number(port) === 80) allowedHosts.add('localhost').add('127.0.0.1');
  if (!allowedHosts.has(String(host || '').trim().toLowerCase())) return false;

  const m = String(method).toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;

  const cleanOrigin = String(origin || '').trim().toLowerCase();
  if (!cleanOrigin) return true; // Local CLI callers (e.g. clef-hook.mjs) do not send Origin
  return cleanOrigin === `http://localhost:${port}` || cleanOrigin === `http://127.0.0.1:${port}`;
}

let openPicker = null;
let pickerProcess = null;

/**
 * Asks for a folder in the macOS dialog. Resolves to its path, or null when the user cancels.
 * Only one dialog is open at a time: asking again waits for the same answer.
 * There is no timeout, because the dialog stays until the user answers.
 */
export function pickFolder({ platform = process.platform, run = execFile } = {}) {
  if (platform !== 'darwin') return Promise.reject(new Error('Folder picker needs macOS'));
  openPicker ||= new Promise((resolve, reject) => {
    // "activate" brings the dialog in front of the browser.
    pickerProcess = run('osascript', ['-e', 'activate', '-e', 'POSIX path of (choose folder)'], (err, stdout, stderr) => {
      if (err) return String(stderr).includes('(-128)') ? resolve(null) : reject(err);
      // osascript ends the line and marks folders with a slash. Spaces belong to the name.
      const folder = String(stdout).replace(/\n$/, '').replace(/(.)\/$/, '$1');
      // The one-line path box would drop a line break, and what is left could name another folder.
      if (/[\r\n]/.test(folder)) return reject(new Error('Folder name with a line break'));
      resolve(folder);
    });
  }).finally(() => { openPicker = null; pickerProcess = null; });
  return openPicker;
}

/** Without this an unanswered dialog would keep a stopped server running. */
export function closePicker() {
  pickerProcess?.kill();
}

let prevCpuTimes = null;
let cachedCpuPct = 0;

function readCpuTimes() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function sampleCpuPct() {
  const current = readCpuTimes();
  if (!prevCpuTimes) {
    prevCpuTimes = current;
    const load = os.loadavg()[0] || 0;
    const cores = Math.max(1, os.cpus().length);
    cachedCpuPct = Math.min(100, Math.round((load / cores) * 100));
    return cachedCpuPct;
  }
  const idleDiff = current.idle - prevCpuTimes.idle;
  const totalDiff = current.total - prevCpuTimes.total;
  prevCpuTimes = current;
  if (totalDiff > 0) {
    cachedCpuPct = Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
  }
  return cachedCpuPct;
}

function readMacMemoryUsedBytes() {
  return new Promise((resolve) => {
    execFile('vm_stat', [], { timeout: 1500 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      try {
        const pageSizeMatch = stdout.match(/page size of (\d+) bytes/i);
        const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
        const getPages = (label) => {
          const m = stdout.match(new RegExp(`${label}:\\s+(\\d+)`, 'i'));
          return m ? Number(m[1]) : 0;
        };
        const active = getPages('Pages active');
        const wired = getPages('Pages wired down');
        const compressed = getPages('Pages occupied by compressor');
        const usedBytes = (active + wired + compressed) * pageSize;
        resolve(usedBytes > 0 ? usedBytes : null);
      } catch {
        resolve(null);
      }
    });
  });
}

export async function getSystemMetrics() {
  const cpuPct = sampleCpuPct();
  const totalBytes = os.totalmem();
  let usedBytes = totalBytes - os.freemem();

  if (process.platform === 'darwin') {
    const macUsed = await readMacMemoryUsedBytes();
    if (macUsed != null && macUsed <= totalBytes) {
      usedBytes = macUsed;
    }
  }

  const memPct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
  const toGb = (b) => Math.round((b / (1024 ** 3)) * 10) / 10;

  return {
    cpuPct,
    memPct,
    memUsedGb: toGb(usedBytes),
    memTotalGb: toGb(totalBytes),
    load1m: Number((os.loadavg()[0] || 0).toFixed(1)),
  };
}

export function parseGitPorcelain(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .filter((l) => l.length > 0);

  let branch = '';
  const files = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      branch = line.slice(3).split('...')[0].trim();
      continue;
    }
    if (line.length < 4) continue;
    const rawCode = line.slice(0, 2);
    const filePath = line.slice(3).trim();
    if (!filePath) continue;

    let code = 'M';
    if (rawCode === '??') code = '?';
    else if (rawCode.includes('A')) code = 'A';
    else if (rawCode.includes('D')) code = 'D';
    else if (rawCode.includes('R')) code = 'R';
    else if (rawCode.includes('U')) code = 'U';

    files.push({ code, path: filePath });
  }

  const counts = { modified: 0, added: 0, deleted: 0, untracked: 0 };
  for (const f of files) {
    if (f.code === '?') counts.untracked++;
    else if (f.code === 'A') counts.added++;
    else if (f.code === 'D') counts.deleted++;
    else counts.modified++;
  }

  return {
    branch,
    totalFiles: files.length,
    counts,
    files: files.slice(0, 40),
    truncated: files.length > 40,
  };
}

function execGit(args, cwd) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 3000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout || '');
    });
  });
}

export async function getTaskGitSummary(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { isGitRepo: false, reason: '작업 폴더 없음' };
  }

  const [statusOut, diffStatOut] = await Promise.all([
    execGit(['status', '--porcelain=v1', '-b'], cwd),
    execGit(['diff', '--shortstat'], cwd),
  ]);

  if (statusOut == null) {
    return { isGitRepo: false, reason: 'Git 리포지토리가 아님' };
  }

  const parsed = parseGitPorcelain(statusOut);
  return {
    isGitRepo: true,
    ...parsed,
    diffStat: (diffStatOut || '').trim(),
  };
}

export async function getTaskGitFileDiff(cwd, relPath) {
  if (!cwd || !fs.existsSync(cwd)) {
    const err = new Error('유효한 작업 폴더가 아닙니다.');
    err.statusCode = 400;
    throw err;
  }
  const cleanRel = String(relPath || '').trim();
  if (!cleanRel || cleanRel.includes('\0')) {
    const err = new Error('유효한 파일 경로가 아닙니다.');
    err.statusCode = 400;
    throw err;
  }

  const rootResolved = path.resolve(cwd);
  const targetResolved = path.resolve(rootResolved, cleanRel);
  if (targetResolved !== rootResolved && !targetResolved.startsWith(rootResolved + path.sep)) {
    const err = new Error('작업 폴더 외부 파일은 조회할 수 없습니다.');
    err.statusCode = 400;
    throw err;
  }

  let diff = await execGit(['diff', '--no-color', '--', cleanRel], cwd);
  let source = 'unstaged';

  if (!diff || !diff.trim()) {
    diff = await execGit(['diff', '--cached', '--no-color', '--', cleanRel], cwd);
    source = 'staged';
  }

  if (!diff || !diff.trim()) {
    // Untracked or newly added file preview
    if (fs.existsSync(targetResolved) && fs.statSync(targetResolved).isFile()) {
      const buf = fs.readFileSync(targetResolved);
      if (buf.includes(0)) {
        return { path: cleanRel, source: 'binary', diff: '(바이너리 파일은 미리보기를 지원하지 않습니다.)', truncated: false };
      }
      const text = buf.subarray(0, 12288).toString('utf8');
      const lines = text.split(/\r?\n/).slice(0, 220);
      diff = lines.map((l) => `+${l}`).join('\n');
      source = 'untracked';
      return {
        path: cleanRel,
        source,
        diff,
        truncated: buf.length > 12288 || text.split(/\r?\n/).length > 220,
      };
    }
    return { path: cleanRel, source: 'empty', diff: '(표시할 변경 내용이 없습니다.)', truncated: false };
  }

  const lines = diff.split(/\r?\n/);
  const maxLines = 280;
  const truncated = lines.length > maxLines;
  return {
    path: cleanRel,
    source,
    diff: lines.slice(0, maxLines).join('\n'),
    truncated,
  };
}

export async function removeManagedWorktree(worktreeCwd, { force = false, baseDir = MANAGED_WORKTREES_DIR } = {}) {
  if (!isManagedWorktree(worktreeCwd, baseDir)) {
    const err = new Error('AgentClef가 생성한 Worktree(~/.agentclef/worktrees/)만 정리할 수 있습니다.');
    err.statusCode = 400;
    throw err;
  }
  const resolved = path.resolve(worktreeCwd);
  if (!fs.existsSync(resolved)) {
    return { ok: true, removed: false, message: '이미 정리된 Worktree입니다.' };
  }

  // Locate main repository via .git file -> commondir
  let mainRepoCwd = null;
  try {
    const dotGit = path.join(resolved, '.git');
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const match = content.match(/gitdir:\s*(.+)/i);
      if (match) {
        const gitDir = path.resolve(resolved, match[1].trim());
        const commonDirFile = path.join(gitDir, 'commondir');
        if (fs.existsSync(commonDirFile)) {
          const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
          const commonGitDir = path.resolve(gitDir, relCommon);
          mainRepoCwd = path.dirname(commonGitDir);
        }
      }
    }
  } catch {
    // fallback below
  }

  if (!mainRepoCwd || !fs.existsSync(mainRepoCwd)) {
    const err = new Error('원본 Git 리포지토리를 찾을 수 없습니다.');
    err.statusCode = 400;
    throw err;
  }

  const args = force ? ['worktree', 'remove', '--force', resolved] : ['worktree', 'remove', resolved];
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: mainRepoCwd, timeout: 10000 }, (err, _stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || '').trim();
        const e = new Error(
          msg.includes('modified or untracked')
            ? '커밋되지 않은 변경 파일이 있어 안전상 중단했습니다. 강제 정리가 필요하면 확인 후 다시 시도하세요.'
            : `Worktree 정리 실패: ${msg}`
        );
        e.statusCode = msg.includes('modified or untracked') ? 409 : 400;
        e.needsForce = msg.includes('modified or untracked');
        return reject(e);
      }
      resolve({ ok: true, removed: true, message: 'Worktree를 깔끔하게 정리했습니다.' });
    });
  });
}
