import { openQuestions, state } from './state.js';
import { api, escapeHtml, showToast, t } from './common.js';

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

export function restoreRequests() {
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

export function requestCardText(request) {
  const text = request.kind === 'plan' ? t('rq_card_plan') : t('rq_card_q', { n: request.questions.length });
  // A function keeps "$&" and similar text in the request literal.
  return text.replace('{x}', () => request.detail);
}

export function renderRequest(task) {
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

/**
 * Questions that AgentClef cannot pass an answer on to, so nothing here can be chosen. A task that was started here may
 * have asked before the server was restarted, or in a terminal since; nothing tells which, so the text names both.
 */
export function renderQuestions(task) {
  const panel = document.getElementById('question-panel');
  const busy = !document.getElementById('request-panel').classList.contains('hidden');
  const questions = busy ? [] : openQuestions(task);
  panel.classList.toggle('hidden', questions.length === 0);
  // Rebuilt only when it changes, so a live update does not undo a text selection.
  const key = questions.length ? JSON.stringify([state.lang, task.agent, task.startedHere, questions]) : '';
  if (panel.dataset.key === key) return;
  panel.dataset.key = key;
  panel.innerHTML = !key ? '' : `<div><h3 id="question-title">${t('question_title', { agent: escapeHtml(task.agent) })}</h3><p>${t(task.startedHere ? 'question_desc_own' : 'question_desc')}</p></div>
    ${questions.map((q) => {
      const kind = [q.header, q.multiSelect ? t('rq_multi') : ''].filter(Boolean).join(' · ');
      return `<div class="question-item"><div>${kind ? `<span class="request-kind">${escapeHtml(kind)}</span>` : ''}<strong>${escapeHtml(q.question)}</strong></div>
        ${q.options.length ? `<ol class="question-options">${q.options.map((o) => `<li><span>${escapeHtml(o.label)}${
          o.description ? `<small>${escapeHtml(o.description)}</small>` : ''}</span></li>`).join('')}</ol>` : ''}</div>`;
    }).join('')}`;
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
