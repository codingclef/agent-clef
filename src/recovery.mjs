import { boot, earlierBoot, protectTranscript, staleTurn } from './recovery-storage.mjs';
import { codexOperations } from './recovery-commands.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { atomic, newOwner, running, withFileLock } from './schedule-store.mjs';
import { getGitInfo, normalizeTimestampMs, readTailRecords } from './adapters/utils.mjs';

export const continuation = '직전 작업의 완료 여부를 먼저 확인해 주세요. 마지막 사용자 요청과 이후 대화, 현재 파일과 변경 내역, 실행 중인 명령 및 확인 가능한 외부 결과를 대조하세요. 이미 끝났으면 결과만 알려 주세요. 남은 범위가 명확한 작업만 이어가고 기존 변경은 보존하세요. 배포·결제·메시지 발송·삭제 등 중복되거나 되돌리기 어려운 행동은 다시 실행하지 말고 결과가 불확실하면 먼저 물어보세요. 이전 승인이나 질문에 대한 답을 추정하지 마세요.';
// A model connection can be dropped even when the CLI reports a formal failed turn.
const disconnected = error => /ECONNRESET|ENETUNREACH|EAI_AGAIN|ETIMEDOUT|connection (?:error|lost|reset)|stream disconnected|network (?:error|unreachable)|fetch failed/i.test(String(error));
const hash = value => createHash('sha256').update(value).digest('hex');
const transcript = Symbol.for('clef.transcript');
const conflict = () => Object.assign(new Error('복구 상태가 바뀌었습니다. 다시 확인해 주세요.'), { statusCode:409 });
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

// Only a prompt actually recorded by the CLI is a receipt. Never infer it from stdin.write.
// Missing boundaries, open tool calls and ambiguous answers require manual inspection.
function evidence(task, row) {
  const file = task[transcript];
  if (!file || !file.endsWith('.jsonl') || task.readFailed || task.statusBasis==='suspect' || task.actionType==='unreadable' || task[Symbol.for('clef.invalidHistory')]) return 'history';
  const before = stamp(file);
  const claude = task.agent === 'Claude', agy = task.source === 'agy';
  const user = o => claude ? o.type === 'user' && !o.isSidechain && !o.isMeta &&
    !o.message?.content?.some?.(b=>b.type==='tool_result') :
    agy ? o.type === 'USER_INPUT' || o.source==='USER_EXPLICIT' || o.role==='user' :
    o.type === 'event_msg' && (o.payload?.type === 'user_message' || o.payload?.item?.type==='UserMessage');
  const tail = readTailRecords(file,{relevant:user,want:2});
  if (tail.failed || tail.broken || tail.lines !== tail.records.length || before !== stamp(file)) return 'history';
  const entries = tail.records;
  let index = entries.length - 1;
  while (index >= 0 && !user(entries[index])) index--;
  if (index < 0) return 'history';
  const prompt = entries[index];
  let text = claude ? prompt.message?.content : agy ? prompt.content || prompt.text : prompt.payload.message ?? prompt.payload.item?.content;
  if (Array.isArray(text)) text = text.map(b=>b.text).join('');
  if (agy && typeof text === 'string') text = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? text;
  const time = o => normalizeTimestampMs(o.timestamp || o.created_at || o.ts);
  const at = time(prompt);
  if (row.ended && at > row.ended) return 'later';
  // An identical instruction sent again from an app is still a different turn.
  if (entries.slice(0,index).some(o=>user(o) && time(o)>=row.sent)) return 'later';
  if (!tail.complete && !entries.slice(0,index).some(user)) return 'history';
  if (!(at >= row.sent) || typeof text !== 'string') return 'history';
  if (hash(text.trim()) !== row.digest) return 'history';
  if (row.receipt && row.receipt !== hash(JSON.stringify(prompt))) return 'later';
  const commands = codexOperations();
  const pending = new Set();
  let unsafe = false;
  for (const o of entries.slice(index + 1)) {
    const p = o.payload || {};
    if (claude) {
      if (o.isSidechain) continue;
      if (o.isApiErrorMessage || o.type==='system' && o.subtype==='api_error') {
        if (!disconnected(JSON.stringify(o.message || o.content))) unsafe=true;
        continue;
      }
      if (o.message?.stop_reason === 'end_turn' || o.type === 'result') return 'complete';
      if (!['assistant','user','progress','file-history-snapshot','queue-operation','system','last-prompt'].includes(o.type)) unsafe=true;
      if (o.type==='assistant' && !Array.isArray(o.message?.content)) unsafe=true;
      for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
        if (b.type === 'tool_use') {
          pending.add(b.id);
          if (!['Read','Glob','Grep','Edit','Write'].includes(b.name)) unsafe = true;
        }
        if (b.type === 'tool_result') pending.delete(b.tool_use_id);
        if (b.type === 'text' && !o.message.stop_reason) unsafe = true;
      }
    } else if (agy) {
      if (o.type === 'PLANNER_RESPONSE' && o.status === 'DONE' && !o.tool_calls?.length) return 'complete';
      unsafe = true;
    } else {
      if (o.type === 'event_msg' && (p.type==='task_complete' ||
          (p.type==='turn_aborted' && p.reason==='interrupted'))) return 'complete';
      if (o.type==='event_msg' && p.type==='error' && disconnected(p.message)) continue;
      if (!commands.accept(o.type,p)) unsafe=true;
    }
  }
  if (unsafe || commands.pending() || pending.size || row.pending || row.images) return 'tools';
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
    return db.rows;
  }
  // One commit replaces the old attempt AND claims its successor. A backup is for
  // investigation only: silently rolling back would make spent buttons usable again.
  edit(fn) {
    fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
    return withFileLock(this.file+'.lock',()=>{
      const rows = this.read();
      const pack = rows => ({version:1,rows,check:hash(JSON.stringify(rows))});
      const backup = pack(structuredClone(rows));
      const value = fn(rows);
      try {
        atomic(this.file+'.bak',backup);
        atomic(this.file,pack(rows.filter(r=>!r.closed || r.closed > Date.now()-30*86400000)));
      } catch (err) {
        this.failed=true;
        throw err;
      }
      return value;
    });
  }
  update(id, patch) {
    this.edit(rows=>{
      const row = rows.find(r=>r.id===id && !r.closed);
      if (!row) throw conflict();
      Object.assign(row,patch);
    });
  }
  begin(run, text, task, request, images) {
    if (request && (text!==continuation || images.length)) throw conflict();
    const row = {
      id:randomUUID(), task:run.taskId, agent:run.agent, cwd:run.cwd, folder:folder(run.cwd),
      owner, boot:boot.id, start:run.startedAt, mode:run.permissionMode, model:run.model, effort:run.reasoningEffort,
      digest:hash(text.trim()), images:Boolean(images.length), source:run.isNewTask?'new':'followup',
    };
    this.edit(rows=>{
      const prior = rows.find(r=>r.task===row.task && !r.closed);
      if (prior && occupied(prior)) throw conflict();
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
      }
      if (prior) {
        prior.closed=Date.now();
        row.replaces=prior.id;
      }
      rows.push(row);
    });
    const writer = protectTranscript(run.agent,task);
    this.writers.set(row.id,{writer});
    const update = patch => this.update(row.id,patch);
    const safe = patch => {
      try { update(patch); }
      catch { this.failed = true; }
    };
    return {
      bind: task => safe({task}),
      beforeSend: pid => {
        if (row.sent || (request?.check && !request.check())) throw conflict();
        if (request && (hash(stamp(task[transcript]))!==row.baseline || folder(run.cwd)!==row.folder)) throw conflict();
        update({pid,sent:Date.now()});
        row.sent=true;
      },
      pending: pending=>safe({pending}),
      permission: mode=>safe({mode}),
      stop: ()=>safe({userStop:true}),
      finish: (run,terminal)=>{
        writer.finish();
        const ended=Date.now();
        // Session binding can race a short turn's completion. The completion
        // refresh may be the first one that actually sees the CLI's file.
        if (row.sent && !writer.located) this.writers.set(row.id,{writer,until:ended+60000});
        else this.writers.delete(row.id);
        const reason = run.shutdown ? 'shutdown' : run.status;
        if (row.replaces && !row.sent && !run.stoppedByUser) {
          try {
            this.edit(rows=>{
              const old=rows.find(r=>r.id===row.replaces);
              const current=rows.find(r=>r.id===row.id);
              if (current && !current.closed && old) {
                current.closed=ended;
                delete old.closed;
              }
            });
          } catch { this.failed=true; }
          return;
        }
        const resolved = !row.sent || run.declined || (!run.shutdown && (
          (terminal && !disconnected(run.error)) || run.stoppedByUser
        ));
        safe({ended,reason,...(resolved && {closed:ended})});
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
    this.edit(rows=>{
      for (const r of rows) {
        if (r.closed || !(r.task===task || r.cwd===cwd || r.cwd.startsWith(cwd+path.sep))) continue;
        if (active(r) || groupAlive(r)) throw conflict();
        if (r.task===task) r.pending=true;
      }
      rows.push({id,task:'guard:'+id,cwd,guard:true,from:task,owner,boot:boot.id,start:Date.now()});
    });
    return ()=>{
      try { this.update(id,{closed:Date.now()}); }
      catch { this.failed=true; }
    };
  }
  attach(tasks,store,protectedTask=()=>false) {
    let rows;
    try { rows=this.read(); } catch { this.failed=true; return; }
    const index=new Map(tasks.map(task=>[task.id,task]));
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
      if (r.guard || r.userStop || r.closed || active(r)) continue;
      let task=index.get(r.task);
      if (task?.archived || store.taskMeta[r.task]?.archived || (task && protectedTask(task)) || task?.liveRun?.status==='running') continue;
      if (!task) {
        task={id:r.task,agent:r.agent,title:r.agent+' · '+r.task,repo:path.basename(r.cwd),cwd:r.cwd,branch:'-',
          createdAt:r.start,updatedAt:r.ended||r.start,logs:[],recentTurns:[],prLinks:[],summary:'',recoveryOnly:true};
        tasks.push(task);
      }
      let proof;
      try { proof=inspect(task,r); } catch { proof='history'; }
      if (proof==='complete' || proof==='later') {
        try { this.update(r.id,{closed:Date.now(),reason:proof}); } catch { this.failed=true; }
        continue;
      }
      if (proof.stamp && !r.receipt) {
        try { this.update(r.id,{receipt:proof.receipt}); } catch { proof='history'; }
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
