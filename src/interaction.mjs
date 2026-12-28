// Claude's ExitPlanMode and AskUserQuestion requests: what the dashboard shows,
// and how a user's answer becomes the CLI's permission result.
const MAX_CHARS = 65536;
const MAX_TEXT = 2000;
const MAX_FEEDBACK = 8000;
const CLI_MODES = { default: 'default', workspace_auto: 'acceptEdits', auto: 'auto' };

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}
const filled = value => typeof value === 'string' && value.trim() !== '';

function planView(input, permissionMode) {
  const plan = typeof input.plan === 'string' ? input.plan : '';
  return {
    kind: 'plan',
    detail: plan.split('\n').find(line => line.trim())?.replace(/^#+\s*/, '').slice(0, 200) || 'Plan',
    plan: plan.slice(0, MAX_CHARS),
    // Never offer approval for a plan the user cannot read in full.
    canApprove: filled(plan) && plan.length <= MAX_CHARS,
    readonly: permissionMode === 'readonly',
    modes: permissionMode === 'readonly' ? ['default', 'workspace_auto'] : [permissionMode],
  };
}

function questionView(input) {
  const list = input.questions;
  const valid = Array.isArray(list) && list.length >= 1 && list.length <= 4 &&
    list.every(q => filled(q?.question) && Array.isArray(q.options) &&
      q.options.length >= 2 && q.options.length <= 4 && q.options.every(o => filled(o?.label))) &&
    // Answers are keyed by question text, so duplicates cannot be told apart.
    new Set(list.map(q => q.question)).size === list.length;
  if (!valid) return null;
  const questions = list.map(q => ({
    question: q.question,
    header: typeof q.header === 'string' ? q.header : '',
    multiSelect: q.multiSelect === true,
    options: q.options.map(o => ({ label: o.label, description: typeof o.description === 'string' ? o.description : '' })),
  }));
  if (JSON.stringify(questions).length > MAX_CHARS) return null;
  return { kind: 'question', detail: questions[0].question, questions };
}

export function interactionView(toolName, input, permissionMode) {
  return toolName === 'ExitPlanMode' ? planView(input, permissionMode) : questionView(input);
}

function resolvePlan(view, input, answer) {
  if (answer.step === 'finish') {
    return { keep: true, response: { behavior: 'deny', message: 'The user kept the plan and ended this turn.', interrupt: true } };
  }
  if (answer.step === 'revise') {
    if (!filled(answer.feedback) || answer.feedback.length > MAX_FEEDBACK) throw invalid('수정 의견을 8,000자 이내로 입력해 주세요.');
    return { response: { behavior: 'deny', message: answer.feedback.trim() } };
  }
  if (answer.step !== 'approve') throw invalid('다음 단계를 선택해 주세요.');
  if (!view.canApprove) throw invalid('계획 전문을 확인할 수 없어 승인할 수 없습니다.');
  if (!view.modes.includes(answer.permissionMode)) throw invalid('구현에 사용할 권한을 선택해 주세요.');
  // The panel does not show allowedPrompts, so approving the plan must not accept them.
  const { allowedPrompts, ...updatedInput } = input;
  const response = { behavior: 'allow', updatedInput };
  // Leaving read-only always names the new mode. A default run instead returns to the mode it had before planning.
  if (view.readonly || answer.permissionMode !== 'default') {
    response.updatedPermissions = [{ type: 'setMode', mode: CLI_MODES[answer.permissionMode], destination: 'session' }];
  }
  return { permissionMode: answer.permissionMode, response };
}

function resolveQuestions(view, input, answer) {
  if (answer.skip === true) return { response: { behavior: 'deny', message: 'The user chose not to answer these questions.' } };
  if (!Array.isArray(answer.answers) || answer.answers.length !== view.questions.length) throw invalid('모든 질문에 답변해 주세요.');
  const answers = view.questions.map((q, i) => {
    const { choices, text } = answer.answers[i] || {};
    if (!Array.isArray(choices) || new Set(choices).size !== choices.length ||
        !choices.every(c => Number.isInteger(c) && c >= 0 && c < q.options.length)) throw invalid('선택한 답변이 올바르지 않습니다.');
    if (text != null && (!filled(text) || text.length > MAX_TEXT)) throw invalid('직접 입력은 1~2,000자로 작성해 주세요.');
    const values = q.options.filter((_, n) => choices.includes(n)).map(o => o.label);
    if (text != null) values.push(text.trim());
    if (!values.length) throw invalid('모든 질문에 답변해 주세요.');
    if (!q.multiSelect && values.length > 1) throw invalid('하나만 선택할 수 있는 질문입니다.');
    return [q.question, values.join(', ')];
  });
  return { response: { behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(answers) } } };
}

// Throws a 400 for an unusable answer so the caller can keep the request open.
export function resolveInteraction(view, input, answer) {
  if (!answer || typeof answer !== 'object') throw invalid('답변 형식이 올바르지 않습니다.');
  return view.kind === 'plan' ? resolvePlan(view, input, answer) : resolveQuestions(view, input, answer);
}
