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
  function rpc(method, params, resolve) {
    requests.set(++seq, resolve);
    io.write({ id: seq, method, params });
  }
  function start({ text, images, model, reasoningEffort, permissionMode, schedule }) {
    turnId = null;
    cancelled = false;
    asked.clear();
    const input = [{ type: 'text', text }, ...images.map(path => ({ type: 'localImage', path }))];
    const params = { threadId, input };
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
    receive({ id, method, params: p = {}, result, error }) {
      if (!method) {
        const resolve = requests.get(id);
        if (!resolve) return;
        requests.delete(id);
        if (error) throw new Error(error.message);
        resolve(result);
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
      if (method === 'item/completed' && item.type === 'agentMessage') io.log(item.text, true);
      if (method === 'turn/completed') {
        turnId = null;
        if (cancelled && p.turn.status === 'interrupted') return io.finish(null, 'declined');
        io.finish(p.turn.status === 'completed' ? null : p.turn.error?.message || p.turn.status);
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
  function start(spec) {
    endedByUser = false;
    io.write({ type: 'user', session_id: spec.rawId || '', parent_tool_use_id: null,
      message: { role: 'user', content: spec.text } });
  }
  return {
    init(spec) {
      pending = spec;
      io.write({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } });
    },
    start,
    interrupt() {
      if (pending) return false;
      io.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } });
      return true;
    },
    receive(msg) {
      if (msg.type === 'control_response') {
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
        if (io.schedule && (!io.schedule.policy.tools.includes(r.tool_name) || !['Edit','Write'].includes(r.tool_name) || !safeEdit(io.cwd,r.input.file_path))) {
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
      if (msg.session_id && !msg.parent_tool_use_id && ['system','assistant','result'].includes(msg.type)) {
        if (io.schedule && msg.type === 'system' && msg.subtype === 'init' &&
            (!Array.isArray(msg.tools) || msg.tools.some(tool=>!io.schedule.policy.tools.includes(tool)) ||
             msg.mcp_servers?.length)) throw new Error('policy');
        io.bind(msg.session_id);
        io.started();
      }
      // Keeping the plan interrupts the turn, which the CLI reports as an aborted, failed result.
      // Any other result is a real outcome and must stay visible.
      if (msg.type === 'result' && endedByUser && msg.subtype === 'error_during_execution' &&
          /^(aborted|$)/.test(msg.terminal_reason || '')) return io.finish(null);
      io.claude(msg);
      if (msg.type === 'result') io.finish(msg.is_error ? msg.result || msg.subtype : null);
    },
  };
}
