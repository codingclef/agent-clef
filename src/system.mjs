import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';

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
