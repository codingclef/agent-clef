// The PR view: the open pull requests of the gh login, sorted by what they need from their author.
import { state } from './state.js';
import { initPrSend, sendStrip } from './pr-send.js';
import { api, escapeHtml, formatRelativeTime, showToast, t } from './common.js';

const GROUPS = [['action', 'attention'], ['ready', 'done'], ['waiting', 'waiting']];

/** The number on the tab: what needs work, and what became mergeable and was not read yet. */
export const prCount = () => (state.prs.items || [])
  .filter((pr) => pr.group === 'action' || (pr.group === 'ready' && pr.unread)).length;

const badge = (kind, text) => `<span class="badge badge-${kind}">${escapeHtml(text)}</span>`;
const names = (list) => list.map((name) => `@${name}`).join(', ');

function badges(pr) {
  const out = [];
  if (pr.newCount) out.push(badge('decision', t('pr_badge_comments', { n: pr.newCount })));
  if (pr.changesRequested) out.push(badge('blocked', t('pr_badge_changes')));
  if (pr.conflict) out.push(badge('blocked', t('pr_badge_conflict')));
  if (pr.checks.failed.length) out.push(badge('blocked', t('pr_badge_failed')));
  if (pr.behind) out.push(badge('blocked', t('pr_badge_behind')));
  if (pr.group === 'ready') out.push(badge('done', t('pr_ready')));
  if (pr.draft) out.push(badge('waiting', t('pr_badge_draft')));
  else if (pr.group === 'waiting') out.push(badge('waiting', t('pr_waiting')));
  return out.join('');
}

// The one thing to say about the card: [tone, label, HTML].
function callout(pr) {
  if (pr.newCount) {
    const lines = pr.comments.map((c) =>
      escapeHtml([`@${c.author}`, c.where].filter(Boolean).join(' · ') + ` “${c.text}”`));
    const rest = pr.newCount - pr.comments.length;
    if (rest > 0) lines.push(`<span class="muted">${escapeHtml(t('pr_more', { n: rest }))}</span>`);
    return ['decision', t('pr_comments_label'), lines.join('<br>')];
  }
  const text = (tone, label, body) => [tone, label, escapeHtml(body)];
  if (pr.conflict) return text('blocked', t('pr_blocked_label'), t('pr_conflict_text', { base: pr.base }));
  if (pr.checks.failed.length) {
    return text('blocked', t('pr_failed_label', { n: pr.checks.failed.length }), pr.checks.failed.slice(0, 3).join(' · '));
  }
  if (pr.changesRequested) {
    return text('blocked', t('pr_badge_changes'), pr.changesBy.length ? t('pr_changes_text', { names: names(pr.changesBy) }) : '');
  }
  if (pr.behind) return text('blocked', t('pr_blocked_label'), t('pr_behind_text', { base: pr.base }));
  if (pr.queued) return text('waiting', t('pr_queued_label'), '');
  if (pr.group === 'ready') {
    return text('review', t('pr_ready_label'), pr.approvals ? t('pr_ready_text', { n: pr.approvals }) : t('pr_ready_text_none'));
  }
  const approved = pr.approvedBy.length ? t('pr_approved_by', { names: names(pr.approvedBy) }) : '';
  if (pr.draft) return text('waiting', t('pr_draft_label'), t('pr_draft_text'));
  if (pr.approvals < pr.required) return text('waiting', t('pr_needs_label', { n: pr.required - pr.approvals }), approved);
  if (pr.checks.pending) return text('waiting', t('pr_pending_label'), approved);
  return text('waiting', t('pr_waiting'), t('pr_held_text'));
}

function card(pr) {
  const [tone, label, body] = callout(pr);
  const look = pr.newCount ? 'is-decision' : pr.conflict || pr.checks.failed.length ? 'is-blocked'
    : pr.group === 'waiting' ? 'is-waiting' : '';
  const url = /^https:\/\//.test(pr.url) ? escapeHtml(pr.url) : '#';
  const link = `href="${url}" target="_blank" rel="noopener noreferrer"`;
  const approvals = pr.required ? `${pr.approvals}/${pr.required}` : String(pr.approvals);
  const ci = !pr.checks.total ? 'pr_ci_none' : pr.checks.failed.length ? 'pr_ci_failed'
    : pr.checks.pending ? 'pr_ci_pending' : 'pr_ci_passed';
  return `
    <article class="task-card pr-card ${look}">
      <div style="display:flex;flex-direction:column;gap:8px;min-width:0;">
        <div class="card-top">
          <div class="badge-row">${badges(pr)}</div>
          <span class="mono muted" style="font-size:11px;flex-shrink:0;">${formatRelativeTime(pr.updatedAt)}</span>
        </div>
        <h3 class="card-title">${escapeHtml(pr.title)}</h3>
        <div class="card-repo mono">
          <span class="repo-tag" title="${escapeHtml(pr.repoFull)}">${escapeHtml(pr.repo)}</span><span>/</span>
          <span class="truncate">${escapeHtml(pr.branch)}</span>
          <a class="pr-chip mono" ${link}>PR #${Number(pr.number)} ↗</a>
        </div>
        <div class="card-callout is-${tone}">
          <div class="callout-header"><span class="callout-label">${escapeHtml(label)}</span></div>
          ${body ? `<p class="callout-text">${body}</p>` : ''}
        </div>
        ${sendStrip(pr)}
      </div>
      <div class="card-footer">
        <span class="truncate muted" style="flex:1;min-width:0;">${escapeHtml(t('pr_approvals', { n: approvals }))} · ${t(ci)}</span>
        <div class="card-footer-actions">
          ${pr.unread ? `<button type="button" class="btn btn-ack" data-pr-seen="${url}" data-latest="${Number(pr.latest)}">${t('pr_seen')}</button>` : ''}
          <a class="btn btn-wait" ${link}>${t('pr_open')}</a>
        </div>
      </div>
    </article>`;
}

const notice = (title, text, button, code = '') => `
  <div class="empty-state">
    <strong>${escapeHtml(title)}</strong><br>
    <span style="font-size:12px;">${escapeHtml(text)}</span>
    ${code ? `<br><code class="mono">${escapeHtml(code)}</code>` : ''}
    ${button ? `<br><br>${button}` : ''}
  </div>`;

function body() {
  const prs = state.prs;
  if (!prs.enabled) {
    if (prs.error === 'storage') return notice(t('pr_error_storage'), t('pr_error_storage_text'), '');
    return notice(t('pr_off_title'), t('pr_off_text'),
      `<button type="button" class="btn btn-primary" data-pr-on>${t('pr_turn_on')}</button>`);
  }
  const retry = `<button type="button" class="btn btn-primary" data-pr-check>${t('pr_retry')}</button>`;
  if (prs.error && !prs.checkedAt) {
    return notice(t(`pr_error_${prs.error}`), t(`pr_error_${prs.error}_text`), retry, prs.error === 'login' ? 'gh auth login' : '');
  }
  if (!prs.checkedAt) return notice(t('pr_checking'), '', '');
  // A partial answer is new; after any other failure the list below is an earlier one.
  const after = prs.error === 'partial' ? 'pr_error_partial_text' : 'pr_stale';
  const warning = prs.error
    ? `<div class="source-banner" role="status">⚠️ ${escapeHtml(t(`pr_error_${prs.error}`))} · ${escapeHtml(t(after))}</div>` : '';
  const query = state.search.trim().toLowerCase();
  const items = prs.items.filter((pr) => !query
    || [pr.title, pr.repoFull, pr.branch, `#${pr.number}`].join(' ').toLowerCase().includes(query));
  if (!items.length) return warning + notice(t(prs.items.length ? 'pr_no_match' : 'pr_empty'), '', '');
  return warning + GROUPS.map(([group, dot]) => {
    const found = items.filter((pr) => pr.group === group);
    if (!found.length) return '';
    return `
      <div class="section-group">
        <div class="section-header">
          <div class="section-title-wrap">
            <span class="status-dot dot-${dot}"></span>
            <h2 class="section-title">${t(`pr_${group}`)}</h2>
            <span class="count-badge">${found.length}</span>
          </div>
          <span class="muted" style="font-size:12px;">${t(`pr_${group}_desc`)}</span>
        </div>
        <div class="card-grid wide">${found.map(card).join('')}</div>
      </div>`;
  }).join('');
}

/** Shows or hides what belongs to the PR view and, there, fills the board. */
export function renderPrView(root) {
  const shown = state.view === 'pr';
  const watching = shown && state.prs.enabled;
  document.querySelector('.kpi-grid').classList.toggle('hidden', shown);
  document.querySelector('.agent-filter').classList.toggle('hidden', shown);
  document.getElementById('lookback-select').classList.toggle('hidden', shown);
  document.getElementById('pr-toolbar').classList.toggle('hidden', !watching);
  const search = document.getElementById('search-input');
  search.classList.toggle('hidden', shown && !watching);
  search.placeholder = t(shown ? 'pr_search' : 'search_placeholder');
  const count = prCount();
  const tabCount = document.getElementById('pr-count');
  tabCount.textContent = count;
  tabCount.classList.toggle('hidden', !count);
  if (!shown) return false;

  const prs = state.prs;
  // After a first check that failed there is nothing to time, and nothing running.
  document.getElementById('pr-checked').textContent = prs.checking || (!prs.checkedAt && !prs.error) ? t('pr_checking')
    : prs.checkedAt ? t('pr_checked', { when: formatRelativeTime(prs.checkedAt), n: Math.round(prs.interval / 60000) }) : '';
  const select = document.getElementById('pr-approvals');
  [...select.options].forEach((option) => { option.textContent = t('pr_fallback_option', { n: option.value }); });
  select.value = String(prs.approvals);
  // Updates arrive every few seconds. Redrawing the same cards would take the focus and a click with it.
  const html = body();
  if (root.prHtml !== html || root.children[0] !== root.prFirst) {
    // The times on the cards change every minute. The focused button or link gets the focus back.
    const focusable = () => [...root.querySelectorAll('button, a')];
    const mark = (el) => [el.className, el.getAttribute('href'), el.getAttribute('data-pr-seen'), el.getAttribute('data-send'), el.getAttribute('data-url')].join(' ');
    const focused = focusable().find((el) => el === document.activeElement);
    const wanted = focused && mark(focused);
    root.innerHTML = root.prHtml = html;
    root.prFirst = root.children[0];
    if (wanted) focusable().find((el) => mark(el) === wanted)?.focus({ preventScroll: true });
  }
  return true;
}

export function initPrs(render) {
  initPrSend(render);
  const send = async (path, data = {}) => {
    try {
      const answer = await api(`/api/prs/${path}`, { method: 'POST', body: JSON.stringify(data) });
      if (answer?.prs) state.prs = answer.prs;
    } catch {
      showToast(t('toast_save_failed'));
    }
    render();
  };
  document.getElementById('board-root').addEventListener('click', (e) => {
    if (e.target.closest('[data-pr-on]')) return send('settings', { enabled: true });
    if (e.target.closest('[data-pr-check]')) return send('check');
    const seen = e.target.closest('[data-pr-seen]');
    if (seen) return send('seen', { url: seen.dataset.prSeen, latest: Number(seen.dataset.latest) });
  });
  document.getElementById('btn-pr-check').addEventListener('click', () => send('check'));
  document.getElementById('btn-pr-off').addEventListener('click', () => send('settings', { enabled: false }));
  document.getElementById('pr-approvals').addEventListener('change', (e) => send('settings', { approvals: Number(e.target.value) }));
}
