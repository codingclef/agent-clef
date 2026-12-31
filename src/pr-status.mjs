// What a pull request needs from its author. Pure: GitHub's answer and what was seen go in.

export const PR_QUERY = `query($cursor: String) {
  viewer {
    login
    pullRequests(states: OPEN, first: 25, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url isDraft isInMergeQueue updatedAt headRefName headRefOid baseRefName reviewDecision mergeable mergeStateStatus
        repository { name nameWithOwner }
        headRepository { nameWithOwner }
        baseRef { refUpdateRule { requiredApprovingReviewCount } }
        latestOpinionatedReviews(first: 30, writersOnly: true) { nodes { state author { login } } }
        reviewRequests(first: 30) { nodes { requestedReviewer { ... on User { login } } } }
        reviews(last: 50) { nodes { id url state author { login __typename } body createdAt submittedAt } }
        comments(last: 60) { nodes { id url author { login __typename } body createdAt } }
        reviewThreads(last: 50) {
          nodes { isResolved path line comments(last: 20) { nodes {
            id url author { login } body createdAt publishedAt pullRequestReview { state }
          } } }
        }
        commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl }
          ... on StatusContext { context state targetUrl }
        } } } } } }
      }
    }
  }
}`;

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const stamp = (value) => Date.parse(value) || 0;
const clip = (text) => {
  const line = String(text || '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
};

// When others could first read it. A comment of a review is drafted long before the review is submitted.
const shownAt = (entry) => stamp(entry.submittedAt || entry.publishedAt || entry.createdAt);

/**
 * What others wrote and nobody has answered: open review threads after my last word in them, the text of
 * reviews, and the conversation. Bots' conversation comments (previews, coverage) are not review comments.
 */
function othersComments(node, me) {
  const found = [];
  const add = (comment, from, { path = '', line } = {}) => {
    if (!comment?.body?.trim() || comment.author?.login === me) return;
    const place = (name) => (name ? `${name}${line ? `:${line}` : ''}` : '');
    found.push({ from, comment, author: comment.author?.login || 'ghost', where: place(path?.split('/').pop()), path: place(path),
      text: clip(comment.body), at: shownAt(comment) });
  };
  for (const thread of node.reviewThreads?.nodes || []) {
    if (!thread || thread.isResolved) continue;
    const comments = (thread.comments?.nodes || []).filter(Boolean);
    // A reply of mine that is still in a pending review has answered nothing yet.
    const mine = Math.max(0, ...comments.filter((c) => c.author?.login === me && c.publishedAt !== null).map(shownAt));
    for (const comment of comments) if (shownAt(comment) > mine) add(comment, 'threads', thread);
  }
  for (const review of node.reviews?.nodes || []) add(review, 'reviews');
  for (const comment of node.comments?.nodes || []) if (comment?.author?.__typename !== 'Bot') add(comment, 'talk');
  return found.sort((a, b) => b.at - a.at);
}

function checksOf(node) {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const contexts = rollup?.contexts?.nodes || [];
  const failed = [];
  const links = [];
  let pending = 0;
  for (const c of contexts.filter(Boolean)) {
    const run = c.__typename === 'CheckRun';
    const result = run ? c.conclusion : c.state;
    if (run ? c.status !== 'COMPLETED' : result === 'PENDING' || result === 'EXPECTED') pending++;
    else if (FAILED.has(result)) {
      failed.push(run ? c.name : c.context);
      links.push((run ? c.detailsUrl : c.targetUrl) || '');
    }
  }
  // Only the first 100 are listed. The state of them all says whether one further down failed or runs.
  if (!failed.length && (rollup?.state === 'FAILURE' || rollup?.state === 'ERROR')) failed.push('CI');
  if (!pending && (rollup?.state === 'PENDING' || rollup?.state === 'EXPECTED')) pending = 1;
  return { failed, pending, total: contexts.length, links };
}

/**
 * What a session can be asked to work on, in full: { id, kind, from, ... }. An ID stays the same for as long
 * as the thing does, so a conflict or a failed check counts as new only after another commit.
 * What was read on the card is still listed until I have said something later in the conversation. An approval that
 * was read asks for nothing any more.
 */
export function itemsOf(node, { me, seen = 0 }) {
  const mine = Math.max(0, ...(node.comments?.nodes || []).filter((c) => c?.author?.login === me).map(shownAt));
  const items = othersComments(node, me).reverse()
    .filter(({ from, comment, at }) => comment.id && (from === 'threads' || at > seen || (at > mine && comment.state !== 'APPROVED')))
    .map(({ from, comment, author, path, at }) => ({
      id: comment.id, kind: 'comment', from, author, where: path, url: comment.url || '', body: comment.body, at,
      changes: (from === 'threads' ? comment.pullRequestReview?.state : comment.state) === 'CHANGES_REQUESTED',
    }));
  // GitHub says UNKNOWN while it works it out. That is neither a conflict of this commit nor none.
  if (node.mergeable === 'CONFLICTING') items.push({ id: `conflict:${node.headRefOid}`, kind: 'conflict', from: 'merge', base: node.baseRefName });
  const { failed, links } = checksOf(node);
  for (const name of new Set(failed)) {
    items.push({ id: `check:${node.headRefOid}:${name}`, kind: 'check', from: 'checks', name, url: links[failed.indexOf(name)] || '' });
  }
  return items;
}

/** The parts of an incomplete answer that say nothing about what is not in them. */
export function gapsOf(node) {
  const whole = (list) => Array.isArray(list?.nodes) && !list.nodes.includes(null);
  const gaps = [];
  if (!whole(node.reviewThreads) || !node.reviewThreads.nodes.every((thread) => whole(thread.comments))) gaps.push('threads');
  if (!whole(node.reviews)) gaps.push('reviews');
  if (!whole(node.comments)) gaps.push('talk');
  if (!node.mergeable || node.mergeable === 'UNKNOWN') gaps.push('merge');
  if (!whole(node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts)) gaps.push('checks');
  return gaps;
}

/**
 * `rule` is the number of approvals the repository asks for, 0 when it has none or it cannot be read.
 * `before` is what was last known of this pull request: GitHub answers UNKNOWN while it works out a merge,
 * and that must not take a conflict or "ready" away and bring it back.
 */
export function judge(node, { me, rule = null, fallback = 2, seen = 0, before = {} }) {
  const reviews = node.latestOpinionatedReviews?.nodes || [];
  const approvedBy = reviews.filter((r) => r.state === 'APPROVED').map((r) => r.author?.login || 'ghost');
  const objected = reviews.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.author?.login || 'ghost');
  // Asked to look again: the next move is theirs.
  const askedAgain = new Set((node.reviewRequests?.nodes || []).map((r) => r.requestedReviewer?.login).filter(Boolean));
  const changesBy = objected.filter((login) => !askedAgain.has(login));
  const approvals = approvedBy.length;
  const asked = Math.max(rule || 0, node.baseRef?.refUpdateRule?.requiredApprovingReviewCount || 0);
  // A ruleset may ask for none. Without a readable rule, GitHub's APPROVED is enough, else the user's number.
  const required = asked || (rule === 0 ? 0 : node.reviewDecision === 'APPROVED' ? approvals : fallback);
  const { links, ...checks } = checksOf(node);
  const unknown = node.mergeable === 'UNKNOWN';
  const conflict = unknown ? Boolean(before.conflict) : node.mergeable === 'CONFLICTING';
  const behind = node.mergeStateStatus === 'BEHIND';
  const changesRequested = changesBy.length > 0 || (!objected.length && node.reviewDecision === 'CHANGES_REQUESTED');
  const comments = othersComments(node, me);
  const fresh = comments.filter((c) => c.at > seen);
  const passes = !node.isDraft && !node.isInMergeQueue && !checks.failed.length && !checks.pending && !objected.length
    && !['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(node.reviewDecision) && approvals >= required;
  const ready = passes && (unknown ? Boolean(before.ready)
    : node.mergeable === 'MERGEABLE' && ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(node.mergeStateStatus));
  const action = fresh.length > 0 || changesRequested || conflict || behind || checks.failed.length > 0;
  return {
    url: node.url,
    number: node.number,
    title: node.title,
    repo: node.repository?.name || '',
    repoFull: node.repository?.nameWithOwner || '',
    branch: node.headRefName,
    base: node.baseRefName,
    draft: Boolean(node.isDraft),
    updatedAt: stamp(node.updatedAt),
    approvals,
    approvedBy,
    required,
    changesBy,
    changesRequested,
    queued: Boolean(node.isInMergeQueue),
    checks,
    conflict,
    behind,
    newCount: fresh.length,
    comments: fresh.slice(0, 2).map(({ author, where, text }) => ({ author, where, text })),
    latest: comments[0]?.at || 0,
    ready,
    group: action ? 'action' : ready ? 'ready' : 'waiting',
  };
}

/**
 * What is new about a pull request since it was last looked at, and what to remember for the next time.
 * `gappy` is its answer when GitHub left something out of it. What came is told as usual; what did not
 * reads as "none", so it keeps what was already told and is not told again when it is back.
 */
export function changesSince(pr, before = {}, gappy = null) {
  const events = [];
  const changes = [...pr.changesBy].sort().join(',') || (pr.changesRequested ? 'requested' : '');
  if (pr.ready && !before.ready) events.push('머지 가능');
  if (pr.newCount && pr.latest > (before.latest || 0)) events.push('새 리뷰 코멘트');
  if (changes && changes.split(',').some((who) => !String(before.changes || '').split(',').includes(who))) events.push('변경 요청');
  if (pr.conflict && !before.conflict) events.push('충돌');
  // A check that runs again keeps its failure until there is a result, so it is not told twice.
  const failed = pr.checks.failed.length > 0 || (pr.checks.pending > 0 && Boolean(before.failed));
  if (pr.checks.failed.length && !before.failed) events.push('CI 실패');
  const record = { ready: pr.ready, latest: Math.max(pr.latest, before.latest || 0), changes, conflict: pr.conflict, failed };
  if (!gappy) return { events, record };
  const reviewed = gappy.latestOpinionatedReviews && gappy.reviewRequests;
  record.ready = Boolean(before.ready);
  if (!reviewed) record.changes = before.changes || '';
  if (!gappy.mergeable) record.conflict = Boolean(before.conflict);
  if (!gappy.commits?.nodes?.[0]?.commit?.statusCheckRollup) record.failed = Boolean(before.failed);
  // Whether it can be merged is not said from half an answer.
  return { events: events.filter((event) => event !== '머지 가능' && (reviewed || event !== '변경 요청')), record };
}
