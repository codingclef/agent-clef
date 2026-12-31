import { state } from './state.js';
import { api, escapeHtml, showToast, t } from './common.js';
import {
  handleModelChange, markMissingPermission, populateAgentModelControls, readModelControlValue, renderModelNote,
} from './controls.js';
import { openStartedTask } from './dialogs.js';

const $ = (id) => document.getElementById(id);
const PANEL = {
  modelSelectId: 'handoff-model', customInputId: 'handoff-model-custom', effortSelectId: 'handoff-effort',
};
const RECEIVERS = { Codex: 'OpenAI(Codex)', Claude: 'Anthropic(Claude)', Antigravity: 'Google(Antigravity)' };

// The open window: { id, title, agent, cwd, permission, preview, hold }. `preview` is what the server
// made of the conversation; it is sent exactly as shown. `hold` is why it cannot be sent now.
let view = null;
let previewRequest = 0;

// A tag left open here would pair up with one in the conversation below it, and hide what is between them
// from whoever reads the new session. src/handoff.mjs does the same to the conversation.
const instruction = () => $('handoff-instruction').value.trim().replace(/<(?=!--\s*clef:|\/?USER_REQUEST\b)/gi, '< ');

function previewText() {
  const { intro, label, context } = view.preview;
  return [intro, ...(instruction() ? [`${label}\n${instruction()}`] : []), context].join('\n\n');
}

function renderPreview() {
  const open = $('handoff-preview-toggle').getAttribute('aria-expanded') === 'true';
  const text = view.preview ? previewText() : '';
  $('handoff-preview-mark').textContent = open ? '▾' : '▸';
  $('handoff-size').textContent = view.preview ? t('handoff_size', { n: text.length.toLocaleString() })
    : view.hold ? '' : t('handoff_loading');
  $('handoff-preview').classList.toggle('hidden', !open || !view.preview);
  $('handoff-preview').textContent = text;
}

// Antigravity CLI has no such choice.
const needsPermission = () => state.handoffAgent !== 'Antigravity' && !view.permission;

function renderHold() {
  const { hold } = view;
  $('handoff-hold').classList.toggle('hidden', !hold);
  if (hold) {
    $('handoff-hold-title').textContent = t(hold.changed ? 'handoff_changed_title' : 'handoff_failed_title');
    $('handoff-hold-desc').textContent = hold.changed ? t('handoff_changed_desc') : hold.reason;
    $('btn-handoff-rebuild').textContent = t(hold.changed ? 'btn_handoff_rebuild' : 'btn_try_again');
  }
  $('btn-handoff-rebuild').disabled = Boolean(view.loading);
  const missing = needsPermission();
  markMissingPermission($('handoff-permission'), $('handoff-permission-unknown'), missing);
  $('btn-handoff-start').disabled = Boolean(!view.preview || hold || view.starting || missing);
  $('btn-handoff-start').textContent = t(view.starting ? 'btn_starting_task' : 'btn_handoff_start');
}

/** Everything that depends on the language. app.js calls it when that changes. */
export function renderHandoff() {
  if (!view) return;
  const cli = state.adapters?.Gemini?.cli;
  document.querySelectorAll('[data-handoff-agent]').forEach((btn) => {
    const agent = btn.dataset.handoffAgent;
    btn.classList.toggle('active', agent === state.handoffAgent);
    if (agent !== 'Antigravity') return;
    btn.disabled = !cli?.available;
    btn.classList.toggle('hidden', !cli);
    btn.parentElement.style.gridTemplateColumns = cli ? '' : 'repeat(2, minmax(0, 1fr))';
  });
  $('handoff-disclosure').innerHTML = t('handoff_disclosure', {
    agent: escapeHtml(view.agent), receiver: `<b>${escapeHtml(RECEIVERS[state.handoffAgent])}</b>`,
  });
  renderPreview();
  renderHold();
}

function chooseAgent(agent) {
  state.handoffAgent = agent;
  populateAgentModelControls({ agent, ...PANEL });
  // Antigravity CLI has no such choice. It comes back with the other agents.
  if (agent !== 'Antigravity') $('handoff-permission').value = view.permission;
  renderHandoff();
}

async function loadPreview() {
  const current = view;
  const request = ++previewRequest;
  current.loading = true;
  renderHold();
  let preview = null;
  let hold = null;
  try {
    preview = await api(`/api/tasks/${encodeURIComponent(current.id)}/handoff?lang=${state.lang}`);
  } catch (err) {
    hold = { reason: err.message };
  }
  // The window was closed or opened for another task in the meantime.
  if (view !== current || request !== previewRequest) return;
  Object.assign(current, { preview, hold, loading: false });
  renderHandoff();
}

function openHandoff() {
  const task = state.tasks.find((item) => item.id === state.selectedTaskId);
  if (!task) return;
  view = {
    id: task.id,
    title: task.title,
    agent: task.source?.startsWith('agy') ? 'Antigravity CLI' : task.agent,
    // Only a narrower permission carries over by itself, as in follow-ups.
    permission: state.drawerUsed.unknown ? '' : state.drawerUsed.permissionMode === 'readonly' ? 'readonly' : 'default',
    preview: null,
    hold: null,
  };
  $('handoff-subtitle').textContent = `${view.agent} · ${task.title}`;
  $('handoff-cwd').textContent = task.cwd || '-';
  $('handoff-instruction').value = '';
  $('handoff-preview-toggle').setAttribute('aria-expanded', 'false');
  chooseAgent(task.agent === 'Codex' ? 'Claude' : 'Codex');
  $('handoff-backdrop').classList.remove('hidden');
  $('handoff-modal').classList.remove('hidden');
  $('handoff-instruction').focus();
  loadPreview();
}

function closeHandoff() {
  view = null;
  $('handoff-backdrop').classList.add('hidden');
  $('handoff-modal').classList.add('hidden');
  $('btn-open-handoff').focus();
}

async function rebuildPreview() {
  if (view.loading) return;
  const current = view;
  await loadPreview();
  if (view !== current || !current.preview) return;
  // The new text is there to be read before a second press sends it.
  $('handoff-preview-toggle').setAttribute('aria-expanded', 'true');
  renderPreview();
  $('handoff-preview').scrollTop = 0;
  $('handoff-preview-toggle').focus();
}

async function startHandoff() {
  const current = view;
  if (!current?.preview || current.hold || current.starting) return;
  if (needsPermission()) return $('handoff-permission').focus();
  const agent = state.handoffAgent;
  const model = readModelControlValue(PANEL.modelSelectId, PANEL.customInputId);
  if ($(PANEL.modelSelectId).value === '__custom__' && !model) return showToast(t('toast_need_model'));
  current.starting = true;
  renderHold();
  let run;
  try {
    ({ run } = await api(`/api/tasks/${encodeURIComponent(current.id)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({
        agent,
        prompt: previewText(),
        digest: current.preview.digest,
        ...(agent !== 'Antigravity' && {
          permissionMode: $('handoff-permission').value, model, reasoningEffort: $(PANEL.effortSelectId).value,
        }),
      }),
    }));
  } catch (err) {
    current.starting = false;
    const changed = err.code === 'handoff_changed';
    if (!changed) showToast(t('toast_task_failed', { reason: err.message }));
    if (view !== current) return;
    if (changed) current.hold = { changed };
    renderHold();
    if (changed) $('btn-handoff-rebuild').focus();
    return;
  }
  // Closed while it was starting: say that it runs, but do not move the user.
  const stayed = view === current;
  if (stayed) closeHandoff();
  await openStartedTask(run, agent, { show: stayed });
}

// Connects the controls of the window. app.js calls it once.
export function initHandoff() {
  $('btn-open-handoff').addEventListener('click', openHandoff);
  for (const id of ['btn-close-handoff', 'btn-cancel-handoff']) $(id).addEventListener('click', closeHandoff);
  // A click that missed the window must not drop what was written in it.
  $('handoff-backdrop').addEventListener('click', () => { if (!$('handoff-instruction').value.trim()) closeHandoff(); });
  document.querySelectorAll('[data-handoff-agent]').forEach((btn) => {
    btn.addEventListener('click', () => chooseAgent(btn.dataset.handoffAgent));
  });
  $('handoff-permission').addEventListener('change', (e) => { view.permission = e.target.value; renderHold(); });
  $('handoff-model').addEventListener('change', (e) => {
    const custom = e.target.value === '__custom__';
    $('handoff-model-custom').classList.toggle('hidden', !custom);
    handleModelChange('handoff-model');
    if (custom) $('handoff-model-custom').focus();
  });
  $('handoff-model-custom').addEventListener('input', () => renderModelNote('handoff-model'));
  $('handoff-model-custom').addEventListener('change', () => handleModelChange('handoff-model'));
  $('handoff-effort').addEventListener('change', () => renderModelNote('handoff-model'));
  $('handoff-instruction').addEventListener('input', renderPreview);
  $('handoff-instruction').addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      startHandoff();
    }
  });
  $('handoff-preview-toggle').addEventListener('click', () => {
    const toggle = $('handoff-preview-toggle');
    toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
    renderPreview();
  });
  $('btn-handoff-rebuild').addEventListener('click', rebuildPreview);
  $('handoff-form').addEventListener('submit', (e) => {
    e.preventDefault();
    startHandoff();
  });
}
