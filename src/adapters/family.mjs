import { stripMarkdown, truncate } from './utils.mjs';

// Remove known machine envelopes only. A real instruction may itself contain markup.
export function instruction(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  const request = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (request) text = request[1];
  if (/^# (?:AGENTS\.md instructions|Files mentioned by the user:)/i.test(text)) {
    text = text.split(/^## My request(?: for Codex)?:\s*/im)[1] || '';
  }
  return text.replace(/<(system-reminder|ci-monitor-event|environment_context|subagent_notification|turn_aborted|ADDITIONAL_METADATA|task-notification|INSTRUCTIONS)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .trim();
}

export function sessionTitle(...candidates) {
  for (const value of candidates) {
    const title = stripMarkdown(instruction(value));
    if (title && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(title)) return truncate(title, 100);
  }
  return '';
}

// Internal agents are not independently resumable tasks. Keep their display data
// beneath a collected root, never in the server's list of controllable sessions.
export function attachWorkers(tasks, workers) {
  const nodes = new Map(tasks.map(task => [task.id, task]));
  for (const worker of workers) nodes.set(worker.id, worker);
  for (const worker of workers) {
    const parent = nodes.get(worker.parentId);
    if (parent) (parent.workers ??= []).push(worker);
  }
}

// An untagged final answer to another agent is normally consumed by that
// agent. Explicit requests for human review, waiting and errors still matter.
export function workerState(status, analysis, hasError, unknown) {
  if (unknown) return { status: 'unknown', actionType: null };
  if (hasError) return { status: 'attention', actionType: 'blocked' };
  if (status !== 'attention') return { status, actionType: null };
  const { actionType, source } = analysis;
  if (actionType === 'waiting') return { status: 'waiting', actionType };
  if (actionType === 'review' && source !== 'clef_tag') return { status: 'done', actionType: null };
  return { status, actionType };
}
