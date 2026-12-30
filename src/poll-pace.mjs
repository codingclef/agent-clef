const RECENT_MS = 2 * 60 * 1000;
const NEEDS_CHANGE = new Set(['no_python', 'schema']);

/** Can a card change without anything being written, or is more activity likely right now? */
export function isBusy({ tasks = [], adapters = {} }, now = Date.now()) {
  // What could not be read is tried again soon, unless only a changed file can help.
  if (Object.values(adapters).some((a) => a.readFailed > (a.lasting || 0) || (a.reasonCode && !a.reasonLasts && !NEEDS_CHANGE.has(a.reasonCode)))) return true;
  return tasks.some((task) => (task.sourceUnavailable && !task.sourceDeleted) || task.liveRun?.status === 'running' || task.liveRun?.approval ||
    now - (task.updatedAt || 0) < RECENT_MS ||
    // Nobody waits for what an archived session does elsewhere.
    (!task.archived && (task.turnActive ||
      // A state the user chose by hand stays until it is changed by hand.
      (task.status === 'running' && !task.statusOverride) ||
      hasRunningWorker(task))));
}

const hasRunningWorker = (task) => (task.workers || []).some((w) => w.status === 'running' || hasRunningWorker(w));

/** Decides at every base interval whether to collect now, or to wait because nothing goes on. */
export class PollPace {
  constructor({ base, idle }) {
    Object.assign(this, { base, idle, lastAt: 0, stamp: null, busy: true });
  }

  started(stamp, now = Date.now()) {
    this.stamp = stamp;
    this.lastAt = now;
    this.busy = true; // stays so if the poll fails, which makes the next tick try again
  }

  finished(snapshot, now = Date.now()) {
    this.busy = isBusy(snapshot, now);
  }

  isDue(snapshot, readStamp, now = Date.now()) {
    if (this.idle <= this.base) return true;
    // The next tick would be too late, or the clock was set back.
    if (now - this.lastAt + this.base > this.idle || now < this.lastAt) return true;
    // `busy` is what the last poll saw: a page can have fetched a newer state without notifying.
    return this.busy || isBusy(snapshot, now) || readStamp() !== this.stamp;
  }
}
