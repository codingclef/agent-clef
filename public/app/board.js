import { renderPrView } from './prs.js';
import { recoveryView, recover } from './recovery.js';
import { awaitsApproval, childState, filterTasks, getActiveTasks, getArchivedTasks, openQuestions, state } from './state.js';
import {
  agentLabel, agyText, api, escapeHtml, formatElapsed, formatRelativeTime, getStatusMeta, showToast, t,
  trySave,
} from './common.js';
import { requestCardText } from './request.js';
import { openDrawer } from './drawer.js';
import { draftTasks } from './drafts.js';

const expandedFamilies = new Set();
export const foldedSearchResults = new Set();

// The reason a parent is listed under "your turn" when only a child waits for an answer.
function childQuestionMarkup(task, child) {
  const question = agyText(child, child.actionHighlight || child.summary);
  return `<div class="family"><div class="family-alert">
    <div class="family-question"><b>${escapeHtml(child.title)}</b>
      ${question ? `<span>${escapeHtml(question)}</span>` : ''}</div>
    <button type="button" class="family-view">${t('child_view')} ›</button>
    ${task.archived || awaitsApproval(child) ? '' : `<button type="button" class="btn btn-ack" data-ack-id="${escapeHtml(child.id)}">${t('child_ack')}</button>`}
  </div></div>`;
}

let withDraft = new Set(); // tasks with a text that is not sent yet

/** What a card says about texts that did not reach the session. */
function textBadges(task) {
  const unsendable = task.recoveryOnly || task.sourceDeleted;
  const waiting = (task.queue?.items || task.queued || []).length; // the list has no messages of a scheduled task
  if (unsendable) return waiting ? `<span class="badge badge-kept">${escapeHtml(t('queue_kept', { n: waiting }))}</span>` : '';
  return withDraft.has(task.id) ? `<span class="badge badge-draft">✎ ${t('badge_draft')}</span>` : '';
}

function familyOpen(task) {
  return state.search.trim() ? !foldedSearchResults.has(task.id) : expandedFamilies.has(task.id);
}

// A subsession is a session of its own that can be opened. A subagent works only inside its parent.
const kindOf = child => (child.selectable ? 'session' : 'agent');
const countKinds = children => ['session', 'agent']
  .map(kind => ({ kind, n: children.filter(child => kindOf(child) === kind).length }))
  .filter(({ n }) => n);

function familyMarkup(task) {
  if (!task.children?.length) return '';
  const open = familyOpen(task);
  const counts = new Map();
  const rows = task.children.map(child => {
    const key = childState(child);
    const label = recoveryView(child)?.badge || t('child_' + key);
    counts.set(label, (counts.get(label) || 0) + 1);
    const detail = agyText(child, child.actionHighlight || child.summary || '');
    const prompt = child.lastUserPrompt;
    const steps = child.progress;
    const kind = kindOf(child);
    const tag = child.selectable ? 'button' : 'div';
    const target = child.selectable ? `type="button" data-child-id="${escapeHtml(child.id)}"` : '';
    return `<${tag} ${target} class="family-child child-${escapeHtml(key)}" style="--level:${Math.min(child.depth - 1, 4)}">
      <span class="family-copy"><span class="family-kind is-${kind}">${t('child_kind_' + kind)}</span><strong>${escapeHtml(child.title)}</strong>
        ${child.sourceDeleted ? `<span class="badge badge-deleted">${t('source_deleted')}</span>` : ''}${textBadges(child)}
        ${detail ? `<span class="muted">${escapeHtml(detail)}</span>` : ''}
        ${prompt && prompt !== child.title && prompt !== detail ? `<span class="muted">${t('recent_prompt_prefix')} ${escapeHtml(prompt)}</span>` : ''}
      </span>
      ${steps?.total > 0 ? `<span class="family-steps"><progress value="${Number(steps.done)}" max="${Number(steps.total)}"></progress> ${escapeHtml(t('step_progress',steps))}</span>` : ''}
      <span class="family-state">● ${escapeHtml(label)}</span>
      ${!child.selectable && child.status === 'attention' && child.updatedAt
        ? `<button type="button" class="btn btn-ack" data-ack-id="${escapeHtml(child.id)}">${t('btn_ack')}</button>` : ''}
      <span class="family-open" aria-hidden="true">${child.selectable ? '›' : ''}</span>
    </${tag}>`;
  }).join('');
  return `<section class="family">
    <button type="button" class="family-toggle" aria-expanded="${open}">
      ${countKinds(task.children).map(({ kind, n }) => t('child_count_' + kind, { n })).join(' · ')}
      <span>${escapeHtml([...counts].map(([label, n]) => label + ' ' + n).join('　·　'))}</span>
    </button>
    ${open ? rows : ''}
  </section>`;
}

// The state stays as it was judged; the badge only says that it may be wrong.
const isSuspect = (task) => task.statusBasis === 'suspect' && !(task.status === 'attention' && task.actionType === 'unreadable');

// The cards that carry the badge, so that every one that is announced can be found.
const suspectCards = (cards, agent) => cards.filter((task) => task.agent === agent && isSuspect(task));

function describeSourceIssues(cards) {
  const lines = [];
  for (const [name, info] of Object.entries(state.adapters || {})) {
    if (info.state === 'error') {
      const cause = t(`source_${info.reasonCode || 'db'}`, { reason: info.reason || '' });
      const kept = info.lastReadAt
        ? t('source_kept', { ago: formatRelativeTime(info.lastReadAt) })
        : t('source_none_kept');
      lines.push(`${t('source_error', { name })} ${cause} ${kept}`);
    } else if (info.state === 'partial') {
      if (info.reasonCode) {
        lines.push(`${t('source_titles', { name })} ${t(`source_${info.reasonCode}`, { reason: info.reason || '' })}`);
      }
      if (info.readFailed) lines.push(t('source_files', { name, n: info.readFailed, reason: info.readError }));
      if (info.unreadable) {
        const version = info.version ? ` (CLI ${info.version})` : '';
        lines.push(t('source_unreadable', { name, n: info.unreadable, version }));
      }
    }
    const suspects = suspectCards(cards, name);
    if (suspects.length) {
      // One version is named only if it is the version of all of them.
      const versions = new Set(suspects.map((task) => task.cliVersion || ''));
      const [only] = versions.size === 1 ? versions : [];
      lines.push(t('source_suspect', { name, n: suspects.length, version: only ? ` (CLI ${only})` : '' }));
    }
  }
  return lines;
}

/** `cards` are the active ones as the current view groups them; the counts are the same in every view. */
function updateHeaderAndKpis(active, archived, cards) {


  const counts = { attention: 0, running: 0, waiting: 0, done: 0 };
  active.forEach((t) => {
    if (counts[t.groupStatus] !== undefined) counts[t.groupStatus]++;
  });

  document.getElementById('kpi-attention').textContent = counts.attention;
  document.getElementById('kpi-running').textContent = counts.running;
  document.getElementById('kpi-waiting').textContent = counts.waiting;
  document.getElementById('kpi-done').textContent = counts.done;
  document.getElementById('archive-count').textContent = archived.length;

  // Browser tab badge
  const alertCount = counts.attention;
  document.title = alertCount > 0 ? `(${alertCount}) AgentClef` : 'AgentClef';

  // Adapter status pills
  const pillsEl = document.getElementById('adapter-pills');
  pillsEl.innerHTML = Object.entries(state.adapters || {})
    .map(([name, info]) => {
      const failed = info.state === 'error';
      const partial = info.state === 'partial' || suspectCards(cards, name).length > 0;
      const cls = failed ? 'adapter-pill is-error' : partial ? 'adapter-pill is-partial'
        : info.available ? 'adapter-pill' : 'adapter-pill off';
      const label = failed ? `⚠ ${t('adapter_error', { name })}` : partial ? `⚠ ${name} ${info.count}`
        : info.available ? `${name} ${info.count}` : t('adapter_off', { name });
      return `<span class="${cls}" title="${escapeHtml(info.source || '')}">${label}</span>`;
    })
    .join('');

  // Local PC CPU / RAM pill
  const sysEl = document.getElementById('system-pill');
  if (state.system) {
    const { cpuPct, memPct, memUsedGb, memTotalGb, load1m } = state.system;
    sysEl.textContent = `CPU ${cpuPct}% · RAM ${memUsedGb}/${memTotalGb}GB (${memPct}%)`;
    sysEl.title = t('system_load', { load: load1m, mem: memPct });
    sysEl.classList.remove('hidden', 'is-warn', 'is-high');
    if (cpuPct >= 85 || memPct >= 88) {
      sysEl.classList.add('is-high');
    } else if (cpuPct >= 65 || memPct >= 75) {
      sysEl.classList.add('is-warn');
    }
  } else {
    sysEl.classList.add('hidden');
  }

  // Notify button label
  const notifyBtn = document.getElementById('btn-toggle-notify');
  notifyBtn.textContent = state.settings?.notifyMacOS ? t('notify_on') : t('notify_off');

  // Lookback period select
  const lookbackSelect = document.getElementById('lookback-select');
  if (lookbackSelect) {
    const days = String(state.settings?.lookbackDays || 14);
    if (![...lookbackSelect.options].some((o) => o.value === days)) {
      const opt = document.createElement('option');
      opt.value = days;
      opt.textContent = `${days}d`;
      lookbackSelect.appendChild(opt);
    }
    lookbackSelect.value = days;
  }

  // View tabs active state
  document.querySelectorAll('.view-tab[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });

  // The archive ignores the status filter, so it must not look applied there.
  const statusFilter = ['archive', 'pr'].includes(state.view) ? null : state.statusFilter;
  document.querySelectorAll('.kpi-card').forEach((card) => {
    card.classList.toggle('active', statusFilter === card.dataset.status);
  });

  // Agent filter chips
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.agent === state.agentFilter);
  });

  // Sources that could not be read, or only partly understood
  const issues = describeSourceIssues(cards);
  const sourceBanner = document.getElementById('source-banner');
  sourceBanner.classList.toggle('hidden', issues.length === 0);
  const issueHtml = issues.map((line) => `<div>⚠️ ${escapeHtml(line)}</div>`).join('');
  if (sourceBanner.innerHTML !== issueHtml) sourceBanner.innerHTML = issueHtml;

  // Setup banner (auto-detect missing global rules on a new MacBook)
  const setupBanner = document.getElementById('setup-banner');
  const missingAgents = state.setup?.missing || [];
  if (missingAgents.length > 0 && !state.setupBannerDismissed) {
    document.getElementById('setup-banner-text').textContent =
      t('setup_banner_msg', { agents: missingAgents.join(' · ') });
    setupBanner.classList.remove('hidden');
  } else {
    setupBanner.classList.add('hidden');
  }

  // Filter banner
  const banner = document.getElementById('filter-banner');
  const activeFilters = [];
  if (statusFilter) activeFilters.push(getStatusMeta(statusFilter).label);
  if (state.agentFilter !== 'all' && state.view !== 'pr') activeFilters.push(state.agentFilter);
  if (state.search.trim()) activeFilters.push(`"${state.search.trim()}"`);

  if (activeFilters.length > 0) {
    document.getElementById('filter-banner-text').textContent = activeFilters.join(' · ');
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function renderTaskCard(task, { showRepo = true } = {}) {
  const st = getStatusMeta(task.status);
  const epic = state.epics.find((e) => e.id === task.epicId);
  const prLinks = Array.isArray(task.prLinks) ? task.prLinks : [];

  // Action sub-badge for attention tasks
  const isUnreadable = task.status === 'attention' && task.actionType === 'unreadable';
  const isEstimate = task.status === 'running' && task.statusBasis === 'estimate';
  const unsure = isSuspect(task);
  let actionBadgeHtml = '';
  if (isEstimate) {
    actionBadgeHtml = `<span class="badge badge-unsure">${t('badge_estimate')}</span>`;
  } else if (task.status === 'attention') {
    if (isUnreadable) {
      actionBadgeHtml = `<span class="badge badge-unsure">${t(task.readFailed ? 'badge_read_failed' : 'badge_unreadable')}</span>`;
    } else if (task.actionType === 'blocked') {
      actionBadgeHtml = `<span class="badge badge-blocked">${t('badge_blocked')}</span>`;
    } else if (task.actionType === 'decision') {
      actionBadgeHtml = `<span class="badge badge-decision">${t('badge_decision')}</span>`;
    } else {
      actionBadgeHtml = `<span class="badge badge-review">${t('badge_review')}</span>`;
    }
  }
  if (unsure) actionBadgeHtml += `<span class="badge badge-unsure">${t('badge_suspect')}</span>`;

  // Status-specific at-a-glance callout
  let calloutLabel = t('callout_done');
  let calloutVariant = 'done';
  const pendingRequest = task.liveRun?.approval;
  let calloutText = pendingRequest?.kind ? requestCardText(pendingRequest) : agyText(task, task.actionHighlight || task.summary || '-');

  // Codex can work on after asking. Then the card keeps saying what runs and adds the question.
  const questions = !awaitsApproval(task) && (task.status === 'running' || task.actionType === 'decision') ? openQuestions(task) : [];
  let questionHtml = '';
  if (questions.length) {
    const text = requestCardText({ kind: 'question', questions, detail: questions[0].question });
    if (task.status === 'running') questionHtml = `<p class="callout-text">${escapeHtml(text)}</p>`;
    else calloutText = text;
    if (questions[0].options.length) {
      questionHtml += `<ul class="callout-options">${questions[0].options.map((o) => `<li>${escapeHtml(o.label)}</li>`).join('')}</ul>`;
    }
  }

  if (isUnreadable) {
    calloutLabel = t('callout_unreadable');
    calloutVariant = 'unsure';
    calloutText = t(task.readFailed ? 'read_failed_text' : 'unreadable_text');
  } else if (task.status === 'attention') {
    if (task.actionType === 'blocked') {
      if (task.scheduleReason) calloutText = t(`schedule_cut_${task.scheduleReason}`);
      calloutLabel = t('callout_blocked');
      calloutVariant = 'blocked';
    } else if (task.actionType === 'decision') {
      calloutLabel = t('callout_decision');
      calloutVariant = 'decision';
    } else {
      calloutLabel = t('callout_review');
      calloutVariant = 'review';
    }
  } else if (task.status === 'running') {
    calloutLabel = t('callout_running');
    calloutVariant = 'running';
  } else if (task.status === 'waiting') {
    calloutLabel = t('callout_waiting');
    calloutVariant = 'waiting';
  } else {
    calloutLabel = t('callout_done');
    calloutVariant = 'done';
  }

  const recovery = recoveryView(task);
  if (recovery) {
    actionBadgeHtml = '<span class="badge badge-blocked">'+recovery.badge+'</span>';
    calloutLabel = recovery.label;
    calloutText = recovery.text;
  }

  if (task.kept) {
    actionBadgeHtml = `<span class="badge badge-unsure">${t('badge_no_record')}</span>`;
    calloutLabel = escapeHtml(t('queue_kept', { n: task.queue.items.length }));
    calloutVariant = 'unsure';
    calloutText = task.queue.items.find((item) => item.prompt.trim())?.prompt || t('kept_only_images');
  }

  // Progress bar (if structured steps exist from update_steps / update_plan / TodoWrite)
  let progressHtml = '';
  if (task.progress && task.progress.total > 0) {
    const pct = Math.min(100, Math.round((task.progress.done / task.progress.total) * 100));
    const stepText = t('step_progress', { done: task.progress.done, total: task.progress.total });
    progressHtml = `
      <div class="card-progress">
        <div class="progress-track"><div class="progress-fill is-${calloutVariant}" style="width:${pct}%"></div></div>
        <span class="mono progress-label">${stepText}</span>
      </div>
    `;
  }

  const prChipsHtml = prLinks
    .map(
      (pr) =>
        `<a class="pr-chip mono" href="${escapeHtml(pr.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escapeHtml(pr.label)} ↗</a>`
    )
    .join('');

  const showRecentPrompt =
    task.lastUserPrompt &&
    task.lastUserPrompt.length > 4 &&
    !task.title.startsWith(task.lastUserPrompt.slice(0, 18));

  const quietSec = Math.max(0, Math.floor((Date.now() - task.updatedAt) / 1000));
  const unsureNote = task.kept
    ? `<p class="callout-note">${t('kept_note')}</p>`
    : unsure
    ? `<p class="callout-note">${t('suspect_note')}</p>`
    : isEstimate
    ? `<p class="callout-note">${quietSec < 60 ? t('estimate_note_sec', { n: quietSec }) : t('estimate_note_min', { n: Math.floor(quietSec / 60) })}</p>`
    : '';

  const reviewKeys = !task.archived && task.children?.some(child => child.reviewKey)
    ? [task, ...task.children].map(member => member.reviewKey).filter(Boolean) : [];
  const quickActionsHtml = recovery ? `<div class="card-footer-actions">${recovery.actions}</div>` :
    !task.archived && !task.kept && task.status === 'attention'
      ? `<div class="card-footer-actions">
          <button type="button" class="btn btn-wait" data-wait-id="${escapeHtml(task.id)}">${t('btn_wait')}</button>
          <button type="button" class="btn btn-ack" data-ack-id="${escapeHtml(task.id)}">${t('btn_ack')}</button>
        </div>`
      : !task.archived && task.status === 'waiting'
        ? `<div class="card-footer-actions">
            <button type="button" class="btn btn-ack" data-ack-id="${escapeHtml(task.id)}">${t('btn_ack')}</button>
          </div>`
        : '';

  const decisions = (task.children || []).filter(child => childState(child) === 'decision');

  return `
    <article class="task-card is-${task.status} ${decisions.length ? 'has-decision' : ''} ${task.actionType === 'blocked' ? 'is-blocked' : task.actionType === 'decision' ? 'is-decision' : ''}" data-task-id="${escapeHtml(task.id)}">
      <div style="display:flex;flex-direction:column;gap:8px;min-width:0;">
        <div class="card-top">
          <div class="badge-row">
            ${countKinds(decisions).map(({ kind, n }) => `<span class="badge badge-decision">${t('child_alert_' + kind, { n })}</span>`).join('')}
            <span class="badge badge-${task.status}">
              <span class="status-dot dot-${task.status}"></span>
              ${st.label}
            </span>
            ${actionBadgeHtml}
            <span class="badge badge-${escapeHtml(task.agent)}">${escapeHtml(agentLabel(task))}</span>
    ${task.liveRun?.status === 'running' && !task.liveRun.approval ? `<span class="badge badge-running">${t('badge_web_running')}</span>` : ''}
            ${epic ? `<span class="epic-pill"><span class="status-dot" style="background:${escapeHtml(epic.color)}"></span>${escapeHtml(epic.name)}</span>` : ''}
            ${task.sourceDeleted ? `<span class="badge badge-deleted">${t('source_deleted')}</span>` : ''}
            ${task.kept ? '' : textBadges(task)}
          </div>
          <span class="mono muted" style="font-size:11px;flex-shrink:0;">${formatRelativeTime(task.updatedAt)}</span>
        </div>

        <h3 class="card-title">${escapeHtml(task.title)}</h3>

        <div class="card-repo mono">
          ${showRepo ? `<span class="repo-tag">${escapeHtml(task.repo)}</span><span>/</span>` : ''}
          <span class="truncate">${escapeHtml(task.branch)}</span>
          ${prChipsHtml}
        </div>

        ${decisions.length && !familyOpen(task) ? childQuestionMarkup(task, decisions[0]) : ''}
        <div class="card-callout is-${calloutVariant}">
          <div class="callout-header">
            <span class="callout-label">${calloutLabel}</span>
            ${progressHtml}
          </div>
          <p class="callout-text">${escapeHtml(calloutText)}</p>
          ${questionHtml}
          ${unsureNote}
        </div>
      </div>

      ${familyMarkup(task)}
      <div class="card-footer">
        <span class="truncate" style="flex:1;min-width:0;">
          ${showRecentPrompt
            ? `<span class="muted">${t('recent_prompt_prefix')}</span> ${escapeHtml(task.lastUserPrompt)}`
            : `<span class="mono">${t('elapsed_prefix')} ${formatElapsed(task.createdAt, task.updatedAt)}</span>`}
        </span>
        ${quickActionsHtml}
        ${reviewKeys.length ? `<button type="button" class="btn btn-ack bulk-review" data-review-keys="${escapeHtml(reviewKeys.join(','))}">${t('bulk_review', { n: reviewKeys.length })}</button>` : ''}
      </div>
    </article>
  `;
}

export function renderBoard() {
  withDraft = draftTasks();
  document.getElementById('btn-schedules').classList.toggle('hidden', !state.schedules);
  const warning = document.getElementById('recovery-warning');
  warning.textContent = state.settings.recoveryFailed ? t('recover_storage') : '';
  const active = getActiveTasks();
  const archived = getArchivedTasks();
  const cards = state.view === 'epic' ? getActiveTasks({ byEpic: true }) : active;
  updateHeaderAndKpis(active, archived, cards);
  const root = document.getElementById('board-root');
  if (renderPrView(root)) return;

  if (state.view === 'archive') {
    const items = filterTasks(archived);
    if (items.length === 0) {
      root.innerHTML = `<div class="empty-state">${t('empty_archive')}</div>`;
      return;
    }
    root.innerHTML = `
      <div class="section-group">
        <div class="section-header">
          <div class="section-title-wrap">
            <h2 class="section-title">${t('archive_title')}</h2>
            <span class="count-badge">${items.length}</span>
          </div>
          <span class="muted" style="font-size:12px;">${t('archive_desc')}</span>
        </div>
        <div class="card-grid">${items.map((tItem) => renderTaskCard(tItem)).join('')}</div>
      </div>
    `;
    bindCardClicks();
    return;
  }

  // The counts above stay the same in every view.
  const items = filterTasks(cards);
  if (items.length === 0) {
    root.innerHTML = `
      <div class="empty-state">
        ${t('empty_active')}<br/>
        <span style="font-size:12px;">${t('empty_active_sub')}</span>
      </div>
    `;
    return;
  }

  if (state.view === 'status') {
    const order = ['attention', 'running', 'waiting', 'done'];
    root.innerHTML = order
      .map((key) => {
        const groupItems = items.filter((item) => item.groupStatus === key);
        if (groupItems.length === 0) return '';
        if (key === 'attention') {
          const pri = (tItem) => tItem.priority;
          groupItems.sort((a, b) => {
            const diff = pri(a) - pri(b);
            if (diff !== 0) return diff;
            return (b.updatedAt || 0) - (a.updatedAt || 0);
          });
        }
        const meta = getStatusMeta(key);
        const gridClass = key === 'done' ? 'card-grid' : 'card-grid wide';
        return `
          <div class="section-group">
            <div class="section-header">
              <div class="section-title-wrap">
                <span class="status-dot dot-${key}"></span>
                <h2 class="section-title">${meta.title}</h2>
                <span class="count-badge">${groupItems.length}</span>
              </div>
              <span class="muted" style="font-size:12px;">${meta.desc}</span>
            </div>
            <div class="${gridClass}">${groupItems.map((item) => renderTaskCard(item)).join('')}</div>
          </div>
        `;
      })
      .join('');
  } else if (state.view === 'repo') {
    const repoNames = [...new Set(items.map((item) => item.repo))];
    root.innerHTML = repoNames
      .map((repo) => {
        const groupItems = items
          .filter((item) => item.repo === repo)
          .sort((a, b) => getStatusMeta(a.groupStatus).order - getStatusMeta(b.groupStatus).order);
        const needCount = groupItems.filter((item) => item.groupStatus === 'attention' || item.groupStatus === 'blocked').length;
        return `
          <div class="section-group group-box">
            <div class="section-header">
              <div class="section-title-wrap">
                <h2 class="section-title mono">${escapeHtml(repo)}</h2>
                <span class="count-badge">${t('repo_sessions', { n: groupItems.length })}</span>
              </div>
              ${needCount > 0 ? `<span style="font-size:12px;color:var(--attention);font-weight:600;">${t('repo_need_check', { n: needCount })}</span>` : `<span class="muted" style="font-size:12px;">${t('repo_ok')}</span>`}
            </div>
            <div class="card-grid">${groupItems.map((item) => renderTaskCard(item, { showRepo: false })).join('')}</div>
          </div>
        `;
      })
      .join('');
  } else if (state.view === 'epic') {
    const sections = state.epics.map((epic) => {
      const groupItems = items
        .filter((item) => item.epicId === epic.id)
        .sort((a, b) => getStatusMeta(a.groupStatus).order - getStatusMeta(b.groupStatus).order);
      return `
        <div class="section-group group-box">
          <div class="section-header">
            <div class="section-title-wrap">
              <span class="status-dot" style="background:${escapeHtml(epic.color)};width:10px;height:10px;"></span>
              <h2 class="section-title">${escapeHtml(epic.name)}</h2>
              <span class="count-badge">${groupItems.length}</span>
              ${epic.description ? `<span class="muted" style="font-size:12px;">— ${escapeHtml(epic.description)}</span>` : ''}
            </div>
            <button class="btn btn-ghost btn-delete-epic" data-epic-id="${escapeHtml(epic.id)}">${t('btn_delete_epic')}</button>
          </div>
          ${groupItems.length > 0
            ? `<div class="card-grid">${groupItems.map((item) => renderTaskCard(item)).join('')}</div>`
            : `<div class="muted" style="font-size:12px;padding:10px 4px;">${t('no_epic_tasks')}</div>`
          }
        </div>
      `;
    });

    const unassigned = items.filter((item) => !item.epicId || !state.epics.some((e) => e.id === item.epicId));
    sections.push(`
      <div class="section-group group-box">
        <div class="section-header">
          <div class="section-title-wrap">
            <h2 class="section-title">${t('unassigned_epic')}</h2>
            <span class="count-badge">${unassigned.length}</span>
          </div>
          <span class="muted" style="font-size:12px;">${t('unassigned_epic_desc')}</span>
        </div>
        <div class="card-grid">${unassigned.map((item) => renderTaskCard(item)).join('')}</div>
      </div>
    `);

    root.innerHTML = sections.join('');

    root.querySelectorAll('.btn-delete-epic').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(t('confirm_delete_epic'))) return;
        if (!await trySave(`/api/epics/${encodeURIComponent(btn.dataset.epicId)}`, { method: 'DELETE' })) return;
        showToast(t('toast_epic_deleted'));
      });
    });
  }

  bindCardClicks();
}

function bindCardClicks() {
  document.querySelectorAll('.task-card').forEach((el) => {
    el.addEventListener('click', (e) => {
      const action = e.target.closest('[data-recover]');
      if (action) return recover(state.tasks.find(t=>t.id===el.dataset.taskId), action.dataset.recover, renderBoard);
      const child = e.target.closest('[data-child-id]');
      if (child) return openDrawer(child.dataset.childId);
      if (e.target.closest('.family-toggle') || e.target.closest('.family-alert')) {
        const id = el.dataset.taskId;
        const toggles = state.search.trim() ? foldedSearchResults : expandedFamilies;
        if (toggles.has(id)) toggles.delete(id);
        else toggles.add(id);
        renderBoard();
        [...document.querySelectorAll('.task-card')].find(card => card.dataset.taskId === id)?.querySelector('.family-toggle')?.focus();
        return;
      }
      if (!e.target.closest('.family')) openDrawer(el.dataset.taskId);
    });
  });
  document.querySelectorAll('.bulk-review').forEach(btn => {
    btn.addEventListener('click', async event => {
      event.stopPropagation();
      btn.disabled = true;
      const keys = btn.dataset.reviewKeys.split(',');
      const rootId = btn.closest('.task-card').dataset.taskId;
      try {
        const { count, batch } = await api('/api/reviews/ack', {
          method: 'POST', body: JSON.stringify({ rootId, keys }),
        });
        if (!count) return showToast(t('bulk_changed'));
        showToast(t('bulk_done', { n: count }), {
          bulk: true,
          undo: async () => {
            const result = await api('/api/reviews/undo', { method: 'POST', body: JSON.stringify({ batch }) });
            if (!result.count) throw new Error(t('bulk_changed'));
          },
        });
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  });
  document.querySelectorAll('[data-ack-id]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const taskId = btn.dataset.ackId;
      const task = state.tasks.find(t => t.id === taskId) ||
        [...getActiveTasks(), ...getArchivedTasks()].flatMap(group => group.children).find(child => child.id === taskId);
      if (!task) return;
      const prev = {
        acknowledgedAt: task.acknowledgedAt ?? null,
        statusOverride: task.statusOverride ?? null,
      };
      btn.disabled = true;
      const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          acknowledgedAt: task.updatedAt || Date.now(),
          statusOverride: null,
        }),
      });
      if (!saved) {
        btn.disabled = false;
        return;
      }
      showToast(t('toast_ack'), {
        undo: () =>
          api(`/api/tasks/${encodeURIComponent(taskId)}`, {
            method: 'PATCH',
            body: JSON.stringify(prev),
          }),
      });
    });
  });
  document.querySelectorAll('.btn-wait').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const taskId = btn.dataset.waitId;
      const task = state.tasks.find(t => t.id === taskId);
      if (!task) return;
      const prev = {
        acknowledgedAt: task.acknowledgedAt ?? null,
        statusOverride: task.statusOverride ?? null,
      };
      btn.disabled = true;
      const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          statusOverride: 'waiting',
          acknowledgedAt: null,
        }),
      });
      if (!saved) {
        btn.disabled = false;
        return;
      }
      showToast(t('toast_waiting'), {
        undo: () =>
          api(`/api/tasks/${encodeURIComponent(taskId)}`, {
            method: 'PATCH',
            body: JSON.stringify(prev),
          }),
      });
    });
  });
}
