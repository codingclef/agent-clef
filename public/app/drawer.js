import { recoveryView, recover } from './recovery.js';
import { awaitsApproval, state } from './state.js';
import {
  agentLabel, agyText, api, escapeHtml, formatElapsed, formatRelativeTime, getStatusMeta, serverText,
  showToast, t, trySave,
} from './common.js';
import {
  bindImageInputHandlers, handleModelChange, keptLabel, markMissingPermission, populateAgentModelControls, readModelControlValue,
  isUploading, isUploadingTo, renderImageChips, renderModelNote, uploadsDone, uploadsDoneTo, whenImagesChange,
} from './controls.js';
import { addDraft, agentOf, changedElsewhere, draftOf, draftTasks, dropDraft, entryOf, followChoices, followDraft, forgetSent, nextDraft, onlyHere, openTasks, otherDrafts, ownDraft, renameDrafts, saveDraft, startSending, STRICTEST_FIRST, takeDrafts } from './drafts.js';
import { answerHtml } from './markdown.js';
import { renderQuestions, renderRequest } from './request.js';

// What the task in the details last ran with: our own last run, otherwise its transcript.
export function usedSettings(task) {
  if (task.liveRun) return task.liveRun;
  return task.lastSettings ? { ...task.lastSettings, recorded: true } : {};
}

const PERMISSION_LABELS = {
  default: 'perm_short_default', auto: 'perm_short_cli_auto', workspace_auto: 'perm_short_auto', readonly: 'perm_short_readonly',
};

export function renderPermissionOptions(value) {
  const used = state.drawerUsed.permissionMode;
  const modes = Object.keys(PERMISSION_LABELS).filter((mode) => mode !== 'auto' || used === 'auto');
  const select = document.getElementById('drawer-permission-mode');
  // Without a record to tell it, the user says which permission the session goes on with.
  const ask = state.drawerUsed.unknown ? `<option value="" disabled hidden>${escapeHtml(t('perm_short_choose'))}</option>` : '';
  select.innerHTML = ask + modes.map((mode) =>
    `<option value="${mode}">${escapeHtml(keptLabel(t(PERMISSION_LABELS[mode]), mode !== 'default' && mode === used))}</option>`).join('');
  select.value = value;
  renderPermissionNote();
}

// Wider permissions are never continued silently: the note names them and the user picks.
function renderPermissionNote() {
  const used = state.drawerUsed.permissionMode;
  const missing = Boolean(missingFolderOf(state.selectedTaskId)); // then no permission makes it possible to send
  const show = !missing && ['auto', 'workspace_auto'].includes(used) &&
    document.getElementById('drawer-permission-mode').value === 'default';
  const note = document.getElementById('drawer-permission-note');
  const text = show ? t('perm_kept_note', { mode: t(PERMISSION_LABELS[used]).replace(/^[^:]*:\s*/, '') }) : '';
  if (note.textContent !== text) note.textContent = text; // live updates would have it read out again
  note.classList.toggle('hidden', !show);
  markMissingPermission(document.getElementById('drawer-permission-mode'), document.getElementById('drawer-permission-unknown'), !missing && needsPermission());
}

const needsPermission = () => Boolean(state.drawerUsed.unknown) && !document.getElementById('drawer-permission-mode').value;

// 'locked' while a schedule runs, 'queue' while a message has to wait for a run or for others before it.
function sendMode() {
  const task = state.tasks.find((item) => item.id === state.selectedTaskId);
  if (task?.liveRun?.status === 'running') return task.liveRun.scheduleRunId ? 'locked' : 'queue';
  return shownQueue && !shownQueue.held ? 'queue' : 'send';
}

function renderSendButton() {
  const mode = sendMode();
  const sending = Boolean(sendingOf(state.selectedTaskId));
  const full = mode === 'queue' && shownQueue?.items.length >= shownQueue?.max;
  const button = document.getElementById('btn-send-prompt');
  button.disabled = mode === 'locked' || full || sending || needsPermission();
  button.textContent = t(mode === 'locked' ? 'btn_running' : sending ? 'btn_sending' : mode === 'queue' ? 'btn_queue' : 'btn_send');
}

// Without its folder a session cannot go on. A run that is still going is left to finish.
function missingFolderOf(taskId) {
  const task = state.tasks.find((item) => item.id === taskId);
  return task?.liveRun?.status === 'running' ? '' : task?.missingCwd || '';
}

function renderPromptHint() {
  const task = state.tasks.find((item) => item.id === state.selectedTaskId);
  const readonly = document.getElementById('drawer-permission-mode').value === 'readonly';
  const queueing = sendMode() === 'queue';
  document.getElementById('drawer-prompt-hint').textContent =
    missingFolderOf(state.selectedTaskId) ? t('missing_hint')
      : queueing ? t(shownQueue?.items.length >= shownQueue?.max ? 'queue_full_hint' : 'queue_hint', { n: shownQueue?.max })
      : task?.source === 'agy' ? t('agy_hint')
      : task?.agent === 'Claude' && readonly && !task.interactive ? t('rq_once') : t('prompt_hint');
}

let shownQueue = null; // the waiting messages of the task in the details, as the server last reported them

// Nothing can be sent to a session whose record is gone. What waited for it is still shown, to copy or delete.
const cannotSend = (task) => Boolean(task?.recoveryOnly || task?.sourceDeleted);

// When a message leaves the list, another one moves under the pointer, where a double click would delete it too.
let queueMoved = 0;
let queueSeen = {};

function noteQueueMove(taskId, ids) {
  const moved = queueSeen.taskId === taskId && queueSeen.ids.some((id, i) => ids[i] !== id);
  if (moved || queueSeen.taskId !== taskId) {
    clearTimeout(queueMoved);
    queueMoved = moved ? setTimeout(() => { queueMoved = 0; }, 500) : 0;
  }
  queueSeen = { taskId, ids };
}

// Copying takes the text only, so the pictures are shown to be looked at.
function keptPictures({ prompt, pictures }) {
  if (!pictures?.length) return '';
  const buttons = pictures.map(({ id, version, name }) => {
    const src = escapeHtml(`/api/pictures/${encodeURIComponent(id)}?v=${encodeURIComponent(version)}`);
    return `<button type="button" class="pic kept-picture" data-picture="${src}" data-name="${escapeHtml(name)}" data-label="" aria-label="${escapeHtml(t('kept_picture_label', { name }))}"><img src="${src}" alt="" /></button>`;
  }).join('');
  return `<span class="kept-pictures">${buttons}<small class="muted">${escapeHtml(t(prompt.trim() ? 'kept_images' : 'kept_enlarge'))}</small></span>`;
}

function keptRow(item, i) {
  const text = item.prompt.trim();
  return `<li class="is-kept">
      <span class="queue-number">${i + 1}</span>
      <span class="queue-body"><span class="queue-text${text ? '' : ' muted'}" tabindex="0">${escapeHtml(text ? item.prompt : t('kept_only_images'))}</span>${keptPictures(item)}</span>
      ${text ? `<button type="button" class="btn btn-sm" data-queue-copy="${escapeHtml(item.id)}" aria-label="${escapeHtml(t('queue_copy_label', { n: i + 1 }))}">${escapeHtml(t('btn_copy'))}</button>` : ''}
      <button type="button" class="btn btn-ghost btn-sm" data-queue-delete="${escapeHtml(item.id)}" aria-label="${escapeHtml(t('queue_delete_label', { n: i + 1 }))}">${escapeHtml(t('queue_delete'))}</button>
    </li>`;
}

function renderQueue(task, canPrompt) {
  shownQueue = task.queue || null;
  const kept = cannotSend(task);
  const { items = [], held, error } = shownQueue || {};
  noteQueueMove(task.id, items.map((item) => item.id));
  const box = document.getElementById('drawer-queue');
  box.classList.toggle('hidden', !items.length || (!canPrompt && !kept));
  box.classList.toggle('is-held', Boolean(held || kept));
  const reason = { question: 'queue_held_question', stopped: 'queue_held_stopped', error: 'queue_held_error', external: 'queue_held_external', refused: 'queue_held_refused', unsure: 'queue_held_unsure' }[held] || 'queue_held_restart';
  // Only a run that is connected to AgentClef can take a message before it ends.
  const run = task.liveRun || {};
  const asking = run.approval;
  const takes = !held && run.steerable;
  const note = takes && asking ? (['question', 'plan'].includes(asking.kind) ? 'queue_now_answer' : 'queue_now_approval')
    : items.some((item) => item.now) ? 'queue_going_hint' : 'queue_order';
  const head = kept
    ? `<div class="queue-head"><strong>${escapeHtml(t('queue_kept', { n: items.length }))}</strong></div>
      <div class="queue-reason">${escapeHtml(t(task.sourceDeleted ? 'queue_kept_deleted' : task.kept ? 'queue_kept_unknown' : 'queue_kept_history'))}</div>`
    : held
    ? `<div class="queue-head"><strong>${escapeHtml(t('queue_held', { n: items.length }))}</strong>
        <button type="button" class="btn btn-primary btn-sm" data-queue-resume>${escapeHtml(t('queue_resume'))}</button></div>
      <div class="queue-reason">${escapeHtml(t(reason, { reason: serverText(error) }))}</div>`
    : `<div class="queue-head"><strong>${escapeHtml(t('queue_waiting', { n: items.length }))}</strong><span class="muted">${escapeHtml(t(note))}</span></div>`;
  const differs = (item) => takes && item.permissionMode && item.permissionMode !== run.permissionMode;
  // A disabled button gets no focus and touch shows no tooltip, so the reason is part of the page.
  const why = (item, i) => `<span class="queue-why" id="queue-why-${i}">${escapeHtml(t(PERMISSION_LABELS[item.permissionMode]))} · ${escapeHtml(t('queue_now_permission'))}</span>`;
  const now = (item, i) => {
    const reason = differs(item) ? `disabled aria-describedby="queue-why-${i}"` : asking ? `disabled title="${escapeHtml(t(note))}"` : '';
    return `<button type="button" class="btn btn-sm queue-now" data-queue-now="${escapeHtml(item.id)}" aria-label="${escapeHtml(t('queue_now_label', { n: i + 1 }))}"
        ${reason}>${escapeHtml(t('queue_now'))}</button>`;
  };
  const rows = items.map((item, i) => kept ? keptRow(item, i) : item.now ? `<li class="with-now is-going">
      <span class="queue-number">${i + 1}</span>
      <span class="queue-text">${item.images ? `📎 ${item.images} ` : ''}${escapeHtml(item.prompt)}</span>
      <span class="queue-now queue-going">${escapeHtml(t('queue_going'))}</span>
    </li>` : `<li${takes ? ` class="with-now${differs(item) ? ' has-why' : ''}"` : ''}>
      <span class="queue-number">${i + 1}</span>
      <span class="queue-text">${item.images ? `📎 ${item.images} ` : ''}${escapeHtml(item.prompt)}</span>
      ${differs(item) ? why(item, i) : ''}
      ${takes ? now(item, i) : ''}
      <button type="button" class="btn btn-ghost btn-sm" data-queue-edit="${escapeHtml(item.id)}" aria-label="${escapeHtml(t('queue_edit_label', { n: i + 1 }))}">${escapeHtml(t('queue_edit'))}</button>
      <button type="button" class="btn btn-ghost btn-sm" data-queue-delete="${escapeHtml(item.id)}" aria-label="${escapeHtml(t('queue_delete_label', { n: i + 1 }))}">${escapeHtml(t('queue_delete'))}</button>
    </li>`).join('');
  const html = items.length ? `${head}<ol class="queue-list">${rows}</ol>` : '';
  // Rewriting identical text would drop the keyboard focus from a button.
  if (box.queueHtml !== html) box.innerHTML = box.queueHtml = html;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(t('rq_copied'));
  } catch {
    showToast(t('rq_copy_failed'));
  }
}

async function pressQueueButton(button) {
  const taskId = state.selectedTaskId;
  const { queueEdit, queueDelete, queueNow, queueCopy } = button.dataset;
  if (queueCopy) return copyText(shownQueue.items.find((item) => item.id === queueCopy)?.prompt || '');
  if (queueDelete && queueMoved) return;
  const itemId = queueEdit || queueDelete || queueNow;
  const target = `/api/tasks/${encodeURIComponent(taskId)}/queue/`;
  const more = shownQueue.items.length > 1;
  button.disabled = true;
  try {
    if (!itemId) {
      const { held, ended, items: [first] } = shownQueue;
      return await api(`${target}resume`, { method: 'POST', body: JSON.stringify({ held, ended, first: first.id }) });
    }
    if (queueNow) return await api(target + encodeURIComponent(itemId), { method: 'POST', body: '{}' });
    const images = shownQueue.items.find((entry) => entry.id === itemId)?.images || 0;
    if (queueEdit && images && state.drawerImages.length + images > 4) return showToast(t('toast_image_limit'));
    const { item } = await api(target + encodeURIComponent(itemId), { method: 'DELETE' });
    if (queueEdit) returnToInput(taskId, item);
  } catch (err) {
    showToast(err.message);
  } finally {
    button.disabled = false;
    if (state.selectedTaskId === taskId && [document.body, button, document.getElementById('drawer-queue')].includes(document.activeElement)) {
      // Without a prompt box the focus stays with the list, or goes to the title after its last message.
      const next = !cannotSend(taskOf(taskId)) ? 'drawer-prompt-input' : more ? 'drawer-queue' : 'drawer-title';
      document.getElementById(next).focus();
    }
  }
}

// What is written or attached but not sent stays with its task as { text, images, choices, picked, from, agent, sending }: see drafts.js.
// `picked` names the choices that the user made. The others follow the last run of the session, which may change.
// `from` is the waiting message that the text began as, if any, with the choices the user changed since.
let shownFrom = null; // the same for the text in the box
let shownPicked = [];
let usualChoices = {}; // what the controls say for this task when nothing is picked

function joinDraft(draft, item) {
  const { permissionMode, model, reasoningEffort } = item;
  // Two texts are sent as one, so the stricter permission counts. One that is still to be chosen stays open.
  const started = draft.text.trim() || draft.images.length;
  const choices = !started ? { permissionMode, model, reasoningEffort } : { ...draft.choices,
    permissionMode: STRICTEST_FIRST.find((mode) => [draft.choices.permissionMode, permissionMode].includes(mode)) };
  if (draft.choices?.permissionMode === '') choices.permissionMode = '';
  // The same list goes on, as an upload that is on its way adds to it.
  const { images } = draft;
  images.push(...(item.images || []).map((path) => ({ path, name: path.split('/').pop() })));
  if (images.length > 4) showToast(t('toast_image_limit'));
  images.splice(4);
  // Joined to another text, it goes back as one message too, with the strictest permission of all.
  const written = draft.text.trim();
  const base = (written && draft.from) || item;
  const from = { ...base, permissionMode: STRICTEST_FIRST.find((mode) => [base.permissionMode, permissionMode, started && draft.choices.permissionMode].includes(mode)) };
  return { choices, from, text: [written && draft.text.trimEnd(), item.prompt].filter(Boolean).join('\n'), images };
}

const readChoices = () => ({
  permissionMode: document.getElementById('drawer-permission-mode').value,
  model: readModelControlValue('drawer-model', 'drawer-model-custom'),
  reasoningEffort: document.getElementById('drawer-effort').value,
});

function readDraft() {
  return { text: document.getElementById('drawer-prompt-input').value, images: state.drawerImages, from: shownFrom, agent: taskOf(state.selectedTaskId)?.agent, choices: readChoices(), picked: shownPicked };
}

function showDraft(task, { text = '', images = [], choices, picked = Object.keys(choices || {}), from = null } = {}) {
  renderOtherDrafts();
  shownFrom = from;
  shownPicked = picked;
  document.getElementById('drawer-prompt-input').value = text;
  state.drawerImages = images;
  renderImageChips('drawerImages', 'drawer-image-list');
  showChoices(task, choices, picked);
}

function showChoices(task, choices, picked) {
  if (!choices || !task || task.source === 'agy') return;
  // Reasoning goes with its model. A permission that nobody picked must not turn into one that allows more.
  const kept = (name) => picked.includes(name) || (name === 'reasoningEffort' && picked.includes('model'));
  const strictest = STRICTEST_FIRST.find((mode) => [choices.permissionMode, usualChoices.permissionMode].includes(mode)) || '';
  choices = Object.fromEntries(Object.keys(choices).map((name) => [name, kept(name) ? choices[name] : name === 'permissionMode' ? strictest : usualChoices[name]]));
  const permission = document.getElementById('drawer-permission-mode');
  // Where the user still has to say which permission counts, a kept text does not answer that.
  if (!needsPermission() && [...permission.options].some((option) => option.value === choices.permissionMode)) permission.value = choices.permissionMode;
  else if (STRICTEST_FIRST.indexOf(permission.value) > STRICTEST_FIRST.indexOf(choices.permissionMode) && choices.permissionMode) permission.value = 'default'; // not offered here
  renderPermissionNote();
  const now = readChoices();
  if (['model', 'reasoningEffort'].some((name) => choices[name] !== now[name])) showModelChoice(task.agent, choices);
  renderSendButton();
}

/** Tells that the task has more texts than the one in the box. */
export function renderOtherDrafts() {
  const id = state.selectedTaskId;
  const n = id ? otherDrafts(id) : 0;
  const button = document.getElementById('btn-next-draft');
  const focused = document.activeElement === button;
  document.getElementById('drawer-more-drafts').classList.toggle('hidden', !n);
  if (id && !n && focused) document.getElementById('drawer-prompt-input').focus(); // the button is gone
  const note = document.getElementById('drawer-more-drafts-note');
  const text = n ? t(n === 1 ? 'draft_more_one' : 'draft_more', { n }) : '';
  if (note.textContent !== text) note.textContent = text;
  // The text in the box has to stay while it is being sent, or while it is kept nowhere else.
  button.disabled = Boolean(sendingOf(id)) || onlyHere(id);
}

/** The controls as they are for a text that nothing was picked for. */
function showUsualChoices(task) {
  renderPermissionOptions(state.drawerUsed.unknown ? '' : state.drawerUsed.permissionMode === 'readonly' ? 'readonly' : 'default');
  renderPromptHint();
  renderSendButton();
  if (task.agent === 'Codex' || task.agent === 'Claude') {
    showModelChoice(task.agent, state.drawerUsed);
  } else {
    renderModelNote('drawer-model'); // clears what the last Codex or Claude task left there
  }
  usualChoices = readChoices();
}

let turning = false;

/** Shows the next text of the task. It only changes what is shown: nothing is sent, deleted or joined. */
async function showNextDraft() {
  const id = state.selectedTaskId;
  if (!id || turning) return;
  turning = true;
  try {
    // An image on its way belongs to the text that it was attached to.
    const lists = () => [state.drawerImages, ...[...leftBoxes].filter(([, box]) => taskOf(box.taskId)?.id === id).map(([list]) => list)].filter(isUploadingTo);
    while (state.selectedTaskId === id && lists().length) await Promise.all(lists().map(uploadsDoneTo));
  } finally {
    turning = false;
  }
  if (state.selectedTaskId !== id || sendingOf(id)) return;
  followBox(); // another tab may have sent this one a moment ago
  keepDraft();
  const draft = nextDraft(id);
  if (!draft) return;
  setSendBlock(null); // it was about the other text
  showUsualChoices(taskOf(id)); // and so were its choices
  shownBox = boxes.get(entryOf(id)) || {};
  showDraft(taskOf(id), draft);
  renderPromptHint();
}

// Only what the user chooses replaces a choice of the message: the controls cannot show each one it may have.
function noteChoice(...names) {
  shownPicked = [...new Set([...shownPicked, ...names])];
  const { choices } = readDraft();
  if (shownFrom) for (const name of names) shownFrom[name] = choices[name];
}

const boxOf = new WeakMap(); // image list -> the task and the draft it was last shown with
const leftBoxes = new Map(); // the same, for lists with an image on its way
// A task can have several texts, and an image on its way belongs to one of them. That text may be sent or cleared
// before the image is there, so the box it was written in is told apart too: entry of a text -> its box.
const boxes = new Map();
let shownBox = {};

function noteBox(taskId, box) {
  for (const [entry, other] of boxes) if (other === box) boxes.delete(entry);
  const entry = entryOf(taskId);
  if (entry) boxes.set(entry, box);
}

// Every control of a choice reports it twice, as a browser does: before and after its own listener above.
const CHOICE_IN = { 'drawer-permission-mode': ['permissionMode'], 'drawer-effort': ['reasoningEffort'],
  'drawer-model': ['model', 'reasoningEffort'], 'drawer-model-custom': ['model'] };

/** The text in the box got choices that another tab made for it. */
export function showTaken(taskId, { choices, picked, from }) {
  if (taskId !== state.selectedTaskId) return;
  shownPicked = picked;
  shownFrom = from;
  showChoices(cardOf(taskId), choices, picked);
  renderPromptHint();
}

/** Keeps what is in the box. */
function keepDraft({ picking = [] } = {}) {
  if (!state.selectedTaskId) return;
  shownPicked = [...new Set([...shownPicked, ...picking])];
  saveDraft(state.selectedTaskId, readDraft(), { picking });
  // An image on its way has no path yet, so the draft cannot hold it. It finds its box again by the list.
  const box = { taskId: state.selectedTaskId, draft: readDraft(), box: shownBox };
  boxOf.set(state.drawerImages, box);
  if (isUploading('drawerImages')) leftBoxes.set(state.drawerImages, box);
  for (const [list, left] of leftBoxes) {
    if (!isUploadingTo(list)) leftBoxes.delete(list);
    else if (left.box === shownBox) { // the latest choices count for it too
      leftBoxes.set(list, box);
      boxOf.set(list, box);
    }
  }
  noteBox(state.selectedTaskId, shownBox);
  renderOtherDrafts();
}

// What the box says about choices counts when nothing else was written.
const restOf = ({ draft }) => ({ ...draft, text: '', from: null, images: [] });

/** What was picked in a box that was left empty but for an image on its way. What its list has by now may have been sent. */
function leftBox(taskId) {
  return [...leftBoxes].find(([list, box]) => taskOf(box.taskId)?.id === taskId && isUploadingTo(list))?.[1];
}

/** An image is ready. The user may have closed its box, or be in another one. */
function keepImage(list, image) {
  const box = boxOf.get(list);
  const taskId = taskOf(box?.taskId)?.id ?? box?.taskId;
  if (!box && state.drawerImages !== list) return;
  if (state.drawerImages === list && (!box || state.selectedTaskId === taskId)) {
    list.push(image);
    renderImageChips('drawerImages', 'drawer-image-list');
    return keepDraft();
  }
  const shown = state.selectedTaskId === taskId;
  if (shown) keepDraft();
  // Its own text is gone and another one took its place: then the image is a text of its own. Without room it joins that one.
  const there = shown ? shownBox : ownDraft(taskId) ? boxes.get(entryOf(taskId)) : box.box;
  if (there !== box.box) {
    const entry = addDraft(taskId, { ...restOf(box), images: [image] }, box.box.entry); // the others of that box are in it too
    if (entry) {
      box.box.entry = entry;
      boxes.set(entry, box.box);
      return void returnDrafts();
    }
  }
  const draft = (shown ? draftOf : ownDraft)(taskId) || restOf(box);
  if (draft.images.length >= 4) return showToast(t('toast_image_limit'));
  draft.images.push(image);
  saveDraft(taskId, draft);
  noteBox(taskId, there || {});
  if (shown) {
    state.drawerImages = draft.images;
    renderImageChips('drawerImages', 'drawer-image-list');
  }
  returnDrafts(); // its session may take no messages any more
}

// A card can be missing for a moment while its details are open.
const cardOf = (id) => taskOf(id) || { agent: agentOf(id), source: agentOf(id) === 'Gemini' ? 'agy' : '' };

/** Shows the choices that another tab made for the text in the box. */
function followShown(leaving) {
  const draft = readDraft();
  if (followChoices(state.selectedTaskId, draft, leaving)) showTaken(state.selectedTaskId, draft);
}

/** Another tab changed, sent or moved the text that is in the box. */
export function followBox() {
  const id = state.selectedTaskId;
  for (const box of leftBoxes.values()) { // closed with an image on its way: it goes on with the choices of its text
    const taskId = taskOf(box.taskId)?.id ?? box.taskId;
    const own = taskId !== id && ownDraft(taskId);
    if (own?.choices && boxes.get(entryOf(taskId)) === box.box) box.draft = { ...box.draft, choices: own.choices, picked: own.picked };
  }
  if (!id || !changedElsewhere(id)) return;
  // The text may be gone before this page can follow it, so its choices count at once.
  if (sendingOf(id) || isUploading('drawerImages')) followShown();
  if (sendingOf(id)) return;
  // An image on its way belongs to the text in this box. Once it is here, both become a text of their own.
  if (isUploading('drawerImages')) return void uploadsDone('drawerImages').then(followBox);
  const draft = followDraft(id);
  if (draft !== null) showDraft(cardOf(id), draft || { picked: shownPicked }); // the controls stay as they are
}

// A reload while a message was on its way leaves its text here. The server tells the ID of what arrived.
function forgetArrived() {
  for (const id of draftTasks()) {
    const task = taskOf(id);
    if (task && !sendingOf(id)) forgetSent(id, [task.liveRun?.sendId, task.liveRun?.messageId, ...(task.sentIds || []), ...(task.queued || []), ...(task.queue?.items || []).map((item) => item.sendId)]);
  }
  followBox();
  renderOtherDrafts();
}

function carryDrafts() {
  for (const id of new Set([...draftTasks(), ...openTasks()])) {
    const task = taskOf(id);
    if (task && task.id !== id) renameDrafts(id, task.id);
  }
}

// The session may have gone on under another ID.
const taskOf = (id) => state.tasks.find((task) => task.id === id)
  || state.tasks.find((task) => task.liveRun?.temporaryId === id || task.formerIds?.includes(id));

// The message has left the queue, so it must end up in the box even if another task was opened meanwhile.
function returnToInput(id, item, { focus = true } = {}) {
  const task = taskOf(id);
  const taskId = task?.id ?? id;
  if (cannotSend(task)) return sendBack(taskId, item);
  if (state.selectedTaskId !== taskId) {
    saveDraft(taskId, { ...joinDraft(draftOf(taskId) || { text: '', images: [] }, item), agent: task?.agent });
    return;
  }
  showDraft(task, joinDraft(readDraft(), item));
  keepDraft();
  if (focus) document.getElementById('drawer-prompt-input').focus();
}

// Messages on their way back to the queue. A reload goes on with them.
const RETURNING = 'agentclef_returning'; // attempt -> { id, item }
function returning(edit = () => {}) {
  let all, raw;
  try {
    raw = localStorage.getItem(RETURNING);
    all = JSON.parse(raw);
  } catch {
    // Blocked or damaged. What cannot be read stays next to it.
    try { if (raw) localStorage.setItem(`${RETURNING}_damaged`, raw); } catch { return {}; }
  }
  if (!all || typeof all !== 'object' || Array.isArray(all)) all = {};
  edit(all);
  try {
    if (Object.keys(all).length) localStorage.setItem(RETURNING, JSON.stringify(all));
    else localStorage.removeItem(RETURNING);
  } catch { /* storage is full or blocked: this page still has them */ }
  return all;
}

// Every tab goes on with the same messages. The one that is done tells the others, each in an entry of its own: two tabs
// that write to the list above at once may lose a note, so a missing one does not say that.
const RETURNED = 'agentclef_returned/'; // agentclef_returned/<attempt> -> when
const isReturned = (attempt) => { try { return localStorage.getItem(RETURNED + attempt) !== null; } catch { return false; } };
const noteReturned = (attempt) => { try { localStorage.setItem(RETURNED + attempt, String(Date.now())); } catch { /* full or blocked */ } };
function forgetReturned() {
  const noted = returning();
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((key) => key?.startsWith(RETURNED));
    for (const key of keys) if (!(key.slice(RETURNED.length) in noted) && !(Date.now() - localStorage.getItem(key) < 7 * 86400_000)) localStorage.removeItem(key);
  } catch { /* blocked */ }
}

/** Tries until the server has the message in its queue again, or both sides say that the box is back. */
async function sendBack(id, item, attempt = `${Date.now()}-${Math.random()}`) {
  let told = false;
  returning((all) => { all[attempt] = { id, item }; });
  const done = () => returning((all) => { delete all[attempt]; });
  for (;;) {
    if (isReturned(attempt)) return done();
    const task = taskOf(id);
    try {
      await api(`/api/tasks/${encodeURIComponent(task?.id ?? id)}/queue/return`, { method: 'POST', body: JSON.stringify({ ...item, attempt }) });
      noteReturned(attempt);
      return done();
    } catch (err) {
      if (['queue_open', 'queue_open_sent'].includes(err.code)) {
        const now = taskOf(id);
        if (now && !cannotSend(now)) {
          done();
          if (isReturned(attempt)) return; // another tab has put it in the box, and it may be sent by now
          // In the box it is an ordinary text, which may be changed: the ID of the attempt must not come along.
          const { sendId, messageId, sentImages, tries, ...text } = item;
          if (err.code === 'queue_open_sent') Object.assign(text, { prompt: '', images: item.images.filter((image) => !(err.sent || sentImages).includes(image)) });
          // Together they may have more images than one message takes. Then it stays a text of its own.
          const there = now.id === state.selectedTaskId ? state.drawerImages : draftOf(now.id)?.images || [];
          const fits = there.length + (text.images?.length || 0) <= 4;
          if (fits) returnToInput(id, text, { focus: false }); // the user may be typing elsewhere by now
          if (fits && onlyHere(now.id)) return; // no room to store it: another tab had better keep it too
          if (fits || addDraft(now.id, { ...joinDraft({ text: '', images: [] }, text), agent: now.agent })) return noteReturned(attempt);
          // Storage is full. It waits until there is room, or until the box can take its images.
          returning((all) => { all[attempt] = { id, item }; });
          if (!told) showToast(t('toast_image_limit'));
          told = true;
        }
      } else if (err.original && !told) {
        told = true;
        showToast(err.message);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

function draftToQueue(id, { text, images, choices, from, agent, at, sending, sentImages, message, tries }, entry) {
  // A permission that was still to be chosen must not turn into one that allows more. The Antigravity CLI has no choices.
  const chosen = agent === 'Gemini' ? { permissionMode: 'default', model: '', reasoningEffort: '' }
    : { ...choices, permissionMode: choices?.permissionMode || 'readonly' };
  const attempt = `${Date.now()}-${Math.random()}`;
  const done = sendBack(id, { id: entry, at, ...chosen, ...from, permissionMode: from?.permissionMode || chosen.permissionMode,
    ...(id.startsWith('new:') && { agent }), ...(sending && { sendId: sending, sentImages, messageId: message, ...(tries.length && { tries }) }), prompt: text, images: images.map((image) => image.path) }, attempt);
  let noted = false;
  try { noted = Boolean(JSON.parse(localStorage.getItem(RETURNING))?.[attempt]); } catch { /* blocked */ }
  return noted ? null : done;
}

// A card can be missing for a moment. Its text only moves once it stays away.
const GONE_AFTER_MS = 10 * 1000;
const missing = new Map(); // task ID -> { timer, gone }

function isGone(id) {
  const source = state.adapters[agentOf(id)];
  if (taskOf(id) || !source || source.state === 'error') {
    clearTimeout(missing.get(id)?.timer);
    missing.delete(id);
    return false;
  }
  if (!missing.has(id)) {
    const entry = { gone: false };
    entry.timer = setTimeout(() => { entry.gone = true; returnDrafts(); }, GONE_AFTER_MS);
    missing.set(id, entry);
  }
  return missing.get(id).gone;
}

/** What is written for a session that takes no messages any more joins the ones that wait for it, to be copied or deleted. */
async function returnDrafts() {
  const stuck = (id) => !sendingOf(id) && (cannotSend(taskOf(id)) || isGone(id));
  carryDrafts();
  forgetArrived();
  for (const id of draftTasks()) {
    if (!stuck(id)) continue;
    if (id === state.selectedTaskId) {
      await uploadsDone('drawerImages');
      if (!stuck(id)) continue;
      if (id === state.selectedTaskId) { // the user may have moved on
        keepDraft();
        showDraft(null);
      }
    }
    takeDrafts(id, (draft, entry) => draftToQueue(id, draft, entry));
  }
}

function showModelChoice(agent, previousRun) {
  populateAgentModelControls({
    agent,
    previousRun,
    modelSelectId: 'drawer-model',
    customInputId: 'drawer-model-custom',
    effortSelectId: 'drawer-effort',
    compact: true,
    preserveValue: false,
  });
}

function renderApproval(task) {
  renderRequest(task);
  renderQuestions(task);
  const banner = document.getElementById('drawer-approval-banner');
  const request = task.liveRun?.approval?.kind ? null : task.liveRun?.approval;
  const direct = Boolean(request);
  const external = !task.sourceDeleted && !task.source?.startsWith('agy') && task.liveRun?.status !== 'running' && awaitsApproval(task);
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

// The reply that the agent suggests at the end of its answer. It is never sent by itself.
function renderSuggestion(task, canPrompt) {
  const text = canPrompt && task.status !== 'running' && task.liveRun?.status !== 'running' ? task.nextMessage || '' : '';
  document.getElementById('drawer-suggestion').classList.toggle('hidden', !text);
  document.getElementById('suggestion-text').textContent = text;
}

function applySuggestion() {
  const text = document.getElementById('suggestion-text').textContent;
  const input = document.getElementById('drawer-prompt-input');
  if (!text || input.disabled) return;
  // Keep what is already written, and do not add the same message twice.
  const added = input.value === text || input.value.endsWith(`\n${text}`);
  if (!added) input.value = input.value.trim() ? `${input.value.trimEnd()}\n${text}` : text;
  keepDraft();
  input.focus();
}

// Every update comes by here. The same text is left alone, so what is selected or being read stays.
let shownSummary = null;
function renderSummary(text, pictures) {
  const html = text === '-' ? '-' : answerHtml(text, pictures); // no summary, and no list either
  if (shownSummary === html) return;
  shownSummary = html;
  document.getElementById('drawer-summary').innerHTML = html;
}

// The steps behind the count on the card. Hidden when the record does not tell all of them.
let shownSteps = '';
function renderSteps(task) {
  const steps = task.progress?.steps || [];
  document.getElementById('drawer-steps-section').classList.toggle('hidden', !steps.length);
  document.getElementById('drawer-steps-count').textContent = steps.length ? t('steps_count', task.progress) : '';
  const html = steps.map(({ title, status }) => {
    const now = status === 'active' && task.status === 'running' ? `<small>${t('step_active')}</small>` : '';
    const mark = status === 'done' ? `role="img" aria-label="${t('step_done')}">✓` : 'aria-hidden="true">';
    return `<li class="is-${escapeHtml(status)}"><span class="step-mark" ${mark}</span><span>${escapeHtml(title)}</span>${now}</li>`;
  }).join('');
  if (shownSteps === html) return;
  shownSteps = html;
  document.getElementById('drawer-steps').innerHTML = html;
}

// What the short text of a turn leaves out. The conversation window shows it.
function turnChips({ tables, pictures }) {
  const chips = [tables && `▦ ${t('turn_tables', { n: Number(tables) })}`, pictures && `🖼 ${t('turn_pictures', { n: Number(pictures) })}`].filter(Boolean);
  return chips.length ? `<div class="turn-chips">${chips.map((chip) => `<span class="turn-chip">${chip}</span>`).join('')}</div>` : '';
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
          ${turnChips(turn)}
        </div>
      `
      )
      .join('');
  timelineEl.scrollTop = timelineEl.scrollHeight;
}

let shownKept = false; // the card in the details only holds texts of a session without a record
let detailRequest = 0;
// Without its settings file the server gives no content out, so the list entry is all there is, as for any other task.
const hasDetail = (task) => Boolean(task?.scheduleRunId) && !state.settings.readOnly;

export function renderDrawerDynamic(task, detailed = false) {
  const generation = ++detailRequest; // an answer that is still on the way is older than this
  if (hasDetail(task) && !detailed) {
    api('/api/tasks/'+encodeURIComponent(task.id)+'/detail').then(full=>{
      if (generation===detailRequest && state.selectedTaskId===task.id) renderDrawerDynamic(full,true);
    }).catch(()=>{});
    if (document.getElementById('detail-drawer').dataset.detailId===task.id) return;
  }
  document.getElementById('detail-drawer').dataset.detailId=task.id;
  shownKept = Boolean(task.kept);
  const recovery = recoveryView(task);
  const panel = document.getElementById('drawer-recovery');
  panel.classList.toggle('hidden', !recovery && !task.recoveryDismissed);
  panel.innerHTML = recovery ? '<b>'+recovery.label+'</b><p>'+recovery.text+'</p>'+recovery.actions :
    task.recoveryDismissed ? t('recover_dismissed') : '';
  panel.onclick = e => {
    const button=e.target.closest('[data-recover]');
    if (button) recover(task, button.dataset.recover, refreshDrawer);
  };
  renderOtherDrafts();
  const st = getStatusMeta(task.status);
  document.getElementById('drawer-badges').innerHTML = `
    <span class="badge badge-${task.status}"><span class="status-dot dot-${task.status}"></span>${st.label}</span>
    <span class="badge badge-${escapeHtml(task.agent)}">${escapeHtml(agentLabel(task))}</span>
    ${task.liveRun?.status === 'running' && !task.liveRun.approval ? `<span class="badge badge-running">${t('badge_web_running')}</span>` : ''}
    ${task.archived ? `<span class="badge">${t('badge_archived')}</span>` : ''}
    ${task.sourceDeleted ? `<span class="badge badge-deleted">${t('source_deleted')}</span>` : ''}
    ${task.kept ? `<span class="badge badge-unsure">${t('badge_no_record')}</span>` : ''}
  `;
  document.getElementById('drawer-elapsed').textContent = formatElapsed(task.createdAt, task.updatedAt);
  document.getElementById('drawer-updated').textContent = formatRelativeTime(task.updatedAt);
  document.getElementById('drawer-tokens').innerHTML = task.tokensUsed
    ? escapeHtml(task.tokensUsed.toLocaleString()) + (task.tokensCached
      ? `<small>${t('tokens_cached', { pct: Math.round((task.tokensCached / task.tokensUsed) * 100) })}</small>` : '')
    : '-';
  renderSteps(task);
  renderSummary(agyText(task, task.fullSummary || task.summary || '-'), task.pictures);
  document.getElementById('drawer-logs').innerHTML = (task.logs || [])
    .map((line) => `<div>${escapeHtml(line)}</div>`)
    .join('');

  // Show "확인 완료" only when the task actually needs attention or is waiting
  const doneBtn = document.getElementById('btn-drawer-done');
  const needsAck = !task.kept && !task.archived && !task.recovery && (task.status === 'attention' || task.status === 'waiting');
  doneBtn.classList.toggle('hidden', !needsAck);

  const archiveBtn = document.getElementById('btn-drawer-archive');
  archiveBtn.disabled = Boolean(task.sourceDeleted);
  archiveBtn.textContent = task.archived ? t('btn_restore') : t('btn_archive');

  renderApproval(task);

  // Managed Worktree cleanup button
  document.getElementById('btn-remove-worktree').classList.toggle('hidden', !task.isManagedWorktree || task.source === 'agy-external' || Boolean(task.handed));

  renderTimeline(task);

  // Follow-up prompt UI
  const cli = state.adapters?.Gemini?.cli;
  const agy = task.source === 'agy';
  const external = task.source === 'agy-external';
  const canPrompt = !task.sourceDeleted && (task.agent === 'Codex' || task.agent === 'Claude' ||
    (agy && cli?.available && !task.handed && task.id.startsWith('agy:')));
  const formEl = document.getElementById('drawer-prompt-form');
  const unsupportedEl = document.getElementById('drawer-prompt-unsupported');
  const liveBox = document.getElementById('drawer-live-run');
  const liveStatus = document.getElementById('drawer-live-status');
  const stopBtn = document.getElementById('btn-stop-run');
  const promptInput = document.getElementById('drawer-prompt-input');

  formEl.classList.toggle('hidden', !canPrompt || Boolean(task.recoveryOnly));
  unsupportedEl.classList.toggle('hidden', canPrompt || Boolean(task.kept));
  renderSuggestion(task, canPrompt);
  renderQueue(task, canPrompt);
  renderPromptHint();
  renderPermissionNote();

  document.querySelector('#drawer-prompt-form .prompt-options-row').classList.toggle('hidden', agy);
  document.getElementById('btn-drawer-attach-image').classList.toggle('hidden', agy);
  if (agy) document.getElementById('drawer-model-custom').classList.add('hidden');
  promptInput.placeholder = t(sendMode() === 'queue' ? 'queue_placeholder' : agy ? 'agy_continue' : 'followup_placeholder');
  const terminal = document.getElementById('btn-open-resume');
  terminal.classList.toggle('hidden', task.recoveryOnly || external || (agy && !cli?.terminal));
  if (agy) {
    terminal.disabled = !!task.handed || !cli?.available || task.liveRun?.status === 'running';
  }
  terminal.disabled ||= Boolean(task.sourceDeleted);
  unsupportedEl.classList.toggle('external-box', Boolean(task.sourceDeleted));
  unsupportedEl.classList.toggle('muted', !task.sourceDeleted);
  if (task.sourceDeleted) {
    unsupportedEl.innerHTML = `<strong>${t('deleted_send')}</strong><div>${t('deleted_meta')}</div>`;
  } else if (agy && task.handed) {
    unsupportedEl.innerHTML = '<div class="agy-note">' + t('agy_handed') + '</div>' +
      t('agy_wait') + '<div class="agy-note"><button class="btn btn-ghost">' + t('agy_reclaim') + '</button></div>';
    unsupportedEl.querySelector('button').onclick = () => triggerQuickOpen('reclaim');
  } else {
    unsupportedEl.textContent = t(external ? 'agy_external' : agy ? cli?.reason || 'agy_missing' : 'gemini_followup_hint');
  }

  renderHandoffState(task);
  renderOpenBlock();
  renderSendBlock();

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

    promptInput.disabled = sendMode() === 'locked';
  } else {
    liveBox.classList.add('hidden');
    liveStatus.classList.add('hidden');
    stopBtn.classList.add('hidden');
    promptInput.disabled = false;
  }
  renderSendButton();
}

// Both ends of a hand-off are named, so the user sees which session knows about later changes.
function renderHandoffState(task) {
  const { from, to } = task.handoff || {};
  const run = task.liveRun?.status === 'running';
  const running = run || task.externalActive || (!task.sourceDeleted && task.status === 'running' && !task.statusOverride && !(task.sourceArchived && task.agent === 'Codex'));
  const reason = running ? 'handoff_running' : task.recoveryOnly ? 'recover_history' : task.cwd ? '' : 'handoff_no_cwd';
  document.getElementById('btn-open-handoff').disabled = Boolean(reason);
  const why = document.getElementById('drawer-handoff-why');
  why.classList.toggle('hidden', !reason);
  why.textContent = reason ? t(reason) : '';

  const rows = [from && ['handoff_note_from', from, 'handoff_view_source'], to && ['handoff_note_to', to, 'handoff_view_new']].filter(Boolean);
  const html = rows.map(([text, peer, link]) => `
    <div class="handoff-note">
      <span>${t(text, { agent: `<b>${escapeHtml(peer.agent)}</b>` })}</span>
      ${peer.listed ? `<button type="button" class="handoff-link" data-handoff-peer="${escapeHtml(peer.id)}">${t(link)}</button>` : ''}
    </div>`).join('');
  const el = document.getElementById('drawer-handoff');
  el.classList.toggle('hidden', !html);
  // Rewriting identical text would drop the keyboard focus from the link.
  if (el.handoffHtml !== html) el.innerHTML = el.handoffHtml = html;
}

// The other session works in the same folder: `peer` is { role, agent }.
function renderPeerHold(id, desc, peer) {
  document.getElementById(id).classList.toggle('hidden', !peer);
  if (!peer) return;
  const agent = peer.agent;
  for (const [part, text] of [['title', t(peer.role === 'from' ? 'handoff_busy_from' : 'handoff_busy_to', { agent })], ['desc', t(desc, { agent })]]) {
    const el = document.getElementById(`${id}-${part}`);
    if (el.textContent !== text) el.textContent = text;
  }
}

const peerOf = (taskId, err) => err.peer || state.tasks.find((task) => task.id === taskId)?.handoff?.busy || { role: 'to', agent: '' };

let openBlock = null; // { taskId, peer }: opening the terminal was held back

function setOpenBlock(block) {
  openBlock = block;
  renderOpenBlock();
}

function renderOpenBlock() {
  renderPeerHold('drawer-open-hold', 'handoff_busy_open', openBlock?.taskId === state.selectedTaskId ? openBlock?.peer : null);
}

export function renderResumeLabel(task) {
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

export async function loadDrawerGitSummary(taskId) {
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

export async function openDrawer(taskId) {
  const sequence=++openingTask;
  let task = state.tasks.find((t) => t.id === taskId);
  if (hasDetail(task)) {
    try {
      task=await api('/api/tasks/'+encodeURIComponent(taskId)+'/detail');
      if (sequence!==openingTask) return;
      // The settings may have become unreadable while this was on the way.
      if (!hasDetail(task)) task=state.tasks.find((t) => t.id === taskId);
    } catch (e) {showToast(e.message);return;}
  }
  if (!task) return;
  const isDifferentTask = state.selectedTaskId !== taskId;
  if (isDifferentTask) {
    keepDraft();
    carryDrafts();
    forgetArrived();
  }
  state.selectedTaskId = taskId;

  renderDrawerIdentity(task);
  closeTitleEdit();

  renderDrawerDynamic(task,true);
  loadDrawerGitSummary(taskId);

  if (isDifferentTask) {
    setSendBlock(null);
    setOpenBlock(null);
    state.drawerUsed = usedSettings(task);
    showUsualChoices(task);
    const draft = draftOf(taskId);
    const left = draft ? null : leftBox(taskId);
    shownBox = (draft ? boxes.get(entryOf(taskId)) : left?.box) || {};
    showDraft(task, draft || (left && restOf(left)));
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

  document.getElementById('drawer-backdrop').classList.remove('hidden');
  const drawerEl = document.getElementById('detail-drawer');
  drawerEl.classList.add('open');
  drawerEl.setAttribute('aria-hidden', 'false');
  // The texts are what such a card is opened for, and they come after everything else.
  if (isDifferentTask && cannotSend(task) && task.queue) document.getElementById('drawer-queue').scrollIntoView?.({ block: 'center' });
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
  keepDraft();
  state.selectedTaskId = null;
  openingTask++;
  detailRequest++;
  document.getElementById('detail-drawer').dataset.detailId='';
  document.getElementById('drawer-backdrop').classList.add('hidden');
  const drawerEl = document.getElementById('detail-drawer');
  drawerEl.classList.remove('open');
  drawerEl.setAttribute('aria-hidden', 'true');
}

// Each task waits for its own pause in typing, so moving to another task never drops a note.
const pendingNotes = new Map(); // taskId -> { taskId, note, timer }, kept until it is saved

// A new session got its real ID: what was typed under the temporary one goes along.
export function carryPendingNotes() {
  for (const { id, liveRun } of state.tasks) {
    const entry = liveRun?.temporaryId !== id && pendingNotes.get(liveRun?.temporaryId);
    if (!entry) continue;
    pendingNotes.delete(entry.taskId);
    entry.taskId = id;
    pendingNotes.set(id, entry);
  }
}

// Shows the latest server state in the open details, under the real ID once the session has one.
export function refreshDrawer() {
  carryDrafts();
  if (state.selectedTaskId) {
    const bound = state.tasks.find(t => t.liveRun?.temporaryId === state.selectedTaskId ||
      t.formerIds?.includes(state.selectedTaskId));
    if (bound && bound.id !== state.selectedTaskId) {
      state.selectedTaskId = bound.id;
      document.getElementById('drawer-status-select').value = bound.statusOverride || '';
      loadDrawerGitSummary(bound.id);
    }
    const current = state.tasks.find((t) => t.id === state.selectedTaskId);
    if (current) {
      if (shownKept && !current.kept) { // its record is back, and with it what the box needs
        state.selectedTaskId = null;
        openDrawer(current.id);
      } else {
        renderDrawerIdentity(current);
        renderDrawerDynamic(current);
      }
    } else if (shownKept) closeDrawer(); // its last text was deleted
  }
  returnDrafts();
}

async function triggerQuickOpen(target, { skipHandoffCheck = false } = {}) {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  setOpenBlock(null);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/open`, {
      method: 'POST',
      body: JSON.stringify({ target, ...(skipHandoffCheck && { skipHandoffCheck }) }),
    });
    showToast(serverText(res.message) || t('toast_opened'));
  } catch (err) {
    if (err.code === 'handoff_active') {
      if (state.selectedTaskId !== taskId) return;
      setOpenBlock({ taskId, peer: peerOf(taskId, err) });
      document.getElementById('btn-open-hold-cancel').focus();
      return;
    }
    showToast(t('toast_open_failed', { reason: err.message }));
  }
}

// Why the last send was held back: { taskId, code, peer, checkedAt, force, skipLockCheck, skipHandoffCheck }. The notice takes the
// place of the send button. checkedAt is set when a retry ended the same way, which would otherwise look
// like nothing happened. The last three are what the user already chose to send past.
function setSendBlock(block) {
  state.sendBlock = block;
  renderSendBlock();
}

function renderSendBlock() {
  // Written only when it changes: the notices are read out, and live updates would repeat them.
  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  const missing = missingFolderOf(state.selectedTaskId);
  document.getElementById('drawer-missing').classList.toggle('hidden', !missing);
  setText(document.getElementById('drawer-missing-path'), missing);
  // The other reasons no longer matter once the folder is gone.
  const { code = null, checkedAt } = !missing && state.sendBlock?.taskId === state.selectedTaskId ? state.sendBlock || {} : {};
  const sending = sendingOf(state.selectedTaskId);
  const checking = Boolean(sending) && !sending.skipLockCheck;
  const unchecked = code === 'codex_unchecked';
  document.getElementById('drawer-external').classList.toggle('hidden', code !== 'external_active');
  renderPeerHold('drawer-send-hold', 'handoff_busy_send', code === 'handoff_active' ? state.sendBlock.peer : null);
  document.getElementById('drawer-locked').classList.toggle('hidden', code !== 'codex_locked' && !unchecked);
  document.getElementById('btn-send-prompt').classList.toggle('hidden', Boolean(code || missing));
  const retry = document.getElementById('btn-locked-retry');
  const sendAnyway = document.getElementById('btn-unchecked-send');
  retry.disabled = sendAnyway.disabled = Boolean(sending);
  sendAnyway.classList.toggle('hidden', !unchecked);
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
// A new session may get its real ID while a message to it is on its way.
const sendingOf = (id) => sendingPrompts.get(id) || [...sendingPrompts].find(([from]) => taskOf(from)?.id === id)?.[1];

async function submitFollowUpPrompt({ force = false, skipLockCheck = false, skipHandoffCheck = false } = {}) {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const input = document.getElementById('drawer-prompt-input');
  const agy = state.tasks.find(item => item.id === state.selectedTaskId)?.source === 'agy';
  if (input.disabled || document.getElementById('drawer-prompt-form').classList.contains('hidden')) return;
  const prompt = input.value.trim();
  if (state.tasks.find(t => t.id === taskId)?.sourceDeleted) return;
  if (!prompt || sendingOf(taskId) || missingFolderOf(taskId)) return; // ⌘+Enter comes here too
  followShown(true); // another tab may have picked a stricter permission that is not shown here yet
  if (needsPermission()) return document.getElementById('drawer-permission-mode').focus();
  const queueing = sendMode() === 'queue';
  if (queueing && document.getElementById('btn-send-prompt').disabled) return showToast(t('queue_full_hint', { n: shownQueue.max }));

  const model = readModelControlValue('drawer-model', 'drawer-model-custom');
  const reasoningEffort = document.getElementById('drawer-effort')?.value || '';
  if (!agy && document.getElementById('drawer-model')?.value === '__custom__' && !model) {
    showToast(t('toast_need_model'));
    return;
  }

  const sendBtn = document.getElementById('btn-send-prompt');
  const pressed = document.activeElement?.closest('.external-box') ? document.activeElement : null;
  const list = state.drawerImages;
  const images = [...list];
  const idNow = () => taskOf(taskId)?.id ?? taskId;
  let duplicate = false;
  let failed = false; // after a success, the button waits for the live update that shows the run
  sendingPrompts.set(taskId, { skipLockCheck });
  saveDraft(taskId, readDraft(), { leaving: true });
  const { sendId, messageId, tries, leftWith, restore } = startSending(taskId);
  const ids = { sendId, ...(messageId !== sendId && { messageId }), ...(tries.length && { tries }) };
  noteBox(taskId, shownBox);
  sendBtn.disabled = true;
  sendBtn.textContent = t('btn_sending');
  renderSendBlock();
  renderOtherDrafts();

  try {
    const answer = await api(`/api/tasks/${encodeURIComponent(taskId)}/${queueing ? 'queue' : 'prompt'}`, {
      method: 'POST',
      body: JSON.stringify(agy ? { prompt, ...ids, ...(force && { force }), ...(skipHandoffCheck && { skipHandoffCheck }) } : {
        prompt,
        ...ids,
        ...(skipHandoffCheck && { skipHandoffCheck }),
        force,
        skipLockCheck,
        permissionMode: document.getElementById('drawer-permission-mode').value || 'default',
        model,
        reasoningEffort,
        images: images.map((img) => img.path),
      }),
    });
    // It had arrived from another tab or before a reload. Then an image that was added since did not.
    duplicate = Boolean(answer.duplicate);
    const arrived = [sendId, ...(answer.arrived || [])];
    const part = duplicate && answer.whole === false && leftWith(arrived);
    const gone = part || images.map(({ path }) => path);
    // The same list goes on, as an upload that is on its way adds to it. Its box may be closed, or open again with another list.
    const id = idNow();
    for (const shown of new Set([list, ...(state.selectedTaskId === id ? [state.drawerImages] : [])])) {
      shown.splice(0, Infinity, ...shown.filter(({ path }) => !gone.includes(path)));
    }
    if (state.selectedTaskId === id) {
      setSendBlock(null);
      // Keep what was typed or attached while it was being sent.
      if (input.value.trim() === prompt) {
        input.value = '';
        shownFrom = null;
      }
      renderImageChips('drawerImages', 'drawer-image-list');
      keepDraft();
    } else if (draftOf(id)?.text.trim() === prompt) { // an image that was added meanwhile waits for the next one
      const draft = draftOf(id);
      saveDraft(id, { ...draft, text: '', from: null, sending: null, images: draft.images.filter(({ path }) => !gone.includes(path)) });
    }
    forgetSent(id, part ? arrived : [sendId, messageId]); // another tab that sends it too may have stored it since
    showToast(t(answer.queued ?? queueing ? 'toast_queued' : 'toast_prompt_sent'));
  } catch (err) {
    // The prompt stays in the box, so cancelling loses nothing.
    const id = idNow();
    const selected = state.selectedTaskId === id;
    const held = selected && ['external_active', 'codex_locked', 'codex_unchecked', 'handoff_active'].includes(err.code);
    if (!held) showToast(t('toast_prompt_failed', { reason: err.message }));
    if (selected) {
      const again = err.code?.startsWith('codex_') && state.sendBlock?.code === err.code;
      // An earlier reason no longer applies.
      setSendBlock(held ? { taskId: id, code: err.code, checkedAt: again ? Date.now() : null, force, skipLockCheck, skipHandoffCheck,
        ...(err.code === 'handoff_active' && { peer: peerOf(id, err) }) } : null);
    }
    failed = selected;
    // Its text stays the same message: another tab may send it yet, or only the answer got lost. Sent again, the
    // server tells whether it had arrived. Its run may have been started by another tab, which forgot the text then.
    if (err.code === 'send_pending') restore();
  } finally {
    sendingPrompts.delete(taskId);
    if (failed || queueing || duplicate) renderSendButton();
    renderSendBlock();
    renderOtherDrafts();
    returnDrafts(); // it had to wait for the answer
    // Disabling or hiding the pressed button drops the keyboard focus, at once or a moment later. Unless the
    // user moved on, it goes back to that button or to the first choice of the notice that took its place.
    if (pressed && state.selectedTaskId === idNow() && [document.body, pressed].includes(document.activeElement)) {
      [pressed, ...document.querySelectorAll('.external-box button')].find((el) => !el.closest('.hidden'))?.focus();
    }
  }
}

// Connects the controls of the details. app.js calls it once.
export function initDrawer() {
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

  document.getElementById('btn-use-suggestion').addEventListener('click', applySuggestion);
  document.getElementById('btn-copy-suggestion').addEventListener('click', () => copyText(document.getElementById('suggestion-text').textContent));

  document.getElementById('drawer-prompt-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitFollowUpPrompt();
  });

  forgetReturned();
  for (const [id, saved] of Object.entries(returning())) if (saved?.id && (saved.item?.prompt || saved.item?.images?.length)) sendBack(saved.id, saved.item, id);
  // After the listeners of the controls themselves, which may change another one.
  for (const type of ['input', 'change']) document.getElementById('drawer-prompt-form').addEventListener(type, (e) => keepDraft({ picking: CHOICE_IN[e.target.id] }));
  whenImagesChange('drawerImages', keepDraft, keepImage);
  document.getElementById('btn-next-draft').addEventListener('click', showNextDraft);
  document.getElementById('drawer-permission-mode').addEventListener('change', () => {
    noteChoice('permissionMode');
    renderPromptHint();
    renderPermissionNote();
    renderSendButton();
  });
  document.getElementById('drawer-queue').addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (button) pressQueueButton(button);
  });
  document.getElementById('btn-external-cancel').addEventListener('click', () => setSendBlock(null));
  document.getElementById('btn-locked-close').addEventListener('click', () => setSendBlock(null));
  document.getElementById('btn-locked-retry').addEventListener('click', () => submitFollowUpPrompt());
  document.getElementById('btn-send-hold-cancel').addEventListener('click', () => setSendBlock(null));
  // Each goes past its own check and keeps the other choices, so the notices do not take turns.
  const sendPast = (choice) => submitFollowUpPrompt({ ...state.sendBlock, ...choice });
  document.getElementById('btn-external-send').addEventListener('click', () => sendPast({ force: true }));
  document.getElementById('btn-unchecked-send').addEventListener('click', () => sendPast({ skipLockCheck: true }));
  document.getElementById('btn-send-hold-send').addEventListener('click', () => sendPast({ skipHandoffCheck: true }));
  document.getElementById('btn-open-hold-cancel').addEventListener('click', () => {
    setOpenBlock(null);
    document.getElementById('btn-open-resume').focus();
  });
  document.getElementById('btn-open-hold-open').addEventListener('click', () => triggerQuickOpen('resume', { skipHandoffCheck: true }));
  document.getElementById('drawer-handoff').addEventListener('click', (e) => {
    const link = e.target.closest('[data-handoff-peer]');
    if (link) openDrawer(link.dataset.handoffPeer);
  });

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

  document.getElementById('drawer-model').addEventListener('change', (e) => {
    const customInput = document.getElementById('drawer-model-custom');
    const isCustom = e.target.value === '__custom__';
    customInput.classList.toggle('hidden', !isCustom);
    handleModelChange('drawer-model');
    if (isCustom) customInput.focus();
    noteChoice('model', 'reasoningEffort');
  });
  document.getElementById('drawer-model-custom').addEventListener('input', () => {
    renderModelNote('drawer-model');
    noteChoice('model');
  });
  document.getElementById('drawer-model-custom').addEventListener('change', () => {
    handleModelChange('drawer-model');
    noteChoice('model', 'reasoningEffort');
  });
  document.getElementById('drawer-effort').addEventListener('change', () => {
    renderModelNote('drawer-model');
    noteChoice('reasoningEffort');
  });

  bindImageInputHandlers({
    textareaId: 'drawer-prompt-input',
    buttonId: 'btn-drawer-attach-image',
    fileInputId: 'drawer-image-file',
    listKey: 'drawerImages',
    containerId: 'drawer-image-list',
  });
}
