// What is written in the box of a task and not sent yet. It is kept in this browser, so a reload loses nothing.
// Every text has an entry of its own. A page only overwrites an entry that is still as it last saw it, so two
// tabs that write to the same task at once keep both texts.
const PREFIX = 'agentclef_draft/'; // agentclef_draft/<entry>/<task ID>
const random = () => Math.random().toString(36).slice(2, 12);

// A reload shows the text of the same tab first.
let tab = random();
try {
  tab = sessionStorage.getItem('agentclef_tab') || tab;
  sessionStorage.setItem('agentclef_tab', tab);
} catch { /* storage is blocked */ }

// Task ID -> { key, draft, raw, stored }: the entry this page uses for a task. `raw` is the text of this page
// and `stored` what it last wrote or read. They differ only while storage is full or blocked.
// Only a text that was shown or written here is in it: an empty box says nothing about one it never had.
const open = new Map();
export const STRICTEST_FIRST = ['readonly', 'default', 'auto', 'workspace_auto'];
const unsaved = (mine) => mine.raw !== mine.stored;
const moving = new Set(); // entries on their way to the queue that storage has no other note of
let changed = () => {};
let tookOver = () => {};

const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const taskIn = (key) => key.slice(key.indexOf('/', PREFIX.length) + 1);
const paths = (images) => images.map(({ path }) => path);
const sameText = (a, b) => a.text.trim() === b.text.trim(); // it is sent without what surrounds it
const sameMessage = (a, b) => sameText(a, b) && String(paths(a.images)) === String(paths(b.images));
// Every stored text has the ID of the message it is, until its words or images change. Each tab sends it under that
// ID, and the server takes one ID only once. An entry without one, from an older version, is told by when it was saved.
const entryIn = (key) => key.slice(PREFIX.length).split('/')[0];
const messageOf = (key, draft) => draft.message || `${entryIn(key)}_${draft.at}`;
const newMessage = () => random() + Date.now().toString(36);
const content = ({ text, images, choices, picked, from, agent, sending, sentImages }) => JSON.stringify({ text, choices, picked, from, agent, sending, sentImages,
  images: images.map(({ path, name }) => ({ path, name })) }); // a preview can be megabytes

// Each time a text leaves with other images than before, it goes out under another ID. The list names them all, as the
// one that arrives may be any of them. The first one is `sending` with `sentImages`. Version 0.18.6 only kept the last, `again`.
const triesOf = ({ tries = [], again }) => [...tries, ...(again ? [again] : [])];
/** The images that left with a message, by the IDs that are known to have arrived. */
const leftWith = ({ sentImages, images, ...draft }, arrived) => [...(sentImages || paths(images)),
  ...triesOf(draft).filter(({ id }) => arrived.includes(id)).flatMap((one) => one.images)];

// Task ID -> { mine, sendId, raw }: a text on its way, as it was stored last. The entry may be gone when it has to come back.
const away = new Map();
function noteAway(key, raw) {
  for (const way of away.values()) if (entryIn(way.mine.key) === entryIn(key) && raw && parse(raw)?.sending === way.sendId) way.raw = raw;
}

function storedKeys() {
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((key) => key?.startsWith(PREFIX) && !moving.has(key));
  } catch {
    return [];
  }
}

/** The stored entry, or null for one that is damaged. That one stays where it is. */
function parse(raw) {
  try {
    const entry = JSON.parse(raw);
    return typeof entry.text === 'string' && Array.isArray(entry.images) ? entry : null;
  } catch {
    return null;
  }
}

/** Has another tab changed, sent or moved the text that this page has for a task? */
export function changedElsewhere(taskId) {
  const mine = open.get(taskId);
  if (!mine) return false;
  if (mine.stored !== null && read(mine.key) === null) {
    // Another tab may have learned the real ID of the session first: the same entry goes on under it.
    const entry = mine.key.slice(0, mine.key.indexOf('/', PREFIX.length) + 1);
    mine.key = storedKeys().find((key) => key.startsWith(entry)) || mine.key;
  }
  return read(mine.key) !== mine.stored;
}

/** The same text as another tab left it, or nothing if it is gone. Null: this page has one that is saved nowhere else. */
export function followDraft(taskId) {
  if (unsaved(open.get(taskId))) return null;
  const { key } = open.get(taskId);
  const raw = read(key);
  const draft = parse(raw);
  noteAway(key, raw);
  if (draft) open.set(taskId, { key, raw, stored: raw, draft });
  else open.delete(taskId);
  return draft || undefined;
}

function find(taskId) {
  const mine = open.get(taskId);
  if (mine && (!changedElsewhere(taskId) || unsaved(mine))) return mine;
  return storedKeys().filter((key) => taskIn(key) === taskId).map((key) => ({ key, raw: read(key) }))
    .map(({ key, raw }) => ({ key, raw, stored: raw, draft: parse(raw) })).filter(({ draft }) => draft)
    .sort((a, b) => (b.draft.tab === tab) - (a.draft.tab === tab) || b.draft.at - a.draft.at)[0];
}

/** The text that this page itself has for a task, not one that another tab wrote. */
export function ownDraft(taskId) {
  const mine = open.get(taskId);
  return mine && (unsaved(mine) || !changedElsewhere(taskId) ? mine.draft : followDraft(taskId));
}

/** Whose session a text was written for. It only looks: the text does not become one of this page. */
export const agentOf = (taskId) => find(taskId)?.draft.agent;

/** The text to show for a task: the one of this page, otherwise what a page before it or another tab left. */
export function draftOf(taskId) {
  const next = find(taskId);
  if (next) noteAway(next.key, next.raw);
  if (next) open.set(taskId, next);
  else open.delete(taskId);
  return next?.draft;
}

const entriesOf = (taskId) => storedKeys().filter((key) => taskIn(key) === taskId && parse(read(key))).sort();

/** How many texts of a task are kept next to the one of this page. */
export const otherDrafts = (taskId) => entriesOf(taskId).filter((key) => key !== open.get(taskId)?.key).length;

/** Names the entry that this page has open for a task. It stays the same when the session gets another ID. */
export const entryOf = (taskId) => open.has(taskId) ? entryIn(open.get(taskId).key) : undefined;

/**
 * Notes that the text of this page is on its way, and returns what it is sent as. One that left before, from another
 * tab or before a reload, goes on under the same `sendId`. `messageId` tells it with the images it has by now from
 * what left then. `tries` are the IDs under which it left in between, and `leftWith` tells the images of those that arrived.
 */
export function startSending(taskId) {
  const { key, raw, draft } = open.get(taskId);
  const written = parse(raw);
  const messageId = messageOf(key, written);
  const sendId = written.sending || messageId;
  // Another tab may have noted the same a moment ago, with choices of its own.
  if (parse(read(key))?.sending !== sendId) saveDraft(taskId, { ...draft, sending: sendId }, { leaving: true });
  const mine = open.get(taskId);
  let stored = read(mine.key);
  const entry = parse(unsaved(mine) ? mine.raw : stored);
  if (messageId !== sendId && entry?.sending === sendId && messageOf(mine.key, entry) === messageId && !triesOf(entry).some(({ id }) => id === messageId)) {
    // It goes out again with other images than at first, so these are on their way too.
    const next = JSON.stringify({ ...entry, again: undefined, tries: [...triesOf(entry), { id: messageId, images: paths(entry.images) }] });
    if (unsaved(mine)) mine.raw = next; // storage is full: this page still knows it
    else try {
      localStorage.setItem(mine.key, next);
      if (mine.stored === stored) mine.raw = mine.stored = next;
      stored = next;
    } catch { /* full or blocked */ }
  }
  const way = { mine, sendId, raw: stored };
  away.set(taskId, way);
  /** Puts the text back if another tab has forgotten it, although nothing says yet that it arrived. */
  const restore = () => {
    if (way.raw === null) return;
    const same = (key) => entryIn(key) === entryIn(mine.key); // it may be there under the real ID of the session
    let key = storedKeys().find(same) || mine.key;
    const back = parse(way.raw);
    if (read(key) !== null) {
      const rest = parse(read(key)); // only images that were added since may be left of it
      if (!rest || rest.text.trim() || !rest.images.length) return;
      if (back.choices && rest.choices) takeChoices(back, rest, null, [], true); // a stricter permission that was picked for it since stays
      if (!paths(rest.images).every((path) => paths(back.images).includes(path))) key = `${PREFIX}${random()}/${taskIn(key)}`;
    }
    // This page may have it in another entry by now.
    if ([...open.values()].some((other) => !same(other.key) && parse(unsaved(other) ? other.raw : read(other.key))?.sending === sendId)) return;
    try { localStorage.setItem(key, JSON.stringify(back)); } catch { /* full or blocked */ }
    changed();
  };
  return { sendId, messageId, tries: triesOf(written).map(({ id }) => id).filter((id) => id !== messageId), leftWith: (arrived) => leftWith(written, arrived), restore };
}

/** Is the text of this page in no storage yet? Only its box has it then, so no other one may take its place. */
export const onlyHere = (taskId) => open.has(taskId) && unsaved(open.get(taskId));

/** Goes on with the next text of a task. The one that this page had stays where it is stored. */
export function nextDraft(taskId) {
  const keys = entriesOf(taskId);
  const key = keys[(keys.indexOf(open.get(taskId)?.key) + 1) % keys.length];
  if (!key || onlyHere(taskId)) return undefined;
  const raw = read(key);
  open.set(taskId, { key, raw, stored: raw, draft: parse(raw) });
  return open.get(taskId).draft;
}

const stricter = (a, b) => STRICTEST_FIRST.find((mode) => [a, b].includes(mode));
const MODEL = ['model', 'reasoningEffort']; // reasoning goes with its model
/** Has another tab changed this choice since this page last saw the text? */
const isNew = (name, there, seen) => there.choices[name] !== seen?.choices?.[name] || there.from?.[name] !== seen?.from?.[name];

/**
 * Takes over the choices that another tab made for the same text since this page last saw it, unless one is being made
 * here right now: the last choice counts, be it stricter or wider. Where the user has not seen that one, because the
 * text is on its way out or has other words by now, only a stricter permission is taken.
 */
function takeChoices(draft, there, seen, picking, strictly) {
  const all = !strictly && sameMessage(there, draft);
  const take = (names, choices, from) => {
    const picked = ({ picked, choices: of }) => picked || Object.keys(of);
    draft.picked = [...picked(draft).filter((name) => !names.includes(name)), ...picked(there).filter((name) => names.includes(name))];
    draft.choices = { ...draft.choices, ...choices };
    if (draft.from) draft.from = { ...draft.from, ...from };
  };
  let took = false;
  const theirs = there.choices.permissionMode;
  if (STRICTEST_FIRST.includes(theirs) && !picking.includes('permissionMode') && isNew('permissionMode', there, seen)) {
    const { permissionMode: own } = draft.choices;
    const begun = there.from?.permissionMode ?? theirs;
    // One that is still to be chosen here stays open.
    const mode = all ? theirs : own && stricter(own, theirs);
    const from = all ? begun : stricter(draft.from?.permissionMode, begun);
    if (mode !== own || (draft.from && from !== draft.from.permissionMode)) {
      take(mode === own ? [] : ['permissionMode'], { permissionMode: mode }, { permissionMode: from });
      took = true;
    }
  }
  if (all && !MODEL.some((name) => picking.includes(name)) && MODEL.some((name) => isNew(name, there, seen))) {
    const of = (entry) => Object.fromEntries(MODEL.map((name) => [name, entry[name]]));
    take(MODEL, of(there.choices), of(there.from || there.choices));
    took = true;
  }
  return took;
}

/** Is it still the same message in storage, so that another tab only made choices for it, or sent it? */
const isSame = (mine, there, draft) => !unsaved(mine) && sameMessage(there, draft)
  && messageOf(mine.key, there) === messageOf(mine.key, parse(mine.raw)) && Boolean(there.sending || !parse(mine.raw).sending);

/**
 * Gives `draft`, the text in the box, the choices that another tab made for it, and tells whether there were any. It
 * stores nothing, or two tabs would answer each other for ever. `leaving`: it is about to be sent.
 */
export function followChoices(taskId, draft, leaving = false) {
  const mine = open.get(taskId);
  const raw = changedElsewhere(taskId) && read(mine.key);
  const there = raw && parse(raw);
  if (!there?.choices || draft.agent === 'Gemini') return false;
  if (leaving || !isSame(mine, there, draft)) return takeChoices(draft, there, parse(mine.stored), [], true);
  mine.raw = mine.stored = raw;
  noteAway(mine.key, raw);
  const { choices, picked = Object.keys(choices), from, sending, sentImages, at } = there;
  Object.assign(mine.draft, { choices, picked, from, sending, sentImages, at });
  Object.assign(draft, { choices, picked, from });
  return true;
}

/**
 * Keeps the text of a task. An empty one removes the entry. `picking` names the choices that the user makes right now,
 * and `leaving` says that the text is about to be sent.
 */
export function saveDraft(taskId, draft, { picking = [], leaving = false } = {}) {
  let mine = open.get(taskId);
  if (!draft.text.trim() && !draft.images.length) return dropDraft(taskId);
  draft.agent ??= mine?.draft.agent; // its card may be gone by now
  const there = mine && changedElsewhere(taskId) ? parse(read(mine.key)) : null;
  const seen = mine && parse(mine.stored);
  const chosen = there?.choices && draft.choices && draft.agent !== 'Gemini'; // the Antigravity CLI has no choices
  if (chosen && takeChoices(draft, there, seen, picking, leaving || unsaved(mine))) tookOver(taskId, draft);
  // What is sent is what this page shows. Another choice that it has not shown yet stays too, with an entry of its own.
  const apart = Boolean(chosen && leaving) && ['permissionMode', ...MODEL].some((name) => isNew(name, there, seen) && there.choices[name] !== draft.choices[name]);
  // Another tab only made choices for this very message, or sent it: this page goes on with that entry.
  if (there && !apart && isSame(mine, there, draft)) mine.raw = mine.stored = read(mine.key);
  // The same text is still the one on its way, whatever box it is read from. Null says that it is none.
  // An image that was added since did not leave with it, so what did is written down too. Compared with what is
  // stored: the images of the box and of its text are the same list.
  const before = mine && parse(mine.raw);
  const message = before && sameMessage(before, draft) ? messageOf(mine.key, before) : newMessage();
  // A text that is gone from storage, or changed there, may have been sent by another tab a moment ago.
  const sent = before && (before.sending || (!unsaved(mine) && changedElsewhere(taskId) && message !== messageOf(mine.key, before) && messageOf(mine.key, before)));
  const left = sent && ((before.sending && before.sentImages) || paths(before.images));
  if (draft.sending === undefined && left && sameText(before, draft) && left.every((path) => paths(draft.images).includes(path))) draft.sending = sent;
  draft.sending ||= undefined;
  draft.sentImages = draft.sending && (draft.sending === sent ? left : paths(draft.images));
  // One that leaves is stored again if another tab has forgotten or changed it: nothing says yet that it arrived.
  // So is one for which the user makes a choice here meanwhile, be it the same as before.
  const again = mine && (leaving || picking.length) && changedElsewhere(taskId);
  if (mine && !again && !unsaved(mine) && content(before) === content(draft)) {
    mine.draft = Object.assign(draft, { at: before.at });
    return;
  }
  const first = !hasDraft(taskId);
  // Another tab saw first that the message arrived, and left the same rest, or wrote the same anew. That one is on its
  // way too if this one is, and the last choice counts for both.
  const now = mine && !apart && !unsaved(mine) && changedElsewhere(taskId) && parse(read(mine.key));
  const plain = (entry) => content({ ...entry, choices: 0, picked: 0, ...(!now.sending && { sending: 0, sentImages: 0 }) });
  if (now && plain(now) === plain(draft)) mine.raw = mine.stored = read(mine.key);
  // Changed elsewhere since: that text keeps its entry, and this one gets another.
  // That one may be this very message, also if it got images since that do not leave now.
  const twin = there && (leaving || draft.sending) && !there.sending && sameText(there, draft)
    && paths(draft.images).every((path) => paths(there.images).includes(path)) && mine.key;
  if (!mine || changedElsewhere(taskId)) mine = { key: `${PREFIX}${random()}/${taskId}`, stored: null };
  draft.at = Date.now();
  Object.assign(mine, { draft, raw: JSON.stringify({ ...JSON.parse(content(draft)), message, tries: draft.sending && draft.sending === before?.sending ? triesOf(before) : undefined, at: draft.at, tab }) });
  try {
    localStorage.setItem(mine.key, mine.raw);
    mine.stored = mine.raw;
    noteAway(mine.key, mine.raw);
  } catch { /* full or blocked: this page still has it */ }
  if (twin && twin !== mine.key) try { // so it is on its way too
    localStorage.setItem(twin, JSON.stringify({ ...there, sending: draft.sending || message, sentImages: draft.sentImages || paths(draft.images),
      again: undefined, tries: draft.sending && [...triesOf(before), { id: message, images: paths(draft.images) }] }));
  } catch { /* full or blocked */ }
  open.set(taskId, mine);
  if (first) changed();
}

/**
 * Keeps a text next to the one the task has already, and returns the name of its entry. Nothing if storage has no
 * room for it. An entry of that name that is there already only gets the images, as many as one message takes.
 */
export function addDraft(taskId, draft, entry = random()) {
  const key = `${PREFIX}${entry}/${taskId}`;
  const there = parse(read(key));
  const images = [...(there?.images || []), ...draft.images];
  if (there && images.length > 4) return addDraft(taskId, draft);
  try {
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(content({ ...draft, ...there, images })), at: Date.now(), tab }));
  } catch {
    return undefined;
  }
  changed();
  return entry;
}

/** Forgets the text that this page has for a task: it was sent, moved or cleared. */
export function dropDraft(taskId) {
  const mine = open.get(taskId);
  if (!mine) return;
  if (!changedElsewhere(taskId)) try { localStorage.removeItem(mine.key); } catch { /* blocked */ }
  open.delete(taskId);
  if (!hasDraft(taskId)) changed();
}

/** Tries again to store what this page could not store before. */
function saveOpenDrafts() {
  for (const [taskId, mine] of [...open]) if (!changedElsewhere(taskId) || unsaved(mine)) saveDraft(taskId, mine.draft);
}

/**
 * Forgets a message that arrived, in whatever tab it was sent, but not what was added since. The session shows it
 * when a reload or an error hid the answer.
 */
export function forgetSent(taskId, arrived) {
  const had = hasDraft(taskId);
  for (const key of storedKeys().filter((key) => taskIn(key) === taskId)) {
    const draft = parse(read(key));
    if (!draft) continue;
    const whole = arrived.includes(messageOf(key, draft));
    if (!whole && !(draft.sending && arrived.includes(draft.sending))) continue;
    const sent = leftWith(draft, arrived);
    const images = whole ? [] : draft.images.filter(({ path }) => !sent.includes(path));
    try {
      if (images.length) localStorage.setItem(key, JSON.stringify({ ...draft, text: '', from: null, images, sending: undefined, sentImages: undefined, tries: undefined, again: undefined, message: newMessage() }));
      else localStorage.removeItem(key);
    } catch { /* blocked */ }
  }
  if (had && !hasDraft(taskId)) changed();
}

/** Every task that has a text. One that cannot be read does not count: nothing could show it. */
export const draftTasks = () => new Set([...storedKeys().filter((key) => parse(read(key))).map(taskIn),
  ...[...open].filter(([, mine]) => unsaved(mine)).map(([taskId]) => taskId)]);
const hasDraft = (taskId) => draftTasks().has(taskId);

/**
 * Hands over every text of a task, one by one, and forgets it. `id` is the same in every tab. `take` returns a
 * promise if a reload would lose what it took: then the entry stays until that is done.
 */
export function takeDrafts(taskId, take) {
  const taken = new Set();
  for (let draft = draftOf(taskId); draft; draft = draftOf(taskId)) {
    const { key, raw, stored } = open.get(taskId);
    if (taken.has(key + raw)) return; // storage does not let go of it
    taken.add(key + raw);
    const done = take({ ...draft, message: messageOf(key, parse(raw)), tries: triesOf(parse(raw)) }, entryIn(key));
    if (done && stored !== null && read(key) === stored) {
      moving.add(key);
      done.then(() => {
        moving.delete(key);
        if (read(key) === stored) try { localStorage.removeItem(key); } catch { /* blocked */ }
        saveOpenDrafts(); // it may be back in the box, and there is room for it now
      });
      open.delete(taskId);
      changed();
    } else dropDraft(taskId);
  }
}

/** The tasks whose text this page has, wherever it is stored by now. */
export const openTasks = () => [...open.keys()];

/** The session goes on under another ID, and its texts with it. */
export function renameDrafts(from, to) {
  const mine = open.get(from);
  for (const key of storedKeys().filter((key) => taskIn(key) === from)) {
    let next = key.slice(0, -from.length) + to;
    if (read(next) !== null && read(next) !== read(key)) next = `${PREFIX}${random()}/${to}`; // never in the place of another text
    try {
      localStorage.setItem(next, read(key));
      localStorage.removeItem(key);
    } catch {
      continue;
    }
    if (mine?.key === key) mine.key = next;
  }
  if (!mine || open.has(to)) return;
  open.delete(from);
  open.set(to, mine);
}

/**
 * `onChange` runs when a task gets its first text or loses its last one, `onOther` when another tab changed one, and
 * `onChoices` when the text of this page got choices that another tab made, so that they are shown too.
 */
export function watchDrafts(onChange, onOther, onChoices) {
  changed = onChange;
  tookOver = onChoices;
  window.addEventListener('storage', (e) => {
    if (e.key !== null && !e.key.startsWith(PREFIX)) return;
    if (e.newValue) noteAway(e.key, e.newValue);
    onOther();
    onChange();
  });
}
