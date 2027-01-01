import { detectAgy, validAgyId } from './agy.mjs';
import { loadStore, markAgy } from './store.mjs';
import { fileURLToPath } from 'node:url';
import { SessionManager, conflict, killRemainingGroup, terminate } from './session-manager.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { isSafeModelId, modelCatalog } from './models.mjs';
import { DECLINED_TEXT, analyzeAssistantMessage, formatLogTime, getGitInfo, stripClefTags, stripCutTags, stripMarkdown, truncate } from './adapters/utils.mjs';

const pool = new SessionManager();
export function scheduleSlots() { return Math.max(0,pool.max-pool.sessions.size); }
export function scheduleLimit() { return pool.max; }
export function releaseScheduledRun(id,runId) {
  const record=runs.get(id);
  if (record?.schedule?.id===runId && record.status!=='running') runs.delete(id);
}
const blockedRoots = new Set();
const handingOff = new Map();
const supported = new Map();

function inside(root, dir) {
  const rel = path.relative(root, dir);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

/** `enter: false` is for looking at or removing a folder. Working in one needs the right to enter it. */
function checkedFolder(folder, { enter = true } = {}) {
  let real;
  try {
    if (isFolder(folder) && (!enter || canEnter(folder))) real = fs.realpathSync(folder);
  } catch { /* it disappeared just now */ }
  if (!real) throw conflict('원래 작업 폴더를 찾을 수 없습니다.');
  if (pool.closing || [...blockedRoots].some(root => inside(root, real))) throw conflict('작업 폴더 정리 중입니다.');
  return real;
}

export async function requireAgy() {
  const agy = await detectAgy();
  if (agy.reason === 'agy_unsupported') throw conflict('현재 agy의 ACP 지원을 확인할 수 없습니다.');
  if (!agy.file) throw conflict('서버에서 agy를 찾지 못했습니다.');
  return agy;
}

function checkAgyOptions(images, permissionMode, model, reasoningEffort) {
  if (!Array.isArray(images) || images.length || permissionMode !== 'default' || model || reasoningEffort) {
    throw conflict('Antigravity CLI 기본 옵션만 지원합니다.');
  }
}

export function assertAgyTask(task, handed = false) {
  const saved = loadStore().taskMeta[task.id]?.agy;
  if (!saved || task.id !== 'agy:' + task.rawId || !validAgyId(task.rawId) ||
      saved.cwd !== checkedFolder(task.cwd, { enter: false }) || Boolean(saved.handed) !== handed ||
      handingOff.has(task.id)) throw conflict('Antigravity 세션 또는 폴더 상태가 변경되었습니다.');
  return saved;
}

/** Ends a hand-off. The folder may be gone by now; the next prompt checks it. */
export function reclaimAgy(task) {
  const saved = loadStore().taskMeta[task.id]?.agy;
  if (!saved?.handed || handingOff.has(task.id)) throw conflict('Antigravity 세션 또는 폴더 상태가 변경되었습니다.');
  // A run cut off before the hand-off is settled once the terminal went on from there.
  const settled = saved.state === 'running' && task.updatedAt > (saved.handedAt ?? saved.time);
  markAgy(task.id, { handed: false, reclaimedAt: Date.now(), ...(settled && { state: 'done' }) });
}

export async function withWorktreeLock(folder, remove) {
  const root = checkedFolder(folder, { enter: false });
  if (Object.values(loadStore().taskMeta).some(m => m?.agy?.handed && inside(root, m.agy.cwd))) {
    throw conflict('터미널에서 사용 중인 폴더입니다.');
  }
  if ([...handingOff.values()].some(dir => inside(root, dir)) ||
      [...blockedRoots].some(dir => inside(root, dir)) ||
      [...runs.values()].some(r => r.status === 'running' && inside(root, r.cwd))) {
    throw conflict('사용 중인 작업 폴더입니다.');
  }
  blockedRoots.add(root);
  try {
    await Promise.all([...pool.sessions].filter(s => inside(root, s.cwd)).map(s => pool.retire(s)));
    return await remove();
  } finally { blockedRoots.delete(root); }
}

export async function handOff(task, open) {
  const cwd = checkedFolder(task.cwd);
  if (handingOff.has(task.id) || runs.get(task.id)?.status === 'running') throw conflict('먼저 실행을 중단해 주세요.');
  handingOff.set(task.id, cwd);
  try {
    const s = pool.find(task.id);
    if (s) await pool.retire(s);
    checkedFolder(cwd);
    if (task.source === 'agy') markAgy(task.id, {handed:true, handedAt:Date.now()});
    try {
      return await open();
    } catch (err) {
      // A timed-out Apple event may already have launched the terminal.
      if (task.source === 'agy' && !err.killed && !err.signal && err.code !== 'ETIMEDOUT') {
        markAgy(task.id, {handed:false});
      }
      throw err;
    }
  } finally { handingOff.delete(task.id); }
}

export function answerApproval(id, token, answer) {
  pool.answer(runs.get(id)?.resident, token, answer);
}

function transcriptStamp(file) {
  let stat;
  try { stat = file && fs.statSync(file, { throwIfNoEntry: false }); }
  catch { return 'unavailable'; }
  return stat ? [stat.ino, stat.size, stat.mtimeMs].join(':') : null;
}

export function observeTranscript(task) {
  const s = pool.find(task.id);
  if (!s) return;
  s.file = task[Symbol.for('clef.transcript')];
  if (!s.turn && s.file && s.stamp === undefined) s.stamp = transcriptStamp(s.file);
}

/** True when every listed process was started by this dashboard. */
export function ownsProcesses(taskId, pids = []) {
  const own = new Set([...pool.sessions].map(s => s.child.pid));
  for (const record of runs.values()) if (record.child) own.add(record.child.pid);
  if (pids.length > 0 && pids.every(pid => own.has(pid))) return true;
  if (!pids.length || !(pool.find(taskId) || runs.get(taskId)?.child)) return false;
  // An npm launcher can put its own process in front of the one the CLI reports. Each CLI is
  // started as the leader of its own process group, so the group tells whose process it is.
  if (process.platform === 'win32') return pids.length === 1;
  return pids.every(pid => own.has(pid) || own.has(processGroup(pid)));
}

function processGroup(pid) {
  try {
    return Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }));
  } catch { return null; }
}

/** A resident CLI sends its approval requests here, so other signals about them are redundant. */
export function hasResident(taskId) {
  return Boolean(pool.find(taskId));
}

export function shutdown() {
  for (const record of new Set(runs.values())) {
    if (record.status === 'running' && !record.stoppedByUser) {
      record.shutdown = true;
      stopFollowUp(record.boundTaskId || record.taskId);
    }
  }
  return pool.shutdown();
}

const oneShotOnly = new Set(); // commands whose CLI lacks the needed options
let claudeReplays = false; // without this option nobody can tell when Claude has read a message
async function canStay(cmd) {
  if (!supported.has(cmd)) {
    const claude = cmd === 'claude';
    supported.set(cmd, execFileAsync(cmd, claude ? ['--help'] : ['app-server','--help'])
      .then(({stdout}) => {
        if (claude) claudeReplays = stdout.includes('--replay-user-messages');
        return claude ? stdout.includes('--input-format') && stdout.includes('--permission-prompt-tool')
        : stdout.includes('stdio://');
      }).catch(() => false)
      .then(ok => { if (!ok) oneShotOnly.add(cmd); return ok; }));
  }
  return supported.get(cmd);
}

/** False once it is known that every prompt for this agent runs as a one-shot process. */
export function residentAvailable(agent) {
  return pool.max > 0 && !oneShotOnly.has(agent.toLowerCase());
}

function launch(record, cmd, args, imagePaths, options, callbacks) {
  const { onUpdate, onComplete, onSessionBound, onDelivered, permissionMode, owned } = callbacks;
  const text = buildFinalPrompt(record.prompt, record.agent, imagePaths);
  record.permissionMode = permissionMode;
  if (callbacks.journal && !record.schedule) {
    record.journal = callbacks.journal.begin(record, text, callbacks.task, callbacks.recovery, imagePaths);
  }
  if (record.agy && !record.isNewTask) {
    try { markAgy(record.taskId, {state:'running',time:record.startedAt}); }
    catch (err) { record.journal?.finish(record,true); throw err; }
  }
  const { rawId, agent, model, reasoningEffort, cwd } = record;
  const spec = { schedule:record.schedule, agy:record.agy, rawId, agent, model, reasoningEffort, cwd, id: record.taskId, text, images: imagePaths, options, permissionMode };
  let timer;
  const update = () => {
    if (!timer) timer = setTimeout(() => {
      timer = null;
      if (record.status === 'running') onUpdate?.(serializeRun(record));
    }, 200);
  };
  function finish(error, outcome) {
    if (record.status !== 'running') return;
    // The run itself ended normally, but nothing it wrote answers the prompt.
    record.declined = outcome === 'declined';
    if (record.declined) outcome = 'done';
    clearTimeout(timer);
    if (record.resident) record.resident.stamp = record.resident.file ?
      transcriptStamp(record.resident.file) : undefined;
    record.resident = null;
    record.approval = null;
    record.endedAt = Date.now();
    record.status = outcome || (record.stoppedByUser && (!record.agy || !record.sent) ? 'stopped' : error ? 'error' : 'done');
    if (record.agy && record.rawId) {
      try {
        markAgy('agy:' + record.rawId, { state: record.declined ? 'declined' : record.status, time: record.endedAt });
      } catch {
        record.status = 'error';
        error = 'Antigravity 실행 결과를 저장하지 못했습니다.';
      }
    }
    if (record.status === 'error') record.error = String(error);
    pushLog(record, record.status === 'stopped' ? '⏹ 중단됨' : error || (record.declined ? '⏹ 요청을 거절해 끝남' : '✅ 응답 완료'));
    record.journal?.finish(record, record.terminal);
    onComplete?.(serializeRun(record));
  }
  // The CLI gets it now. Nothing says yet that it has read it.
  function deliver() {
    record.delivered = true;
    onDelivered?.();
  }
  function once() {
    checkedFolder(record.cwd);
    const child = spawn(cmd, args, { cwd: record.cwd, stdio: 'pipe', detached: process.platform !== 'win32' });
    record.child = child;
    attachProcessListeners(record, child, cmd, callbacks);
    child.stdin.on('error', e => { record.error = e.message; });
    try { record.journal?.beforeSend(child.pid); }
    catch (err) { child.stdin.end(); terminate(child,'SIGTERM'); throw err; }
    if (child.pid) deliver();
    child.stdin.end(text);
  }
  const turn = {
    spec, finish, once,
    beforeSend: pid => record.journal?.beforeSend(pid, true),
    terminal: () => { record.terminal = true; },
    stopped: () => record.stoppedByUser,
    attach: s => { record.resident = s; },
    bind: id => bindSessionIfNeeded(record, id, onSessionBound),
    approval: view => { record.journal?.pending(Boolean(view)); record.approval = view; onUpdate?.(serializeRun(record)); },
    permission: mode => { record.journal?.permission(mode); record.permissionMode = mode; },
    answered: token => { record.answered.push(token); },
    chunk: text => { record.lastMessage = text; update(); },
    sent: () => { record.sent = true; },
    delivered: deliver,
    log: (line, final) => {
      if (final) record.lastMessage = line;
      pushLog(record, final ? stripCutTags(line) : line);
      update();
    },
    claude: msg => {
      parseClaudeJsonLine(record, JSON.stringify(msg), onSessionBound);
      update();
    },
  };
  record.answered = [];
  runs.set(record.taskId, record);
  async function start() {
    // Only `codex exec` can ignore "always allow" rules, so read-only Codex runs never stay.
    // Scheduled runs block those rules with their own permission profile (schedule-policy.mjs)
    // and need the resident path, which checks the schedule right before sending.
    const confined = !record.schedule && agent === 'Codex' && permissionMode === 'readonly';
    const resident = record.schedule || record.agy || (owned && !confined && await canStay(cmd));
    if (record.stoppedByUser || pool.closing) return finish('중단됨');
    checkedFolder(record.cwd);
    const previous = pool.find(record.taskId);
    if (previous?.file && (previous.stamp === 'unavailable' || previous.stamp !== transcriptStamp(previous.file))) previous.dirty = true;
    spec.replay = cmd === 'claude' && claudeReplays && !record.schedule;
    if (resident) return pool.run(turn);
    if (confined && previous) {
      await pool.retire(previous);
      if (record.stoppedByUser || pool.closing) return finish('중단됨');
    }
    once();
  }
  start().catch(e => finish(e.message));
  return serializeRun(record);
}

const runs = new Map(); // taskId -> internal run record
const MAX_LOG_LINES = 80;
const UPLOADS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/uploads');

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

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** False also for a folder that disappears meanwhile. */
function isFolder(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function canEnter(folder) {
  try {
    fs.accessSync(folder, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The folder a path names. In a typed path a space at either end counts only when such a folder
 * exists. A chosen folder (`exact`) never turns into another one, even if it is gone by now.
 */
export function resolveFolder(inputPath, { exact = false } = {}) {
  const raw = typeof inputPath === 'string' ? inputPath : '';
  const folder = expandHome(raw);
  return exact || (raw.trim() && isFolder(folder)) ? folder : expandHome(raw.trim());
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
  const clean = stripClefTags(text).replace(/\r/g, '');
  if (!clean) return;
  const line = `[${formatLogTime(Date.now())}] ${truncate(clean, 240)}`;
  record.logs.push(line);
  if (record.logs.length > MAX_LOG_LINES) {
    record.logs.splice(0, record.logs.length - MAX_LOG_LINES);
  }
}

function bindSessionIfNeeded(record, sessionId, onSessionBound) {
  if (!sessionId || record.boundTaskId || !record.isNewTask) return;
  const prefix = record.agy ? 'agy' : record.agent === 'Codex' ? 'codex' : 'claude';
  record.boundTaskId = `${prefix}:${sessionId}`;
  record.rawId = sessionId;
  record.journal?.bind(record.boundTaskId);
  runs.delete(record.taskId);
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
      if (type === 'turn.failed') record.terminal = true;
      const msg = obj.message || obj.error?.message || line;
      record.error = truncate(msg, 200);
      pushLog(record, `❌ ${msg}`);
      return;
    }

    if (type === 'turn.completed') {
      record.terminal = true;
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
      record.terminal = true;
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

// The status tag is for the dashboard, not for the reader. Only a finished answer is sure to be whole.
function shownAnswer(record) {
  return record.status === 'done' ? stripClefTags(record.lastMessage) : stripCutTags(record.lastMessage);
}

export function serializeRun(record) {
  if (!record) return null;
  return {
    taskId: record.boundTaskId || record.taskId,
    agent: record.agent,
    scheduleRunId: record.schedule?.id,
    temporaryId: record.isNewTask ? record.taskId : null,
    sendId: record.delivered ? record.sendId : undefined, // it tells the page that the message arrived
    messageId: record.delivered ? record.messageId : undefined, // and with which images
    handoffFrom: record.handoffFrom,
    permissionMode: record.permissionMode,
    steerable: record.status === 'running' && pool.canSteer(record.resident),
    model: record.model,
    reasoningEffort: record.reasoningEffort,
    approval: record.approval || null,
    answered: record.answered || [],
    prompt: record.prompt,
    status: record.status,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    exitCode: record.exitCode,
    logs: record.logs,
    lastMessage: shownAnswer(record),
    declined: record.declined,
    error: record.error,
  };
}

// Holding a message too often costs a click, sending one as an answer nobody meant can cost data. So this
// looks for more than the analysis for the card does: a question anywhere, also under a tag that says "done",
// and what asks for a decision without one. "Please check it in the browser" is no such thing.
const ANSWER_CUE_RE = new RegExp([
  /(답변?|회신|결정|선택|승인|허락|허가|동의|의견|지시|정|골라|말씀)(을|를|만|해)?\s*(주(세요|시면|십|셔야)|바랍|부탁|필요)|(허락|승인|허가|동의|결정|선택)(이|을|를)?\s*(필요|받아야|받으면|기다)|동의하시면|지시를?\s*기다/,
  /(^|[.!:]\s+|\bplease\s+)(reply|respond|choose|pick|decide|approve)\b|\b(your|need|wait\w* (for|on))\s+(\w+\s+)?(approval|confirmation|decision|call|go-ahead|permission|input|ok)\b/,
  /\b(once|if|when|unless|until) you('d)? (approve|agree|confirm|decide|want me|like me|say|tell me|object)\b|\b(tell me|say) (whether|which|if|how|what|"|“)|\b(up to you|ready when you are)\b/,
  /(です|ます|でしょう)か[。\s]*$|(どちら|どれ|どの|よければ|よいか|進めて).*(教えて|知らせ|指示)|選んで(ください|いただ)|(回答|返信|選択|承認|許可|判断|指示)(を|して|が)?\s*(ください|お願い|いただ|必要|お?待ち)/,
].map((cue) => cue.source).join('|'), 'im');
const LIST_ITEM_RE = /^\s*([-*•・]|\d+[.)])\s/;

function asksUser(message) {
  if (analyzeAssistantMessage(message).actionType === 'decision') return true;
  const text = stripClefTags(message).replace(/```[\s\S]*?(```|$)/g, '\n').replace(/`[^`\n]*`/g, ' ');
  if (/[?？](?![\w/=&%.-])/.test(text) || analyzeAssistantMessage(text).actionType === 'decision') return true;
  const lines = text.split('\n').filter((line) => line.trim());
  // The choices may stand below the request for one.
  return [lines, lines.filter((line) => !LIST_ITEM_RE.test(line))].some((some) => ANSWER_CUE_RE.test(some.slice(-3).join('\n')));
}

/**
 * Why the next message must not follow this ended run by itself, or ''. A message written before the
 * answer was known would read as the user's reply to a question in it.
 */
export function whyHold(taskId) {
  const record = runs.get(taskId);
  if (!record || record.status === 'running') return '';
  if (record.stoppedByUser || record.status === 'stopped') return 'stopped';
  if (record.status !== 'done' || record.declined) return 'error';
  if (analyzeAssistantMessage(record.lastMessage).actionType === 'blocked') return 'error';
  return asksUser(record.lastMessage) ? 'question' : '';
}

/** What became of a message: 'arrived' once the last run has given it to the CLI, 'pending' while it still may. */
export function messageState(taskId, id) {
  const record = runs.get(taskId);
  if (!record || ![record.sendId, record.messageId].includes(id)) return '';
  return record.delivered ? 'arrived' : record.status === 'running' ? 'pending' : '';
}

/** True when the last run ended before its prompt was handed to the CLI. When in doubt it was delivered. */
export function neverDelivered(taskId) {
  const record = runs.get(taskId);
  return Boolean(record && record.status !== 'running' && !record.delivered);
}

export function getRunState(taskId) {
  const record = runs.get(taskId);
  return record ? serializeRun(record) : null;
}

export function getPendingNewTasks(existingTaskIds) {
  const out = [];
  const seenRecords = new Set();

  for (const record of runs.values()) {
    if (seenRecords.has(record)) continue;
    seenRecords.add(record);

    // Once the real adapter has picked up the bound session, drop the synthetic card
    if (existingTaskIds.has(record.boundTaskId || record.taskId)) {
      record.observed = true;
      continue;
    }

    if (record.observed && record.status !== 'running') continue;
    const status =
      record.approval ? 'attention' : record.status === 'running'
        ? 'running'
        : record.status === 'error' || record.status === 'done'
          ? 'attention'
          : 'done';

    const answer = record.declined ? DECLINED_TEXT : shownAnswer(record);
    const summary = answer
      ? truncate(stripMarkdown(answer), 160)
      : record.error || '새 세션을 시작하고 있습니다...';

    out.push({
      id: record.boundTaskId || record.taskId,
      rawId: record.rawId || record.taskId,
      agent: record.agent,
      source: record.agy ? 'agy' : undefined,
      title: record.title,
      originalTitle: record.title,
      customTitle: null,
      summary,
      fullSummary: answer || summary,
      actionType: record.approval || record.declined ? 'decision' : record.status === 'error' ? 'blocked' : status === 'attention' ? 'review' : null,
      actionHighlight: record.approval ? '실행 승인 대기 중: ' + record.approval.detail.slice(0, 120) :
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
    if (record.status !== 'running' || notifyTimer || !onUpdate) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      onUpdate(serializeRun(record));
    }, 250);
  };

  // Streaming decoders keep multi-byte characters intact across chunks.
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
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
    stderrBuf += chunk;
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
    record.journal?.finish(record, record.terminal);
    onComplete?.(serializeRun(record));
  });

  child.on('close', (code) => {
    if (record.stoppedByUser) killRemainingGroup(child);
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    if (record.status !== 'running') return;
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

    record.journal?.finish(record, record.terminal);
    onComplete?.(serializeRun(record));
  });
}

export function sanitizeModelOption(model) {
  const clean = String(model || '').trim();
  if (!clean) return '';
  if (!isSafeModelId(clean)) {
    const err = new Error('유효한 모델 이름을 입력해 주세요. (영문, 숫자, ., _, :, /, - 만 허용)');
    err.statusCode = 400;
    throw err;
  }
  return clean;
}

export function sanitizeReasoningEffort(agent, effort, model = '') {
  return modelCatalog.checkEffort(agent, effort, model);
}

export function buildModelAndReasoningArgs(agent, { model = '', reasoningEffort = '', permissionMode = 'default' } = {}) {
  const cleanModel = sanitizeModelOption(model);
  const cleanEffort = sanitizeReasoningEffort(agent, reasoningEffort, cleanModel);
  const args = [];

  if (agent === 'Codex') {
    if (cleanModel) args.push('-m', cleanModel);
    if (cleanEffort) args.push('-c', `model_reasoning_effort="${cleanEffort}"`);
  } else if (agent === 'Claude') {
    if (cleanModel) args.push('--model', modelCatalog.resolveModel(agent, cleanModel, permissionMode));
    if (cleanEffort) args.push('--effort', cleanEffort);
  }

  return { args, model: cleanModel, reasoningEffort: cleanEffort };
}

function buildPermissionArgs(agent, permissionMode = 'default') {
  const modes = ['default', 'workspace_auto', 'readonly', ...(agent === 'Claude' ? ['auto'] : [])];
  if (!modes.includes(permissionMode)) {
    throw Object.assign(new Error('유효한 권한 모드를 선택해 주세요.'), { statusCode: 400 });
  }
  if (permissionMode === 'auto') return ['--permission-mode', 'auto'];
  if (permissionMode === 'workspace_auto') {
    return agent === 'Codex'
      ? ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"']
      : ['--permission-mode', 'acceptEdits'];
  }
  if (permissionMode === 'readonly') {
    // A command that a saved "always allow" rule matches runs outside the sandbox. A CLI without
    // --ignore-rules rejects the option and exits, which is safer than running unprotected.
    return agent === 'Codex'
      ? ['--ignore-rules', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
      : ['--permission-mode', 'plan'];
  }
  return [];
}

function formatRunOptionsSuffix({ model, reasoningEffort }) {
  const parts = [];
  if (model) parts.push(`모델: ${model}`);
  if (reasoningEffort) parts.push(`추론: ${reasoningEffort}`);
  return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
}

/** Refuses what startFollowUp would refuse later, while the user still sees the message. */
export function checkFollowUp(task, { prompt, images = [], permissionMode = 'default', model = '', reasoningEffort = '' }) {
  if (task.source === 'agy') checkAgyOptions(images, permissionMode, model, reasoningEffort);
  else if (task.agent !== 'Codex' && task.agent !== 'Claude') {
    throw Object.assign(new Error('이 세션은 대시보드에서 후속 지시를 지원하지 않습니다.'), { statusCode: 400 });
  }
  const text = String(prompt || '').trim();
  if (!text) throw Object.assign(new Error('전송할 프롬프트를 입력해 주세요.'), { statusCode: 400 });
  buildPermissionArgs(task.agent, permissionMode);
  buildModelAndReasoningArgs(task.agent, { model, reasoningEffort, permissionMode });
  return { prompt: text, images: sanitizeImagePaths(images), permissionMode, model, reasoningEffort };
}

export function startFollowUp(
  task,
  prompt,
  { images = [], permissionMode = 'default', model = '', reasoningEffort = '', onUpdate, onComplete, onDelivered, agy, journal, recovery, sendId, messageId, owned = false } = {}
) {
  if (handingOff.has(task.id)) throw conflict('터미널 연결 중입니다.');
  const existing = runs.get(task.id);
  if (existing && existing.status === 'running') {
    const err = new Error('이미 이 세션에서 후속 작업이 실행 중입니다.');
    err.statusCode = 409;
    throw err;
  }

  if (task.source === 'agy') {
    assertAgyTask(task);
    if (!agy?.file) throw conflict('서버에서 agy를 찾지 못했습니다.');
    checkAgyOptions(images, permissionMode, model, reasoningEffort);
  } else if (task.agent !== 'Codex' && task.agent !== 'Claude') {
    const err = new Error('이 세션은 대시보드에서 후속 지시를 지원하지 않습니다.');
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
  const cwd = checkedFolder(task.cwd);
  const cmd = agy ? 'agy' : task.agent === 'Codex' ? 'codex' : 'claude';
  const codexImgArgs = imagePaths.flatMap((p) => ['-i', p]);
  const permArgs = buildPermissionArgs(task.agent, permissionMode);
  const modelOpt = buildModelAndReasoningArgs(task.agent, { model, reasoningEffort, permissionMode });
  const args =
    task.agent === 'Codex'
      ? ['exec', 'resume', '--json', '--skip-git-repo-check', ...modelOpt.args, ...permArgs, ...codexImgArgs, safeId, '-']
      : ['-p', '--resume', safeId, '--output-format', 'stream-json', '--verbose', ...modelOpt.args, ...permArgs];

  const record = {
    taskId: task.id,
    sendId,
    messageId,
    agy,
    title: task.title,
    repo: task.repo,
    branch: task.branch,
    epicId: task.epicId,
    cwd,
    isNewTask: false,
    boundTaskId: null,
    rawId: safeId,
    agent: task.agent,
    model: modelOpt.model || null,
    reasoningEffort: modelOpt.reasoningEffort || null,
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
  pushLog(record, `▶ ${cmd} 실행 시작...${formatRunOptionsSuffix(modelOpt)}`);
  return launch(record, cmd, args, imagePaths, [...modelOpt.args, ...permArgs], {
    onUpdate, onComplete, onDelivered, permissionMode, owned, journal, task, recovery,
  });
}

export async function startNewTask(
  {
    agent,
    cwd,
    prompt,
    exactCwd = false,
    title = '',
    epicId = null,
    useWorktree = false,
    branchName = '',
    images = [],
    permissionMode = 'default',
    model = '',
    reasoningEffort = '',
  },
  { onSessionBound, onUpdate, onComplete, onDelivered, schedule, agy, handoffFrom, journal } = {}
) {
  if (agent === 'Antigravity') {
    checkAgyOptions(images, permissionMode, model, reasoningEffort);
    agy ||= await requireAgy();
  } else if (agent !== 'Codex' && agent !== 'Claude') {
    const err = new Error('Codex, Claude 또는 Antigravity CLI를 선택해 주세요.');
    err.statusCode = 400;
    throw err;
  }

  const modelOpt = buildModelAndReasoningArgs(agent, { model, reasoningEffort, permissionMode });

  const expandedCwd = resolveFolder(cwd, { exact: exactCwd === true });
  if (!expandedCwd || !isFolder(expandedCwd) || !canEnter(expandedCwd)) {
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

  const permArgs = schedule ? [] : buildPermissionArgs(agent, permissionMode);
  let execCwd = checkedFolder(expandedCwd);
  if (useWorktree) {
    execCwd = checkedFolder(await createIsolatedWorktree(execCwd, branchName));
  }

  const imagePaths = sanitizeImagePaths(images);
  const gitInfo = getGitInfo(execCwd);
  const cmd = agy ? 'agy' : agent === 'Codex' ? 'codex' : 'claude';
  const codexImgArgs = imagePaths.flatMap((p) => ['-i', p]);
  const args =
    agent === 'Codex'
      ? ['exec', '--json', '--skip-git-repo-check', ...modelOpt.args, ...permArgs, ...codexImgArgs, '-']
      : ['-p', '--output-format', 'stream-json', '--verbose', ...modelOpt.args, ...permArgs];

  const tempId = schedule ? 'new:'+schedule.id : `new:${crypto.randomBytes(6).toString('hex')}`;
  const cleanTitle = String(title || '').trim() || (agy ? 'Antigravity CLI' : truncate(stripMarkdown(trimmedPrompt), 90));

  const record = {
    schedule,
    taskId: tempId,
    isNewTask: true,
    boundTaskId: null,
    rawId: null,
    agy,
    agent: agy ? 'Gemini' : agent,
    model: modelOpt.model || null,
    reasoningEffort: modelOpt.reasoningEffort || null,
    cwd: execCwd,
    repo: gitInfo.repo,
    branch: gitInfo.branch,
    title: cleanTitle,
    customTitle: String(title || '').trim() || null,
    epicId: epicId || null,
    handoffFrom,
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
  pushLog(record, `▶ ${cmd} 새 세션 시작...${formatRunOptionsSuffix(modelOpt)}`);
  return launch(record, cmd, args, imagePaths, [...modelOpt.args, ...permArgs], {
    onSessionBound, onUpdate, onComplete, onDelivered, permissionMode, owned: true, journal,
  });
}

/** Refuses a message that the run in progress cannot take. It would work with the permission of that run. */
export function checkDeliver(taskId, { permissionMode = 'default' }) {
  const record = runs.get(taskId);
  if (record?.status !== 'running' || record.approval || !pool.canSteer(record.resident)) {
    throw conflict('지금은 실행 중인 작업에 전달할 수 없습니다.');
  }
  if (permissionMode !== record.permissionMode) throw conflict('실행 중인 작업과 권한이 달라 지금 전달할 수 없습니다.');
  return record;
}

/** Hands a message to the run in progress. For `onSettled` see SessionManager.steer. */
export function deliverNow(taskId, message, onSettled) {
  const record = checkDeliver(taskId, message);
  const images = sanitizeImagePaths(message.images);
  // Saved first, for a crash right after sending. A message that certainly did not arrive changes nothing.
  record.steers = (record.steers || 0) + 1;
  record.journal?.steered(true);
  const undo = () => { if (!--record.steers) record.journal?.steered(false); };
  try {
    pool.steer(record.resident, { text: buildFinalPrompt(message.prompt, record.agent, images), images }, (delivered) => {
      if (delivered) pushLog(record, `👤 실행 중 전달: ${message.prompt}`);
      else if (delivered === null) pushLog(record, '↩ 전달한 메시지를 읽었는지 확인하지 못해 대기열에 남겼습니다.');
      else {
        undo();
        if (!record.stoppedByUser) pushLog(record, '↩ 메시지를 전달하지 못해 대기열에 남겼습니다.');
      }
      onSettled(delivered);
    });
  } catch (err) {
    undo();
    throw err;
  }
}

/** `hold` marks a stop by the user. It runs once the stop is saved and before the CLI hears of it. */
export function stopFollowUp(taskId, runId, hold) {
  const record = runs.get(taskId) || [...runs.values()].find(r => r.taskId === taskId);
  if (!record || record.status !== 'running' || (runId && record.schedule?.id !== runId)) {
    hold?.();
    return { stopped: false, reason: '실행 중인 작업이 없습니다.' };
  }

  if (hold || !record.shutdown) record.journal?.stop();
  hold?.();
  record.stoppedByUser = true;
  if (record.resident) pool.stop(record.resident);
  if (!record.child) return { stopped: true };
  const child = record.child;
  try {
    terminate(child, 'SIGTERM');
    setTimeout(() => {
      if (record.child === child && record.status === 'running') {
        try {
          terminate(child, 'SIGKILL');
          child.stdout.destroy();
          child.stderr.destroy();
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
