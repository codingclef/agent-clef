import { agyTransport, readAgyFrames, unsafeModeUpdate } from './agy.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { claudeTransport, codexTransport } from './transports.mjs';

function limit(value, fallback) {
  return Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;
}
export function conflict(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

function sessionKey(spec) {
  return JSON.stringify([spec.agy?.key, spec.cwd, spec.permissionMode, spec.model, spec.reasoningEffort]);
}

export class SessionManager {
  sessions = new Set();
  closing = false;

  constructor({ max = limit(process.env.AGENTCLEF_RESIDENT_MAX, 5),
    idle = limit(process.env.AGENTCLEF_RESIDENT_IDLE_MINUTES, 30) * 60000,
    launch = spawn, timeout = 30000, grace = 3000 } = {}) {
    Object.assign(this, { max, idle, launch, timeout, grace });
    this.timer = setInterval(() => this.sweep(), 60000);
    this.timer.unref();
  }

  sweep(now = Date.now()) {
    for (const s of this.sessions) {
      if (!s.turn && now - s.last >= this.idle) this.retire(s);
    }
  }

  find(id) {
    return [...this.sessions].find(s => s.id === id);
  }

  // The runner reserves the logical task before help probes or asynchronous eviction.
  async run(turn) {
    const { spec } = turn;
    if (spec.schedule && (this.sessions.size >= this.max || this.find(spec.id))) throw conflict('capacity');
    const key = sessionKey(spec);
    let s = this.find(spec.id);
    if (s?.turn) throw conflict('이미 실행 중입니다.');
    if (s && (s.key !== key || s.retiring || s.dirty || s.child.exitCode != null || s.child.signalCode)) {
      await this.retire(s);
      s = null;
    }
    if (!s && this.sessions.size >= this.max) {
      const oldest = [...this.sessions].filter(x => !x.turn && !x.retiring).sort((a,b) => a.last - b.last)[0];
      if (oldest) await this.retire(oldest);
    }
    if (this.closing || turn.stopped()) return turn.finish('실행 중단');
    const transient = !s && this.sessions.size >= this.max;
    if (transient && !spec.agy) return turn.once();
    const fresh = !s;
    if (fresh) s = this.open(spec, key);
    s.transient = transient;
    s.turn = turn;
    turn.attach(s);
    s.io.changes.clear();
    s.initTimer = setTimeout(() => this.retire(s, 'CLI 응답 시간 초과'), this.timeout);
    try {
      if (fresh) s.transport.init(spec);
      else s.transport.start(spec);
    } catch (err) {
      this.retire(s, err.message);
    }
  }

  open(spec, key) {
    const claude = spec.agent === 'Claude';
    const args = spec.agy ? ['acp', '--disable-telemetry'] : claude ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--permission-prompt-tool', 'stdio', ...(spec.replay ? ['--replay-user-messages'] : []), ...spec.options,
      ...(spec.rawId ? ['--resume', spec.rawId] : [])] : ['app-server', '--listen', 'stdio://'];
    const policy = spec.schedule?.policy;
    const launchArgs = !policy ? args : claude ? [...args, ...policy.args] : policy.args;
    const child = this.launch(policy?.bin || spec.agy?.file || (claude ? 'claude' : 'codex'), launchArgs, {
      env: policy?.env,
      cwd: spec.cwd, stdio: 'pipe', detached: process.platform !== 'win32',
    });
    const s = { child, key, id: spec.id, cwd: spec.cwd, approvals: new Map(), steers: new Set(), rawId: spec.rawId };
    this.sessions.add(s);
    s.closed = new Promise(resolve => {
      child.once('close', () => {
        clearTimeout(s.killTimer);
        // The CLI can exit before a tool in its private process group.
        if (s.retiring || s.turn?.stopped()) killRemainingGroup(child);
        this.sessions.delete(s);
        if (s.turn) this.complete(s, s.failure || 'CLI 연결이 끊겼습니다. 실행 결과를 확인해 주세요.');
        resolve();
      });
    });
    const fail = err => this.retire(s, err.message);
    // A tool may inherit the pipes, delaying close even after its CLI has exited.
    child.once('exit', () => {
      if (s.retiring) return;
      s.exitTimer = setTimeout(() => this.retire(s, 'CLI 연결이 끊겼습니다.'), this.grace);
      s.closed.then(() => clearTimeout(s.exitTimer));
    });
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    const io = s.io = {
      cwd: spec.cwd, changes: new Map(), schedule: spec.schedule,
      write: msg => {
        if (!child.stdin.writable || s.retiring) throw new Error('CLI 연결이 닫혔습니다.');
        if (spec.schedule && (msg.type === 'user' || msg.method === 'turn/start')) {
          if (!s.turn || s.turn.stopped()) throw conflict('stopped');
          spec.schedule.beforeSend();
        }
        if (msg.type === 'user' || msg.method === 'turn/start' || msg.method === 'session/prompt') {
          s.turn.beforeSend?.(child.pid); // may refuse
          s.turn.delivered?.();
        }
        child.stdin.write(JSON.stringify(msg) + '\n');
      },
      // One more message for the run in progress. It is no new run for the journal or the queue.
      add: msg => {
        if (!child.stdin.writable || s.retiring) throw new Error('CLI 연결이 닫혔습니다.');
        child.stdin.write(JSON.stringify(msg) + '\n');
      },
      // The CLI owes an answer or a new turn. Without one, the run must not seem to go on forever.
      expect: (late = () => this.retire(s, 'CLI 응답 시간 초과')) => {
        clearTimeout(s.initTimer);
        s.initTimer = setTimeout(late, this.timeout);
      },
      started: () => clearTimeout(s.initTimer),
      // The CLI process cannot be used again after this turn.
      giveUp: () => { s.transient = true; },
      sent: () => s.turn.sent?.(),
      bind: id => {
        if (!id || (s.rawId && id !== s.rawId)) throw new Error('세션 ID가 일치하지 않습니다.');
        if (s.rawId) return;
        s.rawId = id;
        s.id = (spec.agy ? 'agy:' : claude ? 'claude:' : 'codex:') + id;
        s.turn.bind(id);
      },
      log: (line, final) => s.turn.log(line, final),
      claude: msg => s.turn.claude(msg),
      chunk: text => s.turn.chunk(text),
      finish: (error, status) => {
        s.turn.terminal?.();
        if (spec.schedule) spec.schedule.terminal=true;
        this.complete(s,error,status);
      },
      ask: (id, reason, detail, cwd, reply, cancel) => {
        if (spec.schedule && s.approvals.size) throw conflict('approval');
        if (s.turn.spec.permissionMode === 'readonly') return reply(false);
        // Too long to review: decline this request instead of losing the whole run.
        if (spec.schedule && detail?.length > 65536) return reply(false);
        if (id == null || typeof detail !== 'string' || !detail || detail.length > 65536 ||
            s.turn.stopped() || s.approvals.has(id)) throw new Error('승인 요청을 처리할 수 없습니다.');
        clearTimeout(s.initTimer);
        const view = { token: randomUUID(), reason, detail, cwd };
        s.approvals.set(id, { view, reply, cancel });
        this.publish(s);
      },
      permissionMode: () => s.turn.spec.permissionMode,
      // Plans and questions grant nothing by themselves, so read-only turns relay them too.
      interact: (id, content, resolve, reply) => {
        if (id == null || s.turn.stopped() || s.approvals.has(id)) throw new Error('요청을 처리할 수 없습니다.');
        clearTimeout(s.initTimer);
        s.approvals.set(id, { view: { ...content, token: randomUUID(), cwd: spec.cwd }, resolve, reply });
        this.publish(s);
      },
      keepPlan: () => {
        // The CLI stays in plan mode; only a read-only session may reuse it.
        if (s.turn.spec.permissionMode !== 'readonly') s.dirty = true;
      },
      clear: id => { if (s.approvals.delete(id)) this.publish(s); },
    };
    if (spec.agy) {
      s.transport = agyTransport(io);
      readAgyFrames(child.stdout, msg => {
        if (s.retiring) return;
        if (!s.turn) {
          const update = msg?.params?.update;
          if ((msg?.method && msg.id != null) || unsafeModeUpdate(update)) {
            this.retire(s);
          }
          return;
        }
        try { s.transport.receive(msg); } catch (err) { fail(err); }
      }, fail);
      child.stderr.resume();
      return s;
    }
    s.transport = claude ? claudeTransport(io) : codexTransport(io);
    createInterface({ input: child.stdout }).on('error', fail).on('line', line => {
      if (s.retiring || !s.turn || !line.trim()) return;
      try { s.transport.receive(JSON.parse(line)); } catch (err) { fail(err); }
    });
    createInterface({ input: child.stderr }).on('error', fail).on('line', line => {
      if (s.turn && !s.retiring && !line.startsWith('{"timestamp":')) s.turn.log(line);
    });
    return s;
  }

  publish(s) {
    s.turn?.approval(s.approvals.values().next().value?.view || null);
  }

  answer(s, token, answer) {
    const first = s?.approvals.entries().next().value;
    if (!first || first[1].view.token !== token ||
        (!first[1].resolve && typeof answer !== 'boolean') || s.retiring || s.turn.stopped()) throw conflict('만료되었거나 처리된 요청입니다.');
    // An invalid answer throws here, leaving the request open for another try.
    const outcome = first[1].resolve ? first[1].resolve(answer) : answer;
    s.approvals.delete(first[0]);
    try { first[1].reply(outcome); } catch (err) {
      this.retire(s, err.message);
      throw conflict('CLI 연결이 끊겨 답변을 전달하지 못했습니다.');
    }
    if (outcome.permissionMode) {
      s.turn.spec.permissionMode = outcome.permissionMode;
      // The process leaves plan mode for good, so a later read-only turn must not reuse it.
      s.key = sessionKey(s.turn.spec);
      s.turn.permission(outcome.permissionMode);
    }
    s.turn.answered?.(token);
    this.publish(s);
  }

  canSteer(s) {
    return Boolean(s?.turn && !s.turn.spec.schedule && !s.retiring && !s.stopTimer && !s.turn.stopped() && s.transport.canSteer());
  }

  /**
   * Hands a message to the run in progress. `settle` is called once: true when the CLI took it, false when
   * it certainly did not, null when nobody can tell. If this throws, nothing was sent.
   */
  steer(s, message, settle) {
    if (!this.canSteer(s) || s.approvals.size) throw conflict('지금은 실행 중인 작업에 전달할 수 없습니다.');
    const once = delivered => { if (s.steers.delete(once)) settle(delivered); };
    s.steers.add(once);
    try { s.transport.steer(message, once); } catch (err) {
      s.steers.delete(once);
      throw err;
    }
  }

  complete(s, error, status) {
    clearTimeout(s.initTimer);
    clearTimeout(s.stopTimer);
    s.approvals.clear();
    s.io.changes.clear();
    for (const settle of [...s.steers]) settle(null);
    const turn = s.turn;
    s.turn = null;
    s.last = Date.now();
    if (turn.spec.schedule) {
      this.retire(s).then(() => turn.finish(error, status));
      return;
    }
    if (s.transient || status === 'stopped' || turn.stopped() || error || !s.rawId) this.retire(s);
    turn.finish(error, status);
  }

  stop(s) {
    if (s.retiring || s.stopTimer) return;
    const waiting = [...s.approvals.values()];
    s.approvals.clear();
    this.publish(s);
    try {
      const sent = s.transport.interrupt();
      for (const request of waiting) request.cancel?.();
      if (sent) {
        s.stopTimer = setTimeout(() => this.retire(s), this.grace);
        return;
      }
    } catch { /* fall through to process termination */ }
    this.retire(s);
  }

  retire(s, failure) {
    if (!s.retiring && this.sessions.has(s)) {
      s.retiring = true;
      s.failure = failure;
      terminate(s.child, 'SIGTERM');
      s.killTimer = setTimeout(() => {
        terminate(s.child, 'SIGKILL');
        s.child.stdout.destroy();
        s.child.stderr.destroy();
      }, this.grace);
    }
    return s.closed;
  }

  shutdown() {
    this.closing = true;
    clearInterval(this.timer);
    return Promise.all([...this.sessions].map(s => this.retire(s)));
  }
}

export function killRemainingGroup(child) {
  if (!child.pid || process.platform === 'win32') return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
}

export function terminate(child, signal) {
  if (child.pid && process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return; } catch { /* process group already gone */ }
  }
  if (child.exitCode == null && !child.signalCode) child.kill(signal);
}
