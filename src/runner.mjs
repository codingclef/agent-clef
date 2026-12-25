import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { formatLogTime, truncate } from './adapters/utils.mjs';

const runs = new Map(); // taskId -> internal run record
const MAX_LOG_LINES = 80;

function pushLog(record, text) {
  const clean = String(text ?? '').replace(/\r/g, '').trim();
  if (!clean) return;
  const line = `[${formatLogTime(Date.now())}] ${truncate(clean, 240)}`;
  record.logs.push(line);
  if (record.logs.length > MAX_LOG_LINES) {
    record.logs.splice(0, record.logs.length - MAX_LOG_LINES);
  }
}

function parseCodexJsonLine(record, line) {
  try {
    const obj = JSON.parse(line);
    const type = obj.type || '';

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

    if (type === 'thread.started' || type === 'turn.started') {
      return;
    }
  } catch {
    // Plain text fallback
    pushLog(record, line);
  }
}

function parseClaudeJsonLine(record, line) {
  try {
    const obj = JSON.parse(line);
    const type = obj.type || '';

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
    taskId: record.taskId,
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

export function startFollowUp(task, prompt, { onUpdate, onComplete } = {}) {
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

  const cwd = task.cwd && fs.existsSync(task.cwd) ? task.cwd : process.cwd();
  const cmd = task.agent === 'Codex' ? 'codex' : 'claude';
  const args =
    task.agent === 'Codex'
      ? ['exec', 'resume', '--json', '--skip-git-repo-check', safeId, '-']
      : ['-p', '--resume', safeId, '--output-format', 'stream-json', '--verbose'];

  const record = {
    taskId: task.id,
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
  pushLog(record, `▶ ${cmd} 실행 시작...`);
  runs.set(task.id, record);

  let notifyTimer = null;
  const scheduleUpdate = () => {
    if (notifyTimer || !onUpdate) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      onUpdate(serializeRun(record));
    }, 250);
  };

  const child = spawn(cmd, args, {
    cwd,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  record.child = child;

  // Send prompt over stdin to avoid shell escaping/length issues
  try {
    child.stdin.write(trimmedPrompt);
    child.stdin.end();
  } catch {
    // ignore broken pipe; handled by error/close
  }

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      if (task.agent === 'Codex') {
        parseCodexJsonLine(record, line);
      } else {
        parseClaudeJsonLine(record, line);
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
      if (task.agent === 'Codex') {
        parseCodexJsonLine(record, stdoutBuf.trim());
      } else {
        parseClaudeJsonLine(record, stdoutBuf.trim());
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
