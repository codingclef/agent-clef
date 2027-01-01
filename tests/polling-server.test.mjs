import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t, stop) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 폴링-'));
  t.after(async () => {
    await stop();
    // A CLI double of the killed server can still be writing here. Only the asynchronous call waits and tries again.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

async function serve(t, { env = {}, setup = () => {} } = {}) {
  let child;
  const dir = tempDir(t, async () => {
    if (!child || child.exitCode != null || child.signalCode) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'notify.mjs'), `import fs from 'node:fs';
export async function sendMacNotification(n) { fs.appendFileSync(${JSON.stringify(path.join(dir, 'notes.log'))}, n.title + '\\n'); return {}; }`);
  // Notes every poll that starts, and every tick that finds nothing to collect, with the start of the last poll.
  fs.appendFileSync(path.join(dir, 'src', 'poll-pace.mjs'), `
import fs from 'node:fs';
const { started, isDue } = PollPace.prototype;
const note = (pace, what) => fs.appendFileSync(${JSON.stringify(path.join(dir, 'polls'))}, pace.lastAt + ' ' + what + '\\n');
PollPace.prototype.started = function (...args) { started.apply(this, args); note(this, 'poll'); };
PollPace.prototype.isDue = function (...args) { const due = isDue.apply(this, args); if (!due) note(this, 'waits'); return due; };`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // Every collection asks the CLI once, so its calls show when the server collected.
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
if [ "$2" = --help ]; then printf 'Usage: claude agents [options]\\n  --json  Print\\n'; else cat "${dir}/agents"; echo x >> "${dir}/calls"; fi\n`, { mode: 0o755 });
  const setStatus = (status, sessionId = 's') => fs.writeFileSync(path.join(dir, 'agents'),
    JSON.stringify([{ sessionId, pid: 1, status, waitingFor: 'permission' }]));
  setStatus('idle');
  const append = (name, record) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n');
    return file;
  };
  const add = (type, content, id = 's') => append(`.claude/projects/p/${id}.jsonl`, { type, uuid: 'u', cwd: dir, message: { role: type, content } });
  /** A Claude session whose last turn ended `age` ago. */
  const finished = (id, age) => {
    add('user', '시작', id);
    const old = new Date(Date.now() - age);
    fs.utimesSync(add('assistant', [{ type: 'text', text: '끝' }], id), old, old);
  };
  finished('s', 3600_000);
  await setup({ dir, bin, append, add, finished });

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'],
    env: { HOME: dir, PORT: String(port), PATH: `${bin}:/usr/bin:/bin`, AGENTCLEF_NOTIFY: 'off', ...env } });
  const read = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '');
  let output = '';
  let before = null; // what was in each log when the collections of the start itself had ended
  child.stdout.on('data', (data) => {
    output += data;
    if (before == null && output.includes('running at')) before = Object.fromEntries(['polls', 'reads', 'calls'].map((name) => [name, read(name)]));
  });
  const url = `http://127.0.0.1:${port}`;
  for (const end = Date.now() + 60_000; ;) { // a busy computer takes seconds to start
    try { await fetch(url + '/logo.svg'); break; } catch (err) { if (Date.now() > end || child.exitCode != null || child.signalCode) throw err; await sleep(50); }
  }
  const post = (target, body) => fetch(url + target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { url, dir, append, add, setStatus, post, read, calls: () => read('calls').length / 2, notes: () => read('notes.log'),
    /** What the start of the server wrote to a log, or null while it goes on. */
    atStart: (name) => before && before[name],
    /** What was noted last since the start ended. The last piece is a line still being written. */
    noted: () => { const [at, what] = (before == null ? '' : read('polls').slice(before.polls.length).split('\n').at(-2) || '').split(' '); return { at: Number(at), what }; } };
}

async function until(check, ms) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(100);
  return check();
}

/**
 * Returns once a tick after the start found nothing to collect. An idle poll alone does not show that: the start can
 * change the store after it, and then the next tick collects whatever a test does.
 * The next collection is 26 seconds or more after the last poll started, so that poll must be recent: what a test
 * changes now has to be noticed within NOTICED, before that collection. If a slow start used up that time,
 * this waits for the next poll.
 */
async function settle(s) {
  const settled = () => { const { at, what } = s.noted(); return what === 'waits' && Date.now() - at < 10_000; };
  assert.ok(await until(settled, 45_000), `noted last: ${JSON.stringify(s.noted())}`);
}

/** Follows the live stream of a page: its latest snapshot is in `latest`. */
async function watch(t, s) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const page = { latest: { tasks: [] } };
  const { body } = await fetch(s.url + '/api/stream', { signal: abort.signal });
  (async () => {
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of body) {
      const events = (text + decoder.decode(chunk, { stream: true })).split('\n\n');
      text = events.pop();
      if (events.length) page.latest = JSON.parse(events.at(-1).slice('data: '.length));
    }
  })().catch(() => {});
  return page;
}

const NOTICED = 14_000; // several ticks, but well before the next collection of an idle server
const DAYS = 24 * 3600_000;
const AGY_ID = '11111111-1111-4111-8111-111111111111';
const python = (...args) => execFileSync('python3', ['-c', 'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.executescript(sys.argv[2]);c.commit()', ...args]);

function claudeAsks(id, { hook = false } = {}) {
  return {
    id: `claude:${id}`,
    resume(s) { s.setStatus('busy', id); s.add('user', '이어서', id); },
    async ask(s) {
      if (hook) await s.post('/api/hook', { agent: 'claude', sessionId: id, event: 'PermissionRequest', toolName: 'Bash' });
      else s.setStatus('waiting', id);
    },
  };
}
function agyAsks(home, prefix) {
  const file = `.gemini/${home}/brain/${AGY_ID}/.system_generated/logs/transcript.jsonl`;
  return {
    id: `${prefix}:${AGY_ID}`,
    setup: ({ dir }) => fs.mkdirSync(path.join(dir, '.gemini', home, 'brain'), { recursive: true }),
    async resume(s) {
      fs.mkdirSync(path.dirname(path.join(s.dir, file)), { recursive: true });
      await sleep(5500); // the collection that the new folder caused finds no record yet
      s.append(file, { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '새 대화' });
    },
    ask: (s) => s.append(file, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '',
      tool_calls: [{ name: 'ask_question', args: { questions: [{ question: '진행할까요?' }] } }] }),
  };
}
const codexThread = (dir) => path.join(dir, '.codex', 'state_5.sqlite');
const WITHOUT_CARD = {
  'a Claude file without a conversation': { ...claudeAsks('x'), setup: ({ add }) => {
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(add('user', '<command-name>/clear</command-name>', 'x'), old, old);
  } },
  'a Claude session older than the period shown': { ...claudeAsks('x'), setup: ({ finished }) => finished('x', 20 * DAYS) },
  'a Claude session behind the 40 shown': { ...claudeAsks('x'), setup: ({ finished }) => {
    finished('x', 3 * DAYS);
    for (let i = 0; i < 40; i++) finished(`n${i}`, 2 * DAYS);
  } },
  'an old Claude session that asks through a hook': { ...claudeAsks('x', { hook: true }), setup: ({ finished }) => finished('x', 20 * DAYS) },
  'an Antigravity conversation whose record comes after its folder': agyAsks('antigravity', 'antigravity'),
  'an Antigravity CLI conversation whose record comes after its folder': agyAsks('antigravity-cli', 'agy'),
  'a Codex thread older than the period shown': {
    id: 'codex:x',
    setup({ dir, append }) {
      const rollout = append('.codex/r.jsonl', { type: 'event_msg', payload: { type: 'task_complete' } });
      const old = Math.floor((Date.now() - 20 * DAYS) / 1000);
      fs.utimesSync(rollout, old, old);
      python(codexThread(dir), `create table threads(id,rollout_path,created_at,updated_at,title);
        insert into threads values('x','${rollout}',${old},${old},'t')`);
    },
    resume(s) {
      for (const payload of [{ type: 'task_started' }, { type: 'user_message', message: '이어서' }]) s.append('.codex/r.jsonl', { type: 'event_msg', payload });
      python(codexThread(s.dir), `update threads set updated_at=${Math.floor(Date.now() / 1000)}`);
    },
    ask(s) {
      s.append('.codex/r.jsonl', { type: 'turn_context', payload: { approval_policy: 'on-request', approvals_reviewer: 'user' } });
      s.append('.codex/r.jsonl', { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'a',
        arguments: JSON.stringify({ cmd: 'git push', sandbox_permissions: 'require_escalated' }) } });
    },
  },
  ...(zlib.zstdCompressSync && { 'a Codex thread whose record was compressed': {
    id: 'codex:x',
    setup({ dir, append }) {
      let rollout;
      for (const payload of [{ type: 'user_message', message: '시작' }, { type: 'error', message: 'usage limit' }]) rollout = append('.codex/r.jsonl', { type: 'event_msg', payload });
      const old = Math.floor((Date.now() - 20 * DAYS) / 1000);
      fs.writeFileSync(`${rollout}.zst`, zlib.zstdCompressSync(fs.readFileSync(rollout)));
      fs.utimesSync(`${rollout}.zst`, old, old);
      fs.rmSync(rollout);
      python(codexThread(dir), `create table threads(id,rollout_path,created_at,updated_at,title);
        insert into threads values('x','${rollout}',${old},${old},'t')`);
    },
    resume(s) {
      const rollout = path.join(s.dir, '.codex', 'r.jsonl');
      fs.writeFileSync(rollout, zlib.zstdDecompressSync(fs.readFileSync(`${rollout}.zst`)));
      fs.rmSync(`${rollout}.zst`);
      WITHOUT_CARD['a Codex thread older than the period shown'].resume(s);
    },
    ask: (s) => WITHOUT_CARD['a Codex thread older than the period shown'].ask(s),
  } }),
};

/** Backdates files, so that the server finds nothing recent. */
const backdate = (age, ...files) => {
  const old = new Date(Date.now() - age);
  for (const file of files) fs.utimesSync(file, old, old);
};
const SUBAGENT = '.claude/projects/p/x/subagents/agent-1.jsonl';
const codexTurn = (type, message) => ({ type: 'event_msg', payload: { type, message } });
const codexChild = (age) => ({
  setup({ dir, append }) {
    const root = append('.codex/root.jsonl', codexTurn('task_complete'));
    const child = append('.codex/child.jsonl', codexTurn('task_complete'));
    backdate(3600_000, root);
    backdate(age, child);
    const seconds = (ms) => Math.floor((Date.now() - ms) / 1000);
    python(codexThread(dir), `create table threads(id,rollout_path,created_at,updated_at,title);
      create table thread_spawn_edges(parent_thread_id,child_thread_id);
      insert into threads values('root','${root}',${seconds(3600_000)},${seconds(3600_000)},'r'),('child','${child}',${seconds(age)},${seconds(age)},'c');
      insert into thread_spawn_edges values('root','child')`);
  },
  resume(s) {
    s.append('.codex/child.jsonl', codexTurn('task_started'));
    s.append('.codex/child.jsonl', codexTurn('user_message', '이어서'));
  },
  seen: (page) => page.latest.tasks.find((task) => task.id === 'codex:root')?.workers?.[0]?.status === 'running',
});
const claudeChild = ({ moved = false } = {}) => ({
  setup({ dir, append, finished }) {
    finished('x', 25 * 3600_000);
    if (moved) {
      backdate(24.5 * 3600_000, append('.claude/projects/new/x.jsonl', { type: 'user', uuid: 'u', cwd: dir, message: { role: 'user', content: '이어서' } }));
    }
    backdate(3600_000, append(SUBAGENT, { type: 'user', uuid: 'u', cwd: dir, message: { role: 'user', content: '조사해' } }));
  },
  resume(s) {
    s.append(SUBAGENT, { type: 'assistant', uuid: 'u', message: { role: 'assistant', id: 'm',
      content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'git push' } }] } });
    s.setStatus('waiting', 'x'); // the CLI reports the request for the parent
  },
  seen: (page, s) => page.latest.tasks.some((task) => task.id === 'claude:x' && /승인 대기/.test(task.actionHighlight))
    && /내 차례/.test(s.notes()),
});
// Only the record of the subagent changes. That of its parent, and the database, stay as they are.
const QUIET_SUBAGENTS = {
  Claude: claudeChild(),
  'Claude, in the folder that the session has left': claudeChild({ moved: true }),
  Codex: codexChild(3600_000),
  'Codex, older than the period shown': codexChild(20 * DAYS),
  Antigravity: {
    setup({ dir, append }) {
      const record = (id) => append(`.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`, { type: 'USER_INPUT', content: '시작' });
      backdate(3600_000, record('root'), record('child'));
      python(path.join(dir, '.gemini', 'antigravity', 'conversation_summaries.db'), `
        create table conversation_summaries(conversation_id,title,parent_conversation_id);
        insert into conversation_summaries values('root','r',null),('child','c','root')`);
    },
    resume: (s) => s.append('.gemini/antigravity/brain/child/.system_generated/logs/transcript.jsonl', { type: 'USER_INPUT', content: '이어서' }),
    seen: (page) => page.latest.tasks.find((task) => task.id === 'antigravity:root')?.workers?.[0]?.status === 'running',
  },
};

// Mostly waiting for the next tick, so they run side by side.
describe('a server that collects less often while idle', { concurrency: true, skip: process.platform === 'win32' }, () => {
  test('a session without a card is noticed while idle, so its request notifies', { concurrency: true }, async (t) => {
    await Promise.all(Object.entries(WITHOUT_CARD).map(([name, { id, setup, resume, ask }]) => t.test(name, async (t) => {
      const s = await serve(t, { setup });
      const page = await watch(t, s);
      await settle(s);
      const card = () => page.latest.tasks.find((task) => task.id === id);
      assert.equal(card(), undefined, 'no card at first');
      await resume(s);
      assert.ok(await until(() => card()?.status === 'running', NOTICED), 'it is running');
      assert.equal(s.notes(), '');
      await ask(s);
      // Codex says nothing when it asks, which takes 15 seconds to conclude.
      assert.ok(await until(() => /내 차례/.test(s.notes()), NOTICED + 15_000), 'the request notifies');
    })));
  });

  test('a quiet subagent that goes on is noticed while idle', { concurrency: true }, async (t) => {
    await Promise.all(Object.entries(QUIET_SUBAGENTS).map(([name, { setup, resume, seen }]) => t.test(name, async (t) => {
      const s = await serve(t, { setup });
      const page = await watch(t, s);
      await settle(s);
      assert.ok(!seen(page, s));
      resume(s);
      assert.ok(await until(() => seen(page, s), NOTICED));
    })));
  });

  test('an idle server stops schedules soon after store.json cannot be read, and returns', { skip: process.getuid?.() === 0 }, async (t) => {
    const s = await serve(t);
    const page = await watch(t, s);
    const problem = async () => (await (await fetch(s.url + '/api/schedules')).json()).problem;
    await settle(s);
    assert.equal(await problem(), null);
    const store = path.join(s.dir, 'data', 'store.json');
    const before = fs.readFileSync(store, 'utf8');
    fs.chmodSync(store, 0);
    assert.ok(await until(() => page.latest.settings?.readOnly, NOTICED), 'read-only');
    assert.equal(await problem(), 'storage', 'no schedule starts');
    fs.chmodSync(store, 0o600);
    assert.ok(await until(() => !page.latest.settings?.readOnly, NOTICED), 'writable again');
    assert.equal(await problem(), null);
    assert.equal(fs.readFileSync(store, 'utf8'), before);
  });

  test('pages that connect together share one collection', async (t) => {
    // This database is never understood, so every collection asks python3 once. It takes a second.
    const s = await serve(t, { setup: ({ dir, bin }) => {
      fs.mkdirSync(path.join(dir, '.codex'));
      fs.writeFileSync(codexThread(dir), 'x');
      fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/sh\necho x >> "${dir}/queries"\nsleep 1\necho x >> "${dir}/answers"\necho '{}'\n`, { mode: 0o755 });
    } });
    const queries = () => s.read('queries').length / 2;
    const page = await watch(t, s);
    // A page that connects gets a fresh state only once the last one is 4 seconds old, however long it took.
    // The start itself collects twice, then the first tick does. The next collection is 28 seconds after that.
    // None may still be under way, because the pages would join it.
    const old = () => queries() >= 3 && s.read('answers').length / 2 === queries() &&
      Date.now() - Math.max(page.latest.updatedAt, fs.statSync(path.join(s.dir, 'answers')).mtimeMs) > 4500;
    assert.ok(await until(old, 25_000), 'the first tick has collected, and its state is old');
    const before = queries();
    await Promise.all(Array.from({ length: 8 }, () => watch(t, s)));
    assert.ok(await until(() => queries() > before, 8000));
    await sleep(2500);
    assert.equal(queries() - before, 1);
  });

  // Depth after every line of a log of starts and ends. The refreshes of the start itself can meet the
  // ticks, so it counts from the first time after the start that nothing was under way.
  const steady = (log, atStart) => {
    if (atStart == null) return [];
    const early = atStart.split('\n').length - 1;
    let open = 0, counts = false;
    return log.split('\n').slice(0, -1).map((line, i) => {
      open += line === 'start' ? 1 : -1;
      if (counts) return open;
      counts = i >= early && open === 0;
      return null;
    }).filter((depth) => depth !== null);
  };
  const patch = (dir, file, from, to) => {
    const at = path.join(dir, file);
    const text = fs.readFileSync(at, 'utf8');
    assert.ok(text.includes(from), `${file} still has: ${from}`);
    fs.writeFileSync(at, text.replace(from, () => to));
  };

  for (const [agent, database] of [['Codex', '.codex/state_5.sqlite'], ['Antigravity', '.gemini/antigravity/conversation_summaries.db'],
    ['Antigravity CLI', '.gemini/antigravity-cli/conversation_summaries.db'], ['Claude', null]]) {
    test(`a slow read of ${agent} is not joined by another collection at the next tick`, async (t) => {
      const s = await serve(t, { env: { AGENTCLEF_POLL_MS: '300' }, setup: ({ dir, bin }) => {
        if (!database) {
          // Collections share one call of the CLI, so the reads themselves are counted.
          fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nif [ "$2" = --help ]; then echo 'Usage: claude agents --json list'; exit; fi\nsleep 1\necho x >> "${dir}/calls"\necho '[]'\n`, { mode: 0o755 });
          patch(dir, 'src/adapters/index.mjs', "collect('Claude', fetchClaudeTasks,", `collect('Claude', async (options) => {
            fs.appendFileSync(${JSON.stringify(path.join(dir, 'reads'))}, 'start\\n');
            try { return await fetchClaudeTasks(options); } finally { fs.appendFileSync(${JSON.stringify(path.join(dir, 'reads'))}, 'end\\n'); }
          },`);
          return;
        }
        fs.mkdirSync(path.join(dir, path.dirname(database), 'brain'), { recursive: true });
        fs.writeFileSync(path.join(dir, database), 'x');
        fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/sh\necho start >> "${dir}/reads"\nsleep 1\necho end >> "${dir}/reads"\necho 'unreadable, so it is asked every time'\n`, { mode: 0o755 });
      } });
      const depths = () => steady(s.read('reads'), s.atStart('reads'));
      // Claude is asked at most every 3 seconds, and only then a read is slow. Four of those must have ended.
      const seen = () => depths().length >= 8 && (database || s.calls() - s.atStart('calls').length / 2 >= 4);
      assert.ok(await until(seen, 60_000), 'the reads end, and it goes on collecting');
      assert.ok(Math.max(...depths()) <= 1, depths().join(' '));
    });
  }

  test('one collection that never ends delays the updates once, not for good', async (t) => {
    const s = await serve(t, { env: { AGENTCLEF_POLL_MS: '300' }, setup: ({ dir }) => patch(dir, 'src/adapters/index.mjs',
      "collect('Codex', fetchCodexTasks,", `collect('Codex', async (options) => {
        fs.appendFileSync(${JSON.stringify(path.join(dir, 'reads'))}, 'x');
        if (fs.existsSync(${JSON.stringify(path.join(dir, 'hang'))})) {
          fs.rmSync(${JSON.stringify(path.join(dir, 'hang'))});
          await new Promise(() => {});
        }
        return fetchCodexTasks(options);
      },`) });
    const reads = () => s.read('reads').length;
    assert.ok(await until(() => reads() > 5, 30_000));
    fs.writeFileSync(path.join(s.dir, 'hang'), '');
    assert.ok(await until(() => !fs.existsSync(path.join(s.dir, 'hang')), NOTICED));
    const stuck = reads();
    await sleep(3000);
    assert.equal(reads(), stuck, 'the next ticks wait for it');
    assert.ok(await until(() => reads() > stuck, 45_000), 'but not forever');
    assert.ok(await until(() => reads() > stuck + 5, 20_000), 'and then the updates are as frequent as before');
  });

  test('an idle server waits, a session that goes on is noticed at the next tick and still notifies', async (t) => {
    const s = await serve(t);
    await settle(s);
    const idle = s.calls();
    await sleep(9000);
    assert.equal(s.calls(), idle, 'nothing is collected while nothing happens');

    // Opening the live stream refreshes at once, and the open page keeps getting the load of this Mac.
    const abort = new AbortController();
    t.after(() => abort.abort());
    const stream = await fetch(s.url + '/api/stream', { signal: abort.signal });
    let events = 0;
    (async () => { for await (const chunk of stream.body) events += Buffer.from(chunk).toString().split('data: ').length - 1; })().catch(() => {});
    assert.ok(await until(() => s.calls() > idle, 8000), 'a new page refreshes');
    const seen = events;
    const calls = s.calls();
    assert.ok(await until(() => events > seen + 1, 10_000), 'the page is still updated');
    assert.equal(s.calls(), calls);

    s.setStatus('busy');
    s.add('user', '계속');
    assert.ok(await until(() => s.calls() > calls, 6000), 'the transcript changed');
    s.setStatus('waiting'); // this leaves no trace in any file
    assert.ok(await until(() => /내 차례/.test(s.notes()), 10_000), 'the approval notifies at the usual pace');
  });

  test('an interval set by the user is used all the time', async (t) => {
    const s = await serve(t, { env: { AGENTCLEF_POLL_MS: '3500' } });
    await sleep(1000);
    const before = s.calls();
    await sleep(11_000);
    assert.ok(s.calls() >= before + 2, String(s.calls() - before));
  });

  test('a Codex session that comes back from the archive does not notify about its old request', { concurrency: true }, async (t) => {
    const LATE = 60_000; // these servers collect all the time, so only whether it is noticed counts
    const QUESTION = [codexTurn('agent_message', 'A or B? <!-- clef:status=decision | action=Choose A or B -->'), codexTurn('task_complete')];
    const APPROVAL = [{ type: 'turn_context', payload: { approval_policy: 'on-request', approvals_reviewer: 'user' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'a',
        arguments: JSON.stringify({ cmd: 'git push', sandbox_permissions: 'require_escalated' }) } }];
    const NO_MARKS = [QUESTION[0]]; // older records do not say where a turn ends
    // Codex sets the time of a session to now when it is unarchived.
    await Promise.all([
      ['a recent question', 3600_000, QUESTION, 'attention'],
      ['a question of last week', 7 * DAYS, QUESTION, 'done'],
      ['a recent approval', 3600_000, APPROVAL, 'attention'],
      ['an approval of last week', 7 * DAYS, APPROVAL, 'done'],
      ['a question of last week without turn marks', 7 * DAYS, NO_MARKS, 'done'],
      ['a question of last week, restored here before', 7 * DAYS, QUESTION, 'done', { archived: false }],
      ['a question that was restored and seen here', 3600_000, QUESTION, 'done', { archived: false, acknowledgedAt: Date.now() }],
    ].map(([name, age, request, status, patch]) => t.test(name, async (t) => {
      const s = await serve(t, { env: { AGENTCLEF_POLL_MS: '300' }, setup({ dir, append }) {
        const timestamp = new Date(Date.now() - age).toISOString();
        let rollout;
        for (const record of [...(request === NO_MARKS ? [] : [codexTurn('task_started')]), codexTurn('user_message', '시작'), ...request]) {
          rollout = append('.codex/r.jsonl', { timestamp, ...record });
        }
        backdate(age, rollout);
        const at = Math.floor((Date.now() - age) / 1000);
        python(codexThread(dir), `create table threads(id,rollout_path,created_at,updated_at,title,archived);
          insert into threads values('x','${rollout}',${at},${at},'t',1)`);
      } });
      const page = await watch(t, s);
      const card = () => page.latest.tasks.find((task) => task.id === 'codex:x');
      assert.ok(await until(() => card()?.archived, LATE));
      if (patch) {
        await fetch(s.url + '/api/tasks/codex%3Ax', { method: 'PATCH', body: JSON.stringify(patch) });
        assert.ok(await until(() => card()?.archived === false, LATE));
      }
      await sleep(1000);

      backdate(0, path.join(s.dir, '.codex', 'r.jsonl'));
      python(codexThread(s.dir), `update threads set archived=0, updated_at=${Math.floor(Date.now() / 1000)}`);
      assert.ok(await until(() => card()?.sourceArchived === false, LATE));
      await sleep(request === APPROVAL ? 18_000 : request === NO_MARKS ? 48_000 : 1500); // until the silence would count as a request
      assert.equal(card().status, status);
      assert.equal(s.notes(), '', 'nothing new was asked');

      const ask = async () => {
        for (const type of ['task_started', 'user_message']) s.append('.codex/r.jsonl', codexTurn(type, '이어서'));
        assert.ok(await until(() => card()?.status === 'running', LATE));
        for (const record of QUESTION) s.append('.codex/r.jsonl', record);
        assert.ok(await until(() => card()?.status === 'attention', LATE));
      };
      await ask();
      assert.ok(await until(() => /내 차례/.test(s.notes()), LATE), 'a new question does');
      if (patch) return; // what the user chose here wins over the app

      python(codexThread(s.dir), 'update threads set archived=1');
      assert.ok(await until(() => card()?.archived, LATE));
      const before = s.notes();
      await ask();
      await sleep(1000);
      assert.equal(s.notes(), before, 'an archived session is silent');
    })));
  });

  test('archiving in the app and back brings up no old request again, for every agent', { concurrency: true }, async (t) => {
    const ASK = 'A or B? <!-- clef:status=decision | action=Choose A or B -->';
    const DONE = 'All finished.';
    const at = Date.now() - 3600_000;
    const timestamp = new Date(at).toISOString();
    const record = path.join('Library', 'Application Support', 'Claude', 'claude-code-sessions', 'a', 'o');
    const agy = (home) => ({
      setup({ dir, append }) {
        for (const [id, text] of [['ask', ASK], ['done', DONE]]) {
          const file = `.gemini/${home}/brain/${id}/.system_generated/logs/transcript.jsonl`;
          append(file, { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Go' });
          backdate(3600_000, append(file, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: text }));
        }
        python(path.join(dir, '.gemini', home, 'conversation_summaries.db'), `
          create table conversation_summaries(conversation_id,title,parent_conversation_id);
          insert into conversation_summaries values('ask','ask',''),('done','done','');
          create table conversations_fts(conversation_id,chunk_index,archived,title);
          insert into conversations_fts values('ask',-1,0,''),('done',-1,0,'')`);
      },
      archive: (s, on) => python(path.join(s.dir, '.gemini', home, 'conversation_summaries.db'), `update conversations_fts set archived=${Number(on)}`),
    });
    const APPS = {
      codex: {
        setup({ dir, append }) {
          const rows = [['ask', ASK], ['done', DONE]].map(([id, text]) => {
            let file;
            for (const r of [codexTurn('task_started'), codexTurn('user_message', 'Go'), codexTurn('agent_message', text), codexTurn('task_complete')]) {
              file = append(`.codex/${id}.jsonl`, { timestamp, ...r });
            }
            fs.utimesSync(file, (at + 4) / 1000, (at + 4) / 1000);
            return `('${id}','${file}',${Math.floor(at / 1000)},${Math.floor(at / 1000)},'t',0)`;
          });
          python(codexThread(dir), `create table threads(id,rollout_path,created_at,updated_at,title,archived); insert into threads values ${rows}`);
        },
        archive(s, on) {
          if (!on) backdate(0, path.join(s.dir, '.codex/ask.jsonl'), path.join(s.dir, '.codex/done.jsonl'));
          python(codexThread(s.dir), `update threads set archived=${Number(on)}${on ? '' : `, updated_at=${Math.floor(Date.now() / 1000)}`}`);
        },
      },
      claude: {
        setup({ dir, append }) {
          for (const [id, text] of [['ask', ASK], ['done', DONE]]) {
            const turn = (type, message) => append(`.claude/projects/p/${id}.jsonl`, { type, sessionId: id, uuid: type, cwd: dir, timestamp, message: { role: type, ...message } });
            turn('user', { content: 'Go' });
            backdate(3600_000, turn('assistant', { stop_reason: 'end_turn', content: [{ type: 'text', text }] }));
          }
        },
        archive(s, on) {
          fs.mkdirSync(path.join(s.dir, record), { recursive: true });
          for (const id of ['ask', 'done']) {
            fs.writeFileSync(path.join(s.dir, record, `local_${id}.json`), JSON.stringify({ cliSessionId: id, isArchived: on, archiveSetAtMs: Date.now() }));
          }
        },
      },
      antigravity: agy('antigravity'),
      agy: agy('antigravity-cli'),
    };
    await Promise.all(Object.entries(APPS).map(([prefix, { setup, archive }]) => t.test(prefix, async (t) => {
      const s = await serve(t, { env: { AGENTCLEF_POLL_MS: '300' }, setup });
      const page = await watch(t, s);
      const card = (id) => page.latest.tasks.find((task) => task.id === `${prefix}:${id}`);
      const states = () => ['ask', 'done'].map((id) => [card(id)?.status, card(id)?.actionType]);
      const OPEN = [['attention', 'decision'], ['done', 'review']];
      assert.ok(await until(() => card('done')?.reviewKey, NOTICED));
      await s.post('/api/reviews/ack', { rootId: `${prefix}:done`, keys: [card('done').reviewKey] });
      assert.ok(await until(() => card('done').status === 'done', NOTICED));
      for (const on of [true, false]) {
        archive(s, on);
        assert.ok(await until(() => ['ask', 'done'].every((id) => card(id)?.archived === on), NOTICED), `archived: ${on}`);
        await sleep(1500);
        assert.deepEqual(states(), OPEN, `archived: ${on}`);
      }
      assert.equal(s.notes(), '');
    })));
  });

  test('a session with an old record in another folder notifies once for each request', async (t) => {
    const s = await serve(t, { env: { AGENTCLEF_POLL_MS: '200' }, setup({ dir, append }) {
      const timestamp = new Date(Date.now() - 25 * 3600_000).toISOString();
      const old = (type, content) => append('.claude/projects/moved/s.jsonl', { type, uuid: 'u', timestamp, cwd: dir, message: { role: type, content } });
      old('user', '시작');
      backdate(25 * 3600_000, old('assistant', [{ type: 'text', text: '끝' }])); // settled, unlike the latest one
    } });
    const page = await watch(t, s);
    const cards = () => page.latest.tasks.filter((task) => task.id === 'claude:s').map((task) => task.status);
    const notes = () => s.notes().split('\n').filter(Boolean).length;
    assert.ok(await until(() => cards().length, 5000));
    await sleep(2000);
    assert.deepEqual(cards(), ['attention']);
    assert.equal(notes(), 0, 'nothing has changed');

    s.setStatus('busy');
    assert.ok(await until(() => cards()[0] === 'running', NOTICED));
    s.setStatus('idle');
    assert.ok(await until(() => notes() > 0, NOTICED), 'its result notifies');
    await sleep(2000);
    assert.equal(notes(), 1);
  });
});

test('desktop deletion archives observed sessions, keeps their metadata and blocks resume until restoration', async t => {
  const app = path.join('Library','Application Support','Claude','claude-code-sessions','account','org','local_s.json');
  const homes = {antigravity:'antigravity', agy:'antigravity-cli'};
  const db = (dir, home) => path.join(dir,'.gemini',home,'conversation_summaries.db');
  const insert = "insert into conversation_summaries values ('s','sample',''); insert into conversations_fts values('s',0,0,'')";
  const record = JSON.stringify({cliSessionId:'s',isArchived:false});
  let row;
  const s = await serve(t, {env:{AGENTCLEF_POLL_MS:'500'}, setup({dir,append}) {
    fs.mkdirSync(path.dirname(path.join(dir,app)),{recursive:true});
    fs.writeFileSync(path.join(dir,app),record);
    const at = Math.floor(Date.now()/1000)-3600;
    const file = append('.codex/s.jsonl',codexTurn('user_message','Go'));
    append('.codex/s.jsonl',codexTurn('agent_message','Done'));
    append('.codex/s.jsonl',codexTurn('task_complete'));
    row = `insert into threads values('s','${file}',${at},${at},'example',0)`;
    python(codexThread(dir),'create table threads(id,rollout_path,created_at,updated_at,title,archived);'+row);
    for (const home of Object.values(homes)) {
      const log = `.gemini/${home}/brain/s/.system_generated/logs/transcript.jsonl`;
      append(log,{type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:'Go'});
      backdate(3600000,append(log,{type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:'Done'}));
      python(db(dir,home),'create table conversation_summaries(conversation_id,title,parent_conversation_id); create table conversations_fts(conversation_id,chunk_index,archived,title);'+insert);
    }
  }});
  const page = await watch(t,s);
  const ids = ['codex:s','claude:s','antigravity:s','agy:s'];
  const card = id => page.latest.tasks.find(task => task.id === id);
  assert.ok(await until(()=>ids.every(card),NOTICED));
  const before = ids.map(id=>card(id).status);
  const meta = {customTitle:'alias', note:'keep', epicId:'local', archived:false};
  const patch = (id,body)=>fetch(s.url+'/api/tasks/'+id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  for (const id of ids) assert.equal((await patch(id,meta)).status,200);
  python(codexThread(s.dir),'delete from threads');
  fs.unlinkSync(path.join(s.dir,app));
  for (const home of Object.values(homes)) python(db(s.dir,home),'delete from conversation_summaries; delete from conversations_fts');
  assert.ok(await until(()=>ids.every(id=>card(id)?.sourceDeleted),25000),JSON.stringify(ids.map(id=>[id,card(id)?.sourceUnavailable])));
  assert.deepEqual(ids.map(id=>card(id).status),before);
  for (const id of ids) {
    const task=card(id);
    assert.deepEqual([task.archived,task.note,task.title,task.epicId],[true,'keep','alias','local']);
    const response = await patch(id,{note:'edited',epicId:'second'});
    const saved = (await response.json()).meta;
    assert.deepEqual([saved.note,saved.epicId,saved.sourceRecord],['edited','second',undefined]);
    for (const [target,body] of [['prompt',{prompt:'blocked',force:true,skipLockCheck:true}],['open',{target:'resume',skipHandoffCheck:true}],['queue/resume',{}]]) {
      const res=await s.post('/api/tasks/'+id+'/'+target,body);
      assert.equal(res.status,409);
      assert.equal((await res.json()).code,'source_unavailable');
    }
  }
  assert.equal(s.notes(),'');
  python(codexThread(s.dir),row);
  fs.writeFileSync(path.join(s.dir,app),record);
  for (const home of Object.values(homes)) python(db(s.dir,home),insert);
  assert.ok(await until(()=>ids.every(id=>card(id)?.archived===false && !card(id).sourceUnavailable),NOTICED));
});
