// Sending what is new on a pull request to a session: the strip on its card and the window before it goes.
import { state } from './state.js';
import { agentLabel, api, escapeHtml, formatRelativeTime, serverText, showToast, t } from './common.js';
import { keptLabel, markMissingPermission } from './controls.js';
import { openDrawer, usedSettings } from './drawer.js';

const $ = (id) => document.getElementById(id);
const badge = (agent) => `<span class="badge badge-${escapeHtml(agent)}">${escapeHtml(agent)}</span>`;
const homely = (folder) => folder.replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, '~');

function countText({ comments, conflict, failed }) {
  return [comments && t('send_comments', { n: comments }), conflict && t('pr_badge_conflict'), failed && t('send_checks', { n: failed })]
    .filter(Boolean).join(' · ');
}

function reason({ state: at, code, error }) {
  if (at === 'unsure') return t(code === 'unread' ? 'send_why_unread' : 'send_why_unsure');
  if (code === 'codex_locked') return t('send_why_locked');
  if (['busy', 'here', 'ask', 'queue', 'schedule', 'unchecked', 'gone', 'branch', 'ended', 'restart', 'folder'].includes(code)) return t(`send_why_${code}`);
  return serverText(error) || (at === 'failed' ? t('send_why_undelivered') : '');
}

/** The part of a card about sending, or '' when there is nothing to send and nothing was sent. */
export function sendStrip(pr) {
  const { send } = pr;
  if (!send) return '';
  const button = (action, key, look) => `<button type="button" class="btn btn-sm ${look}" data-send="${action}" data-url="${escapeHtml(pr.url)}">${escapeHtml(t(key))}</button>`;
  const name = send.to?.title || '';
  const to = !send.to ? '' : `<div class="pr-send-to">${badge(send.to.agent)}${send.to.id
    ? `<button type="button" class="link-btn truncate" data-send="open" data-url="${escapeHtml(pr.url)}">${escapeHtml(name)}</button>` : `<span class="truncate">${escapeHtml(name)}</span>`}</div>`;
  const box = (look, head, what, why, buttons) => `
        <div class="pr-send is-${look}">
          <div class="pr-send-text">
            <div class="pr-send-head"><strong>${escapeHtml(head)}</strong><span class="muted">${escapeHtml(what)}</span></div>
            ${to}${why ? `<div class="pr-send-why">${escapeHtml(why)}</div>` : ''}
          </div>
          <div class="pr-send-actions">${buttons}</div>
        </div>`;
  const what = countText(send.counts);
  switch (send.state) {
    case 'ready': {
      const n = send.counts.comments + send.counts.failed + (send.counts.conflict ? 1 : 0);
      const parts = send.since ? `${t('send_since')} · ${what}` : what;
      const why = send.hold === 'many' ? t('send_many', { n: send.sessions }) : ['none', 'app'].includes(send.hold) ? t(`send_${send.hold}`) : '';
      const label = send.hold === 'many' ? 'send_pick' : why ? 'send_fresh' : 'send_btn';
      return box(why ? 'hold' : 'ready', t('send_ready', { n }), parts, why, button('window', label, 'btn-primary'));
    }
    case 'waiting': return box('queued', t('send_waiting'), what, reason(send), button('cancel', 'send_cancel', 'btn-ghost'));
    case 'sending': return box('queued', t('send_sending'), what, '', '');
    case 'sent': return box('sent', t('send_sent'), `${formatRelativeTime(send.at)} · ${what}`, '', send.to?.id ? button('open', 'send_open', 'btn-ghost') : '');
    case 'unsure': return box('hold', t('send_unsure'), what, reason(send), button('arrived', 'send_got', 'btn-ghost') + button('window', 'send_again', 'btn-ghost'));
    default: return box('failed', t('send_failed'), what, reason(send), button('cancel', 'send_discard', 'btn-ghost') + button('retry', 'send_retry', 'btn-primary'));
  }
}

// The open window: { url, pr, data, text, to, agent, scope, permission, sending }. `to` is a task ID, 'new' or null.
// `text` is the message as it was made for the chosen scope, before the user changes it.
let view = null;
let redraw = () => {};
let request = 0;

const taskOf = (id) => state.tasks.find((task) => task.id === id || task.formerIds?.includes(id));
const prOf = (url) => (state.prs.items || []).find((pr) => pr.url === url);
// The same rule as canReceive() in src/pr-send.mjs, which has the last word.
const canReceive = (task) => (['Codex', 'Claude'].includes(task.agent) || task.source === 'agy')
  && !task.id.startsWith('new:') && !task.archived && !task.recoveryOnly && !task.sourceDeleted && !task.missingCwd;
const hasPermission = () => (view.to === 'new' ? view.agent !== 'Antigravity' : taskOf(view.to)?.source !== 'agy');
const used = () => (view.to && view.to !== 'new' ? view.used : {});

function option({ id, group, on, off = false, name, agent, lines }) {
  return `<label class="send-option ${on ? 'is-on' : ''} ${off ? 'is-off' : ''}"><input type="radio" name="${group}" value="${escapeHtml(id)}" ${on ? 'checked' : ''} ${off ? 'disabled' : ''}>
    <span><span class="send-name">${agent ? badge(agent) : ''}${escapeHtml(name)}</span><span class="send-why">${lines}</span></span></label>`;
}

function sessionOption({ id, why, state: at }) {
  const task = taskOf(id);
  if (!task) return '';
  const base = { id, group: 'send-to', name: task.title, agent: task.agent };
  if (at === 'app') return option({ ...base, off: true, lines: escapeHtml(t('send_readonly')) });
  // The time helps to tell sessions apart.
  const line = [t(why === 'branch' ? 'send_on_branch' : 'send_off_branch'),
    view.data.sessions.length > 1 && t('send_last', { when: formatRelativeTime(task.updatedAt) })].filter(Boolean).join(' · ');
  const now = at === 'ready' ? ['ok', 'send_can'] : ['wait', at === 'ask' ? 'send_asks' : 'send_busy'];
  return option({ ...base, on: view.to === id, lines: `${escapeHtml(line)}<br><span class="${now[0]}">${escapeHtml(t(now[1]))}</span>` });
}

function renderPermission() {
  const box = $('pr-send-permission-box');
  box.classList.toggle('hidden', !hasPermission());
  const kept = used().permissionMode;
  const modes = [['default', 'perm_default'], ...(kept === 'auto' ? [['auto', 'perm_short_cli_auto']] : []), ['workspace_auto', 'perm_workspace_auto'], ['readonly', 'perm_readonly']];
  const select = $('pr-send-permission');
  select.innerHTML = `<option value="" disabled hidden>${escapeHtml(t('perm_choose'))}</option>`
    + modes.map(([mode, key]) => `<option value="${mode}">${escapeHtml(keptLabel(t(key), mode !== 'default' && mode === kept))}</option>`).join('');
  select.value = view.permission;
  const wider = ['auto', 'workspace_auto'].includes(kept) && view.permission === 'default';
  $('pr-send-permission-note').classList.toggle('hidden', !wider);
  $('pr-send-permission-note').textContent = wider
    ? t('perm_kept_note', { mode: t(kept === 'auto' ? 'perm_short_cli_auto' : 'perm_short_auto').replace(/^[^:]*:\s*/, '') }) : '';
  markMissingPermission(select, $('pr-send-permission-unknown'), hasPermission() && !view.permission);
}

function renderButton() {
  const { data, to, sending } = view;
  const listed = data?.sessions.find((session) => session.id === to);
  const ready = Boolean(data) && to && (to !== 'new' || data.folder) && (!hasPermission() || view.permission) && $('pr-send-text').value.trim();
  $('btn-pr-send').disabled = Boolean(!ready || sending);
  $('btn-pr-send').textContent = t(sending ? (to === 'new' ? 'btn_starting_task' : 'btn_sending')
    : data && !to ? 'send_choose' : to === 'new' ? 'send_go_new' : listed && listed.state !== 'ready' ? 'send_go_wait' : 'send_go');
  $('pr-send-size').textContent = data ? t('send_size', { n: $('pr-send-text').value.length.toLocaleString() }) : t('handoff_loading');
}

/** Everything that depends on the language or on a choice. app.js calls it when the language changes. */
export function renderPrSend() {
  if (!view) return;
  const { data, pr } = view;
  $('pr-send-subtitle').textContent = `${pr.repo} #${pr.number} · ${pr.title}`;
  const sessions = data?.sessions || [];
  const focused = document.activeElement?.closest?.('#pr-send-list, #pr-send-scopes') ? document.activeElement.value : null;
  $('pr-send-list').innerHTML = !data ? '' : sessions.map(sessionOption).join('')
    + option({ id: 'new', group: 'send-to', on: view.to === 'new', name: `＋ ${t('send_new')}`, lines: escapeHtml(t('send_new_why')) });
  $('pr-send-remember').classList.toggle('hidden', sessions.filter((session) => session.state !== 'app').length < 2 && !view.picked);
  $('pr-send-new').classList.toggle('hidden', !data || view.to !== 'new');
  const cli = state.adapters?.Gemini?.cli;
  document.querySelectorAll('[data-send-agent]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sendAgent === view.agent);
    if (btn.dataset.sendAgent !== 'Antigravity') return;
    btn.disabled = !cli?.available;
    btn.classList.toggle('hidden', !cli);
    btn.parentElement.style.gridTemplateColumns = cli ? '' : 'repeat(2, minmax(0, 1fr))';
  });
  $('pr-send-cwd').textContent = homely(data?.folder || '-');
  $('pr-send-cwd-note').textContent = !data ? '' : !data.folder ? t('send_why_folder') : data.fresh ? t('send_worktree_note')
    : [t('send_folder_note'), !data.same && t('send_folder_other')].filter(Boolean).join(' ');
  const reply = data?.counts.comments ? 'send_reply' : 'send_push';
  $('pr-send-scope').classList.toggle('hidden', !data?.tasks || !view.scope);
  $('pr-send-scopes').innerHTML = !data ? '' : option({ id: 'report', group: 'send-scope', on: view.scope === 'report', name: t('send_report'),
    lines: escapeHtml(t(data.counts.comments ? 'send_report_why' : 'send_report_only')) })
    + option({ id: 'reply', group: 'send-scope', on: view.scope === 'reply', off: hasPermission() && view.permission === 'readonly', name: t(reply), lines: escapeHtml(t(`${reply}_why`)) });
  const notes = !data ? [] : [data.quoted && t('send_quoted'), data.hidden && t('send_hidden', { n: data.hidden }), data.rest && t('send_rest', { n: data.rest }), data.newer && t('send_newer', { n: data.newer }),
    view.kept && t('send_scope_kept'), data.partial && t('send_partial')];
  $('pr-send-notes').innerHTML = notes.filter(Boolean).map(escapeHtml).join('<br>');
  renderPermission();
  renderButton();
  if (focused) [...document.querySelectorAll('#pr-send-modal input[type="radio"]')].find((input) => input.value === focused)?.focus();
}

/** Exchanges the part of the message about how far to go. What the user wrote is never overwritten. */
function chooseScope(scope) {
  const { tasks } = view.data;
  const box = $('pr-send-text');
  if (scope === view.scope) return;
  view.text = view.text.replace(tasks[view.scope], () => tasks[scope]);
  if (box.value.includes(tasks[view.scope])) box.value = box.value.replace(tasks[view.scope], () => tasks[scope]);
  else {
    view.kept = true;
    showToast(t('send_scope_kept'));
  }
  view.scope = scope;
}

function chooseTarget(to) {
  view.to = to;
  const task = to && to !== 'new' ? taskOf(to) : null;
  view.used = task ? usedSettings(task) : {};
  // Only a narrower permission carries over by itself, as in follow-ups.
  view.permission = view.used.unknown ? '' : view.used.permissionMode === 'readonly' ? 'readonly' : 'default';
  if (hasPermission() && view.permission === 'readonly' && view.scope) chooseScope('report');
}

async function openWindow(url) {
  const pr = prOf(url);
  if (!pr) return;
  view = { url, pr, data: null, text: '', to: null, agent: 'Codex', scope: 'report', permission: 'default', used: {} };
  const current = view;
  const own = ++request;
  $('pr-send-text').value = '';
  $('pr-send-other').classList.add('hidden');
  $('pr-send-backdrop').classList.remove('hidden');
  $('pr-send-modal').classList.remove('hidden');
  renderPrSend();
  $('btn-close-pr-send').focus();
  let data;
  try {
    data = await api(`/api/prs/send?url=${encodeURIComponent(url)}&lang=${state.lang}`);
  } catch (err) {
    if (view === current) closeWindow();
    return showToast(err.message);
  }
  if (view !== current || own !== request) return;
  view.data = data;
  $('pr-send-text').value = data.text;
  view.text = $('pr-send-text').value; // the browser changes line breaks
  $('pr-send-text').scrollTop = 0;
  // A message that did not go may have been written in another language or changed: then there is nothing to exchange.
  view.scope = ['report', 'reply'].find((scope) => data.tasks && data.text.includes(data.tasks[scope])) || null;
  const app = data.sessions.some((session) => session.state === 'app');
  const cli = state.adapters?.Gemini?.cli?.available;
  const usable = (agent) => state.adapters?.[agent]?.available !== false;
  view.agent = data.agent || (app && cli ? 'Antigravity' : ['Codex', 'Claude'].find(usable) || (cli ? 'Antigravity' : 'Codex'));
  chooseTarget(data.to || (data.sessions.some((session) => session.state !== 'app') && !data.start ? null : 'new'));
  renderPrSend();
}

function closeWindow() {
  const { url } = view;
  view = null;
  $('pr-send-backdrop').classList.add('hidden');
  $('pr-send-modal').classList.add('hidden');
  [...document.querySelectorAll('[data-send]')].find((btn) => btn.dataset.url === url)?.focus();
}

// The server answers with the cards as they are now, also when it could not send.
async function post(path, data) {
  const answer = await api(`/api/prs/send${path}`, { method: 'POST', body: JSON.stringify(data) });
  if (answer?.prs) state.prs = answer.prs;
  redraw();
  return { ...answer, send: prOf(data.url)?.send };
}

async function submit() {
  const current = view;
  if (!current?.data || $('btn-pr-send').disabled) return;
  const { data, to, agent, url } = current;
  current.sending = true;
  renderButton();
  try {
    const { send } = await post('', {
      url, items: data.ids, replaces: data.replaces, prompt: $('pr-send-text').value,
      ...(to === 'new' ? { start: { agent } } : { taskId: to, branch: data.sessions.find((session) => session.id === to)?.branch }),
      ...(hasPermission() && { permissionMode: current.permission, model: used().model || '', reasoningEffort: used().reasoningEffort || '' }),
    });
    if (view === current) closeWindow();
    if (send?.state === 'failed') showToast(reason(send));
  } catch (err) {
    current.sending = false;
    if (view === current) renderButton();
    showToast(err.message);
  }
}

async function act(action, url) {
  const send = prOf(url)?.send;
  if (!send) return;
  if (action === 'open') return openDrawer(taskOf(send.to?.id)?.id);
  // A new session is chosen again: its folder may be another one by now.
  if (action === 'window' || (action === 'retry' && (send.start || !send.to?.id))) return openWindow(url);
  try {
    const after = await post(`/${action}`, { url, id: send.id });
    if (action !== 'retry' || after.send?.state !== 'failed') return;
    // The same reason again: the window offers another session.
    showToast(reason(after.send));
    await openWindow(url);
  } catch (err) {
    showToast(err.message);
  }
}

// Connects the controls of the window and the buttons on the cards. initPrs() calls it once.
export function initPrSend(render) {
  redraw = render;
  $('board-root').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-send]');
    if (btn) act(btn.dataset.send, btn.dataset.url);
  });
  for (const id of ['btn-close-pr-send', 'btn-cancel-pr-send']) $(id).addEventListener('click', closeWindow);
  // A click that missed the window must not drop what was changed in it.
  $('pr-send-backdrop').addEventListener('click', () => { if ($('pr-send-text').value === view.text) closeWindow(); });
  $('pr-send-list').addEventListener('change', (e) => { chooseTarget(e.target.value); renderPrSend(); });
  $('pr-send-scopes').addEventListener('change', (e) => { chooseScope(e.target.value); renderPrSend(); });
  $('pr-send-permission').addEventListener('change', (e) => {
    view.permission = e.target.value;
    if (view.permission === 'readonly' && view.scope) chooseScope('report');
    renderPrSend();
  });
  document.querySelectorAll('[data-send-agent]').forEach((btn) => btn.addEventListener('click', () => {
    view.agent = btn.dataset.sendAgent;
    renderPrSend();
  }));
  $('btn-pr-send-other').addEventListener('click', () => {
    if (!view.data) return;
    const listed = new Set(view.data.sessions.map((session) => session.id));
    const others = state.tasks.filter((task) => canReceive(task) && !listed.has(task.id));
    $('pr-send-other').innerHTML = `<option value="" disabled hidden>${escapeHtml(t('send_choose'))}</option>`
      + others.map((task) => `<option value="${escapeHtml(task.id)}">${escapeHtml([agentLabel(task), task.repo, task.title].join(' · '))}</option>`).join('');
    $('pr-send-other').value = '';
    $('pr-send-other').classList.remove('hidden');
    $('pr-send-other').focus();
  });
  $('pr-send-other').addEventListener('change', (e) => {
    const task = taskOf(e.target.value);
    if (!task) return;
    const busy = task.liveRun?.status === 'running' || task.externalActive || task.status === 'running';
    view.data.sessions.push({ id: task.id, why: 'chosen', state: task.status === 'attention' && task.actionType === 'decision' ? 'ask' : busy ? 'busy' : 'ready' });
    $('pr-send-other').classList.add('hidden');
    view.picked = true;
    chooseTarget(task.id);
    renderPrSend();
  });
  $('pr-send-text').addEventListener('input', renderButton);
  $('pr-send-form').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
}
