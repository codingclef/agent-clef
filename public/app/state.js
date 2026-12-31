export const EPIC_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#f43f5e', '#a855f7', '#ec4899'];

export const state = {
  lang: localStorage.getItem('agentclef_lang') || 'ko',
  tasks: [],
  epics: [],
  knownRepos: [],
  schedules: false,
  drawerUsed: {}, // set when the details open, so live updates do not change the choices
  adapters: {},
  system: null,
  setup: null,
  setupBannerDismissed: sessionStorage.getItem('agentclef_setup_dismissed') === '1',
  settings: { notifyMacOS: true },
  prs: { enabled: false, items: [] },
  view: localStorage.getItem('agentclef_view') || 'status',
  agentFilter: 'all',
  statusFilter: null,
  search: '',
  selectedTaskId: null,
  selectedEpicColor: EPIC_COLORS[0],
  newTaskAgent: 'Codex',
  handoffAgent: 'Codex',
  drawerImages: [],
  newTaskImages: [],
};

// The only place that takes over what the server sent.
export function applySnapshot(snap) {
  state.schedules = !!snap.schedules;
  state.tasks = snap.tasks || [];
  state.epics = snap.epics || [];
  state.knownRepos = snap.knownRepos || [];
  state.adapters = snap.adapters || {};
  state.system = snap.system || null;
  state.setup = snap.setup || null;
  state.settings = snap.settings || { notifyMacOS: true };
  state.prs = snap.prs || { enabled: false, items: [] };
}

export function childState(task) {
  if (task.status !== 'attention') return task.status;
  return ['decision', 'blocked', 'unreadable'].includes(task.actionType) ? task.actionType : 'review';
}

// A running CLI is blocked on this answer, so the card must not offer to clear it.
export function awaitsApproval(task) {
  return Boolean(task.liveRun?.approval) ||
    (task.status === 'attention' && Boolean(task.actionHighlight?.startsWith('실행 승인 대기 중')));
}

/** The questions to show read-only: asked in an app or a terminal, where they also have to be answered. */
export function openQuestions(task) {
  const run = task.liveRun;
  if (task.archived || task.status === 'done' || run?.status === 'running') return [];
  // What our own run asked has its own form, and nobody can answer it any more once that run has ended. The task
  // itself may be newer than the question: the run can fail, or write its record, without answering it.
  const own = (at) => run && at >= run.startedAt && at <= run.endedAt + 1000;
  return (task.questions || []).filter((q) => !own(q.askedAt || task.updatedAt));
}

// Group only within the current archive partition. A missing parent must never
// hide a selectable task, and the original task stays intact for the drawer.
// With `byEpic`, a child that was given another Epic starts its own group there.
function groupFamilies(tasks, { byEpic = false } = {}) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const roots = new Map();
  for (const task of tasks) {
    let root = task;
    const seen = new Set([root.id]);
    while (byId.has(root.parentId)) {
      const parent = byId.get(root.parentId);
      if (parent.agent !== task.agent || seen.has(parent.id)) { root = task; break; }
      if (byEpic && root.epicId !== parent.epicId && state.epics.some(epic => epic.id === root.epicId)) break;
      seen.add(parent.id);
      root = parent;
    }
    if (!roots.has(root.id)) roots.set(root.id, { ...root, children: [] });
    const family = roots.get(root.id);
    if (root !== task) family.children.push({ ...task, selectable: true, depth: seen.size - 1 });
    const pending = (task.workers || []).map(worker => ({ worker, depth: seen.size }));
    while (pending.length) {
      const { worker, depth } = pending.shift();
      family.children.push({ ...worker, parentId: worker.parentId || task.id, depth });
      for (const nested of worker.workers || []) pending.push({ worker: nested, depth: depth + 1 });
    }
  }
  for (const family of roots.values()) {
    const rank = child => ({ decision: 0, blocked: 1, unreadable: 2, running: 3, review: 4 }[childState(child)] ?? 5);
    // Keep descendants beside their immediate parent. Promote the whole
    // branch when one of its descendants needs a decision.
    const groups = new Map();
    for (const child of family.children) {
      if (!groups.has(child.parentId)) groups.set(child.parentId, []);
      groups.get(child.parentId).push(child);
    }
    function branches(id) {
      return (groups.get(id) || []).map(child => {
        const nested = child.id ? branches(child.id) : [];
        return { rank: Math.min(rank(child), nested[0]?.rank ?? 5),
          rows: [child, ...nested.flatMap(branch => branch.rows)] };
      }).sort((a, b) => a.rank - b.rank);
    }
    family.children = branches(family.id).flatMap(branch => branch.rows);
    const members = [family, ...family.children];
    family.groupStatus = ['attention', 'running', 'waiting'].find(status => members.some(m => m.status === status)) || family.status;
    family.priority = members.some(m => childState(m) === 'blocked') ? 0 : members.some(m => childState(m) === 'decision') ? 1 : 2;
  }
  return [...roots.values()];
}

export function getActiveTasks(options) {
  return groupFamilies(state.tasks.filter((t) => !t.archived), options);
}

export function getArchivedTasks() {
  return groupFamilies(state.tasks.filter((t) => t.archived));
}

export function filterTasks(list) {
  const q = state.search.trim().toLowerCase();
  return list.filter((t) => {
    if (state.agentFilter !== 'all' && t.agent !== state.agentFilter) return false;
    if (state.view !== 'archive' && state.statusFilter && t.groupStatus !== state.statusFilter) return false;
    if (q) {
      const hay = [t, ...t.children].map(m => [m.title, m.repo, m.branch, m.summary, m.note, m.lastUserPrompt, m.actionHighlight].join(' ')).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
