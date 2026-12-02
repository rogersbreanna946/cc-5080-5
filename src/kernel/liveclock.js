// Live scheduling policy.
//
// In real-time mode the source behaves like a live/image-stream feed: at wall
// clock `now` only frames with presentation time <= availabilityHorizon are
// readable (source latency + playback rate). The slice field may request times
// beyond that horizon; the scheduler must NOT sample missing future content.
// Instead the output clock is held back by the necessary lookahead latency and
// the UI reports the delay. This is a pure, testable clock — the browser UI
// drives it with requestAnimationFrame and the audit suite tests invariants.
import { fieldCoordinateBounds } from './timefield.js';

export class LiveClock {
  /**
   * @param {object} opts
   * @param {number} opts.sourceDuration  total source presentation span (s)
   * @param {number} [opts.sourceLatency]  fixed ingest latency (s)
   * @param {number} [opts.rate]           source presentation seconds per wall second
   * @param {number} [opts.startWall]      wall-clock start (ms, performance-ish)
   */
  constructor(opts = {}) {
    this.sourceDuration = opts.sourceDuration ?? 8;
    this.sourceLatency = opts.sourceLatency ?? 0.6;
    this.rate = opts.rate ?? 1;
    this.startWall = opts.startWall ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this._outputT = 0;
    this._held = false;
  }

  nowWall(nowMs) {
    return nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
  }

  /** Presentation time of the newest source frame readable at wall time nowMs. */
  availabilityHorizon(nowMs) {
    const wallSec = (this.nowWall(nowMs) - this.startWall) / 1000;
    return Math.max(0, wallSec * this.rate - this.sourceLatency);
  }

  /**
   * Advance the output clock by dtOutput seconds, gated by what the field at the
   * candidate output time can request. `requiredMaxT(T)` returns the maximum
   * source time the field will sample for output time T (conservative).
   * Returns the scheduling decision.
   */
  advance(dtOutput, nowMs, requiredMaxT) {
    const candidate = this._outputT + dtOutput;
    const horizon = this.availabilityHorizon(nowMs);
    const need = requiredMaxT ? requiredMaxT(candidate) : candidate;
    if (need > horizon + 1e-9) {
      // Future content is not readable yet: hold the output clock and report the
      // minimum extra wall delay required before this output time can be rendered.
      const deficit = need - horizon; // source seconds
      const waitWallMs = (deficit / Math.max(1e-6, this.rate)) * 1000;
      this._held = true;
      return {
        outputT: this._outputT,
        advanced: false,
        held: true,
        horizon,
        requiredMax: need,
        delayMs: waitWallMs + this.sourceLatency * 0, // deficit already accounts latency
        reason: 'waiting-for-future-source',
      };
    }
    this._outputT = candidate;
    this._held = false;
    return {
      outputT: this._outputT,
      advanced: true,
      held: false,
      horizon,
      requiredMax: need,
      delayMs: 0,
      reason: 'ok',
    };
  }

  get outputT() {
    return this._outputT;
  }

  get held() {
    return this._held;
  }

  reset() {
    this._outputT = 0;
    this._held = false;
    this.startWall = this.nowWall();
  }
}

/**
 * Compute the conservative maximum requested source time for a params set over
 * the output timeline, using the field coordinate bounds at each output T.
 * The UI / export planner uses this for the live latency badge.
 */
export function estimateRequiredMaxT(params, timeline, T) {
  const win = params.timeWindow || { start: timeline.pts[0], end: timeline.pts[timeline.n - 1] };
  const [, hiV] = fieldCoordinateBounds(params.field, params.outWidth, params.outHeight, T);
  // Boundary transforms can extend the raw mapped range by the band half-width.
  const margin = (params.shotPolicy === 'monotone' || params.shotPolicy === 'clamp') ? (params.bandSec || 0) : 0;
  return win.start + hiV * (win.end - win.start) + margin;
}
