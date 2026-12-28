import { stripMarkdown, truncate } from './utils.mjs';

// Remove known machine envelopes only. A real instruction may itself contain markup.
export function instruction(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (/^# (?:AGENTS\.md instructions|Files mentioned by the user:)/i.test(text)) {
    text = text.split(/^## My request(?: for Codex)?:\s*/im)[1] || '';
  }
  const reply = text.match(/^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/i);
  if (reply) {
    try {
      const items = JSON.parse(reply[1]);
      if (!Array.isArray(items)) return '';
      return items.flatMap(item => [item?.answer].flat()).filter(answer => typeof answer === 'string').join('\n').trim();
    } catch {
      return '';
    }
  }
  if (/^<USER_REQUEST>/i.test(text)) {
    text = text.replace(/>\s*(?=<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>)/gi, '>\n');
  }
  // Require a complete standalone block, not a tag quoted inside a sentence.
  const cleaned = text.replace(/^[ \t]*<(system-reminder|ci-monitor-event|environment_context|subagent_notification|turn_aborted|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|task-notification|INSTRUCTIONS)\b[^>]*>[\s\S]*?<\/\1>[ \t]*(?=\r?$|<)/gim, '').trim();
  return cleaned.match(/^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>$/i)?.[1].trim() ?? cleaned;
}

// A completed background task can start another turn without a human prompt.
export function resumesTurn(raw) {
  return typeof raw === 'string' && /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/i.test(raw);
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
  if (status !== 'attention') return { status, actionType: null };
  if (hasError) return { status: 'attention', actionType: 'blocked' };
  const { actionType, source } = analysis;
  if (actionType === 'waiting') return { status: 'waiting', actionType };
  if (source !== 'forced' && source !== 'clef_tag') return { status: 'done', actionType: null };
  return { status, actionType };
}
