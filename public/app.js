import {
  applySnapshot, awaitsApproval, childState, EPIC_COLORS, filterTasks, getActiveTasks, getArchivedTasks,
  state,
} from './app/state.js';
import {
  agentLabel, agyText, api, escapeHtml, formatElapsed, formatRelativeTime, getStatusMeta, placeToast,
  showToast, t, trySave,
} from './app/common.js';
import {
  bindImageInputHandlers, handleModelChange, populateAgentModelControls, readModelControlValue,
  renderImageChips, renderModelNote,
} from './app/controls.js';
import { requestCardText, restoreRequests } from './app/request.js';
import {
  carryPendingNotes, initDrawer, loadDrawerGitSummary, openDrawer, refreshDrawer, renderDrawerDynamic,
  renderPermissionOptions, renderResumeLabel,
} from './app/drawer.js';

const CHANGELOG = window.AGENTCLEF_CHANGELOG;

function applyStaticTranslations() {
  document.documentElement.lang = state.lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.dataset.i18nPlaceholder;
    if (key) el.placeholder = t(key);
  });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll('[data-i18n-label]').forEach((el) => el.setAttribute('aria-label', t(el.dataset.i18nLabel)));
  renderReleases();
}

window.addEventListener('resize', placeToast);

const expandedFamilies = new Set();
const foldedSearchResults = new Set();

// The reason a parent is listed under "your turn" when only a child waits for an answer.
function childQuestionMarkup(task, child) {
  const question = child.actionHighlight || child.summary;
  return `<div class="family"><div class="family-alert">
    <div class="family-question"><b>${escapeHtml(child.title)}</b>
      ${question ? `<span>${escapeHtml(question)}</span>` : ''}</div>
    <button type="button" class="family-view">${t('child_view')} ›</button>
    ${task.archived || awaitsApproval(child) ? '' : `<button type="button" class="btn btn-ack" data-ack-id="${escapeHtml(child.id)}">${t('child_ack')}</button>`}
  </div></div>`;
}

function familyOpen(task) {
  return state.search.trim() ? !foldedSearchResults.has(task.id) : expandedFamilies.has(task.id);
}

function familyMarkup(task) {
  if (!task.children?.length) return '';
  const open = familyOpen(task);
  const counts = new Map();
  const rows = task.children.map(child => {
    const key = childState(child);
    const label = t('child_' + key);
    counts.set(label, (counts.get(label) || 0) + 1);
    const detail = child.actionHighlight || child.summary || '';
    const prompt = child.lastUserPrompt;
    const steps = child.progress;
    const tag = child.selectable ? 'button' : 'div';
    const target = child.selectable ? `type="button" data-child-id="${escapeHtml(child.id)}"` : '';
    return `<${tag} ${target} class="family-child child-${escapeHtml(key)}" style="--level:${Math.min(child.depth - 1, 4)}">
      <span class="family-copy"><strong>${escapeHtml(child.title)}</strong>
        ${detail ? `<span class="muted">${escapeHtml(detail)}</span>` : ''}
        ${prompt && prompt !== child.title && prompt !== detail ? `<span class="muted">${t('recent_prompt_prefix')} ${escapeHtml(prompt)}</span>` : ''}
      </span>
      ${steps?.total > 0 ? `<span class="family-steps"><progress value="${Number(steps.done)}" max="${Number(steps.total)}"></progress> ${escapeHtml(t('step_progress',steps))}</span>` : ''}
      <span class="family-state">● ${escapeHtml(label)}</span>
      ${!child.selectable && child.status === 'attention' && child.updatedAt
        ? `<button type="button" class="btn btn-ack" data-ack-id="${escapeHtml(child.id)}">${t('btn_ack')}</button>` : ''}
    </${tag}>`;
  }).join('');
  return `<section class="family">
    <button type="button" class="family-toggle" aria-expanded="${open}">
      ${t('child_count', { n: task.children.length })}
      <span>${escapeHtml([...counts].map(([label, n]) => label + ' ' + n).join('　·　'))}</span>
    </button>
    ${open ? rows : ''}
  </section>`;
}

function describeSourceIssues() {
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
  }
  return lines;
}

function updateHeaderAndKpis(active, archived) {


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
      const partial = info.state === 'partial';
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
  const statusFilter = state.view === 'archive' ? null : state.statusFilter;
  document.querySelectorAll('.kpi-card').forEach((card) => {
    card.classList.toggle('active', statusFilter === card.dataset.status);
  });

  // Agent filter chips
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.agent === state.agentFilter);
  });

  // Sources that could not be read, or only partly understood
  const issues = describeSourceIssues();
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
  if (state.agentFilter !== 'all') activeFilters.push(state.agentFilter);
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

  // Status-specific at-a-glance callout
  let calloutLabel = t('callout_done');
  let calloutVariant = 'done';
  const pendingRequest = task.liveRun?.approval;
  let calloutText = pendingRequest?.kind ? requestCardText(pendingRequest) : agyText(task, task.actionHighlight || task.summary || '-');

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
  const estimateNote = isEstimate
    ? `<p class="callout-note">${quietSec < 60 ? t('estimate_note_sec', { n: quietSec }) : t('estimate_note_min', { n: Math.floor(quietSec / 60) })}</p>`
    : '';

  const reviewKeys = !task.archived && task.children?.some(child => child.reviewKey)
    ? [task, ...task.children].map(member => member.reviewKey).filter(Boolean) : [];
  const quickActionsHtml =
    !task.archived && task.status === 'attention'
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
            ${decisions.length ? `<span class="badge badge-decision">${t('child_alert', { n: decisions.length })}</span>` : ''}
            <span class="badge badge-${task.status}">
              <span class="status-dot dot-${task.status}"></span>
              ${st.label}
            </span>
            ${actionBadgeHtml}
            <span class="badge badge-${escapeHtml(task.agent)}">${escapeHtml(agentLabel(task))}</span>
    ${task.liveRun?.status === 'running' && !task.liveRun.approval ? `<span class="badge badge-running">${t('badge_web_running')}</span>` : ''}
            ${epic ? `<span class="epic-pill"><span class="status-dot" style="background:${escapeHtml(epic.color)}"></span>${escapeHtml(epic.name)}</span>` : ''}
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
          ${estimateNote}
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

function renderAgyAvailability() {
  const cli = state.adapters?.Gemini?.cli;
  const agyBtn = document.querySelector('[data-new-agent="Antigravity"]');
  const hint = document.getElementById('agy-availability');
  agyBtn.disabled = !cli?.available;
  hint.textContent = cli?.available ? '' : t(cli?.reason || 'agy_missing');
  hint.classList.toggle('hidden', !!cli?.available || !cli);
  agyBtn.classList.toggle('hidden', !cli);
  agyBtn.parentElement.style.gridTemplateColumns = cli ? '' : 'repeat(2, minmax(0, 1fr))';
}

function renderBoard() {
  document.getElementById('btn-schedules').classList.toggle('hidden', !state.schedules);
  const active = getActiveTasks();
  const archived = getArchivedTasks();
  updateHeaderAndKpis(active, archived);
  const root = document.getElementById('board-root');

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
  const items = filterTasks(state.view === 'epic' ? getActiveTasks({ byEpic: true }) : active);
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

function openEpicModal() {
  document.getElementById('epic-name').value = '';
  document.getElementById('epic-desc').value = '';
  const colorsEl = document.getElementById('epic-colors');
  colorsEl.innerHTML = EPIC_COLORS.map(
    (c) => `<button type="button" class="color-swatch ${c === state.selectedEpicColor ? 'selected' : ''}" data-color="${c}" style="background:${c}"></button>`
  ).join('');
  colorsEl.querySelectorAll('.color-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedEpicColor = btn.dataset.color;
      colorsEl.querySelectorAll('.color-swatch').forEach((b) => b.classList.toggle('selected', b === btn));
    });
  });

  document.getElementById('epic-modal-backdrop').classList.remove('hidden');
  document.getElementById('epic-modal').classList.remove('hidden');
  document.getElementById('epic-name').focus();
}

function closeEpicModal() {
  document.getElementById('epic-modal-backdrop').classList.add('hidden');
  document.getElementById('epic-modal').classList.add('hidden');
}

function renderReleases() {
  document.getElementById('version-number').textContent = `v${CHANGELOG[0].version}`;
  document.getElementById('release-list').innerHTML = CHANGELOG.map((release, i) => `
    <section class="release">
      <div class="release-head">
        <strong class="mono">v${escapeHtml(release.version)}</strong>
        ${i === 0 ? `<span class="badge badge-review">${t('version_current')}</span>` : ''}
        <time class="muted">${escapeHtml(release.date)}</time>
      </div>
      <ul class="release-changes">
        ${release.changes.map((c) => `
          <li><span class="change-tag change-${c.type}">${t(`change_${c.type}`)}</span><span>${escapeHtml(c[state.lang] || c.ko)}</span></li>
        `).join('')}
      </ul>
    </section>
  `).join('');
}

function openVersionModal() {
  document.getElementById('version-backdrop').classList.remove('hidden');
  document.getElementById('version-modal').classList.remove('hidden');
  document.getElementById('btn-close-version').focus();
}

function closeVersionModal() {
  document.getElementById('version-backdrop').classList.add('hidden');
  document.getElementById('version-modal').classList.add('hidden');
  document.getElementById('btn-version').focus();
}

// The window shows what was loaded when it was opened or refreshed. Live updates leave it alone,
// so the text does not move while it is being read.
let conversation = null; // { id, agent, title, loaded }
let conversationRequest = 0;

function openConversation() {
  const task = state.tasks.find((item) => item.id === state.selectedTaskId);
  if (!task) return;
  conversation = { id: task.id, agent: task.agent, title: task.title, loaded: false };
  document.getElementById('conversation-subtitle').textContent = task.title;
  document.getElementById('conversation-backdrop').classList.remove('hidden');
  document.getElementById('conversation-modal').classList.remove('hidden');
  document.getElementById('btn-close-conversation').focus();
  loadConversation();
}

function closeConversation() {
  conversation = null;
  conversationRequest++;
  document.getElementById('conversation-list').innerHTML = '';
  document.getElementById('conversation-backdrop').classList.add('hidden');
  document.getElementById('conversation-modal').classList.add('hidden');
  document.getElementById('btn-open-conversation').focus();
}

async function loadConversation() {
  const view = conversation;
  if (!view) return;
  const request = ++conversationRequest;
  const listEl = document.getElementById('conversation-list');
  // Once there is something to read, messages go below it instead of replacing it.
  const say = (key) => {
    const noteEl = document.getElementById('conversation-note');
    noteEl.classList.toggle('hidden', !view.loaded || !key);
    noteEl.textContent = view.loaded && key ? t(key) : '';
    if (!view.loaded) listEl.innerHTML = `<div class="conversation-empty" role="status">${t(key)}</div>`;
  };
  say('conversation_loading');
  let turns;
  let partial;
  try {
    ({ turns, partial } = await api(`/api/tasks/${encodeURIComponent(view.id)}/conversation`));
  } catch {
    if (request === conversationRequest) say(view.loaded ? 'conversation_refresh_failed' : 'conversation_failed');
    return;
  }
  // The window was closed, opened for another task or refreshed again in the meantime.
  if (request !== conversationRequest) return;
  view.loaded = turns.length > 0;
  say(!view.loaded ? 'conversation_empty' : partial ? 'conversation_partial' : '');
  document.getElementById('conversation-subtitle').textContent =
    view.loaded ? `${view.title} · ${t('timeline_count', { n: turns.length })}` : view.title;
  if (!view.loaded) return;
  listEl.innerHTML = turns.map((turn) => `
    <div class="timeline-turn is-${turn.role === 'user' ? 'user' : 'assistant'}">
      <div class="timeline-turn-meta">
        <strong>${turn.role === 'user' ? t('me_label') : `🤖 ${escapeHtml(view.agent)}`}</strong>
        <span class="mono">${escapeHtml(turn.time || '')}</span>
      </div>
      <div class="conversation-text">${escapeHtml(turn.text)}</div>
      ${turn.truncated ? `<div class="conversation-cut">${t('conversation_cut')}</div>` : ''}
    </div>`).join('');
  listEl.scrollTop = listEl.scrollHeight;
}

function openNewTaskModal() {
  const repoSelect = document.getElementById('new-task-repo-select');
  const customInput = document.getElementById('new-task-cwd-custom');
  const repos = state.knownRepos || [];

  repoSelect.innerHTML = [
    ...repos.map(
      (r) => `<option value="${escapeHtml(r.cwd)}">${escapeHtml(r.repo)} (${escapeHtml(r.branch)}) — ${escapeHtml(r.cwd)}</option>`
    ),
    `<option value="__custom__">${t('opt_custom_cwd')}</option>`,
  ].join('');

  if (repos.length === 0) {
    repoSelect.value = '__custom__';
    customInput.classList.remove('hidden');
  } else {
    repoSelect.value = repos[0].cwd;
    customInput.classList.add('hidden');
  }
  customInput.value = '';

  const epicSelect = document.getElementById('new-task-epic');
  epicSelect.innerHTML = [
    `<option value="">${t('no_epic_opt')}</option>`,
    ...state.epics.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`),
  ].join('');

  document.getElementById('new-task-worktree').checked = false;
  document.getElementById('new-task-branch-row').classList.add('hidden');
  document.getElementById('new-task-branch').value = '';
  document.getElementById('new-task-title').value = '';
  document.getElementById('new-task-prompt').value = '';
  state.newTaskImages = [];
  renderImageChips('newTaskImages', 'new-task-image-list');

  document.querySelectorAll('.agent-toggle-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.newAgent === state.newTaskAgent);
  });
  populateAgentModelControls({
    agent: state.newTaskAgent,
    modelSelectId: 'new-task-model',
    customInputId: 'new-task-model-custom',
    effortSelectId: 'new-task-effort',
    compact: false,
    preserveValue: false,
  });

  document.getElementById('new-task-backdrop').classList.remove('hidden');
  document.getElementById('new-task-modal').classList.remove('hidden');
  document.getElementById('new-task-prompt').focus();
}

function closeNewTaskModal() {
  document.getElementById('new-task-backdrop').classList.add('hidden');
  document.getElementById('new-task-modal').classList.add('hidden');
}

// Event Listeners
document.querySelectorAll('.view-tab[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.view = btn.dataset.view;
    localStorage.setItem('agentclef_view', state.view);
    renderBoard();
  });
});

document.querySelectorAll('.kpi-card').forEach((card) => {
  card.addEventListener('click', () => {
    const st = card.dataset.status;
    state.statusFilter = state.statusFilter === st ? null : st;
    if (state.view === 'archive') state.view = 'status';
    renderBoard();
  });
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    state.agentFilter = chip.dataset.agent;
    renderBoard();
  });
});

document.getElementById('search-input').addEventListener('input', (e) => {
  foldedSearchResults.clear();
  state.search = e.target.value;
  renderBoard();
});

document.getElementById('btn-apply-setup-rules').addEventListener('click', async () => {
  const btn = document.getElementById('btn-apply-setup-rules');
  btn.disabled = true;
  btn.textContent = t('btn_setup_applying');
  try {
    const res = await api('/api/setup/rules', {
      method: 'POST',
      body: JSON.stringify({ lang: state.lang }),
    });
    const names = (res.updated || []).map((u) => u.agent).join(' · ');
    showToast(names ? t('toast_setup_done', { names }) : t('toast_setup_none'));
  } catch (err) {
    showToast(t('toast_setup_failed', { reason: err.message }));
  } finally {
    btn.disabled = false;
    btn.textContent = t('btn_setup_apply');
  }
});

document.getElementById('btn-dismiss-setup-banner').addEventListener('click', () => {
  state.setupBannerDismissed = true;
  sessionStorage.setItem('agentclef_setup_dismissed', '1');
  document.getElementById('setup-banner').classList.add('hidden');
});

document.getElementById('btn-clear-filters').addEventListener('click', () => {
  state.statusFilter = null;
  state.agentFilter = 'all';
  state.search = '';
  document.getElementById('search-input').value = '';
  renderBoard();
});

initDrawer();

document.getElementById('btn-new-task').addEventListener('click', openNewTaskModal);
document.getElementById('btn-close-new-task').addEventListener('click', closeNewTaskModal);
document.getElementById('btn-cancel-new-task').addEventListener('click', closeNewTaskModal);
document.getElementById('new-task-backdrop').addEventListener('click', closeNewTaskModal);

document.querySelectorAll('.agent-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.newTaskAgent = btn.dataset.newAgent;
    document.querySelectorAll('.agent-toggle-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    populateAgentModelControls({
      agent: state.newTaskAgent,
      modelSelectId: 'new-task-model',
      customInputId: 'new-task-model-custom',
      effortSelectId: 'new-task-effort',
      compact: false,
      preserveValue: false,
    });
  });
});

document.getElementById('new-task-model').addEventListener('change', (e) => {
  const customInput = document.getElementById('new-task-model-custom');
  const isCustom = e.target.value === '__custom__';
  customInput.classList.toggle('hidden', !isCustom);
  handleModelChange('new-task-model');
  if (isCustom) customInput.focus();
});
document.getElementById('new-task-model-custom').addEventListener('input', () => renderModelNote('new-task-model'));
document.getElementById('new-task-model-custom').addEventListener('change', () => handleModelChange('new-task-model'));
document.getElementById('new-task-effort').addEventListener('change', () => renderModelNote('new-task-model'));

document.getElementById('new-task-repo-select').addEventListener('change', (e) => {
  const customInput = document.getElementById('new-task-cwd-custom');
  const isCustom = e.target.value === '__custom__';
  customInput.classList.toggle('hidden', !isCustom);
  if (isCustom) customInput.focus();
});

document.getElementById('new-task-worktree').addEventListener('change', (e) => {
  const row = document.getElementById('new-task-branch-row');
  row.classList.toggle('hidden', !e.target.checked);
  if (e.target.checked) document.getElementById('new-task-branch').focus();
});

async function submitNewTaskForm() {
  const agy = state.newTaskAgent === 'Antigravity';
  const cli = state.adapters?.Gemini?.cli;
  if (agy && !cli?.available) return showToast(t(cli?.reason || 'agy_missing'));
  const repoSel = document.getElementById('new-task-repo-select').value;
  const cwd =
    repoSel === '__custom__'
      ? document.getElementById('new-task-cwd-custom').value.trim()
      : repoSel;
  const useWorktree = document.getElementById('new-task-worktree').checked;
  const branchName = document.getElementById('new-task-branch').value.trim();
  const title = document.getElementById('new-task-title').value.trim();
  const epicId = document.getElementById('new-task-epic').value || null;
  const permissionMode = document.getElementById('new-task-permission').value || 'default';
  const model = readModelControlValue('new-task-model', 'new-task-model-custom');
  const reasoningEffort = document.getElementById('new-task-effort')?.value || '';
  const prompt = document.getElementById('new-task-prompt').value.trim();

  if (document.getElementById('new-task-model')?.value === '__custom__' && !model) {
    showToast(t('toast_need_model'));
    return;
  }

  if (!cwd) {
    showToast(t('toast_need_cwd'));
    return;
  }
  if (useWorktree && !branchName) {
    showToast(t('toast_need_branch'));
    return;
  }
  if (!prompt) return;

  const submitBtn = document.getElementById('btn-submit-new-task');
  submitBtn.disabled = true;
  submitBtn.textContent = t('btn_starting_task');

  const agent = state.newTaskAgent;
  let res;
  try {
    res = await api('/api/tasks/new', {
      method: 'POST',
      body: JSON.stringify({
        agent,
        cwd,
        useWorktree,
        branchName,
        title,
        epicId,
        prompt,
        ...(agy ? {} : { permissionMode, model, reasoningEffort,
          images: state.newTaskImages.map((img) => img.path) }),
      }),
    });
  } catch (err) {
    showToast(t('toast_task_failed', { reason: err.message }));
    return;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = t('btn_start_task');
  }

  // From here on the task runs. A failed refresh must not read as a failed start.
  state.newTaskImages = [];
  renderImageChips('newTaskImages', 'new-task-image-list');
  closeNewTaskModal();
  if (state.view === 'archive') {
    state.view = 'status';
    localStorage.setItem('agentclef_view', 'status');
  }
  showToast(t('toast_task_started', { agent }));
  if (!res.run?.taskId) return;
  let snap;
  try {
    snap = await api('/api/state');
  } catch {
    showToast(t('toast_task_started_offline', { agent }));
    return;
  }
  applySnapshot(snap);
  renderBoard();
  renderAgyAvailability();
  openDrawer(state.tasks.find(t => t.liveRun?.temporaryId === res.run.taskId)?.id || res.run.taskId);
}

document.getElementById('new-task-form').addEventListener('submit', (e) => {
  e.preventDefault();
  submitNewTaskForm();
});

document.getElementById('new-task-prompt').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    submitNewTaskForm();
  }
});

document.getElementById('btn-open-conversation').addEventListener('click', openConversation);
document.getElementById('btn-refresh-conversation').addEventListener('click', loadConversation);
document.getElementById('btn-close-conversation').addEventListener('click', closeConversation);
document.getElementById('conversation-backdrop').addEventListener('click', closeConversation);

document.getElementById('btn-version').addEventListener('click', openVersionModal);
document.getElementById('btn-close-version').addEventListener('click', closeVersionModal);
document.getElementById('version-backdrop').addEventListener('click', closeVersionModal);

document.getElementById('btn-new-epic').addEventListener('click', openEpicModal);
document.getElementById('btn-close-epic-modal').addEventListener('click', closeEpicModal);
document.getElementById('btn-cancel-epic').addEventListener('click', closeEpicModal);
document.getElementById('epic-modal-backdrop').addEventListener('click', closeEpicModal);

document.getElementById('epic-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('epic-name').value.trim();
  const description = document.getElementById('epic-desc').value.trim();
  if (!name) return;
  const saved = await trySave('/api/epics', {
    method: 'POST',
    body: JSON.stringify({ name, description, color: state.selectedEpicColor }),
  });
  if (!saved) return;
  closeEpicModal();
  state.view = 'epic';
  localStorage.setItem('agentclef_view', 'epic');
  showToast(t('toast_epic_created', { name }));
});

document.getElementById('btn-test-notify').addEventListener('click', async () => {
  const res = await api('/api/notify/test', { method: 'POST' }).catch((err) => ({ reason: err.message }));
  showToast(res.sent ? t('toast_notify_sent') : t('toast_notify_failed', { reason: res.reason || t('check_needed') }));
});

document.getElementById('btn-toggle-notify').addEventListener('click', async () => {
  const next = !state.settings?.notifyMacOS;
  const saved = await trySave('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ notifyMacOS: next }),
  });
  if (!saved) return;
  showToast(t(next ? 'toast_notify_on' : 'toast_notify_off'));
});

document.getElementById('btn-theme').addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  localStorage.setItem('agentclef_theme', next);
});

bindImageInputHandlers({
  textareaId: 'new-task-prompt',
  buttonId: 'btn-new-task-attach-image',
  fileInputId: 'new-task-image-file',
  listKey: 'newTaskImages',
  containerId: 'new-task-image-list',
});

const lookbackSelectEl = document.getElementById('lookback-select');
if (lookbackSelectEl) {
  lookbackSelectEl.addEventListener('change', async (e) => {
    const days = Number(e.target.value) || 14;
    const saved = await trySave('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ lookbackDays: days }),
    });
    if (!saved) e.target.value = String(state.settings?.lookbackDays || 14);
  });
}

const langSelect = document.getElementById('lang-select');
langSelect.value = state.lang;
langSelect.addEventListener('change', (e) => {
  state.lang = e.target.value || 'ko';
  localStorage.setItem('agentclef_lang', state.lang);
  applyStaticTranslations();
  populateAgentModelControls({
    agent: state.newTaskAgent,
    modelSelectId: 'new-task-model',
    customInputId: 'new-task-model-custom',
    effortSelectId: 'new-task-effort',
    compact: false,
    preserveValue: true,
  });
  renderBoard();
  renderAgyAvailability();
  renderPermissionOptions(document.getElementById('drawer-permission-mode').value);
  if (state.selectedTaskId) {
    const cur = state.tasks.find((item) => item.id === state.selectedTaskId);
    if (cur) {
      if (cur.agent === 'Codex' || cur.agent === 'Claude') {
        populateAgentModelControls({
          agent: cur.agent,
          modelSelectId: 'drawer-model',
          customInputId: 'drawer-model-custom',
          effortSelectId: 'drawer-effort',
          compact: true,
          preserveValue: true,
        });
      }
      renderResumeLabel(cur);
      document.getElementById('drawer-epic-select').options[0].textContent = t('no_epic_opt');
      loadDrawerGitSummary(cur.id);
      renderDrawerDynamic(cur);
    }
  }
});

applyStaticTranslations();

// Accent color picker
function applyAccent(accent) {
  const valid = ['teal', 'blue', 'emerald', 'amber', 'indigo'];
  const next = valid.includes(accent) ? accent : 'teal';
  document.documentElement.setAttribute('data-accent', next);
  localStorage.setItem('agentclef_accent', next);
  document.querySelectorAll('.accent-dot').forEach((dot) => {
    dot.classList.toggle('active', dot.dataset.accent === next);
  });
}

document.querySelectorAll('.accent-dot').forEach((dot) => {
  dot.addEventListener('click', () => applyAccent(dot.dataset.accent));
});

applyAccent(localStorage.getItem('agentclef_accent') || 'teal');

// Restore saved theme
const savedTheme = localStorage.getItem('agentclef_theme');
if (savedTheme) {
  document.documentElement.setAttribute('data-theme', savedTheme);
}

// Live SSE connection
function connectStream() {
  const es = new EventSource('/api/stream');
  es.onmessage = (event) => {
    let snap;
    try { snap = JSON.parse(event.data); } catch { return; } // the next update is complete again
    applySnapshot(snap);
    carryPendingNotes();
    renderBoard();
    renderAgyAvailability();
    refreshDrawer();
  };
  es.onerror = () => {
    es.close();
    setTimeout(connectStream, 3000);
  };
}

// Initial fetch + SSE
const loadBoard = () => api('/api/state')
  .then((snap) => {
    applySnapshot(snap);
    restoreRequests();
    renderBoard();
    renderAgyAvailability();
    connectStream();
  })
  .catch((err) => {
    document.getElementById('board-root').innerHTML = `<div class="empty-state">${escapeHtml(t('server_unreachable', { reason: err.message }))}</div>`;
    setTimeout(loadBoard, 3000); // like the live stream
  });
loadBoard();
