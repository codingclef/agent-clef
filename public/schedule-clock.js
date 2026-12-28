// Shared by the editor and the local timer. Calendar math uses UTC as a wall-clock index.
const day = 86400000;
const formatters = new Map();
function formatter(zone) {
  if (!formatters.has(zone)) {
    if (formatters.size >= 100) formatters.clear();
    formatters.set(zone, new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit',
      hour:'2-digit', minute:'2-digit', hourCycle:'h23',
    }));
  }
  return formatters.get(zone);
}
function wall(ts, zone) {
  const parts = Object.fromEntries(formatter(zone).formatToParts(ts).map(p => [p.type,p.value]));
  return Date.UTC(+parts.year, parts.month-1, +parts.day, +parts.hour, +parts.minute);
}
function match(job, stamp) {
  const d = new Date(stamp);
  switch (job.repeat) {
    case 'once': return d.toISOString().slice(0,10) === job.date;
    case 'daily': return true;
    case 'weekdays': return d.getUTCDay() > 0 && d.getUTCDay() < 6;
    case 'weekly': return d.getUTCDay() === job.weekday;
    case 'monthly': return d.getUTCDate() === job.monthday;
    default: throw new RangeError('repeat');
  }
}
function instant(stamp, zone) {
  const offsets = [stamp-day, stamp+day].map(t => wall(t,zone)-t);
  // The larger offset is the first occurrence during a fall-back overlap.
  for (const offset of new Set(offsets.sort((a,b) => b-a))) {
    if (wall(stamp-offset,zone) === stamp) return stamp-offset;
  }
  return null;
}
export function nextTimes(job, after, count=3) {
  const [h,m] = job.time.split(':').map(Number);
  const today = Math.floor(wall(after,job.zone)/day)*day;
  const start = job.repeat === 'once' ? Date.parse(job.date+'T00:00:00Z') : today;
  const result = [];
  for (let i=0; i<(job.repeat === 'once' ? 1 : 400) && result.length<count; i++) {
    const date = start+i*day;
    if (!match(job,date)) continue;
    const due = instant(date+(h*60+m)*60000,job.zone);
    if (due !== null && due > after) result.push(due);
  }
  return result;
}

// Summarize long sleep intervals without replaying individual runs.
export function elapsed(job, now) {
  let latest = job.nextAt, count = 1;
  if (job.repeat !== 'once') {
    const end = Math.floor(wall(now,job.zone)/day)*day;
    const first = wall(latest,job.zone);
    for (let d=first+day; d<end+day; d+=day) {
      if (!match(job,d)) continue;
      const due = instant(d,job.zone);
      if (due !== null && due <= now) { latest = due; count++; }
    }
  }
  return { latest, count };
}
