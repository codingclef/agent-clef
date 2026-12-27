import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  getGitInfo,
  normalizeTimestampMs,
  readTailLines,
  truncate,
  truncatePreserveLines,
  stripMarkdown,
  analyzeAssistantMessage,
  pickRunningDetail,
  formatLogTime,
} from './utils.mjs';

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const CODEX_SUBAGENT_TOOLS = new Set(['spawn_agent', 'wait', 'wait_agent']);
const CODEX_NON_APPROVAL_TOOLS = new Set([
  'update_plan',
  'spawn_agent',
  'wait',
  'wait_agent',
  'send_input',
  'read_file',
  'list_dir',
  'grep_files',
]);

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

export function extractCodexRolloutSummary(rolloutPath) {
  const result = {
    logs: [],
    recentTurns: [],
    lastActivityMs: 0,
    hasError: false,
    lastRole: null,
    turnCompleted: false,
    lastEntryIsPendingTool: false,
    lastEntryIsSubagentWait: false,
    pendingToolLabel: '',
    summary: '',
    currentTurnSummary: '',
    fullSummary: '',
    rawLastAssistant: '',
    lastUserPrompt: '',
    lastToolName: '',
    lastToolDetail: '',
    progress: null,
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
          result.lastEntryIsPendingTool = false;
          result.lastEntryIsSubagentWait = false;
          result.pendingToolLabel = '';
          const rawMsg = p.message || p.reason || p.type;
          result.rawLastAssistant = rawMsg;
          const msg = truncate(stripMarkdown(rawMsg), 160);
          parsedLogs.push(`${timeTag} ❌ ${msg}`.trim());
          result.summary = msg;
          result.fullSummary = truncatePreserveLines(rawMsg, 2000);
        } else if (p.type === 'agent_message' && p.message && p.message.trim()) {
          result.lastRole = 'assistant';
          result.hasError = false;
          result.lastEntryIsPendingTool = false;
          result.lastEntryIsSubagentWait = false;
          result.pendingToolLabel = '';
          result.rawLastAssistant = p.message;
          const plainModel = stripMarkdown(p.message);
          const msg = truncate(plainModel, 160);
          if (msg) {
            parsedLogs.push(`${timeTag} ${msg}`.trim());
            result.summary = msg;
            result.currentTurnSummary = msg;
            result.fullSummary = truncatePreserveLines(p.message, 2000);
            result.recentTurns.push({
              role: 'assistant',
              text: truncate(plainModel, 280),
              time: ts ? formatLogTime(ts) : '',
            });
          }
        } else if (p.type === 'user_message' && p.message && p.message.trim()) {
          result.lastRole = 'user';
          result.turnCompleted = false;
          result.hasError = false;
          result.lastEntryIsPendingTool = false;
          result.lastEntryIsSubagentWait = false;
          result.pendingToolLabel = '';
          result.progress = null;
          result.lastToolName = '';
          result.lastToolDetail = '';
          result.currentTurnSummary = '';
          const plainUser = truncate(stripMarkdown(p.message), 260);
          result.lastUserPrompt = truncate(plainUser, 100);
          if (plainUser) {
            result.recentTurns.push({
              role: 'user',
              text: plainUser,
              time: ts ? formatLogTime(ts) : '',
            });
          }
          parsedLogs.push(`${timeTag} 👤 ${truncate(p.message, 110)}`.trim());
        } else if (p.type === 'task_complete') {
          result.lastRole = 'assistant';
          result.turnCompleted = true;
          result.hasError = false;
          result.lastEntryIsPendingTool = false;
          result.lastEntryIsSubagentWait = false;
          result.pendingToolLabel = '';
          parsedLogs.push(`${timeTag} ✅ 작업 턴 완료`.trim());
        }
      } else if (obj.type === 'response_item' && obj.payload) {
        const p = obj.payload;
        if (p.type === 'message' && p.role === 'assistant') {
          result.lastRole = 'assistant';
          result.lastEntryIsPendingTool = false;
          result.pendingToolLabel = '';
          const textPart = Array.isArray(p.content)
            ? p.content.find((c) => c.type === 'output_text' || c.type === 'text')?.text
            : '';
          if (textPart && textPart.trim()) {
            result.rawLastAssistant = textPart;
            const plainModel = stripMarkdown(textPart);
            const msg = truncate(plainModel, 160);
            if (msg) {
              parsedLogs.push(`${timeTag} ${msg}`.trim());
              result.summary = msg;
              result.currentTurnSummary = msg;
              result.fullSummary = truncatePreserveLines(textPart, 2000);
              const lastTurn = result.recentTurns[result.recentTurns.length - 1];
              const turnText = truncate(plainModel, 280);
              if (!lastTurn || lastTurn.role !== 'assistant' || lastTurn.text !== turnText) {
                result.recentTurns.push({
                  role: 'assistant',
                  text: turnText,
                  time: ts ? formatLogTime(ts) : '',
                });
              }
            }
          }
        } else if (p.type === 'function_call_output') {
          result.lastEntryIsPendingTool = false;
          result.lastEntryIsSubagentWait = false;
          result.pendingToolLabel = '';
        } else if (p.type === 'function_call' && p.name) {
          result.lastToolName = p.name;
          result.lastEntryIsSubagentWait = CODEX_SUBAGENT_TOOLS.has(p.name);
          result.lastEntryIsPendingTool = !CODEX_NON_APPROVAL_TOOLS.has(p.name);
          result.pendingToolLabel = p.name;
          if (p.arguments) {
            try {
              const args = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments;
              if (p.name === 'update_plan' && Array.isArray(args?.plan) && args.plan.length > 0) {
                const doneCount = args.plan.filter((s) => s.status === 'completed').length;
                const active = args.plan.find((s) => s.status === 'in_progress') || args.plan.find((s) => s.status === 'pending');
                result.progress = {
                  done: doneCount,
                  total: args.plan.length,
                  currentStep: active?.step ? truncate(active.step, 100) : '',
                };
              } else if (args?.cmd || args?.command) {
                const cmdText = Array.isArray(args.command) ? args.command.join(' ') : String(args.cmd || args.command);
                result.pendingToolLabel = truncate(cmdText, 100);
                result.lastToolDetail = truncate(cmdText, 60);
              } else if (typeof args?.path === 'string' && args.path.trim()) {
                result.lastToolDetail = path.basename(args.path.trim()) || args.path.trim();
              }
            } catch {
              // ignore
            }
          }
          parsedLogs.push(`${timeTag} 🔧 ${p.name}`.trim());
        }
      }
    } catch {
      // skip malformed line
    }
  }

  result.logs = parsedLogs.slice(-8);
  result.recentTurns = result.recentTurns.slice(-6);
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

    const isSubagentRunning =
      !sourceArchived &&
      rollout.lastEntryIsSubagentWait &&
      !rollout.turnCompleted &&
      ageMs < 30 * 60 * 1000;

    const isAwaitingApproval =
      !sourceArchived &&
      !isSubagentRunning &&
      rollout.lastEntryIsPendingTool &&
      !rollout.turnCompleted &&
      ageMs >= 15 * 1000 &&
      ageMs < 24 * 60 * 60 * 1000;

    let status = 'done';
    if (sourceArchived) {
      status = 'done';
    } else if (isAwaitingApproval) {
      status = 'attention';
    } else if (isSubagentRunning || (ageMs < 45 * 1000 && !rollout.turnCompleted)) {
      status = 'running';
    } else if (rollout.hasError) {
      status = 'attention';
    } else if (hasUnread || (rollout.lastRole === 'assistant' && ageMs < 24 * 60 * 60 * 1000)) {
      status = 'attention';
    } else if (rollout.lastRole === 'user' && ageMs < 5 * 60 * 1000) {
      status = 'running';
    } else {
      status = 'done';
    }

    const approvalQuestion = isAwaitingApproval
      ? `실행 승인 대기 중: ${rollout.pendingToolLabel || rollout.lastToolName || '도구 실행'}`
      : '';
    const analysis = analyzeAssistantMessage(rollout.rawLastAssistant, {
      forcedQuestion: approvalQuestion,
    });
    if (status === 'attention' && !rollout.hasError && analysis.actionType === 'waiting') {
      status = 'waiting';
    }
    const runningDetail = pickRunningDetail({
      currentStep: rollout.progress?.currentStep || '',
      summary: rollout.currentTurnSummary,
      lastToolName: rollout.lastToolName,
      lastToolDetail: rollout.lastToolDetail,
    });

    tasks.push({
      id: `codex:${row.id}`,
      rawId: row.id,
      [Symbol.for('clef.transcript')]: row.rollout_path,
      agent: 'Codex',
      title: truncate(stripMarkdown(row.title || '제목 없는 Codex 세션'), 100),
      summary:
        rollout.summary ||
        (hasUnread ? '새 응답이 도착해 확인을 기다리고 있습니다.' : `작업 폴더: ${row.cwd || '-'}`),
      fullSummary:
        rollout.fullSummary ||
        rollout.summary ||
        (hasUnread ? '새 응답이 도착해 확인을 기다리고 있습니다.' : `작업 폴더: ${row.cwd || '-'}`),
      actionType:
        status === 'attention'
          ? rollout.hasError
            ? 'blocked'
            : analysis.actionType
          : status === 'waiting'
            ? 'waiting'
            : null,
      actionHighlight:
        status === 'running'
          ? runningDetail || '작업 진행 중...'
          : analysis.actionHighlight ||
            rollout.summary ||
            (hasUnread ? '새 응답이 도착해 확인을 기다리고 있습니다.' : `작업 폴더: ${row.cwd || '-'}`),
      progress: rollout.progress,
      prLinks: analysis.prLinks,
      lastUserPrompt: rollout.lastUserPrompt,
      recentTurns: rollout.recentTurns,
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
