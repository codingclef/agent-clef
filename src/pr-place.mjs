// Where the branch of a pull request is checked out on this Mac, and a folder for it where it is not.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const REMOTES_MS = 60 * 1000;
const FETCH_MS = 60 * 1000;
const CHECKOUT_MS = 10 * 60 * 1000;
const slug = (name) => name.replace(/[^\p{L}\p{N}._-]/gu, '_');

function git(cwd, args, timeout = 10_000) {
  return new Promise((resolve, reject) => {
    // SIGTERM lets git remove what it was making.
    const child = execFile('git', args, { cwd, timeout, killSignal: args[0] === 'worktree' ? 'SIGTERM' : 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
    (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)));
    child.stdin?.end();
  });
}

/** The checkout a folder is in: { root, dir, common, branch }, read without starting git. Null outside of one. */
export function checkoutOf(cwd) {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  for (let root = cwd; ; root = path.dirname(root)) {
    try {
      const entry = path.join(root, '.git');
      let dir = entry;
      if (!fs.statSync(entry).isDirectory()) dir = path.resolve(root, fs.readFileSync(entry, 'utf8').match(/^gitdir:\s*(.+)/m)[1].trim());
      const head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
      let common = dir;
      try { common = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim()); } catch { /* not a worktree */ }
      return { root, common: fs.realpathSync(common), dir, branch: head.startsWith('ref: refs/heads/') ? head.slice(16) : '' };
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return null;
    }
    if (root === path.dirname(root)) return null;
  }
}

/** "owner/name" that a remote leads to on `host`, or ''. An SSH alias from ~/.ssh/config has no dot in it. */
export function repoOfRemote(url, host) {
  const found = String(url).trim().match(/^(?:(https?|ssh|git):\/\/)?(?:[^@/\s]+@)?([^:/\s]+)(?::\d+(?=\/))?[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  if (!found) return '';
  const [, scheme, name, repo] = found;
  const alias = !/^https?$/i.test(scheme || '') && !name.includes('.');
  return name.toLowerCase() === host.toLowerCase() || name.toLowerCase() === `ssh.${host}`.toLowerCase() || alias ? repo.toLowerCase() : '';
}

export class PrPlaces {
  constructor({ run = git, now = Date.now, base = path.join(os.homedir(), '.agentclef', 'worktrees') } = {}) {
    Object.assign(this, { run, now, base });
    this.remotes = new Map(); // common git folder -> { at, list: Promise<[{ name, url }]> }
    this.tracked = new Map(); // the same -> { at, list: Promise<Map<'<branch>.remote' or '<branch>.merge', value>> }
    this.making = new Set();
  }

  remotesOf({ root, common }) {
    const known = this.remotes.get(common);
    if (known && this.now() - known.at < REMOTES_MS) return known.list;
    const list = this.run(root, ['remote', '-v']).then((out) => [...out.matchAll(/^(\S+)\t(.+) \(fetch\)/gm)].map(([, name, url]) => ({ name, url })), () => []);
    this.remotes.set(common, { at: this.now(), list });
    return list;
  }

  /** The remote of this checkout that is the repository the pull request comes from, or undefined. */
  async remoteFor(place, head, url) {
    const { hostname } = new URL(url);
    return (await this.remotesOf(place)).find((remote) => head.repo && repoOfRemote(remote.url, hostname) === head.repo.toLowerCase());
  }

  tracksOf({ root, common }) {
    const known = this.tracked.get(common);
    if (known && this.now() - known.at < REMOTES_MS) return known.list;
    const list = this.run(root, ['config', '-z', '--get-regexp', '^branch\\..*\\.(remote|merge)$'])
      .then((out) => new Map(out.split('\0').filter(Boolean).map((row) => [row.slice(7, row.indexOf('\n')), row.slice(row.indexOf('\n') + 1)])), () => new Map());
    this.tracked.set(common, { at: this.now(), list });
    return list;
  }

  /** Is this checkout on that very branch? The same name can be the branch of another remote, or of somebody else's URL. */
  async isOn(place, head, url) {
    if (!head.branch || place?.branch !== head.branch) return false;
    if (!await this.remoteFor(place, head, url)) return false;
    const remotes = await this.remotesOf(place);
    const tracks = await this.tracksOf(place);
    const from = tracks.get(`${head.branch}.remote`);
    const source = remotes.find((remote) => remote.name === from)?.url || from; // git also takes a URL there
    return !from || repoOfRemote(source, new URL(url).hostname) === head.repo.toLowerCase() || tracks.get(`${head.branch}.merge`) !== `refs/heads/${head.branch}`;
  }

  /** The tasks whose folder is on the branch of the pull request right now. `places` saves reading a folder again. */
  async tasksOn(tasks, head, url, places = new Map()) {
    for (const { cwd } of tasks) if (cwd && !places.has(cwd)) places.set(cwd, checkoutOf(cwd));
    const found = [];
    for (const task of tasks) {
      if (await this.isOn(places.get(task.cwd), head, url)) found.push(task);
    }
    return found;
  }

  /**
   * Where a new session would work: { folder, same } that already is on the branch and whether it has the commit of
   * the pull request, or { clone, remote, target } to make the worktree `target` from. Null without any clone of the repository among the folders of the tasks.
   */
  async folderFor(tasks, head, url) {
    let clone = null;
    const looked = new Set();
    for (const cwd of new Set(tasks.map((task) => task.cwd))) {
      const place = checkoutOf(cwd);
      if (!place || looked.has(place.common)) continue;
      looked.add(place.common);
      const remote = await this.remoteFor(place, head, url);
      if (!remote) continue;
      const folder = await this.worktreeOn(place.root, head.branch);
      if (folder && await this.isOn(checkoutOf(folder), head, url)) {
        return { folder, same: (await this.run(folder, ['rev-parse', 'HEAD'])).trim() === head.oid };
      }
      clone ||= { clone: place.root, remote: remote.name, target: this.targetOf(place.root, head.branch) };
    }
    return clone;
  }

  targetOf(clone, branch) { return path.join(this.base, slug(path.basename(clone)), slug(branch)); }

  /** A folder that git was still filling when it was stopped lacks files, so it is none. `unfinished` asks for just those. */
  async worktreeOn(root, branch, unfinished = false) {
    const list = await this.run(root, ['worktree', 'list', '--porcelain', '-z']);
    for (const entry of list.split('\0\0')) {
      const rows = entry.split('\0').filter(Boolean);
      const folder = rows[0]?.replace(/^worktree /, '');
      if (rows.includes(`branch refs/heads/${branch}`) && !rows.some((row) => row.startsWith('prunable')) && fs.existsSync(folder)
        && rows.includes('locked initializing') === unfinished) return folder;
    }
    return null;
  }

  /** A new worktree with exactly the commit that the pull request has on GitHub. It never moves work aside. */
  async createWorktree({ clone, remote }, head) {
    const refuse = (message) => Object.assign(new Error(message), { statusCode: 409, code: 'pr_folder' });
    const { branch, oid } = head;
    const here = (...args) => this.run(clone, args);
    await here('check-ref-format', `refs/heads/${branch}`).catch(() => { throw refuse('이 브랜치 이름으로는 폴더를 만들 수 없습니다.'); });
    const tracking = `refs/remotes/${remote}/${branch}`;
    try {
      await this.run(clone, ['fetch', '--no-tags', remote, `+refs/heads/${branch}:${tracking}`], FETCH_MS);
    } catch {
      throw refuse('GitHub에서 이 브랜치를 받지 못했습니다. 터미널에서 git fetch가 되는지 확인해 주세요.');
    }
    const commit = async (ref) => (await here('rev-parse', '--verify', '-q', `${ref}^{commit}`).catch(() => '')).trim();
    if (await commit(tracking) !== oid) throw refuse('PR에 새 커밋이 있습니다. ‘지금 확인’을 누른 뒤 다시 보내 주세요.');
    const local = await commit(`refs/heads/${branch}`);
    // Commits that are only here would be missing on GitHub, or the other way round.
    if (local && local !== oid && !await here('merge-base', '--is-ancestor', local, oid).then(() => true, () => false)) {
      throw refuse('이 Mac의 같은 이름 브랜치에 GitHub에 없는 커밋이 있어 시작하지 않았습니다.');
    }
    const drop = (dir) => here('worktree', 'remove', '--force', '--force', dir).catch(() => {});
    const half = await this.worktreeOn(clone, branch, true);
    // One of ours that nobody can be making any more, here or in another process. No session has ever been in it.
    if (half?.startsWith(fs.realpathSync(path.dirname(this.base)) + path.sep)) {
      let since = Date.now();
      try { since = fs.statSync(path.join(checkoutOf(half).dir, 'locked')).mtimeMs; } catch { /* it has just been finished */ }
      if (this.making.has(half) || Date.now() - since < CHECKOUT_MS) throw refuse('이 브랜치의 폴더를 만드는 작업이 아직 끝나지 않았거나 중간에 멈췄습니다. 10분쯤 뒤에 다시 시도해 주세요.');
      await drop(half);
    }
    let folder = this.targetOf(clone, branch);
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    folder = path.join(fs.realpathSync(path.dirname(folder)), path.basename(folder));
    if (fs.existsSync(folder)) folder += `-${this.now().toString(36)}`;
    this.making.add(folder);
    try {
      if (local) {
        await this.run(clone, ['worktree', 'add', folder, branch], CHECKOUT_MS);
        if (local !== oid) await this.run(folder, ['merge', '--ff-only', oid], FETCH_MS);
      } else await this.run(clone, ['worktree', 'add', '--track', '-b', branch, folder, `${remote}/${branch}`], CHECKOUT_MS);
    } catch (err) {
      if (await this.worktreeOn(clone, branch, true).catch(() => null) === folder) await drop(folder);
      throw refuse(`Git worktree 생성 실패: ${String(err.stderr || err.message).trim()}`);
    } finally {
      this.making.delete(folder);
    }
    if ((await this.run(folder, ['rev-parse', 'HEAD'])).trim() !== oid) throw refuse('받은 커밋이 PR과 달라 시작하지 않았습니다.');
    return folder;
  }
}
