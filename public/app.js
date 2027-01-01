import { applySnapshot, state } from './app/state.js';
import { api, escapeHtml, placeToast, showToast, t, trySave } from './app/common.js';
import { populateAgentModelControls } from './app/controls.js';
import { restoreRequests } from './app/request.js';
import {
  carryPendingNotes, followBox, initDrawer, loadDrawerGitSummary, refreshDrawer, renderDrawerDynamic,
  renderOtherDrafts, renderPermissionOptions, renderResumeLabel, showTaken,
} from './app/drawer.js';
import { foldedSearchResults, renderBoard } from './app/board.js';
import { watchDrafts } from './app/drafts.js';
import { initDialogs, renderAgyAvailability, renderReleases } from './app/dialogs.js';
import { initPictures } from './app/pictures.js';
import { initDocuments } from './app/documents.js';
import { initHandoff, renderHandoff } from './app/handoff.js';
import { initSchedules } from './schedule-ui.js';
import { initPrs } from './app/prs.js';
import { renderPrSend } from './app/pr-send.js';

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
watchDrafts(() => { renderBoard(); renderOtherDrafts(); }, followBox, showTaken);
initDialogs();
initHandoff();
initPictures();
initDocuments();
initPrs(renderBoard);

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
  populateAgentModelControls({
    agent: state.handoffAgent,
    modelSelectId: 'handoff-model',
    customInputId: 'handoff-model-custom',
    effortSelectId: 'handoff-effort',
    preserveValue: true,
  });
  renderHandoff();
  renderPrSend();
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
initSchedules();
