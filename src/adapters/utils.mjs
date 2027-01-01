import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pictureReferences } from '../pictures.mjs';

export const ANTIGRAVITY_HOME = process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity');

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
      return headLines(buf.subarray(0, fs.readSync(fd, buf, 0, maxBytes, 0)), maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** When a transcript was last written, whether or not it was compressed since. 0 if there is none. */
export function writtenAt(filePath) {
  for (const file of [filePath, `${filePath}.zst`]) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat) return Math.floor(stat.mtimeMs);
  }
  return 0;
}

export const headLines = (buf, maxLines) => buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).slice(0, maxLines);

/**
 * How to read both ends of a transcript: `tail(options)` like readTailRecords, and
 * `head(maxBytes, maxLines)` like readHeadLines.
 */
export const fileEnds = (filePath) => ({
  tail: (options) => readTailRecords(filePath, options),
  head: (maxBytes, maxLines) => readHeadLines(filePath, maxBytes, maxLines),
});

const loading = new Map(); // name -> { key, value }, value is the promise that a `compute` returned
const fileCache = new Map(); // name -> { key, value, usedAt }, least recently used first
const CACHE_SIZE = 400;
const CACHE_KEEP_MS = 5 * 60 * 1000;

/**
 * Reuse `compute(filePath)` until the file changes. Only small summaries belong here.
 * A result with `failed` set (the file could not be read) is never kept: reading may work again
 * without the file changing. It is returned over the last good summary, if there is one.
 * With `lasting` set as well, only a changed file can help, so that is kept until then.
 * `compute` may return a promise. Then this does too, unless the result is already known.
 * Files with the same `name` hold the same content, one at a time.
 */
export function cachedByFile(filePath, compute, name = filePath) {
  let key;
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    key = stat && [stat.ino, stat.size, stat.mtimeMs].join(':');
  } catch { /* compute finds out why */ }
  if (!key) return compute(filePath);
  const hit = fileCache.get(name);
  if (hit?.key === key) return remember(name, key, hit.value);
  const running = loading.get(name);
  if (running?.key === key) return running.value;
  const value = compute(filePath);
  if (!(value instanceof Promise)) return remember(name, key, value);
  const entry = { key, value: value.then((result) => remember(name, key, result)).finally(() => {
    if (loading.get(name) === entry) loading.delete(name);
  }) };
  loading.set(name, entry);
  return entry.value;
}

function remember(name, key, value) {
  if (value.missing) return value;
  if (value.failed) {
    const { failed, lasting = false } = value;
    value = { ...(fileCache.get(name)?.value || value), failed, lasting };
    if (!lasting) return value;
  }
  fileCache.delete(name);
  const now = Date.now();
  fileCache.set(name, { key, value, usedAt: now });
  // Every refresh reads the same files in the same order. Dropping one that is still in use would
  // make each refresh parse all of them again, so above the limit only unused ones go.
  for (const [oldest, { usedAt }] of fileCache) {
    if (fileCache.size <= CACHE_SIZE || now - usedAt < CACHE_KEEP_MS) break;
    fileCache.delete(oldest);
  }
  return value;
}

/**
 * `unknown` is set when the permission was not found in a transcript that could not be read, or not far
 * enough back. That differs from one that names a permission the dashboard does not offer.
 */
export function finishSettings({ permissionMode, ...settings }, unreadable) {
  const unknown = Boolean(unreadable) && permissionMode === undefined;
  return { ...settings, permissionMode: permissionMode || '', ...(unknown && { unknown }) };
}

const dbCache = new Map(); // database path -> { key, value } of its last successful query
// SQLite writes a commit to the file shortly before other processes can read it.
const DB_SETTLE_MS = 2000;

/** Changes with every write to a SQLite database, also one that is still only in its -wal file. */
export function dbStamp(dbPath) {
  let file = dbPath;
  // Behind a symbolic link, SQLite keeps the -wal file next to the real one.
  try { file = fs.realpathSync(dbPath); } catch { /* missing */ }
  const stamps = [file, `${file}-wal`].map((name) => {
    const stat = fs.statSync(name, { bigint: true, throwIfNoEntry: false });
    // Readers may create an empty -wal file. It says as little as a missing one.
    return stat?.size ? { key: [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'), at: Number(stat.ctimeMs) } : { key: '-', at: 0 };
  });
  return { key: stamps.map((s) => s.key).join('|'), at: Math.max(...stamps.map((s) => s.at)) };
}

/**
 * Reuse the result of `query()` until the database or `args` change. `args` must hold everything
 * else the result depends on. A result with `error` set is never kept, nor is one read while the
 * database was changing or had only just changed: it may be older than the file it was read from.
 * The result is shared between calls, so callers must not modify it.
 */
export async function cachedByDb(dbPath, args, query) {
  const stamp = () => {
    try { return dbStamp(dbPath); } catch { return null; }
  };
  const before = stamp();
  const startedAt = Date.now();
  const key = before && JSON.stringify([before.key, args]);
  const hit = dbCache.get(dbPath);
  if (key && hit?.key === key) return hit.value;
  const value = await query();
  const settled = before && startedAt - before.at >= DB_SETTLE_MS && stamp()?.key === before.key;
  if (settled && !value.error) dbCache.set(dbPath, { key, value });
  return value;
}

/**
 * Parse the end of a JSONL transcript, reading further back until enough conversation is found.
 * One tool result can exceed any fixed window, and dozens of bookkeeping records can follow it.
 * With `isBoundary`, reading also continues until a record that starts or ends a turn is found.
 * `capped` means the byte limit was reached before any relevant record appeared, and `failed`
 * holds the error code when the file could not be read. `broken` counts lines that are no JSON, but
 * not a last one without its end, which may still be being written.
 */
export function readTailRecords(filePath, options) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    return tailRecords(size, (length) => {
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      return buf;
    }, options);
  } catch (err) {
    return { ...NO_RECORDS, failed: err.code || 'EIO' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export const MAX_TAIL_BYTES = 4 * 1024 * 1024;
const NO_RECORDS = { records: [], lines: 0, broken: 0, found: 0, complete: true, capped: false, failed: null };

/** The same for a transcript of `size` bytes whose last `length` bytes `readEnd(length)` returns. */
export function tailRecords(size, readEnd, { relevant, isPrompt = () => true, isBoundary, want = 30,
  firstBytes = 65536, promptBytes = 1024 * 1024, maxBytes = MAX_TAIL_BYTES, hardMaxBytes = maxBytes * 8 } = {}) {
  let result = NO_RECORDS;
  for (let bytes = firstBytes; size > 0; bytes *= 2) {
    const length = Math.min(size, bytes);
    const buf = readEnd(length);
    const complete = length === size;
    // Started mid-file: everything before the first newline is a truncated line.
    const start = complete ? 0 : buf.indexOf(10) + 1;
    const lines = !complete && start === 0 ? [] :
      buf.toString('utf8', start).split(/\r?\n/).filter((l) => l.trim());
    const records = [];
    const unfinished = length > 0 && buf[length - 1] !== 10 ? lines.length - 1 : -1;
    let broken = 0;
    lines.forEach((line, i) => {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') records.push(obj);
      } catch {
        if (i !== unfinished) broken++;
      }
    });
    const hits = records.filter(relevant);
    // A few huge lines are ordinary tool output, so look further before calling the format unknown.
    const limit = hits.length === 0 && records.length < 20 ? hardMaxBytes : maxBytes;
    const capped = !complete && length >= limit;
    result = { records, lines: lines.length, broken, found: hits.length, complete, capped: capped && hits.length === 0, failed: null };
    if (complete || capped) break;
    if (isBoundary && !hits.some(isBoundary)) continue;
    if (hits.length >= want && (length >= promptBytes || hits.some(isPrompt))) break;
  }
  return result;
}

/**
 * The records of a transcript that `isWanted(line)` names, from its end back to the first one `isStart`
 * accepts, oldest first; none when there is no such start. Pictures and tool output make a single turn tens
 * of megabytes long, so the other lines are not parsed.
 */
export function scanBack(filePath, isWanted, isStart, { chunkBytes = 1024 * 1024, maxBytes = CONVERSATION_BYTES } = {}) {
  const records = [];
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    let rest = []; // the end of a line that starts further back
    for (let start = size; start > 0 && size - start < maxBytes;) {
      const length = Math.min(chunkBytes, start);
      start -= length;
      const chunk = Buffer.alloc(length);
      fs.readSync(fd, chunk, 0, length, start);
      rest.unshift(chunk);
      if (start > 0 && !chunk.includes(10)) continue;
      const buf = Buffer.concat(rest);
      let end = buf.length;
      while (end > 0) {
        const newline = buf.lastIndexOf(10, end - 1);
        if (newline < 0 && start > 0) break;
        const line = buf.subarray(newline + 1, end);
        end = Math.max(newline, 0);
        if (!isWanted(line)) continue;
        let obj;
        try { obj = JSON.parse(line.toString('utf8')); } catch { continue; }
        if (!obj || typeof obj !== 'object') continue;
        records.push(obj);
        if (isStart(obj)) return records.reverse();
      }
      rest = [buf.subarray(0, end)];
    }
  } catch {
    // What could not be found is left out. The card itself does not depend on it.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return [];
}

/**
 * Does `check(records)` find that records no longer say what the state is judged by? It reads
 * fields that may have changed, and failing on one must not take the other sessions down.
 */
export function isFormatSuspect(check, records) {
  try { return check(records); } catch { return true; }
}

/** How much of the start and the end of a transcript its conversation can need. */
export const CONVERSATION_HEAD_BYTES = 4 * 1024 * 1024;
export const CONVERSATION_BYTES = 64 * 1024 * 1024;
export const CONVERSATION_TURNS = 50;
const TURN_CHARS = 20000;

/** One message in full, with its line breaks. Null when nothing is left to show. */
export function fullTurn(role, raw, ts, max = TURN_CHARS) {
  const text = stripClefTags(raw).replace(/\r\n?/g, '\n');
  if (!text) return null;
  const time = ts ? formatLogTime(ts) : '';
  if (text.length <= max) return { role, text, time };
  // Do not cut a character in half.
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return { role, text: text.slice(0, end), time, truncated: true };
}

// The record with the first prompt, from the start of a transcript that is not read as a whole.
function firstPrompt(ends, messages) {
  for (const line of ends.head(CONVERSATION_HEAD_BYTES, Infinity)) {
    try {
      const obj = JSON.parse(line);
      if (messages(obj).some(({ role }) => role === 'user')) return [obj];
    } catch {
      // The last line may be cut.
    }
  }
  return [];
}

/**
 * The latest messages of a transcript in full, for a reader who asked for them. They are too large
 * for the task list, which is sent on every update and keeps its short `recentTurns`.
 * `messages(record)` returns the { role, text } entries of a record. For files handed over it returns
 * { role, sent }, which belong to what was said before, or { role, docs }, which belong to the last answer
 * to the same instruction. `copies` is how many records can repeat one message. `isKnown` tells an empty
 * session from a format that is not understood.
 * `partial` means that a message among the returned ones was recorded in such a format.
 * With `all`, every message is returned uncut, and of a file too large for that at least the first prompt.
 * `gap` then says that what stands between that one and the rest was not read, and `missed` counts the
 * messages that were found but not understood. The adapter's `missed(records)` finds those that `isBroken`
 * does not know; the shorter view is left as it is.
 * `ends` reads a transcript that is not a plain file.
 */
export function readFullTurns(filePath, { messages, isKnown, isBroken = () => false, missed = () => 0, copies = 1, all = false,
  ends = fileEnds(filePath) }) {
  const safely = (obj) => { try { return messages(obj); } catch { return []; } };
  const tail = ends.tail({
    relevant: (obj) => safely(obj).some(({ text }) => text !== undefined), want: all ? Infinity : CONVERSATION_TURNS * copies,
    maxBytes: 32 * 1024 * 1024, hardMaxBytes: CONVERSATION_BYTES, ...(all && { firstBytes: 32 * 1024 * 1024 }),
  });
  if (tail.failed) return { turns: [], failed: tail.failed };
  const turns = [];
  let last = '';
  let gapAt = -1;
  let start = all && !tail.complete ? firstPrompt(ends, safely) : [];
  // The part that was read may reach back to the first prompt.
  const reached = start.length > 0 && tail.records.find((obj) => safely(obj).some(({ role }) => role === 'user'));
  if (reached && JSON.stringify(reached) === JSON.stringify(start[0])) start = [];
  const gap = all && !tail.complete && (start.length > 0 || !reached);
  let docs = new Map(); // path -> document written since the last instruction; the latest version counts
  const handOverDocs = (time) => {
    if (!docs.size) return;
    if (turns.at(-1)?.role !== 'assistant') turns.push({ role: 'assistant', text: '', time });
    turns.at(-1).docs = [...docs.values()];
    docs = new Map();
  };
  let time = '';
  for (const obj of [...start, ...tail.records]) {
    if (isBroken(obj)) gapAt = turns.length;
    for (const { role, text, sent, docs: written } of safely(obj)) {
      if (written) {
        if (!all) for (const doc of written) docs.set(doc.path, doc);
        time = formatLogTime(normalizeTimestampMs(obj.created_at || obj.timestamp || obj.ts));
        continue;
      }
      if (role === 'user') handOverDocs(time);
      if (sent) {
        // Pictures handed over next to the text belong to what was said before them.
        if (all) continue;
        if (turns.at(-1)?.role !== role) turns.push({ role, text: '', time: formatLogTime(normalizeTimestampMs(obj.timestamp)) });
        (turns.at(-1).sent ||= []).push(...sent);
        last = '';
        continue;
      }
      const key = `${role}:${stripClefTags(text).replace(/\s+/g, '')}`;
      if (copies > 1 && key === last) continue;
      const turn = fullTurn(role, text, normalizeTimestampMs(obj.timestamp || obj.ts || obj.created_at), all ? Infinity : undefined);
      if (!turn) continue;
      last = key;
      turns.push(turn);
    }
  }
  handOverDocs(time);
  if (all) {
    let count = tail.broken;
    try { count += tail.records.filter(isBroken).length + missed(tail.records); } catch { count++; }
    const unknown = tail.complete && tail.lines >= 10 && !tail.records.some(isKnown);
    return { turns, failed: turns.length === 0 && (tail.capped || count > 0 || unknown) ? 'format' : null, gap, missed: count };
  }
  const unreadable = turns.length === 0 &&
    (tail.capped || tail.records.some(isBroken) || (tail.complete && tail.lines >= 10 && !tail.records.some(isKnown)));
  return { turns: turns.slice(-CONVERSATION_TURNS), failed: unreadable ? 'format' : null,
    partial: gapAt >= 0 && turns.length > 0 && (turns.length < CONVERSATION_TURNS || gapAt > turns.length - CONVERSATION_TURNS) };
}

/** Finds the ID that a session has now. The Claude app can go on with one under a new ID. */
export function currentIds(tasks) {
  const renamed = new Map(tasks.flatMap((task) => (task.formerIds || []).map((id) => [id, task.id])));
  return (id) => renamed.get(id) ?? id;
}

const MINUTE = 60 * 1000;
export const DAY_MS = 24 * 60 * MINUTE;
/** What a card says when the user declined a request and that ended the turn. */
export const DECLINED_TEXT = '거절한 요청은 실행하지 않았습니다. 계속하려면 다음 지시를 보내 주세요.';

/**
 * Classify a turn that the transcript shows as unfinished. Elapsed time alone cannot tell a long
 * command from an approval prompt, so a quiet turn stays "running" and is marked as an estimate.
 * `quietAfter` is how long silence is normal for what is currently open.
 */
export function openTurnStatus({ ageMs, hasOpenTool, quietAfter }) {
  if (ageMs >= DAY_MS) return { status: 'done' };
  if (!hasOpenTool && ageMs >= quietAfter) return { status: 'stalled' };
  return ageMs < quietAfter ? { status: 'running' } : { status: 'running', statusBasis: 'estimate' };
}

// Ends a program that hangs, also one that ignores being asked to stop: the updates of every agent wait
// for it. A healthy one can take seconds when the CPU is busy. At most two run after each other in one
// collection, which has to end before the server gives it up (STUCK_MS).
export const READ_LIMIT = { timeout: 10000, killSignal: 'SIGKILL' };

/** Last meaningful stderr line; execFile's own message embeds the whole script. */
export function describeQueryError(err, stderr = '') {
  if (err?.code === 'ENOENT') return { reasonCode: 'no_python', reason: 'python3 not found' };
  if (err?.killed) return { reasonCode: 'timeout', reason: 'query timed out' };
  const line = String(stderr).trim().split('\n').pop();
  return { reasonCode: 'db', reason: truncate(line || 'query failed', 160) };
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

// An impossible number stays as written; decoding it would throw.
const fromCode = (raw, code) => (code <= 0x10ffff ? String.fromCodePoint(code) : raw);

function decodeBasicEntities(str) {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (raw, hex) => fromCode(raw, parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (raw, dec) => fromCode(raw, parseInt(dec, 10)))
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

const CLEF_TAG_RE = /<!--\s*clef:([\s\S]*?)-->/gi;
// The suggestion is a whole message, so unlike the other fields it may contain "|". It is the last field.
const NEXT_RE = /(?:^|\|)\s*next\s*=([\s\S]*)$/i;

export function parseClefTag(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  let lastBody = null;
  let match;
  CLEF_TAG_RE.lastIndex = 0;
  while ((match = CLEF_TAG_RE.exec(rawText)) !== null) {
    lastBody = match[1];
  }
  if (!lastBody) return null;

  const fields = {};
  // What the suggested message mentions is not a field.
  for (const part of lastBody.replace(NEXT_RE, '').split('|')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key && val) fields[key] = val;
  }

  const rawStatus = (fields.status || '').toLowerCase();
  let actionType = null;
  if (rawStatus === 'decision' || rawStatus === 'needs_user' || rawStatus === 'question') {
    actionType = 'decision';
  } else if (rawStatus === 'review' || rawStatus === 'done' || rawStatus === 'info') {
    actionType = 'review';
  } else if (rawStatus === 'blocked' || rawStatus === 'error') {
    actionType = 'blocked';
  } else if (rawStatus === 'waiting' || rawStatus === 'wait' || rawStatus === 'pending') {
    actionType = 'waiting';
  }

  const highlight = fields.action || fields.question || fields.reason || fields.summary || '';
  if (!actionType && !highlight) return null;

  return {
    status: rawStatus || null,
    actionType: actionType || 'review',
    actionHighlight: highlight ? truncate(highlight, 220) : '',
  };
}

const FIELD_RE = /\|\s*(?:status|action|question|reason|summary)\s*=/i;
const MAX_NEXT = 2000;

/** The reply that the agent suggests in its status tag, or ''. A cut message must not be sent, so a too long one is dropped. */
export function suggestedMessage(rawText) {
  const raw = String(rawText ?? '');
  const tag = [...raw.matchAll(CLEF_TAG_RE)].at(-1);
  const text = tag?.[1].match(NEXT_RE)?.[1].trim() || '';
  // The message itself contained "-->" and ended the tag early, when it goes on behind it or a second one follows.
  const rest = tag ? raw.slice(tag.index + tag[0].length) : '';
  const cut = /^[^\S\n]*\S/.test(rest) || rest.includes('-->');
  // Nothing tells whether another field follows or the message mentions one, so where it ends is unknown.
  return cut || FIELD_RE.test(text) || text.length > MAX_NEXT ? '' : text;
}

const MAX_ASKED = 10;
const label = (value, max) => (typeof value === 'string' ? truncate(value, max) : '');

/**
 * Questions as an agent wrote them into its transcript, for display only. Claude and Codex name the
 * fields differently, and Codex may list plain strings or no choices at all.
 */
export function askedQuestions(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_ASKED).map((q) => ({
    question: label(q?.question || q?.title, 1000),
    header: label(q?.header, 100),
    multiSelect: q?.multiSelect === true,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, MAX_ASKED)
      .map((o) => ({ label: label(typeof o === 'string' ? o : o?.label, 300), description: label(o?.description, 600) }))
      .filter((o) => o.label),
  })).filter((q) => q.question);
}

export function stripClefTags(str) {
  return String(str ?? '').replace(CLEF_TAG_RE, '').trim();
}

// A tag whose end has not arrived yet, or never will. Other comments are part of the answer.
const PARTIAL_TAG_RE = /<!(?:-(?:-\s*(?:c(?:l(?:e(?:f(?::[\s\S]*)?)?)?)?)?)?)?$/i;

/** An answer that may have been cut anywhere, without its status tag. */
export function stripCutTags(str) {
  return stripClefTags(str).replace(PARTIAL_TAG_RE, '').trimEnd();
}

export function truncatePreserveLines(str, maxLen = 2000) {
  const clean = decodeBasicEntities(stripClefTags(str))
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function stripMarkdown(str) {
  return decodeBasicEntities(stripClefTags(str))
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^[\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^[\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/@\[Quote\]\s*/g, '')
    .replace(/https?:\/\/\S+/g, (url) => {
      const pr = url.match(/\/pull\/(\d+)/);
      return pr ? `PR #${pr[1]}` : url;
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A message of the short list on the task: { text, tables, pictures }. There is no room for a table, whose
 * cells would take the place of the words around it, or for pictures, so both are only counted.
 */
export function previewTurn(raw, maxLen) {
  let source = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/```[\s\S]*?```/g, ' ');
  const shown = pictureReferences(source);
  const pictures = new Set(shown.map(({ target }) => target)).size;
  // The name of a linked picture is part of the sentence.
  let at = 0;
  const pieces = [];
  for (const { image, start, end } of shown) {
    if (!image || start < at) continue;
    pieces.push(source.slice(at, start));
    at = end;
  }
  source = pieces.join('') + source.slice(at);
  const lines = source.split('\n');
  const kept = [];
  let tables = 0;
  for (let i = 0; i < lines.length; i++) {
    const rule = (lines[i + 1] || '').trim();
    if (lines[i].includes('|') && rule.includes('|') && rule.replace(/^\||\|$/g, '').split('|').every((mark) => /^:?-+:?$/.test(mark.trim()))) {
      tables++;
      for (i += 2; i < lines.length && lines[i].includes('|'); i++);
      i--;
    } else kept.push(lines[i]);
  }
  return { text: truncate(stripMarkdown(kept.join('\n')), maxLen), ...(tables && { tables }), ...(pictures && { pictures }) };
}

export function extractPrLinks(text) {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/https?:\/\/github\.com\/[^\s)\]>'"]+\/pull\/\d+/g);
  if (!matches) return [];
  const seen = new Set();
  const links = [];
  for (const raw of matches) {
    const url = raw.replace(/[.,;:]+$/, '');
    if (seen.has(url)) continue;
    seen.add(url);
    const num = url.match(/\/pull\/(\d+)/)?.[1];
    links.push({ label: num ? `PR #${num}` : 'PR', url });
    if (links.length >= 2) break;
  }
  return links;
}

const QUESTION_CUE_RE =
  /(\?\s*$|할까요|하실까요|볼까요|될까요|어떨까요|선택해\s*주|알려\s*주|확인\s*부탁|검토\s*부탁|승인해\s*주|승인\s*부탁|승인이\s*필요|승인\s*요청|말씀해\s*주|please confirm|would you like|which option|let me know|do you want)/i;

const COMPLETION_CUE_RE =
  /(완료했습니다|완료됐습니다|완료되었|머지.*완료|정리.*완료|적용했습니다|수정했습니다|생성했습니다|배포.*완료|반영했습니다|completed|merged|finished|pushed)/i;

const TOOL_LABELS = {
  run_command: '터미널 명령 실행 중',
  Bash: '터미널 명령 실행 중',
  exec_command: '터미널 명령 실행 중',
  exec: '터미널 명령 실행 중',
  shell: '터미널 명령 실행 중',
  edit_file: '파일 수정 중',
  Edit: '파일 수정 중',
  apply_patch: '코드 패치 적용 중',
  write_file: '파일 작성 중',
  Write: '파일 작성 중',
  read_file: '파일 확인 중',
  Read: '파일 확인 중',
  grep_search: '코드 검색 중',
  Grep: '코드 검색 중',
  find_by_name: '파일 탐색 중',
  Glob: '파일 탐색 중',
  search_web: '웹 검색 중',
  WebSearch: '웹 검색 중',
  invoke_subagent: '서브에이전트 작업 중',
  send_message: '에이전트 결과 확인 중',
  Task: '하위 에이전트 작업 대기 중',
  Agent: '하위 에이전트 작업 대기 중',
  spawn_agent: '하위 에이전트 작업 중',
  wait: '하위 에이전트 작업 대기 중',
  wait_agent: '하위 에이전트 작업 대기 중',
};

const HAS_CJK_RE = /[\u3131-\uD79D\u3040-\u30FF\u4E00-\u9FFF]/;

export function formatToolActivity(toolName, toolDetail = '') {
  if (!toolName) return '';
  const base = TOOL_LABELS[toolName] || `도구 실행 중 (${toolName})`;
  const detail = String(toolDetail || '').trim();
  if (detail && detail !== toolName) {
    return `${base} · ${truncate(detail, 60)}`;
  }
  return base;
}

/**
 * What the card and the details show of a list of steps. `done` and `active` are the agent's own words
 * for these states; whatever else a step says counts as still to do. Without every title there is no list.
 */
export function stepProgress(list, { title, done, active }) {
  const steps = list.map((step) => ({
    title: typeof step?.[title] === 'string' ? truncate(step[title], 200) : '',
    status: step?.status === done ? 'done' : step?.status === active ? 'active' : 'pending',
  }));
  const current = steps.find((step) => step.status === 'active') || steps.find((step) => step.status === 'pending');
  return {
    done: steps.filter((step) => step.status === 'done').length,
    total: steps.length,
    currentStep: truncate(current?.title || '', 100),
    steps: steps.every((step) => step.title) ? steps : [],
  };
}

export function pickRunningDetail({
  currentFocus = '',
  currentStep = '',
  summary = '',
  lastToolName = '',
  lastToolDetail = '',
}) {
  const primary = currentFocus || currentStep;
  if (primary && HAS_CJK_RE.test(primary)) return primary;
  if (summary && HAS_CJK_RE.test(summary)) return summary;
  if (primary) return primary;
  if (lastToolName) return formatToolActivity(lastToolName, lastToolDetail);
  return summary || '작업 진행 중...';
}

export function analyzeAssistantMessage(rawText, { forcedQuestion = '' } = {}) {
  const prLinks = extractPrLinks(rawText);
  if (forcedQuestion) {
    return {
      actionType: 'decision',
      actionHighlight: truncate(stripMarkdown(forcedQuestion), 200),
      prLinks,
      source: 'forced',
    };
  }

  // Prefer explicit inline agent declaration (`<!-- clef:status=... | action=... -->`)
  const explicit = parseClefTag(rawText);
  if (explicit) {
    const plainFallback = stripMarkdown(rawText || '')
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(' ');
    return {
      actionType: explicit.actionType,
      actionHighlight: explicit.actionHighlight || truncate(plainFallback, 220),
      prLinks,
      source: 'clef_tag',
    };
  }

  const plain = stripMarkdown(rawText || '');
  if (!plain) {
    return { actionType: 'review', actionHighlight: '', prLinks };
  }

  const lines = plain
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Inspect the last 3 non-empty lines/paragraphs where agents typically place questions or next-step asks
  const tailLines = lines.slice(-3);
  const questionLines = tailLines.filter((l) => QUESTION_CUE_RE.test(l));

  if (questionLines.length > 0) {
    const highlight = questionLines.join(' ');
    return {
      actionType: 'decision',
      actionHighlight: truncate(highlight, 220),
      prLinks,
    };
  }

  // Otherwise check if any sentence in the last paragraph ends with '?'
  const lastParagraph = lines[lines.length - 1] || '';
  const sentences = lastParagraph.split(/(?<=[.!?])\s+/).filter(Boolean);
  const qSentence = sentences.reverse().find((s) => QUESTION_CUE_RE.test(s));
  if (qSentence) {
    return {
      actionType: 'decision',
      actionHighlight: truncate(qSentence, 220),
      prLinks,
    };
  }

  // No explicit question -> completion/review report
  const firstTwo = lines.slice(0, 2).join(' ');
  const isCompletion = COMPLETION_CUE_RE.test(plain);
  return {
    actionType: isCompletion ? 'review' : 'review',
    actionHighlight: truncate(firstTwo, 220),
    prLinks,
  };
}

export function formatLogTime(tsMs) {
  if (!tsMs) return '--:--:--';
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
