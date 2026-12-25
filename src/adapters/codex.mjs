import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  getGitInfo,
  normalizeTimestampMs,
  readTailLines,
  truncate,
  formatLogTime,
} from './utils.mjs';

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function findLatestStateDb() {
  if (!fs.existsSync(CODEX_HOME)) return null;
  try {
    const entries = fs.readdirSync(CODEX_HOME);
    const stateDbs = entries
      .map((name) => {
        const m = name.match(/^state_(\d+)\.sqlite$/);
        return m ? { name, version: Number(m[1]), fullPath: path.join(CODEX_HOME, name) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.version - a.version);
    return stateDbs[0]?.fullPath || null;
  } catch {
    return null;
  }
}

const PY_QUERY_SCRIPT = `
import json, sqlite3, sys

db_path = sys.argv[1]
lookback_days = int(sys.argv[2])
limit = int(sys.argv[3])

conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
if "threads" not in tables:
    print(json.dumps({"threads": [], "receipts": {}}))
    sys.exit(0)

cols = {r[1] for r in cur.execute("PRAGMA table_info(threads)").fetchall()}
wanted = [
    "id", "rollout_path", "created_at", "updated_at", "source",
    "model_provider", "cwd", "title", "tokens_used", "archived",
    "archived_at", "git_sha", "git_branch", "git_origin_url"
]
select_cols = [c for c in wanted if c in cols]

if "source" in cols:
    rows = cur.execute(
        f"SELECT {', '.join(select_cols)} FROM threads WHERE source IS NULL OR source NOT LIKE ? ORDER BY updated_at DESC LIMIT ?",
        ('{"subagent"%', limit)
    ).fetchall()
else:
    rows = cur.execute(
        f"SELECT {', '.join(select_cols)} FROM threads ORDER BY updated_at DESC LIMIT ?",
        (limit,)
    ).fetchall()

receipts = {}
if "thread_read_receipts" in tables:
    rcols = {r[1] for r in cur.execute("PRAGMA table_info(thread_read_receipts)").fetchall()}
    if {"thread_id", "first_unread_turn", "last_published_turn"}.issubset(rcols):
        for r in cur.execute("SELECT thread_id, first_unread_turn, last_published_turn FROM thread_read_receipts").fetchall():
            receipts[r["thread_id"]] = {
                "first_unread_turn": r["first_unread_turn"],
                "last_published_turn": r["last_published_turn"]
            }

conn.close()
print(json.dumps({
    "threads": [dict(r) for r in rows],
    "receipts": receipts
}, default=str))
`;

function queryCodexDb(dbPath, lookbackDays = 14, limit = 80) {
  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', PY_QUERY_SCRIPT, dbPath, String(lookbackDays), String(limit)],
      { timeout: 4000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ threads: [], receipts: {}, error: err?.message || 'query failed' });
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          resolve({ threads: [], receipts: {}, error: e.message });
        }
      }
    );
  });
}

function extractCodexRolloutSummary(rolloutPath) {
  const result = {
    logs: [],
    lastActivityMs: 0,
    hasError: false,
    lastRole: null,
    summary: '',
  };
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return result;

  try {
    const stat = fs.statSync(rolloutPath);
    result.lastActivityMs = stat.mtimeMs;
  } catch {
    return result;
  }

  const lines = readTailLines(rolloutPath, 65536, 30);
  const parsedLogs = [];

  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const ts = normalizeTimestampMs(obj.timestamp || obj.ts || obj.created_at);
      const timeTag = ts ? `[${formatLogTime(ts)}]` : '';

      if (obj.type === 'event_msg' && obj.payload) {
        const p = obj.payload;
        if (p.type === 'error' || p.type === 'turn_aborted') {
          result.hasError = true;
          const msg = truncate(p.message || p.reason || p.type, 130);
          parsedLogs.push(`${timeTag} ❌ ${msg}`.trim());
          result.summary = msg;
        } else if (p.type === 'agent_message' && p.message) {
          result.lastRole = 'assistant';
          result.hasError = false;
          const msg = truncate(p.message, 130);
          parsedLogs.push(`${timeTag} ${msg}`.trim());
          result.summary = msg;
        } else if (p.type === 'user_message' && p.message) {
          result.lastRole = 'user';
          parsedLogs.push(`${timeTag} 👤 ${truncate(p.message, 110)}`.trim());
        } else if (p.type === 'task_complete') {
          result.lastRole = 'assistant';
          result.hasError = false;
          parsedLogs.push(`${timeTag} ✅ 작업 턴 완료`.trim());
        }
      } else if (obj.type === 'response_item' && obj.payload) {
        const p = obj.payload;
        if (p.type === 'message' && p.role === 'assistant') {
          result.lastRole = 'assistant';
          const textPart = Array.isArray(p.content)
            ? p.content.find((c) => c.type === 'output_text' || c.type === 'text')?.text
            : '';
          if (textPart) {
            const msg = truncate(textPart, 130);
            parsedLogs.push(`${timeTag} ${msg}`.trim());
            result.summary = msg;
          }
        } else if (p.type === 'function_call' && p.name) {
          parsedLogs.push(`${timeTag} 🔧 ${p.name}`.trim());
        }
      }
    } catch {
      // skip malformed line
    }
  }

  result.logs = parsedLogs.slice(-8);
  return result;
}

export async function fetchCodexTasks({ lookbackDays = 14 } = {}) {
  const dbPath = findLatestStateDb();
  if (!dbPath) {
    return { available: false, reason: '~/.codex/state_*.sqlite not found', tasks: [] };
  }

  const { threads, receipts, error } = await queryCodexDb(dbPath, lookbackDays, 80);
  if (error) {
    return { available: false, reason: error, tasks: [] };
  }

  const now = Date.now();
  const cutoffMs = now - lookbackDays * 24 * 60 * 60 * 1000;
  const tasks = [];

  for (const row of threads) {
    const createdAt = normalizeTimestampMs(row.created_at);
    const updatedAt = normalizeTimestampMs(row.updated_at) || createdAt;
    if (updatedAt && updatedAt < cutoffMs && !row.archived) continue;

    const rollout = extractCodexRolloutSummary(row.rollout_path);
    const effectiveUpdatedAt = Math.max(updatedAt, rollout.lastActivityMs || 0);
    const ageMs = now - effectiveUpdatedAt;

    const receipt = receipts[row.id];
    const hasUnread =
      receipt &&
      receipt.first_unread_turn != null &&
      receipt.last_published_turn != null &&
      Number(receipt.first_unread_turn) <= Number(receipt.last_published_turn);

    const gitInfo = getGitInfo(row.cwd);
    const branch = row.git_branch || gitInfo.branch || (row.git_sha ? String(row.git_sha).slice(0, 7) : '-');
    const sourceArchived = Boolean(row.archived);

    let status = 'done';
    if (sourceArchived) {
      status = 'done';
    } else if (ageMs < 45 * 1000) {
      status = 'running';
    } else if (rollout.hasError) {
      status = 'blocked';
    } else if (hasUnread || (rollout.lastRole === 'assistant' && ageMs < 24 * 60 * 60 * 1000)) {
      status = 'attention';
    } else if (rollout.lastRole === 'user' && ageMs < 5 * 60 * 1000) {
      status = 'running';
    } else {
      status = 'done';
    }

    tasks.push({
      id: `codex:${row.id}`,
      rawId: row.id,
      agent: 'Codex',
      title: truncate(row.title || '제목 없는 Codex 세션', 100),
      summary:
        rollout.summary ||
        (hasUnread ? '새 응답이 도착해 확인을 기다리고 있습니다.' : `작업 폴더: ${row.cwd || '-'}`),
      status,
      repo: gitInfo.repo,
      branch,
      cwd: row.cwd || '',
      tokensUsed: Number(row.tokens_used || 0),
      createdAt,
      updatedAt: effectiveUpdatedAt,
      sourceArchived,
      logs: rollout.logs.length > 0 ? rollout.logs : [`[${formatLogTime(effectiveUpdatedAt)}] 세션 메타데이터 로드됨`],
    });
  }

  return { available: true, source: path.basename(dbPath), tasks };
}
