import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killRemainingGroup, terminate } from './session-manager.mjs';

// Values here become CLI arguments and part of a quoted Codex config override.
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;

export function isSafeModelId(id) {
  return typeof id === 'string' && id.length <= 100 && /^[a-zA-Z0-9._:@/-]+$/.test(id) && !id.startsWith('-');
}

export function isEffort(value) {
  return typeof value === 'string' && EFFORT.test(value);
}

// An alias and the full ID it stands for describe the same model.
function findModel(models, id) {
  return models.find(m => m.value === id) || models.find(m => m.detail === id);
}

// Only these fields leave the lookup: Claude's reply also carries account details.
function entry(value, label, efforts, extra) {
  if (!isSafeModelId(value)) return [];
  const text = v => (typeof v === 'string' && v ? v.slice(0, 120) : undefined);
  return [{ value, label: text(label) || value,
    efforts: (Array.isArray(efforts) ? efforts : []).filter(e => typeof e === 'string' && EFFORT.test(e)),
    defaultEffort: text(extra.defaultEffort), detail: text(extra.detail) }];
}

// Neither exchange starts a turn, so no model runs.
const CLIS = {
  Codex: {
    cmd: 'codex',
    args: ['app-server', '--listen', 'stdio://'],
    open: { id: 0, method: 'initialize', params: { clientInfo: { name: 'agentclef', version: '0.1.0' } } },
    receive(msg, found, write) {
      if (msg.method || !Number.isInteger(msg.id)) return null;
      if (msg.error) throw new Error(msg.error.message);
      if (msg.id === 0) write({ method: 'initialized' });
      else {
        found.push(...msg.result.data.filter(m => !m.hidden).flatMap(m => entry(m.model, m.displayName,
          m.supportedReasoningEfforts?.map(e => e.reasoningEffort), { defaultEffort: m.defaultReasoningEffort })));
        if (!msg.result.nextCursor) {
          // The configured default model is unknown here, so offer only what every model accepts.
          return { models: found, defaultEfforts: (found[0]?.efforts || []).filter(e => found.every(m => m.efforts.includes(e))) };
        }
        if (msg.id >= 20) throw new Error('Too many model pages');
      }
      write({ id: msg.id + 1, method: 'model/list', params: { cursor: msg.result.nextCursor || null } });
      return null;
    },
  },
  Claude: {
    cmd: 'claude',
    // Without disableAllHooks the user's SessionStart and SessionEnd hooks would run for every lookup.
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'],
    open: { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } },
    receive(msg) {
      if (msg.type !== 'control_response' || msg.response?.request_id !== 'models') return null;
      if (msg.response.subtype !== 'success') throw new Error(msg.response.error);
      const all = msg.response.response.models.flatMap(m =>
        entry(m.value, m.displayName, m.supportedEffortLevels, { detail: m.resolvedModel }));
      const models = all.filter(m => m.value !== 'default');
      return { models, defaultEfforts: all.find(m => m.value === 'default')?.efforts ||
        [...new Set(models.flatMap(m => m.efforts))] };
    },
  },
};

function lookup({ cmd, args, open, receive }, { launch, timeout, active }) {
  return new Promise((resolve, reject) => {
    const child = launch(cmd, args, { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32' });
    const found = [];
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Model lookup timed out')), timeout);
    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      active.delete(finish);
      terminate(child, 'SIGTERM');
      const kill = setTimeout(() => {
        terminate(child, 'SIGKILL');
        child.stdout.destroy();
      }, 2000);
      child.once('close', () => {
        clearTimeout(kill);
        killRemainingGroup(child);
      });
      if (err) reject(err);
      else resolve(result);
    }
    active.add(finish);
    const write = msg => child.stdin.write(JSON.stringify(msg) + '\n');
    child.on('error', finish);
    child.on('close', () => finish(new Error('CLI closed before listing models')));
    child.stdin.on('error', finish);
    child.stdout.on('error', finish);
    createInterface({ input: child.stdout }).on('error', finish).on('line', line => {
      if (settled || !line.trim()) return;
      try {
        const result = receive(JSON.parse(line), found, write);
        if (result && !result.models.length) throw new Error('CLI returned no models');
        if (result) finish(null, result);
      } catch (err) { finish(err); }
    });
    write(open);
  });
}

// Changes when the CLI is installed, updated or removed. Costs a few stats, never a process.
export function cliFingerprint(cmd, dirs = (process.env.PATH || '').split(path.delimiter)) {
  for (const dir of dirs) {
    try {
      const file = fs.realpathSync(path.join(dir, cmd));
      const s = fs.statSync(file);
      if (s.isFile()) return [file, s.ino, s.size, s.ctimeMs].join(':');
    } catch { /* not in this directory */ }
  }
  return '';
}

export class ModelCatalog {
  entries = new Map();
  active = new Set();
  closing = false;

  constructor({ launch = spawn, timeout = 20000, maxAge = 10 * 60000, retryAge = 30000,
    now = Date.now, fingerprint = cliFingerprint } = {}) {
    Object.assign(this, { launch, timeout, maxAge, retryAge, now, fingerprint });
  }

  async get(agent, { refresh = false } = {}) {
    if (!Object.hasOwn(CLIS, agent)) {
      throw Object.assign(new Error('모델 목록을 조회할 수 없는 에이전트입니다.'), { statusCode: 400 });
    }
    const cli = CLIS[agent];
    const old = this.entries.get(agent);
    if (this.closing) return { agent, status: 'error', models: [], defaultEfforts: [] };
    if (old?.pending) return old.pending;
    const print = this.fingerprint(cli.cmd);
    const age = old?.result.status === 'ok' ? this.maxAge : this.retryAge;
    if (!refresh && old && old.print === print && this.now() - old.at < age) return old.result;

    const save = result => {
      this.entries.set(agent, { result, print, at: this.now() });
      return result;
    };
    const pending = lookup(cli, this).then(
      found => save({ agent, status: 'ok', ...found }),
      () => save({ agent, status: 'error', models: old?.result.models || [],
        defaultEfforts: old?.result.defaultEfforts || [] }));
    this.entries.set(agent, { ...old, pending });
    return pending;
  }

  shutdown() {
    this.closing = true;
    for (const finish of [...this.active]) finish(new Error('Server is closing'));
  }

  // Claude runs the haiku alias on Sonnet in plan mode (readonly); the full ID is honored.
  resolveModel(agent, model, permissionMode) {
    if (agent !== 'Claude' || model !== 'haiku' || permissionMode !== 'readonly') return model;
    const full = this.entries.get(agent)?.result?.models.find(m => m.value === model)?.detail;
    return isSafeModelId(full) ? full : model;
  }

  checkEffort(agent, effort, model = '') {
    const clean = String(effort || '').trim().toLowerCase();
    if (!clean) return '';
    const list = this.entries.get(agent)?.result;
    // Without a current list (server just restarted, lookup failed) the CLI is the judge.
    const known = list?.status === 'ok' ? list.models : null;
    const allowed = known && (findModel(known, model)?.efforts ||
      [...known.flatMap(m => m.efforts), ...(model ? [] : list.defaultEfforts)]);
    if (!EFFORT.test(clean) || (allowed && !allowed.includes(clean))) {
      throw Object.assign(new Error(`${model || agent}에서 지원하지 않는 추론 레벨입니다: ${clean.slice(0, 40)}`), { statusCode: 400 });
    }
    return clean;
  }
}

export const modelCatalog = new ModelCatalog();
