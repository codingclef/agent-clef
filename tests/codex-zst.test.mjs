import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fetchCodexTasks, readCodexConversation } from '../src/adapters/codex.mjs';
import { cachedByFile } from '../src/adapters/utils.mjs';
import { conversationDigest } from '../src/handoff.mjs';
import { isBusy } from '../src/poll-pace.mjs';

const DAY = 24 * 3600;
const skip = !zlib.zstdCompressSync && 'this Node.js has no zstd';
const event = (type, extra = {}) => ({ type: 'event_msg', payload: { type, ...extra } });
const START = [event('task_started'),
  { type: 'turn_context', payload: { model: 'gpt-6', effort: 'high', approval_policy: 'on-request', approvals_reviewer: 'user', sandbox_policy: { type: 'read-only' } } },
  event('user_message', { message: 'the question' })];
const ANSWERED = [...START, event('agent_message', { message: 'Done: https://github.com/a/b/pull/1' }),
  event('token_count', { info: { total_token_usage: { total_tokens: 1000, cached_input_tokens: 900 } } }), event('task_complete')];
const FAILED = [...START, event('error', { message: 'usage limit' })];

/** `threads`: id -> { records, days, parent, archived, unread, indexed: days ago according to the database } */
function codexHome(t, threads) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 압축-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const now = Math.floor(Date.now() / 1000);
  const files = {};
  const rows = [];
  for (const [id, { records, days = 8, parent = null, archived = 0, unread = 0, indexed = days }] of Object.entries(threads)) {
    const at = now - days * DAY;
    files[id] = path.join(homeDir, `${id}.jsonl`);
    fs.writeFileSync(files[id], records.map((r) => JSON.stringify({ timestamp: new Date(at * 1000).toISOString(), ...r })).join('\n') + '\n');
    fs.utimesSync(files[id], at, at);
    rows.push([id, files[id], now - indexed * DAY, archived, parent, unread]);
  }
  execFileSync('python3', ['-c', `import sqlite3,sys,json
c=sqlite3.connect(sys.argv[1])
c.execute('create table threads(id,rollout_path,created_at,updated_at,cwd,tokens_used,archived)')
c.execute('create table thread_spawn_edges(parent_thread_id,child_thread_id)')
c.execute('create table thread_read_receipts(thread_id,first_unread_turn,last_published_turn)')
for id,file,at,archived,parent,unread in json.loads(sys.argv[2]):
    c.execute('insert into threads values(?,?,?,?,?,?,?)',(id,file,at,at,'/tmp',1000,archived))
    if parent: c.execute('insert into thread_spawn_edges values(?,?)',(parent,id))
    if unread: c.execute('insert into thread_read_receipts values(?,1,1)',(id,))
c.commit()`, path.join(homeDir, 'state_5.sqlite'), JSON.stringify(rows)]);
  return { files, homeDir, collect: () => fetchCodexTasks({ homeDir }) };
}

/** As Codex does it: the new file is complete and has the old time before the old one goes. */
function convert(from, to, change, keep = false) {
  const { mtime } = fs.statSync(from);
  fs.writeFileSync(`${to}.tmp`, change(fs.readFileSync(from)));
  fs.utimesSync(`${to}.tmp`, mtime, mtime);
  fs.renameSync(`${to}.tmp`, to);
  if (!keep) fs.rmSync(from);
}
const pack = (file, keep) => convert(file, `${file}.zst`, (data) => zlib.zstdCompressSync(data), keep);
const unpack = (file, keep) => convert(`${file}.zst`, file, (data) => zlib.zstdDecompressSync(data), keep);

const { createZstdDecompress } = zlib;
function setUnpacker(t, value) {
  const set = (value) => Object.defineProperty(zlib, 'createZstdDecompress', { value, configurable: true, enumerable: true });
  set(value);
  t.after(() => set(createZstdDecompress));
}

function countUnpacking(t) {
  const count = { n: 0 };
  setUnpacker(t, (...args) => { count.n++; return createZstdDecompress(...args); });
  return count;
}

test('compressing a Codex rollout changes neither its card nor its conversation', { skip }, async (t) => {
  const { files, collect } = codexHome(t, {
    answered: { records: ANSWERED }, failed: { records: FAILED }, unread: { records: ANSWERED, unread: 1 },
    archived: { records: ANSWERED, days: 100, archived: 1 },
    child: { records: ANSWERED, parent: 'answered' },
    // The database is behind: only the file says that this one is recent enough to show.
    stale: { records: START, parent: 'answered', indexed: 20 },
    // Only a recent one is doubted, and then the version it was made with is named.
    odd: { records: [{ type: 'session_meta', payload: { cli_version: '1.2.3' } }, ...START, event('turn_done', { last_agent_message: 'x' })], days: 0.1 },
  });
  const look = async () => ({ ...await collect(),
    talks: await Promise.all(Object.values(files).map((file) => readCodexConversation(file))) });
  const plain = await look();
  const card = plain.tasks.find((task) => task.rawId === 'answered');
  assert.deepEqual([card.title, card.recentTurns.length, card.tokensCached, card.lastSettings.permissionMode, card.workers.length],
    ['the question', 2, 900, 'readonly', 2]);
  assert.deepEqual(plain.tasks.map((task) => [task.rawId, task.status]).sort(),
    [['answered', 'done'], ['archived', 'done'], ['failed', 'attention'], ['odd', 'done'], ['unread', 'attention']]);
  assert.equal(plain.tasks.find((task) => task.rawId === 'odd').cliVersion, '1.2.3');

  Object.values(files).forEach((file) => pack(file));
  assert.deepEqual(await look(), plain, 'compressed');
  Object.values(files).forEach((file) => unpack(file));
  assert.deepEqual(await look(), plain, 'unpacked again');
});

test('a database that names the compressed file itself changes nothing either', { skip }, async (t) => {
  // Seen with old subagents that became recent again all at once. What makes Codex do it is not known.
  // Only a record with many lines is reported as an unknown format, so the compressed one needs them too.
  const noise = Array.from({ length: 600 }, (_, i) => event('token_count', { id: createHash('sha256').update(String(i)).digest('hex') }));
  const { files, collect, homeDir } = codexHome(t, {
    parent: { records: ANSWERED, days: 0.1 },
    child: { records: [...START, ...noise, ...ANSWERED.slice(START.length)], parent: 'parent', indexed: 0.1 },
    stale: { records: START, parent: 'parent', indexed: 20 },
    archived: { records: ANSWERED, days: 100, archived: 1 },
  });
  const look = async () => {
    const { tasks, ...rest } = await collect();
    const paths = tasks.map((task) => task[Symbol.for('clef.transcript')]);
    return { ...rest, tasks, paths, talks: await Promise.all(paths.map((file) => readCodexConversation(file))) };
  };
  const plain = await look();
  assert.deepEqual([plain.state, plain.unreadable, plain.tasks.find((task) => task.rawId === 'parent').workers.length], ['ok', 0, 2]);
  assert.ok(plain.talks.every((talk) => talk.turns.length === 2));

  Object.values(files).forEach((file) => pack(file));
  execFileSync('python3', ['-c', `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute("update threads set rollout_path=rollout_path||'.zst'")
c.commit()`, path.join(homeDir, 'state_5.sqlite')]);
  assert.ok(fs.readFileSync(`${files.child}.zst`, 'latin1').split('\n').length > 20, 'long enough to be reported');
  const packed = await look();
  assert.deepEqual([packed.state, packed.unreadable], ['ok', 0], 'no warning about the format');
  assert.deepEqual(packed, plain, 'compressed');
  // Codex unpacks the file before the thread goes on. The database may still name the other one.
  Object.values(files).forEach((file) => unpack(file));
  assert.deepEqual(await look(), plain, 'unpacked again');
});

test('a compressed rollout is unpacked once, also by collections that overlap', { skip }, async (t) => {
  const { files, collect } = codexHome(t, { a: { records: ANSWERED }, b: { records: FAILED } });
  Object.values(files).forEach((file) => pack(file));
  const count = countUnpacking(t);
  await Promise.all([collect(), collect()]);
  await collect();
  assert.equal(count.n, 2);

  let runs = 0;
  const slow = () => new Promise((resolve) => { runs++; setTimeout(resolve, 20, { n: runs }); });
  const both = [1, 2].map(() => cachedByFile(`${files.a}.zst`, slow, 'slow'));
  assert.deepEqual(await Promise.all(both), [{ n: 1 }, { n: 1 }]);
});

test('a file that is gone once it is read is neither kept nor in the way when it returns', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-zst-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a');
  const look = (result) => cachedByFile(file, () => result);
  fs.writeFileSync(file, 'a');
  assert.deepEqual(look({ n: 1 }), { n: 1 });
  assert.deepEqual(look({ n: 2 }), { n: 1 }, 'unchanged');
  fs.writeFileSync(file, 'ab');
  assert.deepEqual(look({ missing: true }), { missing: true });
  assert.deepEqual(look({ n: 3 }), { n: 3 });
  fs.rmSync(file);
  assert.deepEqual(look({ missing: true }), { missing: true });
});

test('the plain rollout counts as long as it is there, also when it comes back while looking', { skip }, async (t) => {
  const { files: { a }, collect } = codexHome(t, { a: { records: ANSWERED } });
  const summary = async () => (await collect()).tasks[0].summary;
  pack(a, true);
  fs.appendFileSync(a, JSON.stringify(event('agent_message', { message: 'newer' })) + '\n');
  assert.equal(await summary(), 'newer', 'both forms');

  fs.rmSync(a);
  assert.match(await summary(), /^Done/);
  // Codex unpacks it right after the plain one was looked for.
  const { statSync, openSync } = fs;
  t.after(() => Object.assign(fs, { statSync, openSync }));
  const during = (name) => {
    pack(a);
    fs[name] = (file, ...args) => {
      if (file === a && !fs.existsSync(a)) {
        Object.assign(fs, { statSync, openSync });
        try { return fs[name](file, ...args); } finally { unpack(a); }
      }
      return { statSync, openSync }[name](file, ...args);
    };
  };
  unpack(a);
  during('statSync');
  assert.match(await summary(), /^Done/);
  during('openSync');
  assert.equal((await readCodexConversation(a)).turns.length, 2);
});

test('a compressed rollout that cannot be read is reported, and the others stay', { skip }, async (t) => {
  const cut = (file) => fs.truncateSync(`${file}.zst`, fs.statSync(`${file}.zst`).size - 5);
  // Node.js 22 ends without an error where the file does.
  const lenient = () => setUnpacker(t, (options) => createZstdDecompress({ ...options, finishFlush: zlib.constants.ZSTD_e_flush }));
  for (const [label, damage, reason] of [
    ['cut off', cut, /^Z_BUF_ERROR$/],
    ['cut off, as Node.js 22 sees it', (file) => { cut(file); lenient(); }, /^Z_BUF_ERROR$/],
    ['empty, as Node.js 22 sees it', (file) => { fs.truncateSync(`${file}.zst`); lenient(); }, /^Z_BUF_ERROR$/],
    ['empty', (file) => fs.truncateSync(`${file}.zst`), /^Z_BUF_ERROR$/],
    ['not zstd', (file) => fs.writeFileSync(`${file}.zst`, 'something else'), /^ZSTD_error/],
    ['Node.js without zstd', () => setUnpacker(t, undefined), /^zstd: Node\.js 22\.15\+$/],
  ]) {
    const { files, collect } = codexHome(t, { bad: { records: FAILED }, unread: { records: FAILED, unread: 1 }, good: { records: ANSWERED, days: 1 } });
    for (const file of [files.bad, files.unread]) {
      pack(file);
      const { mtime } = fs.statSync(`${file}.zst`);
      damage(file);
      fs.utimesSync(`${file}.zst`, mtime, mtime);
    }
    const result = await collect();
    const tasks = Object.fromEntries(result.tasks.map((task) => [task.rawId, task]));
    assert.deepEqual([result.state, result.readFailed, result.lasting], ['partial', 2, 2], label);
    assert.match(result.readError, reason, label);
    assert.match(tasks.good.summary, /^Done/, label);
    // What the database knows still counts.
    assert.deepEqual([tasks.bad.status, tasks.unread.status], ['done', 'attention'], label);
    assert.match((await readCodexConversation(files.bad)).failed, reason, label);
    const count = countUnpacking(t);
    assert.deepEqual([(await collect()).lasting, count.n], [2, 0], `${label}: trying again cannot help`);
    assert.equal(isBusy({ tasks: [], adapters: { Codex: result } }), false, label);
    setUnpacker(t, createZstdDecompress);
  }

  // Missing rights can come back without the file changing.
  if (process.platform === 'win32' || process.getuid() === 0) return;
  const { files: { a }, collect } = codexHome(t, { a: { records: ANSWERED } });
  pack(a);
  fs.chmodSync(`${a}.zst`, 0);
  const denied = await collect();
  assert.deepEqual([denied.readFailed, denied.lasting, denied.readError], [1, 0, 'EACCES']);
  assert.equal(isBusy({ tasks: [], adapters: { Codex: denied } }), true);
  fs.chmodSync(`${a}.zst`, 0o600);
  assert.match((await collect()).tasks[0].summary, /^Done/);
});

test('a huge rollout is read from its end within limits, while the server goes on', { skip }, async (t) => {
  const { unpackEnds } = await import('../src/adapters/zstd.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-zst-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'r.jsonl.zst');
  const line = JSON.stringify({ type: 'x', text: 'y'.repeat(1000) }) + '\n';
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from('{"type":"first"}\n' + line.repeat(200_000) + '{"type":"last"}\n')));

  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  t.after(() => clearInterval(timer));
  const { head, tail: read } = await unpackEnds(file, { head: 100_000, tail: 1024 * 1024 });
  clearInterval(timer);
  assert.ok(ticks > 0, 'the main thread was free in between');
  const tail = read({ relevant: () => true, want: 1 });
  assert.deepEqual([tail.records.at(-1).type, tail.complete, tail.records.length < 100], ['last', false, true]);
  // Only the end stays in memory. Reading further back stops at the limit.
  const all = read({ relevant: () => false, maxBytes: 1024 * 1024, hardMaxBytes: 1024 * 1024 });
  assert.deepEqual([all.complete, all.capped], [false, true]);
  const before = read({ relevant: () => false, maxBytes: 8 * 1024 * 1024, hardMaxBytes: 8 * 1024 * 1024 });
  assert.ok(before.lines < 2000, 'what comes before is not kept');
  const start = head(Infinity, Infinity);
  assert.deepEqual([start[0], start.length < 100, head(50, 1).length], ['{"type":"first"}', true, 1]);
  await assert.rejects(unpackEnds(file, { head: 0, tail: 1024, maxBytes: 10 * 1024 * 1024 }), { code: 'EFBIG' });
});

test('the size stated in a compressed file is understood for every length it can have', { skip }, async (t) => {
  const { unpackEnds } = await import('../src/adapters/zstd.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-zst-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'r.jsonl.zst');
  setUnpacker(t, (options) => createZstdDecompress({ ...options, finishFlush: zlib.constants.ZSTD_e_flush }));
  for (const length of [20, 255, 256, 300, 65791, 65792, 70_000, 5_000_000]) {
    const line = `{"a":"${'x'.repeat(length - 8)}"}`;
    const packed = zlib.zstdCompressSync(Buffer.from(line));
    fs.writeFileSync(file, packed);
    assert.equal((await unpackEnds(file, { head: 0, tail: 8 * 1024 * 1024 })).tail({ relevant: () => true }).records.length, 1, `${length}`);
    fs.writeFileSync(file, packed.subarray(0, -4));
    await assert.rejects(unpackEnds(file, { head: 0, tail: 8 * 1024 * 1024 }), { code: 'Z_BUF_ERROR' }, `${length}, cut off`);
  }
});

test('a whole conversation is the same for a hand-off, compressed or not', { skip }, async (t) => {
  const { files: { a } } = codexHome(t, { a: { records: ANSWERED } });
  const text = (...records) => records.map((r) => `${JSON.stringify(r)}\n`).join('');
  const ask = (message) => event('user_message', { message });
  const reply = (message) => event('agent_message', { message });
  const noise = text({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: 'n'.repeat(1024 * 1024) } });
  const read = async () => {
    const all = await readCodexConversation(a, { all: true });
    return { all, digest: conversationDigest(all.turns, all), view: await readCodexConversation(a) };
  };
  // Few but long records: then up to 64 MB of the end are searched.
  const long = text({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: 'n'.repeat(5 * 1024 * 1024) } });
  for (const [label, content, gap, missed, first = 'GOAL', failed = null] of [
    ['whole', text(ask('GOAL'), ...Array.from({ length: 70 }, (_, i) => reply(`r${i}`))), false, 0],
    ['a message that is not understood', text(ask('GOAL'), event('user_message', { content: 'x' }), reply('ok')), false, 1],
    ['a broken line', `${text(ask('GOAL'))}{"type":"ev\n${text(reply('ok'))}`, false, 1],
    ['a last line without its end', `${text(ask('GOAL'), reply('ok'))}{"type":"ev`, false, 0],
    ['too large', text(ask('GOAL'), ask('BETWEEN')) + noise.repeat(70) + text(ask('LAST'), reply('ok')), true, 0],
    ['barely too large', noise.repeat(2) + text(ask('GOAL')) + noise.repeat(31) + text(reply('ok')), false, 0],
    ['too large, first prompt out of reach', noise.repeat(5) + text(ask('GOAL')) + noise.repeat(40) + text(ask('LAST'), reply('ok')), true, 0, 'LAST'],
    ['less than 64 MB before the end', long.repeat(7) + text(ask('GOAL')) + long.repeat(8), true, 0],
    ['more than 64 MB before the end', long + text(ask('GOAL')) + long.repeat(14), true, 0, undefined, 'format'],
  ]) {
    fs.writeFileSync(a, content);
    const plain = await read();
    assert.deepEqual([plain.all.failed, plain.all.gap, plain.all.missed, plain.all.turns[0]?.text], [failed, gap, missed, failed ? undefined : first], label);
    pack(a);
    assert.deepEqual(await read(), plain, label);
    fs.rmSync(`${a}.zst`);
  }

  // The start of a large file is read after its end. Codex may compress it in between.
  fs.writeFileSync(a, text(ask('GOAL')) + noise.repeat(34) + text(ask('LAST')));
  const expected = await read();
  const { openSync } = fs;
  t.after(() => Object.assign(fs, { openSync }));
  let opened = 0;
  fs.openSync = (file, ...args) => {
    if (file === a && ++opened === 2) { fs.openSync = openSync; pack(a); }
    return openSync(file, ...args);
  };
  assert.deepEqual(await readCodexConversation(a, { all: true }), expected.all);
  assert.equal(opened, 2);
  assert.ok(!fs.existsSync(a));
  setUnpacker(t, undefined);
  assert.match((await readCodexConversation(a, { all: true })).failed, /^zstd/);
});

test('what was read before stays when a compressed rollout can no longer be read', { skip }, async (t) => {
  const { files: { a }, collect } = codexHome(t, { a: { records: ANSWERED } });
  const look = async () => {
    const { tasks: [task], readFailed, lasting, readError } = await collect();
    return [/^Done/.test(task.summary), task.lastSettings.permissionMode, readFailed, lasting, readError];
  };
  await collect();
  // The plain one was read, but this Node.js cannot unpack.
  pack(a);
  setUnpacker(t, undefined);
  assert.deepEqual(await look(), [true, 'readonly', 1, 1, 'zstd: Node.js 22.15+']);
  setUnpacker(t, createZstdDecompress);
  fs.utimesSync(`${a}.zst`, 1.7e9, 1.7e9);
  assert.deepEqual(await look(), [true, 'readonly', 0, 0, undefined]);
  const good = fs.readFileSync(`${a}.zst`);
  fs.writeFileSync(`${a}.zst`, good.subarray(0, -5));
  for (let i = 0; i < 2; i++) assert.deepEqual(await look(), [true, 'readonly', 1, 1, 'Z_BUF_ERROR']);
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    // Another problem with a changed file may go away by itself.
    fs.appendFileSync(`${a}.zst`, 'x');
    fs.chmodSync(`${a}.zst`, 0);
    assert.deepEqual(await look(), [true, 'readonly', 1, 0, 'EACCES']);
    fs.chmodSync(`${a}.zst`, 0o600);
  }
  fs.writeFileSync(`${a}.zst`, good);
  assert.deepEqual(await look(), [true, 'readonly', 0, 0, undefined]);
});

test('a compressed rollout that was never read does not tell a permission', { skip }, async (t) => {
  const { files: { a }, collect } = codexHome(t, { a: { records: ANSWERED } });
  pack(a);
  const good = fs.readFileSync(`${a}.zst`);
  fs.writeFileSync(`${a}.zst`, good.subarray(0, -5));
  const settings = async () => (await collect()).tasks[0].lastSettings;
  assert.deepEqual(await settings(), { model: '', reasoningEffort: '', permissionMode: '', unknown: true });
  fs.writeFileSync(`${a}.zst`, good);
  const { permissionMode, unknown } = await settings();
  assert.deepEqual([permissionMode, unknown], ['readonly', undefined]);
});

test('a damaged compressed rollout does not keep the server busy', { skip }, (t) => {
  const { files: { a } } = codexHome(t, { a: { records: ANSWERED } });
  pack(a);
  fs.truncateSync(`${a}.zst`, 20);
  fs.utimesSync(`${a}.zst`, 1.7e9, 1.7e9);
  const home = path.dirname(a);
  const src = new URL('../src/', import.meta.url).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { collectAllTasks } = await import('${src}adapters/index.mjs');
    const { isBusy } = await import('${src}poll-pace.mjs');
    const collected = await collectAllTasks();
    console.log(JSON.stringify([collected.adapters.Codex.readFailed, isBusy(collected)]));`],
  { env: { ...process.env, HOME: home, CODEX_HOME: home }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), [1, false]);
});
