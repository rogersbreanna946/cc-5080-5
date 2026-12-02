// FrameStore: presentation-timeline frame cache with an explicit memory budget
// and LRU eviction. The loader is host-injected (Node reads PNG files / decodes
// video; the browser fetches frame PNGs into ImageData).
//
// Range management contract: callers ensure an index RANGE before rendering a
// tile; requested frames are pinned for that tile. Eviction never removes
// pinned frames, and cache pressure never truncates the requested time range —
// a cache miss simply re-invokes the loader. Stats make cache behavior auditable.

export class FrameStore {
  /**
   * @param {import('../kernel/timeline.js').Timeline} timeline
   * @param {(i:number)=>Promise<{width:number,height:number,data:Uint8Array|Uint8ClampedArray}>} loader
   * @param {object} [opts]
   */
  constructor(timeline, loader, opts = {}) {
    this.timeline = timeline;
    this.loader = loader;
    this.maxBytes = opts.maxBytes ?? 384 * 1024 * 1024;
    this.maxFrames = opts.maxFrames ?? 600;
    this.cache = new Map(); // index -> entry
    this.pinned = new Set();
    this.clock = 0;
    this.stats = { loads: 0, cacheHits: 0, frameAccesses: 0, evictions: 0, bytes: 0, peakBytes: 0, budgetOverruns: 0 };
  }

  byteSize(frame) {
    return frame.width * frame.height * 4;
  }

  peekFrame(i) {
    const e = this.cache.get(i);
    return e ? e.frame : undefined;
  }

  getFrame(i) {
    const e = this.cache.get(i);
    if (e) {
      e.lastUsed = ++this.clock;
      this.stats.cacheHits++;
      this.stats.frameAccesses++;
      return e.frame;
    }
    return undefined;
  }

  has(i) {
    return this.cache.has(i);
  }

  async ensureIndices(start, end, opts = {}) {
    const s = Math.max(0, start | 0);
    const e = Math.min(this.timeline.n - 1, end | 0);
    if (s > e) return;
    for (let i = s; i <= e; i++) {
      if (!this.cache.has(i)) {
        const frame = await this.loader(i);
        this._insert(i, frame);
        this.stats.loads++;
      }
    }
    if (opts.pin) {
      for (let i = s; i <= e; i++) this.pinned.add(i);
    }
    this._evict();
  }

  async ensureTimeRange(tMin, tMax, opts = {}) {
    const range = this.timeline.requiredIndexRange(tMin, tMax);
    return this.ensureIndices(range.start, range.end, opts);
  }

  unpinRange(start, end) {
    const s = Math.max(0, start | 0);
    const e = Math.min(this.timeline.n - 1, end | 0);
    for (let i = s; i <= e; i++) this.pinned.delete(i);
    this._evict();
  }

  pin(i) { this.pinned.add(i); }
  unpin(i) { this.pinned.delete(i); }

  _insert(i, frame) {
    const bytes = this.byteSize(frame);
    this.cache.set(i, { frame, bytes, lastUsed: ++this.clock });
    this.stats.bytes += bytes;
    if (this.stats.bytes > this.stats.peakBytes) this.stats.peakBytes = this.stats.bytes;
  }

  _evict() {
    let guard = 0;
    while (
      (this.stats.bytes > this.maxBytes || this.cache.size > this.maxFrames) &&
      guard++ < 100000
    ) {
      let victim = -1;
      let lru = Infinity;
      for (const [i, e] of this.cache) {
        if (this.pinned.has(i)) continue;
        if (e.lastUsed < lru) { lru = e.lastUsed; victim = i; }
      }
      if (victim === -1) {
        // Everything resident is pinned (single tile range larger than budget).
        if (this.stats.bytes > this.maxBytes) this.stats.budgetOverruns++;
        break;
      }
      const e = this.cache.get(victim);
      this.stats.bytes -= e.bytes;
      this.cache.delete(victim);
      this.stats.evictions++;
    }
  }

  clear() {
    this.cache.clear();
    this.pinned.clear();
    this.stats.bytes = 0;
  }

  getStats() {
    return {
      ...this.stats,
      residentFrames: this.cache.size,
      pinnedFrames: this.pinned.size,
      maxBytes: this.maxBytes,
      maxFrames: this.maxFrames,
      residentBytes: this.stats.bytes,
      residentMB: +(this.stats.bytes / 1048576).toFixed(2),
      peakMB: +(this.stats.peakBytes / 1048576).toFixed(2),
      budgetMB: +(this.maxBytes / 1048576).toFixed(1),
    };
  }
}

/** In-memory store over pre-decoded frames (tests / synthetic sources). */
export class ArrayFrameStore {
  constructor(timeline, frames) {
    this.timeline = timeline;
    this.frames = frames; // array of {width,height,data}
    this.stats = { loads: frames.length, cacheHits: 0, evictions: 0, bytes: frames.reduce((a, f) => a + f.width * f.height * 4, 0), peakBytes: 0 };
  }
  peekFrame(i) { return this.frames[i]; }
  getFrame(i) { this.stats.cacheHits++; return this.frames[i]; }
  async ensureIndices() {}
  unpinRange() {}
  getStats() { return { ...this.stats, residentFrames: this.frames.length, residentMB: +(this.stats.bytes / 1048576).toFixed(2) }; }
}
