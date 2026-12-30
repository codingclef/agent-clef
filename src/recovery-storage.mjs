import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Flush only data already written by the CLI. Never open for writing, copy a
// conversation, or replace a transcript that another process may still own.
export function protectTranscript(agent, task) {
  let file, timer, flushing;
  const saved = new Map();
  async function flush(name) {
    const stats = await fs.promises.lstat(name, {bigint:true});
    if (!stats.isFile()) return;
    const key = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join('/');
    if (saved.get(name) === key) return;
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const handle = await fs.promises.open(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const opened = await handle.stat({bigint:true});
      if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) return;
      await handle.sync();
    } finally { await handle.close(); }
    if (!saved.has(name)) {
      const dir = await fs.promises.open(path.dirname(name),'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
    saved.set(name,key);
  }
  function checkpoint() {
    if (!file || flushing) return flushing;
    const names = [file];
    if (agent==='Gemini' && path.basename(file)==='transcript.jsonl') {
      names.push(path.join(path.dirname(file),'transcript_full.jsonl'));
    }
    // Missing optional files and transient failures are retried on the next tick.
    flushing=Promise.allSettled(names.map(flush)).finally(()=>{ flushing=null; });
    return flushing;
  }
  function observe(current) {
    const next=current?.[Symbol.for('clef.transcript')];
    if (typeof next!=='string' || !next.endsWith('.jsonl') || file===next) return;
    file=next;
    timer ??= setInterval(checkpoint,1000).unref();
    checkpoint();
  }
  observe(task);
  return { observe, get located() { return Boolean(file); }, finish() {
    clearInterval(timer);
    return flushing ? flushing.then(checkpoint) : checkpoint();
  }};
}

// Require both a different boot and a transcript untouched since that boot.
// Restarting the dashboard, clock skew alone or an unknown OS is insufficient.
function currentBoot() {
  try {
    if (process.platform==='linux') return {
      id:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),
      at:Number(fs.readFileSync('/proc/stat','utf8').match(/^btime (\d+)/m)[1])*1000,
    };
    if (process.platform==='darwin') {
      const [time,id]=execFileSync('/usr/sbin/sysctl',['-n','kern.boottime','kern.bootsessionuuid'],
        {encoding:'utf8',timeout:1500,stdio:['ignore','pipe','ignore']}).trim().split('\n');
      return {id,at:Number(time.match(/sec = (\d+)/)[1])*1000};
    }
  } catch {}
  return {};
}
export const boot=currentBoot();

export function earlierBoot(row,current=boot) {
  return Boolean(current.id && row.boot && row.boot!==current.id && row.start && row.start<current.at);
}

export function staleTurn(task, row, current=boot) {
  if (!earlierBoot(row,current) || !row.sent || !row.pid ||
      task.recovery?.reason!=='tools' || task.cli || task.handed || task.handoff?.busy ||
      task[Symbol.for('clef.liveHook')] || task[Symbol.for('clef.invalidHistory')]) return false;
  try {
    const stat=fs.lstatSync(task[Symbol.for('clef.transcript')]);
    return stat.isFile() && Math.max(row.sent,task.updatedAt,stat.mtimeMs,stat.ctimeMs)<current.at;
  } catch { return false; }
}
