import { applySnapshot, EPIC_COLORS, state } from './app/state.js';
import { api, escapeHtml, placeToast, showToast, t, trySave } from './app/common.js';
import {
  bindImageInputHandlers, handleModelChange, populateAgentModelControls, readModelControlValue,
  renderImageChips, renderModelNote,
} from './app/controls.js';
import { restoreRequests } from './app/request.js';
import {
  carryPendingNotes, initDrawer, loadDrawerGitSummary, openDrawer, refreshDrawer, renderDrawerDynamic,
  renderPermissionOptions, renderResumeLabel,
} from './app/drawer.js';
import { foldedSearchResults, renderBoard } from './app/board.js';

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
