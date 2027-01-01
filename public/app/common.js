import { state } from './state.js';

const I18N = window.AGENTCLEF_I18N || { ko: {} };

export function t(key, vars = {}) {
  const dict = I18N[state.lang] || I18N.ko || {};
  let text = dict[key] ?? I18N.ko?.[key] ?? key;
  for (const [k, v] of Object.entries(vars)) {
    text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), () => String(v));
  }
  return text;
}

// The server writes its messages in Korean. Known ones are shown in the chosen language, and
// anything else, such as an error from a CLI or Git, stays as it is.
export function serverText(message) {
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

// Cards of Antigravity CLI tasks and declined runs may carry a message of our server instead of an answer.
export function agyText(task, text) {
  return task.source === 'agy' || task.declined || task.liveRun?.declined ? serverText(text) : text;
}

export function agentLabel(task) {
  if (task.source?.startsWith('agy')) return 'Gemini · Antigravity CLI';
  return task.agent === 'Gemini' && task.children?.length ? 'Gemini · Antigravity' : task.agent;
}

export function getStatusMeta(key) {
  const orderMap = { attention: 0, running: 1, waiting: 2, done: 3 };
  const k = key in orderMap ? key : 'done';
  return {
    order: orderMap[k],
    label: t(`status_${k}_label`),
    title: t(`status_${k}_title`),
    desc: t(`status_${k}_desc`),
  };
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatRelativeTime(tsMs) {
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

export function formatElapsed(startMs, endMs) {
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
export function placeToast() {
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

export function showToast(msg, { undo, bulk = false } = {}) {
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

export async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw Object.assign(new Error(serverText(err.error) || `HTTP ${res.status}`), { code: err.code, peer: err.peer, sent: err.sent, original: err.error });
  }
  return res.json();
}

/** Saves a change, or says that it was not saved. What the user typed stays where it is. */
export async function trySave(path, options) {
  try {
    await api(path, options);
    return true;
  } catch {
    showToast(t('toast_save_failed'));
    return false;
  }
}

/** What the fields of a form hold now, by name or ID, to tell later whether the user changed any. */
export const fieldValues = (form) => Object.fromEntries([...form.querySelectorAll('input, select, textarea')]
  .filter((el) => el.type !== 'file')
  .map((el) => [el.name || el.id, el.type === 'checkbox' ? el.checked : el.value.trim()]));
