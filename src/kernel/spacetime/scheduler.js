// Offline frame-read scheduler.
//
// Decoupling principle: resolving WHICH frames a slice needs (pure, cheap,
// deterministic) is separate from actually READING/decoding them (slow,
// async, may return late). Each mapping version gets a monotonically increasing
// generation. Jobs are tagged with the generation they were created for. When a
// segment moves and the mapping changes, the generation advances and any task
// still in flight for an older generation is treated as STALE: its result is
// dropped and never written into the current frame. That is what lets a slice
// move while old reads are still returning without corrupting the preview.
//
// The scheduler also carries the mapping identity through every task, so an
// exported row and a UI-viewed row that were produced for the same edit share
// one identity even if they were read in different jobs.

export class FrameReadScheduler {
  constructor() {
    this.generation = 0;
    this.identity = null;
    this.inflight = new Map(); // taskId -> { generation, identity, range }
    this.stats = { scheduled: 0, completed: 0, staleDropped: 0, invalidated: 0, committed: 0 };
    this._seq = 0;
  }

  /** Start a new mapping version. Older in-flight tasks become stale. */
  advance(mappingIdentity) {
    this.generation += 1;
    this.identity = mappingIdentity ?? null;
    return this.generation;
  }

  /** Register a read task for the current generation. Returns a handle. */
  schedule(range, meta = {}) {
    const task = {
      id: ++this._seq,
      generation: this.generation,
      identity: this.identity,
      range: { start: range.start | 0, end: range.end | 0 },
      meta,
      createdAt: Date.now(),
    };
    this.inflight.set(task.id, task);
    this.stats.scheduled += 1;
    return task;
  }

  /** True if a completed task may still be committed to the live frame. */
  isCurrent(task) {
    return task.generation === this.generation;
  }

  /**
   * Commit a completed read. `apply(value)` runs ONLY if the task is still the
   * current generation; a late return from an older generation is dropped.
   */
  commit(task, value, apply) {
    const live = this.inflight.get(task.id) === task;
    if (!live) return { committed: false, reason: 'unknown-task' };
    this.inflight.delete(task.id);
    this.stats.completed += 1;
    if (!this.isCurrent(task)) {
      this.stats.staleDropped += 1;
      return { committed: false, reason: 'stale-generation', taskGeneration: task.generation, current: this.generation };
    }
    apply?.(value);
    this.stats.committed += 1;
    return { committed: true, identity: task.identity, generation: task.generation };
  }

  /** Drop every in-flight task (e.g. on source change). */
  invalidateAll() {
    this.stats.invalidated += this.inflight.size;
    this.inflight.clear();
    this.generation += 1;
  }

  get pending() {
    return this.inflight.size;
  }

  getStats() {
    return { ...this.stats, pending: this.inflight.size, generation: this.generation, identity: this.identity };
  }
}

/**
 * Drive an async read pipeline through the scheduler. `plan` returns
 * { task, run } where run() resolves the frames. Stale completions are dropped;
 * only the latest generation's completion is returned.
 */
export async function runScheduledRead(scheduler, plan) {
  const { range } = plan;
  const task = scheduler.schedule(range, plan.meta);
  let value;
  try {
    value = await plan.run(task);
  } catch (err) {
    scheduler.inflight.delete(task.id);
    scheduler.stats.completed += 1;
    if (!scheduler.isCurrent(task)) return { committed: false, reason: 'stale-generation', error: err };
    throw err;
  }
  const commitOutcome = scheduler.commit(task, value, plan.apply);
  if (!commitOutcome.committed || !scheduler.isCurrent(task)) {
    return { committed: false, reason: commitOutcome.reason || 'stale-generation' };
  }
  // Report the resolved read value; an apply callback's own return is irrelevant.
  return { committed: true, value, identity: task.identity };
}
