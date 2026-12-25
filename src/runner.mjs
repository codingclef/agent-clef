import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { formatLogTime, getGitInfo, stripMarkdown, truncate } from './adapters/utils.mjs';

const runs = new Map(); // taskId -> internal run record
const MAX_LOG_LINES = 80;
const UPLOADS_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../data/uploads');

function sanitizeImagePaths(images) {
  if (!Array.isArray(images)) return [];
  const valid = [];
  for (const raw of images.slice(0, 4)) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = path.resolve(raw);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep)) continue;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        valid.push(resolved);
      }
    } catch {
      // ignore
    }
  }
  return valid;
}

function buildFinalPrompt(prompt, agent, imagePaths) {
  if (imagePaths.length === 0 || agent !== 'Claude') return prompt;
  const list = imagePaths.map((p) => `- ${p}`).join('\n');
  return `${prompt}\n\n[첨부 이미지 — Read 도구로 아래 로컬 이미지 파일을 확인해 주세요]\n${list}`;
}

function expandHome(inputPath) {
  const p = String(inputPath || '').trim();
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15000, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

async function createIsolatedWorktree(repoCwd, branchName) {
  const safeBranch = String(branchName || '').trim();
  if (!safeBranch || !/^[a-zA-Z0-9._/-]+$/.test(safeBranch) || safeBranch.includes('..')) {
    const err = new Error('유효한 브랜치 이름을 입력해 주세요. (예: feat/new-dashboard)');
    err.statusCode = 400;
    throw err;
  }

  const gitInfo = getGitInfo(repoCwd);
  const repoSlug = (gitInfo.repo || path.basename(repoCwd) || 'repo').replace(/[^a-zA-Z0-9._-]/g, '_');
  const branchSlug = safeBranch.replace(/[^a-zA-Z0-9._-]/g, '_');
  const baseDir = path.join(os.homedir(), '.agentclef', 'worktrees', repoSlug);
  fs.mkdirSync(baseDir, { recursive: true });

  let targetDir = path.join(baseDir, branchSlug);
  if (fs.existsSync(targetDir)) {
    targetDir = path.join(baseDir, `${branchSlug}-${Date.now().toString(36)}`);
  }

  try {
    await execFileAsync('git', ['worktree', 'add', '-b', safeBranch, targetDir], { cwd: repoCwd });
  } catch (err) {
    // If branch already exists locally, try checking out existing branch into worktree
    const msg = String(err.stderr || err.message || '');
    if (msg.includes('already exists')) {
      try {
        await execFileAsync('git', ['worktree', 'add', targetDir, safeBranch], { cwd: repoCwd });
      } catch (err2) {
        const e = new Error(`Git worktree 생성 실패: ${String(err2.stderr || err2.message).trim()}`);
        e.statusCode = 400;
        throw e;
      }
    } else {
      const e = new Error(`Git worktree 생성 실패: ${msg.trim()}`);
      e.statusCode = 400;
      throw e;
    }
  }

  return targetDir;
}

function pushLog(record, text) {
  const clean = String(text ?? '').replace(/\r/g, '').trim();
  if (!clean) return;
  const line = `[${formatLogTime(Date.now())}] ${truncate(clean, 240)}`;
  record.logs.push(line);
  if (record.logs.length > MAX_LOG_LINES) {
    record.logs.splice(0, record.logs.length - MAX_LOG_LINES);
  }
}

function bindSessionIfNeeded(record, sessionId, onSessionBound) {
  if (!sessionId || record.boundTaskId || !record.isNewTask) return;
  const prefix = record.agent === 'Codex' ? 'codex' : 'claude';
  record.boundTaskId = `${prefix}:${sessionId}`;
  record.rawId = sessionId;
  runs.set(record.boundTaskId, record);
  onSessionBound?.(record.boundTaskId, record);
}

function parseCodexJsonLine(record, line, onSessionBound) {
  try {
    const obj = JSON.parse(line);
    const type = obj.type || '';

    if (type === 'thread.started' && obj.thread_id) {
      bindSessionIfNeeded(record, obj.thread_id, onSessionBound);
      return;
    }

    if (type === 'item.completed' || type === 'item.updated') {
      const item = obj.item || {};
      if (item.type === 'agent_message' && item.text) {
        record.lastMessage = item.text;
        pushLog(record, item.text);
        return;
      }
      if (item.type === 'command_execution' && item.command) {
        const statusIcon = item.status === 'completed' ? '✓' : '🔧';
        pushLog(record, `${statusIcon} ${item.command}`);
        return;
      }
      if (item.type === 'reasoning' && item.text) {
        pushLog(record, `💭 ${item.text}`);
        return;
      }
      if (item.type === 'error' && (item.message || item.text)) {
        pushLog(record, `❌ ${item.message || item.text}`);
        return;
      }
    }

    if (type === 'error' || type === 'turn.failed') {
      const msg = obj.message || obj.error?.message || line;
      record.error = truncate(msg, 200);
      pushLog(record, `❌ ${msg}`);
      return;
    }

    if (type === 'turn.completed') {
      pushLog(record, '✅ 응답 완료');
      return;
    }

    if (type === 'turn.started') {
      return;
    }
  } catch {
    pushLog(record, line);
  }
}

function parseClaudeJsonLine(record, line, onSessionBound) {
  try {
    const obj = JSON.parse(line);
    const type = obj.type || '';

    if (obj.session_id) {
      bindSessionIfNeeded(record, obj.session_id, onSessionBound);
    }

    if (type === 'assistant' && obj.message?.content) {
      const content = obj.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'text' && block.text) {
            record.lastMessage = block.text;
            pushLog(record, block.text);
          } else if (block?.type === 'tool_use' && block.name) {
            pushLog(record, `🔧 ${block.name}`);
          }
        }
      } else if (typeof content === 'string') {
        record.lastMessage = content;
        pushLog(record, content);
      }
      return;
    }

    if (type === 'result') {
      if (obj.is_error) {
        const msg = obj.result || 'Claude 실행 오류';
        record.error = truncate(msg, 200);
        pushLog(record, `❌ ${msg}`);
      } else {
        if (typeof obj.result === 'string' && obj.result.trim()) {
          record.lastMessage = obj.result;
          pushLog(record, obj.result);
        }
        pushLog(record, '✅ 응답 완료');
      }
      return;
    }

    if (type === 'system') {
      return;
    }
  } catch {
    pushLog(record, line);
  }
}

export function serializeRun(record) {
  if (!record) return null;
  return {
    taskId: record.boundTaskId || record.taskId,
    agent: record.agent,
    prompt: record.prompt,
    status: record.status,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    exitCode: record.exitCode,
    logs: record.logs,
    lastMessage: record.lastMessage,
    error: record.error,
  };
}

export function getRunState(taskId) {
  const record = runs.get(taskId);
  return record ? serializeRun(record) : null;
}

export function getPendingNewTasks(existingTaskIds) {
  const out = [];
  const seenRecords = new Set();

  for (const record of runs.values()) {
    if (!record.isNewTask || seenRecords.has(record)) continue;
    seenRecords.add(record);

    // Once the real adapter has picked up the bound session, drop the synthetic card
    if (record.boundTaskId && existingTaskIds.has(record.boundTaskId)) {
      continue;
    }

    const status =
      record.status === 'running'
        ? 'running'
        : record.status === 'error'
          ? 'blocked'
          : record.status === 'done'
            ? 'attention'
            : 'done';

    const summary = record.lastMessage
      ? truncate(stripMarkdown(record.lastMessage), 160)
      : record.error || '새 세션을 시작하고 있습니다...';

    out.push({
      id: record.taskId,
      rawId: record.rawId || record.taskId,
      agent: record.agent,
      title: record.title,
      originalTitle: record.title,
      customTitle: null,
      summary,
      fullSummary: record.lastMessage || summary,
      actionType: status === 'attention' ? 'review' : status === 'blocked' ? 'blocked' : null,
      actionHighlight:
        status === 'running'
          ? record.logs[record.logs.length - 1]?.replace(/^\[[^\]]+\]\s*/, '') || '새 세션 실행 중...'
          : summary,
      progress: null,
      prLinks: [],
      lastUserPrompt: truncate(stripMarkdown(record.prompt), 100),
      status,
      statusOverride: null,
      acknowledgedAt: null,
      repo: record.repo,
      branch: record.branch,
      cwd: record.cwd,
      tokensUsed: 0,
      createdAt: record.startedAt,
      updatedAt: record.endedAt || Date.now(),
      sourceArchived: false,
      archived: false,
      epicId: record.epicId || null,
      note: '',
      logs: record.logs.slice(-8),
      liveRun: serializeRun(record),
    });
  }

  return out;
}

function attachProcessListeners(record, child, cmd, { onSessionBound, onUpdate, onComplete } = {}) {
  let notifyTimer = null;
  const scheduleUpdate = () => {
    if (notifyTimer || !onUpdate) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      onUpdate(serializeRun(record));
    }, 250);
  };

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      if (record.agent === 'Codex') {
        parseCodexJsonLine(record, line, onSessionBound);
      } else {
        parseClaudeJsonLine(record, line, onSessionBound);
      }
    }
    scheduleUpdate();
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      pushLog(record, `⚠️ ${t}`);
    }
    scheduleUpdate();
  });

  child.on('error', (err) => {
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    record.status = 'error';
    record.endedAt = Date.now();
    record.error =
      err.code === 'ENOENT'
        ? `${cmd} CLI를 찾을 수 없습니다. PATH에 설치되어 있는지 확인해 주세요.`
        : err.message;
    pushLog(record, `❌ ${record.error}`);
    record.child = null;
    onComplete?.(serializeRun(record));
  });

  child.on('close', (code) => {
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    if (stdoutBuf.trim()) {
      if (record.agent === 'Codex') {
        parseCodexJsonLine(record, stdoutBuf.trim(), onSessionBound);
      } else {
        parseClaudeJsonLine(record, stdoutBuf.trim(), onSessionBound);
      }
    }
    if (stderrBuf.trim()) {
      pushLog(record, `⚠️ ${stderrBuf.trim()}`);
    }

    record.exitCode = code;
    record.endedAt = Date.now();
    record.child = null;

    if (record.stoppedByUser) {
      record.status = 'stopped';
      pushLog(record, '⏹ 사용자가 실행을 중단했습니다.');
    } else if (code === 0 && !record.error) {
      record.status = 'done';
    } else {
      record.status = 'error';
      if (!record.error) {
        record.error = `프로세스가 종료 코드 ${code}로 종료되었습니다.`;
      }
    }

    onComplete?.(serializeRun(record));
  });
}

function buildPermissionArgs(agent, permissionMode = 'default') {
  if (permissionMode === 'workspace_auto') {
    return agent === 'Codex'
      ? ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"']
      : ['--permission-mode', 'acceptEdits'];
  }
  if (permissionMode === 'readonly') {
    return agent === 'Codex'
      ? ['-c', 'sandbox_mode="read-only"']
      : ['--permission-mode', 'plan'];
  }
  return [];
}

export function startFollowUp(task, prompt, { images = [], permissionMode = 'default', onUpdate, onComplete } = {}) {
  const existing = runs.get(task.id);
  if (existing && existing.status === 'running') {
    const err = new Error('이미 이 세션에서 후속 작업이 실행 중입니다.');
    err.statusCode = 409;
    throw err;
  }

  if (task.agent !== 'Codex' && task.agent !== 'Claude') {
    const err = new Error('후속 프롬프트 전송은 현재 Codex와 Claude 세션에서 지원됩니다.');
    err.statusCode = 400;
    throw err;
  }

  const safeId = String(task.rawId || '');
  if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) {
    const err = new Error('유효한 세션 ID가 아닙니다.');
    err.statusCode = 400;
    throw err;
  }

  const trimmedPrompt = String(prompt || '').trim();
  if (!trimmedPrompt) {
    const err = new Error('전송할 프롬프트를 입력해 주세요.');
    err.statusCode = 400;
    throw err;
  }

  const imagePaths = sanitizeImagePaths(images);
  const cwd = task.cwd && fs.existsSync(task.cwd) ? task.cwd : process.cwd();
  const cmd = task.agent === 'Codex' ? 'codex' : 'claude';
  const codexImgArgs = imagePaths.flatMap((p) => ['-i', p]);
  const permArgs = buildPermissionArgs(task.agent, permissionMode);
  const args =
    task.agent === 'Codex'
      ? ['exec', 'resume', '--json', '--skip-git-repo-check', ...permArgs, ...codexImgArgs, safeId, '-']
      : ['-p', '--resume', safeId, '--output-format', 'stream-json', '--verbose', ...permArgs];

  const record = {
    taskId: task.id,
    isNewTask: false,
    boundTaskId: null,
    rawId: safeId,
    agent: task.agent,
    prompt: trimmedPrompt,
    status: 'running',
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    logs: [],
    lastMessage: '',
    error: null,
    child: null,
    stoppedByUser: false,
  };

  pushLog(record, `👤 ${trimmedPrompt}`);
  if (imagePaths.length > 0) {
    pushLog(record, `📎 이미지 ${imagePaths.length}장 첨부됨`);
  }
  pushLog(record, `▶ ${cmd} 실행 시작...`);
  runs.set(task.id, record);

  const child = spawn(cmd, args, {
    cwd,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  record.child = child;

  try {
    child.stdin.write(buildFinalPrompt(trimmedPrompt, task.agent, imagePaths));
    child.stdin.end();
  } catch {
    // handled by error/close
  }

  attachProcessListeners(record, child, cmd, { onUpdate, onComplete });
  return serializeRun(record);
}

export async function startNewTask(
  {
    agent,
    cwd,
    prompt,
    title = '',
    epicId = null,
    useWorktree = false,
    branchName = '',
    images = [],
    permissionMode = 'default',
  },
  { onSessionBound, onUpdate, onComplete } = {}
) {
  if (agent !== 'Codex' && agent !== 'Claude') {
    const err = new Error('새 Task 실행은 Codex 또는 Claude를 선택해 주세요.');
    err.statusCode = 400;
    throw err;
  }

  const expandedCwd = expandHome(cwd);
  if (!expandedCwd || !fs.existsSync(expandedCwd) || !fs.statSync(expandedCwd).isDirectory()) {
    const err = new Error('존재하는 작업 폴더 경로를 선택하거나 입력해 주세요.');
    err.statusCode = 400;
    throw err;
  }

  const trimmedPrompt = String(prompt || '').trim();
  if (!trimmedPrompt) {
    const err = new Error('작업 지시 프롬프트를 입력해 주세요.');
    err.statusCode = 400;
    throw err;
  }

  let execCwd = expandedCwd;
  if (useWorktree) {
    execCwd = await createIsolatedWorktree(expandedCwd, branchName);
  }

  const imagePaths = sanitizeImagePaths(images);
  const gitInfo = getGitInfo(execCwd);
  const cmd = agent === 'Codex' ? 'codex' : 'claude';
  const codexImgArgs = imagePaths.flatMap((p) => ['-i', p]);
  const permArgs = buildPermissionArgs(agent, permissionMode);
  const args =
    agent === 'Codex'
      ? ['exec', '--json', '--skip-git-repo-check', ...permArgs, ...codexImgArgs, '-']
      : ['-p', '--output-format', 'stream-json', '--verbose', ...permArgs];

  const tempId = `new:${crypto.randomBytes(6).toString('hex')}`;
  const cleanTitle = String(title || '').trim() || truncate(stripMarkdown(trimmedPrompt), 90);

  const record = {
    taskId: tempId,
    isNewTask: true,
    boundTaskId: null,
    rawId: null,
    agent,
    cwd: execCwd,
    repo: gitInfo.repo,
    branch: gitInfo.branch,
    title: cleanTitle,
    customTitle: String(title || '').trim() || null,
    epicId: epicId || null,
    prompt: trimmedPrompt,
    status: 'running',
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    logs: [],
    lastMessage: '',
    error: null,
    child: null,
    stoppedByUser: false,
  };

  if (useWorktree) {
    pushLog(record, `🌿 Worktree 생성: ${execCwd} (${gitInfo.branch})`);
  }
  pushLog(record, `👤 ${trimmedPrompt}`);
  if (imagePaths.length > 0) {
    pushLog(record, `📎 이미지 ${imagePaths.length}장 첨부됨`);
  }
  pushLog(record, `▶ ${cmd} 새 세션 시작...`);
  runs.set(tempId, record);

  const child = spawn(cmd, args, {
    cwd: execCwd,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  record.child = child;

  try {
    child.stdin.write(buildFinalPrompt(trimmedPrompt, agent, imagePaths));
    child.stdin.end();
  } catch {
    // handled by error/close
  }

  attachProcessListeners(record, child, cmd, { onSessionBound, onUpdate, onComplete });
  return serializeRun(record);
}

export function stopFollowUp(taskId) {
  const record = runs.get(taskId);
  if (!record || record.status !== 'running' || !record.child) {
    return { stopped: false, reason: '실행 중인 작업이 없습니다.' };
  }

  record.stoppedByUser = true;
  const child = record.child;
  try {
    child.kill('SIGTERM');
    setTimeout(() => {
      if (record.child === child && record.status === 'running') {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 3000);
  } catch {
    // ignore
  }
  return { stopped: true };
}
