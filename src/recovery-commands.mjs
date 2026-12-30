// Classify recorded operations only. Never execute a transcript, expand a shell
// expression, or infer success from the last line of a command's own output.
const readers = new Set(['pwd','ls','cat','head','tail','wc','stat','du','df','nl','cut','tr','basename','dirname','realpath','readlink','which','echo','printf']);
const searches = new Set(['rg','grep','egrep','fgrep']);
const gitReads = new Set(['status','diff','show','log','rev-parse','ls-files','ls-tree','blame','describe','shortlog','grep','diff-tree','diff-files','diff-index']);
const shells = new Set(['sh','bash','zsh','/bin/sh','/bin/bash','/bin/zsh','/usr/bin/bash']);
const ok = new Set(['completed','success','succeeded']);
const idOf = id => typeof id==='string' && id.trim() ? id : null;

function operation([name,...args]) {
  if (!name || args.length>1024) return null;
  name=name.replace(/^\/(?:usr\/)?bin\//,'');
  if (name==='uniq' && !args.length) return 'read';
  if (name==='file' && args.every(a=>!a.startsWith('-') || ['-b','--brief','--mime-type'].includes(a))) return 'read';
  if (readers.has(name)) return 'read';
  if (searches.has(name) && !args.some(a=>/^--(?:pre|hostname-bin)/.test(a))) return 'search';
  if (name==='find' && !args.some(a=>/^-(?:exec|ok|delete|fprint|fls)/.test(a))) return 'read';
  if (name==='sort' && !args.some(a=>/^--(?:o|comp)|^-[^-]*o/.test(a))) return 'read';
  if (name==='sed' && args[0]==='-n' && /^\d+(?:,(?:\d+|\$))?p$/.test(args[1]) &&
      args.slice(2).every(a=>!a.startsWith('-'))) return 'read';
  if (name==='git') {
    while (args[0]==='--no-pager' || args[0]==='--no-optional-locks' || args[0]==='-C') {
      if (args.shift()==='-C') args.shift();
    }
    const sub=args.shift();
    if (args.some(a=>/^--(?:o(?:$|=|u|p)|ext-d|textc|exec|config-env|upload-pack)|^-[^-]*O/.test(a))) return null;
    if (gitReads.has(sub)) return sub==='grep' || (sub==='diff' && args.some(a=>['--exit-code','--quiet','--no-index'].includes(a)))?'search':'read';
    if (sub==='branch' && (!args.length || ['--show-current','--list','-a','-r','-v','-vv'].includes(args[0])) &&
        args.every(a=>['--show-current','--list','-a','-r','-v','-vv'].includes(a))) return 'read';
  }
  // Only familiar test entry points with a successful exit. Do not generalize
  // this to arbitrary package scripts, shell interpreters or test wrappers.
  if (['npm','pnpm','yarn','bun'].includes(name)) {
    if (args[0]==='run') args.shift();
    if (args.shift()!=='test') return null;
  } else if (name==='node') {
    if (args.shift()!=='--test') return null;
  } else if (['python','python3'].includes(name)) {
    if (args.shift()!=='-m' || !['pytest','unittest'].includes(args.shift())) return null;
  } else if (['go','cargo'].includes(name)) {
    if (args.shift()!=='test') return null;
  } else if (name!=='pytest') return null;
  const flag=/^(?:--|-q|-v|-vv|--quiet|--verbose|--runInBand|--run|--test-only|--test-concurrency=\d+|--test-name-pattern=[^\r\n]+)$/;
  if (args.every(a=>a.startsWith('-') ? flag.test(a) : /^[\p{L}\p{M}\p{N}_. /*:@-]+$/u.test(a))) return 'test';
  return null;
}

// Accept only simple literal words. A quoted search pattern can contain pipes;
// a real pipeline is safe only if every stage is a known reader.
function shell(text) {
  if (typeof text!=='string' || !text.trim() || text.length>16384 || /[\0\r\n]/.test(text)) return null;
  const tokens = /\s+|'[^']*'|"[^"$`\\]*"|&&|\|\||[;|]|[^\s'"$`\\;&|<>(){}!#]+/gy;
  const words=[];
  let end=0, separator='';
  while (end<text.length) {
    const token=tokens.exec(text)?.[0];
    if (!token) return null;
    end+=token.length;
    if (/^\s/.test(token)) continue;
    if (['&&','||',';','|'].includes(token)) {
      if (!['read','search'].includes(operation(words))) return null;
      words.length=0;
      separator=token;
    } else {
      if (end<text.length && !/[\s;&|]/.test(text[end])) return null;
      const quoted=/^['"]/.test(token);
      // A glob can expand into several operands or synthesize command options.
      // Keep plain directory-qualified file patterns such as tests/*.mjs.
      if (!quoted && /[*?\[]/.test(token) && !readers.has(words[0]) &&
          (!words.length || !/^(?:\.\.?\/|\/|[\w.]+\/)/.test(token))) return null;
      words.push(quoted?token.slice(1,-1):token);
    }
  }
  if (!words.length && separator===';') return 'read';
  const kind=operation(words);
  if (kind==='test' && separator && separator!=='&&') return null;
  return kind;
}

function classify(command) {
  if (!Array.isArray(command)) return shell(command);
  if (command.length>1024 || !command.every(a=>typeof a==='string')) return null;
  if (shells.has(command[0])) return command.length===3 && ['-c','-lc'].includes(command[1]) ? shell(command[2]) : null;
  return operation(command);
}

function settled(kind, result) {
  if (!result || typeof result!=='object') return false;
  if (result.metadata!=null) {
    const {metadata,...outer}=result;
    if (!metadata || typeof metadata!=='object' || Array.isArray(metadata)) return false;
    const exit=metadata.exit_code ?? metadata.exitCode;
    if (exit===undefined || (Object.hasOwn(outer,'exit_code') && outer.exit_code!==exit)) return false;
    return settled(kind,{...outer,exit_code:exit}) && !Object.hasOwn(metadata,'metadata') && settled(kind,metadata);
  }
  if (!kind || result.session_id!=null || result.sessionId!=null || result.background || result.running ||
      result.error || result.is_error || result.timed_out || result.timedOut || result.signal ||
      result.cancelled || result.canceled || result.success===false) return false;
  const code=result.exit_code ?? result.exitCode;
  if (Object.hasOwn(result,'exit_code') && code!==result.exit_code) return false;
  if (result.exitCode!==undefined && result.exitCode!==code) return false;
  if (result.status!=null && !ok.has(result.status) && !(kind==='search' && code===1 && result.status==='failed')) return false;
  return code===0 || (kind==='search' && code===1);
}

function resultText(output) {
  if (typeof output==='string') return output;
  if (Array.isArray(output) && output.every(o=>typeof o?.text==='string' && ['input_text','text'].includes(o.type))) {
    return output.map(o=>o.text).join('\n');
  }
  return '';
}

function exited(output, kind) {
  if (output && typeof output==='object' && !Array.isArray(output)) return !output.session_id && settled(kind,output);
  const text=resultText(output);
  const match=/^(?:Chunk ID: [\w-]+\r?\n)?(?:Wall time: [\d.]+ seconds\r?\n)?Process exited with code (\d+)\r?\n(?:Original token count: \d+\r?\n)?Output:/.exec(text);
  if (match) return settled(kind,{exit_code:Number(match[1])});
  try {
    const parsed=JSON.parse(text);
    return settled(kind,parsed);
  } catch { return false; }
}

function parse(value) {
  if (typeof value!=='string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

// A script's result is separate from the commands it launched. Recognize only
// a fully literal, awaited exec_command wrapper, with its own command receipt.
function wrappedCommand(code) {
  if (typeof code!=='string' || code.length>20000) return null;
  code=code.trim().replace(/;$/,'').trim();
  if (code.startsWith('text((') && code.endsWith(').output)')) code=code.slice(6,-9).trim();
  else if (code.startsWith('text(') && code.endsWith(')')) code=code.slice(5,-1).trim();
  const m=/^await\s+tools\.exec_command\(\s*\{\s*"?cmd"?\s*:\s*("(?:[^"\\]|\\.)*"|'[^'\\]*')\s*\}\s*\)$/.exec(code);
  if (!m) return null;
  return m[1][0]==="'" ? m[1].slice(1,-1) : parse(m[1]);
}

function call(p) {
  if (p.namespace || p.error || p.is_error || (p.status && !ok.has(p.status))) return null;
  if (p.name==='apply_patch') {
    const input=p.input ?? parse(p.arguments)?.patch;
    if (typeof input!=='string' || !input.startsWith('*** Begin Patch\n') || !input.trimEnd().endsWith('*** End Patch') ||
        !/^\*\*\* (?:Add|Update) File: /m.test(input) || /^\*\*\* (?:Delete File|Move to):/m.test(input)) return null;
    return {kind:'patch'};
  }
  const args=parse(p.arguments ?? p.input);
  if (p.name==='exec' && !args) {
    const cmd=wrappedCommand(p.input);
    return shell(cmd) && {kind:'wrapper',cmd};
  }
  if (!args || typeof args!=='object' || Array.isArray(args) || args.tty || args.background || args.shell) return null;
  if (p.name==='write_stdin' && args.chars==='' && Number.isSafeInteger(args.session_id)) {
    return {kind:'poll',session:String(args.session_id)};
  }
  if (['read_file','list_dir','grep_files','view_image','update_plan'].includes(p.name)) return {kind:'local'};
  const cmd=['exec_command','exec'].includes(p.name)?args.cmd:['shell','shell_command'].includes(p.name)?args.command:null;
  const kind=classify(cmd);
  return kind && {kind,cmd};
}

function finishedCall(tool,output) {
  const text=resultText(output);
  if (tool.kind==='wrapper') return tool.confirmed &&
    !/Process running with session ID|Script running with cell ID|"session_id"\s*:\s*\d+/.test(text) && /^Script completed(?:\r?\n|$)/.test(text);
  if (tool.kind==='patch') return /^(?:Success\. Updated the following files:|Done!)(?:\r?\n|$)/.test(text) ||
    settled('patch',parse(text || output));
  if (tool.kind==='local') {
    const data=parse(text);
    if (data && typeof data==='object' && (data.error || data.is_error || data.success===false ||
        data.status==='failed' || data.session_id!=null)) return false;
    return Boolean(text.trim()) && !/^\s*(?:error|failed|script running|process running)/i.test(text);
  }
  return exited(output,tool.kind);
}

// File changes have no process exit code. Require explicit success and only
// additions or in-place updates. A move or deletion needs a human check.
function fileChanges(changes) {
  if (!changes || typeof changes!=='object') return null;
  const files=Array.isArray(changes) ? changes : Object.entries(changes).map(([path,change])=>({path,kind:change}));
  if (!files.length) return null;
  const paths=[];
  for (const file of files) {
    const kind=file?.kind;
    const type=typeof kind==='string' ? kind : kind?.type;
    if (!['add','update','Add','Update'].includes(type) || kind.move_path || kind.movePath ||
        file.move_path || file.movePath || !idOf(file.path)) return null;
    paths.push([file.path,type]);
  }
  return JSON.stringify(paths);
}

export function codexOperations() {
  const calls=new Map(), commands=new Map(), sessions=new Map(), seen=new Set(), completed=new Set();
  const edits=new Map();
  let wrapper;
  function edit(item,start) {
    const id=idOf(item.id ?? item.call_id);
    if (!id || completed.has(id)) return false;
    const files=fileChanges(item.changes);
    if (start) {
      if (!files || edits.has(id)) return false;
      edits.set(id,files);
      return true;
    }
    const prior=edits.get(id);
    if ((!files && (!prior || item.changes!=null)) || (prior && files && prior!==files)) return false;
    if (!(item.success===true || ok.has(item.status)) || !settled('patch',{exit_code:0,...item})) return false;
    edits.delete(id);
    completed.add(id);
    return true;
  }
  function output(tool,value) {
    if (['read','test','search'].includes(tool.kind)) {
      const running=/^(?:Chunk ID: [\w-]+\r?\n)?(?:Wall time: [\d.]+ seconds\r?\n)?Process running with session ID (\d+)\r?\n/.exec(resultText(value));
      if (running) {
        if (sessions.has(running[1]) || (tool.session && tool.session!==running[1])) return false;
        sessions.set(running[1],tool.kind);
        return true;
      }
    }
    return finishedCall(tool,value);
  }
  function command(item, start) {
    const id=idOf(item.id ?? item.call_id);
    if (start) {
      if (!id || completed.has(id) || commands.has(id) || !classify(item.command)) return false;
      commands.set(id,item.command);
      return true;
    }
    if (id && completed.has(id)) return false;
    const prior=commands.get(id);
    if (prior && item.command && JSON.stringify(item.command)!==JSON.stringify(prior)) return false;
    const cmd=item.command ?? prior;
    if (!settled(classify(cmd),item)) return false;
    if (id) { completed.add(id); commands.delete(id); }
    const raw=Array.isArray(cmd) && shells.has(cmd[0]) ? cmd[2] : cmd;
    if (wrapper) {
      if (wrapper.confirmed || wrapper.cmd!==raw || !id || seen.has(id)) return false;
      wrapper.confirmed=true;
    }
    return true;
  }
  return {
    accept(type,p) {
      if (p.phase==='final_answer' || p.role==='user') return false;
      if (['turn_context','token_usage_record','world_state'].includes(type)) return true;
      if (type==='event_msg') {
        if (['token_count','agent_reasoning','agent_message','raw_response_completed','thread_settings_applied'].includes(p.type)) return true;
        if (['patch_apply_begin','patch_apply_end'].includes(p.type)) return edit(p,p.type==='patch_apply_begin');
        if (['exec_command_begin','exec_command_end'].includes(p.type)) return command(p,p.type==='exec_command_begin');
        if (!['item_started','item_completed'].includes(p.type)) return false;
        const item=p.item;
        if (item?.type==='FileChange') return edit(item,p.type==='item_started');
        if (item?.type==='CommandExecution') return command(item,p.type==='item_started');
        if (item?.type==='AgentMessage') return item.phase!=='final_answer';
        return ['Reasoning','Plan','ImageView'].includes(item?.type);
      }
      if (type!=='response_item') return false;
      if (['reasoning','message'].includes(p.type)) return true;
      const id=idOf(p.call_id);
      if (!id) return false;
      if (['function_call','custom_tool_call'].includes(p.type)) {
        if (wrapper || seen.has(id)) return false;
        const tool=call(p);
        if (!tool) return false;
        if (tool.kind==='poll') {
          tool.kind=sessions.get(tool.session);
          if (!tool.kind) return false;
          sessions.delete(tool.session);
        }
        tool.type=p.type;
        if (tool.kind==='wrapper') {
          // Script IDs and shell command IDs differ. Only accept a single
          // non-overlapping script, never pair two calls just by their text.
          if (calls.size || commands.size || sessions.size || edits.size) return false;
          wrapper=tool;
        }
        calls.set(id,tool);
        seen.add(id);
        return true;
      }
      const tool=calls.get(id);
      if (!tool || p.type!==tool.type+'_output' || p.error || p.is_error || (p.status && !ok.has(p.status))) return false;
      calls.delete(id);
      if (wrapper===tool) wrapper=undefined;
      return output(tool,p.output);
    },
    pending:()=>calls.size>0 || commands.size>0 || sessions.size>0 || edits.size>0,
  };
}

// Claude repeats API request bodies as diagnostics. Only top-level assistant
// calls and user results are receipts, never a copy inside a diagnostic.
// Never list call-started: a CLI killed right after a Write had only that record
// on disk, not the call itself. task_status can mean unfinished work too.
const claudeInfo = new Set(['progress','file-history-snapshot','queue-operation','system','last-prompt',
  'session-owner','api-request-route','api-request-shape','api-request-blob','api-request',
  'ai-title','tools-used','data-flow-records','atis-latch','cost-state','mode']);
const attachments = new Set(['environment','model','deferred_tools_delta','agent_listing_delta',
  'skill_listing','instructions','session_context','date','credential_org','remote_session_change',
  'prompt_snapshot','mcp_instructions_delta',
  // Notices to the model about its token use and the permission mode it runs in.
  'total_tokens_reminder','plan_mode','auto_mode']);
const localTools = new Set(['Read','Glob','Grep','Edit','Write']);

// derived-from is a lineage record. Accept only the session the CLI was started
// from. It also marks compaction, forks and clears, which need a manual check.
export const claudeLaunched = o => o.type==='derived-from' && Array.isArray(o.sessions) && o.sessions.length>0 &&
  o.sessions.every(s=>['launch','subprocess'].includes(s?.via));

function unresolved(data) {
  return data.interrupted || data.backgroundTaskId || data.backgroundOutputPath ||
    data.timedOutAfterMs!=null || data.backgroundedToDeliverMessage || data.hiddenRunFailure ||
    data.error_code || data.errorCode || data.error || data.is_error || data.signal ||
    data.cancelled || data.canceled || data.running || data.background || data.success===false ||
    data.timedOut || data.timed_out || data.session_id!=null;
}

function claudeResult(kind, block, result) {
  if (block.is_error!==false || (result!=null && (typeof result!=='object' || Array.isArray(result)))) return false;
  // Bash results typically carry is_error and interrupted, but no exit code.
  // Never infer an exit code from stdout or a human-readable error message.
  if (kind!=='native' && (result?.interrupted!==false || typeof result.stdout!=='string')) return false;
  for (const data of [block,result ?? {}]) {
    if (unresolved(data)) return false;
    const hasCode=data.exit_code!==undefined || data.exitCode!==undefined;
    if (!settled(kind,hasCode ? data : {...data,exit_code:0})) return false;
  }
  return true;
}

export function claudeOperations() {
  const calls=new Map(), seen=new Set();
  return {
    pending:()=>calls.size>0,
    accept(o) {
      if (claudeInfo.has(o.type) || claudeLaunched(o)) return true;
      if (o.type==='attachment') return attachments.has(o.attachment?.type);
      const blocks=o.message?.content;
      if (!['assistant','user'].includes(o.type) || !Array.isArray(blocks)) return false;
      for (const b of blocks) {
        if (o.type==='assistant' && b?.type==='tool_use') {
          const id=idOf(b.id);
          if (!id || seen.has(id)) return false;
          seen.add(id);
          const kind=localTools.has(b.name)?'native':
            b.name==='Bash' && !b.input?.run_in_background && !b.input?.dangerouslyDisableSandbox ?
              shell(b.input?.command) : null;
          if (!kind) return false;
          calls.set(id,kind);
        } else if (o.type==='user' && b?.type==='tool_result') {
          const kind=calls.get(b.tool_use_id);
          if (!kind || blocks.length!==1 || !claudeResult(kind,b,o.toolUseResult)) return false;
          calls.delete(b.tool_use_id);
        } else if (o.type!=='assistant' || !['text','thinking','redacted_thinking'].includes(b?.type) ||
            (b.type==='text' && !o.message.stop_reason)) return false;
      }
      return true;
    },
  };
}

// agy 1.6 records no call IDs. Match only one synchronous command to the
// immediately following numbered result. A later success cannot settle a gap.
export function agyOperations(prompt) {
  let step=prompt.step_index, kind;
  return {
    pending:()=>Boolean(kind),
    accept(o) {
      if (!Number.isSafeInteger(step) || step<0 || o.step_index!==++step ||
          o.status!=='DONE' || unresolved(o) || o.truncated_fields?.length ||
          (typeof o.content==='string' && o.content.includes('Tool is running as a background task'))) return false;
      if (!kind && o.type==='SYSTEM_MESSAGE' && o.source==='SYSTEM' && !o.tool_calls) return true;
      if (o.source!=='MODEL') return false;
      if (!kind) {
        if (o.type!=='PLANNER_RESPONSE' || !Array.isArray(o.tool_calls) || o.tool_calls.length!==1) return false;
        const call=o.tool_calls[0], args=call?.args;
        if (call?.name!=='run_command' || typeof args?.CommandLine!=='string' ||
            Object.keys(args).some(key=>!['CommandLine','WaitMsBeforeAsync','toolSummary'].includes(key))) return false;
        let command=args.CommandLine;
        if (command.startsWith('"')) {
          try { command=JSON.parse(command); } catch { return false; }
        }
        kind=shell(command);
        return Boolean(kind);
      }
      if (o.type!=='GENERIC' || o.tool_calls?.length || !Number.isInteger(o.exit_code) ||
          !settled(kind,{...o,status:'completed'})) return false;
      kind=null;
      return true;
    },
  };
}
