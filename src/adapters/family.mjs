import { stripMarkdown, truncate } from './utils.mjs';

export const ENVELOPES = 'system-reminder|ci-monitor-event|environment_context|subagent_notification|turn_aborted|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|task-notification';
const ENVELOPE_START = new RegExp(`[ \\t]*<(${ENVELOPES})\\b[^>\\n]*>`, 'iy');

// Remove complete blocks that open a line, never a tag quoted inside a sentence. Each block ends at
// its own closing tag, so text written after it survives. A tag found to have no closing tag is not
// searched for again, which keeps long unusual input fast.
function stripEnvelopes(text) {
  const unclosed = new Set();
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    ENVELOPE_START.lastIndex = pos;
    const open = ENVELOPE_START.exec(text);
    const name = open?.[1].toLowerCase();
    if (open && !unclosed.has(name)) {
      const close = new RegExp('</' + name + '>', 'ig');
      close.lastIndex = ENVELOPE_START.lastIndex;
      if (close.test(text)) {
        pos = close.lastIndex;
        continue;
      }
      unclosed.add(name);
    }
    const end = text.indexOf('\n', pos);
    const next = end < 0 ? text.length : end + 1;
    out += text.slice(pos, next);
    pos = next;
  }
  return out;
}

// Codex puts project instructions or a file list before the request. Without that exact shape the
// heading was typed by the user.
function stripPreamble(text) {
  if (!/^# (?:AGENTS\.md instructions|Files mentioned by the user:)/.test(text)) return text;
  const body = text.replace(/^# AGENTS\.md instructions[^\n]*\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/, '');
  const request = body.match(/^## My request(?: for Codex)?:[ \t]*/im);
  return (request ? body.slice(request.index + request[0].length) : body).trim();
}

// Remove known machine envelopes only. A real instruction may itself contain markup.
export function instruction(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  text = stripPreamble(text);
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
  const cleaned = stripEnvelopes(text).trim();
  return cleaned.match(/^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>$/i)?.[1].trim() ?? cleaned;
}

// A finished background task or a CI event can start another turn without a human
// prompt, also when reminders are attached to it.
export function resumesTurn(raw) {
  if (typeof raw !== 'string' || instruction(raw)) return false;
  const event = raw.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '');
  return /^\s*<(task-notification|ci-monitor-event)\b[^>]*>[\s\S]*<\/\1>/i.test(event);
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
