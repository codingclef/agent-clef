const I18N = window.AGENTCLEF_I18N || { ko: {} };
const CHANGELOG = window.AGENTCLEF_CHANGELOG;

function t(key, vars = {}) {
  const dict = I18N[state.lang] || I18N.ko || {};
  let text = dict[key] ?? I18N.ko?.[key] ?? key;
  for (const [k, v] of Object.entries(vars)) {
    text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), () => String(v));
  }
  return text;
}

// The server writes its messages in Korean. Known ones are shown in the chosen language, and
// anything else, such as an error from a CLI or Git, stays as it is.
function serverText(message) {
  const text = String(message ?? '');
  if (state.lang === 'ko') return text;
  for (const [source, translated] of Object.entries(window.AGENTCLEF_SERVER_TEXT)) {
    const pattern = source.split('{x}').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*)');
    const found = new RegExp(`^${pattern}$`, 's').exec(text);
    if (!found) continue;
    let slot = 0;
    return translated[state.lang].replace(/\{x\}/g, () => found[++slot]);
  }
  return text;
}

// Cards of Antigravity CLI tasks may carry a message of our server instead of an answer.
function agyText(task, text) {
  return task.source === 'agy' ? serverText(text) : text;
}

function agentLabel(task) {
  if (task.source?.startsWith('agy')) return 'Gemini · Antigravity CLI';
  return task.agent === 'Gemini' && task.children?.length ? 'Gemini · Antigravity' : task.agent;
}

function getStatusMeta(key) {
  const orderMap = { attention: 0, running: 1, waiting: 2, done: 3 };
  const k = key in orderMap ? key : 'done';
  return {
    order: orderMap[k],
    label: t(`status_${k}_label`),
    title: t(`status_${k}_title`),
    desc: t(`status_${k}_desc`),
  };
}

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

const EPIC_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#f43f5e', '#a855f7', '#ec4899'];

// Shown only while the installed CLI has not reported its own list.
const FALLBACK_MODELS = {
  Codex: [],
  Claude: [
    { value: 'opus', label: 'Opus' },
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'haiku', label: 'Haiku' },
  ],
};
const FALLBACK_EFFORTS = {
  Codex: ['low', 'medium', 'high', 'xhigh'],
  Claude: ['low', 'medium', 'high', 'xhigh', 'max'],
};
const MODEL_PANELS = {
  'new-task-model': { customInputId: 'new-task-model-custom', effortSelectId: 'new-task-effort', compact: false },
  'drawer-model': { customInputId: 'drawer-model-custom', effortSelectId: 'drawer-effort', compact: true },
};
const modelCatalogs = {};

function getModelCatalog(agent) {
  return modelCatalogs[agent] || { status: 'loading', models: [], defaultEfforts: [] };
}

// An alias and the full ID it stands for describe the same model.
function findListedModel(models, id) {
  return models.find((m) => m.value === id) || models.find((m) => m.detail === id);
}

function getModelPanelTask(modelSelectId) {
  return modelSelectId === 'drawer-model' ? state.tasks.find((x) => x.id === state.selectedTaskId) : null;
}

function getModelPanelAgent(modelSelectId) {
  return modelSelectId === 'drawer-model' ? getModelPanelTask(modelSelectId)?.agent : state.newTaskAgent;
}

// What the task in the details last ran with: our own last run, otherwise its transcript.
function usedSettings(task) {
  if (task.liveRun) return task.liveRun;
  return task.lastSettings ? { ...task.lastSettings, recorded: true } : {};
}

const keptLabel = (text, kept) => (kept ? `${text} ${t('kept_suffix')}` : text);

const PERMISSION_LABELS = {
  default: 'perm_short_default', auto: 'perm_short_cli_auto', workspace_auto: 'perm_short_auto', readonly: 'perm_short_readonly',
};

function renderPermissionOptions(value) {
  const used = state.drawerUsed.permissionMode;
  const modes = Object.keys(PERMISSION_LABELS).filter((mode) => mode !== 'auto' || used === 'auto');
  const select = document.getElementById('drawer-permission-mode');
  select.innerHTML = modes.map((mode) =>
    `<option value="${mode}">${escapeHtml(keptLabel(t(PERMISSION_LABELS[mode]), mode !== 'default' && mode === used))}</option>`).join('');
  select.value = value;
  renderPermissionNote();
}

// Wider permissions are never continued silently: the note names them and the user picks.
function renderPermissionNote() {
  const used = state.drawerUsed.permissionMode;
  const show = ['auto', 'workspace_auto'].includes(used) &&
    document.getElementById('drawer-permission-mode').value === 'default';
  const note = document.getElementById('drawer-permission-note');
  note.textContent = show ? t('perm_kept_note', { mode: t(PERMISSION_LABELS[used]).replace(/^[^:]*:\s*/, '') }) : '';
  note.classList.toggle('hidden', !show);
}

async function loadModelCatalog(agent, { refresh = false } = {}) {
  if (!FALLBACK_MODELS[agent]) return;
  const before = getModelCatalog(agent);
  if (before.busy) return;
  modelCatalogs[agent] = { ...before, busy: true };
  if (refresh) renderModelNotes(agent);
  let next;
  try {
    next = await api(`/api/models?agent=${agent}`, refresh ? { method: 'POST' } : {});
  } catch {
    next = { ...before, status: 'error' };
  }
  modelCatalogs[agent] = next;
  document.dispatchEvent(new Event('modelcatalog')); // schedule-ui.js shows the same list
  const unchanged = JSON.stringify([before.status, before.models]) === JSON.stringify([next.status, next.models]);
  if (unchanged) return renderModelNotes(agent);
  for (const [modelSelectId, panel] of Object.entries(MODEL_PANELS)) {
    if (getModelPanelAgent(modelSelectId) === agent) {
      populateAgentModelControls({ agent, modelSelectId, ...panel, preserveValue: true });
    }
  }
}

function getModelEfforts(agent, model, wanted) {
  const { models, defaultEfforts } = getModelCatalog(agent);
  if (!models.length) {
    // Nothing to check against yet, so an earlier choice must survive.
    return [...new Set([...(FALLBACK_EFFORTS[agent] || []), ...(wanted ? [wanted] : [])])];
  }
  if (!model) return defaultEfforts;
  return findListedModel(models, model)?.efforts || [...new Set(models.flatMap((m) => m.efforts))];
}

function effortLabel(effort) {
  return effort === 'xhigh' ? 'Extra High (xhigh)' : effort.charAt(0).toUpperCase() + effort.slice(1);
}

// Returns a warning when the wanted effort had to be dropped.
function renderEffortOptions({ agent, model, effortSelect, compact, wanted }) {
  const efforts = getModelEfforts(agent, model, wanted);
  const known = findListedModel(getModelCatalog(agent).models, model);
  const prefix = compact ? `${t('effort_short_prefix')}: ` : '';
  effortSelect.innerHTML = [
    `<option value="">${escapeHtml(compact ? prefix + t('short_default') : t('opt_cli_default'))}</option>`,
    ...efforts.map((e) => {
      const text = compact && e === 'xhigh' ? e : effortLabel(e);
      const mark = !compact && known?.defaultEffort === e ? ` · ${t('effort_model_default')}` : '';
      const kept = compact && e === state.drawerUsed.reasoningEffort;
      return `<option value="${escapeHtml(e)}">${escapeHtml(keptLabel(prefix + text + mark, kept))}</option>`;
    }),
  ].join('');
  effortSelect.disabled = !efforts.length;
  const ok = !wanted || efforts.includes(wanted);
  effortSelect.value = ok ? wanted : '';
  if (ok) return null;
  return { key: efforts.length ? 'model_note_effort_reset' : 'model_note_no_effort',
    model: known?.label || model, effort: effortLabel(wanted) };
}

function renderModelNote(modelSelectId, warning = null) {
  const el = document.getElementById(`${modelSelectId}-note`);
  if (!el) return;
  const agent = getModelPanelAgent(modelSelectId);
  const { status, models, busy } = getModelCatalog(agent);
  const { compact, customInputId } = MODEL_PANELS[modelSelectId];
  el.modelWarning = warning;

  const lines = [];
  if (warning) {
    const text = t(warning.key, { model: warning.model || t('opt_cli_default'), effort: warning.effort });
    lines.push(`<div class="model-note-warn">${escapeHtml(text)}</div>`);
  }
  const model = readModelControlValue(modelSelectId, customInputId);
  const earlier = compact ? [getModelPanelTask(modelSelectId)?.liveRun?.model, state.drawerUsed.model] : [];
  if (status === 'ok' && model && earlier.includes(model) &&
      !findListedModel(models, model)) {
    lines.push(`<div class="model-note-warn">${escapeHtml(t('model_note_previous_missing', { model }))}</div>`);
  }
  if (FALLBACK_MODELS[agent]) {
    let text = '';
    let action = 'model_note_retry';
    const failed = status === 'error' && !(busy && !models.length);
    if (status !== 'ok' && !failed) text = t('model_note_loading');
    else if (failed) {
      text = t(models.length ? 'model_note_stale' : FALLBACK_MODELS[agent].length ? 'model_note_failed_alias' : 'model_note_failed');
    } else if (!compact) {
      text = t('model_note_source', { agent, count: models.length });
      action = 'model_note_refresh';
    }
    const button = status === 'loading' ? ''
      : ` <button type="button" class="model-note-btn"${busy ? ' aria-disabled="true"' : ''}>${escapeHtml(t(action))}</button>`;
    if (text) lines.push(`<div${failed ? ' class="model-note-warn"' : ''}>${escapeHtml(text)}${button}</div>`);
  }
  el.onclick = (e) => { if (e.target.closest('button')) loadModelCatalog(agent, { refresh: true }); };
  // Rewriting identical text would drop focus and repeat it to screen readers.
  const html = lines.join('');
  if (el.modelNoteHtml === html) return;
  const focused = el.contains(document.activeElement);
  el.innerHTML = el.modelNoteHtml = html;
  el.classList.toggle('hidden', !html);
  if (focused) el.querySelector('button')?.focus();
}

function renderModelNotes(agent) {
  for (const id of Object.keys(MODEL_PANELS)) {
    if (getModelPanelAgent(id) === agent) renderModelNote(id, document.getElementById(`${id}-note`)?.modelWarning);
  }
}

function handleModelChange(modelSelectId) {
  const { effortSelectId, compact, customInputId } = MODEL_PANELS[modelSelectId];
  const effortSelect = document.getElementById(effortSelectId);
  const model = readModelControlValue(modelSelectId, customInputId) ||
    (document.getElementById(modelSelectId).value === '__custom__' ? '__custom__' : '');
  const warning = renderEffortOptions({
    agent: getModelPanelAgent(modelSelectId), model, effortSelect, compact, wanted: effortSelect.value,
  });
  renderModelNote(modelSelectId, warning);
}

function populateAgentModelControls({
  agent,
  modelSelectId,
  customInputId,
  effortSelectId,
  compact = false,
  preserveValue = false,
  previousRun,
}) {
  const modelSelect = document.getElementById(modelSelectId);
  const customInput = document.getElementById(customInputId);
  const effortSelect = document.getElementById(effortSelectId);
  if (!modelSelect || !effortSelect) return;
  if (modelSelectId === 'new-task-model') {
    const agy = agent === 'Antigravity';
    const perm = document.getElementById('new-task-permission');
    const input = document.getElementById('new-task-prompt');
    if (!preserveValue || agy) perm.value = 'default';
    perm.options[0].textContent = t(agy ? 'agy_permission' : 'perm_default');
    modelSelect.disabled = effortSelect.disabled = perm.disabled = agy;
    input.placeholder = t(agy ? 'agy_new' : 'new_task_prompt_placeholder');
    document.getElementById('new-task-title').placeholder = agy ? 'Antigravity CLI' : t('title_placeholder');
    input.rows = agy ? 3 : 4;
    document.getElementById('agy-disclosure').classList.toggle('hidden', !agy);
    document.getElementById('btn-new-task-attach-image').hidden = agy;
    document.getElementById('new-task-image-list').hidden = agy;
    if (agy) {
      customInput.classList.add('hidden');
      modelSelect.innerHTML = effortSelect.innerHTML = `<option value="">${escapeHtml(t('agy_default'))}</option>`;
      renderModelNote(modelSelectId);
      return;
    }
  }
  if (!preserveValue) loadModelCatalog(agent);

  const typing = preserveValue && modelSelect.value === '__custom__' &&
    (!customInput.value.trim() || document.activeElement === customInput);
  let prevModel = preserveValue ? readModelControlValue(modelSelectId, customInputId) : previousRun?.model || '';
  const prevEffort = preserveValue ? effortSelect.value : previousRun?.reasoningEffort || '';

  const { status, models: listed } = getModelCatalog(agent);
  const models = [...(listed.length ? listed : FALLBACK_MODELS[agent] || [])];
  const used = compact ? state.drawerUsed : {};
  // Transcripts hold full IDs, the list mostly aliases.
  if (used.recorded && !typing && prevModel === used.model) prevModel = findListedModel(models, prevModel)?.value || prevModel;
  // Without a current list we cannot say an earlier model is missing from it.
  const unlisted = [status === 'loading' && !typing && prevModel, status !== 'ok' && used.model];
  for (const id of unlisted) if (id && !findListedModel(models, id)) models.push({ value: id, label: id });

  const kept = used.model && findListedModel(models, used.model);
  const prefix = compact ? `${t('model_short_prefix')}: ` : '';
  modelSelect.innerHTML = [
    `<option value="">${escapeHtml(compact ? prefix + t('short_default') : t('opt_cli_default'))}</option>`,
    ...models.map((m) => {
      const text = prefix + m.label + (!compact && m.detail ? ` · ${m.detail}` : '');
      return `<option value="${escapeHtml(m.value)}">${escapeHtml(keptLabel(text, m === kept))}</option>`;
    }),
    `<option value="__custom__">${escapeHtml(t('opt_custom_model'))}</option>`,
  ].join('');

  const custom = typing || (prevModel && !models.some((m) => m.value === prevModel));
  modelSelect.value = custom ? '__custom__' : prevModel;
  if (customInput) {
    customInput.classList.toggle('hidden', !custom);
    if (!typing) customInput.value = custom ? prevModel : '';
  }

  const warning = renderEffortOptions({
    agent, model: prevModel || (custom ? '__custom__' : ''), effortSelect, compact, wanted: prevEffort,
  });
  const shown = document.getElementById(`${modelSelectId}-note`)?.modelWarning;
  renderModelNote(modelSelectId, warning || (preserveValue ? shown : null));
}

function readModelControlValue(selectId, customInputId) {
  const sel = document.getElementById(selectId);
  if (!sel) return '';
  if (sel.value === '__custom__') {
    return (document.getElementById(customInputId)?.value || '').trim();
  }
  return sel.value || '';
}

const state = {
  lang: localStorage.getItem('agentclef_lang') || 'ko',
  tasks: [],
  epics: [],
  knownRepos: [],
  schedules: false,
  drawerUsed: {}, // set when the details open, so live updates do not change the choices
  adapters: {},
  system: null,
  setup: null,
  setupBannerDismissed: sessionStorage.getItem('agentclef_setup_dismissed') === '1',
  settings: { notifyMacOS: true },
  view: localStorage.getItem('agentclef_view') || 'status',
  agentFilter: 'all',
  statusFilter: null,
  search: '',
  selectedTaskId: null,
  selectedEpicColor: EPIC_COLORS[0],
  newTaskAgent: 'Codex',
  drawerImages: [],
  newTaskImages: [],
};

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(t('err_read_file')));
    reader.readAsDataURL(file);
  });
}

function renderImageChips(listKey, containerId) {
  const el = document.getElementById(containerId);
  const items = state[listKey] || [];
  el.classList.toggle('hidden', items.length === 0);
  el.innerHTML = items
    .map(
      (img, idx) => `
      <div class="image-chip">
        <img class="image-chip-thumb" src="${escapeHtml(img.previewUrl)}" alt="${escapeHtml(img.name)}" />
        <span class="image-chip-name" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}</span>
        <button type="button" class="image-chip-remove" data-img-list="${listKey}" data-img-idx="${idx}" title="${t('btn_remove_image')}">×</button>
      </div>
    `
    )
    .join('');

  el.querySelectorAll('.image-chip-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.imgIdx);
      state[listKey].splice(idx, 1);
      renderImageChips(listKey, containerId);
    });
  });
}

async function attachImageFiles(files, listKey, containerId) {
  if (listKey === 'newTaskImages' ? state.newTaskAgent === 'Antigravity' :
    state.tasks.find(task => task.id === state.selectedTaskId)?.source === 'agy') {
    showToast(t('agy_image'));
    return;
  }
  const imageFiles = [...(files || [])].filter((f) => f && f.type && f.type.startsWith('image/'));
  if (imageFiles.length === 0) return;

  // Opening another task or a new form starts another list. A late upload belongs to this one.
  const list = state[listKey];
  for (const file of imageFiles) {
    if (state[listKey] !== list) return;
    if (list.length >= 4) {
      showToast(t('toast_image_limit'));
      break;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const uploaded = await api('/api/uploads', {
        method: 'POST',
        body: JSON.stringify({
          name: file.name || `screenshot-${Date.now()}.png`,
          dataUrl,
        }),
      });
      if (state[listKey] !== list) return;
      list.push({
        name: uploaded.name,
        path: uploaded.path,
        previewUrl: dataUrl,
      });
      renderImageChips(listKey, containerId);
    } catch (err) {
      showToast(t('toast_image_failed', { reason: err.message }));
    }
  }
}

function bindImageInputHandlers({ textareaId, buttonId, fileInputId, listKey, containerId }) {
  const textarea = document.getElementById(textareaId);
  const button = document.getElementById(buttonId);
  const fileInput = document.getElementById(fileInputId);

  button.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    await attachImageFiles(fileInput.files, listKey, containerId);
    fileInput.value = '';
  });

  textarea.addEventListener('paste', async (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (imageFiles.length > 0) {
      e.preventDefault();
      await attachImageFiles(imageFiles, listKey, containerId);
    }
  });

  textarea.addEventListener('dragover', (e) => {
    e.preventDefault();
    textarea.classList.add('drag-over');
  });
  textarea.addEventListener('dragleave', () => textarea.classList.remove('drag-over'));
  textarea.addEventListener('drop', async (e) => {
    e.preventDefault();
    textarea.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) {
      await attachImageFiles(e.dataTransfer.files, listKey, containerId);
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatRelativeTime(tsMs) {
  if (!tsMs) return '-';
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 30) return t('just_now');
  if (diffSec < 60) return t('sec_ago', { n: diffSec });
  const min = Math.floor(diffSec / 60);
  if (min < 60) return t('min_ago', { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t('hr_ago', { n: hr });
  return t('day_ago', { n: Math.floor(hr / 24) });
}

function formatElapsed(startMs, endMs) {
  if (!startMs || !endMs || endMs < startMs) return '-';
  const sec = Math.floor((endMs - startMs) / 1000);
  if (state.lang === 'en') {
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ${sec % 60}s`;
    const hr = Math.floor(min / 60);
    return `${hr}h ${min % 60}m`;
  }
  if (state.lang === 'ja') {
    if (sec < 60) return `${sec}秒`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}分 ${sec % 60}秒`;
    const hr = Math.floor(min / 60);
    return `${hr}時間 ${min % 60}分`;
  }
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 ${sec % 60}초`;
  const hr = Math.floor(min / 60);
  return `${hr}시간 ${min % 60}분`;
}

// Shows the toast in the free part of the sticky top bar, between the tabs and the buttons, so it
// never sits on a card's buttons. Without room there it goes over the logo.
function placeToast() {
  const container = document.getElementById('toast-container');
  if (!container.firstElementChild) return;
  const tabs = document.querySelector('.view-tabs').getBoundingClientRect();
  const actions = document.querySelector('.topbar-primary-actions').getBoundingClientRect();
  const gap = 8;
  const room = actions.left - tabs.right - gap * 2;
  const beside = window.innerWidth > 760 && room >= 220;
  container.style.maxWidth = `${beside ? Math.min(460, room) : window.innerWidth - 40}px`;
  // Measure from the left edge: a shifted box would be narrowed by the window.
  container.style.left = '0px';
  const { width, height } = container.getBoundingClientRect();
  const left = beside
    ? Math.min(Math.max((window.innerWidth - width) / 2, tabs.right + gap), actions.left - gap - width)
    : 20;
  const top = beside ? Math.max(gap, (tabs.top + tabs.bottom - height) / 2) : 10;
  container.style.left = `${Math.round(left)}px`;
  container.style.top = `${Math.round(top)}px`;
}
window.addEventListener('resize', placeToast);

function showToast(msg, { undo, bulk = false } = {}) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = undo ? 'toast toast-with-action' : 'toast';

  if (bulk) el.classList.add('bulk-toast');
  const textSpan = document.createElement('span');
  textSpan.className = 'toast-msg';
  textSpan.textContent = msg;
  el.appendChild(textSpan);

  const durationMs = undo ? 6500 : 3200;
  let timer = null;

  const dismiss = () => {
    clearTimeout(timer);
    el.remove();
  };

  const startTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(dismiss, durationMs);
  };

  if (typeof undo === 'function') {
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'toast-undo-btn';
    undoBtn.textContent = t(bulk ? 'bulk_undo' : 'btn_undo');
    undoBtn.addEventListener('click', async () => {
      undoBtn.disabled = true;
      dismiss();
      try {
        await undo();
        showToast(t('toast_undone'));
      } catch (err) {
        showToast(`${err.message}`);
      }
    });
    el.appendChild(undoBtn);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close-btn';
  closeBtn.textContent = '×';
  closeBtn.title = t('btn_close');
  closeBtn.setAttribute('aria-label', t('btn_close'));
  closeBtn.addEventListener('click', dismiss);
  el.appendChild(closeBtn);

  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', startTimer);

  // Only the latest toast is shown.
  container.replaceChildren(el);
  placeToast();
  startTimer();
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw Object.assign(new Error(serverText(err.error) || `HTTP ${res.status}`), { code: err.code, original: err.error });
  }
  return res.json();
}

/** Saves a change, or says that it was not saved. What the user typed stays where it is. */
async function trySave(path, options) {
  try {
    await api(path, options);
    return true;
  } catch {
    showToast(t('toast_save_failed'));
    return false;
  }
}

const expandedFamilies = new Set();
const foldedSearchResults = new Set();

function childState(task) {
  if (task.status !== 'attention') return task.status;
  return ['decision', 'blocked', 'unreadable'].includes(task.actionType) ? task.actionType : 'review';
}

// A running CLI is blocked on this answer, so the card must not offer to clear it.
function awaitsApproval(task) {
  return Boolean(task.liveRun?.approval) ||
    (task.status === 'attention' && Boolean(task.actionHighlight?.startsWith('실행 승인 대기 중')));
}

// Group only within the current archive partition. A missing parent must never
// hide a selectable task, and the original task stays intact for the drawer.
// With `byEpic`, a child that was given another Epic starts its own group there.
function groupFamilies(tasks, { byEpic = false } = {}) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const roots = new Map();
  for (const task of tasks) {
    let root = task;
    const seen = new Set([root.id]);
    while (byId.has(root.parentId)) {
      const parent = byId.get(root.parentId);
      if (parent.agent !== task.agent || seen.has(parent.id)) { root = task; break; }
      if (byEpic && root.epicId !== parent.epicId && state.epics.some(epic => epic.id === root.epicId)) break;
      seen.add(parent.id);
      root = parent;
    }
    if (!roots.has(root.id)) roots.set(root.id, { ...root, children: [] });
    const family = roots.get(root.id);
    if (root !== task) family.children.push({ ...task, selectable: true, depth: seen.size - 1 });
    const pending = (task.workers || []).map(worker => ({ worker, depth: seen.size }));
    while (pending.length) {
      const { worker, depth } = pending.shift();
      family.children.push({ ...worker, parentId: worker.parentId || task.id, depth });
      for (const nested of worker.workers || []) pending.push({ worker: nested, depth: depth + 1 });
    }
  }
  for (const family of roots.values()) {
    const rank = child => ({ decision: 0, blocked: 1, unreadable: 2, running: 3, review: 4 }[childState(child)] ?? 5);
    // Keep descendants beside their immediate parent. Promote the whole
    // branch when one of its descendants needs a decision.
    const groups = new Map();
    for (const child of family.children) {
      if (!groups.has(child.parentId)) groups.set(child.parentId, []);
      groups.get(child.parentId).push(child);
    }
    function branches(id) {
      return (groups.get(id) || []).map(child => {
        const nested = child.id ? branches(child.id) : [];
        return { rank: Math.min(rank(child), nested[0]?.rank ?? 5),
          rows: [child, ...nested.flatMap(branch => branch.rows)] };
      }).sort((a, b) => a.rank - b.rank);
    }
    family.children = branches(family.id).flatMap(branch => branch.rows);
    const members = [family, ...family.children];
    family.groupStatus = ['attention', 'running', 'waiting'].find(status => members.some(m => m.status === status)) || family.status;
    family.priority = members.some(m => childState(m) === 'blocked') ? 0 : members.some(m => childState(m) === 'decision') ? 1 : 2;
  }
  return [...roots.values()];
}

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

function getActiveTasks(options) {
  return groupFamilies(state.tasks.filter((t) => !t.archived), options);
}

function getArchivedTasks() {
  return groupFamilies(state.tasks.filter((t) => t.archived));
}

function filterTasks(list) {
  const q = state.search.trim().toLowerCase();
  return list.filter((t) => {
    if (state.agentFilter !== 'all' && t.agent !== state.agentFilter) return false;
    if (state.view !== 'archive' && state.statusFilter && t.groupStatus !== state.statusFilter) return false;
    if (q) {
      const hay = [t, ...t.children].map(m => [m.title, m.repo, m.branch, m.summary, m.note, m.lastUserPrompt, m.actionHighlight].join(' ')).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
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
  renderAgyAvailability();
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

// Claude plan approvals and questions. The panel is rebuilt only when its request or language
// changes, so the periodic refresh never touches an answer being written.
const openRequests = new Map(); // taskId -> { taskId, run, request, sending }
const REQUEST_DRAFT = 'clef-request:';
const REQUEST_DRAFT_AGE = 24 * 60 * 60 * 1000;

function readRequestDraft(token) {
  try { return JSON.parse(sessionStorage.getItem(REQUEST_DRAFT + token))?.draft || {}; } catch { return {}; }
}

// The request is stored with the answer so a reload can still show what was typed after it expires.
function writeRequestDraft({ taskId, run, request }, draft) {
  try {
    if (draft) {
      sessionStorage.setItem(REQUEST_DRAFT + request.token, JSON.stringify({ taskId, run, request, draft, savedAt: Date.now() }));
    } else sessionStorage.removeItem(REQUEST_DRAFT + request.token);
  } catch { /* storage may be unavailable; the form still holds the answer */ }
}

function restoreRequests() {
  let keys = [];
  try {
    keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)).filter((key) => key.startsWith(REQUEST_DRAFT));
  } catch { return; }
  for (const key of keys) {
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(key)); } catch { /* damaged entry is dropped below */ }
    const token = key.slice(REQUEST_DRAFT.length);
    if (state.tasks.some((task) => task.liveRun?.approval?.token === token)) continue;
    const task = state.tasks.find((item) => item.id === saved?.taskId);
    const replaced = task?.liveRun && task.liveRun.startedAt !== saved?.run;
    if (saved?.request && task && !replaced && Date.now() - saved.savedAt < REQUEST_DRAFT_AGE) {
      openRequests.set(task.id, { taskId: task.id, run: saved.run, request: saved.request, sending: false });
    } else sessionStorage.removeItem(key);
  }
}

function requestAnswerText(request) {
  const draft = readRequestDraft(request.token);
  if (request.kind === 'plan') return draft.feedback || '';
  return request.questions.map((q, i) => {
    const values = (draft[`q${i}`] || []).map((v) => (v === 'other' ? draft[`t${i}`] : q.options[v]?.label)).filter(Boolean);
    return values.length ? `${q.question}\n→ ${values.join(', ')}` : '';
  }).filter(Boolean).join('\n\n');
}

function focusInRequest() {
  return Boolean(document.activeElement?.closest?.('#request-panel'));
}

function hideRequestPanel(panel, hadFocus = false) {
  // Keep keyboard focus in the drawer when the control that had it disappears.
  // Sending disables the buttons, which already drops the focus to the page.
  if (focusInRequest() || (hadFocus && document.activeElement === document.body)) {
    document.getElementById('drawer-title').focus();
  }
  panel.dataset.key = '';
  panel.classList.add('hidden');
}

function requestCardText(request) {
  const text = request.kind === 'plan' ? t('rq_card_plan') : t('rq_card_q', { n: request.questions.length });
  // A function keeps "$&" and similar text in the request literal.
  return text.replace('{x}', () => request.detail);
}

function renderRequest(task) {
  const panel = document.getElementById('request-panel');
  const approval = task.liveRun?.approval;
  const request = approval?.kind ? approval : null;
  let entry = openRequests.get(task.id);
  const hadFocus = entry?.hadFocus;
  if (request && entry?.request.token !== request.token) {
    // A new session changes its id while the same request is still open.
    entry = [...openRequests.values()].find((item) => item.request.token === request.token) || { request, sending: false };
    openRequests.delete(entry.taskId);
    openRequests.set(task.id, entry);
  }
  if (request) Object.assign(entry, { taskId: task.id, run: task.liveRun.startedAt });
  const expired = Boolean(entry) && !request;
  const answered = expired && task.liveRun?.answered?.includes(entry.request.token);
  const replaced = expired && task.liveRun && task.liveRun.startedAt !== entry.run;
  if (replaced || (answered && (entry.sending || !requestAnswerText(entry.request)))) {
    writeRequestDraft(entry, null);
    openRequests.delete(task.id);
    entry = null;
  }
  if (!entry || (expired && entry.sending)) {
    hideRequestPanel(panel, hadFocus);
    if (entry) entry.hadFocus = false;
    return;
  }
  const key = [entry.request.token, state.lang, expired].join(':');
  if (panel.dataset.key === key) return;
  if (expired && focusInRequest()) document.getElementById('drawer-title').focus();
  panel.dataset.key = key;
  panel.className = `request-panel${expired ? ' is-expired' : ''}`;
  if (expired) renderExpiredRequest(panel, entry, answered);
  else renderRequestForm(panel, entry);
}

function requestOption(type, name, value, label, description, { tag = '', body = '' } = {}) {
  return `<label class="request-option"><input type="${type}" name="${name}" value="${value}" /><span>${escapeHtml(label)}${tag}${
    description ? `<small>${escapeHtml(description)}</small>` : ''}${body}</span></label>`;
}

function requestPlanHtml(request) {
  const writes = `<span class="request-write">${t('rq_write')}</span>`;
  const keep = request.readonly ? '' : '_keep';
  const approve = !request.canApprove
    ? `<p>${t('rq_no_approve')}</p>`
    : request.modes.map((mode) => {
        const text = !request.readonly ? 'rq_go_keep' : mode === 'default' ? 'rq_go_default' : 'rq_go_auto';
        return requestOption('radio', 'step', mode, t(text), t(`${text}_d`), { tag: request.readonly ? writes : '' });
      }).join('');
  const feedback = `<textarea name="feedback" class="textarea-input request-text hidden" rows="3" maxlength="8000" aria-label="${t('rq_revise')}" placeholder="${t('rq_revise_ph')}"></textarea>`;
  return `<div><h3 id="request-title">${t('rq_plan_title')}</h3><p>${t(`rq_plan_desc${keep}`)}</p></div>
    ${request.plan.trim() ? `<pre class="request-plan" tabindex="0" role="region" aria-labelledby="request-title">${escapeHtml(request.plan)}</pre>` : ''}
    <fieldset><legend>${t('rq_next')}</legend>
      ${requestOption('radio', 'step', 'finish', t('rq_finish'), t(`rq_finish${keep}_d`))}
      ${requestOption('radio', 'step', 'revise', t('rq_revise'), t(`rq_revise${keep}_d`), { body: feedback })}
      ${approve}
    </fieldset>
    <div class="request-footer"><span>${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'}+Enter</span><button type="submit" class="btn btn-primary"></button></div>`;
}

function requestQuestionsHtml(request) {
  const questions = request.questions.map((q, i) => {
    const type = q.multiSelect ? 'checkbox' : 'radio';
    const kind = [q.header, q.multiSelect ? t('rq_multi') : ''].filter(Boolean).join(' · ');
    const other = `<input type="text" name="t${i}" class="text-input request-text hidden" maxlength="2000" aria-label="${escapeHtml(q.question)}" placeholder="${t('rq_other_ph')}" />`;
    return `<fieldset><legend><span class="request-kind">${escapeHtml(kind)}</span>${escapeHtml(q.question)}</legend>
      ${q.options.map((option, n) => requestOption(type, `q${i}`, n, option.label, option.description)).join('')}
      ${requestOption(type, `q${i}`, 'other', t('rq_other'), '', { body: other })}</fieldset>`;
  });
  return `<div><h3 id="request-title">${t('rq_q_title')}</h3><p>${t('rq_q_desc')}</p></div>${questions.join('')}
    <div class="request-footer"><span aria-live="polite"></span>
      <button type="button" class="btn btn-ghost" data-skip>${t('rq_skip')}</button>
      <button type="submit" class="btn btn-primary">${t('rq_send')}</button></div>`;
}

function renderRequestForm(panel, entry) {
  const { request } = entry;
  const isPlan = request.kind === 'plan';
  const draft = readRequestDraft(request.token);
  panel.innerHTML = isPlan ? requestPlanHtml(request) : requestQuestionsHtml(request);

  const submit = panel.querySelector('[type=submit]');
  const skip = panel.querySelector('[data-skip]');
  const texts = [...panel.querySelectorAll('.request-text')];
  const names = isPlan ? ['step'] : request.questions.map((_, i) => `q${i}`);
  for (const input of panel.querySelectorAll('[type=radio], [type=checkbox]')) {
    input.checked = (draft[input.name] || (isPlan ? ['finish'] : [])).includes(input.value);
  }
  for (const text of texts) text.value = draft[text.name] || '';

  const answered = (name, i) => draft[name].length > 0 && (!draft[name].includes('other') || draft[`t${i}`].trim() !== '');
  const sync = () => {
    for (const name of names) {
      draft[name] = [...panel.querySelectorAll(`[name="${name}"]:checked`)].map((input) => input.value);
    }
    for (const text of texts) {
      draft[text.name] = text.value;
      text.classList.toggle('hidden', !text.closest('label').querySelector('input').checked);
    }
    writeRequestDraft(entry, draft);
    if (isPlan) {
      const step = draft.step[0];
      submit.textContent = t(step === 'finish' ? 'rq_btn_finish' : step === 'revise' ? 'rq_btn_revise' : 'rq_btn_go');
      submit.disabled = entry.sending || !step || (step === 'revise' && !draft.feedback.trim());
    } else {
      const done = names.filter(answered).length;
      const count = t('rq_count', { n: names.length, done });
      const counter = panel.querySelector('.request-footer span');
      if (counter.textContent !== count) counter.textContent = count;
      submit.disabled = entry.sending || done < names.length;
      skip.disabled = entry.sending;
    }
  };

  const send = async (answer) => {
    if (entry.sending) return;
    entry.sending = true;
    entry.hadFocus = focusInRequest();
    sync();
    try {
      await api(`/api/tasks/${encodeURIComponent(entry.taskId)}/approval`, {
        method: 'POST',
        body: JSON.stringify({ token: request.token, answer }),
      });
      writeRequestDraft(entry, null);
    } catch (err) {
      showToast(err.message);
      entry.sending = false;
      const refocus = entry.hadFocus && document.activeElement === document.body;
      entry.hadFocus = false;
      // The form may have been redrawn (language, another task) while this was being sent.
      if (submit.isConnected) {
        sync();
        if (refocus) submit.focus();
      } else if (panel.dataset.key.startsWith(request.token)) panel.dataset.key = '';
      const current = state.tasks.find((item) => item.id === state.selectedTaskId);
      if (current) renderRequest(current);
    }
  };

  panel.oninput = sync;
  panel.onsubmit = (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    if (!isPlan) {
      return send({
        answers: names.map((name, i) => ({
          choices: draft[name].filter((value) => value !== 'other').map(Number),
          text: draft[name].includes('other') ? draft[`t${i}`] : null,
        })),
      });
    }
    const step = draft.step[0];
    if (step === 'finish') return send({ step });
    if (step === 'revise') return send({ step, feedback: draft.feedback });
    return send({ step: 'approve', permissionMode: step });
  };
  panel.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      if (!submit.disabled) panel.requestSubmit();
    } else if (e.target.tagName === 'INPUT') {
      // A bare Enter must not send an answer or approve a plan.
      e.preventDefault();
    }
  };
  if (skip) skip.onclick = () => send({ skip: true });
  sync();
}

function renderExpiredRequest(panel, entry, answered) {
  const { request } = entry;
  const text = requestAnswerText(request);
  panel.oninput = panel.onkeydown = null;
  panel.onsubmit = (e) => e.preventDefault();
  panel.innerHTML = `<div><h3 id="request-title" role="status">${t(answered ? 'rq_else_title' : 'rq_exp_title')}</h3><p>${t(answered ? 'rq_else_desc' : text ? 'rq_exp_desc' : 'rq_exp_desc_empty')}</p></div>
    ${text ? `<pre class="request-answers">${escapeHtml(text)}</pre>` : ''}
    <div class="request-footer"><span></span>
      ${text ? `<button type="button" class="btn btn-ghost" data-copy>${t('rq_copy')}</button>` : ''}
      <button type="button" class="btn btn-primary" data-close>${t('btn_close')}</button></div>`;
  panel.querySelector('[data-copy]')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(t('rq_copied'));
    } catch {
      showToast(t('rq_copy_failed'));
    }
  });
  panel.querySelector('[data-close]').addEventListener('click', () => {
    openRequests.delete(entry.taskId);
    writeRequestDraft(entry, null);
    hideRequestPanel(panel);
  });
}

function renderPromptHint() {
  const task = state.tasks.find((item) => item.id === state.selectedTaskId);
  const readonly = document.getElementById('drawer-permission-mode').value === 'readonly';
  document.getElementById('drawer-prompt-hint').textContent =
    task?.source === 'agy' ? t('agy_hint')
      : task?.agent === 'Claude' && readonly && !task.interactive ? t('rq_once') : t('prompt_hint');
}

function renderApproval(task) {
  renderRequest(task);
  const banner = document.getElementById('drawer-approval-banner');
  const request = task.liveRun?.approval?.kind ? null : task.liveRun?.approval;
  const direct = Boolean(request);
  const external = !task.source?.startsWith('agy') && task.liveRun?.status !== 'running' && awaitsApproval(task);
  const jump = document.getElementById('btn-approval-jump');
  document.getElementById('btn-open-resume').disabled = task.liveRun?.status === 'running';
  banner.classList.toggle('hidden', !external && !direct);
  banner.classList.toggle('direct', direct);
  jump.classList.toggle('hidden', direct);
  document.getElementById('approval-actions').classList.toggle('hidden', !direct);
  const detail = document.getElementById('drawer-approval-detail');
  detail.textContent = direct ? request.reason || '' : serverText(task.actionHighlight);
  if (!direct) {
    banner.dataset.token = '';
    jump.textContent = task.agent === 'Gemini' ? t('jump_antigravity') : t('jump_terminal', { agent: task.agent });
    return;
  }
  if (banner.dataset.token === request.token) return;
  banner.dataset.token = request.token;
  document.getElementById('approval-command').textContent = request.detail;
  document.getElementById('approval-cwd').textContent = request.cwd;
  const buttons = banner.querySelectorAll('[data-allow]');
  for (const button of buttons) {
    button.disabled = false;
    button.onclick = async () => {
      if (banner.dataset.token !== request.token) return;
      for (const b of buttons) b.disabled = true;
      try {
        const runId = task.liveRun?.scheduleRunId;
        await api(runId ? '/api/schedules/runs/'+runId+'/approval' : '/api/tasks/' + encodeURIComponent(task.id) + '/approval', {
          method: 'POST', body: JSON.stringify({ token: request.token, allow: button.dataset.allow === 'yes' }),
        });
      } catch (err) {
        showToast(err.message);
        if (banner.dataset.token === request.token) for (const b of buttons) b.disabled = false;
      }
    };
  }
}

// The last few turns, shortened. Without any, the full record may still hold a conversation: tool
// output can fill the part the preview is made from, and a new task has no record yet.
function renderTimeline(task) {
  const timelineEl = document.getElementById('drawer-timeline');
  const turns = Array.isArray(task.recentTurns) ? task.recentTurns : [];
  document.getElementById('drawer-timeline-count').textContent = turns.length ? t('timeline_count', { n: turns.length }) : '';
  timelineEl.innerHTML = turns.length === 0
    ? `<span class="timeline-empty">${t('timeline_empty')}</span>`
    : turns
      .map(
        (turn) => `
        <div class="timeline-turn is-${turn.role === 'user' ? 'user' : 'assistant'}">
          <div class="timeline-turn-meta">
            <strong>${turn.role === 'user' ? t('me_label') : `🤖 ${escapeHtml(task.agent)}`}</strong>
            <span class="mono">${escapeHtml(turn.time || '')}</span>
          </div>
          <div>${escapeHtml(turn.text)}</div>
        </div>
      `
      )
      .join('');
  timelineEl.scrollTop = timelineEl.scrollHeight;
}

let detailRequest = 0;
function renderDrawerDynamic(task, detailed = false) {
  if (task.scheduleRunId && !detailed) {
    const generation=++detailRequest;
    api('/api/tasks/'+encodeURIComponent(task.id)+'/detail').then(full=>{
      if (generation===detailRequest && state.selectedTaskId===task.id) renderDrawerDynamic(full,true);
    }).catch(()=>{});
    if (document.getElementById('detail-drawer').dataset.detailId===task.id) return;
  }
  document.getElementById('detail-drawer').dataset.detailId=task.id;
  const st = getStatusMeta(task.status);
  document.getElementById('drawer-badges').innerHTML = `
    <span class="badge badge-${task.status}"><span class="status-dot dot-${task.status}"></span>${st.label}</span>
    <span class="badge badge-${escapeHtml(task.agent)}">${escapeHtml(agentLabel(task))}</span>
    ${task.liveRun?.status === 'running' && !task.liveRun.approval ? `<span class="badge badge-running">${t('badge_web_running')}</span>` : ''}
    ${task.archived ? `<span class="badge">${t('badge_archived')}</span>` : ''}
  `;
  document.getElementById('drawer-elapsed').textContent = formatElapsed(task.createdAt, task.updatedAt);
  document.getElementById('drawer-updated').textContent = formatRelativeTime(task.updatedAt);
  document.getElementById('drawer-tokens').innerHTML = task.tokensUsed
    ? escapeHtml(task.tokensUsed.toLocaleString()) + (task.tokensCached
      ? `<small>${t('tokens_cached', { pct: Math.round((task.tokensCached / task.tokensUsed) * 100) })}</small>` : '')
    : '-';
  document.getElementById('drawer-summary').textContent = agyText(task, task.fullSummary || task.summary || '-');
  document.getElementById('drawer-logs').innerHTML = (task.logs || [])
    .map((line) => `<div>${escapeHtml(line)}</div>`)
    .join('');

  // Show "확인 완료" only when the task actually needs attention or is waiting
  const doneBtn = document.getElementById('btn-drawer-done');
  const needsAck = !task.archived && (task.status === 'attention' || task.status === 'waiting');
  doneBtn.classList.toggle('hidden', !needsAck);

  const archiveBtn = document.getElementById('btn-drawer-archive');
  archiveBtn.textContent = task.archived ? t('btn_restore') : t('btn_archive');

  renderApproval(task);

  // Managed Worktree cleanup button
  document.getElementById('btn-remove-worktree').classList.toggle('hidden', !task.isManagedWorktree || task.source === 'agy-external' || Boolean(task.handed));

  renderTimeline(task);

  // Follow-up prompt UI
  const cli = state.adapters?.Gemini?.cli;
  const agy = task.source === 'agy';
  const external = task.source === 'agy-external';
  const canPrompt = task.agent === 'Codex' || task.agent === 'Claude' ||
    (agy && cli?.available && !task.handed && task.id.startsWith('agy:'));
  const formEl = document.getElementById('drawer-prompt-form');
  const unsupportedEl = document.getElementById('drawer-prompt-unsupported');
  const liveBox = document.getElementById('drawer-live-run');
  const liveStatus = document.getElementById('drawer-live-status');
  const stopBtn = document.getElementById('btn-stop-run');
  const sendBtn = document.getElementById('btn-send-prompt');
  const promptInput = document.getElementById('drawer-prompt-input');

  formEl.classList.toggle('hidden', !canPrompt);
  unsupportedEl.classList.toggle('hidden', canPrompt);
  renderPromptHint();

  document.querySelector('#drawer-prompt-form .prompt-options-row').classList.toggle('hidden', agy);
  document.getElementById('btn-drawer-attach-image').classList.toggle('hidden', agy);
  if (agy) document.getElementById('drawer-model-custom').classList.add('hidden');
  promptInput.placeholder = t(agy ? 'agy_continue' : 'followup_placeholder');
  const terminal = document.getElementById('btn-open-resume');
  terminal.classList.toggle('hidden', external || (agy && !cli?.terminal));
  if (agy) {
    terminal.disabled = !!task.handed || !cli?.available || task.liveRun?.status === 'running';
  }
  if (agy && task.handed) {
    unsupportedEl.innerHTML = '<div class="agy-note">' + t('agy_handed') + '</div>' +
      t('agy_wait') + '<div class="agy-note"><button class="btn btn-ghost">' + t('agy_reclaim') + '</button></div>';
    unsupportedEl.querySelector('button').onclick = () => triggerQuickOpen('reclaim');
  } else {
    unsupportedEl.textContent = t(external ? 'agy_external' : agy ? cli?.reason || 'agy_missing' : 'gemini_followup_hint');
  }

  renderSendBlock();

  const sending = sendingPrompts.has(task.id);
  const run = task.liveRun;
  if (run) {
    liveBox.classList.remove('hidden');
    liveStatus.classList.remove('hidden');

    const statusLabel = {
      running: t('run_running'),
      done: t('run_done'),
      error: t('run_error'),
      stopped: t('run_stopped'),
    }[run.status] || run.status;
    liveStatus.textContent = run.approval ? t({ plan: 'rq_plan_title', question: 'rq_q_title' }[run.approval.kind] || 'approval_banner_title') : statusLabel;
    liveStatus.style.color =
      run.status === 'running'
        ? 'var(--running)'
        : run.status === 'done'
          ? 'var(--done)'
          : run.status === 'error'
            ? 'var(--blocked)'
            : 'var(--muted)';

    stopBtn.dataset.runId=run.scheduleRunId||'';
    document.getElementById('drawer-live-prompt').textContent = run.prompt ? t('run_prompt', { prompt: run.prompt }) : '';
    stopBtn.classList.toggle('hidden', run.status !== 'running');

    const liveLogsEl = document.getElementById('drawer-live-logs');
    const lines = [...(run.logs || [])];
    if (agy && run.lastMessage && task.fullSummary !== run.lastMessage) {
      // An ended answer is in the log already, perhaps shortened and on one line. A second copy at the end would look like the result.
      const said = run.lastMessage.replace(/\s+/g, ' ').trim();
      const at = lines.findLastIndex((line) => {
        const text = line.replace(/^\[[\d:]+\] /, '');
        return text === said || (text.endsWith('…') && said.startsWith(text.slice(0, -1)));
      });
      if (at < 0) lines.push(run.lastMessage);
      else lines[at] = (lines[at].match(/^\[[\d:]+\] /)?.[0] || '') + run.lastMessage;
    }
    liveLogsEl.innerHTML = lines
      .map((line) => `<div>${escapeHtml(line)}</div>`)
      .join('');
    liveLogsEl.scrollTop = liveLogsEl.scrollHeight;

    const isRunning = run.status === 'running';
    sendBtn.disabled = isRunning || sending;
    promptInput.disabled = isRunning;
    sendBtn.textContent = t(isRunning ? 'btn_running' : sending ? 'btn_sending' : 'btn_send');
  } else {
    liveBox.classList.add('hidden');
    liveStatus.classList.add('hidden');
    stopBtn.classList.add('hidden');
    sendBtn.disabled = sending;
    promptInput.disabled = false;
    sendBtn.textContent = t(sending ? 'btn_sending' : 'btn_send');
  }
}

function renderResumeLabel(task) {
  document.getElementById('btn-open-resume').textContent =
    t(task.source === 'agy' ? 'agy_terminal' : { Codex: 'open_codex_resume', Claude: 'open_claude_resume' }[task.agent] || 'open_antigravity');
}

function renderDrawerIdentity(task) {
  document.getElementById('drawer-title-text').textContent = task.title;
  document.getElementById('drawer-repo-branch').textContent = `${task.repo}  ·  ${task.branch}`;
  document.getElementById('drawer-cwd').textContent = task.cwd || '-';
  document.getElementById('drawer-cwd').title = task.cwd || '';
  for (const id of ['btn-open-finder', 'btn-open-terminal', 'btn-copy-cwd']) {
    document.getElementById(id).disabled = !task.cwd;
  }
}

function formatDiffHtml(diffText) {
  return String(diffText || '')
    .split('\n')
    .map((line) => {
      const safe = escapeHtml(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-line-add">${safe}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-line-del">${safe}</span>`;
      if (line.startsWith('@@')) return `<span class="diff-line-hunk">${safe}</span>`;
      return `<span>${safe}</span>\n`;
    })
    .join('');
}

async function loadDrawerGitFileDiff(taskId, filePath, rowEl) {
  const wrap = document.getElementById('drawer-git-diff-wrap');
  const titleEl = document.getElementById('drawer-git-diff-title');
  const bodyEl = document.getElementById('drawer-git-diff-body');

  document.querySelectorAll('.git-file-row.active').forEach((el) => el.classList.remove('active'));
  if (rowEl) rowEl.classList.add('active');

  titleEl.textContent = `${filePath} (${t('loading')})`;
  bodyEl.textContent = t('diff_loading');
  wrap.classList.remove('hidden');

  try {
    const res = await api(
      `/api/tasks/${encodeURIComponent(taskId)}/git/diff?file=${encodeURIComponent(filePath)}`
    );
    if (state.selectedTaskId !== taskId) return;
    titleEl.textContent = `${res.path}${res.truncated ? ` (${t('diff_truncated')})` : ''}`;
    bodyEl.innerHTML = formatDiffHtml(res.source === 'binary' || res.source === 'empty' ? serverText(res.diff) : res.diff);
  } catch (err) {
    if (state.selectedTaskId !== taskId) return;
    titleEl.textContent = filePath;
    bodyEl.textContent = t('diff_failed', { reason: err.message });
  }
}

async function loadDrawerGitSummary(taskId) {
  const section = document.getElementById('drawer-git-section');
  const statEl = document.getElementById('drawer-git-stat');
  const boxEl = document.getElementById('drawer-git-files');
  document.getElementById('drawer-git-diff-wrap').classList.add('hidden');

  statEl.textContent = t('loading');
  boxEl.innerHTML = `<span class="muted">${t('git_loading')}</span>`;
  section.classList.remove('hidden');

  try {
    const git = await api(`/api/tasks/${encodeURIComponent(taskId)}/git`);
    if (state.selectedTaskId !== taskId) return;

    if (!git.isGitRepo) {
      statEl.textContent = serverText(git.reason) || t('git_none');
      boxEl.innerHTML = `<span class="muted">${escapeHtml(serverText(git.reason) || t('git_none'))}</span>`;
      return;
    }

    if (git.totalFiles === 0) {
      statEl.textContent = 'clean';
      boxEl.innerHTML = `<span class="muted">${t('git_clean')}</span>`;
      return;
    }

    const parts = [];
    if (git.counts.modified) parts.push(t('git_modified', { n: git.counts.modified }));
    if (git.counts.added) parts.push(t('git_added', { n: git.counts.added }));
    if (git.counts.deleted) parts.push(t('git_deleted', { n: git.counts.deleted }));
    if (git.counts.untracked) parts.push(t('git_untracked', { n: git.counts.untracked }));
    statEl.textContent = parts.join(' · ') || t('git_files', { n: git.totalFiles });

    const rows = git.files
      .map((f) => {
        const cls = f.code === '?' ? 'is-Q' : `is-${f.code}`;
        return `<div class="git-file-row" data-diff-file="${escapeHtml(f.path)}"><span class="git-code ${cls}">${escapeHtml(f.code)}</span><span class="truncate" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span></div>`;
      })
      .join('');
    const more = git.truncated
      ? `<div class="muted" style="margin-top:2px;">${t('git_more', { n: git.totalFiles - git.files.length })}</div>`
      : '';
    boxEl.innerHTML = rows + more;

    boxEl.querySelectorAll('.git-file-row').forEach((row) => {
      row.addEventListener('click', () => {
        loadDrawerGitFileDiff(taskId, row.dataset.diffFile, row);
      });
    });
  } catch {
    if (state.selectedTaskId !== taskId) return;
    statEl.textContent = t('load_failed');
    boxEl.innerHTML = `<span class="muted">${t('git_failed')}</span>`;
  }
}

let openingTask=0;
async function openDrawer(taskId) {
  const sequence=++openingTask;
  let task = state.tasks.find((t) => t.id === taskId);
  if (task?.scheduleRunId) {
    try {
      task=await api('/api/tasks/'+encodeURIComponent(taskId)+'/detail');
      if (sequence!==openingTask) return;
    } catch (e) {showToast(e.message);return;}
  }
  if (!task) return;
  const isDifferentTask = state.selectedTaskId !== taskId;
  state.selectedTaskId = taskId;

  renderDrawerIdentity(task);
  closeTitleEdit();

  renderDrawerDynamic(task,true);
  loadDrawerGitSummary(taskId);

  if (isDifferentTask) {
    setSendBlock(null);
    state.drawerUsed = usedSettings(task);
    renderPermissionOptions(state.drawerUsed.permissionMode === 'readonly' ? 'readonly' : 'default');
    renderPromptHint();
    document.getElementById('drawer-prompt-input').value = '';
    state.drawerImages = [];
    renderImageChips('drawerImages', 'drawer-image-list');
    if (task.agent === 'Codex' || task.agent === 'Claude') {
      populateAgentModelControls({
        agent: task.agent,
        previousRun: state.drawerUsed,
        modelSelectId: 'drawer-model',
        customInputId: 'drawer-model-custom',
        effortSelectId: 'drawer-effort',
        compact: true,
        preserveValue: false,
      });
    } else {
      renderModelNote('drawer-model'); // clears what the last Codex or Claude task left there
    }
  }

  // Epic select
  const epicSelect = document.getElementById('drawer-epic-select');
  epicSelect.innerHTML = [
    `<option value="">${t('no_epic_opt')}</option>`,
    ...state.epics.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`),
  ].join('');
  epicSelect.value = task.epicId || '';

  // Status select
  document.getElementById('drawer-status-select').value = task.statusOverride || '';
  document.getElementById('drawer-note').value = pendingNotes.get(taskId)?.note ?? task.note ?? '';

  renderResumeLabel(task);

  // Footer buttons
  const archiveBtn = document.getElementById('btn-drawer-archive');
  archiveBtn.textContent = task.archived ? t('btn_restore') : t('btn_archive');

  // Managed Worktree cleanup button
  document.getElementById('btn-remove-worktree').classList.toggle('hidden', !task.isManagedWorktree || task.source === 'agy-external' || Boolean(task.handed));

  document.getElementById('drawer-backdrop').classList.remove('hidden');
  const drawerEl = document.getElementById('detail-drawer');
  drawerEl.classList.add('open');
  drawerEl.setAttribute('aria-hidden', 'false');
}

function openTitleEdit() {
  const task = state.tasks.find((t) => t.id === state.selectedTaskId);
  if (!task) return;
  document.getElementById('drawer-title-view').classList.add('hidden');
  document.getElementById('drawer-title-form').classList.remove('hidden');
  const input = document.getElementById('drawer-title-input');
  input.value = task.title || '';
  document.getElementById('btn-reset-title').classList.toggle('hidden', !task.customTitle && !task.scheduleRunId);
  input.focus();
  input.select();
}

function closeTitleEdit() {
  document.getElementById('drawer-title-view').classList.remove('hidden');
  document.getElementById('drawer-title-form').classList.add('hidden');
}

function closeDrawer() {
  closeTitleEdit();
  state.selectedTaskId = null;
  openingTask++;
  detailRequest++;
  document.getElementById('detail-drawer').dataset.detailId='';
  document.getElementById('drawer-backdrop').classList.add('hidden');
  const drawerEl = document.getElementById('detail-drawer');
  drawerEl.classList.remove('open');
  drawerEl.setAttribute('aria-hidden', 'true');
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

document.getElementById('btn-close-drawer').addEventListener('click', closeDrawer);
document.getElementById('drawer-backdrop').addEventListener('click', closeDrawer);
document.getElementById('btn-refresh-git').addEventListener('click', () => {
  if (state.selectedTaskId) loadDrawerGitSummary(state.selectedTaskId);
});
document.getElementById('btn-close-diff').addEventListener('click', () => {
  document.getElementById('drawer-git-diff-wrap').classList.add('hidden');
  document.querySelectorAll('.git-file-row.active').forEach((el) => el.classList.remove('active'));
});
document.getElementById('btn-approval-jump').addEventListener('click', () => triggerQuickOpen('resume'));
document.getElementById('btn-remove-worktree').addEventListener('click', async () => {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  if (!confirm(t('confirm_worktree'))) return;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/worktree/remove`, {
      method: 'POST',
      body: JSON.stringify({ force: false }),
    });
    showToast(serverText(res.message) || t('toast_worktree_removed'));
  } catch (err) {
    if (err.original?.includes('커밋되지 않은 변경')) {
      if (confirm(`${err.message}\n\n${t('confirm_worktree_force')}`)) {
        try {
          const res2 = await api(`/api/tasks/${encodeURIComponent(taskId)}/worktree/remove`, {
            method: 'POST',
            body: JSON.stringify({ force: true }),
          });
          showToast(serverText(res2.message) || t('toast_worktree_removed'));
        } catch (err2) {
          showToast(t('toast_worktree_failed', { reason: err2.message }));
        }
      }
    } else {
      showToast(t('toast_worktree_failed', { reason: err.message }));
    }
  }
});

document.getElementById('btn-edit-title').addEventListener('click', openTitleEdit);
document.getElementById('btn-cancel-title').addEventListener('click', closeTitleEdit);

document.getElementById('drawer-title-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const task = state.tasks.find((t) => t.id === taskId);
  const prevCustomTitle = task?.customTitle ?? null;
  const nextTitle = document.getElementById('drawer-title-input').value.trim();
  const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ customTitle: nextTitle || null }),
  });
  if (!saved) return;
  document.getElementById('drawer-title-text').textContent = nextTitle || task?.originalTitle || '';
  closeTitleEdit();
  showToast(t('toast_title_updated'), {
    undo: async () => {
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ customTitle: prevCustomTitle }),
      });
    },
  });
});

document.getElementById('btn-reset-title').addEventListener('click', async () => {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const task = state.tasks.find((t) => t.id === taskId);
  const prevCustomTitle = task?.customTitle ?? null;
  const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ customTitle: null }),
  });
  if (!saved) return;
  document.getElementById('drawer-title-text').textContent = task?.originalTitle || '';
  closeTitleEdit();
  showToast(t('toast_title_reset'), {
    undo: async () => {
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ customTitle: prevCustomTitle }),
      });
    },
  });
});

document.getElementById('drawer-epic-select').addEventListener('change', async (e) => {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const task = state.tasks.find((t) => t.id === taskId);
  const prevEpicId = task?.epicId || null;
  const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ epicId: e.target.value || null }),
  });
  if (!saved) {
    // Back to what is stored, so choosing the same value again is a change.
    if (state.selectedTaskId === taskId) document.getElementById('drawer-epic-select').value = prevEpicId || '';
    return;
  }
  showToast(t('toast_epic_updated'), {
    undo: async () => {
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ epicId: prevEpicId }),
      });
      if (state.selectedTaskId === taskId) {
        document.getElementById('drawer-epic-select').value = prevEpicId || '';
      }
    },
  });
});

document.getElementById('drawer-status-select').addEventListener('change', async (e) => {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const task = state.tasks.find((t) => t.id === taskId);
  const prev = {
    statusOverride: task?.statusOverride ?? null,
    acknowledgedAt: task?.acknowledgedAt ?? null,
  };
  const val = e.target.value || null;
  const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify(val ? { statusOverride: val } : { statusOverride: null, acknowledgedAt: null }),
  });
  if (!saved) {
    // Back to what is stored, so choosing the same value again is a change.
    if (state.selectedTaskId === taskId) document.getElementById('drawer-status-select').value = prev.statusOverride || '';
    return;
  }
  showToast(t(val ? 'toast_status_updated' : 'toast_status_auto'), {
    undo: async () => {
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify(prev),
      });
      if (state.selectedTaskId === taskId) {
        document.getElementById('drawer-status-select').value = prev.statusOverride || '';
      }
    },
  });
});

// Each task waits for its own pause in typing, so moving to another task never drops a note.
const pendingNotes = new Map(); // taskId -> { taskId, note, timer }, kept until it is saved
document.getElementById('drawer-note').addEventListener('input', (e) => {
  const taskId = state.selectedTaskId;
  if (!taskId) return;
  clearTimeout(pendingNotes.get(taskId)?.timer);
  const entry = { taskId, note: e.target.value };
  pendingNotes.set(taskId, entry);
  entry.timer = setTimeout(async () => {
    const saved = await trySave(`/api/tasks/${encodeURIComponent(entry.taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ note: entry.note }),
    });
    if (!saved) return; // stays pending: shown when the task is opened again, saved with the next edit
    const task = state.tasks.find((t) => t.id === entry.taskId);
    if (task) task.note = entry.note;
    if (pendingNotes.get(entry.taskId) === entry) pendingNotes.delete(entry.taskId);
  }, 500);
});

document.getElementById('btn-drawer-done').addEventListener('click', async () => {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const task = state.tasks.find((t) => t.id === taskId);
  const prev = {
    acknowledgedAt: task?.acknowledgedAt ?? null,
    statusOverride: task?.statusOverride ?? null,
  };
  const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      acknowledgedAt: task?.updatedAt || Date.now(),
      statusOverride: null,
    }),
  });
  if (!saved) return;
  closeDrawer();
  showToast(t('toast_ack'), {
    undo: () =>
      api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify(prev),
      }),
  });
});

async function triggerQuickOpen(target) {
  if (!state.selectedTaskId) return;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(state.selectedTaskId)}/open`, {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
    showToast(serverText(res.message) || t('toast_opened'));
  } catch (err) {
    showToast(t('toast_open_failed', { reason: err.message }));
  }
}

document.getElementById('btn-open-resume').addEventListener('click', () => triggerQuickOpen('resume'));
document.getElementById('btn-open-finder').addEventListener('click', () => triggerQuickOpen('finder'));
document.getElementById('btn-open-terminal').addEventListener('click', () => triggerQuickOpen('terminal'));
document.getElementById('btn-copy-cwd').addEventListener('click', async () => {
  const task = state.tasks.find((t) => t.id === state.selectedTaskId);
  if (!task?.cwd) return;
  try {
    await navigator.clipboard.writeText(task.cwd);
    showToast(t('toast_cwd_copied'));
  } catch {
    showToast(task.cwd);
  }
});

// Why the last send was held back: { taskId, code, checkedAt, force, skipLockCheck }. The notice takes the
// place of the send button. checkedAt is set when a retry ended the same way, which would otherwise look
// like nothing happened. The last two are what the user already chose to send past.
function setSendBlock(block) {
  state.sendBlock = block;
  renderSendBlock();
}

function renderSendBlock() {
  const { code = null, checkedAt } = state.sendBlock?.taskId === state.selectedTaskId ? state.sendBlock || {} : {};
  const sending = sendingPrompts.get(state.selectedTaskId);
  const checking = Boolean(sending) && !sending.skipLockCheck;
  const unchecked = code === 'codex_unchecked';
  document.getElementById('drawer-external').classList.toggle('hidden', code !== 'external_active');
  document.getElementById('drawer-locked').classList.toggle('hidden', code !== 'codex_locked' && !unchecked);
  document.getElementById('btn-send-prompt').classList.toggle('hidden', Boolean(code));
  const retry = document.getElementById('btn-locked-retry');
  const sendAnyway = document.getElementById('btn-unchecked-send');
  retry.disabled = sendAnyway.disabled = Boolean(sending);
  sendAnyway.classList.toggle('hidden', !unchecked);
  // Written only when it changes: the notice is an alert, and live updates would have it read out again.
  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  for (const [id, key] of [['drawer-locked-title', unchecked ? 'unchecked_title' : 'locked_title'],
    ['drawer-locked-desc', unchecked ? 'unchecked_desc' : 'locked_desc']]) {
    const el = document.getElementById(id);
    el.dataset.i18n = key;
    setText(el, t(key));
  }
  setText(sendAnyway, t(sending && !checking ? 'btn_sending' : 'btn_send_anyway'));
  setText(retry, t(checking ? 'btn_checking' : 'btn_try_again'));
  const note = document.getElementById('drawer-locked-checked');
  note.classList.toggle('hidden', !checkedAt || checking);
  setText(note, checkedAt ? t(unchecked ? 'unchecked_still' : 'locked_still', { time: new Date(checkedAt).toTimeString().slice(0, 8) }) : '');
}

const sendingPrompts = new Map(); // by task ID, so a live update does not enable the button again
async function submitFollowUpPrompt({ force = false, skipLockCheck = false } = {}) {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const input = document.getElementById('drawer-prompt-input');
  const agy = state.tasks.find(item => item.id === state.selectedTaskId)?.source === 'agy';
  if (input.disabled || document.getElementById('drawer-prompt-form').classList.contains('hidden')) return;
  const prompt = input.value.trim();
  if (!prompt || sendingPrompts.has(taskId)) return;

  const model = readModelControlValue('drawer-model', 'drawer-model-custom');
  const reasoningEffort = document.getElementById('drawer-effort')?.value || '';
  if (!agy && document.getElementById('drawer-model')?.value === '__custom__' && !model) {
    showToast(t('toast_need_model'));
    return;
  }

  const sendBtn = document.getElementById('btn-send-prompt');
  const pressed = document.activeElement?.closest('.external-box') ? document.activeElement : null;
  const images = [...state.drawerImages];
  sendingPrompts.set(taskId, { skipLockCheck });
  sendBtn.disabled = true;
  sendBtn.textContent = t('btn_sending');
  renderSendBlock();

  try {
    await api(`/api/tasks/${encodeURIComponent(taskId)}/prompt`, {
      method: 'POST',
      body: JSON.stringify(agy ? { prompt } : {
        prompt,
        force,
        skipLockCheck,
        permissionMode: document.getElementById('drawer-permission-mode').value || 'default',
        model,
        reasoningEffort,
        images: images.map((img) => img.path),
      }),
    });
    if (state.selectedTaskId === taskId) {
      setSendBlock(null);
      // Keep what was typed or attached while it was being sent.
      if (input.value.trim() === prompt) input.value = '';
      state.drawerImages = state.drawerImages.filter((img) => !images.includes(img));
      renderImageChips('drawerImages', 'drawer-image-list');
    }
    showToast(t('toast_prompt_sent'));
  } catch (err) {
    // The prompt stays in the box, so cancelling loses nothing.
    const selected = state.selectedTaskId === taskId;
    const held = selected && ['external_active', 'codex_locked', 'codex_unchecked'].includes(err.code);
    if (!held) showToast(t('toast_prompt_failed', { reason: err.message }));
    if (selected) {
      const again = err.code !== 'external_active' && state.sendBlock?.code === err.code;
      // An earlier reason no longer applies.
      setSendBlock(held ? { taskId, code: err.code, checkedAt: again ? Date.now() : null, force, skipLockCheck } : null);
      sendBtn.disabled = false;
      sendBtn.textContent = t('btn_send');
    }
  } finally {
    sendingPrompts.delete(taskId);
    renderSendBlock();
    // Disabling or hiding the pressed button drops the keyboard focus, at once or a moment later. Unless the
    // user moved on, it goes back to that button or to the first choice of the notice that took its place.
    if (pressed && state.selectedTaskId === taskId && [document.body, pressed].includes(document.activeElement)) {
      [pressed, ...document.querySelectorAll('.external-box button')].find((el) => !el.closest('.hidden'))?.focus();
    }
  }
}

document.getElementById('drawer-prompt-form').addEventListener('submit', (e) => {
  e.preventDefault();
  submitFollowUpPrompt();
});

document.getElementById('drawer-permission-mode').addEventListener('change', () => {
  renderPromptHint();
  renderPermissionNote();
});
document.getElementById('btn-external-cancel').addEventListener('click', () => setSendBlock(null));
document.getElementById('btn-locked-close').addEventListener('click', () => setSendBlock(null));
document.getElementById('btn-locked-retry').addEventListener('click', () => submitFollowUpPrompt());
// Each goes past its own check and keeps the other choice, so the two notices do not take turns.
document.getElementById('btn-external-send').addEventListener('click', () => submitFollowUpPrompt({ force: true, skipLockCheck: state.sendBlock?.skipLockCheck }));
document.getElementById('btn-unchecked-send').addEventListener('click', () => submitFollowUpPrompt({ force: state.sendBlock?.force, skipLockCheck: true }));

document.getElementById('drawer-prompt-input').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    submitFollowUpPrompt();
  }
});

document.getElementById('btn-stop-run').addEventListener('click', async () => {
  if (!state.selectedTaskId) return;
  try {
    const runId=document.getElementById('btn-stop-run').dataset.runId;
    const result = await api(runId ? '/api/schedules/runs/'+runId+'/stop' : `/api/tasks/${encodeURIComponent(state.selectedTaskId)}/stop`, { method: 'POST', body:'{}' });
    if (result.stopped === false) throw new Error(serverText(result.reason));
    showToast(t('toast_stop_sent'));
  } catch (err) {
    showToast(t('toast_stop_failed', { reason: err.message }));
  }
});

document.getElementById('btn-drawer-archive').addEventListener('click', async () => {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const prevArchived = Boolean(task.archived);
  const saved = await trySave(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived: !prevArchived }),
  });
  if (!saved) return;
  closeDrawer();
  showToast(t(prevArchived ? 'toast_restored' : 'toast_archived'), {
    undo: () =>
      api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ archived: prevArchived }),
      }),
  });
});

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

document.getElementById('drawer-model').addEventListener('change', (e) => {
  const customInput = document.getElementById('drawer-model-custom');
  const isCustom = e.target.value === '__custom__';
  customInput.classList.toggle('hidden', !isCustom);
  handleModelChange('drawer-model');
  if (isCustom) customInput.focus();
});
document.getElementById('drawer-model-custom').addEventListener('input', () => renderModelNote('drawer-model'));
document.getElementById('drawer-model-custom').addEventListener('change', () => handleModelChange('drawer-model'));
document.getElementById('drawer-effort').addEventListener('change', () => renderModelNote('drawer-model'));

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
  state.schedules = !!snap.schedules; state.tasks = snap.tasks || [];
  state.epics = snap.epics || [];
  state.knownRepos = snap.knownRepos || [];
  state.adapters = snap.adapters || {};
  state.system = snap.system || null;
  state.setup = snap.setup || null;
  state.settings = snap.settings || { notifyMacOS: true };
  renderBoard();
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
  textareaId: 'drawer-prompt-input',
  buttonId: 'btn-drawer-attach-image',
  fileInputId: 'drawer-image-file',
  listKey: 'drawerImages',
  containerId: 'drawer-image-list',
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
    state.schedules = !!snap.schedules; state.tasks = snap.tasks || [];
    state.epics = snap.epics || [];
    state.knownRepos = snap.knownRepos || [];
    state.adapters = snap.adapters || {};
    state.system = snap.system || null;
    state.setup = snap.setup || null;
    state.settings = snap.settings || { notifyMacOS: true };
    // A new session got its real ID: what was typed under the temporary one goes along.
    for (const { id, liveRun } of state.tasks) {
      const entry = liveRun?.temporaryId !== id && pendingNotes.get(liveRun?.temporaryId);
      if (!entry) continue;
      pendingNotes.delete(entry.taskId);
      entry.taskId = id;
      pendingNotes.set(id, entry);
    }
    renderBoard();
    if (state.selectedTaskId) {
      const bound = state.tasks.find(t => t.liveRun?.temporaryId === state.selectedTaskId);
      if (bound && bound.id !== state.selectedTaskId) {
        state.selectedTaskId = bound.id;
        loadDrawerGitSummary(bound.id);
      }
      const current = state.tasks.find((t) => t.id === state.selectedTaskId);
      if (current) {
        renderDrawerIdentity(current);
        renderDrawerDynamic(current);
      }
    }
  };
  es.onerror = () => {
    es.close();
    setTimeout(connectStream, 3000);
  };
}

// Initial fetch + SSE
const loadBoard = () => api('/api/state')
  .then((snap) => {
    state.schedules = !!snap.schedules; state.tasks = snap.tasks || [];
    state.epics = snap.epics || [];
    state.knownRepos = snap.knownRepos || [];
    state.adapters = snap.adapters || {};
    state.system = snap.system || null;
    state.setup = snap.setup || null;
    state.settings = snap.settings || { notifyMacOS: true };
    restoreRequests();
    renderBoard();
    connectStream();
  })
  .catch((err) => {
    document.getElementById('board-root').innerHTML = `<div class="empty-state">${escapeHtml(t('server_unreachable', { reason: err.message }))}</div>`;
    setTimeout(loadBoard, 3000); // like the live stream
  });
loadBoard();
