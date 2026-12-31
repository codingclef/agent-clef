import { applySnapshot, EPIC_COLORS, state } from './state.js';
import { api, escapeHtml, fieldValues, showToast, t, trySave } from './common.js';
import {
  bindImageInputHandlers, handleModelChange, isUploading, populateAgentModelControls, readModelControlValue,
  renderImageChips, renderModelNote, uploadsDone,
} from './controls.js';
import { openDrawer } from './drawer.js';
import { renderBoard } from './board.js';
import { answerHtml } from './markdown.js';

const CHANGELOG = window.AGENTCLEF_CHANGELOG;

export function renderReleases() {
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

// A click that missed the window must not drop what was written in it. The color is still chosen next time.
function leaveEpicModal() {
  if (!Object.values(fieldValues(document.getElementById('epic-form'))).some(Boolean)) closeEpicModal();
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
      ${turn.role === 'user' ? `<div class="conversation-text">${escapeHtml(turn.text)}</div>`
    : `<div class="conversation-text md">${answerHtml(turn.text, turn.pictures, turn.documents)}</div>`}
      ${turn.truncated ? `<div class="conversation-cut">${t('conversation_cut')}</div>` : ''}
    </div>`).join('');
  listEl.scrollTop = listEl.scrollHeight;
}

export function renderAgyAvailability() {
  const cli = state.adapters?.Gemini?.cli;
  const agyBtn = document.querySelector('[data-new-agent="Antigravity"]');
  const hint = document.getElementById('agy-availability');
  agyBtn.disabled = !cli?.available;
  hint.textContent = cli?.available ? '' : t(cli?.reason || 'agy_missing');
  hint.classList.toggle('hidden', !!cli?.available || !cli);
  agyBtn.classList.toggle('hidden', !cli);
  agyBtn.parentElement.style.gridTemplateColumns = cli ? '' : 'repeat(2, minmax(0, 1fr))';
}

// While the window is open for a session that cannot go on: its permission, and the agent an ordinary new task had.
let carried = null;

// Choosing an agent resets the permission. What the session was limited to stays.
function applyCarriedPermission() {
  if (carried && state.newTaskAgent !== 'Antigravity') document.getElementById('new-task-permission').value = carried.permission;
}

let opened = {}; // this opening of the window: { content, picking }, what it held then and whether Finder is open for it

// Everything that is gone once the window closes. A plain new task keeps the chosen agent for next time.
const newTaskContent = () => JSON.stringify([
  fieldValues(document.getElementById('new-task-form')), state.newTaskImages.map((img) => img.path), carried && state.newTaskAgent,
]);

/** `from` is a session that cannot go on: { agent, prompt, images, permission }. The user then picks the folder, none is assumed. */
function openNewTaskModal(from = null) {
  const repoSelect = document.getElementById('new-task-repo-select');
  const customInput = document.getElementById('new-task-cwd-custom');
  const customRow = document.getElementById('new-task-cwd-row');
  const repos = state.knownRepos || [];

  repoSelect.innerHTML = [
    ...(from && repos.length ? [`<option value="">${t('opt_choose_cwd')}</option>`] : []),
    ...repos.map(
      (r) => `<option value="${escapeHtml(r.cwd)}">${escapeHtml(r.repo)} (${escapeHtml(r.branch)}) — ${escapeHtml(r.cwd)}</option>`
    ),
    `<option value="__custom__">${t('opt_custom_cwd')}</option>`,
  ].join('');

  if (repos.length === 0) {
    repoSelect.value = '__custom__';
    customRow.classList.remove('hidden');
  } else {
    repoSelect.value = from ? '' : repos[0].cwd;
    customRow.classList.add('hidden');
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
  document.getElementById('new-task-prompt').value = from?.prompt || '';
  state.newTaskImages = [...(from?.images || [])];
  if (from) {
    carried = { permission: from.permission, plainAgent: state.newTaskAgent };
    state.newTaskAgent = from.agent;
  }
  renderImageChips('newTaskImages', 'new-task-image-list');

  document.querySelectorAll('[data-new-agent]').forEach((btn) => {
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
  applyCarriedPermission();
  opened = { content: newTaskContent() };

  document.getElementById('new-task-backdrop').classList.remove('hidden');
  document.getElementById('new-task-modal').classList.remove('hidden');
  document.getElementById('new-task-prompt').focus();
}

function closeNewTaskModal() {
  document.getElementById('new-task-backdrop').classList.add('hidden');
  document.getElementById('new-task-modal').classList.add('hidden');
  if (!carried) return;
  state.newTaskAgent = carried.plainAgent;
  carried = null;
  document.getElementById('btn-missing-new-task').focus();
}

// A click that missed the window must not drop what was changed in it.
function leaveNewTaskModal() {
  if (newTaskContent() === opened.content && !opened.picking && !isUploading('newTaskImages')) closeNewTaskModal();
}

/** Goes on with what was typed for a session whose folder is gone. It stays there too, so cancelling loses nothing. */
async function continueAsNewTask() {
  const id = state.selectedTaskId;
  await uploadsDone('drawerImages');
  const task = state.tasks.find((item) => item.id === id);
  // Meanwhile the user may have moved on. Pressed twice, the open window keeps what was changed in it.
  if (!task || state.selectedTaskId !== id || !document.getElementById('new-task-modal').classList.contains('hidden')) return;
  openNewTaskModal({
    agent: task.source === 'agy' ? 'Antigravity' : task.agent,
    prompt: document.getElementById('drawer-prompt-input').value,
    images: state.drawerImages,
    // Only a narrower permission carries over by itself, as in follow-ups.
    permission: document.getElementById('drawer-permission-mode').value === 'readonly' ? 'readonly' : 'default',
  });
}

let pickedFolder = null; // the last one Finder gave

async function submitNewTaskForm() {
  const agy = state.newTaskAgent === 'Antigravity';
  const cli = state.adapters?.Gemini?.cli;
  if (agy && !cli?.available) return showToast(t(cli?.reason || 'agy_missing'));
  const repoSel = document.getElementById('new-task-repo-select').value;
  const cwd =
    repoSel === '__custom__'
      ? document.getElementById('new-task-cwd-custom').value // the server settles spaces at the ends
      : repoSel;
  // A typed path may carry stray spaces, a chosen folder means exactly that one.
  const exactCwd = repoSel !== '__custom__' || cwd === pickedFolder;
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

  if (!cwd.trim()) {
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
        ...(exactCwd && { exactCwd }),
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
  await openStartedTask(res.run, agent);
}

/** Announces a session that was just started and, unless told otherwise, opens its details. */
export async function openStartedTask(run, agent, { show = true } = {}) {
  if (show && state.view === 'archive') {
    state.view = 'status';
    localStorage.setItem('agentclef_view', 'status');
  }
  showToast(t('toast_task_started', { agent }));
  if (!run?.taskId || !show) return;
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
  openDrawer(state.tasks.find(t => t.liveRun?.temporaryId === run.taskId)?.id || run.taskId);
}

// Connects the controls of the windows. app.js calls it once.
export function initDialogs() {
  document.getElementById('btn-new-task').addEventListener('click', () => openNewTaskModal());
  document.getElementById('btn-missing-new-task').addEventListener('click', continueAsNewTask);
  document.getElementById('btn-close-new-task').addEventListener('click', closeNewTaskModal);
  document.getElementById('btn-cancel-new-task').addEventListener('click', closeNewTaskModal);
  document.getElementById('new-task-backdrop').addEventListener('click', leaveNewTaskModal);

  document.querySelectorAll('[data-new-agent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.newTaskAgent = btn.dataset.newAgent;
      document.querySelectorAll('[data-new-agent]').forEach((b) => {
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
      applyCarriedPermission();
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
    const isCustom = e.target.value === '__custom__';
    document.getElementById('new-task-cwd-row').classList.toggle('hidden', !isCustom);
    if (isCustom) document.getElementById('new-task-cwd-custom').focus();
  });

  document.getElementById('btn-pick-folder').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const input = document.getElementById('new-task-cwd-custom');
    const before = input.value;
    const own = opened;
    btn.disabled = own.picking = true;
    try {
      const { path } = await api('/api/pick-folder', { method: 'POST' });
      // A path typed while the dialog was open is newer than the answer, and so is another opening of the window.
      if (path && own === opened && (!input.value || input.value === before)) input.value = pickedFolder = path;
    } catch {
      showToast(t('toast_pick_folder_failed'));
    } finally {
      btn.disabled = own.picking = false;
      // Disabling the button dropped the focus. Leave it alone if the user has moved on.
      if (document.activeElement === document.body && !input.closest('.hidden')) input.focus();
    }
  });

  document.getElementById('new-task-worktree').addEventListener('change', (e) => {
    const row = document.getElementById('new-task-branch-row');
    row.classList.toggle('hidden', !e.target.checked);
    if (e.target.checked) document.getElementById('new-task-branch').focus();
  });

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
  document.getElementById('epic-modal-backdrop').addEventListener('click', leaveEpicModal);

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

  bindImageInputHandlers({
    textareaId: 'new-task-prompt',
    buttonId: 'btn-new-task-attach-image',
    fileInputId: 'new-task-image-file',
    listKey: 'newTaskImages',
    containerId: 'new-task-image-list',
  });
}
