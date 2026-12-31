import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchClaudeTasks } from '../src/adapters/claude.mjs';
import { applyTaskMeta, readConversation } from '../src/adapters/index.mjs';
import { attachHandoffs, buildHandoff } from '../src/handoff.mjs';
import { Scheduler, attachScheduledTasks, publicTask } from '../src/scheduler.mjs';
import { Recovery } from '../src/recovery.mjs';

const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();

/** The desktop app went on with the conversation `old`, last used 50 minutes ago, as `now`. */
function home(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef 이어짐-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const appDir = path.join(homeDir, 'app');
  const dir = path.join(homeDir, 'projects', 'demo');
  const save = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const write = (id, records, folder = dir) => save(path.join(folder, `${id}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const turn = (id, type, text, minutesAgo) => ({ type, sessionId: id, uuid: `${type}-${minutesAgo}`, timestamp: at(minutesAgo),
    message: { role: type, ...(type === 'assistant' && { stop_reason: 'end_turn' }), content: [{ type: 'text', text }] } });
  const link = (id, ...sessions) => ({ type: 'derived-from', sessionId: id,
    sessions: sessions.map(([via, from, started]) => ({ type: 'claude_code_session', via, id: from, started })) });
  const talk = (id) => [turn(id, 'user', 'Plan it', 60), turn(id, 'assistant', 'Planned', 50)];
  const record = (data, name = 'one') => save(path.join(appDir, 'account', 'org', `local_${name}.json`), JSON.stringify(data));
  const goOn = (id, from) => write(id, [link(id, ['fork', from], ['launch', from, id]), ...talk(id),
    turn(id, 'user', 'Go on', 5), turn(id, 'assistant', 'Done', 4)]);
  write('old', talk('old'));
  goOn('now', 'old');
  record({ cliSessionId: 'now', priorCliSessionIds: ['old'], priorCliSessionLeftAt: { old: Date.now() - 50 * 60000 } });
  return { homeDir, dir, write, save, turn, link, talk, record, goOn,
    fetch: async (options) => Object.fromEntries((await fetchClaudeTasks({ homeDir, appDir, agents: null, ...options })).tasks.map((task) => [task.rawId, task])) };
}

test('a conversation that the app went on with under a new ID is one card', async (t) => {
  const h = home(t);
  const tasks = await h.fetch();
  assert.deepEqual(Object.keys(tasks), ['now']);
  assert.equal(tasks.now.parentId, undefined, 'it is not its own subsession');
  assert.deepEqual(tasks.now.formerIds, ['claude:old']);
  assert.equal(tasks.now.lastUserPrompt, 'Go on');

  // Several times in a row, and with a copy that kept the old ID in what it copied.
  h.write('third', [...h.talk('now'), h.turn('now', 'user', 'Go on', 5), h.turn('now', 'assistant', 'Done', 4), h.turn('third', 'user', 'More', 2)]);
  h.record({ cliSessionId: 'third', priorCliSessionIds: ['old', 'now'],
    priorCliSessionLeftAt: { old: Date.now() - 50 * 60000, now: Date.now() - 4 * 60000 } });
  const next = await h.fetch();
  assert.deepEqual(Object.keys(next), ['third']);
  assert.deepEqual(next.third.formerIds, ['claude:now', 'claude:old']);
  assert.equal(next.third.parentId, undefined);
});

test('the old record keeps its card when the new one does not cover it', async (t) => {
  const both = ['now', 'old'];
  const cases = {
    'without a record of the app': (h) => h.record({ cliSessionId: 'now' }),
    'a fork that the app lists apart': (h) => { h.record({ cliSessionId: 'now' }); h.record({ cliSessionId: 'old' }, 'two'); },
    'no time of leaving': (h) => h.record({ cliSessionId: 'now', priorCliSessionIds: ['old'], priorCliSessionLeftAt: { old: 'x' } }),
    'went on elsewhere': (h) => h.write('old', [...h.talk('old'), h.turn('old', 'user', 'In a terminal', 20)]),
    'the end is missing': (h) => h.write('now', [h.link('now', ['fork', 'old']), h.turn('now', 'user', 'Plan it', 60)]),
    'the new one cannot be read': (h) => h.write('now', [h.link('now', ['fork', 'old']), ...h.talk('now'), { type: 'assistant', uuid: 'x', timestamp: at(1), message: { role: 'assistant' } }]),
    'records that name each other': (h) => {
      const talk = h.talk('old');
      h.write('old', talk);
      h.write('now', talk.map((r) => ({ ...r, sessionId: 'now' })));
      const priorCliSessionLeftAt = { old: Date.now(), now: Date.now() };
      h.record({ cliSessionId: 'now', priorCliSessionIds: ['old'], priorCliSessionLeftAt });
      h.record({ cliSessionId: 'old', priorCliSessionIds: ['now'], priorCliSessionLeftAt }, 'two');
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const h = home(t);
    change(h);
    assert.deepEqual(Object.keys(await h.fetch()).sort(), both, name);
  }
  const live = new Map([['old', { status: 'busy', checkedAt: Date.now() }]]);
  assert.deepEqual(Object.keys(await home(t).fetch({ agents: live })).sort(), both, 'the CLI works in it');
  assert.deepEqual(Object.keys(await home(t).fetch({ inUse: (id) => id === 'claude:old' })).sort(), both, 'messages wait in it');
  const h = home(t);
  h.save(path.join(h.dir, 'now.jsonl'), '');
  assert.deepEqual(Object.keys(await h.fetch()), ['old'], 'an empty new record');
});

test('subsessions, subagents and the starter of the old ID go over to the card', async (t) => {
  const h = home(t);
  h.write('starter', h.talk('starter'));
  h.write('old', [h.link('old', ['launch', 'starter', 'old']), ...h.talk('old')]);
  h.write('child', [h.link('child', ['launch', 'old', 'child']), ...h.talk('child')]);
  h.write('agent-a', [h.turn('old', 'user', 'Work a', 55), h.turn('old', 'assistant', 'Done', 52)], path.join(h.dir, 'old', 'subagents'));
  h.write('agent-b', [h.turn('now', 'user', 'Work b', 5), h.turn('now', 'assistant', 'Done', 4)], path.join(h.dir, 'now', 'subagents'));
  const tasks = await h.fetch();
  assert.deepEqual(Object.keys(tasks).sort(), ['child', 'now', 'starter']);
  assert.equal(tasks.now.parentId, 'claude:starter');
  assert.equal(tasks.child.parentId, 'claude:now');
  // Their IDs stay, since what was confirmed is stored under them.
  assert.deepEqual(tasks.now.workers.map((w) => [w.id, w.title]).sort(),
    [['worker:now:agent-b.jsonl', 'Work b'], ['worker:old:agent-a.jsonl', 'Work a']]);
});

test('what the user wrote under the old ID stays, its state does not', async (t) => {
  const { now } = await home(t).fetch();
  const old = { note: 'Mine', customTitle: 'My title', epicId: 'epic_1', archived: true, statusOverride: 'done', acknowledgedAt: Date.now() };
  const show = (own) => {
    const taskMeta = { 'claude:old': old, ...(own && { 'claude:now': own }) };
    const before = structuredClone(taskMeta);
    const { note, customTitle, title, epicId, archived, status } = applyTaskMeta(now, { taskMeta });
    assert.deepEqual(taskMeta, before);
    return { note, customTitle, title, epicId, archived, status };
  };
  const open = { archived: false, status: now.status };
  assert.deepEqual(show(), { note: 'Mine', customTitle: 'My title', title: 'My title', epicId: 'epic_1', ...open });
  assert.deepEqual(show({ note: '' }), { note: '', customTitle: 'My title', title: 'My title', epicId: 'epic_1', ...open }, 'cleared here');
  assert.deepEqual(show({ note: 'New', customTitle: null, epicId: null }),
    { note: 'New', customTitle: null, title: now.title, epicId: null, ...open });
});

test('hand-offs and interrupted runs follow the session to its new ID', async (t) => {
  const { now } = await home(t).fetch();
  const other = { id: 'codex:x', agent: 'Codex', status: 'done' };
  attachHandoffs([now, other], { taskMeta: { 'claude:old': null, 'codex:x': { handoffFrom: { id: 'claude:old', agent: 'Claude', to: 'Codex', at: 1 } } } });
  assert.deepEqual(other.handoff.from, { id: 'claude:now', agent: 'Claude', listed: true });
  assert.equal(now.handoff.to.id, 'codex:x');
  const received = { ...now, handoff: undefined };
  attachHandoffs([received, other], { taskMeta: { 'claude:old': { handoffFrom: { id: 'codex:x', agent: 'Codex', to: 'Claude', at: 1 } } } });
  assert.equal(received.handoff.from.id, 'codex:x');

  const journal = new Recovery(path.join(os.tmpdir(), 'unused'));
  journal.read = () => [{ id: 'r', task: 'claude:old', agent: 'Claude', cwd: os.tmpdir(), start: 1, sent: 1, ended: 2, owner: { pid: 1 } }];
  const cards = [now];
  journal.attach(cards, { taskMeta: {} });
  assert.deepEqual(cards, [now], 'no card for a session that went on');
  const missing = [other];
  journal.attach(missing, { taskMeta: {} });
  assert.equal(missing.length, 2, 'one that is gone is still told');
});

test('the card reads the whole conversation, and what was copied once', async (t) => {
  const h = home(t);
  const early = [h.turn('old', 'user', 'First', 90), h.turn('old', 'assistant', 'Early', 80)];
  const talk = h.talk('old');
  h.write('old', [...early, ...talk, h.turn('old', 'user', 'Typo', 49.95)]);
  // Long enough that nothing of the start is read for the list.
  const more = Array.from({ length: 200 }, (_, i) => h.turn('now', i % 2 ? 'assistant' : 'user', `${i} ${'x'.repeat(2000)}`, 40 - i / 10));
  const copies = talk.map((r) => ({ ...r, sessionId: 'now' }));
  h.write('now', [...copies, h.turn('now', 'user', 'Fixed', 45)]);
  const texts = async (options) => (await readConversation((await h.fetch()).now, options)).turns.map((turn) => turn.text);
  const whole = ['First', 'Early', 'Plan it', 'Planned', 'Typo', 'Fixed'];
  assert.deepEqual(await texts(), whole);
  assert.deepEqual(await texts({ all: true }), whole, 'without a word from the app nothing is left out');
  h.record({ cliSessionId: 'now', priorCliSessionIds: ['old'], priorCliSessionLeftAt: { old: Date.now() - 45 * 60000 },
    rewindEdges: [{ parent: 'old', child: 'now', forkPoint: talk[1].uuid }] });
  const kept = whole.filter((text) => text !== 'Typo');
  assert.deepEqual(await texts({ all: true }), kept, 'another agent does not get what was taken back');
  h.write('now', [...copies, h.link('now', ['fork', 'old']), h.turn('now', 'user', 'Fixed', 45), ...more]);
  const long = await h.fetch();
  assert.deepEqual(Object.keys(long), ['now'], 'still one card');
  assert.equal(long.now.title, 'First');
  assert.deepEqual((await texts({ all: true })).slice(0, 5), kept);
  assert.equal((await texts()).length, 50);
});

test('the note stays when the old record is deleted, and unclear records keep every card', async (t) => {
  const h = home(t);
  fs.rmSync(path.join(h.dir, 'old.jsonl'));
  const { now } = await h.fetch();
  assert.deepEqual(now.formerIds, ['claude:old']);
  assert.equal((await readConversation(now, { all: true })).gap, true, 'its start may be missing');
  assert.equal((await readConversation(now)).partial, true);
  assert.equal(applyTaskMeta(now, { taskMeta: { 'claude:old': { note: 'Mine' } } }).note, 'Mine');

  const two = home(t);
  two.goOn('other', 'old');
  two.record({ cliSessionId: 'other', priorCliSessionIds: ['old'], priorCliSessionLeftAt: { old: Date.now() } }, 'two');
  assert.deepEqual(Object.keys(await two.fetch()).sort(), ['now', 'old', 'other']);
});

test('a copied subagent keeps its ID, and a scheduled run gets no second card', async (t) => {
  const h = home(t);
  const work = [h.turn('old', 'user', 'Work', 55), h.turn('old', 'assistant', 'Done', 52)];
  h.write('agent-a', work, path.join(h.dir, 'old', 'subagents'));
  h.write('agent-a', work.map((r) => ({ ...r, sessionId: 'now' })), path.join(h.dir, 'now', 'subagents'));
  const { now } = await h.fetch();
  assert.deepEqual(now.workers.map((w) => w.id), ['worker:old:agent-a.jsonl']);

  const run = { id: 'r', taskId: 'claude:old', name: 'Nightly', agent: 'Claude', cwd: '/x', claimed: 1, end: Date.now(), status: 'done' };
  const tasks = [now];
  attachScheduledTasks({ db: { runs: [run] }, results: new Map([['r', { lastMessage: 'ok' }]]) }, tasks, { taskMeta: {}, settings: {} }, () => false);
  assert.deepEqual(tasks, [now]);
  assert.equal(now.scheduleRunId, 'r');
  assert.deepEqual(publicTask(now).formerIds, ['claude:old']);
  // Going on with it is how the user finds out how an unknown run ended.
  const unknown = { store: {}, live: new Map(), db: { runs: [{ ...run, status: 'unknown', workBranch: 'b', cwd: os.tmpdir() }] } };
  assert.equal(Scheduler.prototype.protectedTask.call(unknown, { ...now, cwd: os.tmpdir() }), false);
});

test('open windows reach the session under its old ID, and waiting messages keep the old card', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef renamed-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode == null && !child.signalCode) { child.kill(); await once(child, 'exit'); }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const part of ['src', 'public', 'package.json']) fs.cpSync(part, path.join(dir, part), { recursive: true });
  const h = home(t);
  const appDir = path.join(dir, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
  fs.cpSync(path.join(h.homeDir, 'projects'), path.join(dir, '.claude', 'projects'), { recursive: true });
  fs.cpSync(path.join(h.homeDir, 'app'), appDir, { recursive: true });
  const queue = { held: 'question', items: [{ id: 'a', prompt: 'waiting' }] };
  const store = path.join(dir, 'data', 'store.json');
  h.save(store, JSON.stringify({ epics: [], taskMeta: { 'claude:old': { note: 'Mine', queue } }, settings: { notifyMacOS: false } }));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: '/usr/bin:/bin', AGENTCLEF_NOTIFY: 'off' } });
  const origin = `http://127.0.0.1:${port}`;
  const call = async (target, method = 'GET', body) => {
    const res = await fetch(origin + target, { method, headers: { 'content-type': 'application/json', origin }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const until = async (check) => {
    for (let i = 0; i < 400; i++) {
      const tasks = await call('/api/state').then((r) => r.data.tasks || [], () => []);
      if (check(tasks.map((x) => x.id).sort().join())) return tasks;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return assert.fail('timed out');
  };
  await until((ids) => ids === 'claude:now,claude:old');
  assert.equal((await call('/api/tasks/claude%3Aold/queue/a', 'DELETE')).data.item.prompt, 'waiting');
  const [card] = await until((ids) => ids === 'claude:now');
  assert.equal(card.note, 'Mine');
  const { status, data } = await call('/api/tasks/claude%3Aold/conversation');
  assert.equal(status, 200);
  assert.deepEqual(data.turns.map((turn) => turn.text), ['Plan it', 'Planned', 'Go on', 'Done']);
  await call('/api/tasks/claude%3Aold', 'PATCH', { note: 'Newer' });
  assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).taskMeta['claude:now'].note, 'Newer');
});

test('the order of several old IDs is that of leaving them, however the records list them', async (t) => {
  const h = home(t);
  const talk = (id, start) => [h.turn(id, 'user', `${id} asks`, start), h.turn(id, 'assistant', `${id} answers`, start - 1)];
  const [a, b, c] = [talk('old', 90), talk('mid', 60), talk('now', 30)];
  h.write('old', a);
  h.write('mid', [...a.slice(1), ...b]);
  h.write('now', [...b.slice(1), ...c]);
  const left = { old: Date.now() - 80 * 60000, mid: Date.now() - 50 * 60000 };
  const check = async (name) => {
    const { now, ...rest } = await h.fetch();
    assert.deepEqual([Object.keys(rest), now.formerIds], [[], ['claude:mid', 'claude:old']], name);
    assert.deepEqual((await readConversation(now, { all: true })).turns.map((turn) => turn.text),
      ['old asks', 'old answers', 'mid asks', 'mid answers', 'now asks', 'now answers'], name);
  };
  h.record({ cliSessionId: 'now', priorCliSessionIds: ['mid', 'old'], priorCliSessionLeftAt: left });
  await check('latest first');
  h.record({ cliSessionId: 'now', priorCliSessionIds: ['mid'], priorCliSessionLeftAt: left });
  h.record({ cliSessionId: 'mid', priorCliSessionIds: ['old'], priorCliSessionLeftAt: left }, 'two');
  await check('in two records');
  h.record({ cliSessionId: 'now', priorCliSessionIds: ['old', 'mid'], priorCliSessionLeftAt: left });
  await check('one account is behind');
});

test('a hand-off leaves out and counts what was sent again, and nothing else', async (t) => {
  const h = home(t);
  const say = (id, minutesAgo, ...texts) => texts.map((text, i) => ({ ...h.turn(id, /^[a-z]/.test(text) ? 'assistant' : 'user', text, minutesAgo - i), uuid: text }));
  const start = say('old', 60, 'P', 'pa');
  const read = async (transcripts, ...edits) => {
    for (const [id, records] of Object.entries(transcripts)) h.write(id, records);
    h.record({ cliSessionId: 'now', priorCliSessionIds: Object.keys(transcripts).filter((id) => id !== 'now'),
      priorCliSessionLeftAt: { old: Date.now() - 45 * 60000, mid: Date.now() - 25 * 60000 },
      rewindEdges: [null, { parent: 'old' }, ...edits.map(([parent, child, forkPoint]) => ({ parent, child, forkPoint }))] });
    const { turns, replaced, gap, missed } = await readConversation((await h.fetch()).now, { all: true });
    assert.deepEqual([gap, missed], [false, 0]);
    return { said: turns.map((turn) => turn.text).join(), replaced, turns };
  };
  const old = [...start, ...say('old', 50, 'Q', 'qa')];
  const now = say('now', 20, 'N', 'na');
  const edited = await read({ old, now: [...start, ...now] }, ['old', 'now', 'pa']);
  assert.deepEqual([edited.said, edited.replaced], ['P,pa,N,na', 2]);
  assert.match(buildHandoff({ ...edited, agent: 'Claude', lang: 'en' }).context, /2 messages in between left out/);
  // Of a message that held only a picture, the answer goes too.
  const [asked, answer] = say('old', 50, 'Q', 'qa');
  asked.message.content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }];
  const picture = await read({ old: [...start, asked, answer], now: [...start, ...now] }, ['old', 'now', 'pa']);
  assert.deepEqual([picture.said, picture.replaced], ['P,pa,N,na', 1]);
  // Only what came after a compaction is copied.
  const compacted = await read({ old: [...old, ...say('old', 48, 'X')], now }, ['old', 'now', 'qa']);
  assert.deepEqual([compacted.said, compacted.replaced], ['P,pa,Q,qa,N,na', 1]);
  // The ID changed without an edit, or the app names a record that is not there.
  for (const edits of [[], [['old', 'now', 'gone']], [['old', 'elsewhere', 'pa']]]) {
    const { said, replaced } = await read({ old, now: [...start, ...now] }, ...edits);
    assert.deepEqual([said, replaced], ['P,pa,Q,qa,N,na', 0]);
  }
  // The second edit went back further than the first.
  const mid = [...old, ...say('mid', 40, 'M', 'ma')];
  const twice = await read({ old, mid, now: [...start, ...now] }, ['old', 'mid', 'qa'], ['mid', 'now', 'pa']);
  assert.deepEqual([twice.said, twice.replaced], ['P,pa,N,na', 4]);
  // After an edit that was taken back, the ID changed once more without one.
  const later = await read({ old, now }, ['old', 'mid', 'pa'], ['old', 'now', 'pa'], ['old', 'now', undefined]);
  assert.deepEqual([later.said, later.replaced], ['P,pa,Q,qa,N,na', 0]);
  // The last record that is kept stands right before the place where reading goes on with the next part.
  const [first] = say('old', 60, 'P');
  const wide = (n) => ({ ...first, uuid: 'wide', type: 'attachment', message: undefined, text: 'x'.repeat(n) });
  const size = (records) => records.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)) + 1, 0);
  const [, last] = start;
  const { uuid, ...rest } = last;
  const ending = { ...rest, uuid }; // its ID at the very end
  const far = [first, wide(4 * 1024 * 1024 - size([first, wide(0), ending]) - 20), ending, ...old.slice(2)];
  const split = await read({ old: far, now }, ['old', 'now', 'pa']);
  assert.deepEqual([split.said, split.replaced], ['P,pa,N,na', 2]);
  // The user took the first edit back and went on with the first version.
  const back = await read({ old, mid: [...start, ...say('mid', 40, 'M', 'ma')], now: [...old, ...now] }, ['old', 'mid', 'pa']);
  assert.ok(back.said.startsWith('P,pa,Q,qa') && back.said.endsWith('N,na'));
});

test('the tokens of a card are those of all its records, and what was copied counts once', async (t) => {
  const h = home(t);
  const write = (id, records) => h.write(id, records.map((r) => ({ ...r, sessionId: id })));
  // One response of 100 cached tokens and `out` others is written once per content block.
  const answer = (name, out, minutesAgo, { blocks = 1, cached = 100, id = `msg-${name}` } = {}) => Array.from({ length: blocks }, (_, i) => {
    const record = h.turn('x', 'assistant', name, minutesAgo);
    return { ...record, uuid: `${name}-${i}`, message: { ...record.message, ...(id && { id }), usage: { output_tokens: out, cache_read_input_tokens: cached } } };
  });
  const ask = (minutesAgo) => h.turn('x', 'user', 'Ask', minutesAgo);
  const tokens = async () => { const { now } = await h.fetch(); return [now.tokensUsed, now.tokensCached]; };
  const left = { old: Date.now() - 50 * 60000, mid: Date.now() - 25 * 60000 };
  const goOn = (...ids) => h.record({ cliSessionId: 'now', priorCliSessionIds: ids, priorCliSessionLeftAt: left });
  const own = [ask(5), ...answer('own', 7, 4)];

  // An ordinary session.
  const early = [ask(90), ...answer('early', 1, 80, { blocks: 2 })];
  const kept = answer('kept', 2, 60, { blocks: 3 });
  write('old', [...early, ask(61), ...kept, ask(56), ...answer('replaced', 4, 55)]);
  h.record({ cliSessionId: 'old' });
  const { old } = await h.fetch();
  assert.deepEqual([old.tokensUsed, old.tokensCached], [307, 300]);

  // Only some blocks were copied. What was sent again had been answered, so that answer was paid for too.
  goOn('old');
  write('now', [ask(61), ...kept.slice(1), ...own]);
  assert.deepEqual(await tokens(), [414, 400]);
  // The app can also set the usage in its copies to zero.
  write('now', [ask(61), ...answer('kept', 0, 60, { blocks: 3, cached: 0 }), ...own]);
  assert.deepEqual(await tokens(), [414, 400]);
  // Where the two differ, the higher one counts, whichever record has it.
  for (const [out, cached, expected] of [[1, 50, [414, 400]], [6, 150, [468, 450]]]) {
    write('now', [ask(61), ...answer('kept', out, 60, { cached }), ...own]);
    assert.deepEqual(await tokens(), expected);
  }
  // Without an ID of the response, that of the record tells.
  const nameless = answer('nameless', 5, 58, { id: null, blocks: 2 });
  write('old', [...early, ask(61), ...kept, ...nameless]);
  write('now', [ask(61), ...kept, ...nameless, ...own]);
  assert.deepEqual(await tokens(), [520, 500]);

  // Several old records, each with copies of the one before.
  const mid = answer('mid', 8, 30);
  write('mid', [ask(61), ...kept, ask(31), ...mid]);
  write('now', [ask(61), ...kept, ...mid, ...own]);
  goOn('old', 'mid');
  assert.deepEqual(await tokens(), [628, 600]);
  const lower = answer('kept', 1, 60, { cached: 50 });
  write('mid', [ask(61), ...lower, ask(31), ...mid]);
  assert.deepEqual(await tokens(), [628, 600], 'the higher one stays when a lower one was read before');
  fs.appendFileSync(path.join(h.dir, 'now.jsonl'), answer('next', 9, 3).map((r) => JSON.stringify({ ...r, sessionId: 'now' }) + '\n').join(''));
  assert.deepEqual(await tokens(), [737, 700]);

  // A sum without one of them would be too low, so none is shown, as with a record that is not read to its end.
  const file = path.join(h.dir, 'old.jsonl');
  fs.chmodSync(file, 0);
  assert.deepEqual(await tokens(), [0, 0], 'cannot be read');
  fs.chmodSync(file, 0o600);
  assert.deepEqual(await tokens(), [737, 700]);
  fs.rmSync(file);
  assert.deepEqual(await tokens(), [0, 0], 'deleted');
});

test('a long old record is read over several refreshes, and no partial sum is shown', async (t) => {
  const h = home(t);
  const write = (id, records) => h.write(id, records.map((r) => ({ ...r, sessionId: id })));
  const answer = (name, minutesAgo) => { const r = h.turn('x', 'assistant', name, minutesAgo); return { ...r, message: { ...r.message, id: name, usage: { output_tokens: 10 } } }; };
  const filler = Array.from({ length: 40 }, (_, i) => ({ type: 'attachment', uuid: `f${i}`, data: 'x'.repeat(1024 * 1024) }));
  write('old', [h.turn('old', 'user', 'Ask', 61), answer('a', 60), ...filler, answer('b', 51)]);
  write('now', [h.turn('now', 'user', 'Go on', 5), answer('c', 4)]);
  assert.equal((await h.fetch()).now.tokensUsed, 0);
  assert.equal((await h.fetch()).now.tokensUsed, 30);
});
