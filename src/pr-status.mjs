// What a pull request needs from its author. Pure: GitHub's answer and what was seen go in.

export const PR_QUERY = `query($cursor: String) {
  viewer {
    login
    pullRequests(states: OPEN, first: 25, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url isDraft updatedAt headRefName baseRefName reviewDecision mergeable mergeStateStatus
        repository { name nameWithOwner }
        baseRef { refUpdateRule { requiredApprovingReviewCount } }
        latestOpinionatedReviews(first: 30, writersOnly: true) { nodes { state author { login } } }
        reviews(last: 30) { nodes { author { login __typename } body createdAt } }
        comments(last: 30) { nodes { author { login __typename } body createdAt } }
        reviewThreads(last: 50) {
          nodes { isResolved path line comments(last: 20) { nodes { author { login } body createdAt } } }
        }
        commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion }
          ... on StatusContext { context state }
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

/**
 * What others wrote and nobody has answered: open review threads after my last word in them, the text of
 * reviews, and the conversation. Bots' conversation comments (previews, coverage) are not review comments.
 */
function othersComments(node, me) {
  const found = [];
  const add = (comment, where = '') => {
    if (!comment.body?.trim() || comment.author?.login === me) return;
    found.push({ author: comment.author?.login || 'ghost', where, text: clip(comment.body), at: stamp(comment.createdAt) });
  };
  for (const thread of node.reviewThreads?.nodes || []) {
    if (thread.isResolved) continue;
    const comments = thread.comments?.nodes || [];
    const mine = Math.max(0, ...comments.filter((c) => c.author?.login === me).map((c) => stamp(c.createdAt)));
    const where = thread.path ? `${thread.path.split('/').pop()}${thread.line ? `:${thread.line}` : ''}` : '';
    for (const comment of comments) if (stamp(comment.createdAt) > mine) add(comment, where);
  }
  for (const review of node.reviews?.nodes || []) add(review);
  for (const comment of node.comments?.nodes || []) if (comment.author?.__typename !== 'Bot') add(comment);
  return found.sort((a, b) => b.at - a.at);
}

function checksOf(node) {
  const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes || [];
  const failed = [];
  let pending = 0;
  for (const c of contexts) {
    const run = c.__typename === 'CheckRun';
    const result = run ? c.conclusion : c.state;
    if (run ? c.status !== 'COMPLETED' : result === 'PENDING' || result === 'EXPECTED') pending++;
    else if (FAILED.has(result)) failed.push(run ? c.name : c.context);
  }
  return { failed, pending, total: contexts.length };
}

/**
 * `rule` is the number of approvals the repository asks for, 0 when it has none or it cannot be read.
 * `before` is what was last known of this pull request: GitHub answers UNKNOWN while it works out a merge,
 * and that must not take a conflict or "ready" away and bring it back.
 */
export function judge(node, { me, rule = 0, fallback = 2, seen = 0, before = {} }) {
  const reviews = node.latestOpinionatedReviews?.nodes || [];
  const approvedBy = reviews.filter((r) => r.state === 'APPROVED').map((r) => r.author?.login || 'ghost');
  const changesBy = reviews.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.author?.login || 'ghost');
  const approvals = approvedBy.length;
  const asked = Math.max(rule, node.baseRef?.refUpdateRule?.requiredApprovingReviewCount || 0);
  // Without a readable rule, GitHub's own APPROVED is enough; otherwise the user's number counts.
  const required = asked || (node.reviewDecision === 'APPROVED' ? approvals : fallback);
  const checks = checksOf(node);
  const unknown = node.mergeable === 'UNKNOWN';
  const conflict = unknown ? Boolean(before.conflict) : node.mergeable === 'CONFLICTING';
  const behind = node.mergeStateStatus === 'BEHIND';
  const changesRequested = changesBy.length > 0 || node.reviewDecision === 'CHANGES_REQUESTED';
  const comments = othersComments(node, me);
  const fresh = comments.filter((c) => c.at > seen);
  const ready = unknown ? Boolean(before.ready) && !changesRequested && !checks.failed.length && !checks.pending
    : !node.isDraft && node.mergeable === 'MERGEABLE' && ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(node.mergeStateStatus)
      && !checks.failed.length && !checks.pending && !changesRequested && node.reviewDecision !== 'REVIEW_REQUIRED'
      && approvals >= required;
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

/** What is new about a pull request since it was last looked at, and what to remember for the next time. */
export function changesSince(pr, before = {}) {
  const events = [];
  const changes = [...pr.changesBy].sort().join(',') || (pr.changesRequested ? 'requested' : '');
  if (pr.ready && !before.ready) events.push('머지 가능');
  if (pr.newCount && pr.latest > (before.latest || 0)) events.push('새 리뷰 코멘트');
  if (changes && changes.split(',').some((who) => !String(before.changes || '').split(',').includes(who))) events.push('변경 요청');
  if (pr.conflict && !before.conflict) events.push('충돌');
  // A check that runs again keeps its failure until there is a result, so it is not told twice.
  const failed = pr.checks.failed.length > 0 || (pr.checks.pending > 0 && Boolean(before.failed));
  if (pr.checks.failed.length && !before.failed) events.push('CI 실패');
  return { events, record: { ready: pr.ready, latest: Math.max(pr.latest, before.latest || 0), changes, conflict: pr.conflict, failed } };
}
