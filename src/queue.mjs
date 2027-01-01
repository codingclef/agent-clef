// Follow-ups that wait until the run in progress has ended. They are kept with their task in store.json,
// so a restart loses none. Nothing here sends: the server does, one at a time.
import crypto from 'node:crypto';
import { listPictures } from './pictures.mjs';
import { loadStore, mutateStore, sentIn, withSent } from './store.mjs';

export const MAX_QUEUED = 5;
const SHOWN_CHARS = 500;

const refuse = (message, code) => Object.assign(new Error(message), { statusCode: 409, code });
const waiting = ({ now, ...item }) => item; // `now` marks a message on its way to the run in progress
const usable = (item) => typeof item?.id === 'string' && typeof item.prompt === 'string';
const unsaved = new Map(); // taskId -> { held, error }: holds that could not be written yet
const inFlight = new Map(); // taskId -> ID of the message that is on its way to the CLI
const outcomes = new Map(); // message ID -> { taskId, delivered }, until that is written
const returned = new Set(); // attempts to put a message back that succeeded: their answer may get lost
let leftoversHeld = false;

/**
 * Entries that cannot be used are neither shown nor sent, but a write keeps them. `sending` is the message
 * of the run in progress until the CLI has it: whatever ends the run or the server before that loses nothing.
 */
function readQueue(meta) {
  const { items, held = null, error = '', sending } = meta?.queue || {};
  // Another server on the same folder may have taken a message on its way for one left behind.
  const all = (Array.isArray(items) ? items : []).filter((item) => !outcomes.get(item?.id)?.delivered)
    .map((item) => (item?.now && outcomes.has(item.id) ? waiting(item) : item));
  const queue = { items: all.filter(usable), unusable: all.filter((item) => !usable(item)), held, error, sending: usable(sending) ? sending : null };
  if (queue.sending && outcomes.has(sending.id)) {
    if (!outcomes.get(sending.id).delivered) queue.items.unshift(sending);
    queue.sending = null;
  }
  return queue;
}

/** The messages that wait according to `meta`, the stored data of a task. */
export const waitingIn = (meta) => readQueue(meta).items;

function writeQueue(store, taskId, { unusable, sending, ...queue }) {
  const { queue: before, ...meta } = store.taskMeta[taskId] || {};
  if (!queue.items.length) Object.assign(queue, { held: null, error: '' }); // the next message starts a new queue
  const items = [...queue.items, ...unusable];
  if (items.length || sending) store.taskMeta[taskId] = { ...meta, queue: { ...queue, items, ...(sending && { sending }) } };
  else if (before) store.taskMeta[taskId] = meta;
}

/**
 * After a restart nobody saw how the last run ended, so what was waiting is held. Every other function here
 * needs this done first: when the store could not be written at the start, it is tried again.
 */
export function holdLeftovers() {
  if (leftoversHeld) return;
  const waits = ({ items, held, sending }) => sending || (items.length && !held) || items.some((item) => item.now);
  if (Object.values(loadStore().taskMeta).some((meta) => waits(readQueue(meta)))) {
    mutateStore((store) => {
      for (const [taskId, meta] of Object.entries(store.taskMeta)) {
        const queue = readQueue(meta);
        if (!waits(queue)) continue;
        queue.items = queue.items.map(waiting);
        if (queue.sending) queue.items.unshift(queue.sending);
        writeQueue(store, taskId, { ...queue, sending: null, held: queue.held || 'restart' });
      }
    });
  }
  leftoversHeld = true;
}

function change(taskId, edit) {
  holdLeftovers();
  const result = mutateStore((store) => {
    const meta = store.taskMeta[taskId];
    const queue = readQueue(meta);
    const hold = unsaved.get(taskId);
    if (queue.items.length && (!queue.held || hold?.held === 'unsure')) Object.assign(queue, hold);
    const answer = edit(queue, store);
    writeQueue(store, taskId, queue);
    return answer;
  });
  unsaved.delete(taskId);
  for (const [id, outcome] of outcomes) if (outcome.taskId === taskId) outcomes.delete(id);
  return result;
}

/** Writes what could not be written before. Without it, a restart would offer a message that was sent. */
export function writePending() {
  holdLeftovers();
  for (const taskId of new Set([...unsaved.keys(), ...[...outcomes.values()].map((outcome) => outcome.taskId)])) change(taskId, () => {});
}

/** The waiting messages of a task: { items, held, error }. `held` names why nothing is sent by itself. */
export function queueOf(taskId) {
  holdLeftovers();
  const queue = readQueue(loadStore().taskMeta[taskId]);
  return queue.held ? queue : { ...queue, ...unsaved.get(taskId) };
}

export function addToQueue(taskId, message) {
  return change(taskId, (queue, store) => {
    if (queue.items.length >= MAX_QUEUED) throw refuse('대기열이 가득 찼습니다. 보내거나 삭제한 뒤 추가해 주세요.', 'queue_full');
    queue.items.push({ id: crypto.randomBytes(6).toString('hex'), at: Date.now(), ...message });
    for (const sent of [message.sendId, message.messageId].filter(Boolean)) store.taskMeta[taskId] = { ...store.taskMeta[taskId], sent: withSent(store.taskMeta[taskId], sent) };
  });
}

/** Removes one message and returns it, so it can be edited: from then on it is not one that arrived. It fails for one that was just sent. */
export function removeFromQueue(taskId, itemId) {
  return change(taskId, (queue) => {
    const at = queue.items.findIndex((item) => item.id === itemId && !item.now);
    if (at < 0) throw refuse('이미 전송했거나 삭제한 메시지입니다.', 'queue_gone');
    const [{ sendId, messageId, ...item }] = queue.items.splice(at, 1);
    return item;
  });
}

/**
 * Puts back a message that was taken out to be edited, in its old place and even into a full queue. It then
 * waits for the user, also when messages can be sent again. `open` says that the page has a text box for it
 * instead. The same attempt again changes nothing, whatever became of the message since. Two tabs can have the
 * same message with different texts: both are kept.
 */
export function returnToQueue(taskId, { attempt, id, at, prompt, images, permissionMode, model, reasoningEffort, agent, sendId, messageId, sentImages, tries }, open, formerIds = []) {
  if (returned.has(attempt)) return;
  const pictures = (Array.isArray(images) ? images : []).filter((image) => typeof image === 'string');
  // `at` is when it was written and keeps its place. `came` tells it from what the user put away before.
  const message = { id, at: Number(at) || 0, came: Date.now(), prompt, images: pictures, permissionMode, model, reasoningEffort };
  if (!usable(message) || !id || (!prompt.trim() && !pictures.length)) throw Object.assign(new Error('전송할 프롬프트를 입력해 주세요.'), { statusCode: 400 });
  // The ID of a session that never got its real one does not tell whose it was.
  if (taskId.startsWith('new:') && ['Codex', 'Claude', 'Gemini'].includes(agent)) message.agent = agent;
  change(taskId, (queue, store) => {
    // It did arrive, only the page never heard. Without `sentImages` the ID is one that an edited message still had.
    const arrived = (sent) => sent && [taskId, ...formerIds].some((former) => sentIn(store.taskMeta[former]).includes(sent));
    if (Array.isArray(sentImages) && (arrived(sendId) || arrived(messageId))) {
      // It may have left several times, each time with other images.
      const sent = [...sentImages, ...(Array.isArray(tries) ? tries : []).filter((one) => arrived(one?.id) && Array.isArray(one.images)).flatMap((one) => one.images)];
      const left = arrived(messageId) ? [] : pictures.filter((image) => !sent.includes(image));
      if (!left.length) return;
      Object.assign(message, { prompt: '', images: left }); // these were added after it had left
      if (open) throw Object.assign(refuse('대기열이 바뀌었습니다.', 'queue_open_sent'), { sent }); // only these go back to the box
    }
    const all = [queue.sending, ...queue.items].filter(Boolean);
    const content = (item) => JSON.stringify([Number(item.at) || 0, item.prompt, item.images || []]);
    const same = all.find((item) => content(item) === content(message));
    if (same) {
      same.came = message.came;
      return;
    }
    if (all.some((item) => item.id === id)) message.id = crypto.randomBytes(6).toString('hex');
    if (open) throw refuse('대기열이 바뀌었습니다.', 'queue_open');
    const next = queue.items.findIndex((item) => item.at > message.at);
    queue.items.splice(next < 0 ? queue.items.length : next, 0, message);
    queue.held ||= 'restart';
  });
  if (attempt) returned.add(attempt);
}

/**
 * Takes the first message right before it is sent, and only if it is still the one that was checked.
 * settleSending has to follow.
 */
export function takeFirst(taskId, itemId) {
  change(taskId, (queue) => {
    if (queue.held || queue.items[0]?.id !== itemId) throw refuse('대기열이 바뀌었습니다.', 'queue_changed');
    queue.sending = queue.items.shift();
  });
  inFlight.set(taskId, itemId);
}

/** The message on its way was delivered, or goes back to the front. This counts even when it throws. */
export function settleSending(taskId, delivered) {
  if (!inFlight.has(taskId)) return;
  outcomes.set(inFlight.get(taskId), { taskId, delivered });
  inFlight.delete(taskId);
  change(taskId, () => {});
}

/** Marks a waiting message as on its way to the run in progress and returns it. settleNow has to follow. */
export function takeNow(taskId, itemId) {
  return change(taskId, (queue) => {
    const item = queue.items.find((entry) => entry.id === itemId && !entry.now);
    if (!item) throw refuse('이미 전송했거나 삭제한 메시지입니다.', 'queue_gone');
    if (queue.held) throw refuse('대기열이 바뀌었습니다.', 'queue_changed');
    const message = { ...item };
    item.now = true;
    return message;
  });
}

/** The run in progress took the message, or it waits again in its place. This counts even when it throws. */
export function settleNow(taskId, itemId, delivered) {
  outcomes.set(itemId, { taskId, delivered });
  change(taskId, () => {});
}

/**
 * Keeps the messages from being sent until the user releases them. An earlier reason stays, except that a
 * message that may have been read ('unsure') has to be told in any case.
 * It holds even when this throws because the store could not be written.
 */
export function holdQueue(taskId, held, error = '') {
  const unsure = held === 'unsure';
  if (unsure || !unsaved.has(taskId)) unsaved.set(taskId, { held, error });
  const { items, held: saved } = readQueue(loadStore().taskMeta[taskId]);
  if (items.length && (!saved || (unsure && saved !== held))) change(taskId, () => {});
  else unsaved.delete(taskId);
}

/**
 * Returns the reason that no longer holds. `seen` is what the user decided on, { held, first, ended }: a page
 * that is behind must not release a hold after a later run, which may have asked something it has not shown yet.
 */
export function releaseQueue(taskId, seen, ended) {
  const { items: [first], held } = queueOf(taskId);
  if (first?.id !== seen.first || (seen.ended ?? null) !== ended || (held || 'restart') !== seen.held) throw refuse('대기열이 바뀌었습니다.', 'queue_changed');
  if (held) change(taskId, (queue) => { Object.assign(queue, { held: null, error: '' }); });
  return held;
}

/**
 * What the page shows. `active` says that a run whose end sends the next message is under way, `ended` tells
 * one run from the next. `full` keeps long messages whole and lists their pictures, for a card where they can only be copied.
 */
export function queueView(taskId, meta, active, ended, full = false) {
  const queue = readQueue(meta);
  const { items } = queue;
  const { held, error } = queue.held ? queue : unsaved.get(taskId) || queue;
  if (!items.length) return null;
  return {
    held: held || (active ? null : 'restart'), ended, error: error || '', max: MAX_QUEUED,
    items: items.map(({ id, prompt, images, permissionMode, now, sendId }) => ({
      id, permissionMode, now, sendId, prompt: !full && prompt.length > SHOWN_CHARS ? `${prompt.slice(0, SHOWN_CHARS)}…` : prompt, images: images?.length || 0,
      ...(full && images?.length && { pictures: listPictures('', '', images.map((path) => ({ path }))) }),
    })),
  };
}
