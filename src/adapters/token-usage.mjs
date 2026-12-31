import fs from 'node:fs';

const CHUNK = 4 * 1024 * 1024;
const MAX_LINE = 16 * 1024 * 1024; // longer lines are tool output, never a usage record
const MAX_FILES = 400;
const files = new Map(); // path -> running total for the bytes already read

/** Bytes that one collection pass may read, so a first run over long transcripts is spread out. */
export function tokenBudget(bytes = 32 * 1024 * 1024) {
  return { left: bytes };
}

/**
 * Sum token usage of a JSONL transcript, reading only what was appended since the last call.
 * `extract(record)` returns { id, total, cached } or null. Records sharing an id count once.
 * Returns null until the whole file has been read.
 */
export function readTokenUsage(filePath, marker, extract, budget = tokenBudget()) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const { ino, size } = fs.fstatSync(fd);
    let f = files.get(filePath);
    if (!f || f.ino !== ino || size < f.offset || !continues(fd, f)) {
      f = { ino, offset: 0, total: 0, cached: 0, seen: new Map(), last: Buffer.alloc(0), skipping: false };
    }
    // Re-inserting keeps the least recently used file first for eviction.
    files.delete(filePath);
    files.set(filePath, f);
    if (files.size > MAX_FILES) files.delete(files.keys().next().value);

    let want = CHUNK;
    while (f.offset < size && budget.left > 0) {
      const buf = Buffer.allocUnsafe(Math.min(want, size - f.offset));
      const read = fs.readSync(fd, buf, 0, buf.length, f.offset);
      budget.left -= read;
      if (read === 0) break;
      const end = buf.subarray(0, read).lastIndexOf(10) + 1;
      if (end === 0 && (f.skipping || read >= MAX_LINE)) {
        f.skipping = true;
        advance(f, buf.subarray(0, read));
        continue;
      }
      if (end === 0) {
        // Either the last line is still being written, or it is longer than this chunk.
        if (f.offset + read >= size) break;
        want *= 2;
        continue;
      }
      want = CHUNK;
      const from = f.skipping ? buf.indexOf(10) + 1 : 0;
      f.skipping = false;
      addLines(f, buf.subarray(from, end), marker, extract);
      advance(f, buf.subarray(0, end));
      if (f.offset + (read - end) >= size) break;
    }
    const waiting = size - f.offset;
    // An unfinished last line is normal; anything beyond the budget means the total is not ready.
    if (waiting > 0 && budget.left <= 0) return null;
    return { total: f.total, cached: f.cached };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The same for a conversation that went on in other transcripts. A response that was copied counts once,
 * with its highest usage, as within one transcript. Null as long as one of the transcripts is not known.
 */
export function readJoinedUsage(filePaths, marker, extract, budget = tokenBudget()) {
  if (filePaths.length === 1) return readTokenUsage(filePaths[0], marker, extract, budget);
  const sum = { total: 0, cached: 0 };
  const counted = new Map(); // id -> the usage that is in the sum
  for (const filePath of filePaths) {
    const usage = readTokenUsage(filePath, marker, extract, budget);
    if (!usage) return null;
    sum.total += usage.total;
    sum.cached += usage.cached;
    for (const [id, own] of files.get(filePath).seen) {
      const other = counted.get(id);
      const less = other && (own.total > other.total ? other : own);
      if (less !== own) counted.set(id, own);
      if (!less) continue;
      sum.total -= less.total;
      sum.cached -= less.cached;
    }
  }
  return sum;
}

function advance(f, consumed) {
  f.offset += consumed.length;
  f.last = Buffer.from(consumed.subarray(-64));
}

// A file rewritten in place can be larger than before; its old position then holds other bytes.
function continues(fd, f) {
  const now = Buffer.alloc(f.last.length);
  fs.readSync(fd, now, 0, now.length, f.offset - now.length);
  return now.equals(f.last);
}

function addLines(f, buf, marker, extract) {
  for (let start = 0; start < buf.length;) {
    const end = buf.indexOf(10, start);
    const line = buf.subarray(start, end);
    start = end + 1;
    if (!line.includes(marker)) continue;
    let usage;
    try { usage = extract(JSON.parse(line.toString('utf8'))); } catch { continue; }
    if (!usage) continue;
    const before = (usage.id != null && f.seen.get(usage.id)) || { total: 0, cached: 0 };
    if (usage.total <= before.total) continue;
    f.total += usage.total - before.total;
    f.cached += usage.cached - before.cached;
    if (usage.id != null) f.seen.set(usage.id, { total: usage.total, cached: usage.cached });
  }
}
