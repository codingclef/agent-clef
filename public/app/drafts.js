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
const open = new Map();
let changed = () => {};

const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const taskIn = (key) => key.slice(key.indexOf('/', PREFIX.length) + 1);
const content = ({ text, images, choices, from, agent }) => JSON.stringify({ text, choices, from, agent,
  images: images.map(({ path, name }) => ({ path, name })) }); // a preview can be megabytes

function storedKeys() {
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((key) => key?.startsWith(PREFIX));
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
  return Boolean(mine) && read(mine.key) !== mine.stored;
}

/** The same text as another tab left it, or nothing if it is gone. */
export function followDraft(taskId) {
  const { key } = open.get(taskId);
  const raw = read(key);
  const draft = parse(raw);
  if (draft) open.set(taskId, { key, raw, stored: raw, draft });
  else open.delete(taskId);
  return draft || undefined;
}

/** The text for a task: the one of this page, otherwise what a page before it or another tab left. */
export function draftOf(taskId) {
  if (open.has(taskId) && !changedElsewhere(taskId)) return open.get(taskId).draft;
  open.delete(taskId);
  const [next] = storedKeys().filter((key) => taskIn(key) === taskId).map((key) => ({ key, raw: read(key) }))
    .map(({ key, raw }) => ({ key, raw, stored: raw, draft: parse(raw) })).filter(({ draft }) => draft)
    .sort((a, b) => (b.draft.tab === tab) - (a.draft.tab === tab) || b.draft.at - a.draft.at);
  if (next) open.set(taskId, next);
  return next?.draft;
}

/** Keeps the text of a task. An empty one removes the entry. */
export function saveDraft(taskId, draft) {
  let mine = open.get(taskId);
  if (!draft.text.trim() && !draft.images.length) return dropDraft(taskId);
  draft.agent ??= mine?.draft.agent; // its card may be gone by now
  if (mine && mine.raw === mine.stored && content(parse(mine.raw)) === content(draft)) {
    mine.draft = Object.assign(draft, { at: mine.draft.at });
    return;
  }
  const first = !hasDraft(taskId);
  // Changed elsewhere since: that text keeps its entry, and this one gets another.
  if (!mine || changedElsewhere(taskId)) mine = { key: `${PREFIX}${random()}/${taskId}`, stored: null };
  draft.at = Date.now();
  Object.assign(mine, { draft, raw: JSON.stringify({ ...JSON.parse(content(draft)), at: draft.at, tab }) });
  try {
    localStorage.setItem(mine.key, mine.raw);
    mine.stored = mine.raw;
  } catch { /* full or blocked: this page still has it */ }
  open.set(taskId, mine);
  if (first) changed();
}

/** Forgets the text that this page has for a task: it was sent, moved or cleared. */
export function dropDraft(taskId) {
  const mine = open.get(taskId);
  if (!mine) return;
  if (!changedElsewhere(taskId)) try { localStorage.removeItem(mine.key); } catch { /* blocked */ }
  open.delete(taskId);
  if (!hasDraft(taskId)) changed();
}

/** Saves what changed without the box, such as by an upload that ended after the details were closed. */
export function saveOpenDrafts() {
  for (const [taskId, { draft }] of [...open]) if (!changedElsewhere(taskId)) saveDraft(taskId, draft);
}

/** Every task that has a text. */
export const draftTasks = () => new Set([...storedKeys().map(taskIn),
  ...[...open].filter(([, mine]) => mine.raw !== mine.stored).map(([taskId]) => taskId)]);
const hasDraft = (taskId) => draftTasks().has(taskId);

/** Hands over every text of a task, one by one, and forgets it. `id` is the same in every tab. */
export function takeDrafts(taskId, take) {
  const taken = new Set();
  for (let draft = draftOf(taskId); draft; draft = draftOf(taskId)) {
    const { key } = open.get(taskId);
    if (taken.has(key)) return; // storage does not let go of it
    taken.add(key);
    take(draft, key.slice(PREFIX.length).split('/')[0]);
    dropDraft(taskId);
  }
}

/** The session goes on under another ID, and its texts with it. */
export function renameDrafts(from, to) {
  const mine = open.get(from);
  for (const key of storedKeys().filter((key) => taskIn(key) === from)) {
    const next = key.slice(0, -from.length) + to;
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

/** `onChange` runs when a task gets its first text or loses its last one, `onOther` when another tab changed one. */
export function watchDrafts(onChange, onOther) {
  changed = onChange;
  window.addEventListener('storage', (e) => {
    if (e.key !== null && !e.key.startsWith(PREFIX)) return;
    onOther();
    onChange();
  });
}
