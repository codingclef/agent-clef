import { boot, earlierBoot, protectTranscript, staleTurn } from './recovery-storage.mjs';
import { agyOperations, claudeLaunched, claudeOperations, codexOperations } from './recovery-commands.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { atomic, newOwner, running, withFileLock } from './schedule-store.mjs';
import { currentIds, getGitInfo, normalizeTimestampMs, readTailRecords } from './adapters/utils.mjs';

export const continuation = '직전 작업의 완료 여부를 먼저 확인해 주세요. 마지막 사용자 요청과 이후 대화, 현재 파일과 변경 내역, 실행 중인 명령 및 확인 가능한 외부 결과를 대조하세요. 이미 끝났으면 결과만 알려 주세요. 남은 범위가 명확한 작업만 이어가고 기존 변경은 보존하세요. 배포·결제·메시지 발송·삭제 등 중복되거나 되돌리기 어려운 행동은 다시 실행하지 말고 결과가 불확실하면 먼저 물어보세요. 이전 승인이나 질문에 대한 답을 추정하지 마세요.';
// A model connection can be dropped even when the CLI reports a formal failed turn.
const disconnected = error => /ECONNRESET|ENETUNREACH|EAI_AGAIN|ETIMEDOUT|connection (?:error|lost|reset)|stream disconnected|network (?:error|unreachable)|fetch failed/i.test(String(error));
const hash = value => createHash('sha256').update(value).digest('hex');
const transcript = Symbol.for('clef.transcript');
const conflict = (message='복구 상태가 바뀌었습니다. 다시 확인해 주세요.') => Object.assign(new Error(message), { statusCode:409 });
const owner = newOwner();
function active(row) {
  if (row.closed || row.ended || earlierBoot(row)) return false;
  if (row.owner.pid!==owner.pid) return running(row.owner);
  // A previous process can have this PID after a reboot, even where ps is unavailable.
  return row.owner.token===owner.token && row.owner.started===owner.started;
}
const occupied = row => !row.closed && (active(row) || groupAlive(row));
function groupAlive(row) {
  const pid=row.pid;
  if (!pid || earlierBoot(row)) return false;
  try { process.kill(process.platform === 'win32' ? pid : -pid, 0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}
function folder(cwd) {
  const stat = fs.statSync(cwd, {bigint:true});
  return [fs.realpathSync(cwd), String(stat.dev), String(stat.ino), String(stat.birthtimeNs), getGitInfo(cwd).branch].join('|');
}

function stamp(file) {
  const s = fs.statSync(file, {bigint:true});
  if (!s.isFile()) throw conflict();
  return [file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('|');
}

// Claude may append startup accounting between claiming a turn and writing
// stdin. Require the same inode, unchanged bytes and only same-session metadata.
function claudeStartup(task,baseline) {
  if (task.agent!=='Claude') return;
  const file=task[transcript];
  const initial=fs.statSync(file,{bigint:true});
  const size=Number(initial.size);
  if (size>32*1024*1024 || stamp(file)!==baseline) return;
  const digest=hash(fs.readFileSync(file));
  if (stamp(file)!==baseline) throw conflict();
  return ()=>{
    const current=stamp(file);
    const stat=fs.statSync(file,{bigint:true});
    if (initial.dev!==stat.dev || initial.ino!==stat.ino || stat.size<initial.size ||
        stat.size-initial.size>262144n) return false;
    const data=fs.readFileSync(file);
    if (hash(data.subarray(0,size))!==digest || data.at(-1)!==10 || data[size-1]!==10) return false;
    if (stat.size===initial.size) return stamp(file)===current;
    const lines=data.toString('utf8',size).trim().split('\n');
    return lines.every(line=>{
      let o;
      try { o=JSON.parse(line); } catch { return false; }
      return o.sessionId===task.rawId && !o.message &&
        (['api-request-route','cost-state','tools-used'].includes(o.type) || claudeLaunched(o) ||
          (o.type==='mode' && o.mode==='normal'));
    }) && stamp(file)===current;
  };
}

const agyUser=o=>o.type==='USER_INPUT' || o.source==='USER_EXPLICIT' || o.role==='user';
const claudeUser=o=>o.type==='user' && !o.isSidechain && !o.isMeta &&
  !o.message?.content?.some?.(b=>b.type==='tool_result');
// Claude writes this as a user message, also when the server shuts it down.
const claudeCut=o=>claudeUser(o) && o.message?.content?.length===1 &&
  /^\[Request interrupted by user(?: for tool use)?\]$/.test(o.message.content[0]?.text);
const codexUser=o=>o.type==='event_msg' && (o.payload?.type==='user_message' || o.payload?.item?.type==='UserMessage');
const userRecord=agent=>agent==='Claude'?claudeUser:agent==='Gemini'?agyUser:codexUser;

const finished=(o,cli)=>cli==='claude' ? !o.isSidechain && !o.isApiErrorMessage && ((o.type==='assistant' && o.message?.stop_reason==='end_turn') || o.type==='result') :
  cli==='agy' ? o.type==='PLANNER_RESPONSE' && o.status==='DONE' && !o.tool_calls?.length && !o.error :
  o.type==='event_msg' && o.payload?.type==='task_complete';

// Timestamp precision alone cannot prove delivery, especially for agy's
// whole seconds. Remember the previous user step without copying its text.
function deliveryAnchor(task,run) {
  if (run.isNewTask) return run.agent==='Gemini' ? {priorUser:null} : {};
  const file=task?.[transcript];
  if (!file) return {};
  const relevant=userRecord(run.agent);
  const tail=readTailRecords(file,{relevant,want:1});
  if (tail.failed || tail.lines!==tail.records.length) return {};
  const prior=tail.records.filter(relevant).at(-1);
  return prior ? {priorUser:hash(JSON.stringify(prior))} : {};
}

// Only a prompt actually recorded by the CLI is a receipt. Never infer it from stdin.write.
// Missing boundaries, open tool calls and ambiguous answers require manual inspection.
function evidence(task, row) {
  const file = task[transcript];
  if (!file || !file.endsWith('.jsonl') || task.readFailed || task.statusBasis==='suspect' || task.actionType==='unreadable' || task[Symbol.for('clef.invalidHistory')]) return 'history';
  const before = stamp(file);
  const claude = task.agent === 'Claude', agy = task.source === 'agy';
  const user=userRecord(task.agent);
  const tail = readTailRecords(file,{relevant:user,want:claude?3:2});
  if (tail.failed || tail.broken || tail.lines !== tail.records.length || before !== stamp(file)) return 'history';
  const entries = tail.records;
  let index = entries.length - 1;
  while (index >= 0 && !user(entries[index])) index--;
  const time = o => normalizeTimestampMs(o.timestamp || o.created_at || o.ts);
  const cut = claude && row.ended && row.reason==='shutdown' && index>0 && claudeCut(entries[index]) &&
    time(entries[index])<=row.ended ? entries[index--] : null;
  while (cut && index >= 0 && !user(entries[index])) index--;
  if (index < 0) return 'history';
  const prompt = entries[index];
  let text = claude ? prompt.message?.content : agy ? prompt.content || prompt.text : prompt.payload.message ?? prompt.payload.item?.content;
  if (Array.isArray(text)) text = text.map(b=>b.text).join('');
  if (agy && typeof text === 'string') text = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? text;
  const at = time(prompt);
  if (row.ended && at > row.ended) return 'later';
  // Messages added to the run hide where it began. Only its end can still be told.
  if (row.steered) return entries.slice(index+1).some(o=>finished(o,agy?'agy':claude?'claude':'codex')) ? 'complete' : 'history';
  const previous=entries.slice(0,index).filter(user).at(-1);
  if (!tail.complete && !previous) return 'history';
  if (typeof text !== 'string') return 'history';
  if (Object.hasOwn(row,'priorUser')) {
    const anchored=row.priorUser===null ? tail.complete && !previous && prompt.step_index===0 :
      previous && hash(JSON.stringify(previous))===row.priorUser;
    if (!anchored) {
      if (row.receipt && row.receipt!==hash(JSON.stringify(prompt))) return 'later';
      return 'history';
    }
    if (agy && (prompt.status!=='DONE' || prompt.truncated_fields?.length ||
        !Number.isSafeInteger(prompt.step_index) || (previous && !(previous.step_index<prompt.step_index)))) return 'history';
  } else if (entries.slice(0,index).some(o=>user(o) && time(o)>=row.sent)) return 'later';
  const earliest=agy && Object.hasOwn(row,'priorUser') ? Math.floor(row.sent/1000)*1000 : row.sent;
  if (!(at>=earliest)) return 'history';
  if (hash(text.trim()) !== row.digest) return 'history';
  if (row.failedResume) return 'history';
  if (row.receipt && row.receipt !== hash(JSON.stringify(prompt))) return 'later';
  const commands = claude ? claudeOperations() : agy ? agyOperations(prompt) : codexOperations();
  let unsafe = Boolean(cut?.message.content[0].text.endsWith('for tool use]'));
  for (const o of entries.slice(index + 1)) {
    const p = o.payload || {};
    if (claude) {
      if (o.isSidechain || o===cut) continue;
      if (o.isApiErrorMessage || o.type==='system' && o.subtype==='api_error') {
        if (!disconnected(JSON.stringify(o.message || o.content))) unsafe=true;
        continue;
      }
      if (finished(o,'claude')) return 'complete';
      if (!commands.accept(o)) unsafe=true;
    } else if (agy) {
      if (finished(o,'agy') && !commands.pending()) return 'complete';
      if (!commands.accept(o)) unsafe=true;
    } else {
      if (finished(o,'codex')) return 'complete';
      if (o.type==='event_msg' && p.type==='turn_aborted' && p.reason==='interrupted') {
        // The same record follows a user stop and a lost server. A dashboard stop is
        // saved before it is sent, and attach() skips it. Another Codex process cannot
        // interrupt this turn: the thread is locked within one CODEX_HOME, and from
        // another home it only gets turns with an ID of their own. So the server shut
        // down or took its resident CLI with it. A one-shot CLI outlives a crash: who
        // interrupted that one is unknown.
        if (row.ended && row.reason!=='shutdown') return 'complete';
        if (!(row.resident || row.ended) || !p.turn_id || p.turn_id!==prompt.payload.turn_id) return 'history';
        continue;
      }
      if (o.type==='event_msg' && p.type==='error' && disconnected(p.message)) continue;
      if (!commands.accept(o.type,p)) unsafe=true;
    }
  }
  if (unsafe || commands.pending() || row.pending || row.images) return 'tools';
  return { stamp:before, receipt:hash(JSON.stringify(prompt)) };
}

function inspect(task,row) {
  if (!row.sent || !row.pid || !task.rawId || task.id.startsWith('new:') || task.source==='agy-external') return 'history';
  if (task[Symbol.for('clef.liveHook')] || task.handed || task.cli || task.handoff?.busy || groupAlive(row)) return 'busy';
  if (task.lastSettings?.unknown || !row.mode) return 'permission';
  if (task.missingCwd || !task.cwd || !fs.existsSync(task.cwd) || row.folder !== folder(task.cwd)) return 'folder';
  return evidence(task,row);
}

const directory = fileURLToPath(new URL('../data/recovery/', import.meta.url));
export class Recovery {
  writers = new Map();
  // Changes that must not be lost when the disk refuses them, one for each run or guard. Every read
  // applies them again and the next successful write saves them, so each must be harmless on rows
  // that already have it.
  unsaved = new Map();
  unkept = new Map(); // row ID -> keeps its user stop elsewhere, until that or the journal is saved
  retryAfter = 0;
  constructor(dir = directory) {
    this.dir = dir;
    this.file = path.join(dir,'runs.json');
  }
  lastChange() {
    try { return stamp(this.file); } catch { return ''; }
  }
  read() {
    let raw;
    try { raw = fs.readFileSync(this.file,'utf8'); }
    catch (e) {
      if (e.code==='ENOENT' && !fs.existsSync(this.file+'.bak')) return [];
      throw e;
    }
    let db;
    try { db=JSON.parse(raw); } catch { throw conflict(); }
    if (db?.version!==1 || !Array.isArray(db.rows) || db.check !== hash(JSON.stringify(db.rows)) ||
        db.rows.some(r=>!r?.id || typeof r.task!=='string' || typeof r.cwd!=='string' ||
          !Number.isSafeInteger(r.owner?.pid) || r.owner.pid<=0)) throw conflict();
    for (const change of this.unsaved.values()) change(db.rows);
    return db.rows;
  }
  // One commit replaces the old attempt AND claims its successor. A backup is for
  // investigation only: silently rolling back would make spent buttons usable again.
  edit(fn) {
    fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
    return withFileLock(this.file+'.lock',()=>{
      const rows = this.read();
      const first = !fs.existsSync(this.file);
      const pack = rows => ({version:1,rows,check:hash(JSON.stringify(rows))});
      const backup = pack(structuredClone(rows));
      const value = fn(rows);
      try {
        // A backup without the journal means that the journal was lost, so the first write leaves none.
        if (!first) atomic(this.file+'.bak',backup);
        atomic(this.file,pack(rows.filter(r=>!r.closed || r.closed > Date.now()-30*86400000)));
      } catch (err) {
        this.failed=true;
        throw err;
      }
      this.unsaved.clear();
      this.unkept.clear();
      return value;
    });
  }
  settle(id, change) {
    try { this.edit(change); }
    catch { this.failed=true; this.unsaved.set(id,change); }
  }
  // For a new row: the write may fail after the file was already replaced.
  claim(id, fn, undo) {
    try { this.edit(fn); }
    catch (err) {
      let written=!err.statusCode;
      try { written&&=this.read().some(r=>r.id===id); } catch { /* it may be there */ }
      if (written) this.unsaved.set(id,undo);
      throw err;
    }
  }
  keep(id, save) {
    try { save(); this.unkept.delete(id); }
    catch { this.unkept.set(id,save); }
  }
  // For writes that no send waits for. While another process keeps a lock, one try blocks the whole
  // server for a moment, so a failure puts off the next ones by a multiple of the time it took.
  background(write) {
    const start=performance.now();
    if (start<this.retryAfter) return false;
    try { write(); return true; }
    catch (err) {
      if (!err.gone) this.retryAfter=performance.now()+20*(performance.now()-start);
      return false;
    }
  }
  retry(now=false) {
    if (!this.unsaved.size) return;
    if (now) this.retryAfter=0;
    this.background(()=>{
      try { this.edit(()=>{}); }
      catch (err) {
        this.failed=true;
        for (const [id,save] of this.unkept) this.keep(id,save);
        throw err;
      }
    });
  }
  update(id, patch) {
    this.edit(rows=>{
      const row = rows.find(r=>r.id===id && !r.closed);
      if (!row) throw Object.assign(conflict(),{gone:true}); // closed by another server; writing still works
      Object.assign(row,patch);
    });
  }
  begin(run, text, task, request, images) {
    if (request && (text!==continuation || images.length)) throw conflict();
    let startup;
    const row = {
      id:randomUUID(), task:run.taskId, agent:run.agent, cwd:run.cwd, folder:folder(run.cwd),
      owner, boot:boot.id, start:run.startedAt, mode:run.permissionMode, model:run.model, effort:run.reasoningEffort,
      digest:hash(text.trim()), images:Boolean(images.length), source:run.isNewTask?'new':'followup',
    };
    const withdraw = rows=>{
      const current=rows.find(r=>r.id===row.id);
      if (!current || current.closed) return;
      current.closed=Date.now();
      delete current.sent;
      delete current.pid;
      const old=rows.find(r=>r.id===row.replaces);
      if (old) delete old.closed;
    };
    this.claim(row.id,rows=>{
      const prior = rows.find(r=>r.task===row.task && !r.closed);
      // A resume found its button outdated instead: another click may have started this run.
      if (prior && occupied(prior)) throw request ? conflict() : conflict('이전 실행이 아직 끝나지 않아 보내지 않았습니다. 끝난 뒤 다시 보내 주세요.');
      for (const other of rows) {
        if (other.closed) continue;
        const same = other.cwd===row.cwd;
        if (other.guard && (same || row.cwd.startsWith(other.cwd+path.sep))) {
          const handoff = other.from && run.handoffFrom?.id===other.from && other.owner.token===owner.token;
          if (!handoff && active(other)) throw conflict();
        }
        if (same && (request || other.previous) && occupied(other)) throw conflict();
      }
      if (request) {
        if (!prior || prior.id!==request.id || !request.ready || prior.folder!==row.folder ||
            !['default','readonly'].includes(row.mode) || (prior.mode==='readonly' && row.mode!=='readonly')) throw conflict();
        const proof = inspect(task,prior);
        if (!proof.stamp || hash(proof.stamp)!==request.version) throw conflict();
        row.previous=prior.id;
        row.requestId=request.requestId;
        row.baseline=hash(proof.stamp);
        startup=claudeStartup(task,proof.stamp);
      }
      if (prior) {
        prior.closed=Date.now();
        row.replaces=prior.id;
      }
      rows.push(row);
    },withdraw);
    const writer = protectTranscript(run.agent,task);
    this.writers.set(row.id,{writer});
    const update = patch => this.update(row.id,patch);
    const known={};
    const safe = patch => {
      Object.assign(known,patch);
      this.settle(row.id,rows=>{
        const current=rows.find(r=>r.id===row.id && !r.closed);
        // Its end may have reached the disk after all, and others may have changed the row since.
        if (current && !current.ended) Object.assign(current,known);
      });
    };
    const validate=()=>{
      if (!request) return;
      if ((request.check && !request.check()) || folder(run.cwd)!==row.folder ||
          (hash(stamp(task[transcript]))!==row.baseline && !startup?.())) throw conflict();
    };
    return {
      bind: task => safe({task}),
      beforeSend: (pid,resident=false) => {
        if (row.sent) throw conflict();
        validate();
        update({...deliveryAnchor(task,run),pid,resident,sent:Date.now()});
        // A competing app may append while the lock and fsyncs are pending.
        // Throw before stdin.write. finish() restores the prior claim.
        validate();
        row.sent=true;
      },
      pending: pending=>safe({pending}),
      permission: mode=>safe({mode}),
      steered: value=>safe({steered:value}),
      stop: ()=>{
        row.userStop=true;
        safe({userStop:true});
        // Unsaved, this stop would look like a lost server after a restart.
        if (this.unsaved.has(row.id)) this.keep(row.id,()=>this.keepStop?.(run.boundTaskId || run.taskId,row.id));
      },
      finish: (run,terminal)=>{
        writer.finish();
        const ended=Date.now();
        // Session binding can race a short turn's completion. The completion
        // refresh may be the first one that actually sees the CLI's file.
        if (row.sent && !writer.located) this.writers.set(row.id,{writer,until:ended+60000});
        else this.writers.delete(row.id);
        const reason = run.shutdown ? 'shutdown' : run.status;
        // A server shutdown also stops the run, but only the user gives up the work. Both can happen.
        const userStop = row.userStop || (run.stoppedByUser && !run.shutdown);
        if (row.replaces && !row.sent && !userStop) return this.settle(row.id,withdraw);
        const failedResume = row.previous && terminal && !run.stoppedByUser && !run.declined &&
          (run.status==='stopped' || (run.status==='error' && !disconnected(run.error)));
        const resolved = !row.sent || run.declined || userStop ||
          (!run.shutdown && terminal && !failedResume && !disconnected(run.error));
        safe({ended,reason,...(failedResume && {failedResume:true}),...(resolved && {closed:ended})});
      },
    };
  }
  dismiss(task,id) {
    this.edit(rows=>{
      const row=rows.find(r=>r.id===id && r.task===task && !r.closed);
      if (!row || occupied(row)) throw conflict();
      row.closed=Date.now();
      row.reason='dismissed';
    });
  }
  guard(cwd,task) {
    const id=randomUUID();
    const release=rows=>{
      const row=rows.find(r=>r.id===id && !r.closed);
      if (row) row.closed=Date.now();
    };
    this.claim(id,rows=>{
      for (const r of rows) {
        if (r.closed || !(r.task===task || r.cwd===cwd || r.cwd.startsWith(cwd+path.sep))) continue;
        if (active(r) || groupAlive(r)) throw conflict();
        if (r.task===task) r.pending=true;
      }
      rows.push({id,task:'guard:'+id,cwd,guard:true,from:task,owner,boot:boot.id,start:Date.now()});
    },release);
    return ()=>this.settle(id,release);
  }
  attach(tasks,store,protectedTask=()=>false) {
    let rows;
    this.retry();
    try { rows=this.read(); } catch { this.failed=true; return; }
    const index=new Map(tasks.map(task=>[task.id,task]));
    // By run: a new task may have got its real ID after the stop was kept.
    const stopped=new Set(Object.values(store.taskMeta).map(meta=>meta?.stoppedRun));
    const current=currentIds(tasks);
    for (const [id,entry] of this.writers) {
      if (entry.until<Date.now()) this.writers.delete(id);
    }
    for (const r of rows) {
      const entry=this.writers.get(r.id);
      if (entry) {
        entry.writer.observe(index.get(r.task));
        if (entry.until && entry.writer.located) {
          entry.writer.finish();
          this.writers.delete(r.id);
        }
      }
      if (r.reason==='dismissed' && index.has(r.task) && !(index.get(r.task).updatedAt>r.closed)) {
        index.get(r.task).recoveryDismissed=true;
      }
      if (r.guard || r.userStop || stopped.has(r.id) || r.closed || active(r)) continue;
      let task=index.get(r.task);
      if (task?.sourceUnavailable || (!task && store.taskMeta[r.task]?.sourceRecord?.deleted) || task?.archived || store.taskMeta[r.task]?.archived || (task && protectedTask(task)) || task?.liveRun?.status==='running') continue;
      // The app has gone on with the session under another ID, so nothing is left to resume.
      if (!task && current(r.task)!==r.task) continue;
      if (!task) {
        task={id:r.task,agent:r.agent,title:r.agent+' · '+r.task,repo:path.basename(r.cwd),cwd:r.cwd,branch:'-',
          createdAt:r.start,updatedAt:r.ended||r.start,logs:[],recentTurns:[],prLinks:[],summary:'',recoveryOnly:true};
        tasks.push(task);
      }
      let proof;
      try { proof=inspect(task,r); } catch { proof='history'; }
      if (proof==='complete' || proof==='later') {
        if (!this.background(()=>this.update(r.id,{closed:Date.now(),reason:proof}))) this.failed=true;
        continue;
      }
      if (proof.stamp && !r.receipt) {
        if (!this.background(()=>this.update(r.id,{receipt:proof.receipt}))) proof='history';
      }
      const ready=Boolean(proof.stamp);
      const reason = ready ? (r.ended && r.reason!=='shutdown' ? 'lost' : 'restart') : proof;
      task.recovery={id:r.id,ready,version:ready?hash(proof.stamp):'',reason};
      if (task.externalActive && staleTurn(task,r)) task[Symbol.for('clef.preBoot')]=true;
      task.status='attention';
      task.actionType='blocked';
      task.statusBasis=null;
      // A stale unfinished turn alone can look active after reboot. Never erase a live signal.
      if (ready && !task.cli && !task[Symbol.for('clef.liveHook')]) task.externalActive=false;
    }
  }
  options(task,body) {
    const req=task.recovery;
    if (!req?.ready || typeof body.requestId!=='string' || body.id!==req.id || body.version!==req.version || !/^[a-z0-9-]{1,80}$/i.test(body.requestId||'')) throw conflict();
    const r=this.read().find(row=>row.id===req.id && !row.closed);
    if (!r || r.task!==task.id || task.archived || task.externalActive) throw conflict();
    return { prompt:continuation, permissionMode:r.mode==='readonly'||task.lastSettings?.permissionMode==='readonly'?'readonly':'default',
      model:task.source==='agy'?'':r.model||task.lastSettings?.model||'',
      reasoningEffort:task.source==='agy'?'':r.effort||task.lastSettings?.reasoningEffort||'',
      recovery:{...req,requestId:body.requestId} };
  }
}
