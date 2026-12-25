const STATUS_META = {
  attention: { label: '내 차례', order: 0, title: '내 차례 — 확인 · 결정 필요', desc: '에이전트가 응답을 마쳤거나 내 확인을 기다립니다.' },
  blocked:   { label: '막힘',    order: 1, title: '막힘 / 오류', desc: '오류나 중단이 감지된 세션입니다.' },
  running:   { label: '진행 중', order: 2, title: '진행 중', desc: '현재 활발하게 작업 중인 세션입니다.' },
  done:      { label: '완료',    order: 3, title: '최근 완료', desc: '작업이 끝났거나 마무리된 세션입니다.' },
};

const EPIC_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#f43f5e', '#a855f7', '#ec4899'];

const state = {
  tasks: [],
  epics: [],
  knownRepos: [],
  adapters: {},
  system: null,
  setup: null,
  setupBannerDismissed: sessionStorage.getItem('agentclef_setup_dismissed') === '1',
  settings: { notifyMacOS: true },
  view: localStorage.getItem('agentclef_view') || 'status',
  agentFilter: 'all',
  statusFilter: null,
  search: '',
  selectedTaskId: null,
  selectedEpicColor: EPIC_COLORS[0],
  newTaskAgent: 'Codex',
  drawerImages: [],
  newTaskImages: [],
};

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('파일 읽기 실패'));
    reader.readAsDataURL(file);
  });
}

function renderImageChips(listKey, containerId) {
  const el = document.getElementById(containerId);
  const items = state[listKey] || [];
  el.classList.toggle('hidden', items.length === 0);
  el.innerHTML = items
    .map(
      (img, idx) => `
      <div class="image-chip">
        <img class="image-chip-thumb" src="${escapeHtml(img.previewUrl)}" alt="${escapeHtml(img.name)}" />
        <span class="image-chip-name" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}</span>
        <button type="button" class="image-chip-remove" data-img-list="${listKey}" data-img-idx="${idx}" title="첨부 제거">×</button>
      </div>
    `
    )
    .join('');

  el.querySelectorAll('.image-chip-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.imgIdx);
      state[listKey].splice(idx, 1);
      renderImageChips(listKey, containerId);
    });
  });
}

async function attachImageFiles(files, listKey, containerId) {
  const imageFiles = [...(files || [])].filter((f) => f && f.type && f.type.startsWith('image/'));
  if (imageFiles.length === 0) return;

  for (const file of imageFiles) {
    if (state[listKey].length >= 4) {
      showToast('이미지는 최대 4장까지 첨부할 수 있습니다.');
      break;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const uploaded = await api('/api/uploads', {
        method: 'POST',
        body: JSON.stringify({
          name: file.name || `screenshot-${Date.now()}.png`,
          dataUrl,
        }),
      });
      state[listKey].push({
        name: uploaded.name,
        path: uploaded.path,
        previewUrl: dataUrl,
      });
      renderImageChips(listKey, containerId);
    } catch (err) {
      showToast(`이미지 첨부 실패: ${err.message}`);
    }
  }
}

function bindImageInputHandlers({ textareaId, buttonId, fileInputId, listKey, containerId }) {
  const textarea = document.getElementById(textareaId);
  const button = document.getElementById(buttonId);
  const fileInput = document.getElementById(fileInputId);

  button.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    await attachImageFiles(fileInput.files, listKey, containerId);
    fileInput.value = '';
  });

  textarea.addEventListener('paste', async (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (imageFiles.length > 0) {
      e.preventDefault();
      await attachImageFiles(imageFiles, listKey, containerId);
    }
  });

  textarea.addEventListener('dragover', (e) => {
    e.preventDefault();
    textarea.classList.add('drag-over');
  });
  textarea.addEventListener('dragleave', () => textarea.classList.remove('drag-over'));
  textarea.addEventListener('drop', async (e) => {
    e.preventDefault();
    textarea.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) {
      await attachImageFiles(e.dataTransfer.files, listKey, containerId);
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatRelativeTime(tsMs) {
  if (!tsMs) return '-';
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 30) return '방금 전';
  if (diffSec < 60) return `${diffSec}초 전`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}분 전`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}시간 전`;
  return `${Math.floor(hr / 24)}일 전`;
}

function formatElapsed(startMs, endMs) {
  if (!startMs || !endMs || endMs < startMs) return '-';
  const sec = Math.floor((endMs - startMs) / 1000);
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 ${sec % 60}초`;
  const hr = Math.floor(min / 60);
  return `${hr}시간 ${min % 60}분`;
}

function showToast(msg, { undo } = {}) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = undo ? 'toast toast-with-action' : 'toast';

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
    undoBtn.textContent = '되돌리기';
    undoBtn.addEventListener('click', async () => {
      undoBtn.disabled = true;
      dismiss();
      try {
        await undo();
        showToast('변경사항을 되돌렸습니다.');
      } catch (err) {
        showToast(`되돌리기 실패: ${err.message}`);
      }
    });
    el.appendChild(undoBtn);
  }

  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', startTimer);

  container.appendChild(el);
  startTimer();
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function getActiveTasks() {
  return state.tasks.filter((t) => !t.archived);
}

function getArchivedTasks() {
  return state.tasks.filter((t) => t.archived);
}

function filterTasks(list) {
  const q = state.search.trim().toLowerCase();
  return list.filter((t) => {
    if (state.agentFilter !== 'all' && t.agent !== state.agentFilter) return false;
    if (state.view !== 'archive' && state.statusFilter && t.status !== state.statusFilter) return false;
    if (q) {
      const hay = `${t.title} ${t.repo} ${t.branch} ${t.summary} ${t.note || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateHeaderAndKpis() {
  const active = getActiveTasks();
  const archived = getArchivedTasks();

  const counts = { attention: 0, running: 0, blocked: 0, done: 0 };
  active.forEach((t) => {
    if (counts[t.status] !== undefined) counts[t.status]++;
  });

  document.getElementById('kpi-attention').textContent = counts.attention;
  document.getElementById('kpi-running').textContent = counts.running;
  document.getElementById('kpi-blocked').textContent = counts.blocked;
  document.getElementById('kpi-done').textContent = counts.done;
  document.getElementById('archive-count').textContent = archived.length;

  // Browser tab badge
  const alertCount = counts.attention + counts.blocked;
  document.title = alertCount > 0 ? `(${alertCount}) AgentClef` : 'AgentClef';

  // Adapter status pills
  const pillsEl = document.getElementById('adapter-pills');
  pillsEl.innerHTML = Object.entries(state.adapters || {})
    .map(([name, info]) => {
      const cls = info.available ? 'adapter-pill' : 'adapter-pill off';
      const label = info.available ? `${name} ${info.count}` : `${name} 미설치`;
      return `<span class="${cls}" title="${escapeHtml(info.source || '')}">${label}</span>`;
    })
    .join('');

  // Local PC CPU / RAM pill
  const sysEl = document.getElementById('system-pill');
  if (state.system) {
    const { cpuPct, memPct, memUsedGb, memTotalGb, load1m } = state.system;
    sysEl.textContent = `CPU ${cpuPct}% · RAM ${memUsedGb}/${memTotalGb}GB (${memPct}%)`;
    sysEl.title = `1분 평균 로드: ${load1m} · 메모리 사용률 ${memPct}%`;
    sysEl.classList.remove('hidden', 'is-warn', 'is-high');
    if (cpuPct >= 85 || memPct >= 88) {
      sysEl.classList.add('is-high');
    } else if (cpuPct >= 65 || memPct >= 75) {
      sysEl.classList.add('is-warn');
    }
  } else {
    sysEl.classList.add('hidden');
  }

  // Notify button label
  const notifyBtn = document.getElementById('btn-toggle-notify');
  notifyBtn.textContent = state.settings?.notifyMacOS ? '알림 ON' : '알림 OFF';

  // View tabs active state
  document.querySelectorAll('.view-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });

  // KPI active highlight
  document.querySelectorAll('.kpi-card').forEach((card) => {
    card.classList.toggle('active', state.statusFilter === card.dataset.status);
  });

  // Agent filter chips
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.agent === state.agentFilter);
  });

  // Setup banner (auto-detect missing global rules on a new MacBook)
  const setupBanner = document.getElementById('setup-banner');
  const missingAgents = state.setup?.missing || [];
  if (missingAgents.length > 0 && !state.setupBannerDismissed) {
    document.getElementById('setup-banner-text').textContent =
      `💡 이 맥북의 ${missingAgents.join(' · ')} 글로벌 규칙에 AgentClef 상태 태그가 아직 등록되지 않았습니다.`;
    setupBanner.classList.remove('hidden');
  } else {
    setupBanner.classList.add('hidden');
  }

  // Filter banner
  const banner = document.getElementById('filter-banner');
  const activeFilters = [];
  if (state.statusFilter) activeFilters.push(`상태: ${STATUS_META[state.statusFilter].label}`);
  if (state.agentFilter !== 'all') activeFilters.push(`에이전트: ${state.agentFilter}`);
  if (state.search.trim()) activeFilters.push(`검색: "${state.search.trim()}"`);

  if (activeFilters.length > 0) {
    document.getElementById('filter-banner-text').textContent = `적용된 필터 — ${activeFilters.join(' · ')}`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function renderTaskCard(task, { showRepo = true } = {}) {
  const st = STATUS_META[task.status] || STATUS_META.done;
  const epic = state.epics.find((e) => e.id === task.epicId);
  const prLinks = Array.isArray(task.prLinks) ? task.prLinks : [];

  // Action sub-badge for attention tasks
  let actionBadgeHtml = '';
  if (task.status === 'attention') {
    if (task.actionType === 'decision') {
      actionBadgeHtml = `<span class="badge badge-decision">💬 답변 · 결정 필요</span>`;
    } else {
      actionBadgeHtml = `<span class="badge badge-review">✅ 결과 확인</span>`;
    }
  }

  // Status-specific at-a-glance callout
  let calloutLabel = '요약';
  let calloutVariant = 'done';
  let calloutText = task.actionHighlight || task.summary || '-';

  if (task.status === 'attention') {
    if (task.actionType === 'decision') {
      calloutLabel = '필요한 액션';
      calloutVariant = 'decision';
    } else {
      calloutLabel = '완료 보고';
      calloutVariant = 'review';
    }
  } else if (task.status === 'running') {
    calloutLabel = '현재 작업';
    calloutVariant = 'running';
  } else if (task.status === 'blocked') {
    calloutLabel = '중단 / 오류';
    calloutVariant = 'blocked';
  } else {
    calloutLabel = '완료 결과';
    calloutVariant = 'done';
  }

  // Progress bar (if structured steps exist from update_steps / update_plan / TodoWrite)
  let progressHtml = '';
  if (task.progress && task.progress.total > 0) {
    const pct = Math.min(100, Math.round((task.progress.done / task.progress.total) * 100));
    const stepText = `${task.progress.done}/${task.progress.total} 단계`;
    progressHtml = `
      <div class="card-progress">
        <div class="progress-track"><div class="progress-fill is-${calloutVariant}" style="width:${pct}%"></div></div>
        <span class="mono progress-label">${stepText}</span>
      </div>
    `;
  }

  const prChipsHtml = prLinks
    .map(
      (pr) =>
        `<a class="pr-chip mono" href="${escapeHtml(pr.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escapeHtml(pr.label)} ↗</a>`
    )
    .join('');

  const showRecentPrompt =
    task.lastUserPrompt &&
    task.lastUserPrompt.length > 4 &&
    !task.title.startsWith(task.lastUserPrompt.slice(0, 18));

  const quickAckHtml =
    task.status === 'attention' && !task.archived
      ? `<button type="button" class="btn btn-ack" data-ack-id="${escapeHtml(task.id)}" title="확인 완료 처리 (새 활동 시 자동 재활성화)">✓ 확인</button>`
      : '';

  return `
    <article class="task-card is-${task.status} ${task.actionType === 'decision' ? 'is-decision' : ''}" data-task-id="${escapeHtml(task.id)}">
      <div style="display:flex;flex-direction:column;gap:8px;min-width:0;">
        <div class="card-top">
          <div class="badge-row">
            <span class="badge badge-${task.status}">
              <span class="status-dot dot-${task.status}"></span>
              ${st.label}
            </span>
            ${actionBadgeHtml}
            <span class="badge badge-${escapeHtml(task.agent)}">${escapeHtml(task.agent)}</span>
            ${task.liveRun?.status === 'running' ? `<span class="badge badge-running">⚡ 웹 실행 중</span>` : ''}
            ${epic ? `<span class="epic-pill"><span class="status-dot" style="background:${escapeHtml(epic.color)}"></span>${escapeHtml(epic.name)}</span>` : ''}
          </div>
          <span class="mono muted" style="font-size:11px;flex-shrink:0;">${formatRelativeTime(task.updatedAt)}</span>
        </div>

        <h3 class="card-title">${escapeHtml(task.title)}</h3>

        <div class="card-repo mono">
          ${showRepo ? `<span class="repo-tag">${escapeHtml(task.repo)}</span><span>/</span>` : ''}
          <span class="truncate">${escapeHtml(task.branch)}</span>
          ${prChipsHtml}
        </div>

        <div class="card-callout is-${calloutVariant}">
          <div class="callout-header">
            <span class="callout-label">${calloutLabel}</span>
            ${progressHtml}
          </div>
          <p class="callout-text">${escapeHtml(calloutText)}</p>
        </div>
      </div>

      <div class="card-footer">
        <span class="truncate" style="flex:1;min-width:0;">
          ${showRecentPrompt
            ? `<span class="muted">최근 지시:</span> ${escapeHtml(task.lastUserPrompt)}`
            : `<span class="mono">소요 ${formatElapsed(task.createdAt, task.updatedAt)}</span>`}
        </span>
        ${quickAckHtml}
      </div>
    </article>
  `;
}

function renderBoard() {
  updateHeaderAndKpis();
  const root = document.getElementById('board-root');

  if (state.view === 'archive') {
    const items = filterTasks(getArchivedTasks());
    if (items.length === 0) {
      root.innerHTML = `<div class="empty-state">아카이브된 Task가 없습니다.</div>`;
      return;
    }
    root.innerHTML = `
      <div class="section-group">
        <div class="section-header">
          <div class="section-title-wrap">
            <h2 class="section-title">완료 · 아카이브된 Task</h2>
            <span class="count-badge">${items.length}</span>
          </div>
          <span class="muted" style="font-size:12px;">카드를 클릭해 상세 로그를 보거나 보드로 복원할 수 있습니다.</span>
        </div>
        <div class="card-grid">${items.map((t) => renderTaskCard(t)).join('')}</div>
      </div>
    `;
    bindCardClicks();
    return;
  }

  const items = filterTasks(getActiveTasks());
  if (items.length === 0) {
    root.innerHTML = `
      <div class="empty-state">
        표시할 활성 Task가 없습니다.<br/>
        <span style="font-size:12px;">Codex · Claude · Antigravity에서 작업을 시작하면 자동으로 감지됩니다.</span>
      </div>
    `;
    return;
  }

  if (state.view === 'status') {
    const order = ['attention', 'blocked', 'running', 'done'];
    root.innerHTML = order
      .map((key) => {
        const groupItems = items.filter((t) => t.status === key);
        if (groupItems.length === 0) return '';
        if (key === 'attention') {
          groupItems.sort((a, b) => {
            const aPri = a.actionType === 'decision' ? 0 : 1;
            const bPri = b.actionType === 'decision' ? 0 : 1;
            if (aPri !== bPri) return aPri - bPri;
            return (b.updatedAt || 0) - (a.updatedAt || 0);
          });
        }
        const meta = STATUS_META[key];
        const gridClass = key === 'attention' || key === 'blocked' ? 'card-grid wide' : 'card-grid';
        return `
          <div class="section-group">
            <div class="section-header">
              <div class="section-title-wrap">
                <span class="status-dot dot-${key}"></span>
                <h2 class="section-title">${meta.title}</h2>
                <span class="count-badge">${groupItems.length}</span>
              </div>
              <span class="muted" style="font-size:12px;">${meta.desc}</span>
            </div>
            <div class="${gridClass}">${groupItems.map((t) => renderTaskCard(t)).join('')}</div>
          </div>
        `;
      })
      .join('');
  } else if (state.view === 'repo') {
    const repoNames = [...new Set(items.map((t) => t.repo))];
    root.innerHTML = repoNames
      .map((repo) => {
        const groupItems = items
          .filter((t) => t.repo === repo)
          .sort((a, b) => STATUS_META[a.status].order - STATUS_META[b.status].order);
        const needCount = groupItems.filter((t) => t.status === 'attention' || t.status === 'blocked').length;
        return `
          <div class="section-group group-box">
            <div class="section-header">
              <div class="section-title-wrap">
                <h2 class="section-title mono">${escapeHtml(repo)}</h2>
                <span class="count-badge">${groupItems.length}개 세션</span>
              </div>
              ${needCount > 0 ? `<span style="font-size:12px;color:var(--attention);font-weight:600;">확인 필요 ${needCount}건</span>` : `<span class="muted" style="font-size:12px;">정상</span>`}
            </div>
            <div class="card-grid">${groupItems.map((t) => renderTaskCard(t, { showRepo: false })).join('')}</div>
          </div>
        `;
      })
      .join('');
  } else if (state.view === 'epic') {
    const sections = state.epics.map((epic) => {
      const groupItems = items
        .filter((t) => t.epicId === epic.id)
        .sort((a, b) => STATUS_META[a.status].order - STATUS_META[b.status].order);
      return `
        <div class="section-group group-box">
          <div class="section-header">
            <div class="section-title-wrap">
              <span class="status-dot" style="background:${escapeHtml(epic.color)};width:10px;height:10px;"></span>
              <h2 class="section-title">${escapeHtml(epic.name)}</h2>
              <span class="count-badge">${groupItems.length}</span>
              ${epic.description ? `<span class="muted" style="font-size:12px;">— ${escapeHtml(epic.description)}</span>` : ''}
            </div>
            <button class="btn btn-ghost btn-delete-epic" data-epic-id="${escapeHtml(epic.id)}">Epic 삭제</button>
          </div>
          ${groupItems.length > 0
            ? `<div class="card-grid">${groupItems.map((t) => renderTaskCard(t)).join('')}</div>`
            : `<div class="muted" style="font-size:12px;padding:10px 4px;">아직 배정된 Task가 없습니다. Task 카드를 클릭해 이 Epic으로 지정해보세요.</div>`
          }
        </div>
      `;
    });

    const unassigned = items.filter((t) => !t.epicId || !state.epics.some((e) => e.id === t.epicId));
    sections.push(`
      <div class="section-group group-box">
        <div class="section-header">
          <div class="section-title-wrap">
            <h2 class="section-title">미분류 Task</h2>
            <span class="count-badge">${unassigned.length}</span>
          </div>
          <span class="muted" style="font-size:12px;">카드를 클릭해 원하는 Epic에 묶을 수 있습니다.</span>
        </div>
        <div class="card-grid">${unassigned.map((t) => renderTaskCard(t)).join('')}</div>
      </div>
    `);

    root.innerHTML = sections.join('');

    root.querySelectorAll('.btn-delete-epic').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm('이 Epic 그룹을 삭제할까요? (Task 자체는 삭제되지 않고 미분류로 이동합니다)')) return;
        await api(`/api/epics/${encodeURIComponent(btn.dataset.epicId)}`, { method: 'DELETE' });
        showToast('Epic을 삭제했습니다.');
      });
    });
  }

  bindCardClicks();
}

function bindCardClicks() {
  document.querySelectorAll('.task-card').forEach((el) => {
    el.addEventListener('click', () => openDrawer(el.dataset.taskId));
  });
  document.querySelectorAll('.btn-ack').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const taskId = btn.dataset.ackId;
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return;
      const prev = {
        acknowledgedAt: task.acknowledgedAt ?? null,
        statusOverride: task.statusOverride ?? null,
      };
      btn.disabled = true;
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          acknowledgedAt: task.updatedAt || Date.now(),
          statusOverride: null,
        }),
      });
      showToast('확인 완료 처리했습니다.', {
        undo: () =>
          api(`/api/tasks/${encodeURIComponent(taskId)}`, {
            method: 'PATCH',
            body: JSON.stringify(prev),
          }),
      });
    });
  });
}

function renderDrawerDynamic(task) {
  const st = STATUS_META[task.status] || STATUS_META.done;
  document.getElementById('drawer-badges').innerHTML = `
    <span class="badge badge-${task.status}"><span class="status-dot dot-${task.status}"></span>${st.label}</span>
    <span class="badge badge-${escapeHtml(task.agent)}">${escapeHtml(task.agent)}</span>
    ${task.liveRun?.status === 'running' ? `<span class="badge badge-running">⚡ 웹 실행 중</span>` : ''}
    ${task.archived ? `<span class="badge">아카이브됨</span>` : ''}
  `;
  document.getElementById('drawer-elapsed').textContent = formatElapsed(task.createdAt, task.updatedAt);
  document.getElementById('drawer-updated').textContent = formatRelativeTime(task.updatedAt);
  document.getElementById('drawer-tokens').textContent = task.tokensUsed ? task.tokensUsed.toLocaleString() : '-';
  document.getElementById('drawer-summary').textContent = task.fullSummary || task.summary || '-';
  document.getElementById('drawer-logs').innerHTML = (task.logs || [])
    .map((line) => `<div>${escapeHtml(line)}</div>`)
    .join('');

  // Show "확인 완료" only when the task actually needs attention or is blocked
  const doneBtn = document.getElementById('btn-drawer-done');
  const needsAck = !task.archived && (task.status === 'attention' || task.status === 'blocked');
  doneBtn.classList.toggle('hidden', !needsAck);

  const archiveBtn = document.getElementById('btn-drawer-archive');
  archiveBtn.textContent = task.archived ? '보드로 복원' : '아카이브';

  // Approval waiting banner
  const approvalBanner = document.getElementById('drawer-approval-banner');
  const isApprovalWait =
    task.status === 'attention' &&
    typeof task.actionHighlight === 'string' &&
    task.actionHighlight.startsWith('실행 승인 대기 중');
  approvalBanner.classList.toggle('hidden', !isApprovalWait);
  if (isApprovalWait) {
    document.getElementById('drawer-approval-detail').textContent = task.actionHighlight;
    document.getElementById('btn-approval-jump').textContent =
      task.agent === 'Gemini' ? '▶ Antigravity로 이동' : `▶ ${task.agent} 터미널 열기`;
  }

  // Managed Worktree cleanup button
  document.getElementById('btn-remove-worktree').classList.toggle('hidden', !task.isManagedWorktree);

  // Recent conversation mini-timeline (last 3~5 turns)
  const timelineSec = document.getElementById('drawer-timeline-section');
  const timelineEl = document.getElementById('drawer-timeline');
  const turns = Array.isArray(task.recentTurns) ? task.recentTurns : [];
  timelineSec.classList.toggle('hidden', turns.length === 0);
  if (turns.length > 0) {
    document.getElementById('drawer-timeline-count').textContent = `최근 ${turns.length}개 메시지`;
    timelineEl.innerHTML = turns
      .map(
        (turn) => `
        <div class="timeline-turn is-${turn.role === 'user' ? 'user' : 'assistant'}">
          <div class="timeline-turn-meta">
            <strong>${turn.role === 'user' ? '👤 나' : `🤖 ${escapeHtml(task.agent)}`}</strong>
            <span class="mono">${escapeHtml(turn.time || '')}</span>
          </div>
          <div>${escapeHtml(turn.text)}</div>
        </div>
      `
      )
      .join('');
    timelineEl.scrollTop = timelineEl.scrollHeight;
  }

  // Follow-up prompt UI
  const canPrompt = task.agent === 'Codex' || task.agent === 'Claude';
  const formEl = document.getElementById('drawer-prompt-form');
  const unsupportedEl = document.getElementById('drawer-prompt-unsupported');
  const liveBox = document.getElementById('drawer-live-run');
  const liveStatus = document.getElementById('drawer-live-status');
  const stopBtn = document.getElementById('btn-stop-run');
  const sendBtn = document.getElementById('btn-send-prompt');
  const promptInput = document.getElementById('drawer-prompt-input');
  const promptHint = document.getElementById('drawer-prompt-hint');

  formEl.classList.toggle('hidden', !canPrompt);
  unsupportedEl.classList.toggle('hidden', canPrompt);

  if (canPrompt) {
    promptHint.textContent =
      task.agent === 'Codex'
        ? 'codex exec resume으로 이 세션에 직접 전송됩니다 (⌘+Enter)'
        : 'claude -p --resume으로 이 세션에 직접 전송됩니다 (⌘+Enter)';
  }

  const run = task.liveRun;
  if (run) {
    liveBox.classList.remove('hidden');
    liveStatus.classList.remove('hidden');

    const statusLabel = {
      running: '⚡ 실행 중...',
      done: '✅ 전송 완료',
      error: '❌ 오류',
      stopped: '⏹ 중단됨',
    }[run.status] || run.status;
    liveStatus.textContent = statusLabel;
    liveStatus.style.color =
      run.status === 'running'
        ? 'var(--running)'
        : run.status === 'done'
          ? 'var(--done)'
          : run.status === 'error'
            ? 'var(--blocked)'
            : 'var(--muted)';

    document.getElementById('drawer-live-prompt').textContent = `지시: ${run.prompt}`;
    stopBtn.classList.toggle('hidden', run.status !== 'running');

    const liveLogsEl = document.getElementById('drawer-live-logs');
    liveLogsEl.innerHTML = (run.logs || [])
      .map((line) => `<div>${escapeHtml(line)}</div>`)
      .join('');
    liveLogsEl.scrollTop = liveLogsEl.scrollHeight;

    const isRunning = run.status === 'running';
    sendBtn.disabled = isRunning;
    promptInput.disabled = isRunning;
    sendBtn.textContent = isRunning ? '실행 중...' : '전송';
  } else {
    liveBox.classList.add('hidden');
    liveStatus.classList.add('hidden');
    stopBtn.classList.add('hidden');
    sendBtn.disabled = false;
    promptInput.disabled = false;
    sendBtn.textContent = '전송';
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

  titleEl.textContent = `${filePath} (불러오는 중...)`;
  bodyEl.textContent = 'Diff를 불러오는 중...';
  wrap.classList.remove('hidden');

  try {
    const res = await api(
      `/api/tasks/${encodeURIComponent(taskId)}/git/diff?file=${encodeURIComponent(filePath)}`
    );
    if (state.selectedTaskId !== taskId) return;
    titleEl.textContent = `${res.path}${res.truncated ? ' (일부 생략)' : ''}`;
    bodyEl.innerHTML = formatDiffHtml(res.diff);
  } catch (err) {
    if (state.selectedTaskId !== taskId) return;
    titleEl.textContent = filePath;
    bodyEl.textContent = `Diff 조회 실패: ${err.message}`;
  }
}

async function loadDrawerGitSummary(taskId) {
  const section = document.getElementById('drawer-git-section');
  const statEl = document.getElementById('drawer-git-stat');
  const boxEl = document.getElementById('drawer-git-files');
  document.getElementById('drawer-git-diff-wrap').classList.add('hidden');

  statEl.textContent = '불러오는 중...';
  boxEl.innerHTML = `<span class="muted">Git 상태 확인 중...</span>`;
  section.classList.remove('hidden');

  try {
    const git = await api(`/api/tasks/${encodeURIComponent(taskId)}/git`);
    if (state.selectedTaskId !== taskId) return;

    if (!git.isGitRepo) {
      statEl.textContent = git.reason || 'Git 아님';
      boxEl.innerHTML = `<span class="muted">${escapeHtml(git.reason || 'Git 리포지토리가 아닙니다.')}</span>`;
      return;
    }

    if (git.totalFiles === 0) {
      statEl.textContent = 'clean';
      boxEl.innerHTML = `<span class="muted">변경된 파일 없음 (작업 트리 깨끗함)</span>`;
      return;
    }

    const parts = [];
    if (git.counts.modified) parts.push(`수정 ${git.counts.modified}`);
    if (git.counts.added) parts.push(`추가 ${git.counts.added}`);
    if (git.counts.deleted) parts.push(`삭제 ${git.counts.deleted}`);
    if (git.counts.untracked) parts.push(`미추적 ${git.counts.untracked}`);
    statEl.textContent = parts.join(' · ') || `${git.totalFiles}개 파일`;

    const rows = git.files
      .map((f) => {
        const cls = f.code === '?' ? 'is-Q' : `is-${f.code}`;
        return `<div class="git-file-row" data-diff-file="${escapeHtml(f.path)}"><span class="git-code ${cls}">${escapeHtml(f.code)}</span><span class="truncate" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span></div>`;
      })
      .join('');
    const more = git.truncated
      ? `<div class="muted" style="margin-top:2px;">... 외 ${git.totalFiles - git.files.length}개 파일 더 있음</div>`
      : '';
    boxEl.innerHTML = rows + more;

    boxEl.querySelectorAll('.git-file-row').forEach((row) => {
      row.addEventListener('click', () => {
        loadDrawerGitFileDiff(taskId, row.dataset.diffFile, row);
      });
    });
  } catch {
    if (state.selectedTaskId !== taskId) return;
    statEl.textContent = '조회 실패';
    boxEl.innerHTML = `<span class="muted">Git 상태를 불러오지 못했습니다.</span>`;
  }
}

function openDrawer(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const isDifferentTask = state.selectedTaskId !== taskId;
  state.selectedTaskId = taskId;

  document.getElementById('drawer-title').textContent = task.title;
  document.getElementById('drawer-repo-branch').textContent = `${task.repo}  ·  ${task.branch}`;
  document.getElementById('drawer-cwd').textContent = task.cwd || '-';
  document.getElementById('drawer-cwd').title = task.cwd || '';
  closeTitleEdit();

  renderDrawerDynamic(task);
  loadDrawerGitSummary(taskId);

  if (isDifferentTask) {
    document.getElementById('drawer-prompt-input').value = '';
    state.drawerImages = [];
    renderImageChips('drawerImages', 'drawer-image-list');
  }

  // Epic select
  const epicSelect = document.getElementById('drawer-epic-select');
  epicSelect.innerHTML = [
    `<option value="">미분류 (Epic 없음)</option>`,
    ...state.epics.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`),
  ].join('');
  epicSelect.value = task.epicId || '';

  // Status select
  document.getElementById('drawer-status-select').value = task.statusOverride || '';
  document.getElementById('drawer-note').value = task.note || '';

  // Quick action buttons
  const resumeBtn = document.getElementById('btn-open-resume');
  if (task.agent === 'Codex') {
    resumeBtn.textContent = '▶ 터미널에서 Codex 이어하기';
  } else if (task.agent === 'Claude') {
    resumeBtn.textContent = '▶ 터미널에서 Claude 이어하기';
  } else {
    resumeBtn.textContent = '▶ Antigravity 열기';
  }
  const hasCwd = Boolean(task.cwd);
  document.getElementById('btn-open-finder').disabled = !hasCwd;
  document.getElementById('btn-open-terminal').disabled = !hasCwd;
  document.getElementById('btn-copy-cwd').disabled = !hasCwd;

  // Footer buttons
  const archiveBtn = document.getElementById('btn-drawer-archive');
  archiveBtn.textContent = task.archived ? '보드로 복원' : '아카이브';

  // Approval waiting banner
  const approvalBanner = document.getElementById('drawer-approval-banner');
  const isApprovalWait =
    task.status === 'attention' &&
    typeof task.actionHighlight === 'string' &&
    task.actionHighlight.startsWith('실행 승인 대기 중');
  approvalBanner.classList.toggle('hidden', !isApprovalWait);
  if (isApprovalWait) {
    document.getElementById('drawer-approval-detail').textContent = task.actionHighlight;
    document.getElementById('btn-approval-jump').textContent =
      task.agent === 'Gemini' ? '▶ Antigravity로 이동' : `▶ ${task.agent} 터미널 열기`;
  }

  // Managed Worktree cleanup button
  document.getElementById('btn-remove-worktree').classList.toggle('hidden', !task.isManagedWorktree);

  // Recent conversation mini-timeline (last 3~5 turns)
  const timelineSec = document.getElementById('drawer-timeline-section');
  const timelineEl = document.getElementById('drawer-timeline');
  const turns = Array.isArray(task.recentTurns) ? task.recentTurns : [];
  timelineSec.classList.toggle('hidden', turns.length === 0);
  if (turns.length > 0) {
    document.getElementById('drawer-timeline-count').textContent = `최근 ${turns.length}개 메시지`;
    timelineEl.innerHTML = turns
      .map(
        (turn) => `
        <div class="timeline-turn is-${turn.role === 'user' ? 'user' : 'assistant'}">
          <div class="timeline-turn-meta">
            <strong>${turn.role === 'user' ? '👤 나' : `🤖 ${escapeHtml(task.agent)}`}</strong>
            <span class="mono">${escapeHtml(turn.time || '')}</span>
          </div>
          <div>${escapeHtml(turn.text)}</div>
        </div>
      `
      )
      .join('');
    timelineEl.scrollTop = timelineEl.scrollHeight;
  }

  document.getElementById('drawer-backdrop').classList.remove('hidden');
  const drawerEl = document.getElementById('detail-drawer');
  drawerEl.classList.add('open');
  drawerEl.setAttribute('aria-hidden', 'false');
}

function openTitleEdit() {
  const task = state.tasks.find((t) => t.id === state.selectedTaskId);
  if (!task) return;
  document.getElementById('drawer-title-view').classList.add('hidden');
  document.getElementById('drawer-title-form').classList.remove('hidden');
  const input = document.getElementById('drawer-title-input');
  input.value = task.title || '';
  document.getElementById('btn-reset-title').classList.toggle('hidden', !task.customTitle);
  input.focus();
  input.select();
}

function closeTitleEdit() {
  document.getElementById('drawer-title-view').classList.remove('hidden');
  document.getElementById('drawer-title-form').classList.add('hidden');
}

function closeDrawer() {
  closeTitleEdit();
  state.selectedTaskId = null;
  document.getElementById('drawer-backdrop').classList.add('hidden');
  const drawerEl = document.getElementById('detail-drawer');
  drawerEl.classList.remove('open');
  drawerEl.setAttribute('aria-hidden', 'true');
}

function openEpicModal() {
  document.getElementById('epic-name').value = '';
  document.getElementById('epic-desc').value = '';
  const colorsEl = document.getElementById('epic-colors');
  colorsEl.innerHTML = EPIC_COLORS.map(
    (c) => `<button type="button" class="color-swatch ${c === state.selectedEpicColor ? 'selected' : ''}" data-color="${c}" style="background:${c}"></button>`
  ).join('');
  colorsEl.querySelectorAll('.color-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedEpicColor = btn.dataset.color;
      colorsEl.querySelectorAll('.color-swatch').forEach((b) => b.classList.toggle('selected', b === btn));
    });
  });

  document.getElementById('epic-modal-backdrop').classList.remove('hidden');
  document.getElementById('epic-modal').classList.remove('hidden');
  document.getElementById('epic-name').focus();
}

function closeEpicModal() {
  document.getElementById('epic-modal-backdrop').classList.add('hidden');
  document.getElementById('epic-modal').classList.add('hidden');
}

function openNewTaskModal() {
  const repoSelect = document.getElementById('new-task-repo-select');
  const customInput = document.getElementById('new-task-cwd-custom');
  const repos = state.knownRepos || [];

  repoSelect.innerHTML = [
    ...repos.map(
      (r) => `<option value="${escapeHtml(r.cwd)}">${escapeHtml(r.repo)} (${escapeHtml(r.branch)}) — ${escapeHtml(r.cwd)}</option>`
    ),
    `<option value="__custom__">+ 직접 경로 입력...</option>`,
  ].join('');

  if (repos.length === 0) {
    repoSelect.value = '__custom__';
    customInput.classList.remove('hidden');
  } else {
    repoSelect.value = repos[0].cwd;
    customInput.classList.add('hidden');
  }
  customInput.value = '';

  const epicSelect = document.getElementById('new-task-epic');
  epicSelect.innerHTML = [
    `<option value="">미분류 (Epic 없음)</option>`,
    ...state.epics.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.name)}</option>`),
  ].join('');

  document.getElementById('new-task-worktree').checked = false;
  document.getElementById('new-task-branch-row').classList.add('hidden');
  document.getElementById('new-task-branch').value = '';
  document.getElementById('new-task-title').value = '';
  document.getElementById('new-task-prompt').value = '';
  state.newTaskImages = [];
  renderImageChips('newTaskImages', 'new-task-image-list');

  document.querySelectorAll('.agent-toggle-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.newAgent === state.newTaskAgent);
  });

  document.getElementById('new-task-backdrop').classList.remove('hidden');
  document.getElementById('new-task-modal').classList.remove('hidden');
  document.getElementById('new-task-prompt').focus();
}

function closeNewTaskModal() {
  document.getElementById('new-task-backdrop').classList.add('hidden');
  document.getElementById('new-task-modal').classList.add('hidden');
}

// Event Listeners
document.querySelectorAll('.view-tab').forEach((btn) => {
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
  state.search = e.target.value;
  renderBoard();
});

document.getElementById('btn-apply-setup-rules').addEventListener('click', async () => {
  const btn = document.getElementById('btn-apply-setup-rules');
  btn.disabled = true;
  btn.textContent = '등록 중...';
  try {
    const res = await api('/api/setup/rules', { method: 'POST' });
    const names = (res.updated || []).map((u) => u.agent).join(' · ');
    showToast(names ? `${names} 글로벌 규칙을 자동 등록했습니다.` : '이미 모든 에이전트 규칙이 등록되어 있습니다.');
  } catch (err) {
    showToast(`자동 등록 실패: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '1클릭 자동 등록';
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
  if (!confirm('이 격리 Worktree 폴더를 정리(삭제)할까요?')) return;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/worktree/remove`, {
      method: 'POST',
      body: JSON.stringify({ force: false }),
    });
    showToast(res.message || 'Worktree를 정리했습니다.');
  } catch (err) {
    if (err.message.includes('커밋되지 않은 변경')) {
      if (confirm(`${err.message}\n\n강제로 삭제할까요? (커밋되지 않은 변경이 사라집니다)`)) {
        try {
          const res2 = await api(`/api/tasks/${encodeURIComponent(taskId)}/worktree/remove`, {
            method: 'POST',
            body: JSON.stringify({ force: true }),
          });
          showToast(res2.message || 'Worktree를 강제 정리했습니다.');
        } catch (err2) {
          showToast(`정리 실패: ${err2.message}`);
        }
      }
    } else {
      showToast(`정리 실패: ${err.message}`);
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
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ customTitle: nextTitle || null }),
  });
  document.getElementById('drawer-title').textContent = nextTitle || task?.originalTitle || '';
  closeTitleEdit();
  showToast('카드 제목을 수정했습니다.', {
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
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ customTitle: null }),
  });
  document.getElementById('drawer-title').textContent = task?.originalTitle || '';
  closeTitleEdit();
  showToast('원래 제목으로 복원했습니다.', {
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
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ epicId: e.target.value || null }),
  });
  showToast('Epic 분류를 업데이트했습니다.', {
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
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify(val ? { statusOverride: val } : { statusOverride: null, acknowledgedAt: null }),
  });
  showToast(val ? '상태를 변경했습니다.' : '자동 감지 상태로 복원했습니다.', {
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

let noteTimer = null;
document.getElementById('drawer-note').addEventListener('input', (e) => {
  clearTimeout(noteTimer);
  const taskId = state.selectedTaskId;
  const note = e.target.value;
  noteTimer = setTimeout(async () => {
    if (!taskId) return;
    await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ note }),
    });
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
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      acknowledgedAt: task?.updatedAt || Date.now(),
      statusOverride: null,
    }),
  });
  closeDrawer();
  showToast('확인 완료 처리했습니다.', {
    undo: () =>
      api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify(prev),
      }),
  });
});

async function triggerQuickOpen(target) {
  if (!state.selectedTaskId) return;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(state.selectedTaskId)}/open`, {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
    showToast(res.message || '실행했습니다.');
  } catch (err) {
    showToast(`열기 실패: ${err.message}`);
  }
}

document.getElementById('btn-open-resume').addEventListener('click', () => triggerQuickOpen('resume'));
document.getElementById('btn-open-finder').addEventListener('click', () => triggerQuickOpen('finder'));
document.getElementById('btn-open-terminal').addEventListener('click', () => triggerQuickOpen('terminal'));
document.getElementById('btn-copy-cwd').addEventListener('click', async () => {
  const task = state.tasks.find((t) => t.id === state.selectedTaskId);
  if (!task?.cwd) return;
  try {
    await navigator.clipboard.writeText(task.cwd);
    showToast('작업 폴더 경로를 복사했습니다.');
  } catch {
    showToast(task.cwd);
  }
});

async function submitFollowUpPrompt() {
  if (!state.selectedTaskId) return;
  const input = document.getElementById('drawer-prompt-input');
  const prompt = input.value.trim();
  if (!prompt) return;

  const sendBtn = document.getElementById('btn-send-prompt');
  sendBtn.disabled = true;
  sendBtn.textContent = '전송 중...';

  try {
    await api(`/api/tasks/${encodeURIComponent(state.selectedTaskId)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({
        prompt,
        permissionMode: document.getElementById('drawer-permission-mode').value || 'default',
        images: state.drawerImages.map((img) => img.path),
      }),
    });
    input.value = '';
    state.drawerImages = [];
    renderImageChips('drawerImages', 'drawer-image-list');
    showToast('후속 지시를 전송했습니다.');
  } catch (err) {
    showToast(`전송 실패: ${err.message}`);
    sendBtn.disabled = false;
    sendBtn.textContent = '전송';
  }
}

document.getElementById('drawer-prompt-form').addEventListener('submit', (e) => {
  e.preventDefault();
  submitFollowUpPrompt();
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
    await api(`/api/tasks/${encodeURIComponent(state.selectedTaskId)}/stop`, { method: 'POST' });
    showToast('실행 중단을 요청했습니다.');
  } catch (err) {
    showToast(`중단 실패: ${err.message}`);
  }
});

document.getElementById('btn-drawer-archive').addEventListener('click', async () => {
  if (!state.selectedTaskId) return;
  const taskId = state.selectedTaskId;
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const prevArchived = Boolean(task.archived);
  await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived: !prevArchived }),
  });
  closeDrawer();
  showToast(prevArchived ? '보드로 복원했습니다.' : '아카이브로 이동했습니다.', {
    undo: () =>
      api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ archived: prevArchived }),
      }),
  });
});

document.getElementById('btn-new-task').addEventListener('click', openNewTaskModal);
document.getElementById('btn-close-new-task').addEventListener('click', closeNewTaskModal);
document.getElementById('btn-cancel-new-task').addEventListener('click', closeNewTaskModal);
document.getElementById('new-task-backdrop').addEventListener('click', closeNewTaskModal);

document.querySelectorAll('.agent-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.newTaskAgent = btn.dataset.newAgent;
    document.querySelectorAll('.agent-toggle-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });
});

document.getElementById('new-task-repo-select').addEventListener('change', (e) => {
  const customInput = document.getElementById('new-task-cwd-custom');
  const isCustom = e.target.value === '__custom__';
  customInput.classList.toggle('hidden', !isCustom);
  if (isCustom) customInput.focus();
});

document.getElementById('new-task-worktree').addEventListener('change', (e) => {
  const row = document.getElementById('new-task-branch-row');
  row.classList.toggle('hidden', !e.target.checked);
  if (e.target.checked) document.getElementById('new-task-branch').focus();
});

async function submitNewTaskForm() {
  const repoSel = document.getElementById('new-task-repo-select').value;
  const cwd =
    repoSel === '__custom__'
      ? document.getElementById('new-task-cwd-custom').value.trim()
      : repoSel;
  const useWorktree = document.getElementById('new-task-worktree').checked;
  const branchName = document.getElementById('new-task-branch').value.trim();
  const title = document.getElementById('new-task-title').value.trim();
  const epicId = document.getElementById('new-task-epic').value || null;
  const permissionMode = document.getElementById('new-task-permission').value || 'default';
  const prompt = document.getElementById('new-task-prompt').value.trim();

  if (!cwd) {
    showToast('작업 폴더 경로를 입력해 주세요.');
    return;
  }
  if (useWorktree && !branchName) {
    showToast('새 Worktree 브랜치 이름을 입력해 주세요.');
    return;
  }
  if (!prompt) return;

  const submitBtn = document.getElementById('btn-submit-new-task');
  submitBtn.disabled = true;
  submitBtn.textContent = '시작 중...';

  try {
    const res = await api('/api/tasks/new', {
      method: 'POST',
      body: JSON.stringify({
        agent: state.newTaskAgent,
        cwd,
        useWorktree,
        branchName,
        title,
        epicId,
        permissionMode,
        prompt,
        images: state.newTaskImages.map((img) => img.path),
      }),
    });
    state.newTaskImages = [];
    renderImageChips('newTaskImages', 'new-task-image-list');
    closeNewTaskModal();
    if (state.view === 'archive') {
      state.view = 'status';
      localStorage.setItem('agentclef_view', 'status');
    }
    showToast(`${state.newTaskAgent} 새 Task를 시작했습니다.`);
    if (res.run?.taskId) {
      const snap = await api('/api/state');
      state.tasks = snap.tasks || [];
      state.epics = snap.epics || [];
      state.knownRepos = snap.knownRepos || [];
      state.adapters = snap.adapters || {};
      state.system = snap.system || null;
      state.setup = snap.setup || null;
      state.settings = snap.settings || { notifyMacOS: true };
      renderBoard();
      openDrawer(res.run.taskId);
    }
  } catch (err) {
    showToast(`Task 시작 실패: ${err.message}`);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = '▶ Task 시작';
  }
}

document.getElementById('new-task-form').addEventListener('submit', (e) => {
  e.preventDefault();
  submitNewTaskForm();
});

document.getElementById('new-task-prompt').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    submitNewTaskForm();
  }
});

document.getElementById('btn-new-epic').addEventListener('click', openEpicModal);
document.getElementById('btn-close-epic-modal').addEventListener('click', closeEpicModal);
document.getElementById('btn-cancel-epic').addEventListener('click', closeEpicModal);
document.getElementById('epic-modal-backdrop').addEventListener('click', closeEpicModal);

document.getElementById('epic-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('epic-name').value.trim();
  const description = document.getElementById('epic-desc').value.trim();
  if (!name) return;
  await api('/api/epics', {
    method: 'POST',
    body: JSON.stringify({ name, description, color: state.selectedEpicColor }),
  });
  closeEpicModal();
  state.view = 'epic';
  localStorage.setItem('agentclef_view', 'epic');
  showToast(`Epic "${name}" 생성 완료`);
});

document.getElementById('btn-test-notify').addEventListener('click', async () => {
  const res = await api('/api/notify/test', { method: 'POST' });
  showToast(res.sent ? 'macOS 알림을 발송했습니다.' : `알림 발송 실패: ${res.reason || '확인 필요'}`);
});

document.getElementById('btn-toggle-notify').addEventListener('click', async () => {
  const next = !state.settings?.notifyMacOS;
  await api('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ notifyMacOS: next }),
  });
  showToast(next ? 'macOS 알림을 켰습니다.' : 'macOS 알림을 껐습니다.');
});

document.getElementById('btn-theme').addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  localStorage.setItem('agentclef_theme', next);
});

bindImageInputHandlers({
  textareaId: 'drawer-prompt-input',
  buttonId: 'btn-drawer-attach-image',
  fileInputId: 'drawer-image-file',
  listKey: 'drawerImages',
  containerId: 'drawer-image-list',
});

bindImageInputHandlers({
  textareaId: 'new-task-prompt',
  buttonId: 'btn-new-task-attach-image',
  fileInputId: 'new-task-image-file',
  listKey: 'newTaskImages',
  containerId: 'new-task-image-list',
});

// Restore saved theme
const savedTheme = localStorage.getItem('agentclef_theme');
if (savedTheme) {
  document.documentElement.setAttribute('data-theme', savedTheme);
}

// Live SSE connection
function connectStream() {
  const es = new EventSource('/api/stream');
  es.onmessage = (event) => {
    try {
      const snap = JSON.parse(event.data);
      state.tasks = snap.tasks || [];
      state.epics = snap.epics || [];
      state.knownRepos = snap.knownRepos || [];
      state.adapters = snap.adapters || {};
      state.system = snap.system || null;
      state.setup = snap.setup || null;
      state.settings = snap.settings || { notifyMacOS: true };
      renderBoard();
      if (state.selectedTaskId) {
        const current = state.tasks.find((t) => t.id === state.selectedTaskId);
        if (current) {
          document.getElementById('drawer-title').textContent = current.title;
          renderDrawerDynamic(current);
        }
      }
    } catch {
      // ignore parse error
    }
  };
  es.onerror = () => {
    es.close();
    setTimeout(connectStream, 3000);
  };
}

// Initial fetch + SSE
api('/api/state')
  .then((snap) => {
    state.tasks = snap.tasks || [];
    state.epics = snap.epics || [];
    state.knownRepos = snap.knownRepos || [];
    state.adapters = snap.adapters || {};
    state.system = snap.system || null;
    state.setup = snap.setup || null;
    state.settings = snap.settings || { notifyMacOS: true };
    renderBoard();
    connectStream();
  })
  .catch((err) => {
    document.getElementById('board-root').innerHTML = `<div class="empty-state">서버 연결 실패: ${escapeHtml(err.message)}</div>`;
  });
