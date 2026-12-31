// The PR watch: what a pull request is judged to need, what is told once, and what is kept on disk.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changesSince, judge } from '../src/pr-status.mjs';
import { PrWatch } from '../src/pr-watch.mjs';

const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const said = (login, minute, body = '고쳐 주세요', type = 'User') => ({ author: { login, __typename: type }, body, createdAt: at(minute) });
const check = (name, conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, conclusion, status });

function node({ n = 1, approvals = [], changes = [], threads = [], reviews = [], comments = [], checks = [], rule = null, ...rest } = {}) {
  return {
    number: n, title: `PR ${n}`, url: `https://github.com/o/r/pull/${n}`, isDraft: false, updatedAt: at(1),
    headRefName: 'feat', baseRefName: 'main', reviewDecision: null, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    repository: { name: 'r', nameWithOwner: 'o/r' },
    baseRef: { refUpdateRule: rule === null ? null : { requiredApprovingReviewCount: rule } },
    latestOpinionatedReviews: { nodes: [
      ...approvals.map((login) => ({ state: 'APPROVED', author: { login } })),
      ...changes.map((login) => ({ state: 'CHANGES_REQUESTED', author: { login } })),
    ] },
    reviews: { nodes: reviews }, comments: { nodes: comments }, reviewThreads: { nodes: threads },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
    ...rest,
  };
}
const me = 'me';

test('two approvals make a pull request mergeable where two are asked for', () => {
  const one = judge(node({ approvals: ['a'], rule: 2 }), { me });
  assert.deepEqual([one.ready, one.group, one.approvals, one.required], [false, 'waiting', 1, 2]);
  const two = judge(node({ approvals: ['a', 'b'], rule: 2 }), { me });
  assert.deepEqual([two.ready, two.group], [true, 'ready']);
  // A rule from a ruleset counts like one from branch protection.
  assert.equal(judge(node({ approvals: ['a', 'b'] }), { me, rule: 3, fallback: 0 }).ready, false);
});

test('without a readable rule the chosen number counts, unless GitHub itself says approved', () => {
  assert.equal(judge(node({ approvals: ['a'] }), { me }).ready, false);
  assert.equal(judge(node({ approvals: ['a'] }), { me, fallback: 1 }).ready, true);
  assert.equal(judge(node(), { me, fallback: 0 }).ready, true);
  assert.equal(judge(node({ approvals: ['a'], reviewDecision: 'APPROVED' }), { me }).ready, true);
  assert.equal(judge(node({ reviewDecision: 'REVIEW_REQUIRED' }), { me, fallback: 0 }).ready, false);
});

test('a draft, a blocked merge, running checks, a conflict or a failed check is not mergeable', () => {
  const judged = (extra) => judge(node({ approvals: ['a', 'b'], ...extra }), { me });
  assert.equal(judged({ isDraft: true }).group, 'waiting');
  assert.equal(judged({ mergeStateStatus: 'BLOCKED' }).group, 'waiting');
  assert.equal(judged({ checks: [check('t', null, 'IN_PROGRESS')] }).group, 'waiting');
  assert.equal(judged({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }).group, 'action');
  assert.equal(judged({ mergeStateStatus: 'BEHIND' }).group, 'action');
  const failed = judged({ checks: [check('build', 'FAILURE'), { __typename: 'StatusContext', context: 'ci', state: 'ERROR' }] });
  assert.deepEqual([failed.group, failed.checks.failed], ['action', ['build', 'ci']]);
  assert.equal(judged({ changes: ['c'] }).group, 'action');
});

test('review comments of others are new until read or answered; bot chatter and my own are not', () => {
  const thread = (comments, isResolved = false) => ({ isResolved, path: 'src/a.ts', line: 3, comments: { nodes: comments } });
  const found = judge(node({
    threads: [thread([said('a', 2)]), thread([said('a', 3)], true), thread([said('a', 4), said(me, 5)])],
    reviews: [said('b', 6, ''), said('b', 7, '전반적으로 <!-- hidden --> 좋아요')],
    comments: [said('bot', 8, 'preview ready', 'Bot'), said(me, 9)],
  }), { me });
  assert.equal(found.newCount, 2);
  assert.deepEqual(found.comments, [
    { author: 'b', where: '', text: '전반적으로 좋아요' },
    { author: 'a', where: 'a.ts:3', text: '고쳐 주세요' },
  ]);
  assert.equal(found.group, 'action');
  assert.equal(judge(node({ threads: [thread([said('a', 2)])] }), { me, seen: Date.parse(at(2)) }).newCount, 0);
});

test('an unknown merge state keeps what was known', () => {
  const unknown = node({ approvals: ['a', 'b'], mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' });
  assert.equal(judge(unknown, { me }).ready, false);
  assert.equal(judge(unknown, { me, before: { ready: true } }).ready, true);
  assert.equal(judge(unknown, { me, before: { conflict: true } }).conflict, true);
});

test('each change is told once, also when a failed check runs again', () => {
  const failing = judge(node({ checks: [check('t', 'FAILURE')] }), { me });
  const first = changesSince(failing, {});
  assert.deepEqual(first.events, ['CI 실패']);
  const running = changesSince(judge(node({ checks: [check('t', null, 'IN_PROGRESS')] }), { me }), first.record);
  assert.deepEqual(changesSince(failing, running.record).events, []);
});

function watch(t, answers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clef pr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pr-watch.json');
  const store = { settings: {} };
  const notes = [];
  const calls = [];
  const state = { answers, fail: null };
  const gh = async (args) => {
    calls.push(args);
    if (state.fail) throw Object.assign(new Error('x'), { kind: state.fail });
    if (args[1] !== 'graphql') return '[]';
    return JSON.stringify({ data: { viewer: { login: me, pullRequests: { pageInfo: { hasNextPage: false }, nodes: state.answers } } } });
  };
  const options = { gh, file, notify: (n) => notes.push([n.pr.number, ...n.events]), load: () => store,
    save: (patch) => Object.assign(store.settings, patch) };
  const w = new PrWatch(options);
  return { w, state, notes, calls, file, store, again: () => new PrWatch(options) };
}
const on = async (w) => { w.configure({ enabled: true }); await w.busy; };

test('nothing is asked of GitHub until watching is turned on', async (t) => {
  const { w, calls } = watch(t, [node()]);
  await w.check();
  assert.equal(calls.length, 0);
  assert.deepEqual([w.view().enabled, w.view().items], [false, []]);
});

test('the first check only takes note; later changes are told once, also after a restart', async (t) => {
  const { w, state, notes, again, file } = watch(t, [node({ n: 1, rule: 2, approvals: ['a'] })]);
  await on(w);
  assert.deepEqual(notes, []);
  state.answers = [node({ n: 1, rule: 2, approvals: ['a', 'b'] }), node({ n: 2, comments: [said('a', 3)] })];
  await w.check();
  await w.check();
  assert.deepEqual(notes, [[1, '머지 가능'], [2, '새 리뷰 코멘트']]);
  await again().check();
  assert.equal(notes.length, 2);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PR 1|고쳐 주세요/, 'no title or comment is written');
});

test('mark read clears what the card showed, not a comment that came later', async (t) => {
  const { w, state, file } = watch(t, [node({ comments: [said('a', 3)] })]);
  await on(w);
  const [pr] = w.view().items;
  state.answers = [node({ comments: [said('a', 3), said('a', 5, '하나 더')] })];
  await w.check();
  assert.equal(w.see(pr.url, pr.latest), true);
  assert.deepEqual([w.view().items[0].newCount, w.view().items[0].comments[0].text], [1, '하나 더']);
  assert.equal(w.see('https://github.com/o/r/pull/9', 1), false);
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).seen[pr.url]);
});

test('a failed check keeps the last list and says why', async (t) => {
  const { w, state } = watch(t, [node()]);
  await on(w);
  for (const kind of ['login', 'missing', 'failed']) {
    state.fail = kind;
    await w.check();
    assert.deepEqual([w.view().error, w.view().items.length], [kind, 1]);
  }
  state.fail = null;
  await w.check();
  assert.equal(w.view().error, null);
});

test('a damaged record is kept aside and a merged pull request is forgotten', async (t) => {
  const { w, state, file } = watch(t, [node()]);
  fs.writeFileSync(file, '{broken');
  await on(w);
  assert.ok(fs.readdirSync(path.dirname(file)).some((name) => name.startsWith('pr-watch.json.corrupt-')));
  w.see(w.view().items[0].url, 0);
  state.answers = [];
  await w.check();
  await w.check();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { seen: {}, known: {} });
});

test('a comment drafted before what was read, but submitted after it, is new and told', async (t) => {
  const thread = (comments) => ({ isResolved: false, path: 'a.ts', line: 1, comments: { nodes: comments } });
  const early = { ...said('bob', 5), publishedAt: at(20) };
  const { w, state, notes } = watch(t, [node()]);
  await on(w);
  state.answers = [node({ comments: [said('alice', 10)] })];
  await w.check();
  w.see(w.view().items[0].url, w.view().items[0].latest);
  state.answers = [node({ comments: [said('alice', 10)], threads: [thread([early])],
    reviews: [{ ...said('carol', 6), submittedAt: at(21) }] })];
  await w.check();
  assert.equal(w.view().items[0].newCount, 2);
  assert.deepEqual(notes, [[1, '새 리뷰 코멘트'], [1, '새 리뷰 코멘트']]);
  // Nor does my reply hide what was published after it.
  assert.equal(judge(node({ threads: [thread([early, { ...said(me, 10), publishedAt: at(10) }])] }), { me }).newCount, 1);
});

test('a re-requested review waits for the reviewer, and a merge queue or a lost approval is not ready', () => {
  const again = { reviewRequests: { nodes: [{ requestedReviewer: { login: 'c' } }] }, reviewDecision: 'CHANGES_REQUESTED' };
  assert.equal(judge(node({ changes: ['c'], ...again }), { me }).group, 'waiting');
  assert.equal(judge(node({ approvals: ['a', 'b'], isInMergeQueue: true }), { me }).ready, false);
  const unknown = { mergeable: 'UNKNOWN', before: true };
  for (const lost of [node({ mergeable: 'UNKNOWN' }), node({ approvals: ['a', 'b'], mergeable: 'UNKNOWN', isDraft: true })]) {
    assert.equal(judge(lost, { me, before: { ready: unknown.before } }).ready, false);
  }
  assert.equal(judge(node(), { me, rule: 0 }).ready, true, 'a ruleset that asks for no approval');
  const rollup = { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [] } } } }] } };
  assert.deepEqual(judge(node(rollup), { me }).checks.failed, ['CI']);
});

test('one listing without a pull request does not forget it', async (t) => {
  const { w, state, notes } = watch(t, [node({ comments: [said('a', 3)] })]);
  await on(w);
  const all = state.answers;
  state.answers = [];
  await w.check();
  state.answers = all;
  await w.check();
  assert.deepEqual(notes, []);
});

test('a partial answer is shown as partial and forgets nothing', async (t) => {
  const { w, state, file } = watch(t, [node()]);
  await on(w);
  const answer = { data: { viewer: { login: me, pullRequests: { pageInfo: { hasNextPage: false }, nodes: [null] } } } };
  w.gh = async () => { throw Object.assign(new Error('x'), { kind: 'failed', stdout: JSON.stringify(answer) }); };
  await w.check();
  await w.check();
  assert.equal(w.view().error, 'partial');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).known).length, 1);
  assert.equal(state.fail, null);
});

test('a partial answer keeps paging, and what it left out is not told again', async (t) => {
  const ready = node({ approvals: ['a', 'b'] });
  const { w, state, notes } = watch(t, [node({ approvals: ['a'] })]);
  await on(w);
  state.answers = [ready];
  await w.check();
  assert.deepEqual(notes, [[1, '머지 가능']]);
  const full = w.gh;
  const page = (nodes, next) => ({ data: { viewer: { login: me, pullRequests: { pageInfo: { hasNextPage: next, endCursor: 'c' }, nodes } } } });
  w.gh = async (args) => {
    if (args[1] !== 'graphql') return full(args);
    if (args.includes('cursor=c')) return JSON.stringify(page([node({ number: 2, mergeable: 'CONFLICTING' })], false));
    const answer = { ...page([{ ...ready, latestOpinionatedReviews: null }], true),
      errors: [{ path: ['viewer', 'pullRequests', 'nodes', 0, 'latestOpinionatedReviews'] }] };
    throw Object.assign(new Error('x'), { kind: 'failed', stdout: JSON.stringify(answer) });
  };
  await w.check();
  assert.equal(w.view().error, 'partial');
  assert.deepEqual(w.view().items.map((pr) => pr.number).sort(), [1, 2]);
  w.gh = full;
  await w.check();
  assert.deepEqual(notes.filter(([number]) => number === 1), [[1, '머지 가능']]);
});

// The pull request at index 1, behind a null node, has its checks left out.
function damage(w, state) {
  const full = w.gh;
  w.gh = async (args) => {
    if (args[1] !== 'graphql') return full(args);
    const [damaged, ...rest] = state.answers;
    const nodes = [null, { ...damaged, commits: null }, ...rest];
    const answer = { data: { viewer: { login: me, pullRequests: { pageInfo: { hasNextPage: false }, nodes } } },
      errors: [{ path: ['viewer', 'pullRequests', 'nodes', 1, 'commits'] }] };
    throw Object.assign(new Error('x'), { kind: 'failed', stdout: JSON.stringify(answer) });
  };
  return () => { w.gh = full; };
}

test('a lasting partial error does not silence what did arrive', async (t) => {
  const { w, state, notes } = watch(t, [node()]);
  await on(w);
  damage(w, state);
  state.answers = [node({ comments: [said('a', 3)], mergeable: 'CONFLICTING' }), node({ n: 2, mergeable: 'CONFLICTING' })];
  await w.check();
  await w.check();
  assert.deepEqual(notes, [[1, '새 리뷰 코멘트', '충돌'], [2, '충돌']]);
});

test('a first check with gaps still only takes note, then tells what is new', async (t) => {
  const failing = [{ __typename: 'CheckRun', name: 'x', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const old = node({ comments: [said('a', 3)], checks: failing });
  const { w, state, notes } = watch(t, [old]);
  const whole = damage(w, state);
  await on(w);
  whole();
  await w.check();
  assert.deepEqual(notes, []);
  state.answers = [{ ...old, mergeable: 'CONFLICTING' }];
  await w.check();
  assert.deepEqual(notes, [[1, '충돌']]);
});

test('seen in a partial answer, a pull request is no longer counted as missed', async (t) => {
  const there = node({ comments: [said('a', 3)] });
  const { w, state, notes } = watch(t, [there]);
  await on(w);
  state.answers = [];
  await w.check();
  state.answers = [there];
  const whole = damage(w, state);
  await w.check();
  whole();
  state.answers = [];
  await w.check();
  state.answers = [there];
  await w.check();
  assert.deepEqual(notes, []);
});

test('only one of two watchers on a folder asks and notifies; stopping ends the check under way', async (t) => {
  const { w, again, calls, notes, state } = watch(t, [node()]);
  await on(w);
  const second = again();
  await second.check();
  assert.equal(second.view().error, 'locked');
  const asked = calls.length;
  let signal;
  w.gh = (args, given) => new Promise((resolve, reject) => {
    signal = given;
    given.addEventListener('abort', () => reject(Object.assign(new Error('x'), { kind: 'failed' })));
  });
  const under = w.check();
  w.stop();
  await under;
  assert.equal(signal.aborted, true);
  await w.check();
  assert.equal(calls.length, asked);
  assert.deepEqual(notes, []);
  state.answers = [node({ mergeable: 'CONFLICTING' })];
  await second.check();
  assert.deepEqual(notes, [[1, '충돌']]);
  second.stop();
});

test('turning it off drops what was read and turning it on again is quiet', async (t) => {
  const { w, state, notes } = watch(t, [node()]);
  await on(w);
  w.configure({ enabled: false });
  assert.deepEqual(w.view().items, []);
  state.answers = [node({ comments: [said('a', 3)] })];
  await on(w);
  assert.deepEqual(notes, []);
  assert.equal(w.view().items[0].newCount, 1);
});
