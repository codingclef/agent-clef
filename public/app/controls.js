import { state } from './state.js';
import { api, escapeHtml, showToast, t } from './common.js';

// Shown only while the installed CLI has not reported its own list.
export const FALLBACK_MODELS = {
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
  'handoff-model': { customInputId: 'handoff-model-custom', effortSelectId: 'handoff-effort', compact: false },
  'drawer-model': { customInputId: 'drawer-model-custom', effortSelectId: 'drawer-effort', compact: true },
};

const modelCatalogs = {};

export function getModelCatalog(agent) {
  return modelCatalogs[agent] || { status: 'loading', models: [], defaultEfforts: [] };
}

// An alias and the full ID it stands for describe the same model.
export function findListedModel(models, id) {
  return models.find((m) => m.value === id) || models.find((m) => m.detail === id);
}

function getModelPanelTask(modelSelectId) {
  return modelSelectId === 'drawer-model' ? state.tasks.find((x) => x.id === state.selectedTaskId) : null;
}

function getModelPanelAgent(modelSelectId) {
  if (modelSelectId === 'handoff-model') return state.handoffAgent;
  return modelSelectId === 'drawer-model' ? getModelPanelTask(modelSelectId)?.agent : state.newTaskAgent;
}

export const keptLabel = (text, kept) => (kept ? `${text} ${t('kept_suffix')}` : text);

export async function loadModelCatalog(agent, { refresh = false } = {}) {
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

export function getModelEfforts(agent, model, wanted) {
  const { models, defaultEfforts } = getModelCatalog(agent);
  if (!models.length) {
    // Nothing to check against yet, so an earlier choice must survive.
    return [...new Set([...(FALLBACK_EFFORTS[agent] || []), ...(wanted ? [wanted] : [])])];
  }
  if (!model) return defaultEfforts;
  return findListedModel(models, model)?.efforts || [...new Set(models.flatMap((m) => m.efforts))];
}

export function effortLabel(effort) {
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

export function renderModelNote(modelSelectId, warning = null) {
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

export function handleModelChange(modelSelectId) {
  const { effortSelectId, compact, customInputId } = MODEL_PANELS[modelSelectId];
  const effortSelect = document.getElementById(effortSelectId);
  const model = readModelControlValue(modelSelectId, customInputId) ||
    (document.getElementById(modelSelectId).value === '__custom__' ? '__custom__' : '');
  const warning = renderEffortOptions({
    agent: getModelPanelAgent(modelSelectId), model, effortSelect, compact, wanted: effortSelect.value,
  });
  renderModelNote(modelSelectId, warning);
}

// Shows that a permission has to be chosen. A hidden notice would still be read out as the description of its field.
export function markMissingPermission(select, notice, missing) {
  select.classList.toggle('needs-choice', missing);
  notice.classList.toggle('hidden', !missing);
  if (missing) select.setAttribute('aria-describedby', notice.id);
  else select.removeAttribute('aria-describedby');
}

export function populateAgentModelControls({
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
  const agy = agent === 'Antigravity';
  if (!compact) {
    const perm = document.getElementById(modelSelectId.replace('model', 'permission'));
    if (!preserveValue || agy) perm.value = 'default';
    perm.querySelector('[value=default]').textContent = t(agy ? 'agy_permission' : 'perm_default');
    modelSelect.disabled = effortSelect.disabled = perm.disabled = agy;
  }
  if (modelSelectId === 'new-task-model') {
    const input = document.getElementById('new-task-prompt');
    input.placeholder = t(agy ? 'agy_new' : 'new_task_prompt_placeholder');
    document.getElementById('new-task-title').placeholder = agy ? 'Antigravity CLI' : t('title_placeholder');
    input.rows = agy ? 3 : 4;
    document.getElementById('agy-disclosure').classList.toggle('hidden', !agy);
    document.getElementById('btn-new-task-attach-image').hidden = agy;
    document.getElementById('new-task-image-list').hidden = agy;
  }
  if (agy && !compact) {
    customInput.classList.add('hidden');
    modelSelect.innerHTML = effortSelect.innerHTML = `<option value="">${escapeHtml(t('agy_default'))}</option>`;
    renderModelNote(modelSelectId);
    return;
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

export function readModelControlValue(selectId, customInputId) {
  const sel = document.getElementById(selectId);
  if (!sel) return '';
  if (sel.value === '__custom__') {
    return (document.getElementById(customInputId)?.value || '').trim();
  }
  return sel.value || '';
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(t('err_read_file')));
    reader.readAsDataURL(file);
  });
}

export function renderImageChips(listKey, containerId) {
  const el = document.getElementById(containerId);
  const items = state[listKey] || [];
  el.classList.toggle('hidden', items.length === 0);
  el.innerHTML = items
    .map(
      (img, idx) => `
      <div class="image-chip">
        ${img.previewUrl ? `<img class="image-chip-thumb" src="${escapeHtml(img.previewUrl)}" alt="${escapeHtml(img.name)}" />` : '📎'}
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
      imagesChanged.get(listKey)?.();
    });
  });
}

const imagesChanged = new Map(); // list key -> what to run after the user removed an image
const imagesReady = new Map(); // list key -> takes an uploaded image and the list it was attached to, shown or not
export const whenImagesChange = (listKey, run, ready) => {
  imagesChanged.set(listKey, run);
  imagesReady.set(listKey, ready);
};

const uploading = new WeakMap(); // image list -> its uploads under way

export const isUploadingTo = (list) => Boolean(uploading.get(list)?.size);
export const isUploading = (listKey) => isUploadingTo(state[listKey]);

/** Resolves once the images attached to this list so far are uploaded, or have failed. */
export const uploadsDone = (listKey) => uploadsDoneTo(state[listKey]);
export const uploadsDoneTo = (list) => Promise.all(uploading.get(list) || []);

async function attachImageFiles(files, listKey, containerId) {
  const list = state[listKey];
  if (!uploading.has(list)) uploading.set(list, new Set());
  const upload = uploadImages(files, listKey, containerId);
  uploading.get(list).add(upload);
  try {
    await upload;
  } finally {
    uploading.get(list).delete(upload);
  }
}

async function uploadImages(files, listKey, containerId) {
  if (listKey === 'newTaskImages' ? state.newTaskAgent === 'Antigravity' :
    state.tasks.find(task => task.id === state.selectedTaskId)?.source === 'agy') {
    showToast(t('agy_image'));
    return;
  }
  const imageFiles = [...(files || [])].filter((f) => f && f.type && f.type.startsWith('image/'));
  if (imageFiles.length === 0) return;

  // Opening another task or a new form starts another list. A late upload belongs to this one.
  const ready = imagesReady.get(listKey);
  const list = state[listKey];
  for (const file of imageFiles) {
    if (!ready && state[listKey] !== list) return;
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
      const image = { name: uploaded.name, path: uploaded.path, previewUrl: dataUrl };
      if (ready) {
        ready(list, image);
        continue;
      }
      if (state[listKey] !== list) return;
      list.push(image);
      renderImageChips(listKey, containerId);
    } catch (err) {
      showToast(t('toast_image_failed', { reason: err.message }));
    }
  }
}

export function bindImageInputHandlers({ textareaId, buttonId, fileInputId, listKey, containerId }) {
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
