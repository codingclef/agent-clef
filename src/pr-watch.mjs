// Watches the pull requests the gh login has opened. It only reads from GitHub. It is off until the user
// turns it on, and no title or comment is written to disk: the file keeps what was seen and notified.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { changesSince, gapsOf, itemsOf, judge, PR_QUERY } from './pr-status.mjs';
import { ownFile } from './schedule-store.mjs';
import { loadStore, updateSettings } from './store.mjs';

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/pr-watch.json');
const MINUTE = 60_000;
export const PR_INTERVAL_MS = 5 * MINUTE;
const RULE_TTL_MS = 60 * MINUTE;
const MAX_PAGES = 8;

const settingsOf = (settings) => {
  const { enabled, approvals } = settings?.prWatch || {};
  return { enabled: enabled === true, approvals: Number.isInteger(approvals) && approvals >= 0 && approvals <= 4 ? approvals : 2 };
};

function runGh(args, signal) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, {
      timeout: MINUTE, maxBuffer: 32 * 1024 * 1024, signal,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // gh's own words may quote private names, so only the kind of failure goes on.
      const login = err.code === 4 || /gh auth login|HTTP 401|Bad credentials/i.test(stderr);
      // With errors for a part of the answer, gh fails and still prints the rest.
      reject(Object.assign(new Error('gh failed'), { kind: err.code === 'ENOENT' ? 'missing' : login ? 'login' : 'failed', stdout }));
    });
  });
}

export class PrWatch {
  constructor({ gh = runGh, file = FILE, notify = () => {}, change = () => {}, checked = () => {}, mayAct = () => true, now = Date.now,
    load = loadStore, save = updateSettings } = {}) {
    Object.assign(this, { gh, file, notify, change, checked, mayAct, now, load, save });
    this.prs = [];
    this.checkedAt = 0;
    this.error = null; // missing | login | failed | partial | locked | storage
    this.release = null; // of the lock that makes this server the one that watches this folder
    this.abort = new AbortController();
    this.stopped = false;
    this.busy = null;
    this.generation = 0;
    this.rules = new Map(); // "owner/repo branch" -> { count, at }
    this.nodes = [];
    this.items = new Map(); // url -> what a session can be asked to work on, in full
    this.unsure = new Set(); // URLs of which the last answer left something out
    this.me = '';
  }

  /** Whether this server is the one that watches this folder, and the user has it on. */
  active() {
    try { return Boolean(this.release) && !this.stopped && this.mayAct() && this.settings().enabled; } catch { return false; }
  }

  /** Everything about one pull request that a message to a session needs, or null. */
  details(url) {
    const node = this.nodes.find((item) => item.url === url);
    const pr = this.prs.find((item) => item.url === url);
    return node && pr ? { pr, items: this.items.get(url) || [], partial: this.unsure.has(url),
      head: { repo: node.headRepository?.nameWithOwner || '', branch: node.headRefName, oid: node.headRefOid } } : null;
  }

  settings() {
    return settingsOf(this.load().settings);
  }

  view() {
    let settings;
    try { settings = this.settings(); } catch { return { enabled: false, approvals: 2, items: [], checkedAt: 0, error: 'storage' }; }
    return {
      ...settings, interval: PR_INTERVAL_MS, items: settings.enabled ? this.prs : [], checkedAt: this.checkedAt,
      error: settings.enabled ? this.error : null, checking: Boolean(this.busy),
    };
  }

  start() {
    this.timer = setInterval(() => this.check(), PR_INTERVAL_MS);
    this.timer.unref();
    return this.check();
  }

  /** Ends what is under way, so that nothing is saved or notified after it and the server can exit. With
   * `keepLock`, free() has to follow: runs that end now still settle what was sent about a pull request. */
  stop({ keepLock = false } = {}) {
    this.stopped = true;
    this.generation++;
    clearInterval(this.timer);
    this.abort.abort();
    if (!keepLock) this.free();
  }

  free() {
    this.release?.();
    this.release = null;
  }

  /** Two servers on one data folder would both notify, and overwrite each other's record. */
  owns() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.release ||= ownFile(`${this.file}.lock`);
    return Boolean(this.release);
  }

  /** What was seen and notified. A file that cannot be read is left alone; a damaged one is kept aside. */
  read() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return { seen: {}, known: null };
      throw err;
    }
    try {
      const { seen = {}, known = null } = JSON.parse(raw);
      const object = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
      if (!object(seen) || !(known === null || object(known))) throw new Error('unexpected shape');
      return { seen, known };
    } catch {
      fs.renameSync(this.file, `${this.file}.corrupt-${this.now()}`);
      return { seen: {}, known: null };
    }
  }

  write(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  configure({ enabled, approvals }) {
    const before = this.settings();
    const next = settingsOf({ prWatch: {
      enabled: enabled === undefined ? before.enabled : enabled === true,
      approvals: approvals === undefined ? before.approvals : Number(approvals),
    } });
    this.save({ prWatch: next });
    if (next.enabled !== before.enabled) {
      this.generation++;
      Object.assign(this, { prs: [], nodes: [], items: new Map(), unsure: new Set(), checkedAt: 0, error: null, busy: null });
      // What changed while it was off is not news: the next check only takes note.
      if (next.enabled) this.write({ ...this.read(), known: null });
    } else if (next.approvals !== before.approvals && this.nodes.length) {
      this.apply(this.nodes);
    }
    this.change();
    if (next.enabled && !before.enabled) this.check();
    return next;
  }

  /** Marks what the card shows as read. `latest` is the newest comment it showed, so a later one stays new. */
  see(url, latest) {
    const pr = this.prs.find((item) => item.url === url);
    if (!pr) return false;
    const data = this.read();
    const at = Math.max(data.seen[url]?.at || 0, Math.min(Number(latest) || 0, pr.latest));
    data.seen[url] = { at, ready: pr.ready };
    this.write(data);
    this.apply(this.nodes);
    this.change();
    return true;
  }

  /** Asks GitHub now. Calls while one is under way share it. */
  check() {
    let enabled;
    try { enabled = this.settings().enabled; } catch { return Promise.resolve(); }
    if (!enabled || this.stopped || !this.mayAct()) return Promise.resolve();
    if (this.busy) return this.busy;
    try {
      if (!this.owns()) {
        this.error = 'locked';
        this.change();
        return Promise.resolve();
      }
    } catch {
      this.error = 'storage';
      this.change();
      return Promise.resolve();
    }
    const generation = this.generation;
    const work = this.collect().then(async ({ nodes, me, complete, unsure }) => {
      await this.readRules(nodes);
      if (generation !== this.generation) return;
      this.me = me;
      this.unsure = unsure;
      this.apply(nodes, { announce: true, complete, unsure });
      Object.assign(this, { nodes, error: complete === null ? 'partial' : null, checkedAt: this.now() });
      if (complete) this.checked(new Set(nodes.map((node) => node.url)), me);
    }).catch((err) => {
      if (generation === this.generation) this.error = err.kind || 'storage'; // the last list stays
    }).finally(() => {
      if (this.busy === work) this.busy = null;
      this.change();
    });
    this.busy = work;
    this.change();
    return work;
  }

  async collect() {
    const nodes = [];
    let cursor = null;
    let me = '';
    let partial = false;
    const unsure = new Set(); // pull requests of which GitHub left something out
    for (let page = 0; page < MAX_PAGES; page++) {
      const args = ['api', 'graphql', '-f', `query=${PR_QUERY}`];
      if (cursor) args.push('-f', `cursor=${cursor}`);
      let out;
      let failed = false;
      try {
        out = await this.gh(args, this.abort.signal);
      } catch (err) {
        if (err.kind !== 'failed' || !err.stdout) throw err;
        out = err.stdout;
        failed = partial = true;
      }
      let found;
      try {
        const { data: { viewer }, errors = [] } = JSON.parse(out);
        found = viewer.pullRequests;
        me = viewer.login;
        if (failed) {
          // An error names what it took: viewer, pullRequests, nodes, then which one. Else any of the page.
          const hit = errors.map((error) => (error.path?.[2] === 'nodes' ? error.path[3] : undefined));
          const all = !hit.length || hit.some((index) => !Number.isInteger(index));
          found.nodes.forEach((node, index) => { if (node && (all || hit.includes(index))) unsure.add(node.url); });
        }
        nodes.push(...found.nodes.filter(Boolean));
      } catch {
        throw Object.assign(new Error('unexpected answer'), { kind: 'failed' });
      }
      // `complete` is null when GitHub left a part out: nothing may be taken as gone then.
      cursor = found.pageInfo.endCursor;
      if (!found.pageInfo.hasNextPage) return { nodes, me, complete: partial ? null : true, unsure };
    }
    return { nodes, me, complete: partial ? null : false, unsure };
  }

  /** Rulesets are not part of refUpdateRule. A repository that does not show them counts as having none. */
  async readRules(nodes) {
    for (const node of nodes) {
      const repo = node.repository?.nameWithOwner;
      const key = `${repo} ${node.baseRefName}`;
      if (!repo || this.stopped || this.now() - (this.rules.get(key)?.at ?? -Infinity) < RULE_TTL_MS) continue;
      let count = this.rules.get(key)?.count ?? null; // a failed request keeps what was known
      try {
        const args = ['api', `repos/${repo}/rules/branches/${encodeURIComponent(node.baseRefName)}`];
        const asked = JSON.parse(await this.gh(args, this.abort.signal)).filter((r) => r.type === 'pull_request')
          .map((r) => r.parameters?.required_approving_review_count || 0);
        count = asked.length ? Math.max(...asked) : null;
      } catch { /* asked again in an hour */ }
      this.rules.set(key, { count, at: this.now() });
    }
  }

  apply(nodes, { announce = false, complete = false, unsure = new Set() } = {}) {
    const data = this.read();
    const { approvals } = this.settings();
    const known = { ...(data.known || {}) };
    const events = [];
    const items = new Map();
    this.prs = nodes.map((node) => {
      const seen = data.seen[node.url];
      const found = itemsOf(node, { me: this.me, seen: seen?.at || 0 });
      // GitHub also has no answer about a merge or about checks for a moment. What was known stays until it has.
      const gaps = gapsOf(node).filter((gap) => this.unsure.has(node.url) || gap === 'merge');
      const kept = (this.items.get(node.url) || []).filter((item) => gaps.includes(item.from) && !found.some(({ id }) => id === item.id)
        && (item.kind === 'comment' || item.id.includes(`:${node.headRefOid}`)));
      items.set(node.url, [...kept, ...found]);
      const pr = judge(node, {
        me: this.me, fallback: approvals, seen: seen?.at || 0, before: known[node.url],
        rule: this.rules.get(`${node.repository?.nameWithOwner} ${node.baseRefName}`)?.count ?? null,
      });
      pr.unread = pr.newCount > 0 || (pr.ready && !seen?.ready);
      if (announce) {
        const before = known[node.url];
        const gappy = unsure.has(node.url);
        const next = changesSince(pr, before, gappy ? node : null);
        // The first check after turning it on only takes note. Where that one had gaps, so does the
        // first whole answer.
        const noting = !data.known || (before?.gaps && !gappy);
        if (gappy && (!data.known || before?.gaps)) next.record.gaps = true;
        known[node.url] = next.record;
        if (!noting && next.events.length) events.push({ pr, events: next.events });
      }
      return pr;
    });
    this.items = items;
    if (!announce) return;
    const open = new Set(nodes.map((node) => node.url));
    const seen = { ...data.seen };
    for (const [url, mark] of Object.entries(seen)) {
      // "Ready" was read once. If it is lost and comes back, it is news again.
      const pr = this.prs.find((item) => item.url === url);
      if (pr && !unsure.has(url) && !pr.ready && mark.ready) seen[url] = { ...mark, ready: false };
    }
    // Pages move while they are read, so one miss does not mean that it was merged or closed.
    if (complete) {
      for (const url of new Set([...Object.keys(known), ...Object.keys(seen)])) {
        if (open.has(url)) continue;
        if (known[url] && !known[url].missed) known[url] = { ...known[url], missed: true };
        else {
          delete known[url];
          delete seen[url];
        }
      }
    }
    // Saved first: a notification that cannot be remembered would repeat at every check.
    this.write({ seen, known });
    for (const event of events) this.notify(event);
  }
}
