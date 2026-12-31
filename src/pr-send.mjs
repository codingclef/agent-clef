// What of a pull request was handed to a session, and what waits to be. It never talks to a CLI itself: the
// server sends, with every check of a follow-up. Only the server that watches the pull requests writes here.
//
// A delivery is `waiting`, then `sending` from right before the CLI gets it until it has it, and gone once it
// is sent. One left in `sending` by a crash may have arrived: it is looked up in the transcript, and only the
// user can send it again. `failed` and `unsure` wait for the user.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readConversation } from './adapters/index.mjs';
import { currentIds, stripClefTags } from './adapters/utils.mjs';
import { HANDOFF_PROMPT_CHARS } from './handoff.mjs';
import { buildPrMessage } from './pr-message.mjs';
import { checkoutOf } from './pr-place.mjs';

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/pr-send.json');
const RETRY_MS = 10 * 1000; // between two full checks of a session that seems to be free
const LOCK_MS = 60 * 1000; // Codex lets go of a conversation a moment after its turn
const MISSED_MS = 4 * 60 * 1000; // two checks right after each other are no second look
const LATE_MS = 1000; // a CLI may write its transcript a moment after the end of a run
const DOUBT_MS = 2 * 60 * 1000; // a CLI that outlived the server may still write its transcript

const refuse = (message, code, statusCode = 409) => Object.assign(new Error(message), { statusCode, code });
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const countsOf = (items) => ({
  comments: items.filter((item) => item.kind === 'comment').length,
  conflict: items.some((item) => item.kind === 'conflict'),
  failed: items.filter((item) => item.kind === 'check').length,
});

/** Whether a message can go to this session at all. Sessions of the Antigravity app can only be read. */
export const canReceive = (task) => (task.agent === 'Codex' || task.agent === 'Claude' || task.source === 'agy')
  && !task.id.startsWith('new:') && !task.archived && !task.recoveryOnly && !task.sourceDeleted && !task.missingCwd;
// A side chat or a scheduled run is on the branch, but nobody gave it the pull request.
const mayOwn = (task) => canReceive(task) && !task.parentId && !task.scheduleRunId;
const isApp = (task) => task.agent === 'Gemini' && task.source !== 'agy' && !task.archived && !task.sourceDeleted;

/** How often the user said this in the conversation. Transcripts differ in white space only. */
export function timesSaid(turns, prompt) {
  const flat = (text) => stripClefTags(text).replace(/\s+/g, '');
  const wanted = flat(prompt);
  return wanted ? turns.filter((turn) => turn.role === 'user' && flat(turn.text).includes(wanted)).length : 0;
}

/** The same for the transcript of a session. Throws when it cannot be read. */
export async function saidInTranscript(task, prompt) {
  // The card of a session that has just started has none. That says nothing about what the session got.
  if (!task[Symbol.for('clef.transcript')]) throw new Error('no transcript yet');
  // Without its run, whose prompt would stand in for a transcript that has no turns yet.
  const { turns, failed } = await readConversation({ ...task, liveRun: null }, { all: true });
  if (failed) throw new Error(failed.reason || 'unreadable');
  return timesSaid(turns, prompt);
}

export class PrSend {
  /**
   * `probe(out, manual)` says whether the session can take a message now: { wait } or { fail } name what is in the
   * way. `recheck(out, manual)` is the part of it that needs no waiting. `deliver(out, { take })` sends to a session and
   * `launch(out, { place, head, take, bound })` to a new one. Both call `take()` right before the CLI gets the message, and what that
   * returns with whether it did. `timesSaid(task, prompt)` counts it in the transcript and
   * throws when that cannot be read. `refresh()` brings `tasks()` up to date.
   */
  constructor({ watch, places, tasks, probe, recheck, deliver, launch, check, stateOf, timesSaid, refresh = async () => {}, closing = () => false,
    change = () => {}, file = FILE, now = Date.now }) {
    Object.assign(this, { watch, places, tasks, probe, recheck, deliver, launch, check, stateOf, timesSaid, refresh, closing, change, file, now });
    this.data = null; // url -> { sent, taskId, last, out, missed }; what is in memory counts once it was read
    this.unsaved = false;
    this.found = new Map(); // url -> { ids, app }: whose folder is on the branch now
    this.trying = new Set();
    this.next = new Map(); // delivery ID -> when to look at its session again
    this.locked = new Map(); // delivery ID -> since when Codex keeps the conversation
    this.doubts = new Map(); // delivery ID -> until when its transcript is looked at
    this.looking = new Map(); // delivery ID -> the look that is under way
    this.shown = new Map(); // url -> the comments the last window had, which may be closed on GitHub by now
  }

  /** Reads the file once this server owns it. False while it does not, or while it cannot be read. */
  ready() {
    if (!this.watch.active()) return false;
    if (this.data) return true;
    let raw = '{}';
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') return false;
    }
    let data;
    try {
      data = JSON.parse(raw).prs ?? {};
      if (!isObject(data) || !Object.values(data).every((rec) => isObject(rec) && Array.isArray(rec.sent ?? [])
        && (!rec.out || (rec.out.id && isObject(rec.out.counts) && Array.isArray(rec.out.items))))) throw new Error('unexpected shape');
    } catch {
      try { fs.renameSync(this.file, `${this.file}.corrupt-${this.now()}`); } catch { return false; }
      data = {};
    }
    for (const { out } of Object.values(data)) {
      if (out?.state === 'sending') {
        out.state = 'unsure';
        this.doubts.set(out.id, this.now() + DOUBT_MS);
      } else if (out?.state === 'waiting' && out.start) Object.assign(out, { state: 'failed', code: 'restart', error: '' }); // nobody waits for it any more
    }
    this.data = data;
    this.trySave();
    return true;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ prs: this.data }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.unsaved = false;
  }

  trySave() {
    try { this.save(); } catch (err) {
      this.unsaved = true; // tried again at every tick
      console.error(`[pr-send] ${err.message}`);
    }
  }

  /** For what the user asked for: when it cannot be written, it did not happen. */
  saveOr(undo) {
    try { this.save(); } catch (err) {
      undo();
      throw err;
    }
  }

  rec(url) {
    const known = Object.hasOwn(this.data, url) ? this.data[url] : {};
    return { sent: [], ...known };
  }

  put(url, patch) {
    this.data[url] = { ...this.rec(url), ...patch };
    return this.data[url];
  }

  outOf(url) { return this.data?.[url]?.out || null; }

  /** The session has a new ID when it went on elsewhere under one. */
  taskOf(id, tasks = this.tasks()) {
    if (!id) return undefined;
    const current = currentIds(tasks)(id);
    return tasks.find((task) => task.id === current);
  }

  unsent(url) {
    const sent = new Set(this.rec(url).sent);
    return (this.watch.details(url)?.items || []).filter((item) => !sent.has(item.id));
  }

  /** Whose folder is on which branch. Remembered, because every update of the page shows it. */
  async locate() {
    if (!this.ready() || this.locating) return;
    this.locating = true;
    try {
      const tasks = this.tasks();
      const found = new Map();
      const places = new Map();
      for (const { url } of this.watch.prs) {
        if (!this.unsent(url).length) continue;
        const { head } = this.watch.details(url);
        const on = await this.places.tasksOn(tasks.filter((task) => mayOwn(task) || isApp(task)), head, url, places);
        found.set(url, { ids: on.filter(mayOwn).map((task) => task.id), app: on.some(isApp) });
      }
      const changed = JSON.stringify([...found]) !== JSON.stringify([...this.found]);
      this.found = found;
      if (changed) this.change();
    } finally {
      this.locating = false;
    }
  }

  /**
   * The session the user picked although its folder is elsewhere. Else the one on the branch: the last one, or the only
   * one. Else, with nobody on the branch, the last one.
   */
  ownerOf(url) {
    const ids = this.found.get(url)?.ids || [];
    const chosen = this.taskOf(this.rec(url).taskId);
    if (chosen && canReceive(chosen) && (this.rec(url).picked || !ids.length || ids.includes(chosen.id))) return chosen.id;
    return ids.length === 1 ? ids[0] : undefined;
  }

  /** What the card says about sending: { state, counts, to, ... } or null when there is nothing to say. */
  view(url) {
    if (!this.data || !this.watch.active()) return null;
    const rec = this.rec(url);
    const named = (id, fallback) => {
      const task = this.taskOf(id);
      return task ? { id: task.id, agent: task.agent, title: task.title } : fallback ? { ...fallback, id: null } : null;
    };
    if (rec.out) {
      const { id, state, code, error, counts, taskId, to } = rec.out;
      return { id, state, code: code || '', error: error || '', counts, to: named(taskId, to), start: Boolean(rec.out.start) };
    }
    const items = this.unsent(url);
    if (!items.length) return rec.last ? { state: 'sent', counts: rec.last.counts, at: rec.last.at, to: named(rec.last.taskId, rec.last.to) } : null;
    const owner = this.ownerOf(url);
    const { ids, app } = this.found.get(url) || {};
    return { state: 'ready', counts: countsOf(items), since: Boolean(rec.last), to: named(owner),
      hold: owner ? '' : !ids ? 'looking' : ids.length ? 'many' : app ? 'app' : 'none', sessions: ids?.length || 0 };
  }

  demand(url) {
    if (!this.ready()) throw refuse('이 서버는 PR을 감시하고 있지 않아 보낼 수 없습니다.', 'pr_off');
    const details = this.watch.details(url);
    if (!details) throw refuse('PR을 찾을 수 없습니다. 다시 확인해 주세요.', 'pr_changed', 404);
    return details;
  }

  /** What the window shows before anything is sent. A delivery that did not go keeps its text and its session. */
  async preview(url, lang) {
    const { pr, items, head, partial } = this.demand(url);
    const { out } = this.rec(url);
    if (out?.state === 'waiting' || out?.state === 'sending') throw refuse('이미 보내고 있습니다.', 'pr_changed');
    const fresh = this.unsent(url);
    if (!out && !fresh.length) throw refuse('새로 보낼 것이 없습니다.', 'pr_changed');
    const known = this.tasks();
    const on = await this.places.tasksOn(known.filter((task) => mayOwn(task) || isApp(task)), head, url);
    const place = await this.places.folderFor(known, head, url).catch(() => null);
    this.found.set(url, { ids: on.filter(mayOwn).map((task) => task.id), app: on.some(isApp) });
    const chosen = this.taskOf(out ? out.taskId : this.rec(url).taskId);
    const listed = on.map((task) => ({ id: task.id, why: 'branch', state: mayOwn(task) ? this.stateOf(task) : 'app', branch: head.branch }));
    if (chosen && canReceive(chosen) && !on.includes(chosen)) listed.unshift({ id: chosen.id, why: 'moved', state: this.stateOf(chosen), branch: checkoutOf(chosen.cwd)?.branch || '' });
    const message = out
      ? { text: out.prompt, tasks: buildPrMessage({ pr, head, lang, items: items.filter((item) => out.items.includes(item.id)) }).tasks, ids: out.items, quoted: out.counts.comments > 0 || out.counts.failed > 0, hidden: 0, rest: 0 }
      : buildPrMessage({ pr, head, items: fresh, lang });
    this.shown.set(url, new Map(items.filter((item) => item.kind === 'comment').map((item) => [item.id, item])));
    return {
      ...message, partial, newer: out ? fresh.filter((item) => !out.items.includes(item.id)).length : 0, replaces: out?.id || null,
      counts: out ? out.counts : countsOf(items.filter((item) => message.ids.includes(item.id))),
      sessions: listed, to: (out?.start ? null : out && chosen && canReceive(chosen) ? chosen.id : this.ownerOf(url)) || null,
      start: Boolean(out?.start), agent: out?.start?.agent || null,
      folder: place?.folder || place?.target || null, fresh: Boolean(place?.target), same: place?.same !== false,
    };
  }

  /** Keeps what the user approved and sends it as soon as the session can take it. */
  async submit({ url, items, prompt, taskId, branch, start, replaces = null, ...options }) {
    this.demand(url);
    const text = String(prompt ?? '').trim();
    if (text.length > HANDOFF_PROMPT_CHARS) throw refuse('보낼 내용이 너무 깁니다. 내용을 줄여 주세요.', 'pr_long', 413);
    const task = start ? null : this.taskOf(taskId);
    if (!start && (!task || !canReceive(task))) throw refuse('이 세션에는 보낼 수 없습니다. 다른 세션을 골라 주세요.', 'pr_session');
    if (start && !['Codex', 'Claude', 'Antigravity'].includes(start.agent)) throw refuse('Codex, Claude 또는 Antigravity CLI를 선택해 주세요.', 'pr_session', 400);
    const checked = this.check(task || { agent: start.agent, source: start.agent === 'Antigravity' ? 'agy' : undefined }, { ...options, prompt: text });
    const rec = this.rec(url);
    const old = rec.out;
    if ((old?.id ?? null) !== replaces || (old && !['failed', 'unsure'].includes(old.state))) throw refuse('보내기 상태가 바뀌었습니다. 다시 확인해 주세요.', 'pr_changed');
    const now = task && (checkoutOf(task.cwd)?.branch || '');
    // `branch` is the one the window showed for this session.
    if (task && branch !== undefined && branch !== now) throw refuse('작업 폴더의 브랜치가 바뀌었습니다. 창을 다시 열어 확인해 주세요.', 'pr_changed');
    // The user read a text about exactly these, and none of them may go twice.
    const open = new Map([...(this.shown.get(url) || []), ...this.unsent(url).map((item) => [item.id, item])]);
    const ids = Array.isArray(items) ? [...new Set(items)] : [];
    if (!ids.length || !ids.every((id) => (open.has(id) || old?.items.includes(id)) && !rec.sent.includes(id))) {
      throw refuse('PR 내용이 바뀌었습니다. 다시 확인해 주세요.', 'pr_changed');
    }
    const out = {
      id: crypto.randomBytes(6).toString('hex'), at: this.now(), state: 'waiting', items: ids, prompt: text,
      counts: ids.every((id) => open.has(id)) ? countsOf(ids.map((id) => open.get(id))) : old.counts,
      permissionMode: checked.permissionMode, model: checked.model, reasoningEffort: checked.reasoningEffort,
      ...(start ? { start: { agent: start.agent }, to: { agent: start.agent === 'Antigravity' ? 'Gemini' : start.agent, title: this.watch.details(url).pr.title } }
        : { taskId: task.id, branch: now, picked: !(this.found.get(url)?.ids || []).includes(task.id), to: { agent: task.agent, title: task.title } }),
    };
    const before = this.data[url];
    this.put(url, { out, me: this.watch.me });
    this.saveOr(() => { if (before) this.data[url] = before; else delete this.data[url]; });
    this.change();
    return { run: await this.attempt(url, true) };
  }

  /** `id` is the delivery the page showed, so that a late click cannot touch another one. */
  current(url, id, states) {
    this.demand(url);
    const out = this.outOf(url);
    if (!out || out.id !== id || !states.includes(out.state)) throw refuse('보내기 상태가 바뀌었습니다. 다시 확인해 주세요.', 'pr_changed');
    return out;
  }

  cancel(url, id) {
    this.current(url, id, ['waiting', 'failed']);
    const before = this.data[url];
    this.drop(url);
    this.saveOr(() => { this.data[url] = before; });
    this.change();
  }

  drop(url) {
    const { out, ...rec } = this.rec(url);
    this.data[url] = rec;
  }

  async retry(url, id) {
    const out = this.current(url, id, ['failed']);
    if (out.start) throw refuse('받을 세션을 다시 골라 주세요.', 'pr_session');
    const before = { ...out };
    Object.assign(out, { state: 'waiting', code: '', error: '', at: this.now() });
    this.saveOr(() => Object.assign(out, before));
    await this.attempt(url, true);
  }

  /** The user saw in the session that it arrived. */
  arrived(url, id) {
    this.settled(url, this.current(url, id, ['unsure']));
  }

  settled(url, out) {
    const rec = this.rec(url);
    this.doubts.delete(out.id);
    this.put(url, { sent: [...new Set([...rec.sent, ...out.items])], taskId: out.taskId || rec.taskId, picked: Boolean(out.picked),
      last: { at: out.sentAt || this.now(), taskId: out.taskId, to: out.to, counts: out.counts } });
    this.drop(url);
    this.trySave();
    this.change();
  }

  set(out, patch) {
    if (Object.entries(patch).every(([key, value]) => out[key] === value)) return;
    Object.assign(out, patch);
    this.trySave();
    this.change();
  }

  fail(out, code, error = '') {
    this.doubts.delete(out.id);
    this.set(out, { state: 'failed', code, error });
  }

  /** The step after which the message may arrive. It throws when it must not go after all. */
  take(url, out, manual) {
    if (this.closing() || !this.watch.active() || this.outOf(url) !== out || out.state !== 'waiting') throw refuse('취소했습니다.', 'pr_gone');
    const { wait, fail } = out.start ? {} : this.recheck(out, manual);
    if (wait || fail) throw Object.assign(refuse('기다립니다.', 'pr_wait'), { wait, fail });
    Object.assign(out, { state: 'sending', sentAt: this.now(), code: '', error: '' });
    try { this.save(); } catch (err) {
      out.state = 'waiting'; // it cannot be told later that this one went, so it does not go
      throw err;
    }
    let done = false;
    const settle = (delivered, { assumed = false, error = '' } = {}) => {
      if (done) return;
      // Started with it is not read: the transcript or the end of the run tells. Until then a crash leaves a doubt.
      if (delivered && assumed) return this.doubts.set(out.id, Infinity);
      done = true;
      if (delivered) this.settled(url, out);
      else if (this.closing()) this.set(out, { state: 'waiting' });
      else this.fail(out, 'undelivered', error);
    };
    settle.ended = async (run) => {
      if (done) return;
      done = true;
      if (this.outOf(url) !== out) return;
      if (run.status === 'done') return this.settled(url, out);
      try {
        await this.looking.get(out.id)?.catch(() => {});
        for (const wait of [0, LATE_MS]) {
          if (wait) await sleep(wait);
          if (this.closing()) return; // looked up at the next start
          await this.refresh(); // the session may be so new that its transcript is not known yet
          await this.lookUp(url, out);
          if (this.outOf(url) !== out || this.closing()) return;
        }
        // Only a transcript that could be read, before and after, tells that it is not there.
        if (out.said !== null && (!out.taskId || this.taskOf(out.taskId))) return this.fail(out, 'undelivered', run.error || '');
      } catch { /* unreadable */ }
      if (this.outOf(url) !== out || this.closing()) return;
      this.doubts.set(out.id, this.now() + DOUBT_MS);
      this.set(out, { state: 'unsure', code: 'unread' });
    };
    return settle;
  }

  async attempt(url, manual = false) {
    const out = this.outOf(url);
    if (!out || out.state !== 'waiting' || this.trying.has(url)) return null;
    this.trying.add(url);
    this.next.set(out.id, this.now() + RETRY_MS);
    try {
      if (out.start) {
        const { head } = this.demand(url);
        const place = await this.places.folderFor(this.tasks(), head, url);
        if (!place) return this.fail(out, 'folder');
        const run = await this.launch(out, { place, head, take: () => this.take(url, out, manual), bound: (id) => {
          out.taskId = id;
          const rec = this.data[url];
          if (rec?.out !== out && rec?.last && rec.last.at === out.sentAt) Object.assign(rec, { taskId: id, last: { ...rec.last, taskId: id } });
          this.trySave();
          this.change();
        } });
        return run;
      }
      const { wait, fail } = await this.probe(out, manual);
      if (this.outOf(url) !== out) return null;
      if (fail) return this.fail(out, fail);
      if (wait) return this.set(out, { code: wait });
      // The same words may stand there from an earlier time. Null: unreadable, so it can never settle a doubt.
      out.said = await this.timesSaid(this.taskOf(out.taskId), out.prompt).catch(() => null);
      const { status, data } = await this.deliver(out, { take: () => this.take(url, out, manual) });
      if (status === 202 || this.outOf(url) !== out) return null;
      const locked = data.code === 'codex_locked';
      if (locked && !this.locked.has(out.id)) this.locked.set(out.id, this.now());
      if (data.wait || ['external_active', 'handoff_active'].includes(data.code)) this.set(out, { code: data.wait || 'busy' });
      else if (!manual && data.code === 'codex_unchecked') this.set(out, { code: 'unchecked' });
      else if (!manual && locked && this.now() - this.locked.get(out.id) < LOCK_MS) this.set(out, { code: 'busy' });
      else this.fail(out, data.code || 'refused', data.error);
    } catch (err) {
      if (err.code === 'pr_gone' || this.outOf(url) !== out || out.state === 'sending') return null;
      if (err.wait) this.set(out, { code: err.wait });
      else this.fail(out, err.fail || err.code || 'refused', err.fail ? '' : err.message);
    } finally {
      this.trying.delete(url);
      if (this.outOf(url) !== out || out.state !== 'waiting') {
        this.next.delete(out.id);
        this.locked.delete(out.id);
      }
      this.change();
    }
    return null;
  }

  /** Called every few seconds. It costs nothing while nothing waits. */
  tick() {
    if (!this.ready() || this.closing()) return;
    if (this.unsaved) this.trySave();
    for (const [url, { out }] of Object.entries(this.data)) {
      if (!out || this.trying.has(url)) continue;
      if (this.doubts.has(out.id) && !this.looking.has(out.id)) this.lookUp(url, out).catch(() => {});
      if (out.state !== 'waiting' || !this.watch.details(url)) continue;
      const { wait } = this.recheck(out);
      if (wait) this.set(out, { code: wait });
      else if (this.now() >= (this.next.get(out.id) || 0)) this.attempt(url);
    }
  }

  /** Settles a delivery that its session has in the transcript. */
  lookUp(url, out) {
    if (this.now() > this.doubts.get(out.id)) this.doubts.delete(out.id);
    const look = this.find(url, out).finally(() => this.looking.delete(out.id));
    this.looking.set(out.id, look);
    return look;
  }

  async find(url, out) {
    const tasks = this.tasks();
    const some = out.taskId ? [this.taskOf(out.taskId, tasks)].filter(Boolean)
      : tasks.filter((task) => out.folder && task.cwd === out.folder && (task.createdAt || task.updatedAt || 0) >= out.sentAt - 1000);
    for (const task of some) {
      if (out.said === null || await this.timesSaid(task, out.prompt) <= (out.said || 0)) continue;
      if (this.outOf(url) !== out || !['sending', 'unsure'].includes(out.state)) return;
      out.taskId = task.id;
      return this.settled(url, out);
    }
  }

  /** After a whole answer of GitHub for `me`: forgets what is no longer open, at the second time it is not there. */
  checked(open, me) {
    if (!this.ready()) return;
    let changed = false;
    for (const [url, rec] of Object.entries(this.data)) {
      if (rec.me !== me) continue; // another account does not see it
      if (open.has(url) ? !rec.missed : rec.out?.state === 'sending' || this.now() - rec.missed < MISSED_MS) continue;
      changed = true;
      if (open.has(url)) delete rec.missed;
      else if (rec.missed) delete this.data[url];
      else rec.missed = this.now();
    }
    if (changed) this.trySave();
  }

  /** The card of a session that something still waits for has to stay in the list. */
  uses(taskId) {
    return Object.values(this.data || {}).some(({ out }) => out?.taskId === taskId);
  }
}
