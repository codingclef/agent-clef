import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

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
  fs.writeFileSync(temp,JSON.stringify(value),{flag:'wx',mode:0o600});
  try { fs.linkSync(temp,file); return true; }
  catch (e) { if (e.code !== 'EEXIST') throw e; return false; }
  finally { fs.unlinkSync(temp); }
}
function acquire(file, owner) {
  if (exclusive(file,owner)) return true;
  const prior = read(file);
  if (!Number.isInteger(prior.pid) || prior.pid < 1 || !prior.token) return false;
  try { process.kill(prior.pid,0); return false; }
  catch (e) { if (e.code !== 'ESRCH') return false; }
  // Only one process can retire this particular stale lock.
  const gate = file+'.'+prior.token;
  if (!/^[a-f0-9-]{36}$/.test(prior.token) || !exclusive(gate,owner)) return false;
  try {
    if (read(file).token !== prior.token) return false;
    fs.unlinkSync(file);
    return exclusive(file,owner);
  } finally { fs.unlinkSync(gate); }
}

// Short synchronous mutations use a separate lock from the long-lived timer owner.
export function withFileLock(file, operation) {
  const owner={pid:process.pid,token:randomUUID()};
  if (!acquire(file,owner)) throw Object.assign(new Error('store busy'),{statusCode:409});
  try {return operation();}
  finally {if (read(file).token===owner.token) fs.unlinkSync(file);}
}

export class ScheduleStore {
  constructor(dir=defaultDir, home=os.homedir()) {
    this.home=home;
    this.dir=dir;
    this.owner={pid:process.pid,token:randomUUID()};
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
    if (!fs.existsSync(this.file)) return;
    if (fs.lstatSync(this.file).isSymbolicLink()) throw new Error('invalid file');
    const db=read(this.file);
    if (db.schema!==1 || ![db.jobs,db.runs,db.archives].every(Array.isArray) ||
        !Number.isSafeInteger(db.high) || db.archives.some(x=>!/^\d{4}-\d{2}$/.test(x)) ||
        db.runs.some(r=>!r?.id || !r.jobId || !Number.isSafeInteger(r.due))) throw new Error('invalid store');
    this.db=db;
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
  compact(now) {
    const groups=new Map();
    for (const r of this.db.runs) {
      if (!r.end || r.end>now-31*86400000 || r.status==='unknown' && !r.checked) continue;
      const month=new Date(r.due).toISOString().slice(0,7);
      if (!groups.has(month)) groups.set(month,[]);
      groups.get(month).push(r);
    }
    for (const [month,rows] of groups) {
      const file=this.archive(month);
      const old=fs.existsSync(file) ? read(file) : [];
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
      add(read(this.archive(m)));
    }
    return {rows:rows.slice(0,30),more:rows.length>30};
  }
  close() {
    if (this.owned && fs.existsSync(this.lock) && read(this.lock).token===this.owner.token) fs.unlinkSync(this.lock);
    this.writable=false;
  }
}
