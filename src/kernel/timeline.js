// Timeline: source as an ordered image sequence with REAL presentation timestamps.
// Handles variable frame rate (VFR) via PTS, shot segmentation and cut boundaries.
import { clamp, lowerBoundIndex, upperBoundIndex } from './util.js';

export const FLAG = {
  OOB_CLAMP: 1 << 0,    // requested time outside PTS range -> edge frame held
  OOB_BLACK: 1 << 1,    // requested time outside PTS range -> black
  OOB_LOOP: 1 << 2,     // requested time wrapped into the timeline
  CROSS_BRACKET: 1 << 3,// interpolation neighborhood straddles a shot cut
  CUT_CLAMP: 1 << 4,    // shot policy clamped the pixel time onto a cut plateau
  CUT_MONOTONE: 1 << 5, // shot policy applied the monotone boundary ease
  CROSS_GATED: 1 << 6,  // cross-shot blend was suppressed (nearest boundary frame)
};

/**
 * Build a Timeline from a manifest.
 * manifest: {
 *   width, height,
 *   pts: number[] | null,          // explicit presentation seconds per frame (VFR)
 *   fps: number | null,           // constant rate fallback when pts absent
 *   frames: [{ pts?: number, shot?: string|number }],
 *   shots?: [{ id, first, last }] // explicit shot frame ranges (inclusive)
 * }
 */
export class Timeline {
  constructor(manifest = {}) {
    const frames = manifest.frames || [];
    const n = frames.length || (manifest.pts ? manifest.pts.length : 0);
    if (n === 0) throw new Error('Timeline 需要至少一个源帧');

    let pts;
    if (Array.isArray(manifest.pts) && manifest.pts.length === n) {
      pts = Float64Array.from(manifest.pts.map(Number));
    } else if (Array.isArray(frames) && frames.some((f) => Number.isFinite(f.pts))) {
      pts = Float64Array.from(frames.map((f) => Number(f.pts)));
    } else {
      const fps = Number(manifest.fps) > 0 ? Number(manifest.fps) : 30;
      pts = Float64Array.from({ length: n }, (_, i) => i / fps);
    }
    for (let i = 1; i < n; i++) {
      if (!(pts[i] > pts[i - 1])) {
        throw new Error(`PTS 必须严格递增：帧 ${i - 1}=${pts[i - 1]}s, 帧 ${i}=${pts[i]}s`);
      }
    }

    this.pts = pts;
    this.n = n;
    this.width = manifest.width | 0;
    this.height = manifest.height | 0;
    this.fpsNominal = manifest.fps || null;
    this.vfr = this._detectVfr(pts);

    // Shot assignment per frame.
    this.shotOfFrame = new Int32Array(n).fill(-1);
    this.shots = [];
    if (Array.isArray(manifest.shots) && manifest.shots.length) {
      manifest.shots.forEach((s, k) => {
        const first = clamp(s.first | 0, 0, n - 1);
        const last = clamp(s.last | 0, first, n - 1);
        const id = s.id ?? `S${k}`;
        const shotIndex = this.shots.length;
        this.shots.push({
          id: String(id),
          index: shotIndex,
          first,
          last,
          t0: pts[first],
          t1: pts[last],
          name: s.name || `镜头 ${k + 1}`,
        });
        for (let i = first; i <= last; i++) this.shotOfFrame[i] = shotIndex;
      });
    } else {
      // Single shot covering everything.
      this.shots.push({ id: 'S0', index: 0, first: 0, last: n - 1, t0: pts[0], t1: pts[n - 1], name: '镜头 1' });
      this.shotOfFrame.fill(0);
    }

    // Any frame carrying an explicit shot tag not covered by ranges -> own segments.
    if (Array.isArray(frames)) {
      frames.forEach((f, i) => {
        if (this.shotOfFrame[i] === -1 && f.shot != null) {
          let s = this.shots.find((sh) => sh.id === String(f.shot));
          if (!s) {
            s = { id: String(f.shot), index: this.shots.length, first: i, last: i, t0: pts[i], t1: pts[i], name: `镜头 ${f.shot}` };
            this.shots.push(s);
          }
          this.shotOfFrame[i] = s.index;
          if (i < s.first) s.first = i;
          if (i > s.last) s.last = i;
          s.t0 = pts[s.first];
          s.t1 = pts[s.last];
        }
      });
    }
    // Re-sort shots by first frame and rebuild shotOfFrame for contiguous ranges.
    this.shots.sort((a, b) => a.first - b.first);
    this.shots.forEach((s, k) => {
      s.index = k;
      for (let i = s.first; i <= s.last; i++) this.shotOfFrame[i] = k;
    });

    // Cuts: boundary time = PTS of the first frame of the new shot.
    this.cuts = [];
    for (let k = 1; k < this.shots.length; k++) {
      const prev = this.shots[k - 1];
      const cur = this.shots[k];
      if (cur.first > prev.last) {
        // Gap between declared ranges: fill frames in between into the previous shot.
        for (let i = prev.last + 1; i < cur.first; i++) this.shotOfFrame[i] = prev.index;
        prev.last = cur.first - 1;
        prev.t1 = pts[prev.last];
      }
      const frameB = cur.first;
      const frameA = Math.max(0, frameB - 1);
      this.cuts.push({
        time: pts[frameB],
        shotA: prev.index,
        shotB: cur.index,
        frameA,
        frameB,
        edgeTimeA: pts[frameA],
      });
    }
  }

  _detectVfr(pts) {
    if (pts.length < 3) return false;
    const d0 = pts[1] - pts[0];
    for (let i = 2; i < pts.length; i++) {
      if (Math.abs(pts[i] - pts[i - 1] - d0) > 1e-6) return true;
    }
    return false;
  }

  get duration() {
    return this.pts[this.n - 1] - this.pts[0];
  }

  /** Presentation-time neighborhood around t. All times are real seconds. */
  neighborhood(t) {
    const pts = this.pts;
    const n = this.n;
    if (t <= pts[0]) return { i0: 0, i1: 0, p0: pts[0], p1: pts[0], w: 0, exact: 0, clamped: true };
    if (t >= pts[n - 1]) return { i0: n - 1, i1: n - 1, p0: pts[n - 1], p1: pts[n - 1], w: 0, exact: n - 1, clamped: true };
    const ge = upperBoundIndex(pts, t); // first pts >= t
    if (pts[ge] === t) return { i0: ge, i1: ge, p0: t, p1: t, w: 0, exact: ge };
    const i1 = ge;
    const i0 = ge - 1;
    const p0 = pts[i0];
    const p1 = pts[i1];
    return { i0, i1, p0, p1, w: (t - p0) / (p1 - p0), exact: -1 };
  }

  /** Frame index whose PTS is nearest to t. */
  nearestFrameIndex(t) {
    const nb = this.neighborhood(t);
    if (nb.exact >= 0) return nb.exact;
    return Math.abs(t - nb.p0) <= Math.abs(nb.p1 - t) ? nb.i0 : nb.i1;
  }

  /** Index range of frames whose PTS could be sampled for times in [tMin, tMax]. */
  requiredIndexRange(tMin, tMax) {
    const a = this.neighborhood(Math.min(tMin, tMax)).i0;
    const b = this.neighborhood(Math.max(tMin, tMax)).i1;
    return { start: Math.max(0, a), end: Math.min(this.n - 1, b) };
  }

  shotAtTime(t) {
    const i = this.nearestFrameIndex(t);
    return this.shots[this.shotOfFrame[i]] || this.shots[0];
  }

  /** Summarize PTS intervals for the UI / audit. */
  describe() {
    return {
      n: this.n,
      width: this.width,
      height: this.height,
      vfr: this.vfr,
      fpsNominal: this.fpsNominal,
      timeRange: [this.pts[0], this.pts[this.n - 1]],
      avgInterval: this.duration / Math.max(1, this.n - 1),
      shots: this.shots.map((s) => ({ id: s.id, name: s.name, first: s.first, last: s.last, t0: s.t0, t1: s.t1 })),
      cuts: this.cuts.map((c) => ({ time: c.time, shotA: this.shots[c.shotA]?.id, shotB: this.shots[c.shotB]?.id, frameA: c.frameA, frameB: c.frameB })),
    };
  }
}

/**
 * Auto-detect shot cuts from decoded frames (mean absolute difference + hist).
 * frames: array of RGBA buffers {width,height,data} OR Uint8ClampedArray with w/h.
 * Returns cut frame indices (the first frame of each new shot).
 */
export function detectCuts(frames, opts = {}) {
  const threshold = opts.threshold ?? 22; // mean RGB difference 0..255
  const minGap = opts.minGap ?? 6;
  const cuts = [];
  let lastCut = -minGap;
  let prev = frames[0];
  for (let i = 1; i < frames.length; i++) {
    const cur = frames[i];
    const a = prev.data || prev;
    const b = cur.data || cur;
    const step = 4 * 4; // sample every 4th pixel
    let sum = 0;
    let count = 0;
    for (let p = 0; p < a.length && p < b.length; p += step) {
      sum += Math.abs(a[p] - b[p]) + Math.abs(a[p + 1] - b[p + 1]) + Math.abs(a[p + 2] - b[p + 2]);
      count += 3;
    }
    const mad = sum / count;
    if (mad > threshold && i - lastCut >= minGap) {
      cuts.push({ frame: i, mad });
      lastCut = i;
    }
    prev = cur;
  }
  return cuts;
}

/** Build a manifest with explicit shot ranges from detected cut frame indices. */
export function manifestFromCuts(baseManifest, cutFrames) {
  const n = baseManifest.frames?.length || baseManifest.pts?.length;
  const bounds = [0, ...cutFrames.map((c) => (typeof c === 'number' ? c : c.frame)), n];
  const shots = [];
  for (let k = 0; k < bounds.length - 1; k++) {
    shots.push({ id: `S${k}`, name: `镜头 ${k + 1}`, first: bounds[k], last: bounds[k + 1] - 1 });
  }
  return { ...baseManifest, shots };
}
