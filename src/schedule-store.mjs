import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const defaultDir = fileURLToPath(new URL('../data/', import.meta.url));
export const activeStates = new Set(['preparing','sending','running','approval','stopping']);
const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
function atomic(file, value) {
  const tmp = file+'.'+randomUUID()+'.tmp';
  const fd = fs.openSync(tmp,'wx',0o600);
  try { fs.writeFileSync(fd,JSON.stringify(value)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp,file);
  const dir = fs.openSync(path.dirname(file),'r');
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}
function exclusive(file,value) {
  const temp = file+'.'+randomUUID();
  const fd = fs.openSync(temp,'wx',0o600);
  try { fs.writeFileSync(fd,JSON.stringify(value)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.linkSync(temp,file); return true; }
  catch (e) { if (e.code !== 'EEXIST') throw e; return false; }
  finally { fs.unlinkSync(temp); }
}
// A process ID alone is not an identity: after a crash or reboot another program may have it.
function startedAt(pid) {
  try {
    if (process.platform==='linux') {
      const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');
      return fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()+':'+stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
    }
    if (process.platform==='win32') return null;
    return execFileSync('/bin/ps',['-o','lstart=','-p',String(pid)],
      {encoding:'utf8',timeout:2000,env:{LC_ALL:'C',TZ:'UTC'},stdio:['ignore','pipe','ignore']}).trim() || null;
  } catch { return null; }
}
let ownStart;
function newOwner() {
  if (ownStart===undefined) ownStart=startedAt(process.pid);
  return {pid:process.pid,token:randomUUID(),started:ownStart};
}
function running(owner) {
  try { process.kill(owner.pid,0); }
  catch (e) { return e.code!=='ESRCH'; }
  const started=startedAt(owner.pid);
  // Without both start times the holder cannot be ruled out.
  return !owner.started || !started || owner.started===started;
}
// Returns null for a lock left empty or damaged by a power loss.
function holder(file) {
  try {
    const owner=read(file);
    return Number.isInteger(owner?.pid) && owner.pid>0 && /^[a-f0-9-]{36}$/.test(owner.token) ? owner : null;
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}
function acquire(file, owner) {
  if (exclusive(file,owner)) return true;
  let prior, inode;
  try { inode=fs.statSync(file).ino; prior=holder(file); }
  catch (e) { if (e.code==='ENOENT') return exclusive(file,owner); throw e; }
  if (prior && running(prior)) return false;
  // Only one process can retire this particular stale lock.
  const gate = file+'.'+(prior?.token || inode);
  if (!exclusive(gate,owner)) {
    // Its holder died while retiring the lock. The next attempt can continue.
    try {
      const left=holder(gate);
      if (!left || !running(left)) fs.unlinkSync(gate);
    } catch (e) { if (e.code!=='ENOENT') throw e; }
    return false;
  }
  try {
    if (fs.existsSync(file)) {
      if (fs.statSync(file).ino!==inode || holder(file)?.token!==prior?.token) return false;
      fs.unlinkSync(file);
    }
    return exclusive(file,owner);
  } finally { fs.unlinkSync(gate); }
}
const owns = (file,owner) => fs.existsSync(file) && holder(file)?.token===owner.token;

// Short synchronous mutations use a separate lock from the long-lived timer owner.
export function withFileLock(file, operation) {
  const owner=newOwner();
  // Another server holds this only for one write, so a brief wait is enough.
  for (let tries=0; !acquire(file,owner); tries++) {
    if (tries>=40) throw Object.assign(new Error('store busy'),{statusCode:409});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
  }
  try {return operation();}
  finally {if (owns(file,owner)) fs.unlinkSync(file);}
}

const validRuns=rows=>Array.isArray(rows) && rows.every(r=>r?.id && r.jobId && Number.isSafeInteger(r.due));

export class ScheduleStore {
  constructor(dir=defaultDir, home=os.homedir()) {
    this.home=home;
    this.dir=dir;
    this.owner=newOwner();
    this.db={schema:1,jobs:[],runs:[],archives:[],high:0};
    this.writable=false;
    this.problem='starting';
  }
  open() {
    try {
      fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
      this.dir=fs.realpathSync(this.dir);
      this.file=path.join(this.dir,'schedules.json');
      this.lock=path.join(this.dir,'schedules.lock');
      this.owned=this.writable=acquire(this.lock,this.owner);
      this.problem=this.writable ? null : 'locked';
      if (this.writable) {
        const base=path.join(this.home,'.agentclef');
        fs.mkdirSync(base,{recursive:true,mode:0o700});
        const key=path.join(base,'scheduler-install.json');
        if (!fs.existsSync(key)) exclusive(key,{id:randomUUID()});
        const id=read(key).id;
        if (!id) throw new Error('install');
        this.install=createHash('sha256').update(id+'\n'+this.dir).digest('hex');
        fs.accessSync(this.dir,fs.constants.W_OK);
      }
      this.reload();
    } catch { this.fail(); }
    return this;
  }
  reload() {
    if (!fs.existsSync(this.file)) {
      // Nothing was saved yet on a first start. A file seen before is lost: its old copy in
      // memory may hold schedules deleted since, so neither run it nor write it back.
      if (this.seen) throw new Error('missing');
      return;
    }
    if (fs.lstatSync(this.file).isSymbolicLink()) throw new Error('invalid file');
    const db=read(this.file);
    if (db.schema!==1 || ![db.jobs,db.archives].every(Array.isArray) || !validRuns(db.runs) ||
        !Number.isSafeInteger(db.high) || db.archives.some(x=>!/^\d{4}-\d{2}$/.test(x))) throw new Error('invalid store');
    this.db=db;
    this.seen=true;
  }
  fail() { this.writable=false; this.problem='storage'; }
  save() {
    if (!this.writable) throw new Error('locked');
    try {
      if (read(this.lock).token!==this.owner.token) throw new Error('lock lost');
      atomic(this.file,this.db);
    } catch { this.fail(); throw new Error('storage'); }
  }
  archive(month) { return path.join(this.dir,'schedule-runs-'+month+'.json'); }
  month(month) {
    const rows=read(this.archive(month));
    if (!validRuns(rows)) throw new SyntaxError('archive');
    return rows;
  }
  // The newest `keep` started runs stay whatever the clock says: the daily limit counts them, and
  // a clock that is far ahead makes them look old.
  compact(now,keep=0) {
    const groups=new Map();
    const recent=new Set(this.db.runs.filter(r=>r.claimed).slice(0,keep));
    for (const r of this.db.runs) {
      if (recent.has(r)) continue;
      if (!r.end || r.end>now-31*86400000 || r.status==='unknown' && !r.checked) continue;
      const month=new Date(r.due).toISOString().slice(0,7);
      if (!groups.has(month)) groups.set(month,[]);
      groups.get(month).push(r);
    }
    for (const [month,rows] of groups) {
      const file=this.archive(month);
      let old=[];
      try { old=this.month(month); }
      catch (e) {
        if (e instanceof SyntaxError) fs.renameSync(file,file+'.corrupt-'+now);
        else if (e.code!=='ENOENT') { console.warn('[schedule] '+month+' archive: '+e.message); continue; }
      }
      const merged=[...new Map([...old,...rows].map(r=>[r.id,r])).values()].sort((a,b)=>b.due-a.due);
      atomic(file,merged);
      if (JSON.stringify(read(file))!==JSON.stringify(merged)) throw new Error('archive');
      this.db.runs=this.db.runs.filter(r=>!rows.includes(r));
      this.db.archives=[...new Set([...this.db.archives,month])].sort().reverse();
      this.save();
    }
  }
  history({jobId,status,offset=0}) {
    const rows=[];
    let skip=offset;
    const add=items=>{
      for (const r of items) {
        if ((jobId && jobId!==r.jobId) || (status && r.status!==status)) continue;
        if (skip) skip--; else rows.push(r);
        if (rows.length>30) break;
      }
    };
    add(this.db.runs);
    for (const m of this.db.archives) {
      if (rows.length>30) break;
      // One lost or damaged month must not hide the others, let alone stop scheduling.
      try { add(this.month(m)); }
      catch (e) { if (e.code!=='ENOENT') console.warn('[schedule] '+m+' archive: '+e.message); }
    }
    return {rows:rows.slice(0,30),more:rows.length>30};
  }
  close() {
    if (this.owned && owns(this.lock,this.owner)) fs.unlinkSync(this.lock);
    this.writable=false;
  }
}
