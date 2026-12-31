import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fetchClaudeTasks, extractClaudeUsage, readClaudeConversation } from '../src/adapters/claude.mjs';
import { parseClaudeAgents } from '../src/adapters/claude-status.mjs';
import { fetchCodexTasks } from '../src/adapters/codex.mjs';
import { readScript } from '../src/adapters/codex-approvals.mjs';
import { fetchAntigravityTasks } from '../src/adapters/antigravity.mjs';
import { readTokenUsage, tokenBudget } from '../src/adapters/token-usage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const servers = new Map(); // app copy -> child
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-status-'));
  // One hook: a server that still writes would make the removal fail and then outlive the test.
  t.after(async () => {
    const child = servers.get(dir);
    if (child && child.exitCode == null && !child.signalCode) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

function write(file, records, ageSec = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const when = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(file, when, when);
}

// ---------- Claude records ----------
let seq = 0;
const user = (content, extra = {}) => ({ type: 'user', uuid: `u${++seq}`, version: '9.9.9', message: { role: 'user', content }, ...extra });
const result = (id, content = 'ok') => user([{ type: 'tool_result', tool_use_id: id, content }]);
const call = (id, name, input = {}, messageId = `m-${id}`) => ({ type: 'assistant', uuid: `a${++seq}`,
  message: { role: 'assistant', id: messageId, stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } });
const reply = (text, extra = {}) => ({ type: 'assistant', uuid: `a${++seq}`,
  message: { role: 'assistant', id: `m${++seq}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...extra });
const BASH = { command: 'npm test' };

async function claude(t, records, { age = 0, agent } = {}) {
  const homeDir = tempDir(t);
  write(path.join(homeDir, 'projects', 'p', 's.jsonl'), records, age);
  const agents = agent === undefined ? null
    : parseClaudeAgents(JSON.stringify(agent ? [{ sessionId: 's', pid: 1, ...agent }] : []));
  const res = await fetchClaudeTasks({ homeDir, agents });
  return { res, task: res.tasks[0] };
}

test('Claude CLI state overrides elapsed time in both directions', async (t) => {
  const records = [user('시작'), call('t1', 'Bash', BASH)];
  for (const [agent, age, status, basis] of [
    [{ status: 'busy' }, 7200, 'running', null],
    [{ status: 'waiting', waitingFor: 'permission prompt' }, 1, 'attention', null],
    [undefined, 5, 'running', null],
    [undefined, 120, 'running', 'estimate'],
    [undefined, 25 * 3600, 'done', null],
    [null, 120, 'running', 'estimate'], // CLI works but does not list the session
    [null, 3600, 'done', null], // closed in the middle of a turn
    [{ status: 'brand-new' }, 1200, 'running', 'estimate'], // open, but in a state we do not know
  ]) {
    const { task } = await claude(t, records, { age, agent });
    assert.deepEqual([task.status, task.statusBasis], [status, basis], JSON.stringify([agent, age]));
  }
  const other = await claude(t, records, { age: 1, agent: { status: 'waiting', waitingFor: 'input needed' } });
  assert.equal(other.task.actionType, 'decision');
  assert.doesNotMatch(other.task.actionHighlight, /승인/);
});

test('unusable claude agents output means unknown, never idle', () => {
  assert.equal(parseClaudeAgents('not json'), null);
  assert.equal(parseClaudeAgents('{}'), null);
  assert.equal(parseClaudeAgents(null), null);
  assert.equal(parseClaudeAgents('[{"sessionId":"s","status":"brand-new"}]').get('s').status, null);
  const twice = parseClaudeAgents('[{"sessionId":"s","pid":1,"status":"busy"},{"sessionId":"s","pid":2,"status":"idle"}]').get('s');
  assert.equal(twice.status, 'busy');
  assert.deepEqual(twice.pids, [1, 2]);
});

test('parallel Claude calls stay open until each result arrives', async (t) => {
  const both = [user('시작'), call('t1', 'Read', {}, 'm1'), call('t2', 'Bash', BASH, 'm1'), result('t1')];
  assert.equal((await claude(t, both, { age: 60 })).task.statusBasis, 'estimate');
  const { task } = await claude(t, [...both, result('t2')], { age: 60 });
  assert.deepEqual([task.status, task.statusBasis], ['running', null], 'thinking after the last result');
});

test('Claude questions and plans need the user at once, interrupted turns are not errors', async (t) => {
  const ask = await claude(t, [user('시작'), call('q', 'AskUserQuestion', { questions: [{ question: '어느 쪽?' }] })]);
  assert.equal(ask.task.actionType, 'decision');
  assert.equal(ask.task.actionHighlight, '답변 대기 중: 어느 쪽?');
  const stopped = await claude(t, [user('시작'), reply('계획입니다'), call('p', 'ExitPlanMode'), result('p', 'rejected'),
    user([{ type: 'text', text: '[Request interrupted by user for tool use]' }])]);
  assert.deepEqual([stopped.task.status, stopped.task.actionType], ['attention', 'review']);
  assert.equal(stopped.task.lastUserPrompt, '시작');
});

test('Claude questions carry their choices until they are answered', async (t) => {
  const questions = [{ question: '언제 저장할까요?', header: '저장', multiSelect: true, options: [{ label: '즉시', description: '바로' }, { label: '나중' }] }];
  const ask = [user('시작'), call('q', 'AskUserQuestion', { questions })];
  const at = new Date(Date.now() - 5000);
  assert.equal((await claude(t, [ask[0], { ...ask[1], timestamp: at.toISOString() }, { type: 'mode' }])).task.questions[0].askedAt, at.getTime());
  assert.deepEqual((await claude(t, ask)).task.questions, [{ askedAt: 0, question: '언제 저장할까요?', header: '저장', multiSelect: true,
    options: [{ label: '즉시', description: '바로' }, { label: '나중', description: '' }] }]);
  assert.deepEqual((await claude(t, [...ask, result('q')])).task.questions, []);
  const odd = [{ question: '' }, { question: '정상?', options: [{ label: 'A', description: '&#99999999;' }] }];
  const { task: kept } = await claude(t, [user('시작'), call('q', 'AskUserQuestion', { questions: odd })]);
  assert.deepEqual([kept.actionHighlight, kept.questions[0].options[0].description], ['답변 대기 중: 정상?', '&#99999999;'], 'one broken part hides nothing else');
  for (const odd of [null, 'x', [null, { question: 5 }]]) {
    const { task } = await claude(t, [user('시작'), call('q', 'AskUserQuestion', { questions: odd })]);
    assert.deepEqual(task.questions, []);
  }
});

test('a suggested message is offered only with a finished answer', async (t) => {
  const answer = reply('끝 <!-- clef:status=review | summary=x | next=이어서 해줘 -->');
  assert.equal((await claude(t, [user('시작'), answer])).task.nextMessage, '이어서 해줘');
  assert.equal((await claude(t, [user('시작'), answer, user('다른 일')])).task.nextMessage, '', 'a newer instruction makes it outdated');
  // The new turn has not said anything yet, but it already did something.
  for (const next of [[call('q', 'AskUserQuestion', { questions: [{ question: '?' }] })], [call('p', 'ExitPlanMode')], [call('b', 'Bash', BASH)],
    [call('b', 'Bash', BASH), user([{ type: 'text', text: '[Request interrupted by user for tool use]' }])]]) {
    assert.equal((await claude(t, [user('시작'), answer, user('다른 일'), ...next], { age: 60 })).task.nextMessage, '');
  }
});

test('long lines and runs of bookkeeping records do not hide a running turn', async (t) => {
  const start = [user('시작'), call('t1', 'Bash', BASH)];
  const big = await claude(t, [...start, result('t1', 'x'.repeat(300_000))], { age: 20 });
  assert.equal(big.task.status, 'running');
  assert.equal(big.task.lastUserPrompt, '시작');
  const meta = Array.from({ length: 80 }, () => ({ type: 'api-request', padding: 'x'.repeat(2000) }));
  assert.equal((await claude(t, [...start, ...meta], { age: 5 })).task.status, 'running');
});

test('a transcript whose end has no conversation within the limit is unreadable, not done', async (t) => {
  const filler = Array.from({ length: 50 }, () => ({ type: 'api-request', padding: 'x'.repeat(100_000) }));
  const { res, task } = await claude(t, [user('시작'), ...filler]);
  assert.deepEqual([task.status, task.actionType, res.state], ['attention', 'unreadable', 'partial']);
});

test('changed Claude formats are reported', async (t) => {
  for (const [label, last] of [
    ['renamed type', reply('정해 주세요', { type: 'assistant_message' })],
    ['missing content', { type: 'assistant', uuid: 'x', message: { role: 'assistant' } }],
    ['tool without id', { type: 'assistant', uuid: 'x', message: { role: 'assistant', id: 'm', content: [{ type: 'tool_use', name: 'Bash' }] } }],
  ]) {
    const { res, task } = await claude(t, [user('시작'), last], { age: 5 });
    assert.deepEqual([task.actionType, res.state, res.unreadable, res.version], ['unreadable', 'partial', 1, '9.9.9'], label);
  }
  const unknown = await claude(t, Array.from({ length: 12 }, (_, i) => ({ kind: 'x', i })));
  assert.equal(unknown.res.tasks.length, 1, 'the card must not vanish');
  assert.equal(unknown.task.actionType, 'unreadable');
  const busy = await claude(t, [user('시작'), reply('?', { type: 'assistant_message' })], { agent: { status: 'busy' } });
  assert.equal(busy.task.status, 'running', 'the CLI still knows');
});

test('new bookkeeping kinds and empty sessions raise no warning', async (t) => {
  const extra = [
    { type: 'brand-new-kind', data: 1 },
    { type: 'api-request-blob', message: { role: 'user', content: [] } },
    { type: 'attachment', uuid: 'z', attachment: { type: 'whatever' } },
  ];
  const { res, task } = await claude(t, [user('시작'), reply('끝났습니다'), ...extra]);
  assert.deepEqual([res.state, task.actionType], ['ok', 'review']);
  const cleared = await claude(t, [user('<command-name>/clear</command-name>'), ...extra]);
  assert.deepEqual([cleared.res.state, cleared.res.tasks.length], ['ok', 0]);
});

// The shapes that Claude Code 2.1.358 writes.
const sentCommand = (name, args) => user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>` +
  (args ? `\n<command-args>${args}</command-args>` : ''));
const expanded = (text) => user([{ type: 'text', text }], { isMeta: true, turnCompanion: true });
const ownCommand = (name, args = '', extra = {}) =>
  user(`<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`, extra);
const STDOUT = '<local-command-stdout>done</local-command-stdout>';
const printed = (extra) => user(STDOUT, extra);
const caveat = (extra) => user('<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>', { isMeta: true, ...extra });
// Only run by the CLI: it follows a note.
const localCommand = (name, args, ids = { promptId: `p${++seq}` }) => {
  const note = caveat(ids);
  const command = ownCommand(name, args, { ...ids, parentUuid: note.uuid });
  return [note, command, printed({ ...ids, parentUuid: command.uuid })];
};
// Sent to the model: no note, and its output is marked as the start of a turn.
const goalCommand = (name, args, ids = { promptId: `p${++seq}` }, turnPromptId = ids.promptId) => {
  const command = ownCommand(name, args, ids);
  return [command, printed({ ...ids, parentUuid: command.uuid, turnPromptId })];
};

test('a command that was sent to the model shows as it was typed', async (t) => {
  const { task } = await claude(t, [sentCommand('fix-it', 'first\nask'), expanded('BODY')]);
  assert.deepEqual([task.status, task.title, task.lastUserPrompt], ['running', '/fix-it first ask', '/fix-it first ask']);
  assert.deepEqual(task.recentTurns.map((x) => [x.role, x.text]), [['user', '/fix-it first ask']]);
  assert.doesNotMatch(task.logs.join(), /command-/);

  const file = path.join(tempDir(t), 'c.jsonl');
  const shown = (records, all) => {
    write(file, records);
    const { turns, missed } = readClaudeConversation(file, { all });
    return [turns.filter((x) => x.role === 'user').map((x) => x.text), missed];
  };
  const args = 'see <b>this</b> </command-args> and\n<command-name>/x</command-name>';
  const odd = '<command-message>a</command-message>\n<command-name>/a</command-name>\n<new-tag>DEC</new-tag>';
  const other = '<command-message>DEC</command-message>\n<command-name>/a</command-name>';
  const records = [user(other), sentCommand('fix-it', 'first\nask'), expanded('BODY'), reply('ok'), sentCommand('plug:in'), expanded('BODY'),
    reply('ok'), sentCommand('fix-it', args), user(odd), user('why does <command-message>a</command-message> show?')];
  const texts = [other, '/fix-it first\nask', '/plug:in', `/fix-it ${args}`, odd, 'why does <command-message>a</command-message> show?'];
  assert.deepEqual(shown(records, true), [texts, 0]);
  assert.deepEqual(shown(records)[0], texts);
});

test('a command that the CLI ran by itself is no prompt and leaves the state alone', async (t) => {
  const done = [user('시작'), reply('끝났습니다')];
  const system = { type: 'system', subtype: 'local_command', uuid: 's', content: STDOUT };
  const note = caveat();
  for (const [what, records] of Object.entries({
    model: localCommand('model', 'sonnet'), compact: localCommand('compact', 'keep the plan'), clear: localCommand('clear'),
    'a command without a text': localCommand('plan'), 'a command that is not known yet': localCommand('new-one', 'words'),
    'output in a system record': [...localCommand('model', 'sonnet').slice(0, 2), system],
    'a block of another shape': [user([{ type: 'text', text: { new: 1 } }], { isMeta: true }), ...localCommand('model', 'sonnet')],
    'no prompt ID': [note, ownCommand('model', 'sonnet', { parentUuid: note.uuid }), system],
  })) {
    const { task } = await claude(t, [...done, ...records]);
    assert.deepEqual([task.status, task.actionType, task.title, task.lastUserPrompt], ['attention', 'review', '시작', '시작'], what);
    assert.deepEqual(task.recentTurns.map((x) => x.text), ['시작', '끝났습니다'], what);
    const { turns, missed } = readClaudeConversation(task[Symbol.for('clef.transcript')], { all: true });
    assert.deepEqual([turns.map((x) => x.text), missed], [['시작', '끝났습니다'], 0], what);
    const busy = await claude(t, [user('시작'), ...records]);
    assert.deepEqual([busy.task.status, busy.task.lastUserPrompt], ['running', '시작'], what);
  }
  // Seen in a real record: the prompt after a command shares its ID and starts a turn.
  const { task } = await claude(t, [...done, ...localCommand('model', 'sonnet', { promptId: 'p1' }), user('다음', { promptId: 'p1', turnPromptId: 'p1' })]);
  assert.deepEqual(task.recentTurns.map((x) => x.text), ['시작', '끝났습니다', '다음']);
});

test('a command of the CLI that gives the model work is a prompt', async (t) => {
  const own = ownCommand('goal', 'finish it', { promptId: 'g', turnPromptId: 'g' });
  for (const [what, records] of Object.entries({
    'marked on the output': goalCommand('goal', 'finish it'),
    'marked on the command': [own, { type: 'system', subtype: 'local_command', uuid: 's', content: STDOUT }],
    'after a command that was only run': [...localCommand('model', 'sonnet'), ...goalCommand('goal', 'finish it')],
  })) {
    const { task } = await claude(t, [user('시작'), reply('끝났습니다'), ...records, expanded('BODY')]);
    assert.deepEqual([task.status, task.lastUserPrompt], ['running', '/goal finish it'], what);
    const answered = await claude(t, [...records, expanded('BODY'), reply('했습니다')]);
    assert.deepEqual([answered.task.status, answered.task.title], ['attention', '/goal finish it'], what);
    const { turns, missed } = readClaudeConversation(answered.task[Symbol.for('clef.transcript')], { all: true });
    assert.deepEqual([turns.map((x) => x.text), missed], [['/goal finish it', '했습니다'], 0], what);
  }
});

test('a forked session keeps the commands apart that its copied records hold', async (t) => {
  // --fork-session gives the copied records and the first new prompt one ID, /fork leaves it out.
  // The mark of a turn keeps the ID it had.
  for (const [what, ids] of [['--fork-session', { promptId: 'new' }], ['/fork', {}]]) {
    const { task } = await claude(t, [...localCommand('model', 'sonnet', ids), ...goalCommand('goal', 'before', ids, 'old'), expanded('BODY'), reply('하나'),
      user('일반', { ...ids, turnPromptId: 'old2' }), reply('둘'), ...localCommand('effort', 'high', ids),
      ...goalCommand('goal', 'after', { promptId: 'new' })]);
    assert.deepEqual([task.status, task.title, task.lastUserPrompt], ['running', '/goal before', '/goal after'], what);
    const { turns, missed } = readClaudeConversation(task[Symbol.for('clef.transcript')], { all: true });
    assert.deepEqual([turns.map((x) => x.text), missed], [['/goal before', '하나', '일반', '둘', '/goal after'], 0], what);
  }
});

test('the title comes from a command at the start of a file whose start is not read again', async (t) => {
  const filler = Array.from({ length: 40 }, (_, i) => [call(`f${i}`, 'Read'), result(`f${i}`, 'x'.repeat(60_000))]).flat();
  const { task } = await claude(t, [...localCommand('model', 'sonnet'), ...goalCommand('goal', 'finish it'), ...filler, user('다음'), reply('끝')]);
  assert.deepEqual([task.title, task.lastUserPrompt], ['/goal finish it', '다음']);
});

test('a doubt about the format ends with a command that was sent, not with one that was only run', async (t) => {
  const odd = reply('', { message: { role: 'assistant', id: 'odd', stop_reason: 'brand_new', content: [{ type: 'text', text: 'ok' }] } });
  const basis = async (records) => (await claude(t, [user('시작'), odd, ...records])).task.statusBasis;
  assert.equal(await basis([]), 'suspect');
  assert.equal(await basis(localCommand('model', 'sonnet')), 'suspect');
  assert.equal(await basis(goalCommand('goal', 'finish it')), null);
});

test('a command is not guessed to be a prompt, but a hand-off says that it may be missing', async (t) => {
  const file = path.join(tempDir(t), 'c.jsonl');
  const whole = (records) => { write(file, records); return readClaudeConversation(file, { all: true }); };
  for (const [args, missed] of [['write the plan', 1], ['<b>x</b>', 1], ['', 0]]) {
    const records = [user('시작'), reply('네'), ownCommand('plan', args), printed(), reply('했습니다')];
    const read = whole(records);
    assert.deepEqual([read.turns.map((x) => x.text), read.missed], [['시작', '네', '했습니다'], missed], args);
    assert.equal((await claude(t, records)).task.lastUserPrompt, '시작');
  }
  const unlinked = whole([user('시작'), reply('네'), caveat({ uuid: undefined }), ownCommand('plan', 'x', { uuid: undefined }), printed({ turnPromptId: 'p' })]);
  assert.deepEqual([unlinked.turns.map((x) => x.text), unlinked.missed], [['시작', '네'], 1]);
  // A prompt right after a command starts a turn of its own.
  const command = ownCommand('plan', 'x');
  const next = whole([user('시작'), reply('네'), command, user('다음', { parentUuid: command.uuid, turnPromptId: 'p' })]);
  assert.deepEqual([next.turns.map((x) => x.text), next.missed], [['시작', '네', '다음'], 1]);
  // The first prompt of a file too large to be read as a whole is looked for on its own.
  const filler = Array.from({ length: 70 }, () => ({ type: 'attachment', uuid: 'x', data: 'x'.repeat(1024 * 1024) }));
  const large = whole([...localCommand('model', 'sonnet'), ...goalCommand('goal', 'finish it'), reply('네'), ...filler, user('다음'), reply('끝')]);
  assert.deepEqual([large.turns.map((x) => x.text), large.gap, large.missed], [['/goal finish it', '다음', '끝'], true, 0]);
});

test('long and unusual command texts are read at once', async (t) => {
  const gap = ' '.repeat(80_000);
  const texts = [`<command-message>a</command-message><command-name>/a${gap}x`, `<command-message>a</command-message>${gap}<command-name>/a`,
    `<command-name>/a${gap}</command-name>${gap}x`, `<command-message>a</command-message><command-name>/a</command-name><command-args>${gap}x`,
    `<command-message>a</command-message><command-name>/a</command-name><command-args>${'</command-args>'.repeat(5000)}x`];
  const file = path.join(tempDir(t), 'c.jsonl');
  for (const text of texts) {
    write(file, [user(text), reply('ok')]);
    const start = performance.now();
    readClaudeConversation(file, { all: true });
    assert.ok(performance.now() - start < 1000, `${text.slice(0, 60).trim()}: ${Math.round(performance.now() - start)} ms`);
  }
});

// ---------- Tokens ----------
const usage = (id, out) => ({ type: 'assistant', message: { id, role: 'assistant', content: [],
  usage: { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: out } } });

test('token totals count a response once and read only what was appended', (t) => {
  const file = path.join(tempDir(t), 'u.jsonl');
  const read = (budget) => readTokenUsage(file, '"usage"', extractClaudeUsage, budget);
  write(file, [usage('a', 5), usage('a', 5), { ...usage('sub', 5), isSidechain: true }]);
  assert.deepEqual(read(), { total: 116, cached: 100 });

  const line = JSON.stringify(usage('b', 9)) + '\n';
  fs.appendFileSync(file, line.slice(0, 40));
  assert.deepEqual(read(), { total: 116, cached: 100 }, 'half-written line');
  fs.appendFileSync(file, line.slice(40));
  const budget = tokenBudget();
  assert.deepEqual(read(budget), { total: 236, cached: 200 });
  assert.equal(32 * 1024 * 1024 - budget.left, Buffer.byteLength(line));
  read(budget);
  assert.equal(32 * 1024 * 1024 - budget.left, Buffer.byteLength(line), 'unchanged file is not read again');

  write(file, [usage('c', 1)]);
  assert.deepEqual(read(), { total: 112, cached: 100 }, 'replaced file starts over');
});

test('a long first read is spread out and lines may exceed one chunk', (t) => {
  const file = path.join(tempDir(t), 'u.jsonl');
  write(file, [usage('a', 5), { type: 'user', text: 'x'.repeat(9 * 1024 * 1024) }, usage('b', 5)]);
  const read = (left) => readTokenUsage(file, '"usage"', extractClaudeUsage, { left });
  assert.equal(read(1), null, 'no partial total is shown');
  assert.deepEqual(read(64 * 1024 * 1024), { total: 232, cached: 200 });
});

// ---------- Codex ----------
const event = (type, extra = {}) => ({ type: 'event_msg', payload: { type, ...extra } });
const item = (type, text) => event('item_completed', { item: { type, content: [{ type: 'text', text }] } });
const context = (approvals_reviewer, approval_policy = 'on-request') =>
  ({ type: 'turn_context', payload: { approvals_reviewer, approval_policy } });
const exec = (id, input) => ({ type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', call_id: id, name: 'exec', input } });
const output = (id) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: [] } });
const ESCALATED = 'await tools.exec_command({cmd:"git push origin main",sandbox_permissions:"require_escalated"})';

function codexHome(t, records, age = 0) {
  const homeDir = tempDir(t);
  const rollout = path.join(homeDir, 'r.jsonl');
  write(rollout, records, age);
  execFileSync('python3', ['-c', `import sqlite3,sys,time
c=sqlite3.connect(sys.argv[1]);n=int(time.time())-90000
c.execute('create table threads(id,rollout_path,created_at,updated_at,source,cwd,title,tokens_used,archived)')
c.execute('insert into threads values(?,?,?,?,?,?,?,?,?)',('x',sys.argv[2],n,n+int(sys.argv[3]),'cli','/tmp','t',1000,0));c.commit()`,
    path.join(homeDir, 'state_5.sqlite'), rollout, String(90000 - age)]);
  return homeDir;
}

test('current Codex records are understood', async (t) => {
  const homeDir = codexHome(t, [event('task_started'), item('UserMessage', '배포해줘'), context('auto_review'),
    exec('c1', ESCALATED), output('c1'), item('AgentMessage', '배포했습니다'),
    event('token_count', { info: { total_token_usage: { total_tokens: 1000, cached_input_tokens: 900 } } }), event('task_complete')], 60);
  const { tasks: [task], state } = await fetchCodexTasks({ homeDir });
  assert.equal(state, 'ok');
  assert.equal(task.lastUserPrompt, '배포해줘');
  assert.deepEqual([task.status, task.actionType, task.turnActive], ['attention', 'review', false]);
  assert.deepEqual([task.tokensUsed, task.tokensCached], [1000, 900]);
});

test('Codex asks the user only for escalated calls that the user reviews', async (t) => {
  for (const [label, ctx, input, status, basis] of [
    ['user reviews', [context('user')], ESCALATED, 'attention', null],
    ['automatic reviewer', [context('auto_review')], ESCALATED, 'running', null],
    ['never asks', [context('user', 'never')], ESCALATED, 'running', null],
    ['inside the sandbox', [context('user')], 'await tools.exec_command({cmd:"npm test"})', 'running', null],
    ['settings unknown', [], ESCALATED, 'running', 'estimate'],
  ]) {
    const homeDir = codexHome(t, [event('task_started'), item('UserMessage', '해줘'), ...ctx, exec('c1', input)], 60);
    const { tasks: [task] } = await fetchCodexTasks({ homeDir });
    assert.deepEqual([task.status, task.statusBasis, task.turnActive], [status, basis, true], label);
    if (status === 'attention') assert.equal(task.actionHighlight, '실행 승인 대기 중: git push origin main');
  }
});

const fn = (name, id, args) => ({ type: 'response_item', payload: { type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) } });
const fnOutput = (id) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: '{"accepted":true}' } });
const answerTo = (...ids) => item('UserMessage', `<send_user_message_question_reply>\n${JSON.stringify(ids.map(([id, n]) => (
  { questionItemId: JSON.stringify(['request_user_input_async', id, n]), question: '?', answer: '답' })))}\n</send_user_message_question_reply>`);

test('Codex questions stay open past their call and turn until the user answers or moves on', async (t) => {
  const ask = [event('task_started'), item('UserMessage', '시작'),
    fn('request_user_input_async', 'q', { questions: [{ title: '어디에?', options: ['앞면', '뒷면'] }, { title: '이름은?' }] }), fnOutput('q')];
  const ended = [...ask, item('AgentMessage', '정리했습니다'), event('task_complete')];
  const read = async (records, age = 1) => (await fetchCodexTasks({ homeDir: codexHome(t, records, age) })).tasks[0];
  const open = (task) => task.questions.map((q) => [q.question, q.options.map((o) => o.label)]);
  const both = [['어디에?', ['앞면', '뒷면']], ['이름은?', []]];

  const working = await read(ask);
  assert.deepEqual([working.status, open(working)], ['running', both], 'it works on after asking');
  const done = await read(ended);
  assert.deepEqual([done.status, done.actionType, done.actionHighlight], ['attention', 'decision', '답변 대기 중: 어디에?']);
  assert.deepEqual(open(done), both);
  const at = new Date(Date.now() - 5000);
  assert.equal((await read(ask.map((r) => ({ ...r, timestamp: at.toISOString() })))).questions[1].askedAt, at.getTime());
  assert.deepEqual(Object.keys(done.questions[0]).sort(), ['askedAt', 'header', 'multiSelect', 'options', 'question']);

  assert.deepEqual(open(await read([...ended, answerTo(['q', 0])])), [both[1]], 'only the answered one goes');
  assert.deepEqual(open(await read([...ended, answerTo(['q', 0], ['q', 1])])), []);
  assert.deepEqual(open(await read([...ended, item('UserMessage', '다른 일 해줘')])), []);
  assert.deepEqual(open(await read([...ask, event('turn_aborted', { reason: 'interrupted' })])), []);
  assert.deepEqual(open(await read([...ended, event('item_completed', { item: { type: 'UserMessage', content: [{ type: 'local_image', path: '/x.png' }] } })])), [], 'an image is an instruction too');
  assert.equal((await read(ended, 25 * 3600)).status, 'done', 'an old question does not call the user back');

  const noisy = Array.from({ length: 60 }, (_, i) => [fn('exec_command', 'c' + i, { cmd: 'x' }),
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c' + i, output: 'x'.repeat(30_000) } }]).flat();
  assert.deepEqual(open(await read([...ask, ...noisy, item('AgentMessage', '끝'), event('task_complete')])), both, 'a lot of output came after it');

  const partly = [...ask, ...noisy.slice(0, 24), ...Array(30).fill(item('AgentMessage', '진행 중')), item('AgentMessage', '끝'), event('task_complete'), event('task_started'), answerTo(['q', 0]),
    ...noisy.slice(0, 6), event('task_complete')];
  assert.deepEqual(open(await read(partly)), [both[1]], 'an answer to one does not lose the other');
  assert.deepEqual(open(await read([...ask, ...noisy, item('AgentMessage', '끝'), event('task_complete'), event('task_started'), answerTo(['q', 0]),
    ...noisy.slice(0, 40), event('task_complete')])), [both[1]], 'also when it asked more than 2 MB ago');

  const refused = { type: 'response_item', payload: { type: 'function_call_output', call_id: 'q', output: 'unavailable in this mode' } };
  const failed = await read([...ask.slice(0, 3), refused, item('AgentMessage', '질문 없이 끝냈습니다'), event('task_complete')]);
  assert.deepEqual([failed.actionType, failed.questions], ['review', []], 'the user was never asked');

  const suggested = [event('task_started'), item('UserMessage', '시작'), item('AgentMessage', '끝 <!-- clef:status=review | next=이어서 -->'), event('task_complete')];
  assert.equal((await read(suggested)).nextMessage, '이어서');
  assert.equal((await read([...suggested, event('task_started'), item('UserMessage', '다른 일'), ...noisy.slice(0, 2), event('task_complete')])).nextMessage, '');
});

test('a Codex question that holds the turn needs the user at once', async (t) => {
  const ask = [event('task_started'), item('UserMessage', '시작'),
    fn('request_user_input', 'q', { questions: [{ id: 'a', header: '범위', question: '어디까지?', options: [{ label: '전부', description: '모두' }] }] })];
  const read = async (records) => (await fetchCodexTasks({ homeDir: codexHome(t, records, 1) })).tasks[0];
  const task = await read(ask);
  assert.deepEqual([task.status, task.actionType, task.actionHighlight], ['attention', 'decision', '답변 대기 중: 어디까지?']);
  const answered = await read([...ask, fnOutput('q')]);
  assert.deepEqual([answered.status, answered.questions], ['running', []]);
});

test('Codex: not installed, unreadable and unknown formats are told apart', async (t) => {
  assert.equal((await fetchCodexTasks({ homeDir: path.join(tempDir(t), 'none') })).state, 'missing');

  const damaged = tempDir(t);
  fs.writeFileSync(path.join(damaged, 'state_5.sqlite'), 'not a database at all'.repeat(100));
  const broken = await fetchCodexTasks({ homeDir: damaged });
  assert.deepEqual([broken.state, broken.reasonCode], ['error', 'db']);
  assert.doesNotMatch(broken.reason, /import json/, 'the query script is not an error message');

  const other = tempDir(t);
  execFileSync('python3', ['-c', 'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("create table a(b)");c.commit()', path.join(other, 'state_6.sqlite')]);
  assert.equal((await fetchCodexTasks({ homeDir: other })).reasonCode, 'schema');

  const homeDir = codexHome(t, Array.from({ length: 12 }, () => ({ type: 'v2', body: {} })));
  const { state, tasks: [task] } = await fetchCodexTasks({ homeDir });
  assert.deepEqual([state, task.actionType], ['partial', 'unreadable']);

  const saved = process.env.PATH;
  process.env.PATH = damaged;
  try {
    assert.equal((await fetchCodexTasks({ homeDir })).reasonCode, 'no_python');
  } finally { process.env.PATH = saved; }
});

test('Gemini tokens are cumulative', async (t) => {
  const homeDir = tempDir(t);
  const step = (step_index) => ({ step_index, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '답',
    input_tokens: 10, cache_read_tokens: 80, output_tokens: 10 });
  write(path.join(homeDir, 'brain', 'g', '.system_generated', 'logs', 'transcript.jsonl'),
    [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '질문' }, step(1), step(2)]);
  const { tasks: [task] } = await fetchAntigravityTasks({ homeDir });
  assert.deepEqual([task.tokensUsed, task.tokensCached], [200, 160]);
});

// ---------- Server ----------
// The fake CLI reports whatever agents.json holds and records every prompt it is given.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), dir = __dirname;
fs.appendFileSync(dir + '/calls.log', args.join(' ') + '\\n');
if (args[0] === 'agents') {
  const file = dir + '/agents.json';
  if (!fs.existsSync(file)) { console.log('Usage: claude [options] [prompt]\\n  --json-schema <schema>'); process.exit(); }
  console.log(args[1] === '--help' ? 'Usage: claude agents [options]\\n  --json  Print' : fs.readFileSync(file, 'utf8'));
} else if (!args.includes('--help')) {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', session_id: 's', result: 'done' })));
}`;

async function serve(t, { agents, records, age = 60 }) {
  const dir = tempDir(t);
  for (const name of ['src', 'public', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'notify.mjs'), `import fs from 'node:fs';
export async function sendMacNotification(n) { fs.appendFileSync(${JSON.stringify(path.join(dir, 'notes.log'))}, n.title + '\\n'); return {}; }`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  const setAgents = (list) => fs.writeFileSync(path.join(bin, 'agents.json'), JSON.stringify(list));
  if (agents) setAgents(agents);
  const transcript = path.join(dir, '.claude', 'projects', 'p', 's.jsonl');
  write(transcript, records.map((r) => ({ cwd: dir, ...r })), age);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  // Lets a test move the server's clock forward.
  const clock = path.join(dir, 'clock');
  fs.writeFileSync(path.join(bin, 'clock.js'), `const fs = require('fs'), now = Date.now;
    Date.now = () => { try { return now() + Number(fs.readFileSync(${JSON.stringify(clock)}, 'utf8')); } catch { return now(); } };`);
  const child = spawn(process.execPath, ['--require', path.join(bin, 'clock.js'), 'src/server.mjs'], { cwd: dir, stdio: 'ignore',
    env: { HOME: dir, PORT: String(port), PATH: [bin, '/usr/bin', '/bin'].join(':'), AGENTCLEF_POLL_MS: '600000', AGENTCLEF_NOTIFY: 'off' } });
  servers.set(dir, child);
  const url = `http://127.0.0.1:${port}`;
  for (const end = Date.now() + 60_000; ;) { // a busy computer takes seconds to start
    try { await fetch(url + '/logo.svg'); break; } catch (err) { if (Date.now() > end || child.exitCode != null || child.signalCode) throw err; await sleep(50); }
  }
  const post = async (target, body) => {
    const res = await fetch(url + target, { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return {
    transcript, setAgents, post, dir,
    breakAgents: () => fs.writeFileSync(path.join(bin, 'agents.json'), 'not json'),
    advance: (ms) => fs.writeFileSync(clock, String(ms)),
    patch: async (body) => (await fetch(url + '/api/tasks/claude%3As', { method: 'PATCH', body: JSON.stringify(body) })).status,
    poll: () => fetch(url + '/api/settings', { method: 'PATCH', body: '{}' }),
    task: async () => (await (await fetch(url + '/api/state')).json()).tasks.find((x) => x.rawId === 's'),
    state: async () => (await fetch(url + '/api/state')).json(),
    prompt: (extra = {}) => post('/api/tasks/claude%3As/prompt', { prompt: '이어서', ...extra }),
    hook: (event, toolName) => post('/api/hook', { agent: 'claude', sessionId: 's', event, toolName }),
    calls: () => fs.readFileSync(path.join(bin, 'calls.log'), 'utf8').split('\n').filter(Boolean),
    notes: () => (fs.existsSync(path.join(dir, 'notes.log')) ? fs.readFileSync(path.join(dir, 'notes.log'), 'utf8') : ''),
  };
}
const RUNNING = [user('시작'), call('t1', 'Bash', BASH)];
const isRun = (line) => line.startsWith('-p ') && line.includes('--resume s');

test('a session running elsewhere is confirmed before sending, and force always works', async (t) => {
  const s = await serve(t, { agents: [{ sessionId: 's', pid: 1, status: 'busy' }], records: RUNNING });
  const blocked = await s.prompt();
  assert.deepEqual([blocked.status, blocked.body.code], [409, 'external_active']);
  assert.equal(s.calls().filter(isRun).length, 0);
  assert.equal((await s.prompt({ force: true, reasoningEffort: 'high"' })).status, 400, 'force skips no other check');
  assert.equal((await s.prompt({ force: true, model: 'opus', reasoningEffort: 'high' })).status, 202);
  for (let i = 0; i < 40 && !s.calls().some(isRun); i++) await sleep(50);
  assert.equal(s.calls().filter(isRun).length, 1);
  assert.match(s.calls().find(isRun), /--model opus --effort high/);
  assert.doesNotMatch(s.calls().find(isRun), /--permission-mode/, 'the default leaves the permission to the CLI');
});

test('a chosen auto permission reaches the CLI', async (t) => {
  const s = await serve(t, { agents: [], records: [user('a', { permissionMode: 'auto' }), reply('ok')], age: 60 });
  assert.equal((await s.task()).lastSettings.permissionMode, 'auto');
  assert.equal((await s.prompt({ permissionMode: 'auto', force: true })).status, 202);
  for (let i = 0; i < 40 && !s.calls().some(isRun); i++) await sleep(50);
  assert.match(s.calls().find(isRun), /--permission-mode auto/);
});

test('an open but idle session is sent to directly, using the state at that moment', async (t) => {
  const s = await serve(t, { agents: [{ sessionId: 's', pid: 1, status: 'busy' }], records: RUNNING });
  s.setAgents([{ sessionId: 's', pid: 1, status: 'idle' }]);
  assert.equal((await s.prompt()).status, 202);
});

test('without CLI support the transcript decides, and "agents" is never sent as a prompt', async (t) => {
  const s = await serve(t, { records: RUNNING });
  const task = await s.task();
  assert.deepEqual([task.status, task.statusBasis], ['running', 'estimate']);
  assert.equal((await s.prompt()).body.code, 'external_active');
  assert.ok(s.calls().filter((c) => c.startsWith('agents')).every((c) => c === 'agents --help'), s.calls().join('|'));

  const done = await serve(t, { records: [user('시작'), reply('끝')] });
  assert.equal((await done.prompt()).status, 202);
});

test('hooks confirm an approval and notify, estimates and unreadable records do not', async (t) => {
  const s = await serve(t, { records: RUNNING, age: 5 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(s.transcript, old, old);
  await s.hook('PreToolUse', 'Bash');
  assert.deepEqual([(await s.task()).status, (await s.task()).statusBasis], ['running', 'estimate']);
  assert.equal(s.notes(), '');
  await s.hook('PermissionRequest', 'Bash');
  const task = await s.task();
  assert.deepEqual([task.status, task.statusBasis, task.actionType], ['attention', null, 'decision']);
  assert.match(s.notes(), /내 차례/);

  const odd = await serve(t, { records: RUNNING, age: 5 });
  fs.appendFileSync(odd.transcript, JSON.stringify(reply('?', { type: 'assistant_message' })) + '\n');
  await odd.hook('Stop');
  const state = await odd.state();
  assert.equal(state.tasks[0].actionType, 'unreadable');
  assert.equal(state.adapters.Claude.state, 'partial');
  assert.equal(odd.notes(), '');
});

test('the permission hook of the question tool does not hide the question', async (t) => {
  const s = await serve(t, { records: [user('시작'), call('q', 'AskUserQuestion', { questions: [{ question: '어느 쪽?', options: [{ label: 'A' }, { label: 'B' }] }] })] });
  await s.hook('PermissionRequest', 'AskUserQuestion');
  const task = await s.task();
  assert.deepEqual([task.status, task.actionHighlight, task.questions.length], ['attention', '답변 대기 중: 어느 쪽?', 1]);
  await s.hook('PermissionRequest', 'Bash');
  assert.equal((await s.task()).actionHighlight, '실행 승인 대기 중: Bash', 'background work may need an approval meanwhile');
});

test('an approval without a tool name still shows while Codex works on after asking', async (t) => {
  const s = await serve(t, { records: [user('시작')] });
  const home = codexHome(t, [event('task_started'), item('UserMessage', '시작'),
    fn('request_user_input_async', 'q', { questions: [{ title: '어디에?' }] }), fnOutput('q')], 1);
  fs.cpSync(home, path.join(s.dir, '.codex'), { recursive: true });
  await s.poll();
  const task = async () => (await s.state()).tasks.find((x) => x.id === 'codex:x');
  const before = await task();
  assert.deepEqual([before?.status, before?.questions.length], ['running', 1]);
  await s.post('/api/hook', { agent: 'codex', sessionId: before.rawId, event: 'PermissionRequest', message: 'rm x' });
  assert.equal((await task()).actionHighlight, '실행 승인 대기 중: rm x');
});

test('a CLI report newer than the hook clears an answered approval', async (t) => {
  const s = await serve(t, { agents: [{ sessionId: 's', pid: 1, status: 'busy' }], records: RUNNING });
  await s.hook('PermissionRequest', 'Bash');
  assert.equal((await s.task()).status, 'attention');
  await sleep(6500);
  assert.equal((await s.task()).status, 'running');
});

test('failed reads keep the last cards and other agents', async (t) => {
  const dir = tempDir(t);
  for (const name of ['src', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const home = codexHome(t, [item('UserMessage', '질문'), item('AgentMessage', '답'), event('task_complete')], 60);
  write(path.join(dir, '.claude', 'projects', 'p', 's.jsonl'), [user('시작'), reply('끝')]);
  const script = `
    import fs from 'node:fs';
    import { collectAllTasks } from './src/adapters/index.mjs';
    const show = (r) => console.log(JSON.stringify([r.tasks.map((t) => t.id).sort(), r.adapters.Codex.state, r.adapters.Codex.lastReadAt > 0, r.adapters.Gemini.state]));
    show(await collectAllTasks());
    fs.writeFileSync(${JSON.stringify(path.join(home, 'state_5.sqlite'))}, 'damaged'.repeat(500));
    show(await collectAllTasks());`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script],
    { cwd: dir, env: { HOME: dir, CODEX_HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  const [before, after] = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(before, [['claude:s', 'codex:x'], 'ok', false, 'missing']);
  assert.deepEqual(after, [['claude:s', 'codex:x'], 'error', true, 'missing']);
});

// ---------- Regressions found in review ----------
const bigTurn = (id, n) => Array.from({ length: n }, (_, i) =>
  [exec(`${id}${i}`, 'x'), { ...output(`${id}${i}`), padding: 'y'.repeat(40_000) }]).flat();

test('a Codex turn longer than the tail window is still running', async (t) => {
  for (const [label, n] of [['2.4 MB', 60], ['6 MB, no boundary in reach', 150]]) {
    const homeDir = codexHome(t, [event('task_started'), context('user'), item('UserMessage', '해줘'), ...bigTurn('c', n)], 60);
    assert.equal((await fetchCodexTasks({ homeDir })).tasks[0].status, 'running', label);
  }
  const homeDir = codexHome(t, [event('task_started'), context('user'), item('UserMessage', '해줘'), ...bigTurn('c', 60), exec('last', ESCALATED)], 60);
  assert.equal((await fetchCodexTasks({ homeDir })).tasks[0].actionType, 'decision', 'approval settings are found too');
});

test('Codex: text that mentions escalation, steering and Escape are read correctly', async (t) => {
  const start = [event('task_started'), context('user'), item('UserMessage', '해줘')];
  const status = async (records, age) => (await fetchCodexTasks({ homeDir: codexHome(t, records, age) })).tasks[0];
  assert.equal((await status([...start, exec('a', 'tools.exec_command({cmd:"rg require_escalated src"})')], 60)).status, 'running');
  const grep = `grep -r 'sandbox_permissions: "require_escalated"' .`;
  for (const input of [JSON.stringify({ cmd: grep }), `tools.exec_command({cmd:${JSON.stringify(grep)}})`]) {
    assert.equal((await status([...start, exec('a', input)], 60)).status, 'running', input);
  }
  const json = JSON.stringify({ cmd: 'git push', sandbox_permissions: 'require_escalated' });
  assert.equal((await status([...start, exec('a', json)], 60)).actionType, 'decision');
  assert.equal((await status([...start, exec('a', 'npm test'), item('UserMessage', '이것도')], 400)).status, 'running');
  const stopped = await status([...start, item('AgentMessage', '중간 보고'), event('turn_aborted', { reason: 'interrupted' })], 60);
  assert.deepEqual([stopped.status, stopped.actionType], ['attention', 'review']);
  assert.equal((await status([...start, event('turn_aborted', { reason: 'failed' })], 60)).actionType, 'blocked');
});

test('Claude API errors are blocked until work goes on, and shell output is not a prompt', async (t) => {
  const failed = reply('API Error: 529', { isApiErrorMessage: true });
  const error = await claude(t, [user('시작'), failed], { age: 5 });
  assert.deepEqual([error.task.status, error.task.actionType], ['attention', 'blocked']);
  assert.equal((await claude(t, [user('시작'), failed, reply('복구')], { age: 5 })).task.actionType, 'review');
  const shell = await claude(t, [user('시작'), reply('끝'), user('<bash-stdout>a</bash-stdout>'),
    user('이전 대화 요약', { isCompactSummary: true })], { age: 5 });
  assert.deepEqual([shell.task.status, shell.task.lastUserPrompt], ['attention', '시작']);
  const inline = await claude(t, [user('시작'), call('t', 'Task'), reply('하위 답변', { isSidechain: true })], { age: 60 });
  assert.equal(inline.task.status, 'running');
  const side = Array.from({ length: 60 }, () => reply('x'.repeat(3000), { isSidechain: true }));
  const parallel = await claude(t, [user('시작'), call('a', 'Task', {}, 'm'), call('b', 'Task', {}, 'm'), ...side, result('a'), ...side], { age: 60 });
  assert.equal(parallel.task.status, 'running', 'the calls lie far behind subagent records');
});

test('one huge line is tool output, not an unknown format', async (t) => {
  const { res, task } = await claude(t, [user('시작'), call('t1', 'Read'), result('t1', 'x'.repeat(5_000_000))], { age: 20 });
  assert.deepEqual([task.status, res.state], ['running', 'ok']);
});

test('an unreadable folder or file is reported and recovers', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async (t) => {
  const homeDir = tempDir(t);
  const file = path.join(homeDir, 'projects', 'p', 's.jsonl');
  write(file, [user('시작'), reply('끝')], 60);
  const look = async () => {
    const { state, reasonCode, readFailed, readError, unreadable, tasks } = await fetchClaudeTasks({ homeDir, agents: null });
    return [state, reasonCode || readError, unreadable, tasks[0]?.actionType, readFailed, tasks[0]?.readFailed];
  };
  fs.chmodSync(file, 0);
  assert.deepEqual(await look(), ['partial', 'EACCES', 0, 'unreadable', 1, true]);
  fs.chmodSync(file, 0o600);
  assert.deepEqual(await look(), ['ok', undefined, 0, 'review', 0, false], 'the failure is not cached');
  fs.chmodSync(path.join(homeDir, 'projects'), 0);
  try { assert.deepEqual(await look(), ['error', 'permission', undefined, undefined, undefined, undefined]); }
  finally { fs.chmodSync(path.join(homeDir, 'projects'), 0o700); }

  const codex = codexHome(t, [event('task_started'), item('UserMessage', 'q'), item('AgentMessage', '답'), event('task_complete')], 60);
  fs.chmodSync(path.join(codex, 'r.jsonl'), 0);
  const bad = await fetchCodexTasks({ homeDir: codex });
  assert.deepEqual([bad.state, bad.readError, bad.readFailed, bad.tasks[0].actionType, bad.tasks[0].readFailed], ['partial', 'EACCES', 1, 'unreadable', true]);
  fs.chmodSync(path.join(codex, 'r.jsonl'), 0o600);
  assert.equal((await fetchCodexTasks({ homeDir: codex })).tasks[0].actionType, 'review');
});

test('token totals survive a larger rewrite in place and an enormous line', (t) => {
  const file = path.join(tempDir(t), 'u.jsonl');
  const read = (left = 1 << 30) => readTokenUsage(file, '"usage"', extractClaudeUsage, { left });
  write(file, [usage('a', 5)]);
  read();
  write(file, [usage('b', 1), usage('c', 2), usage('d', 3)]);
  assert.deepEqual(read(), { total: 339, cached: 300 });

  write(file, [usage('a', 5), { type: 'user', text: 'x'.repeat(40 * 1024 * 1024) }, usage('b', 5)]);
  let total = null;
  for (let i = 0; i < 6 && !total; i++) total = read(32 * 1024 * 1024);
  assert.deepEqual(total, { total: 232, cached: 200 });
});

const WAITING = [{ sessionId: 's', pid: 1, status: 'waiting', waitingFor: 'permission prompt' }];

test('one failed CLI call neither flips the card nor repeats the notification', async (t) => {
  const s = await serve(t, { agents: WAITING, records: RUNNING });
  await s.hook('Stop');
  assert.equal((await s.task()).status, 'attention');
  const before = s.notes();
  s.breakAgents();
  s.advance(5000);
  await s.hook('Stop');
  assert.equal((await s.task()).status, 'attention');
  s.setAgents(WAITING);
  s.advance(10_000);
  await s.hook('Stop');
  assert.equal(s.notes(), before);
});

test('only a command that gives the model work changes the card and notifies', async (t) => {
  const s = await serve(t, { records: [user('시작'), reply('끝')] });
  const add = async (...records) => {
    fs.appendFileSync(s.transcript, records.map((r) => JSON.stringify(r) + '\n').join(''));
    await s.hook('Stop');
    return [(await s.task()).status, s.notes().split('\n').length - 1];
  };
  assert.deepEqual(await add(), ['attention', 0]);
  assert.deepEqual(await add(...localCommand('model', 'sonnet')), ['attention', 0]);
  assert.deepEqual(await add(...localCommand('compact', 'keep the plan')), ['attention', 0]);
  assert.deepEqual(await add(...goalCommand('goal', 'finish it')), ['running', 0]);
  assert.deepEqual(await add(...localCommand('model', 'opus')), ['running', 0]);
  assert.deepEqual(await add(reply('했습니다')), ['attention', 1]);
  assert.deepEqual(await add(...localCommand('effort', 'high')), ['attention', 1]);
});

test('an approval hook ends with the session, else lasts hours', async (t) => {
  const closed = await serve(t, { agents: WAITING, records: RUNNING });
  await closed.hook('PermissionRequest', 'Bash');
  closed.setAgents([]);
  closed.advance(10_000);
  await closed.poll();
  assert.notEqual((await closed.task()).status, 'attention');
  assert.equal((await closed.prompt()).status, 202);

  const open = await serve(t, { records: RUNNING });
  await open.hook('PermissionRequest', 'Bash');
  open.advance(3 * 3600_000);
  await open.poll();
  assert.equal((await open.task()).actionType, 'decision');
  open.advance(25 * 3600_000);
  await open.poll();
  assert.notEqual((await open.task()).status, 'attention');
});

test('the user can acknowledge, undo and override a card with an approval hook', async (t) => {
  const s = await serve(t, { records: RUNNING });
  await s.hook('PermissionRequest', 'Bash');
  const { updatedAt } = await s.task();
  for (const [body, status] of [[{ acknowledgedAt: updatedAt }, 'done'], [{ acknowledgedAt: null }, 'attention'],
    [{ statusOverride: 'waiting' }, 'waiting'], [{ statusOverride: null }, 'attention']]) {
    assert.equal(await s.patch(body), 200);
    assert.equal((await s.task()).status, status, JSON.stringify(body));
  }
  await s.patch({ acknowledgedAt: updatedAt });
  await s.hook('PermissionRequest', 'Bash');
  assert.equal((await s.task()).status, 'attention', 'a new request is shown again');
});

test('undo and repeated notifications treat an acknowledged approval correctly', async (t) => {
  const s = await serve(t, { records: RUNNING });
  const { updatedAt } = await s.task();
  await s.patch({ acknowledgedAt: updatedAt - 3600_000 });
  await s.hook('PermissionRequest', 'Bash');
  await s.patch({ acknowledgedAt: updatedAt });
  assert.equal((await s.task()).status, 'done');
  await s.post('/api/hook', { agent: 'claude', sessionId: 's', event: 'Notification', message: 'Claude needs your permission to use Bash' });
  assert.equal((await s.task()).status, 'done', 'the same request, announced again');
  await s.patch({ acknowledgedAt: updatedAt - 3600_000 });
  assert.equal((await s.task()).status, 'attention', 'undo restores an older acknowledgement');
});

test('a run from the dashboard settles older hooks and leaves nothing to confirm', async (t) => {
  const s = await serve(t, { records: RUNNING });
  await s.hook('PermissionRequest', 'Bash');
  assert.equal((await s.prompt({ force: true })).status, 202);
  for (let i = 0; i < 60 && (await s.task()).liveRun?.status === 'running'; i++) await sleep(50);
  const task = await s.task();
  assert.doesNotMatch(task.actionHighlight || '', /승인/);
  assert.equal(task.externalActive, false);
  assert.equal((await s.prompt()).status, 202);
});

// "claude agents" may be missing, or may not list the session of another program.
for (const agents of [undefined, []]) {
  test(`a Claude session that goes on elsewhere after our run is seen from its hook alone${agents ? ', also when the CLI does not list it' : ''}`, async (t) => {
    const s = await serve(t, { agents, records: RUNNING });
    const sent = () => s.calls().filter(isRun).length;
    for (const [event, status] of [['UserPromptSubmit', 'running'], ['PermissionRequest', 'attention']]) {
      const before = sent();
      assert.equal((await s.prompt({ force: true })).status, 202);
      let task;
      for (let i = 0; i < 100 && !(task = await s.task()).liveRun?.endedAt; i++) await sleep(50);
      assert.deepEqual([task.liveRun.status, task.externalActive], ['done', false]);
      await s.hook(event, 'Bash');
      assert.equal((await s.task()).externalActive, false, 'the last hook of our own run');
      await sleep(1100);
      await s.hook(event, 'Bash');
      task = await s.task();
      assert.deepEqual([task.externalActive, task.status], [true, status]);
      const refused = await s.prompt();
      assert.deepEqual([refused.status, refused.body.code, sent()], [409, 'external_active', before + 1]);
      await s.hook('Stop');
      assert.equal((await s.task()).externalActive, false);
    }
  });
}

test('a notification that asks for an approval keeps the request open', async (t) => {
  const s = await serve(t, { records: RUNNING });
  for (const message of ['Claude needs your permission to use Bash', 'Claude Code needs your approval for the plan']) {
    await s.hook('PermissionRequest', 'ExitPlanMode');
    await s.post('/api/hook', { agent: 'claude', sessionId: 's', event: 'Notification', message });
    const task = await s.task();
    assert.deepEqual([task.status, task.actionType, task.externalActive], ['attention', 'decision', true], message);
  }
});

test('an approval hook of a terminal that is gone does not block the session for a day', async (t) => {
  const s = await serve(t, { records: [user('시작'), reply('끝')] });
  assert.equal((await s.prompt()).status, 202);
  for (let i = 0; i < 100 && !(await s.task()).liveRun?.endedAt; i++) await sleep(50);
  await sleep(1100);
  await s.hook('PermissionRequest', 'Bash');
  const at = async (minutes) => { s.advance(minutes * 60_000); await s.poll(); const task = await s.task(); return [task.externalActive, task.status]; };
  assert.deepEqual(await at(25), [true, 'attention']);
  assert.deepEqual(await at(35), [false, 'attention'], 'the request itself stays on the card');
  assert.equal((await s.prompt()).status, 202);
});

test('only processes started by the dashboard count as its own', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempDir(t);
  // Like an npm launcher: the CLI that reports its pid is a child of the process we started.
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nsleep 20 &\necho $! > "${dir}/pid"\nwait\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:/usr/bin:/bin`;
  const { startFollowUp, stopFollowUp, ownsProcesses } = await import('../src/runner.mjs');
  const stranger = spawn('sleep', ['20']);
  try {
    startFollowUp({ id: 'claude:own', rawId: 'own', agent: 'Claude', cwd: dir }, 'x', {});
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
      await sleep(50);
      try { pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')); } catch { /* not started yet */ }
    }
    assert.ok(pid);
    assert.equal(ownsProcesses('claude:own', [pid]), true);
    assert.equal(ownsProcesses('claude:own', [stranger.pid]), false);
    assert.equal(ownsProcesses('claude:own', [pid, stranger.pid]), false);
  } finally {
    stranger.kill();
    stopFollowUp('claude:own');
    process.env.PATH = saved;
  }
});

// ---------- Codex approvals ----------
const CLOCK = Date.now(); // one clock for the records and the log
const at = (record, agoSec) => ({ ...record, timestamp: new Date(CLOCK - agoSec * 1000).toISOString() });
const ended = (id) => event('item_completed', { item: { type: 'CommandExecution', id } });
const SCRIPT = (n) => Array.from({ length: n }, (_, i) =>
  `await tools.exec_command({cmd:"step ${i}",sandbox_permissions:"require_escalated"});`).join('\n');

// Same shape as Codex 0.180: the answer is logged with the id of the command, not of the script.
function logAnswers(homeDir, rows, table = 'logs') {
  execFileSync('python3', ['-c', `import json,sqlite3,sys
c=sqlite3.connect(sys.argv[1]);t=sys.argv[3]
c.execute('drop table if exists logs');c.execute('create table '+t+'(id integer primary key,ts integer,target text,feedback_log_body text,thread_id text)')
for thread,id,ago in json.loads(sys.argv[2]):
    c.execute('insert into '+t+'(ts,target,feedback_log_body,thread_id) values(?,?,?,?)',(int(sys.argv[4])-ago,'codex_core::session::handlers','session_loop: Submission operation="exec_approval" op=ExecApproval { id: "'+id+'", turn_id: Some("t"), decision: approved }',thread))
c.commit()`, path.join(homeDir, 'logs_2.sqlite'), JSON.stringify(rows), table, String(Math.floor(CLOCK / 1000))]);
}

test('an answered Codex approval is running, one that was not answered is still the user\'s turn', async (t) => {
  const start = [event('task_started'), context('user'), item('UserMessage', '해줘')];
  const direct = JSON.stringify({ cmd: 'git push', sandbox_permissions: 'require_escalated' });
  for (const [label, input, done, answers, status, basis] of [
    ['no answer', direct, [], [], 'attention', null],
    ['answered', direct, [], [['x', 'c', 60]], 'running', null],
    ['another command', direct, [], [['x', 'other', 60]], 'attention', null],
    ['another thread', direct, [], [['y', 'c', 60]], 'attention', null],
    ['script, answered and running', SCRIPT(1), [], [['x', 'exec-1', 60]], 'running', null],
    ['script, answer before this call', SCRIPT(1), [], [['x', 'exec-0', 300]], 'attention', null],
    ['script, second command waits', SCRIPT(2), ['exec-1'], [['x', 'exec-1', 60]], 'attention', null],
    ['script, one of two running', SCRIPT(2), [], [['x', 'exec-1', 60]], 'running', 'estimate'],
    ['script, all answered and ended', SCRIPT(1), ['exec-1'], [['x', 'exec-1', 60]], 'running', null],
  ]) {
    const homeDir = codexHome(t, [...start, at(exec('c', input), 90), ...done.map(ended)], 40);
    logAnswers(homeDir, answers);
    const { tasks: [task] } = await fetchCodexTasks({ homeDir });
    assert.deepEqual([task.status, task.statusBasis], [status, basis], label);
  }
});

test('a Codex answer is remembered after its log row is gone, and an unknown log changes nothing', async (t) => {
  const homeDir = codexHome(t, [event('task_started'), context('user'), item('UserMessage', '해줘'),
    at(exec('c', JSON.stringify({ cmd: 'x', sandbox_permissions: 'require_escalated' })), 90)], 40);
  const status = async () => (await fetchCodexTasks({ homeDir })).tasks[0].status;
  logAnswers(homeDir, [], 'renamed');
  assert.equal(await status(), 'attention');
  fs.rmSync(path.join(homeDir, 'logs_2.sqlite'));
  logAnswers(homeDir, [['x', 'c', 60]]);
  assert.equal(await status(), 'running');
  logAnswers(homeDir, []);
  assert.equal(await status(), 'running');
});

const escalated = (cmd) => `await tools.exec_command({cmd:${JSON.stringify(cmd)},sandbox_permissions:"require_escalated"});`;
const endedCommand = (id, cmd) => event('item_completed', { item: { type: 'CommandExecution', id, command: ['/bin/zsh', '-lc', cmd] } });

test('a Codex answer is not credited to another command that still waits', async (t) => {
  const start = [event('task_started'), context('user'), item('UserMessage', '해줘')];
  const direct = at(exec('d', JSON.stringify({ cmd: 'git push', sandbox_permissions: 'require_escalated' })), 90);
  const a = at(exec('a', escalated('make a')), 90);
  const b = at(exec('b', escalated('make b')), 90);
  const loop = at(exec('l', 'await Promise.all(["a","b"].map((cmd)=>tools.exec_command({cmd,sandbox_permissions:"require_escalated"})))'), 90);
  const plain = at(exec('p', 'await tools.exec_command({cmd:"make b"});'), 95);
  const wait = (cmd) => ['attention', null, `실행 승인 대기 중: ${cmd}`];
  for (const [label, records, answers, expected] of [
    ['one of several parallel runs', [loop], ['exec-1'], ['running', 'estimate']],
    ['parallel runs, none answered', [loop], [], wait('exec')],
    ['other script answered and closed', [a, b, endedCommand('exec-a', 'make a'), at(output('a'), 50)], ['exec-a'], wait('make b')],
    ['other script closed before its command ended', [a, b, at(output('a'), 50)], ['exec-a'], ['running', 'estimate']],
    ['both answered, other one closed', [a, b, endedCommand('exec-a', 'make a'), at(output('a'), 50)], ['exec-a', 'exec-b'], ['running', null]],
    ['this one ended, other one closed later', [a, b, endedCommand('exec-b', 'make b'), endedCommand('exec-a', 'make a'), at(output('a'), 50)], ['exec-a', 'exec-b'], ['running', null]],
    ['plain call next to a running script', [direct, b], ['exec-b'], wait('git push')],
    ['plain call next to a closed script', [direct, b, endedCommand('exec-b', 'make b'), at(output('b'), 50)], ['exec-b'], wait('git push')],
    ['plain call answered, script waits', [direct, b], ['d'], wait('make b')],
    ['same command tried without approval first', [plain, endedCommand('exec-p', 'make b'), at(output('p'), 92), b], [], wait('make b')],
    ['second command of a script', [at(exec('s', escalated('make a') + escalated('make b')), 90), endedCommand('exec-1', 'make a')], ['exec-1'], wait('make b')],
  ]) {
    const homeDir = codexHome(t, [...start, ...records], 40);
    logAnswers(homeDir, answers.map((id) => ['x', id, 60]));
    const { tasks: [task] } = await fetchCodexTasks({ homeDir });
    assert.deepEqual([task.status, task.statusBasis, task.actionHighlight].slice(0, expected.length), expected, label);
  }
});

test('a Codex answer outlives its log row while the session stays busy', async (t) => {
  const records = [event('task_started'), context('user'), item('UserMessage', '해줘'),
    at(exec('c', JSON.stringify({ cmd: 'x', sandbox_permissions: 'require_escalated' })), 90)];
  const homeDir = codexHome(t, records, 40);
  const file = path.join(homeDir, 'r.jsonl');
  const quietFor = (sec) => fs.utimesSync(file, new Date(), new Date(Date.now() - sec * 1000));
  const status = async () => (await fetchCodexTasks({ homeDir })).tasks[0].status;
  logAnswers(homeDir, [['x', 'c', 60]]);
  quietFor(2);
  await status(); // busy: the answer is read before its row is pruned
  logAnswers(homeDir, []);
  quietFor(40);
  assert.equal(await status(), 'running');
  fs.appendFileSync(file, JSON.stringify(event('token_count')) + '\n');
  assert.equal(await status(), 'running');
  quietFor(40);
  assert.equal(await status(), 'running');
});

test('an unreadable Gemini record keeps its card, and an internal or empty one gets none', { skip: process.getuid?.() === 0 }, async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef-gemini-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const add = (id, records) => {
    const dir = path.join(homeDir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), records.map((r) => JSON.stringify(r) + '\n').join(''));
    return path.join(dir, 'transcript.jsonl');
  };
  add('empty', []);
  add('internal', [{ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'x' }]);
  const file = add('denied', [{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '질문' }]);
  fs.chmodSync(file, 0);
  const read = async () => {
    const r = await fetchAntigravityTasks({ homeDir });
    return [r.state, r.readFailed, r.tasks.map((x) => [x.rawId, x.actionType, x.readFailed])];
  };
  assert.deepEqual(await read(), ['partial', 1, [['denied', 'unreadable', true]]]);
  fs.chmodSync(file, 0o600);
  const { state, tasks } = await fetchAntigravityTasks({ homeDir });
  assert.deepEqual([state, tasks.map((x) => [x.title, x.readFailed])], ['ok', [['질문', false]]]);
});

test('Codex records older than the period shown are not read', async (t) => {
  const homeDir = codexHome(t, [event('task_started')], 40);
  execFileSync('python3', ['-c', 'import sqlite3,sys\nc=sqlite3.connect(sys.argv[1]);c.execute("update threads set updated_at=updated_at-2592000,created_at=created_at-2592000");c.commit()',
    path.join(homeDir, fs.readdirSync(homeDir).find((f) => /^state_/.test(f)))]);
  const file = path.join(homeDir, 'r.jsonl');
  const opened = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => { opened.push(args[0]); return open(...args); });
  assert.deepEqual((await fetchCodexTasks({ homeDir })).tasks, []);
  assert.ok(!opened.includes(file));
});

test('a Codex script that can still ask waits for the user, also in the background', async (t) => {
  const start = [event('task_started'), context('user'), item('UserMessage', '해줘')];
  const ESC = 'sandbox_permissions:"require_escalated"';
  const run = (cmd) => `await tools.exec_command({cmd:${JSON.stringify(cmd)}});`;
  const script = (id, input, ago = 90) => at(exec(id, input), ago);
  const said = (id, text, ago) => at({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: text } }, ago);
  const background = (id, cell, ago = 80) => said(id, `Script running with cell ID ${cell}\nWall time 10.0 seconds\nOutput:\n`, ago);
  const completed = (id, ago) => said(id, 'Script completed\nWall time 1.0 seconds\nOutput:\n', ago);
  const wait = (id, cell, ago = 79) => at({ type: 'response_item', payload: { type: 'function_call', call_id: id, name: 'wait', arguments: JSON.stringify({ cell_id: cell }) } }, ago);
  const call = (cmd, ask) => `tools.exec_command({cmd:${JSON.stringify(cmd)}${ask ? `,${ESC}` : ''}})`;
  const again = [at(event('task_complete'), 76), at(event('task_started'), 75)];
  const A = escalated('make a');
  const B = escalated('make b');
  const LOOP = `for(const cmd of list){await tools.exec_command({cmd,${ESC}})}`;
  const testThenB = run('npm test') + B;
  const template = 'const d="/x";await tools.exec_command({cmd:`make ${d}`,' + ESC + '});';
  const asks = (cmd) => ['attention', null, `실행 승인 대기 중: ${cmd}`];
  const unsure = ['running', 'estimate'];
  const running = ['running', null];
  for (const [label, records, answers, expected] of [
    // In the background
    ['asks after it went to the background', [script('a', testThenB), background('a', 1), wait('w', '1'), endedCommand('exec-0', 'npm test')], [], asks('make b')],
    ['nothing else open', [script('a', testThenB), background('a', 1), endedCommand('exec-0', 'npm test')], [], asks('make b')],
    ['still testing', [script('a', testThenB), background('a', 1), wait('w', '1')], [], asks('make b')],
    ['answered in the background', [script('a', testThenB), background('a', 1), wait('w', '1'), endedCommand('exec-0', 'npm test')], [['exec-b', 60]], running],
    ['a wait that returns leaves it open', [script('a', testThenB), background('a', 1), wait('w', '1'), background('w', 1, 70), endedCommand('exec-0', 'npm test')], [], asks('make b')],
    ['a wait that ends it closes it', [script('a', testThenB), background('a', 1), wait('w', '1'), completed('w', 70), script('p', run('ls'), 60)], [], running],
    // Into the next turn
    ['a later turn waits for it', [script('a', testThenB), background('a', 1), ...again, wait('w', '1', 70)], [], asks('make b')],
    ['a later turn does something else', [script('a', testThenB), background('a', 1), ...again, script('p', run('ls'), 70)], [], unsure],
    ['answered in a later turn', [script('a', testThenB), background('a', 1), ...again, wait('w', '1', 70)], [['exec-b', 60]], running],
    ['collected before the later turn', [script('a', testThenB), background('a', 1), wait('w', '1'), completed('w', 77), ...again, script('p', run('ls'), 70)], [], running],
    ['collected in a later turn', [script('a', testThenB), background('a', 1), ...again, wait('w', '1', 70), completed('w', 65), script('p', run('ls'), 60)], [], running],
    ['interrupted before the later turn', [script('a', testThenB), background('a', 1), at(event('turn_aborted', { reason: 'interrupted' }), 76), ...again, script('p', run('ls'), 70)], [], running],
    ['an answer from the earlier turn belongs elsewhere', [script('a', B), background('a', 1), script('p', A, 79), completed('p', 77), ...again, wait('w', '1', 70)], [['exec-p', 78]], unsure],
    ['the same, and that command ended', [script('a', B), background('a', 1), script('p', A, 79), endedCommand('exec-p', 'make a'), completed('p', 77), ...again, wait('w', '1', 70)], [['exec-p', 78]], asks('make b')],
    ['nothing asks in the background', [script('a', run('npm test')), background('a', 1), ...again, wait('w', '1', 70)], [], running],
    ['waits for a script whose start was not read', [wait('w', '7')], [], unsure],
    ['the number is used again after a restart', [script('a', B), background('a', 1), ...again, script('p', run('npm test'), 74), background('p', 1, 72), wait('w', '1', 70)], [], running],
    ['an error, then a later turn waits for it', [script('a', testThenB), background('a', 1), at(event('error', { message: 'x' }), 78), ...again, wait('w', '1', 70)], [], asks('make b')],
    // Beside a script that was never collected
    ['approved command ended, an older loop is left', [script('o', LOOP), background('o', 1), ...again, script('s', A + run('npm test'), 70), endedCommand('exec-1', 'make a')], [['exec-1', 60]], unsure],
    ['the same, two turns later', [script('o', LOOP), background('o', 1), ...again, ...again, script('s', A + run('npm test'), 70), endedCommand('exec-1', 'make a')], [['exec-1', 60]], unsure],
    ['approved command ended, a kept function is left', [script('o', 'await eval(load("run"))()'), background('o', 1), script('s', A + run('npm test'), 70), endedCommand('exec-1', 'make a')], [['exec-1', 60]], unsure],
    ['the older script names another command', [script('o', `if(x){${B}}`), background('o', 1), ...again, wait('w', '1', 72), script('s', A + run('npm test'), 70), endedCommand('exec-1', 'make a')], [['exec-1', 60]], asks('make b')],
    ['the loop was answered, this one waits', [script('o', LOOP), background('o', 1), ...again, script('s', B, 70), endedCommand('exec-1', 'make a')], [['exec-1', 60]], asks('make b')],
    ['the closed script beside it did not ask', [script('o', `if(x){${B}}`), script('s', A + run('npm test')), completed('o', 50), endedCommand('exec-1', 'make a')], [['exec-1', 60]], running],
    // Which answers can belong to a script
    ['an answer from before the script', [script('o', LOOP), background('o', 1), script('s', B, 60)], [['exec-1', 75]], asks('make b')],
    ['an answer after another script closed', [script('o', LOOP), completed('o', 80), script('s', B + run('npm test'), 85)], [['exec-1', 60]], running],
    ['a script open at the end of its turn is over', [script('o', LOOP), script('a', A, 88), background('a', 1, 85), ...again, wait('w', '1', 70)], [['exec-1', 60]], running],
    ['one script has all its answers, the next is for the other', [script('a', A), endedCommand('exec-1', 'make a'), script('s', template.replace('/x', '/y'), 70), endedCommand('exec-2', 'make /y')], [['exec-1', 80], ['exec-2', 60]], running],
    ['one script has all its answers, the other waits', [script('a', A + run('npm test')), endedCommand('exec-1', 'make a'), script('s', B, 70)], [['exec-1', 80]], asks('make b')],
    ['a script with all its answers takes no more', [script('o', LOOP, 95), completed('o', 92), script('a', A + run('npm test')), endedCommand('exec-1', 'make a'), script('s', B, 70)], [['exec-1', 80], ['exec-2', 60]], running],
    ['a finished text that was not read in full', [script('a', `await tools.exec_command({cmd:"make a"+flag,${ESC}});`), script('s', `const cmd="git push";await tools.exec_command({cmd,${ESC}});`), endedCommand('exec-1', 'make a -j'), completed('a', 50)], [['exec-1', 60]], unsure],
    // Two scripts
    ['answer after going to the background', [script('a', A), script('b', B), background('a', 1)], [['exec-a', 60]], unsure],
    ['other script opened later', [script('a', testThenB, 100), background('a', 1, 90), script('b', A, 85)], [['exec-1', 60]], unsure],
    ['background one ended', [script('a', A, 100), background('a', 1, 90), script('b', B, 85), endedCommand('exec-a', 'make a')], [['exec-a', 60]], asks('make b')],
    ['same command without approval first', [script('a', run('make a') + A), script('b', B), endedCommand('exec-0', 'make a'), background('a', 1, 50)], [['exec-a', 60]], unsure],
    ['template answered, other script closes', [script('a', A), script('b', template + run('npm test')), endedCommand('exec-b', 'make /x'), endedCommand('exec-a', 'make a'), completed('a', 50)], [['exec-a', 70], ['exec-b', 60]], running],
    ['same command in both', [script('a', A), script('b', A + run('npm test')), endedCommand('exec-b', 'make a'), endedCommand('exec-a', 'make a'), completed('a', 50)], [['exec-a', 70], ['exec-b', 60]], running],
    ['same command in both, one ended', [script('a', A), script('b', A), endedCommand('exec-b', 'make a')], [['exec-b', 60]], asks('make a')],
    // Order within a script
    ['plain command between', [script('s', A + run('npm test') + B), endedCommand('exec-1', 'make a')], [['exec-1', 60]], asks('make b')],
    ['plain command first', [script('s', testThenB)], [], asks('make b')],
    ['plain command ended', [script('s', testThenB), endedCommand('exec-0', 'npm test')], [], asks('make b')],
    ['only if it passed', [script('s', 'const r=' + run('npm test') + 'if(r.exit_code===0){' + B + '}'), endedCommand('exec-0', 'npm test')], [], asks('make b')],
    ['one branch done, tests running', [script('s', `if(x){${A}}else{${B}}${run('npm test')}`), endedCommand('exec-1', 'make a')], [['exec-1', 60]], asks('make b')],
    ['another tool first', [script('s', `await tools.apply_patch("x");${B}`)], [], asks('make b')],
    ['a plan update first', [script('s', `await tools.update_plan({plan:[]});${B}`)], [], asks('make b')],
    ['two together, one answered', [script('s', `await Promise.all([tools.exec_command({cmd:"make a",${ESC}}),tools.exec_command({cmd:"make b",${ESC}})]);`)], [['exec-1', 60]], unsure],
    ['two together, one ended', [script('s', `await Promise.all([tools.exec_command({cmd:"make a",${ESC}}),tools.exec_command({cmd:"make b",${ESC}})]);`), endedCommand('exec-1', 'make b')], [['exec-1', 60]], asks('make a')],
    // How the permission is written
    ['permission in a constant', [script('s', 'const p="require_escalated";await tools.exec_command({cmd:"make a",sandbox_permissions:p})')], [], asks('make a')],
    ['shared options', [script('s', `const o={${ESC}};await tools.exec_command({cmd:"make a",...o});`)], [], asks('make a')],
    ['permission decided when run', [script('s', 'await tools.exec_command({cmd:"make a",sandbox_permissions: net ? "require_escalated" : "use_default"})')], [], asks('make a')],
    ['only mentioned in a command', [script('s', run('grep \'sandbox_permissions:"require_escalated"\' src'))], [], running],
    ['a function kept for later', [script('s', `store("run", \`async(cmd)=>tools.exec_command({cmd,${ESC}})\`); ${run('ls')}`)], [], running],
    ['a kept function is used', [script('s', 'const run=eval(load("run")); await run("make a");')], [], unsure],
    ['only mentioned in a comment', [script('s', `// ${ESC}\n${run('ls')}`)], [], running],
    // Forms that can ask more often than they are written
    ['async method called twice', [script('s', `const o={async run(cmd){return tools.exec_command({cmd,${ESC}})}};await o.run("a");await o.run("b");`), endedCommand('exec-1', 'a')], [['exec-1', 60]], asks('exec')],
    ['async method of a class', [script('s', `class H{async run(cmd){return tools.exec_command({cmd,${ESC}})}};const h=new H();await h.run("a");await h.run("b");`), endedCommand('exec-1', 'a')], [['exec-1', 60]], asks('exec')],
    ['permission taken from an object', [script('s', `const p={${ESC}};await tools.exec_command({cmd:"make a",sandbox_permissions:p.sandbox_permissions});await tools.exec_command({cmd:"make b",sandbox_permissions:p.sandbox_permissions});`), endedCommand('exec-1', 'make a')], [['exec-1', 60]], ['attention', null]],
    ['shared options used twice', [script('s', `const o={${ESC}};await tools.exec_command({cmd:"make a",...o});await tools.exec_command({cmd:"make b",...o});`), endedCommand('exec-1', 'make a')], [['exec-1', 60]], ['attention', null]],
    ['whole call kept in a constant', [script('s', `const o={cmd:"make a",${ESC}};await tools.exec_command(o);await tools.exec_command(o);`), endedCommand('exec-1', 'make a')], [['exec-1', 60]], asks('make a')],
    ['kept function after the only request', [script('s', `${A}await new Function("return "+load("r"))();`), endedCommand('exec-1', 'make a')], [['exec-1', 60]], ['attention', null]],
    ['permission inside JSON text', [script('s', 'await tools.exec_command(JSON.parse("{\\"cmd\\":\\"make a\\",\\"sandbox_permissions\\":\\"require_escalated\\"}"))')], [], ['attention', null]],
    ['a line with // inside the command', [script('s', 'await tools.exec_command({cmd:`cat <<E\n// x`,' + ESC + '});')], [], ['attention', null]],
    ['one request under a condition', [script('s', `const r=${run('npm test')}if(ok(r)){${A}}${run('npm test')}`), endedCommand('exec-1', 'make a')], [['exec-1', 60]], running],
    // Names and rare forms
    ['command in a variable', [script('s', `${run('npm test')}const cmd="git push";await tools.exec_command({cmd,${ESC}});`)], [], asks('exec')],
    ['command passed to a helper', [script('s', `const sh=(cmd)=>tools.exec_command({cmd,${ESC}});show({cmd:"npm test"});await sh("git push");`)], [], asks('exec')],
    ['raw command beside a plain one', [script('s', `${run('npm test')}await tools.exec_command({cmd:String.raw\`rm x\`,${ESC}});`)], [], asks('exec')],
    ['a folder between command and permission', [script('s', `${run('npm test')}await tools.exec_command({cmd:"make a",workdir:\`\${root}/x\`,${ESC}});`)], [], asks('make a')],
    ['line break in a finished command', [script('s', escalated("printf 'x\\n' > f") + B), endedCommand('exec-1', "printf 'x\\n' > f")], [['exec-1', 60]], asks('make b')],
    ['tab in a finished command', [script('s', escalated("printf 'x\ty'") + B), endedCommand('exec-1', "printf 'x\ty'")], [['exec-1', 60]], asks('make b')],
    ['variable in a finished command', [script('s', template + B), endedCommand('exec-1', 'make /x')], [['exec-1', 60]], asks('exec')],
    ['method called twice', [script('s', `const o={run(cmd){return tools.exec_command({cmd,${ESC}})}}; await Promise.all([o.run("a"),o.run("b")])`)], [['exec-1', 60]], unsure],
    ['renamed function called twice', [script('s', `const run=tools.exec_command; await Promise.all([run({cmd:"a",${ESC}}),run({cmd:"b",${ESC}})])`)], [['exec-1', 60]], unsure],
    ['quotes in a regular expression', [script('s', `const q=/don't/.test(x); ${B}`)], [], asks('make b')],
    ['a quote replaced inside a command', [script('s', "await tools.exec_command({cmd:`rg '${q.replace(/'/g, \"x\")}'`," + ESC + '});')], [], ['attention', null]],
    ['a quote matched in a helper', [script('s', `const bad=(s)=>{ return /'/.test(s); };\n${B}`)], [], asks('make b')],
    // Started together, written apart
    ['a plain command beside it ended', [script('s', `const a=${call('make a', true)};const b=${call('npm test')};await Promise.all([a,b]);`), endedCommand('exec-1', 'npm test')], [], asks('make a')],
    ['the other request ended', [script('s', `const a=${call('make a', true)};const b=${call('make b', true)};await Promise.all([a,b]);`), endedCommand('exec-1', 'make b')], [['exec-1', 60]], asks('make a')],
    ['both answered and running', [script('s', `const a=${call('make a', true)};const b=${call('make b', true)};await Promise.all([a,b]);`)], [['exec-1', 60], ['exec-2', 50]], running],
    // Left over from a closed script
    ['a leftover process ends', [script('a', run('make b'), 100), completed('a', 90), script('s', B, 80), endedCommand('exec-0', 'make b')], [], asks('make b')],
    ['a leftover process ends, command in a variable', [script('a', run('npm run dev'), 100), completed('a', 90), script('s', `const cmd="git push";await tools.exec_command({cmd,${ESC}});`, 80), endedCommand('exec-0', 'npm run dev')], [], asks('exec')],
    ['a closed script was answered, this one waits', [script('a', A, 100), completed('a', 65), script('s', B, 58)], [['exec-1', 80]], asks('make b')],
    // Other things around the request
    ['another kind of tool first', [script('s', `await tools.write_stdin({session_id:1,chars:"q"});${B}`)], [], asks('make b')],
    ['a helper with a condition', [script('s', `const show=(r)=>text(r.output||"");${A}${run('npm test')}`)], [], asks('make a')],
    ['a helper with options', [script('s', `const sh=(cmd,o={})=>tools.exec_command({cmd,...o});await sh("make a",{${ESC}});`)], [], asks('exec')],
    ['work after the only request', [script('s', `${A}[1].map((x)=>x);${run('npm test')}`), endedCommand('exec-1', 'make a')], [['exec-1', 60]], running],
    ['an error ends the script', [script('s', A, 100), event('error', { message: 'stream' }), script('p', run('ls'), 60)], [], running],
    ['a patch that contains a script', [at({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'p', name: 'apply_patch', input: `*** Begin Patch\n+${A}` } }, 90)], [], running],
  ]) {
    const homeDir = codexHome(t, [...start, ...records], 40);
    logAnswers(homeDir, answers.map(([id, ago]) => ['x', id, ago]));
    const { tasks: [task] } = await fetchCodexTasks({ homeDir });
    assert.deepEqual([task.status, task.statusBasis, task.actionHighlight].slice(0, expected.length), expected, label);
  }
});

test('a stopped Codex turn ends although a script was left in the background', async (t) => {
  const left = [event('task_started'), context('user'), item('UserMessage', '해줘'), at(exec('a', escalated('make a')), 900),
    at({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'a', output: 'Script running with cell ID 1\n' } }, 890),
    at(event('task_complete'), 880), at(event('task_started'), 870)];
  const state = async (records, quiet) => {
    const { tasks: [task] } = await fetchCodexTasks({ homeDir: codexHome(t, [...left, ...records, at(event('token_count'), quiet)], quiet) });
    return [task.status, task.statusBasis];
  };
  assert.deepEqual(await state([], 60), ['running', 'estimate']);
  assert.notEqual((await state([], 600))[0], 'running');
  assert.deepEqual(await state([at(exec('p', 'await tools.exec_command({cmd:"npm test"});'), 860)], 600), ['running', 'estimate']);
});

test('reading a Codex script stays fast on unusual input', () => {
  for (const part of ['exec_command(', 'cmd:"', 'cmd:`x', 'cmd:"a","require_escalated",', '`${', '=>(', 'if(()', 'if(a', '){', '{cmd,', 'cmd:"a",{', 'a=>', 'f(a,', "'", '{', '=/[', 'for(', 'run(a){', 'tools.exec_command({...a', '\\', '/*', 'store("a",`x', 'store(', '\n  ']) {
    const started = performance.now();
    readScript(part.repeat(Math.ceil(200000 / part.length)) + 'require_escalated');
    assert.ok(performance.now() - started < 1500, part);
  }
});
