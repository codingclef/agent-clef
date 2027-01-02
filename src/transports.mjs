import { checkCodexConfig, readProfile, safeEdit } from './schedule-policy.mjs';
import { randomUUID } from 'node:crypto';
import { interactionView, resolveInteraction } from './interaction.mjs';

// A transport belongs to exactly one process. Only the manager may replace it.
export function codexTransport(io) {
  let seq = 0;
  const requests = new Map();
  let threadId, turnId;
  let cancelled = false; // the user declined with `cancel`, which also interrupts the turn
  const asked = new Set(); // approval requests of this turn
  let joining = []; // messages for the running turn that are not part of the conversation yet
  let opening = null; // the turn's own prompt, until it is part of the conversation
  let ended = null; // how the turn ended while Codex still owed an answer to one of them
  function rpc(method, params, resolve, reject) {
    requests.set(++seq, { resolve, reject });
    io.write({ id: seq, method, params });
  }
  // Codex may refuse a message only after the turn has ended, so its answer is waited for.
  function finishTurn(late) {
    if (!ended || (!late && joining.some(entry => !entry.accepted))) return;
    const end = ended;
    ended = null;
    joining = [];
    io.finish(...end);
  }
  const inputOf = (text, images) => [{ type: 'text', text }, ...images.map(path => ({ type: 'localImage', path }))];
  function start({ text, images, model, reasoningEffort, permissionMode, schedule }) {
    turnId = null;
    cancelled = false;
    joining = [];
    opening = text;
    ended = null;
    asked.clear();
    const params = { threadId, input: inputOf(text, images) };
    if (model) params.model = model;
    if (reasoningEffort) params.effort = reasoningEffort;
    // A scheduled thread keeps the permission profile it started with.
    if (permissionMode === 'readonly' && !schedule) {
      params.sandboxPolicy = { type: 'readOnly' };
      params.approvalPolicy = 'never';
    }
    if (permissionMode === 'workspace_auto') {
      params.approvalPolicy = 'never';
      params.sandboxPolicy = { type: 'workspaceWrite' };
    }
    rpc('turn/start', params, result => {
      turnId = result.turn.id;
      io.started();
    });
  }
  return {
    init(spec) {
      rpc('initialize', { clientInfo: { name: 'agentclef', version: '0.1.0' } }, () => {
        io.write({ method: 'initialized' });
        const open = () => {
          const params = { cwd: spec.cwd };
          if (spec.permissionMode === 'readonly') {
            if (!spec.schedule) params.sandbox = 'read-only';
            params.approvalPolicy = 'never';
          }
          if (spec.permissionMode === 'workspace_auto') {
            params.sandbox = 'workspace-write';
            params.approvalPolicy = 'never';
          }
          if (spec.model) params.model = spec.model;
          if (spec.rawId) params.threadId = spec.rawId;
          rpc(spec.rawId ? 'thread/resume' : 'thread/start', params, result => {
            if (spec.schedule && (result.activePermissionProfile?.id !== readProfile || result.approvalPolicy !== 'never' || result.sandbox?.type !== 'readOnly' ||
                result.sandbox.networkAccess !== false || result.cwd !== spec.cwd)) throw new Error('policy');
            threadId = result.thread.id;
            io.bind(threadId);
            start(spec);
          });
        };
        if (spec.schedule) rpc('config/read', {cwd:spec.cwd}, ({config}) => { checkCodexConfig(config); open(); });
        else open();
      });
    },
    start,
    interrupt() {
      if (!turnId) return false;
      cancelled = false;
      rpc('turn/interrupt', { threadId, turnId }, () => {});
      return true;
    },
    canSteer: () => Boolean(turnId),
    /** Adds a message to the running turn. Codex refuses it once the turn is over. */
    steer({ text, images }, settle) {
      const entry = { text, settle, accepted: false };
      const answered = accepted => {
        if (!joining.includes(entry)) return;
        entry.accepted = accepted;
        if (!accepted) {
          joining = joining.filter(other => other !== entry);
          settle(false);
        }
        finishTurn();
      };
      rpc('turn/steer', { threadId, expectedTurnId: turnId, input: inputOf(text, images) }, () => answered(true), () => answered(false));
      joining.push(entry);
    },
    receive({ id, method, params: p = {}, result, error }) {
      if (!method) {
        const request = requests.get(id);
        if (!request) return;
        requests.delete(id);
        if (!error) request.resolve(result);
        else if (request.reject) request.reject();
        else throw new Error(error.message);
        return;
      }
      if (method === 'serverRequest/resolved') return io.clear(p.requestId);
      const tid = p.turnId || p.turn?.id;
      const matches = threadId && p.threadId === threadId && turnId && tid === turnId;
      if (id != null) {
        const command = method === 'item/commandExecution/requestApproval';
        const file = method === 'item/fileChange/requestApproval';
        const detail = command ? p.command : file ? io.changes.get(p.itemId) : null;
        const choices = p.availableDecisions;
        // `decline` lets the agent continue; some requests only offer `cancel`, which ends the turn.
        const refusal = !choices ? 'decline' : ['decline', 'cancel'].find(choice => choices.includes(choice));
        if (!matches || !detail || p.additionalPermissions || p.networkApprovalContext || p.grantRoot ||
            !refusal || (choices && !choices.includes('accept'))) {
          throw new Error('직접 처리할 수 없는 요청입니다. 터미널에서 이어서 진행해 주세요.');
        }
        asked.add(id);
        io.ask(id, p.reason, detail, p.cwd || io.cwd, allow => {
          io.write({ id, result: { decision: allow ? 'accept' : refusal } });
          if (allow || refusal !== 'cancel') return;
          // Nobody answers a scheduled run's refusal, so its cut-off turn stays a failure.
          cancelled = !io.schedule;
          // The turn is ending, so its other requests can no longer be allowed.
          for (const other of asked) io.clear(other);
        });
        return;
      }
      if (!matches) return;
      const item = p.item;
      if (method === 'item/started' && item.type === 'fileChange') {
        io.changes.set(item.id, JSON.stringify(item.changes, null, 2));
      }
      if (method === 'item/started' && item.type === 'commandExecution') io.log(item.command);
      // An accepted message can still be lost. As an item it is saved with the conversation, even if the CLI dies.
      if (method === 'item/completed' && item.type === 'userMessage') {
        const says = text => item.content?.some(part => part.text === text);
        const entry = joining.find(({ text }) => says(text));
        if (opening !== null && says(opening)) opening = null; // a message with the same words comes after it
        else if (entry) {
          joining = joining.filter(other => other !== entry);
          entry.settle(true);
        }
      }
      if (method === 'item/completed' && item.type === 'agentMessage') io.log(item.text, true);
      if (method === 'turn/completed') {
        turnId = null;
        ended = cancelled && p.turn.status === 'interrupted' ? [null, 'declined']
          : [p.turn.status === 'completed' ? null : p.turn.error?.message || p.turn.status];
        if (joining.some(entry => !entry.accepted)) io.expect(() => finishTurn(true));
        finishTurn();
      }
    },
  };
}

export function claudeTransport(io) {
  const initId = randomUUID();
  const settingsId = randomUUID();
  const mcpId = randomUUID();
  let expected = initId;
  let pending;
  let endedByUser = false;
  let replay = false; // the CLI repeats each message when it reads it
  let interrupted = false;
  let verified = false; // a scheduled run has shown its tools
  const unread = new Map(); // message ID -> tells what became of a message for the running turn
  const withdrawn = new Map(); // request ID -> ID of the message it takes back
  function start(spec) {
    endedByUser = false;
    interrupted = false;
    unread.clear();
    withdrawn.clear();
    io.write({ type: 'user', session_id: spec.rawId || '', parent_tool_use_id: null,
      message: { role: 'user', content: spec.text } });
  }
  return {
    init(spec) {
      pending = spec;
      replay = Boolean(spec.replay);
      io.write({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } });
    },
    start,
    interrupt() {
      if (pending) return false;
      interrupted = true;
      // The CLI goes on with unread messages after an interrupt, so they are taken back first.
      for (const uuid of unread.keys()) {
        const id = randomUUID();
        withdrawn.set(id, uuid);
        io.write({ type: 'control_request', request_id: id, request: { subtype: 'cancel_async_message', message_uuid: uuid } });
      }
      io.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } });
      return true;
    },
    canSteer: () => replay && !pending && !interrupted,
    /** Adds a message, which the CLI reads after the command in progress or else in a turn of its own. */
    steer({ text }, settle) {
      const uuid = randomUUID();
      io.add({ type: 'user', session_id: '', parent_tool_use_id: null, uuid, message: { role: 'user', content: text } });
      unread.set(uuid, settle);
    },
    receive(msg) {
      const answered = (uuid, delivered) => {
        const settle = unread.get(uuid);
        unread.delete(uuid);
        settle?.(delivered);
      };
      if (msg.type === 'user' && msg.isReplay) return answered(msg.uuid, true);
      if (msg.type === 'control_response') {
        const uuid = withdrawn.get(msg.response.request_id);
        if (uuid) {
          if (msg.response.response?.cancelled === true) answered(uuid, false);
          return;
        }
        if (pending && msg.response.request_id === expected) {
          if (msg.response.subtype !== 'success') throw new Error(msg.response.error);
          if (pending.schedule) {
            const value = msg.response.response;
            if (expected === initId) {
              if (value?.current_permission_mode !== 'default' || value.claude_code_version !== pending.schedule.policy.version ||
                  value.remote_control_auto_enable) throw new Error('policy');
              expected = settingsId;
              return io.write({type:'control_request',request_id:expected,request:{subtype:'get_settings'}});
            }
            if (expected === settingsId) {
              const settings = value?.effective;
              const permissions = settings?.permissions;
              if (!settings?.disableAllHooks || permissions?.allow?.length || permissions?.additionalDirectories?.length ||
                  !['Write','Edit'].every(tool=>permissions?.ask?.includes(tool))) throw new Error('policy');
              expected = mcpId;
              return io.write({type:'control_request',request_id:expected,request:{subtype:'mcp_status'}});
            }
            if (!Array.isArray(value?.mcpServers) || value.mcpServers.length) throw new Error('policy');
            io.bind(pending.schedule.id);
          }
          start(pending);
          pending = null;
        }
        return;
      }
      if (msg.type === 'control_cancel_request') return io.clear(msg.request_id);
      if (msg.type === 'control_request') {
        const r = msg.request;
        if (r.subtype !== 'can_use_tool' || !r.tool_name || !r.input) {
          throw new Error('터미널에서 요청을 확인해 주세요.');
        }
        const respond = response => io.write({ type: 'control_response', response: {
          subtype: 'success', request_id: msg.request_id, response } });
        // Before questions and plans: a scheduled run may only ask to write inside its folder.
        if (io.schedule && (!verified || !io.schedule.policy.tools.includes(r.tool_name) || !['Edit','Write'].includes(r.tool_name) || !safeEdit(io.cwd,r.input.file_path))) {
          return respond({ behavior: 'deny', message: 'Outside scheduled permissions' });
        }
        if (['AskUserQuestion','ExitPlanMode'].includes(r.tool_name)) {
          const view = interactionView(r.tool_name, r.input, io.permissionMode());
          if (!view) return respond({ behavior: 'deny',
            message: 'These questions could not be displayed. Ask them in plain text instead.' });
          io.interact(msg.request_id, view, answer => resolveInteraction(view, r.input, answer), outcome => {
            if (outcome.keep) {
              endedByUser = true;
              io.keepPlan();
            }
            respond(outcome.response);
          });
          return;
        }
        const detail = r.tool_name + '\n' + JSON.stringify(r.input, null, 2);
        io.ask(msg.request_id, r.description || r.tool_name, detail, io.cwd, allow =>
          respond(allow ? { behavior: 'allow', updatedInput: r.input } :
            { behavior: 'deny', message: 'User declined' }));
        return;
      }
      if (io.schedule && msg.type === 'system' && msg.subtype === 'init') {
        if (!Array.isArray(msg.tools) || msg.tools.some(tool=>!io.schedule.policy.tools.includes(tool)) ||
            !Array.isArray(msg.mcp_servers) || msg.mcp_servers.length || msg.permissionMode !== 'default') throw new Error('policy');
        verified = true;
      }
      // Nothing may be done before that. A failure to start has nothing to show.
      if (io.schedule && !verified && (msg.type === 'assistant' || (msg.type === 'result' && !msg.is_error))) throw new Error('policy');
      if (msg.session_id && !msg.parent_tool_use_id && ['system','assistant','result'].includes(msg.type)) {
        io.bind(msg.session_id);
        io.started();
      }
      // Keeping the plan interrupts the turn, which the CLI reports as an aborted, failed result.
      // Any other result is a real outcome and must stay visible.
      const kept = msg.type === 'result' && endedByUser && msg.subtype === 'error_during_execution' &&
          /^(aborted|$)/.test(msg.terminal_reason || '');
      // An unread message starts the next turn by itself, so this run is not over yet.
      if (msg.type === 'result' && unread.size && !interrupted && (kept || !msg.is_error)) {
        endedByUser = false;
        return io.expect();
      }
      if (kept) return io.finish(null);
      io.claude(msg);
      if (msg.type === 'result') io.finish(msg.is_error ? msg.result || msg.subtype : null);
    },
  };
}
