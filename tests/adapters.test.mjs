import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeAssistantMessage,
  extractPrLinks,
  formatToolActivity,
  parseClefTag,
  suggestedMessage,
  pickRunningDetail,
  stepProgress,
  stripClefTags,
  stripMarkdown,
  truncate,
} from '../src/adapters/utils.mjs';
import { readConversation } from '../src/adapters/index.mjs';
import { fetchAntigravityTasks, readAntigravityConversation } from '../src/adapters/antigravity.mjs';
import { fetchClaudeTasks, readClaudeConversation } from '../src/adapters/claude.mjs';
import { parseClaudeAgents } from '../src/adapters/claude-status.mjs';
import { fetchCodexTasks, extractCodexRolloutSummary, readCodexConversation } from '../src/adapters/codex.mjs';
import {
  getSystemMetrics,
  getTaskGitFileDiff,
  isAllowedLocalRequest,
  isManagedWorktree,
  parseGitPorcelain,
  pickFolder,
} from '../src/system.mjs';
import { applyGlobalRules, getSetupStatus, RULE_MARKER } from '../src/setup.mjs';
import { buildLaunchAgentPlist } from '../scripts/autostart.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

test('truncate decodes HTML entities and collapses whitespace', () => {
  assert.equal(truncate('어플 작업 의뢰를 할건데&#x20; 작업을   시작해줘', 80), '어플 작업 의뢰를 할건데 작업을 시작해줘');
  assert.equal(truncate('A &amp; B &lt;C&gt;', 80), 'A & B <C>');
});

test('stripMarkdown cleans formatting and shortens GitHub PR URLs', () => {
  const cleaned = stripMarkdown('@[Quote] **PR**: https://github.com/org/repo/pull/117 (`v0.3.48`)');
  assert.equal(cleaned, 'PR: PR #117 (v0.3.48)');
});

test('extractPrLinks extracts up to two unique GitHub pull request links', () => {
  const links = extractPrLinks(
    'Merged https://github.com/org/app/pull/117 and https://github.com/org/app/pull/117, see https://github.com/org/app/pull/313.'
  );
  assert.deepEqual(links, [
    { label: 'PR #117', url: 'https://github.com/org/app/pull/117' },
    { label: 'PR #313', url: 'https://github.com/org/app/pull/313' },
  ]);
});

test('analyzeAssistantMessage does not misclassify 승인(Approved) report as decision', () => {
  const report = [
    '시안 #3 기준으로 반영, 독립 리뷰, PR 작성 및 `main` 머지까지 완료했습니다.',
    '- **PR**: https://github.com/org/app/pull/117',
    '- Goldfish #2 (사후 Diff 리뷰): 0 P0 / 0 P1 / 0 P2 / 0 P3 — 승인(Approved)',
  ].join('\n');

  const res = analyzeAssistantMessage(report);
  assert.equal(res.actionType, 'review');
  assert.equal(res.prLinks.length, 1);
  assert.equal(res.prLinks[0].label, 'PR #117');
  assert.match(res.actionHighlight, /시안 #3 기준으로 반영/);

  const optionalTip =
    'example/demo-app 리포지토리를 Public으로 전환 완료했습니다.\n\n이제 원하시면 main 브랜치에 Branch Protection도 설정하실 수 있습니다.';
  assert.equal(analyzeAssistantMessage(optionalTip).actionType, 'review');
});

test('analyzeAssistantMessage detects real user questions and approval requests at end', () => {
  const msg = '구현을 마쳤습니다.\n\n이 방향대로 Step 2-2 바로 진행할까요?';
  const res = analyzeAssistantMessage(msg);
  assert.equal(res.actionType, 'decision');
  assert.match(res.actionHighlight, /Step 2-2 바로 진행할까요\?/);

  const askApproval = analyzeAssistantMessage('배포 준비가 끝났습니다.\n운영 배포 승인해 주시겠어요?');
  assert.equal(askApproval.actionType, 'decision');
});

test('parseClefTag and analyzeAssistantMessage prioritize explicit inline clef tags and strip them from display', () => {
  const decisionMsg =
    '작업을 마쳤고 선택이 필요합니다.\n\n<!-- clef:status=decision | action=A안과 B안 중 적용할 시안 선택 -->';
  const parsed = parseClefTag(decisionMsg);
  assert.deepEqual(parsed, {
    status: 'decision',
    actionType: 'decision',
    actionHighlight: 'A안과 B안 중 적용할 시안 선택',
  });

  const res = analyzeAssistantMessage(decisionMsg);
  assert.equal(res.actionType, 'decision');
  assert.equal(res.actionHighlight, 'A안과 B안 중 적용할 시안 선택');
  assert.equal(stripClefTags(decisionMsg), '작업을 마쳤고 선택이 필요합니다.');

  // Explicit review tag overrides even a question-like body sentence
  const reviewMsg =
    '원하시면 확인해 볼까요?\n<!-- clef:status=review | summary=demo-app Public 전환 완료 -->';
  const resReview = analyzeAssistantMessage(reviewMsg);
  assert.equal(resReview.actionType, 'review');
  assert.equal(resReview.actionHighlight, 'demo-app Public 전환 완료');

  const waitingMsg =
    'PR을 올렸습니다.\n<!-- clef:status=waiting | reason=Screwdriver CI 빌드 대기 중 -->';
  const resWait = analyzeAssistantMessage(waitingMsg);
  assert.equal(resWait.actionType, 'waiting');
  assert.equal(resWait.actionHighlight, 'Screwdriver CI 빌드 대기 중');
});

test('the suggested next message is read whole, or not at all', () => {
  const next = (fields) => suggestedMessage(`done\n<!-- clef:status=decision | ${fields} -->`);
  assert.equal(next('action=A | next=Run a | b, then go on.'), 'Run a | b, then go on.');
  assert.equal(next('action=A | next=Filter by a | status=open, then b'), '', 'a message that mentions a field is not cut there');
  assert.equal(next('next=Go on | action=A'), '', 'nor shown together with a field that follows it');
  assert.equal(next('action=A'), '');
  assert.equal(next('action=A | next='), '');
  assert.equal(next(`action=A | next=${'x'.repeat(2001)}`), '', 'half a message must not be sent');
  assert.equal(suggestedMessage('<!-- clef:status=review | next=old --> <!-- clef:status=review | summary=x -->'), '', 'only the last tag counts');
  assert.equal(next('action=A | next=Change A --> B and push'), '', 'an arrow ends the tag early');
  assert.equal(suggestedMessage('<!-- clef:status=review | next=Change A --> B and pu'), '', 'also when the answer stopped before the end of the tag');
  assert.equal(suggestedMessage('<!-- clef:status=review | next=Go on -->\n```'), 'Go on');
  assert.equal(suggestedMessage('<!-- clef:next=Go | next=Q -->'), 'Go | next=Q', 'whole, also without any other field');
  assert.equal(suggestedMessage(undefined), '');
  assert.equal(parseClefTag('<!-- clef:status=decision | action=A | next=B -->').actionHighlight, 'A');
});

test('a suggested message that mentions a tag field does not change what the card says', () => {
  const read = (tag) => {
    const { actionType, actionHighlight } = analyzeAssistantMessage(`Plain answer.\n<!-- clef:${tag} -->`);
    return [actionType, actionHighlight];
  };
  const mentioned = ['status=done', 'STATUS = blocked', 'action=B', 'question=B', 'reason=B', 'summary=B', 'next=B | status=done'];
  for (const text of mentioned) {
    for (const [fields, type, highlight] of [['status=decision | action=A', 'decision', 'A'], ['status=waiting | reason=A', 'waiting', 'A'],
      ['status=review | summary=A', 'review', 'A'], ['status=decision | question=A', 'decision', 'A'], ['status=decision', 'decision', 'Plain answer.']]) {
      assert.deepEqual(read(`${fields} | next=Filter by | ${text}, then go on`), [type, highlight], `${fields} / ${text}`);
    }
  }
  assert.equal(parseClefTag('<!-- clef:next=Filter | status=blocked -->'), null, 'nothing but a message says nothing about the state');
  // Without a suggestion the fields are read as before, in any order, and the last one of a kind counts.
  assert.deepEqual(read('action=A | status=blocked'), ['blocked', 'A']);
  assert.deepEqual(read('status=review | summary=A | status=waiting | summary=B'), ['waiting', 'B']);
  assert.deepEqual(read('status=decision | action=What is next=x?'), ['decision', 'What is next=x?']);
});

test('pickRunningDetail prefers Korean/Japanese progress text and maps tool names', () => {
  assert.equal(formatToolActivity('run_command'), '터미널 명령 실행 중');
  assert.equal(formatToolActivity('edit_file'), '파일 수정 중');

  assert.equal(
    pickRunningDetail({
      currentFocus: 'Checking server logs',
      summary: '로컬 서버 로그를 확인하고 있습니다.',
    }),
    '로컬 서버 로그를 확인하고 있습니다.'
  );

  assert.equal(
    pickRunningDetail({
      currentFocus: '브라우저에서 새 Task 모달 검증 중',
      summary: '이전 요약',
    }),
    '브라우저에서 새 Task 모달 검증 중'
  );
});

test('Antigravity adapter ignores whitespace-only final reply, background daemons, and subagents', async () => {
  const tmpHome = makeTempDir('agentclef-ag-');
  try {
    const nowIso = new Date().toISOString();

    // 1. Subagent transcript starting with SYSTEM_MESSAGE should be skipped
    writeJsonl(
      path.join(tmpHome, 'brain', 'subagent-1', '.system_generated', 'logs', 'transcript.jsonl'),
      [{ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: nowIso, content: 'internal' }]
    );

    // 2. Real conversation with background daemon + real reply + trailing whitespace reply
    writeJsonl(
      path.join(tmpHome, 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        {
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: nowIso,
          content: '<USER_REQUEST>\n포트폴리오 정리해줘\n</USER_REQUEST>',
        },
        {
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: nowIso,
          content: 'Tool is running as a background task with task id: conv-1/task-1',
        },
        {
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          content: '13개 리포지토리의 정밀 진단표를 정리했습니다! 확인 후 진행할까요?',
          tool_calls: [],
        },
        {
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          content: '   ',
          tool_calls: [],
        },
      ]
    );

    // 3. New user turn should reset stale previous turn focus/progress
    writeJsonl(
      path.join(tmpHome, 'brain', 'conv-2', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        {
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: nowIso,
          content: '<USER_REQUEST>\n첫 번째 작업\n</USER_REQUEST>',
        },
        {
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          content: '첫 번째 작업 완료했습니다.',
          tool_calls: [
            { name: 'update_focus', args: { focus: '"이전 턴 포커스"' } },
            { name: 'update_steps', args: { steps: JSON.stringify([{ title: '이전 단계', status: 'done' }]) } },
          ],
        },
        {
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: nowIso,
          content: '<USER_REQUEST>\n두 번째 질문이야\n</USER_REQUEST>',
        },
      ]
    );

    const res = await fetchAntigravityTasks({ lookbackDays: 14, homeDir: tmpHome });
    assert.equal(res.available, true);
    assert.equal(res.tasks.length, 2);

    const conv1 = res.tasks.find((t) => t.rawId === 'conv-1');
    assert.ok(conv1);
    assert.equal(conv1.status, 'attention');
    assert.equal(conv1.actionType, 'decision');
    assert.match(conv1.summary, /13개 리포지토리/);

    const conv2 = res.tasks.find((t) => t.rawId === 'conv-2');
    assert.ok(conv2);
    assert.equal(conv2.status, 'running');
    assert.equal(conv2.progress, null);
    assert.doesNotMatch(conv2.actionHighlight, /이전 턴 포커스/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Claude adapter skips /clear-only sessions and parses TodoWrite progress', async () => {
  const tmpHome = makeTempDir('agentclef-claude-');
  try {
    const nowIso = new Date().toISOString();

    // Noise-only session should be skipped
    writeJsonl(path.join(tmpHome, 'projects', 'demo', 'noise.jsonl'), [
      { type: 'user', timestamp: nowIso, message: { content: '<command-name>/clear</command-name>' } },
    ]);

    // Real session with summary short title + TodoWrite + final assistant text (no tool_use) -> attention, not stuck in running
    writeJsonl(path.join(tmpHome, 'projects', 'demo', 'real-session.jsonl'), [
      { type: 'summary', summary: '단위 테스트 추가 및 검증' },
      { type: 'user', timestamp: nowIso, cwd: tmpHome, gitBranch: 'feat/test', message: { content: '길고 장황한 첫 번째 프롬프트 내용...' } },
      {
        type: 'assistant',
        timestamp: nowIso,
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: '테스트 작성', status: 'completed' },
                  { content: '테스트 실행', status: 'completed' },
                ],
              },
            },
          ],
        },
      },
      {
        type: 'assistant',
        timestamp: nowIso,
        message: {
          content: [{ type: 'text', text: '단위 테스트 작성을 완료했습니다.' }],
        },
      },
    ]);

    const res = await fetchClaudeTasks({ lookbackDays: 14, homeDir: tmpHome });
    assert.equal(res.available, true);
    assert.equal(res.tasks.length, 1);
    assert.equal(res.tasks[0].title, '단위 테스트 추가 및 검증');
    assert.equal(res.tasks[0].status, 'attention');
    assert.equal(res.tasks[0].actionType, 'review');
    assert.deepEqual(res.tasks[0].progress, { done: 2, total: 2, currentStep: '',
      steps: [{ title: '테스트 작성', status: 'done' }, { title: '테스트 실행', status: 'done' }] });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// The calls and their meaning were compared with the answers the Claude app gave to 1,409 recorded ones.
const planCall = (input, extra) => ({ type: 'assistant', timestamp: new Date().toISOString(),
  message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${Math.random()}`, name: 'mcp__ccd_turn__update_plan', input }] }, ...extra });
const userSays = (content) => ({ type: 'user', timestamp: new Date().toISOString(), message: { content } });
const claudeSays = (text) => ({ type: 'assistant', timestamp: new Date().toISOString(),
  message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const planOf = (...status) => ({ items: status.map((s, i) => ({ content: `단계 ${i + 1}`, status: s })) });

test('the steps of the Claude app are followed from call to call', async () => {
  const P = 'pending'; const A = 'in_progress'; const D = 'completed';
  const long = Array.from({ length: 60 }, (_, i) => [
    { type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `r${i}`, name: 'Read', input: {} }] } },
    userSays([{ type: 'tool_result', tool_use_id: `r${i}`, content: 'x'.repeat(40000) }])]).flat();
  const huge = Array.from({ length: 6 }, (_, i) => userSays([{ type: 'tool_result', tool_use_id: `p${i}`, content: '가'.repeat(500000) }]));
  const cases = [
    ['the list', [planCall(planOf(A, P, P))], 'active pending pending'],
    ['the next step', [planCall(planOf(A, P, P)), planCall({ advance: true })], 'done active pending'],
    ['the next step is the one after the current one', [planCall(planOf(D, P, A, P)), planCall({ advance: true })], 'done pending done active'],
    ['out of order', [planCall(planOf(A, P, P)), planCall({ done: [1, 2], start: 3 })], 'done done active'],
    ['a new list replaces the old one', [planCall(planOf(A, P, P)), planCall(planOf(D, A))], 'done active'],
    ['numbers and entries that do not exist', [planCall(planOf(A, P)), planCall({ done: [9], start: 0 })], 'active pending'],
    ['a new instruction hides the steps', [planCall(planOf(A, P)), userSays('다른 질문')], null],
    ['a later call goes on with the list', [planCall(planOf(A, P, P)), userSays('하나 더'), planCall({ advance: true })], 'done active pending'],
    ['a change without the list', [planCall({ advance: true })], null],
    ['a list far back in a long turn', [planCall(planOf(A, P, P)), ...long, planCall({ advance: true })], 'done active pending'],
    ['a list behind megabytes of pictures', [planCall(planOf(A, P, P)), ...huge, planCall({ advance: true })], 'done active pending'],
    ['a long turn without a change since', [planCall(planOf(A, P)), ...long], 'active pending'],
    ['a long turn without steps does not show those of the turn before', [planCall(planOf(A, P)), userSays('다음'), ...long], null],
    ['the app checks off the last step at the end', [planCall(planOf(D, A)), claudeSays('끝')], 'done done'],
    ['a long turn that goes on with an earlier list', [planCall(planOf(A, P, P)), claudeSays('끝'), userSays('하나 더'), planCall({ advance: true }), ...long], 'done active pending'],
    ['an answer that was cut off', [planCall(planOf(D, A)), { ...claudeSays('중간'), message: { stop_reason: 'max_tokens', content: [{ type: 'text', text: '중간' }] } }], 'done active'],
    ['the end with steps left', [planCall(planOf(A, P)), claudeSays('어떻게 할까요?')], 'active pending'],
    ['a stop leaves the last step open', [planCall(planOf(D, A)), userSays('[Request interrupted by user]')], 'done active'],
  ];
  const home = makeTempDir('agentclef-claude-plan-');
  try {
    cases.forEach(([, records], i) => writeJsonl(path.join(home, 'projects', 'demo', `plan-${i}.jsonl`), [userSays('시작'), ...records]));
    const { tasks } = await fetchClaudeTasks({ lookbackDays: 14, homeDir: home });
    cases.forEach(([name, , expected], i) => {
      const { progress } = tasks.find((task) => task.rawId === `plan-${i}`);
      assert.equal(progress && progress.steps.map((step) => step.status).join(' '), expected, name);
      if (progress) assert.equal(progress.done, progress.steps.filter((step) => step.status === 'done').length, name);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Antigravity steps stay known during a long turn, and do not reach into the next one', async () => {
  const home = makeTempDir('agentclef-agy-steps-');
  const at = new Date().toISOString();
  const model = (tool_calls, content = '') => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at, content, tool_calls });
  const prompt = (text) => ({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  const steps = model([{ name: 'update_steps', args: { steps: JSON.stringify([{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }]) } }]);
  const many = Array.from({ length: 150 }, () => model([{ name: 'view_file', args: {} }]));
  const write = (id, records) => writeJsonl(path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), records);
  try {
    write('long', [prompt('시작'), steps, ...many]);
    write('next', [prompt('시작'), steps, prompt('다음'), ...many]);
    const large = many.map((record) => ({ ...record, content: '가'.repeat(5000) }));
    write('large', [prompt('시작'), steps, ...large]);
    write('large-next', [prompt('시작'), steps, prompt('다음'), ...large]);
    const event = prompt('<task-notification>done</task-notification>');
    write('resumed', [prompt('시작'), steps, event, ...many]);
    write('large-resumed', [prompt('시작'), steps, event, ...large]);
    write('emptied', [prompt('시작'), steps, model([{ name: 'update_steps', args: { steps: '[]' } }]), ...many]);
    const { tasks } = await fetchAntigravityTasks({ lookbackDays: 14, homeDir: home });
    const progress = (id) => tasks.find((task) => task.rawId === id).progress;
    assert.deepEqual(progress('long'), { done: 1, total: 2, currentStep: 'B', steps: [{ title: 'A', status: 'done' }, { title: 'B', status: 'active' }] });
    assert.equal(progress('next'), null);
    assert.deepEqual(progress('large'), progress('long'), 'the steps lie before what is read of the file');
    assert.equal(progress('large-next'), null);
    assert.equal(progress('resumed'), null);
    assert.equal(progress('large-resumed'), null);
    assert.deepEqual(progress('emptied'), progress('long'), 'an empty list changes nothing');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a quiet command is shown instead of the step, as it may be waiting for the user', async () => {
  const home = makeTempDir('agentclef-claude-quiet-');
  try {
    const file = path.join(home, 'projects', 'demo', 'quiet.jsonl');
    writeJsonl(file, [userSays('시작'), planCall({ items: [{ content: '배포 준비', status: 'in_progress' }] }),
      { type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'make deploy' } }] } }]);
    const shown = async () => (await fetchClaudeTasks({ lookbackDays: 14, homeDir: home })).tasks[0];
    assert.equal((await shown()).actionHighlight, '배포 준비');
    fs.utimesSync(file, new Date(), new Date(Date.now() - 60 * 1000));
    const quiet = await shown();
    assert.equal(quiet.statusBasis, 'estimate');
    assert.match(quiet.actionHighlight, /make deploy/);
    assert.equal(quiet.progress.total, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('steps keep their titles in every wording, and there is no list when one has none', () => {
  const agy = { title: 'title', done: 'done', active: 'in_progress' };
  assert.deepEqual(stepProgress([{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }, { title: 'C', status: 'pending' }], agy),
    { done: 1, total: 3, currentStep: 'B', steps: [{ title: 'A', status: 'done' }, { title: 'B', status: 'active' }, { title: 'C', status: 'pending' }] });
  assert.deepEqual(stepProgress([{ step: 'A', status: 'completed' }], { title: 'step', done: 'completed', active: 'in_progress' }),
    { done: 1, total: 1, currentStep: '', steps: [{ title: 'A', status: 'done' }] });
  assert.deepEqual(stepProgress([{ title: 'A', status: 'done' }, null, { title: 3 }], agy), { done: 1, total: 3, currentStep: '', steps: [] });
});

test('parseGitPorcelain parses branch, counts, and status codes accurately', () => {
  const sample = [
    '## main...origin/main',
    ' M public/app.js',
    'A  src/system.mjs',
    ' D old.txt',
    '?? notes.md',
  ].join('\n');

  const parsed = parseGitPorcelain(sample);
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.totalFiles, 4);
  assert.deepEqual(parsed.counts, { modified: 1, added: 1, deleted: 1, untracked: 1 });
  assert.deepEqual(
    parsed.files.map((f) => f.code),
    ['M', 'A', 'D', '?']
  );
});

test('getSystemMetrics returns valid CPU and RAM numbers', async () => {
  const m = await getSystemMetrics();
  assert.equal(typeof m.cpuPct, 'number');
  assert.ok(m.cpuPct >= 0 && m.cpuPct <= 100);
  assert.ok(m.memTotalGb > 0);
  assert.ok(m.memPct >= 0 && m.memPct <= 100);
});

test('Antigravity adapter keeps a quiet tool_call running and marks the approval as unconfirmed', async () => {
  const tmpHome = makeTempDir('agentclef-ag-approval-');
  try {
    const pastIso = new Date(Date.now() - 60 * 1000).toISOString();
    const tp = path.join(tmpHome, 'brain', 'conv-approval', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tp, [
      {
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: pastIso,
        content: '<USER_REQUEST>\npush 해줘\n</USER_REQUEST>',
      },
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: pastIso,
        content: '',
        tool_calls: [
          { name: 'update_focus', args: { focus: '"진행 중"' } },
          { name: 'run_command', args: { toolSummary: '"Push demo-app README update"' } },
        ],
      },
      // Sibling parallel tool (update_focus) already completed, while run_command is still waiting for approval
      {
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: pastIso,
        content: 'OK',
      },
    ]);
    // Backdate mtime by 60 seconds to simulate waiting on user approval prompt
    const pastDate = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(tp, pastDate, pastDate);

    const res = await fetchAntigravityTasks({ lookbackDays: 14, homeDir: tmpHome });
    assert.equal(res.tasks.length, 1);
    assert.equal(res.tasks[0].status, 'running');
    assert.equal(res.tasks[0].statusBasis, 'estimate');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Claude adapter marks a quiet tool_use as an estimate until the CLI confirms an approval prompt', async () => {
  const tmpHome = makeTempDir('agentclef-claude-approval-');
  try {
    const pastIso = new Date(Date.now() - 60 * 1000).toISOString();
    const fp = path.join(tmpHome, 'projects', 'demo', 'approval.jsonl');
    writeJsonl(fp, [
      { type: 'user', timestamp: pastIso, cwd: tmpHome, message: { content: '배포 스크립트 실행해줘' } },
      {
        type: 'assistant',
        timestamp: pastIso,
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              input: { command: 'git push origin main', description: 'Push commits to origin main' },
            },
          ],
        },
      },
    ]);
    const pastDate = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(fp, pastDate, pastDate);

    const quiet = await fetchClaudeTasks({ lookbackDays: 14, homeDir: tmpHome });
    assert.equal(quiet.tasks.length, 1);
    assert.equal(quiet.tasks[0].status, 'running');
    assert.equal(quiet.tasks[0].statusBasis, 'estimate');

    const agents = parseClaudeAgents(JSON.stringify([
      { sessionId: 'approval', pid: 1, status: 'waiting', waitingFor: 'permission prompt' },
    ]));
    const res = await fetchClaudeTasks({ lookbackDays: 14, homeDir: tmpHome, agents });
    assert.equal(res.tasks[0].status, 'attention');
    assert.equal(res.tasks[0].statusBasis, null);
    assert.equal(res.tasks[0].actionType, 'decision');
    assert.match(res.tasks[0].actionHighlight, /실행 승인 대기 중: Push commits to origin main/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Codex rollout summary detects pending function_call and clears it on function_call_output', () => {
  const tmpDir = makeTempDir('agentclef-codex-approval-');
  try {
    const fp = path.join(tmpDir, 'rollout.jsonl');
    const nowIso = new Date().toISOString();
    writeJsonl(fp, [
      { type: 'event_msg', timestamp: nowIso, payload: { type: 'user_message', message: '테스트 돌려줘' } },
      {
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'npm run deploy' }),
        },
      },
    ]);

    const pending = extractCodexRolloutSummary(fp);
    assert.equal(pending.lastEntryIsPendingTool, true);
    assert.equal(pending.pendingToolLabel, 'npm run deploy');

    // Append function_call_output -> no longer pending approval
    fs.appendFileSync(
      fp,
      JSON.stringify({ type: 'response_item', timestamp: nowIso, payload: { type: 'function_call_output', output: 'ok' } }) + '\n'
    );
    const cleared = extractCodexRolloutSummary(fp);
    assert.equal(cleared.lastEntryIsPendingTool, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('setup detects missing global rules for installed agents and applies them idempotently', () => {
  const tmpHome = makeTempDir('agentclef-setup-');
  try {
    // Simulate only Codex and Claude installed (Antigravity not installed)
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.codex', 'AGENTS.md'), '# Existing rule\n', 'utf8');

    const before = getSetupStatus({ homeDir: tmpHome });
    assert.equal(before.allConfigured, false);
    assert.deepEqual(before.missing, ['Codex', 'Claude']);

    const applied = applyGlobalRules({ homeDir: tmpHome });
    assert.equal(applied.updated.length, 2);
    assert.equal(applied.setup.allConfigured, true);
    assert.deepEqual(applied.setup.missing, []);

    const codexRules = fs.readFileSync(path.join(tmpHome, '.codex', 'AGENTS.md'), 'utf8');
    assert.match(codexRules, /# Existing rule/);
    assert.ok(codexRules.includes(RULE_MARKER));

    // Running again should be a no-op (idempotent)
    const second = applyGlobalRules({ homeDir: tmpHome });
    assert.equal(second.updated.length, 0);
    assert.equal(second.skipped.length, 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('isManagedWorktree allows only ~/.agentclef/worktrees paths and git diff rejects traversal', async () => {
  const base = path.join(os.tmpdir(), 'fake-agentclef-wt');
  assert.equal(isManagedWorktree(path.join(base, 'repo', 'feat-1'), base), true);
  assert.equal(isManagedWorktree(base, base), false);
  assert.equal(isManagedWorktree('/tmp/other-repo', base), false);

  const tmpRepo = makeTempDir('agentclef-diff-');
  try {
    fs.writeFileSync(path.join(tmpRepo, 'hello.txt'), 'line1\nline2\n', 'utf8');
    const preview = await getTaskGitFileDiff(tmpRepo, 'hello.txt');
    assert.equal(preview.source, 'untracked');
    assert.match(preview.diff, /\+line1/);

    await assert.rejects(() => getTaskGitFileDiff(tmpRepo, '../etc/passwd'), /작업 폴더 외부/);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('buildLaunchAgentPlist generates valid macOS launchd plist with node path and KeepAlive', () => {
  const plist = buildLaunchAgentPlist({
    nodePath: '/opt/homebrew/bin/node',
    projectRoot: '/tmp/agent-clef',
    port: 4173,
    envPath: '/opt/homebrew/bin:/usr/bin:/bin',
    logPath: '/tmp/agentclef.log',
  });
  assert.match(plist, /com\.agentclef\.dashboard/);
  assert.match(plist, /\/opt\/homebrew\/bin\/node/);
  assert.match(plist, /\/tmp\/agent-clef\/src\/server\.mjs/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
});

test('i18n dictionary has matching keys across ko, ja, and en', () => {
  const src = fs.readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');
  const win = {};
  new Function('window', src)(win);
  const { ko, ja, en } = win.AGENTCLEF_I18N;
  const koKeys = Object.keys(ko).sort();
  assert.deepEqual(Object.keys(ja).sort(), koKeys);
  assert.deepEqual(Object.keys(en).sort(), koKeys);
});

test('isAllowedLocalRequest blocks non-local hosts and cross-origin mutating requests', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST']) {
    for (const host of ['evil.example:4173', 'localhost:9999', 'localhost', '']) {
      assert.equal(isAllowedLocalRequest({ method, host, port: 4173 }), false, `${method} ${host}`);
    }
    assert.equal(isAllowedLocalRequest({ method, host: 'LOCALHOST:4173', port: 4173 }), true);
    assert.equal(isAllowedLocalRequest({ method, host: 'localhost', port: 80 }), true);
  }
  assert.equal(
    isAllowedLocalRequest({ method: 'POST', host: 'localhost:4173', origin: 'http://localhost:4173', port: 4173 }),
    true
  );
  assert.equal(
    isAllowedLocalRequest({ method: 'POST', host: '127.0.0.1:4173', origin: '', port: 4173 }),
    true
  );
  assert.equal(
    isAllowedLocalRequest({ method: 'POST', host: 'localhost:4173', origin: 'https://evil.example', port: 4173 }),
    false
  );
  assert.equal(
    isAllowedLocalRequest({ method: 'PATCH', host: 'evil.example:4173', origin: '', port: 4173 }),
    false
  );
  assert.equal(
    isAllowedLocalRequest({ method: 'GET', host: 'localhost:4173', origin: 'https://evil.example', port: 4173 }),
    true
  );
});

test('running detail ignores stale previous-turn assistant summary and shows active tool target', async () => {
  const tmpHome = makeTempDir('agentclef-ag-stale-');
  try {
    const convDir = path.join(tmpHome, 'brain', 'conv-stale-1', '.system_generated', 'logs');
    const transcript = path.join(convDir, 'transcript.jsonl');
    const nowIso = new Date().toISOString();

    writeJsonl(transcript, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: nowIso, content: '<USER_REQUEST>이전 작업 해줘</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', timestamp: nowIso, content: '이전 턴 작업 완료했습니다.' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: nowIso, content: '<USER_REQUEST>14일 지나면 사라지나?</USER_REQUEST>' },
      {
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'RUNNING',
        timestamp: nowIso,
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/src/adapters/antigravity.mjs' } }],
      },
    ]);

    const res = await fetchAntigravityTasks({ lookbackDays: 14, homeDir: tmpHome });
    assert.equal(res.tasks.length, 1);
    assert.equal(res.tasks[0].status, 'running');
    assert.equal(res.tasks[0].actionHighlight, '파일 확인 중 · antigravity.mjs');
    assert.ok(!res.tasks[0].actionHighlight.includes('이전 턴'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('subagent waiting stays running across Antigravity, Claude, and Codex (not misclassified as attention)', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmpHome = makeTempDir('agentclef-subagent-wait-');
  try {
    // 1) Antigravity: parent IDLE + not_fully_idle=1 + active child subagent
    const dbPath = path.join(tmpHome, 'conversation_summaries.db');
    execFileSync('python3', [
      '-c',
      `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("""
CREATE TABLE conversation_summaries (
  conversation_id TEXT, title TEXT, workspace_uris TEXT, status TEXT,
  parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER
)
""")
conn.execute("INSERT INTO conversation_summaries VALUES ('parent-1', '소개 페이지 구현', '[]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 1)")
conn.execute("INSERT INTO conversation_summaries VALUES ('child-1', 'Diff Reviewer', '[]', 'CASCADE_RUN_STATUS_RUNNING', 'parent-1', 1, 1)")
conn.commit()
conn.close()
`,
      dbPath,
    ]);

    const agDir = path.join(tmpHome, 'brain', 'parent-1', '.system_generated', 'logs');
    const agTranscript = path.join(agDir, 'transcript.jsonl');
    const oldTime = new Date(Date.now() - 120 * 1000);
    writeJsonl(agTranscript, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: oldTime.toISOString(), content: '<USER_REQUEST>구현해줘</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', timestamp: oldTime.toISOString(), content: '리뷰 결과를 기다리는 중입니다.' },
    ]);
    fs.utimesSync(agTranscript, oldTime, oldTime);

    const agRes = await fetchAntigravityTasks({ lookbackDays: 14, homeDir: tmpHome });
    assert.equal(agRes.tasks.length, 1);
    assert.equal(agRes.tasks[0].status, 'running');
    assert.match(agRes.tasks[0].actionHighlight, /하위 에이전트 대기 중 · Diff Reviewer/);
    assert.equal(agRes.tasks[0].workers[0].title, 'Diff Reviewer');
    assert.equal(agRes.tasks[0].workers[0].status, 'running');
    writeJsonl(path.join(tmpHome, 'brain', 'child-1', '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'SYSTEM_MESSAGE' },
      { type: 'USER_INPUT', parts: [{ text: '<system-reminder>notice</system-reminder>' }, { text: 'Review diff' }] },
      ...Array.from({ length: 125 }, () => ({ type: 'USER_INPUT', content: '<system-reminder>notice</system-reminder>' })),
    ]);
    const refreshed = await fetchAntigravityTasks({ homeDir: tmpHome });
    assert.equal(refreshed.tasks.length, 1);
    assert.equal(refreshed.tasks[0].workers[0].lastUserPrompt, 'Review diff');

    // 2) Claude: Task subagent running for 60s stays running (not awaiting approval)
    const claudeDir = path.join(tmpHome, 'claude', 'projects', 'demo');
    const claudeFile = path.join(claudeDir, 'sess-sub.jsonl');
    writeJsonl(claudeFile, [
      { type: 'user', timestamp: oldTime.toISOString(), cwd: '/tmp', message: { content: '리뷰 돌려줘' } },
      {
        type: 'assistant',
        timestamp: oldTime.toISOString(),
        message: { content: [{ type: 'tool_use', name: 'Task', input: { description: 'Diff review subagent' } }] },
      },
    ]);
    fs.utimesSync(claudeFile, oldTime, oldTime);

    const clRes = await fetchClaudeTasks({ lookbackDays: 14, homeDir: path.join(tmpHome, 'claude') });
    assert.equal(clRes.tasks.length, 1);
    assert.equal(clRes.tasks[0].status, 'running');
    assert.match(clRes.tasks[0].actionHighlight, /하위 에이전트 작업 대기 중/);

    // 3) Codex: wait_agent marks subagent wait, not approval wait
    const codexRollout = path.join(tmpHome, 'codex-wait.jsonl');
    writeJsonl(codexRollout, [
      { type: 'event_msg', timestamp: oldTime.toISOString(), payload: { type: 'user_message', message: '병렬 리뷰해줘' } },
      { type: 'response_item', timestamp: oldTime.toISOString(), payload: { type: 'function_call', name: 'wait_agent', arguments: '{}' } },
    ]);
    const cx = extractCodexRolloutSummary(codexRollout);
    assert.equal(cx.lastEntryIsSubagentWait, true);
    assert.equal(cx.lastEntryIsPendingTool, false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Claude links launch records and prefers the latest saved title over system messages', async t => {
  const homeDir = makeTempDir('clef-linked-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dir = path.join(homeDir, 'projects', 'demo');
  writeJsonl(path.join(dir, 'child.jsonl'), [
    { type: 'derived-from', sessions: [{ type: 'claude_code_session', via: 'launch', id: 'parent' }] },
    { type: 'custom-title', customTitle: 'Old' },
    { type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>Linked sessions</system-reminder>' },
      { type: 'text', text: 'Check PR' }] } },
    { type: 'user', message: { content: '<ci-monitor-event>Bot</ci-monitor-event>' } },
    { type: 'custom-title', customTitle: 'Review' },
  ]);
  writeJsonl(path.join(dir, 'child', 'subagents', 'agent-1.jsonl'), [
    { type: 'user', isSidechain: true, message: { content: 'Build' } },
  ]);
  const { tasks } = await fetchClaudeTasks({ homeDir });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].parentId, 'claude:parent');
  assert.equal(tasks[0].title, 'Review');
  assert.equal(tasks[0].lastUserPrompt, 'Check PR');
  assert.equal(tasks[0].workers[0].title, 'Build');
});

test('Codex reads spawn edges without exposing internal tasks or machine prompts', async t => {
  const homeDir = makeTempDir('clef-edges-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const { execFileSync } = await import('node:child_process');
  const file = path.join(homeDir, 'child.jsonl');
  const active = path.join(homeDir, 'active.jsonl');
  writeJsonl(active, [{ type: 'event_msg', payload: { type: 'task_started' } }]);
  writeJsonl(file, [
    { type: 'event_msg', payload: { type: 'user_message', message: 'Check tests' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Choose A or B? <!-- clef:status=decision | action=Choose -->' } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '<subagent_notification>ok</subagent_notification>' } },
  ]);
  execFileSync('python3', ['-c', `
import sqlite3,sys,time
db = sqlite3.connect(sys.argv[1])
db.execute("create table threads(id, name, title, updated_at, source, rollout_path)")
db.execute("create table thread_spawn_edges(parent_thread_id, child_thread_id)")
db.execute("insert into thread_spawn_edges values ('p','c')")
db.execute("insert into threads values ('p','Parent','old',?,null,null)", (time.time(),))
db.execute("insert into threads values ('c',null,'<environment_context>meta</environment_context>',?,?,?)", (time.time(),'{"subagent":{}}',sys.argv[2]))
db.execute("insert into thread_spawn_edges values ('p','old')")
db.execute("insert into threads values ('old',null,'Expired',?,?,null)", (time.time()-30*86400,'{"subagent":{}}'))
db.execute("insert into thread_spawn_edges values ('p','live')")
db.execute("insert into threads values ('live',null,'Running',?,?,?)", (time.time()-30*86400,'{"subagent":{}}',sys.argv[3]))
db.commit()`, path.join(homeDir, 'state_5.sqlite'), file, active]);
  const { tasks } = await fetchCodexTasks({ homeDir });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, 'Parent');
  assert.equal(tasks[0].workers.length, 2);
  assert.equal(tasks[0].workers.find(w => w.id === 'codex:live').status, 'running');
  const worker = tasks[0].workers.find(w => w.id === 'codex:c');
  assert.equal(worker.title, 'Check tests');
  assert.equal(worker.lastUserPrompt, 'Check tests');
  assert.equal(worker.actionType, 'decision');
});

test('explicit worker states survive grouping and acknowledgement only covers the observed update', async () => {
  const { workerState } = await import('../src/adapters/family.mjs');
  const { applyTaskMeta } = await import('../src/adapters/index.mjs');
  for (const key of ['decision', 'blocked', 'review', 'waiting']) {
    const state = workerState('attention', analyzeAssistantMessage(`<!-- clef:status=${key} | action=Example -->`));
    assert.equal(state.status, key === 'waiting' ? 'waiting' : 'attention');
    assert.equal(state.actionType, key);
    const store = { taskMeta: { child: { acknowledgedAt: 10 } } };
    const task = { id: 'root', workers: [{ id: 'child', ...state, updatedAt: 10 }] };
    assert.equal(applyTaskMeta(task, store).workers[0].status, 'done');
    task.workers[0].updatedAt++;
    assert.equal(applyTaskMeta(task, store).workers[0].status, state.status);
  }
  assert.equal(workerState('done', {}, false, true).status, 'unknown');
});

test('task notifications resume Claude and Antigravity without replacing the last instruction', async t => {
  const homeDir = makeTempDir('clef-resume-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const notice = '<task-notification>finished</task-notification>';
  for (const [id, text] of [['wake', notice], ['passive', '<system-reminder>info</system-reminder>']]) {
    writeJsonl(path.join(homeDir, 'projects', 'demo', id + '.jsonl'), [
      { type: 'user', message: { content: 'Run tests' } },
      { type: 'assistant', message: { content: 'Done' } },
      { type: 'user', message: { content: [{ type: 'text', text }] } },
    ]);
    writeJsonl(path.join(homeDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', content: 'Run tests' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Done' },
      { type: 'USER_INPUT', content: text },
    ]);
  }
  for (const fetch of [fetchClaudeTasks, fetchAntigravityTasks]) {
    const { tasks } = await fetch({ homeDir });
    assert.equal(tasks.length, 2);
    for (const item of tasks) {
      assert.equal(item.status, item.rawId === 'wake' ? 'running' : 'attention', item.id);
      assert.equal(item.lastUserPrompt, 'Run tests');
      assert.equal(item.recentTurns.at(-1).role, 'assistant');
    }
  }
});

test('Claude separates stale tools, current work, explicit questions and historical errors', async t => {
  const homeDir = makeTempDir('clef-stale-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dir = path.join(homeDir, 'projects', 'demo');
  const user = { type: 'user', message: { content: 'Check' } };
  const answer = content => ({ type: 'assistant', message: { content } });
  writeJsonl(path.join(dir, 'root.jsonl'), [user, answer('Done')]);
  for (const [name, hours, entry] of [
    ['stale', 10, answer([{ type: 'tool_use', name: 'Bash' }])],
    ['fresh', 0, answer([{ type: 'tool_use', name: 'Bash' }])],
    ['ask', 0, answer([{ type: 'tool_use', name: 'AskUserQuestion' }])],
    ['error', 120, { type: 'system', isApiErrorMessage: true, content: 'API error' }],
    ['report', 0, answer('Should the cache be bounded?')],
  ]) {
    const file = path.join(dir, 'root', 'subagents', 'agent-' + name + '.jsonl');
    writeJsonl(file, [user, entry]);
    const date = new Date(Date.now() - hours * 3600000);
    fs.utimesSync(file, date, date);
  }
  const { tasks: [root] } = await fetchClaudeTasks({ homeDir });
  const worker = name => root.workers.find(w => w.id.endsWith('agent-' + name + '.jsonl'));
  assert.equal(worker('stale').status, 'unknown');
  assert.equal(worker('fresh').status, 'running');
  assert.equal(worker('ask').actionType, 'decision');
  assert.equal(worker('error').status, 'done');
  assert.equal(worker('report').status, 'done');
  assert.equal(analyzeAssistantMessage('Should the cache be bounded?').actionType, 'decision');
});

test('only machine envelopes are removed from user instructions', async () => {
  const { instruction, workerState } = await import('../src/adapters/family.mjs');
  for (const raw of ['왜 `<system-reminder>` 태그가 보이지? 고쳐줘', '예시 <system-reminder>내용</system-reminder> 확인',
    '<system-reminder> 태그를 설명해줘', '예시 <USER_REQUEST>문장</USER_REQUEST> 유지']) {
    assert.equal(instruction(raw), raw);
  }
  assert.equal(instruction('<system-reminder>meta</system-reminder>\nFix this'), 'Fix this');
  const note = '<system-reminder>meta</system-reminder>';
  assert.equal(instruction(note + ' Fix this\n' + note), 'Fix this');
  assert.equal(instruction(note + 'Fix this\nand that\n' + note), 'Fix this\nand that');
  assert.equal(instruction(note + '<task-notification>done</task-notification>'), '');
  assert.equal(instruction('<USER_REQUEST>Fix</USER_REQUEST><ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>'), 'Fix');
  assert.equal(workerState('done', {}, true, false).status, 'done');
  assert.equal(workerState('attention', {}, true, false).actionType, 'blocked');
});

test('wrapped replies show answers and omit conversation metadata', async () => {
  const { instruction } = await import('../src/adapters/family.mjs');
  const reply = JSON.stringify([{ questionItemId: 'abc', question: 'Which?', answer: 'First' }, { answer: 'Next' }]);
  assert.equal(instruction('<send_user_message_question_reply>' + reply + '</send_user_message_question_reply>'), 'First\nNext');
  assert.equal(instruction('<USER_REQUEST>Fix</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>config</USER_SETTINGS_CHANGE>'), 'Fix');
  assert.equal(instruction('Explain <USER_REQUEST>Fix</USER_REQUEST>'), 'Explain <USER_REQUEST>Fix</USER_REQUEST>');
});

test('a CI event, a mixed notification and a submitted reminder resume Claude, a passive reminder does not', async t => {
  const { resumesTurn } = await import('../src/adapters/family.mjs');
  const homeDir = makeTempDir('clef-events-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const note = '<system-reminder>info</system-reminder>';
  const done = '<task-notification>finished</task-notification>';
  const cases = {
    ci: [{ message: { content: '<ci-monitor-event>failed</ci-monitor-event>' } }, 'running'],
    before: [{ message: { content: note + '\n' + done } }, 'running'],
    after: [{ message: { content: done + '\n' + note } }, 'running'],
    submitted: [{ promptSource: 'sdk', message: { content: [{ type: 'text', text: note }] } }, 'running'],
    passive: [{ message: { content: note } }, 'attention'],
    meta: [{ isMeta: true, promptSource: 'sdk', message: { content: note } }, 'attention'],
  };
  for (const [id, [entry]] of Object.entries(cases)) {
    writeJsonl(path.join(homeDir, 'projects', 'demo', id + '.jsonl'), [
      { type: 'user', message: { content: 'Run tests' } },
      { type: 'assistant', message: { content: 'Done' } },
      { type: 'user', ...entry },
    ]);
  }
  const { tasks } = await fetchClaudeTasks({ homeDir });
  assert.equal(tasks.length, Object.keys(cases).length);
  for (const item of tasks) {
    assert.equal(item.status, cases[item.rawId][1], item.rawId);
    assert.equal(item.lastUserPrompt, 'Run tests', item.rawId);
  }
  assert.equal(resumesTurn('<system-reminder>\n' + done + '\n</system-reminder>'), false);
  assert.equal(resumesTurn(done + '\nFix this'), false);
});

test('a live Codex descendant stays visible when the sessions between it and the root expired', async t => {
  const homeDir = makeTempDir('clef-chain-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const { execFileSync } = await import('node:child_process');
  const file = path.join(homeDir, 'live.jsonl');
  writeJsonl(file, [{ type: 'event_msg', payload: { type: 'task_started' } }]);
  execFileSync('python3', ['-c', `
import sqlite3,sys,time
db = sqlite3.connect(sys.argv[1])
now = time.time()
sub = '{"subagent":{}}'
db.execute("create table threads(id, title, updated_at, source, rollout_path)")
db.execute("create table thread_spawn_edges(parent_thread_id, child_thread_id)")
db.executemany("insert into thread_spawn_edges values (?,?)", [('root','old1'), ('old1','old2'), ('old2','live')])
db.executemany("insert into threads values (?,?,?,?,?)", [('root','Root',now,None,None),
  ('old1','Old',now-30*86400,sub,None), ('old2','Old',now-30*86400,sub,None), ('live','Live',now,sub,sys.argv[2])])
db.commit()`, path.join(homeDir, 'state_5.sqlite'), file]);
  const { tasks } = await fetchCodexTasks({ homeDir });
  assert.deepEqual(tasks.map(task => task.id), ['codex:root']);
  assert.deepEqual(tasks[0].workers.map(w => [w.id, w.parentId, w.status]), [['codex:live', 'codex:root', 'running']]);
});

test('instructions the user wrote with markup or a familiar heading are kept, real preambles are not', async t => {
  const { instruction } = await import('../src/adapters/family.mjs');
  const homeDir = makeTempDir('clef-markup-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const typed = ['<instructions>\nRefactor the parser\n</instructions>', '<instructions>\nDelete nothing\n</instructions>\nGo ahead',
    '# AGENTS.md instructions are wrong, fix them', '# Files mentioned by the user:\nplease tidy this list'];
  typed.forEach((text, i) => {
    assert.equal(instruction(text), text);
    writeJsonl(path.join(homeDir, 'projects', 'demo', i + '.jsonl'), [
      { type: 'user', message: { content: 'First job' } }, { type: 'assistant', message: { content: 'Done.' } },
      { type: 'user', message: { content: text } },
    ]);
  });
  const { tasks } = await fetchClaudeTasks({ homeDir });
  assert.equal(tasks.length, typed.length);
  for (const item of tasks) {
    assert.equal(item.status, 'running', item.rawId);
    assert.notEqual(item.lastUserPrompt, 'First job', item.rawId);
  }
  const preamble = '# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>\nBe brief\n</INSTRUCTIONS>';
  assert.equal(instruction(preamble), '');
  assert.equal(instruction(preamble + '\n<environment_context>x</environment_context>'), '');
  assert.equal(instruction('# Files mentioned by the user:\n\n## a.js: /a.js\n\n## My request for Codex:\nFix it\n## My request:\nkeep this'),
    'Fix it\n## My request:\nkeep this');
});

test('long input with tags that never close is cleaned quickly', async () => {
  const { instruction } = await import('../src/adapters/family.mjs');
  for (const line of ['<system-reminder\n', '<system-reminder>\n', '<system-reminder>\n<task-notification>\n']) {
    const text = line.repeat(20000);
    const start = performance.now();
    assert.equal(instruction(text), text.trim());
    assert.ok(performance.now() - start < 1000, JSON.stringify(line));
  }
});

test('Antigravity shows only the wrapped request, whatever surrounds it', async t => {
  const homeDir = makeTempDir('clef-wrapped-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const request = '<USER_REQUEST>\nFix login\n</USER_REQUEST>';
  const cases = { after: request + '\n<ACTIVE_DOCUMENT>\n/x.js\n</ACTIVE_DOCUMENT>', before: 'Context line\n' + request };
  for (const [id, content] of Object.entries(cases)) {
    writeJsonl(path.join(homeDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [{ type: 'USER_INPUT', content }]);
  }
  const { tasks } = await fetchAntigravityTasks({ homeDir });
  assert.deepEqual(tasks.map(item => [item.title, item.lastUserPrompt]), [['Fix login', 'Fix login'], ['Fix login', 'Fix login']]);
});

test('an unreadable subagents folder is reported without hiding any session', { skip: process.getuid?.() === 0 }, async t => {
  const homeDir = makeTempDir('clef-locked-');
  const dir = path.join(homeDir, 'projects', 'demo');
  const locked = path.join(dir, 'a', 'subagents');
  t.after(() => { fs.chmodSync(locked, 0o755); fs.rmSync(homeDir, { recursive: true, force: true }); });
  for (const id of ['a', 'b', 'c']) writeJsonl(path.join(dir, id + '.jsonl'), [{ type: 'user', message: { content: 'Go' } }]);
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0);
  fs.mkdirSync(path.join(dir, 'b'));
  fs.writeFileSync(path.join(dir, 'b', 'subagents'), 'a file, not a folder');
  const result = await fetchClaudeTasks({ homeDir });
  assert.equal(result.tasks.length, 3);
  assert.equal(result.state, 'partial');
  assert.equal(result.reasonCode, 'permission');
});

test('refreshing more files than the cache limit does not parse them all again', async t => {
  const { cachedByFile } = await import('../src/adapters/utils.mjs');
  const dir = makeTempDir('clef-cache-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = Array.from({ length: 450 }, (_, i) => path.join(dir, String(i)));
  for (const file of files) fs.writeFileSync(file, 'x');
  let parsed = 0;
  const refresh = () => {
    parsed = 0;
    for (const file of files) cachedByFile(file, () => ({ n: ++parsed }));
    return parsed;
  };
  assert.equal(refresh(), 450);
  assert.equal(refresh(), 0);
  const later = Date.now() + 3600000;
  t.mock.method(Date, 'now', () => later);
  cachedByFile(files[449], () => ({}));
  assert.ok(refresh() > 0, 'files nobody asked for are dropped again');
});

test('an Antigravity child is not running forever on a stale summary', async t => {
  const { execFileSync } = await import('node:child_process');
  const homeDir = makeTempDir('clef-flags-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const write = (id, hours) => {
    const file = path.join(homeDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(file, [{ type: 'USER_INPUT', content: 'Go' }, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Done' }]);
    const date = new Date(Date.now() - hours * 3600000);
    fs.utimesSync(file, date, date);
  };
  write('old', 120);
  write('expired', 480);
  write('recent', 0.1);
  execFileSync('python3', ['-c', `
import sqlite3,sys
db = sqlite3.connect(sys.argv[1])
db.execute("create table conversation_summaries(conversation_id, title, workspace_uris, status, parent_conversation_id, nesting_depth, not_fully_idle)")
db.executemany("insert into conversation_summaries values (?,?,'[]',?,?,?,?)", [
  ('old','Old','CASCADE_RUN_STATUS_IDLE','',0,0), ('recent','Recent','CASCADE_RUN_STATUS_IDLE','',0,0),
  ('missing','A','CASCADE_RUN_STATUS_RUNNING','old',1,1), ('expired','B','CASCADE_RUN_STATUS_IDLE','old',1,1),
  ('starting','C','CASCADE_RUN_STATUS_RUNNING','recent',1,1)])
db.commit()`, path.join(homeDir, 'conversation_summaries.db')]);
  const { tasks } = await fetchAntigravityTasks({ homeDir });
  const states = id => tasks.find(item => item.rawId === id).workers.map(w => w.status);
  assert.deepEqual(states('old'), ['unknown', 'unknown']);
  assert.deepEqual(states('recent'), ['running']);
});

test('many Codex descendants with very long prompts do not fail the source', async t => {
  const { execFileSync } = await import('node:child_process');
  const homeDir = makeTempDir('clef-long-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  execFileSync('python3', ['-c', `
import sqlite3,sys,time
db = sqlite3.connect(sys.argv[1])
now = time.time()
db.execute("create table threads(id, title, first_user_message, updated_at, source)")
db.execute("create table thread_spawn_edges(parent_thread_id, child_thread_id)")
db.execute("insert into threads values ('root','Root','x',?,null)", (now,))
for i in range(300):
  db.execute("insert into thread_spawn_edges values ('root',?)", (str(i),))
  db.execute("insert into threads values (?,?,?,?,?)", (str(i), 'Child', 'z' * 30000, now - (0 if i == 7 else 90*86400), '{"subagent":{}}'))
db.commit()`, path.join(homeDir, 'state_5.sqlite')]);
  const { state, tasks } = await fetchCodexTasks({ homeDir });
  assert.equal(state, 'ok');
  assert.deepEqual(tasks.map(item => item.id), ['codex:root']);
  assert.deepEqual(tasks[0].workers.map(w => w.id), ['codex:7']);
});

test('a Codex title shows the request after long project instructions or a long file list', async t => {
  const { execFileSync } = await import('node:child_process');
  const homeDir = makeTempDir('clef-preamble-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  execFileSync('python3', ['-c', `
import sqlite3,sys,time
db = sqlite3.connect(sys.argv[1])
now = time.time()
rules = '# AGENTS.md instructions for /w\\n\\n<INSTRUCTIONS>\\n' + 'rule\\n' * 6000 + '</INSTRUCTIONS>\\n'
files = '# Files mentioned by the user:\\n\\n' + '## a.js: /a.js\\n' * 2000 + '\\n## My request for Codex:\\n'
db.execute("create table threads(id, title, first_user_message, updated_at, source)")
db.execute("create table thread_spawn_edges(parent_thread_id, child_thread_id)")
for id, text in [('rules', rules + 'Fix it'), ('files', files + 'Fix it' + ' now' * 5000), ('only', rules)]:
  db.execute("insert into threads values (?,?,?,?,null)", (id, text, text, now))
for i in range(300):
  db.execute("insert into thread_spawn_edges values ('rules',?)", (str(i),))
  db.execute("insert into threads values (?,?,?,?,?)", (str(i), 'Child', '\\uac00' * 50000, now, '{"subagent":{}}'))
db.commit()`, path.join(homeDir, 'state_5.sqlite')]);
  const { state, reason, tasks } = await fetchCodexTasks({ homeDir });
  assert.equal(state, 'ok', reason);
  const titles = Object.fromEntries(tasks.map(item => [item.rawId, item.title]));
  assert.equal(titles.rules, 'Fix it');
  assert.match(titles.files, /^Fix it now/);
  assert.doesNotMatch(titles.only, /AGENTS|INSTRUCTIONS|rule/);
  assert.equal(tasks.find(item => item.rawId === 'rules').workers.length, 300);

  // Sorting that much must not go through a temporary file, which a busy disk can hold up.
  // This stands in for a disk that refuses: a query that sorts ends unless sorting stays in memory.
  fs.writeFileSync(path.join(homeDir, 'sitecustomize.py'), `
import sqlite3, sys
class Cursor(sqlite3.Cursor):
  def execute(self, sql, *args):
    if 'ORDER BY' in sql:
      open(${JSON.stringify(path.join(homeDir, 'sorted'))}, 'a').close()
      if tuple(super().execute('PRAGMA temp_store').fetchone())[0] != 2: sys.exit('sorting may use a file')
    return super().execute(sql, *args)
class Connection(sqlite3.Connection):
  def cursor(self, factory=Cursor): return super().cursor(factory)
connect = sqlite3.connect
sqlite3.connect = lambda *args, **options: connect(*args, factory=Connection, **options)
`);
  const { PYTHONPATH } = process.env;
  t.after(() => { if (PYTHONPATH === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = PYTHONPATH; });
  process.env.PYTHONPATH = homeDir;
  const limited = await fetchCodexTasks({ homeDir });
  assert.equal(limited.state, 'ok', JSON.stringify(limited.reasonCode));
  assert.equal(limited.tasks.length, tasks.length);
  assert.ok(fs.existsSync(path.join(homeDir, 'sorted')), 'the stand-in was used');
});

// How each source records a prompt and a reply.
const at = '2026-01-02T03:04:05Z';
const SOURCES = {
  Claude: { read: readClaudeConversation,
    user: (text) => ({ type: 'user', timestamp: at, message: { role: 'user', content: text } }),
    reply: (text) => ({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text }] } }) },
  Codex: { read: readCodexConversation,
    user: (message) => ({ type: 'event_msg', timestamp: at, payload: { type: 'user_message', message } }),
    reply: (message) => ({ type: 'event_msg', timestamp: at, payload: { type: 'agent_message', message } }) },
  Antigravity: { read: readAntigravityConversation,
    user: (text) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: at, content: `<USER_REQUEST>${text}</USER_REQUEST>` }),
    reply: (content) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: at, content }) },
};

for (const [name, { read, user, reply }] of Object.entries(SOURCES)) {
  test(`${name} conversation keeps full text and line breaks, the latest 50 messages and the length limit`, async (t) => {
    const dir = makeTempDir('clef-conversation-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'log.jsonl');
    const long = '제목\n\n- 하나\n    들여쓴 줄\n```js\nconst a = "<b>";\n```\n' + '끝 '.repeat(300) + '.';
    writeJsonl(file, [user('첫째\n둘째'), reply(long + '\n<!-- clef:status=review | summary=x -->'), reply('```\nonly code\n```')]);
    let { turns, failed } = await read(file);
    assert.equal(failed, null);
    assert.deepEqual(turns.map((x) => [x.role, x.text]),
      [['user', '첫째\n둘째'], ['assistant', long], ['assistant', '```\nonly code\n```']]);
    assert.match(turns[0].time, /^\d\d:\d\d:\d\d$/);

    // The limit falls inside an emoji, which must not be cut in half.
    writeJsonl(file, [reply('a'.repeat(20000)), reply('a'.repeat(19999) + '😀 tail')]);
    ({ turns } = await read(file));
    assert.deepEqual(turns.map((x) => [x.text.length, Boolean(x.truncated)]), [[20000, false], [19999, true]]);

    writeJsonl(file, Array.from({ length: 70 }, (_, i) => (i % 2 ? reply : user)(`m${i} ` + 'x'.repeat(3000))));
    ({ turns } = await read(file));
    assert.equal(turns.length, 50);
    assert.deepEqual([turns[0], turns[49]].map((x) => x.text.split(' ')[0]), ['m20', 'm69']);

    assert.equal((await read(path.join(dir, 'gone.jsonl'))).failed, 'ENOENT');
    fs.writeFileSync(file, '');
    assert.deepEqual(await read(file), { turns: [], failed: null, partial: false });
    writeJsonl(file, Array.from({ length: 12 }, () => ({ kind: 'new-format' })));
    assert.equal((await read(file)).failed, 'format', 'an unknown format is not an empty conversation');
  });
}

test('conversations follow the same rules as the card: no machine prompts, subagents, tools or copies', async (t) => {
  const dir = makeTempDir('clef-conversation-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log.jsonl');
  const texts = async (name, records) => {
    writeJsonl(file, records);
    return (await SOURCES[name].read(file)).turns.map((x) => x.text);
  };
  const { Claude, Codex, Antigravity } = SOURCES;

  const sidechain = { ...Claude.reply('subagent'), isSidechain: true };
  const plan = { type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'ExitPlanMode', input: { plan: '# Plan\n1. a' } }] } };
  assert.deepEqual(await texts('Claude', [Claude.user('ask'), { ...Claude.user('reminder'), isMeta: true }, sidechain,
    Claude.user('<task-notification>done</task-notification>'), Claude.user('[Request interrupted by user]'),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'output' }] } }, plan]), ['ask', '# Plan\n1. a']);
  assert.deepEqual(await texts('Claude', [sidechain]), ['subagent'], 'a file of its own shows its turns');
  writeJsonl(file, [{ type: 'assistant', message: { content: 42 } }]);
  assert.equal(Claude.read(file).failed, 'format');

  const copies = [Codex.reply('same\ntext'),
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ text: 'same\ntext' }] } } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'same\ntext' }] } }];
  assert.deepEqual(await texts('Codex', [Codex.user('ask'), Codex.user('<environment_context>x</environment_context>'),
    { type: 'response_item', payload: { type: 'function_call_output', output: 'output' } }, ...copies]), ['ask', 'same\ntext']);

  assert.deepEqual(await texts('Antigravity', [Antigravity.user('ask'),
    { type: 'GENERIC', source: 'MODEL', content: 'tool output' }, Antigravity.reply('answer')]), ['ask', 'answer']);
});

test('a task that has no transcript yet shows what its run knows', async () => {
  const run = { prompt: 'do\nthis', startedAt: Date.now(), lastMessage: '' };
  assert.deepEqual((await readConversation({ agent: 'Claude', liveRun: run })).turns.map((x) => [x.role, x.text]), [['user', 'do\nthis']]);
  assert.deepEqual(await readConversation({ agent: 'Codex' }), { turns: [], failed: null });
});

test('a message in an unknown format is reported next to the ones that can be read', (t) => {
  const dir = makeTempDir('clef-conversation-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log.jsonl');
  const { user, reply, read } = SOURCES.Claude;
  for (const [broken, partial] of [
    [{ type: 'assistant', message: { content: { v2: 'x' } } }, true],
    [{ type: 'assistant_v2', uuid: 'u', message: { role: 'assistant', content: 'x' } }, true],
    [{ type: 'assistant', isSidechain: true, message: { content: { v2: 'x' } } }, false],
  ]) {
    writeJsonl(file, [user('one'), reply('two'), user('three'), broken]);
    const result = read(file);
    assert.deepEqual([result.turns.length, result.failed, result.partial], [3, null, partial]);
  }
  writeJsonl(file, [{ type: 'assistant', message: { content: 42 } }, ...Array.from({ length: 50 }, (_, i) => reply('m' + i))]);
  assert.equal(read(file).partial, false, 'older than what is shown');
});

test('reading stops at its limit and says so, and a large subagent-only record is still shown', (t) => {
  const dir = makeTempDir('clef-conversation-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log.jsonl');
  const { user, reply, read } = SOURCES.Claude;
  const output = { type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(1200000) }] } };
  writeJsonl(file, [user('far back'), ...Array(30).fill(output)]);
  assert.deepEqual([read(file).turns, read(file).failed], [[], 'format']);
  writeJsonl(file, Array(30).fill({ ...reply('y'.repeat(1200000)), isSidechain: true }));
  assert.ok(read(file).turns.length > 20);
});

test('copies in a Codex record neither use up the 50 messages nor differ by a status tag', async (t) => {
  const dir = makeTempDir('clef-conversation-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log.jsonl');
  const { reply, read } = SOURCES.Codex;
  writeJsonl(file, Array.from({ length: 60 }, (_, i) => {
    const text = `m${i} ` + 'x'.repeat(3000);
    return [reply(text + '\n<!-- clef:status=review | summary=x -->'),
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ text }] } } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }];
  }).flat());
  const { turns } = await read(file);
  assert.deepEqual([turns.length, turns[0].text.split(' ')[0], turns[49].text.split(' ')[0]], [50, 'm10', 'm59']);
});

test('an API error is not part of the Claude conversation, like on the card', (t) => {
  const dir = makeTempDir('clef-conversation-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log.jsonl');
  const { user, reply, read } = SOURCES.Claude;
  writeJsonl(file, [user('ask'), { ...reply('API Error: 500'), isApiErrorMessage: true }]);
  assert.deepEqual(read(file).turns.map((x) => x.text), ['ask']);
});

test('collected tasks of every source lead to their full conversation', async (t) => {
  const homeDir = makeTempDir('clef-conversation-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const { execFileSync } = await import('node:child_process');
  const { Claude, Codex, Antigravity } = SOURCES;
  const long = 'line 1\n' + 'x'.repeat(500);
  writeJsonl(path.join(homeDir, 'projects', 'demo', 'a.jsonl'), [Claude.user('ask'), Claude.reply(long)]);
  writeJsonl(path.join(homeDir, 'brain', 'a', '.system_generated', 'logs', 'transcript.jsonl'), [Antigravity.user('ask'), Antigravity.reply(long)]);
  const rollout = path.join(homeDir, 'rollout.jsonl');
  writeJsonl(rollout, [Codex.user('ask'), Codex.reply(long)]);
  execFileSync('python3', ['-c', `
import sqlite3,sys,time
db = sqlite3.connect(sys.argv[1])
db.execute("create table threads(id, title, updated_at, source, rollout_path)")
db.execute("insert into threads values ('a','T',?,null,?)", (time.time(), sys.argv[2]))
db.commit()`, path.join(homeDir, 'state_5.sqlite'), rollout]);
  for (const collect of [fetchClaudeTasks, fetchCodexTasks, fetchAntigravityTasks]) {
    const { tasks: [task] } = await collect({ homeDir });
    assert.deepEqual((await readConversation(task)).turns.map((x) => x.text), ['ask', long], task.agent);
    assert.ok(task.recentTurns.every((x) => x.text.length <= 280), 'the list stays short');
  }
  // The record exists before the first prompt is written to it.
  writeJsonl(path.join(homeDir, 'projects', 'demo', 'a.jsonl'), [{ type: 'custom-title', customTitle: 'T' }]);
  const { tasks: [task] } = await fetchClaudeTasks({ homeDir });
  assert.deepEqual((await readConversation({ ...task, liveRun: { prompt: 'just sent' } })).turns.map((x) => x.text), ['just sent']);
});

test('the folder picker returns the exact path, opens once at a time and tells cancel from failure', async () => {
  const calls = [];
  const pick = () => pickFolder({ platform: 'darwin', run: (cmd, args, done) => { calls.push({ cmd, args, done }); } });
  const both = [pick(), pick()];
  assert.equal(calls.length, 1, 'a second request shares the open dialog');
  assert.equal(calls[0].cmd, 'osascript');
  assert.deepEqual(calls[0].args, ['-e', 'activate', '-e', 'POSIX path of (choose folder)']);
  calls[0].done(null, '/Users/me/내 프로젝트/my repo /\n', '');
  assert.deepEqual(await Promise.all(both), Array(2).fill('/Users/me/내 프로젝트/my repo '));

  const root = pick();
  calls[1].done(null, '/\n', '');
  assert.equal(await root, '/');
  const cancelled = pick();
  calls[2].done(new Error('exit 1'), '', 'execution error: 사용자가 취소함. (-128)\n');
  assert.equal(await cancelled, null);
  const failed = pick();
  calls[3].done(new Error('no display'), '', '');
  await assert.rejects(failed, /no display/);
  // The path box holds one line, so this would turn into the path of another folder.
  for (const name of ['a\nb', 'a\rb', 'a\n']) {
    const broken = pick();
    calls.at(-1).done(null, `/Users/me/${name}/\n`, '');
    await assert.rejects(broken, /line break/, JSON.stringify(name));
  }
  await assert.rejects(pickFolder({ platform: 'linux', run: () => assert.fail('no dialog') }), /macOS/);
});

test('Claude shows a session recorded in two folders once, from its latest record', async t => {
  const homeDir = makeTempDir('clef-moved-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const record = (folder, id, text, hoursAgo) => {
    const file = path.join(homeDir, 'projects', folder, id + '.jsonl');
    writeJsonl(file, text ? [
      { type: 'user', message: { content: '질문' } },
      { type: 'assistant', message: { content: [{ type: 'text', text }] } },
    ] : [{ type: 'relocated', sessionId: id }, { type: 'custom-title', customTitle: '제목' }]);
    const time = new Date(Date.now() - hoursAgo * 3600_000);
    fs.utimesSync(file, time, time);
    return file;
  };
  // The latest record comes last in one pair and first in the other: the folder name must not matter.
  const files = [record('a', 'one', '옛 답변', 25), record('b', 'one', '새 답변', 1),
    record('a', 'two', '새 답변', 1), record('b', 'two', '옛 답변', 25),
    // A record that holds only a title does not hide the one with the conversation.
    record('a', 'three', '', 1), record('b', 'three', '새 답변', 2)];
  const before = files.map(file => fs.readFileSync(file, 'utf8'));

  const { tasks } = await fetchClaudeTasks({ homeDir, agents: null });
  assert.deepEqual(tasks.map(task => [task.id, task.summary, task.status]).sort(), [
    ['claude:one', '새 답변', 'attention'], ['claude:three', '새 답변', 'attention'], ['claude:two', '새 답변', 'attention']]);
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), before);
});

test('Claude keeps showing a subagent that writes to the folder its session has left', async t => {
  const homeDir = makeTempDir('clef-moved-worker-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const write = (file, text, minutesAgo) => {
    const full = path.join(homeDir, 'projects', file);
    writeJsonl(full, [{ type: 'user', message: { content: text } }]);
    const time = new Date(Date.now() - minutesAgo * 60_000);
    fs.utimesSync(full, time, time);
  };
  write('old/s.jsonl', '질문', 60);
  write('new/s.jsonl', '질문', 1);
  write('old/s/subagents/agent-1.jsonl', '옛 폴더에서 진행', 0);
  write('old/s/subagents/agent-2.jsonl', '옛 사본', 50);
  write('new/s/subagents/agent-2.jsonl', '새 사본', 0);

  const { tasks } = await fetchClaudeTasks({ homeDir, agents: null });
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].workers.map(worker => [worker.title, worker.status]).sort(),
    [['새 사본', 'running'], ['옛 폴더에서 진행', 'running']]);
});

test('bookkeeping added to the old record of a moved Claude session does not bring its old state back', async t => {
  const homeDir = makeTempDir('clef-moved-late-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const at = minutesAgo => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const old = path.join(homeDir, 'projects', 'old', 's.jsonl');
  const moved = path.join(homeDir, 'projects', 'new', 's.jsonl');
  const question = { type: 'user', timestamp: at(60), message: { content: '질문' } };
  writeJsonl(old, [question]); // an unfinished turn, which would show as running
  writeJsonl(moved, [question, { type: 'assistant', timestamp: at(30), message: { content: [{ type: 'text', text: '새 답변' }] } }]);

  // Written in turns, as happened when each change of state notified again.
  for (let i = 1; i <= 6; i++) {
    const file = i % 2 ? old : moved;
    fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: '제목' }) + '\n');
    const time = new Date(Date.now() - 60_000 + i * 1000);
    fs.utimesSync(file, time, time);
    const { tasks } = await fetchClaudeTasks({ homeDir, agents: null });
    assert.deepEqual(tasks.map(task => [task.summary, task.status]), [['새 답변', 'attention']]);
  }

  // Neither does a turn dated later than its file, by a clock that was ahead.
  const ahead = fs.readFileSync(old, 'utf8');
  writeJsonl(old, [{ ...question, timestamp: at(-600) }]);
  const before = new Date(Date.now() - 40 * 60_000);
  fs.utimesSync(old, before, before);
  const { tasks: shown } = await fetchClaudeTasks({ homeDir, agents: null });
  assert.deepEqual(shown.map(task => [task.summary, task.status]), [['새 답변', 'attention']]);
  fs.writeFileSync(old, ahead);

  // A turn that really goes on there counts.
  fs.appendFileSync(old, JSON.stringify({ type: 'user', timestamp: at(0), message: { content: '이어서' } }) + '\n');
  const { tasks } = await fetchClaudeTasks({ homeDir, agents: null });
  assert.deepEqual(tasks.map(task => [task.lastUserPrompt, task.status]), [['이어서', 'running']]);
});

test('old records of moved Claude sessions do not use up the 40 cards', async t => {
  const homeDir = makeTempDir('clef-moved-limit-');
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const write = (folder, id, minutesAgo) => {
    const file = path.join(homeDir, 'projects', folder, id + '.jsonl');
    writeJsonl(file, [{ type: 'user', message: { content: folder } }]);
    const time = new Date(Date.now() - minutesAgo * 60_000);
    fs.utimesSync(file, time, time);
  };
  for (let i = 0; i < 45; i++) {
    write('new', 's' + i, 10 + i);
    if (i < 20) write('old', 's' + i, 10 + i + 0.5);
  }
  const { tasks } = await fetchClaudeTasks({ homeDir, agents: null });
  assert.deepEqual(tasks.map(task => task.id), Array.from({ length: 40 }, (_, i) => 'claude:s' + i));
  assert.ok(tasks.every(task => task.lastUserPrompt === 'new'));
});
