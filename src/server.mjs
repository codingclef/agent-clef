import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadStore, bindLocalTask, markAgy,
  createEpic,
  deleteEpic,
  updateTaskMeta,
  updateSettings,
} from './store.mjs';
import { applyTaskMeta, collectAllTasks, newerAgyTranscript } from './adapters/index.mjs';
import { sendMacNotification } from './notify.mjs';
import {
  getPendingNewTasks,
  getRunState,
  startFollowUp,
  startNewTask,
  stopFollowUp, requireAgy, assertAgyTask, answerApproval, handOff, withWorktreeLock, shutdown, observeTranscript,
} from './runner.mjs';
import {
  getSystemMetrics,
  getTaskGitFileDiff,
  getTaskGitSummary,
  isAllowedLocalRequest,
  isManagedWorktree,
  removeManagedWorktree,
} from './system.mjs';
import { applyGlobalRules, getSetupStatus } from './setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const UPLOADS_DIR = path.resolve(__dirname, '../data/uploads');
const PORT = Number(process.env.PORT || 4173);
const POLL_INTERVAL_MS = Number(process.env.AGENTCLEF_POLL_MS || 4000);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

let latestSnapshot = {
  tasks: [],
  epics: [],
  knownRepos: [],
  adapters: {},
  system: null,
  setup: null,
  settings: {},
  host: os.hostname(),
  updatedAt: Date.now(),
};

const prevStatuses = new Map();
const sseClients = new Set();
const hookSignals = new Map(); // taskId -> { status, actionType, actionHighlight, receivedAt }

function applyHookEvent({ agent, sessionId, event, message = '', toolName = '' }) {
  const prefix =
    String(agent).toLowerCase() === 'codex'
      ? 'codex'
      : String(agent).toLowerCase() === 'claude'
        ? 'claude'
        : '';
  if (!prefix || !sessionId) return null;

  const taskId = `${prefix}:${sessionId}`;
  const ev = String(event || '').toLowerCase();
  const now = Date.now();

  if (ev === 'permissionrequest' || ev === 'permission_request' || (ev === 'notification' && /permission|approve|허용|승인/i.test(message))) {
    const signal = {
      status: 'attention',
      actionType: 'decision',
      actionHighlight: `실행 승인 대기 중: ${toolName || message || '도구 실행'}`,
      receivedAt: now,
    };
    hookSignals.set(taskId, signal);
    return { taskId, signal };
  }

  if (ev === 'userpromptsubmit' || ev === 'pretooluse' || ev === 'pre_tool_use') {
    const signal = {
      status: 'running',
      actionType: null,
      actionHighlight: toolName ? `도구 실행 중 (${toolName})` : '',
      receivedAt: now,
    };
    hookSignals.set(taskId, signal);
    return { taskId, signal };
  }

  if (ev === 'stop' || ev === 'agent-turn-complete' || ev === 'turn_complete' || ev === 'notification') {
    // Clear any stale running/permission signal so adapter immediately evaluates the finished turn
    hookSignals.delete(taskId);
    return { taskId, cleared: true };
  }

  return null;
}

function collectKnownRepos(tasks) {
  const byCwd = new Map();
  for (const t of tasks) {
    if (!t.cwd || byCwd.has(t.cwd)) continue;
    // Skip ephemeral worktree paths so users start from main repo roots when choosing a repo
    if (t.cwd.includes('/.gemini/antigravity/worktrees/') || t.cwd.includes('/.agentclef/worktrees/')) {
      continue;
    }
    try {
      if (!fs.existsSync(t.cwd) || !fs.statSync(t.cwd).isDirectory()) continue;
      byCwd.set(t.cwd, {
        repo: t.repo || path.basename(t.cwd),
        cwd: t.cwd,
        branch: t.branch || '-',
        updatedAt: t.updatedAt || 0,
      });
    } catch {
      // ignore
    }
  }
  return [...byCwd.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 15);
}

let refreshNumber = 0;
let lastApplied = 0;
async function refreshState({ notifyTransitions = false } = {}) {
  const generation = ++refreshNumber;
  const store = loadStore();
  const [{ tasks: collectedTasks, adapters }, system] = await Promise.all([
    collectAllTasks(store),
    getSystemMetrics(),
  ]);

  if (generation < lastApplied) return latestSnapshot;
  lastApplied = generation;
  const mergedCollected = collectedTasks.map((task) => {
    observeTranscript(task);
    const liveRun = getRunState(task.id);
    const hook = hookSignals.get(task.id);
    let next = task;

    // Apply fresh hook signal until the transcript updates noticeably after the hook
    if (hook && Date.now() - hook.receivedAt < 10 * 60 * 1000 && (task.updatedAt || 0) <= hook.receivedAt + 3000) {
      next = {
        ...next,
        status: hook.status || next.status,
        actionType: hook.actionType ?? next.actionType,
        actionHighlight: hook.actionHighlight || next.actionHighlight,
      };
    } else if (hook) {
      hookSignals.delete(task.id);
    }

    if (!liveRun || (task.source === 'agy' && liveRun.endedAt != null &&
        newerAgyTranscript(task.updatedAt, liveRun.endedAt))) {
      return { ...next, isManagedWorktree: isManagedWorktree(next.cwd) };
    }
    if (task.source === 'agy' && liveRun.status === 'running') {
      next = { ...next, summary:liveRun.lastMessage || 'Antigravity CLI', actionHighlight:'', actionType:null };
    }
    if (task.source === 'agy' && liveRun.status === 'done' && liveRun.lastMessage &&
        next.updatedAt <= liveRun.endedAt) {
      next = { ...next, summary:liveRun.lastMessage.slice(0, 160), fullSummary:liveRun.lastMessage };
    }
    if (liveRun.approval) {
      next = { ...next, status: 'attention', actionType: 'decision',
        actionHighlight: '실행 승인 대기 중: ' + liveRun.approval.detail.slice(0, 120) };
    } else if (liveRun.status === 'running' && hook?.status !== 'attention') {
      next = { ...next, status: 'running' };
    } else if (!next.statusOverride && !(next.acknowledgedAt >= liveRun.endedAt)
        && next.updatedAt <= liveRun.endedAt + 1000 && (liveRun.status === 'error' || next.status === 'running')) {
      const failed = liveRun.status === 'error';
      next = { ...next, status: liveRun.status === 'stopped' ? 'done' : 'attention',
        actionType: failed ? 'blocked' : 'review', actionHighlight: liveRun.error || liveRun.lastMessage };
    }
    return {
      ...next,
      isManagedWorktree: isManagedWorktree(next.cwd),
      liveRun,
    };
  });

  const existingIds = new Set(mergedCollected.map((t) => t.id));
  const pendingNew = getPendingNewTasks(existingIds).map(task => {
    const next = applyTaskMeta(task, store);
    if (task.liveRun.status === 'running') {
      next.status = task.status;
      next.actionType = task.actionType;
    }
    return { ...next, isManagedWorktree: isManagedWorktree(task.cwd) };
  });
  const tasks = [...pendingNew, ...mergedCollected];
  tasks.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  if (notifyTransitions && store.settings?.notifyMacOS) {
    for (const task of tasks) {
      if (task.archived) continue;
      const prev = prevStatuses.get(task.id);
      if (prev && prev !== task.status) {
        if (task.status === 'attention') {
          const isError = task.actionType === 'blocked';
          sendMacNotification({
            title: isError
              ? `AgentClef — ${task.agent} 오류 / 중단`
              : `AgentClef — ${task.agent} 내 차례`,
            subtitle: `${task.repo} · ${task.branch}`,
            message: task.title,
          });
        }
      }
    }
  }

  for (const task of tasks) {
    if (notifyTransitions || task.status !== 'attention' || !prevStatuses.has(task.id)) {
      prevStatuses.set(task.id, task.status);
    }
  }

  latestSnapshot = {
    tasks,
    epics: store.epics,
    knownRepos: collectKnownRepos(tasks),
    adapters,
    system,
    setup: getSetupStatus(),
    settings: store.settings,
    host: os.hostname(),
    updatedAt: Date.now(),
  };

  broadcastSse(latestSnapshot);
  return latestSnapshot;
}

function broadcastSse(payload) {
  if (sseClients.size === 0) return;
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        const err = new Error('요청 크기가 너무 큽니다.');
        err.statusCode = 413;
        reject(err);
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function saveUploadedImage({ name = 'image.png', dataUrl = '' }) {
  const match = String(dataUrl).match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    const err = new Error('지원하는 이미지 형식(PNG, JPG, WebP, GIF)만 첨부할 수 있습니다.');
    err.statusCode = 400;
    throw err;
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 15 * 1024 * 1024) {
    const err = new Error('이미지 크기는 장당 15MB 이하만 가능합니다.');
    err.statusCode = 413;
    throw err;
  }
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const filename = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const fullPath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(fullPath, buf);
  return {
    name: path.basename(String(name || filename)).slice(0, 80),
    path: fullPath,
    size: buf.length,
  };
}

function runExecFile(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5000 }, (err) => {
      if (err) return reject(err);
      resolve({ ok: true });
    });
  });
}

function shellQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

function escapeAppleScript(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function openTaskTarget(task, target) {
  const hasValidCwd = Boolean(task.cwd && fs.existsSync(task.cwd));

  if (target === 'finder') {
    if (!hasValidCwd) throw new Error('유효한 작업 폴더 경로가 없습니다.');
    await runExecFile('open', [task.cwd]);
    return { ok: true, message: 'Finder에서 작업 폴더를 열었습니다.' };
  }

  if (target === 'terminal') {
    if (!hasValidCwd) throw new Error('유효한 작업 폴더 경로가 없습니다.');
    await runExecFile('open', ['-a', 'Terminal', task.cwd]);
    return { ok: true, message: '터미널에서 작업 폴더를 열었습니다.' };
  }

  if (target === 'resume') {
    const agy = task.source === 'agy' ? await requireAgy() : null;
    if (agy) {
      if (process.platform !== 'darwin') throw new Error('macOS에서만 터미널 인계를 지원합니다.');
      assertAgyTask(task);
    } else if (task.source === 'agy-external') {
      throw new Error('외부 CLI 세션은 조회만 가능합니다.');
    } else if (task.agent === 'Gemini') {
      const args = hasValidCwd ? ['-a', 'Antigravity', task.cwd] : ['-a', 'Antigravity'];
      await runExecFile('open', args);
      return { ok: true, message: 'Antigravity를 열었습니다.' };
    }

    const safeId = String(task.rawId || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) {
      throw new Error('유효한 세션 ID가 아닙니다.');
    }

    const cliCmd = agy ? `${shellQuote(agy.file)} --conversation ${safeId}` : task.agent === 'Codex' ? `codex resume ${safeId}` : `claude --resume ${safeId}`;
    const fullCmd = `cd ${shellQuote(task.cwd || '')} && ${cliCmd}`;
    const script = `tell application "Terminal"
      activate
      do script "${escapeAppleScript(fullCmd)}"
    end tell`;
    await handOff(task, () => runExecFile('osascript', ['-e', script]));
    return { ok: true, message: `터미널에서 ${task.agent} 세션을 이어서 열었습니다.` };
  }

  throw new Error('지원하지 않는 열기 대상입니다.');
}

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const pathname = url.pathname;

  if (
    !isAllowedLocalRequest({
      method: req.method,
      host: req.headers.host,
      origin: req.headers.origin,
      port: PORT,
    })
  ) {
    return sendJson(res, 403, { error: 'Forbidden: cross-origin local request blocked' });
  }

  try {
    if (req.method === 'GET' && pathname === '/api/state') {
      const snap = await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, snap);
    }

    if (req.method === 'GET' && pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify(latestSnapshot)}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/epics') {
      const body = await readJsonBody(req);
      const epic = createEpic(body);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 201, { epic });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/epics/')) {
      const epicId = decodeURIComponent(pathname.slice('/api/epics/'.length));
      deleteEpic(epicId);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/git/diff')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/git/diff'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      const file = url.searchParams.get('file') || '';
      const diff = await getTaskGitFileDiff(task.cwd, file);
      return sendJson(res, 200, diff);
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/worktree/remove')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/worktree/remove'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      if (task.source === 'agy-external') return sendJson(res, 403, { error: '외부 CLI 세션은 조회만 가능합니다.' });
      const body = await readJsonBody(req);
      const result = await withWorktreeLock(task.cwd, () => removeManagedWorktree(task.cwd, { force: Boolean(body.force) }));
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/git')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/git'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      const git = await getTaskGitSummary(task.cwd);
      return sendJson(res, 200, git);
    }

    if (req.method === 'POST' && pathname === '/api/setup/rules') {
      const body = await readJsonBody(req);
      const lang = ['en', 'ko', 'ja'].includes(body.lang) ? body.lang : 'en';
      const result = applyGlobalRules({ lang });
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/hook') {
      const body = await readJsonBody(req);
      const applied = applyHookEvent(body);
      await refreshState({ notifyTransitions: true });
      return sendJson(res, 200, { ok: true, applied });
    }

    if (req.method === 'POST' && pathname === '/api/uploads') {
      const body = await readJsonBody(req, 25 * 1024 * 1024);
      const saved = saveUploadedImage(body);
      return sendJson(res, 201, saved);
    }

    if (req.method === 'POST' && pathname === '/api/tasks/new') {
      const body = await readJsonBody(req);
      const run = await startNewTask(body, {
        onSessionBound: (realTaskId, record) => {
          const patch = {};
          if (record.customTitle) patch.customTitle = record.customTitle;
          if (record.epicId) patch.epicId = record.epicId;
          if (record.agy) {
            patch.agy = {cwd:record.cwd, repo:record.repo, branch:record.branch,
              createdAt:record.startedAt, time:record.startedAt, state:'running', handed:false};
          }
          bindLocalTask(realTaskId, patch);
          prevStatuses.set(realTaskId, 'running');
          refreshState({ notifyTransitions: false }).catch(() => {});
        },
        onUpdate: run => {
          const current = latestSnapshot.tasks.find(t => t.id === run.taskId);
          if (current?.source === 'agy' && !current.liveRun?.approval && !run.approval) {
            current.liveRun = run;
            broadcastSse(latestSnapshot);
          } else refreshState({ notifyTransitions: true }).catch(() => {});
        },
        onComplete: () => {
          refreshState({ notifyTransitions: true }).catch(() => {});
        },
      });

      await refreshState({ notifyTransitions: false });
      return sendJson(res, 202, { run });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/prompt')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/prompt'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      const body = await readJsonBody(req);

      if (getRunState(task.id)?.status === 'running') return sendJson(res, 409, { error: '이미 실행 중입니다.' });
      const agy = task.source === 'agy' ? await requireAgy() : null;
      const run = startFollowUp(task, body.prompt, {
        agy,
        owned: loadStore().taskMeta[task.id]?.origin === 'agent-clef',
        images: body.images || [],
        permissionMode: body.permissionMode || 'default',
        model: body.model || '',
        reasoningEffort: body.reasoningEffort || '',
        onUpdate: run => {
          const current = latestSnapshot.tasks.find(t => t.id === taskId);
          if (run.approval || current?.liveRun?.approval || !current) {
            refreshState({ notifyTransitions: true }).catch(() => {});
            return;
          }
          current.status = 'running';
          current.liveRun = run;
          latestSnapshot.updatedAt = Date.now();
          broadcastSse(latestSnapshot);
        },
        onComplete: () => {
          refreshState({ notifyTransitions: true }).catch(() => {});
        },
      });

      updateTaskMeta(taskId, { acknowledgedAt: null, statusOverride: null });
      prevStatuses.set(taskId, 'running');
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 202, { run });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/approval')) {
      const taskId = decodeURIComponent(pathname.slice('/api/tasks/'.length, -'/approval'.length));
      const { token, allow } = await readJsonBody(req);
      answerApproval(taskId, token, allow);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/stop')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/stop'.length)
      );
      const result = stopFollowUp(taskId);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/open')) {
      const taskId = decodeURIComponent(
        pathname.slice('/api/tasks/'.length, -'/open'.length)
      );
      const task = latestSnapshot.tasks.find((t) => t.id === taskId);
      if (!task) return sendJson(res, 404, { error: 'Task not found' });
      const body = await readJsonBody(req);
      if (body.target === 'reclaim') {
        if (task.source !== 'agy') return sendJson(res, 400, { error:'Not an agy session' });
        assertAgyTask(task, true);
        markAgy(task.id, {handed:false});
        await refreshState();
        return sendJson(res, 200, {ok:true});
      }
      const result = await openTaskTarget(task, body.target);
      if (task.source === 'agy') await refreshState();
      return sendJson(res, 200, result);
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/tasks/')) {
      const taskId = decodeURIComponent(pathname.slice('/api/tasks/'.length));
      const body = await readJsonBody(req);
      const meta = updateTaskMeta(taskId, body);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, { meta });
    }

    if (req.method === 'PATCH' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const settings = updateSettings(body);
      await refreshState({ notifyTransitions: false });
      return sendJson(res, 200, { settings });
    }

    if (req.method === 'POST' && pathname === '/api/notify/test') {
      const result = await sendMacNotification({
        title: 'AgentClef 알림 테스트',
        subtitle: os.hostname(),
        message: 'macOS 시스템 알림이 정상적으로 연결되었습니다.',
      });
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    sendJson(res, 405, { error: 'Method Not Allowed' });
  } catch (err) {
    sendJson(res, err.statusCode || 500, {
      error: err.message || 'Internal Server Error',
      needsForce: Boolean(err.needsForce),
    });
  }
});

await refreshState({ notifyTransitions: false });

const pollTimer = setInterval(() => {
  refreshState({ notifyTransitions: true }).catch(() => {});
}, POLL_INTERVAL_MS);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  🎼 AgentClef running at http://localhost:${PORT}`);
  console.log(`  Adapters:`, Object.entries(latestSnapshot.adapters)
    .map(([k, v]) => `${k}(${v.available ? v.count : 'off'})`)
    .join(' · '));
  console.log(`  Press Ctrl+C to stop.\n`);
});

function closeServer() {
  clearInterval(pollTimer);
  server.close();
  for (const client of sseClients) client.end();
  shutdown().catch(console.error);
}
process.once('SIGTERM', closeServer);
process.once('SIGINT', closeServer);
