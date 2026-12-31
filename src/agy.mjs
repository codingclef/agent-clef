import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { READ_LIMIT, stripCutTags } from './adapters/utils.mjs';

const exec = promisify(execFile);
let cached;
export const validAgyId = id => typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,199}$/.test(id);

// launchd may not have inherited the CLI installer's shell PATH.
export async function detectAgy() {
  const dirs = [...(process.env.PATH || '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin')];
  for (const dir of dirs.filter(path.isAbsolute)) {
    const file = path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    let key;
    try {
      fs.accessSync(file, fs.constants.X_OK);
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      key = [file,st.ino,st.size,st.mtimeMs].join(':');
    } catch { continue; }
    if (cached?.key === key && cached.until > Date.now()) return cached.result;
    const opts = { ...READ_LIMIT, maxBuffer: 65536, cwd: os.homedir() };
    const result = Promise.all([exec(file, ['--version'], opts), exec(file, ['acp','--help'], opts)])
      .then(([v,h]) => {
        const version = v.stdout.match(/\d+\.\d+\.\d+/)?.[0];
        const help = h.stdout + h.stderr;
        if (!version || !help.includes('--disable-telemetry') || !help.includes('--stdio')) {
          return { reason: 'agy_unsupported' };
        }
        return { file, version, key };
      }).catch(() => ({ reason: 'agy_unsupported' }));
    cached = { key, result, until: Date.now() + 60000 };
    return result;
  }
  return { reason: 'agy_missing' };
}

export function unsafeModeUpdate(update) {
  if (update?.sessionUpdate === 'current_mode_update') return update.currentModeId !== 'default';
  if (update?.sessionUpdate !== 'config_option_update') return false;
  return !Array.isArray(update.configOptions) || update.configOptions.some(
    option => (option?.id === 'mode' || option?.category === 'mode') && option.currentValue !== 'default'
  );
}

function hasDetail(value) {
  if (typeof value === 'string') return Boolean(value.trim());
  if (value && typeof value === 'object') return Object.values(value).some(hasDetail);
  return false;
}

export function agyTransport(io) {
  let seq = 0, sessionId, active = false, cancelling = false, text = '';
  let prefix = '', afterTool = false, refused = null, declined = false;
  let since = ''; // written after the last declined or cancelled request
  let steered = false; // this run took another message
  let stuck = false; // agy may have stopped answering
  let prompts = 0, last = null; // unanswered prompts of this run, and the latest answer to one
  let joining = []; // messages for the running turn that the agent has not read yet
  const tools = new Set(); // tool calls in progress
  const pending = new Map();
  const send = data => io.write({ jsonrpc: '2.0', ...data });
  function rpc(method, params, done, { failed, write = send } = {}) {
    const id = ++seq;
    pending.set(id, { done, failed });
    write({ id, method, params });
  }
  function start(spec) {
    active = true;
    cancelling = false;
    text = '';
    prefix = '';
    afterTool = false;
    refused = null;
    declined = false;
    since = '';
    prompts = 1;
    steered = false;
    stuck = false;
    last = null;
    joining = [];
    tools.clear();
    io.started();
    io.sent();
    rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: spec.text }] }, answered);
  }
  // A message for the running turn ends the prompt before it at once, while the work goes on.
  // Only the answer to the last prompt ends the run.
  function answered(result) {
    prompts--;
    last = result;
    if (!prompts || (cancelling && result.stopReason === 'cancelled')) return end(result);
    const next = joining.find(entry => !entry.accepted);
    if (next) next.accepted = true;
  }
  // The CLI drops an accepted message when it is stopped or dies before the agent's next step. That step
  // is certain once the agent goes on after its last tool. Without tools, only the end of the run tells.
  function goesOn() {
    if (stuck) io.started();
    stuck = false;
    const read = joining.filter(entry => entry.due);
    joining = joining.filter(entry => !entry.due);
    for (const { settle } of read) settle(true);
  }
  // After a refusal agy ends the turn. With an unread message it instead never answers again, not even to a
  // cancel, so that session is given up.
  function refusedWithMessages() {
    if (!joining.length) return;
    stuck = true;
    io.expect(() => {
      if (tools.size) return refusedWithMessages();
      io.giveUp();
      end({ stopReason: 'end_turn' });
    });
  }
  function end(result) {
    active = false;
    const reason = result.stopReason;
    const unanswered = (refused || declined) && !stripCutTags(since);
    // Ending without a word after a refusal says nothing about the messages, so they stay in doubt.
    if (reason === 'end_turn' && !cancelling && !unanswered) for (const { settle } of joining) settle(true);
    joining = [];
    if (text) io.log(text, true);
    // The answer to a message can be a quota notice of its own, which then ends the text.
    if (/^\s*⚠\s*(?:Individual )?quota reached/i.test(prefix) ||
        (steered && /⚠\s*(?:Individual )?quota reached[^\n]{0,200}\s*$/i.test(text))) io.finish('Antigravity CLI 사용량 한도에 도달했습니다.');
    // After such a request the CLI may end without a word. What it wrote before that is not the result.
    else if (refused && !cancelling && (reason === 'cancelled' || (reason === 'end_turn' && !stripCutTags(since)))) io.finish(refused);
    else if (declined && !cancelling && !stripCutTags(since) && ['end_turn', 'cancelled'].includes(reason)) io.finish(null, 'declined');
    else if (reason === 'end_turn') io.finish(null, 'done');
    else if (reason === 'cancelled') io.finish(null, 'stopped');
    else io.finish('Antigravity 응답이 완료되지 않았습니다.');
  }
  function init(spec) {
    rpc('initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: {name:'agentclef', version:'0.1.0'} }, result => {
      const caps = result.agentCapabilities;
      if (result.protocolVersion !== 1 || !(caps?.sessionCapabilities?.resume || caps?.loadSession)) {
        throw new Error('Antigravity ACP 세션 재개를 지원하지 않습니다.');
      }
      const params = { cwd: spec.cwd, mcpServers: [] };
      if (spec.rawId) params.sessionId = spec.rawId;
      const method = !spec.rawId ? 'session/new' : caps.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
      rpc(method, params, data => {
        sessionId = data.sessionId ?? spec.rawId;
        if (!validAgyId(sessionId) || (spec.rawId && sessionId !== spec.rawId)) throw new Error('Antigravity 세션 ID 오류');
        const ready = () => {
          io.bind(sessionId);
          start(spec);
        };
        const mode = data.modes?.currentModeId ?? data.configOptions?.find(o => o.id === 'mode' || o.category === 'mode')?.currentValue;
        if (mode === 'default' && !unsafeModeUpdate({sessionUpdate:'config_option_update', configOptions:data.configOptions ?? []})) ready();
        else rpc('session/set_mode', {sessionId, modeId:'default'}, ready);
      });
    });
  }
  function request({id,method,params:p}) {
    if (method !== 'session/request_permission') {
      send({id,error:{code:-32601,message:'Unsupported client method'}});
      return;
    }
    const cancel = () => send({id,result:{outcome:{outcome:'cancelled'}}});
    if (!active || cancelling || p?.sessionId !== sessionId) return cancel();
    // Nobody can judge a request that cannot be shown, so it is cancelled, and the user is told.
    const refuse = why => {
      refused = why;
      since = '';
      io.log(why);
      cancel();
      refusedWithMessages();
    };
    const unclear = '승인 내용을 확인할 수 없어 자동으로 취소했습니다. 터미널에서 이어서 진행해 주세요.';
    if (!Array.isArray(p.options) || p.options.some(o => typeof o?.optionId !== 'string' || !o.optionId.trim()) ||
        new Set(p.options.map(o => o.optionId)).size !== p.options.length) return refuse(unclear);
    const allow = p.options.find(o => o.kind === 'allow_once')?.optionId;
    const deny = p.options.find(o => o.kind === 'reject_once')?.optionId;
    const call = p.toolCall;
    if (!hasDetail(call?.rawInput) && !call?.locations?.some(l => l?.path?.trim()) &&
        !call?.content?.some(c => hasDetail(c?.content?.text) || hasDetail(c?.newText))) return refuse(unclear);
    const detail = call && JSON.stringify({input:call.rawInput,locations:call.locations,content:call.content}, null, 2);
    if (!allow || allow === deny || !call?.title || !detail || detail === '{}') return refuse(unclear);
    if (detail.length > 65536) return refuse('승인할 내용이 너무 커서 자동으로 취소했습니다. 터미널에서 이어서 진행해 주세요.');
    io.ask(id, String(call.title).slice(0, 512), detail, io.cwd, decision => {
      const optionId = decision ? allow : deny;
      declined = !decision;
      if (declined) since = '';
      if (optionId) send({id,result:{outcome:{outcome:'selected', optionId}}});
      else cancel();
      if (declined) refusedWithMessages();
    }, cancel);
  }
  return {
    init, start,
    interrupt() {
      if (!active) return false;
      cancelling = true;
      send({method:'session/cancel',params:{sessionId}});
      return true;
    },
    canSteer: () => active && !cancelling,
    steer({ text: message }, settle) {
      const entry = { settle };
      rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: message }] }, result => {
        entry.accepted = true;
        answered(result);
      }, { write: data => io.add({ jsonrpc: '2.0', ...data }), failed: () => {
        settle(false);
        joining = joining.filter(other => other !== entry);
        prompts--;
        if (!prompts) end(last);
      } });
      prompts++;
      steered = true;
      joining.push(entry);
    },
    receive(msg) {
      if (msg.jsonrpc !== '2.0') throw new Error('ACP protocol error');
      if (msg.method && msg.id != null) return request(msg);
      if (!msg.method) {
        const call = pending.get(msg.id);
        if (!call) return;
        pending.delete(msg.id);
        if (msg.error) {
          if (call.failed) return call.failed();
          const reason = { '-32000':'Antigravity CLI 로그인이 필요합니다.', '-32002':'Antigravity CLI 대화를 찾을 수 없습니다.' };
          throw new Error(reason[msg.error.code] || 'Antigravity ACP 요청 실패');
        }
        if (!msg.result) throw new Error('Antigravity ACP 응답 오류');
        return call.done(msg.result);
      }
      if (msg.method !== 'session/update' || !sessionId || msg.params?.sessionId !== sessionId) return;
      const u = msg.params.update;
      // A late set_mode success must never start a prompt after a conflicting update.
      if (unsafeModeUpdate(u)) {
        pending.clear();
        throw new Error('Antigravity 권한 모드가 변경되었습니다.');
      }
      if (!active || cancelling) return;
      // A new tool may belong to the step before the message, so only thoughts and text count as going on.
      if (['agent_message_chunk', 'agent_thought_chunk'].includes(u.sessionUpdate)) goesOn();
      if (/^tool_call/.test(u.sessionUpdate) && u.toolCallId) {
        if (['pending', 'in_progress'].includes(u.status)) tools.add(u.toolCallId);
        else if (['completed', 'failed'].includes(u.status) && tools.delete(u.toolCallId) && !tools.size) for (const entry of joining) entry.due = entry.accepted;
      }
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
        if (prefix.length < 128) prefix = (prefix + u.content.text).slice(0, 128);
        // Answers before and after a tool are separate messages.
        if (afterTool && text && !text.endsWith('\n')) text += '\n\n';
        afterTool = false;
        if ((refused || declined) && since.length < 65536) since += u.content.text;
        text += u.content.text;
        if (text.length > 65536) {
          const tail = text.slice(-65532).replace(/^[\uDC00-\uDFFF]/, '');
          text = '[…]\n' + tail;
        }
        io.chunk(text);
      } else if (u.sessionUpdate === 'tool_call') {
        afterTool = true;
        io.log(u.title);
      }
    },
  };
}

// Bound incomplete frames before decoding. Never surface raw protocol errors or stderr.
export function readAgyFrames(stream, receive, fail) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', data => {
    try {
      const lines = (buffer + data).split('\n');
      buffer = lines.pop();
      if (Buffer.byteLength(buffer) > 4 * 1024 * 1024) throw new Error();
      for (const line of lines) {
        if (Buffer.byteLength(line) > 4 * 1024 * 1024) throw new Error();
        if (line.trim()) receive(JSON.parse(line));
      }
    } catch { fail(new Error('Antigravity ACP 프레임 오류')); }
  });
}
