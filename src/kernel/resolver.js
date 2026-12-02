// Resolver: field coordinate -> requested source presentation time, applying
// shot-boundary policy, out-of-range policy and the VFR neighborhood.
//
// The time map produced here is the SINGLE source of truth: the renderer samples
// exactly these times, the diagnostic heatmap visualizes exactly these values, and
// the audit exports them. Preview diagnostics can never diverge from final pixels.
import { clamp } from './util.js';
import { fieldCoordinate } from './timefield.js';
import { Timeline, FLAG } from './timeline.js';

/**
 * Shot-boundary transform on the raw mapped time.
 *  - raw:       identity (cross-shot spatial slicing allowed; flagged downstream)
 *  - clamp:     times inside a cut band collapse to the cut time -> frozen seam strip
 *  - monotone:  monotone smoothstep ease through the band (non-decreasing, no reversal)
 * Band width `bandSec` is the half-width in source seconds.
 */
export function boundaryTransform(tRaw, cuts, policy, bandSec) {
  if (policy === 'raw' || !cuts || cuts.length === 0) {
    return { t: tRaw, kind: 'raw', cut: -1 };
  }
  const h = Math.max(0, bandSec || 0);
  for (let c = 0; c < cuts.length; c++) {
    const b = cuts[c].time;
    if (tRaw >= b - h && tRaw <= b + h) {
      if (policy === 'clamp') {
        return { t: b, kind: 'clampPlateau', cut: c };
      }
      // monotone transition
      if (h === 0) return { t: b, kind: 'monotoneCut', cut: c };
      const z = clamp((tRaw - b) / h, -1, 1);
      const a = Math.abs(z);
      const s = a * a * (3 - 2 * a); // smoothstep on |z|
      const phi = z < 0 ? -s : s; // odd, monotone, maps [-1,1] -> [-1,1]
      return { t: b + h * phi, kind: 'monotoneEase', cut: c };
    }
  }
  return { t: tRaw, kind: 'none', cut: -1 };
}

/**
 * Resolve one pixel end-to-end (used by the cursor probe and tests).
 * Returns plain data; no pixel sampling here.
 */
export function resolvePixelTime(args) {
  const { field, x, y, W, H, T, timeWindow, timeline, shotPolicy, bandSec, oob } = args;
  const v = fieldCoordinate(field, x, y, W, H, T);
  const win = timeWindow || { start: timeline.pts[0], end: timeline.pts[timeline.n - 1] };
  const tRaw = win.start + v * (win.end - win.start);
  const bt = boundaryTransform(tRaw, timeline.cuts, shotPolicy || 'raw', bandSec || 0);
  let t = bt.t;
  let flags = 0;
  if (bt.kind === 'clampPlateau') flags |= FLAG.CUT_CLAMP;
  if (bt.kind === 'monotoneEase' || bt.kind === 'monotoneCut') flags |= FLAG.CUT_MONOTONE;

  const pFirst = timeline.pts[0];
  const pLast = timeline.pts[timeline.n - 1];
  let black = false;
  if (t < pFirst || t > pLast) {
    if (oob === 'black') {
      flags |= FLAG.OOB_BLACK;
      black = true;
    } else if (oob === 'loop') {
      flags |= FLAG.OOB_LOOP;
      const span = pLast - pFirst;
      t = pFirst + (((t - pFirst) % span) + span) % span;
    } else {
      flags |= FLAG.OOB_CLAMP;
      t = clamp(t, pFirst, pLast);
    }
  }

  const nb = timeline.neighborhood(t);
  let gated = false;
  if (nb.i0 !== nb.i1 && timeline.shotOfFrame[nb.i0] !== timeline.shotOfFrame[nb.i1]) {
    flags |= FLAG.CROSS_BRACKET;
    if (shotPolicy !== 'raw') {
      // Never blend two different shots across a cut gap: hold the nearer edge frame.
      gated = true;
      flags |= FLAG.CROSS_GATED;
    }
  }

  const primaryFrame = gated || nb.exact >= 0 ? timeline.nearestFrameIndex(t) : nb.i1;
  const shotId = timeline.shotOfFrame[primaryFrame];
  return {
    x, y, T, v, tRaw, tUsed: t,
    boundaryKind: bt.kind,
    cutIndex: bt.cut,
    black,
    flags,
    neighborhood: nb,
    gated,
    primaryFrame,
    shotIndex: shotId,
    shot: timeline.shots[shotId] ? timeline.shots[shotId].id : null,
  };
}

/**
 * Compute the full per-pixel time map for one output frame.
 * This allocation is the diagnostic artifact and the sampling schedule.
 * Returns { timeMap: Float32Array, flags: Uint8Array, frameMap: Int32Array,
 *          blackMap: Uint8Array, stats }.
 */
export function computeTimeMap(params, timeline) {
  const W = params.outWidth;
  const H = params.outHeight;
  const count = W * H;
  const timeMap = new Float32Array(count);
  const flagsMap = new Uint8Array(count);
  const frameMap = new Int32Array(count);
  const blackMap = new Uint8Array(count);

  const field = params.field;
  const T = params.outputTime || 0;
  const win = params.timeWindow || { start: timeline.pts[0], end: timeline.pts[timeline.n - 1] };
  const shotPolicy = params.shotPolicy || 'raw';
  const bandSec = params.bandSec || 0;
  const oob = params.oob || 'clamp';

  const stats = {
    minT: Infinity, maxT: -Infinity,
    flagCounts: {},
    blackPixels: 0,
    cutClampPixels: 0,
    cutMonotonePixels: 0,
    crossBracketPixels: 0,
    gatedPixels: 0,
    oobClampPixels: 0,
    oobLoopPixels: 0,
  };
  const addFlag = (f) => {
    const key = FLAG_NAME[f] || String(f);
    stats.flagCounts[key] = (stats.flagCounts[key] || 0) + 1;
  };

  let p = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++, p++) {
      const r = resolvePixelTime({
        field, x, y, W, H, T, timeWindow: win, timeline,
        shotPolicy, bandSec, oob,
      });
      timeMap[p] = r.tUsed;
      flagsMap[p] = r.flags;
      frameMap[p] = r.primaryFrame;
      if (r.black) blackMap[p] = 1;

      if (r.tUsed < stats.minT) stats.minT = r.tUsed;
      if (r.tUsed > stats.maxT) stats.maxT = r.tUsed;
      if (r.flags) {
        for (const bit of FLAG_BITS) if (r.flags & bit) addFlag(bit);
      }
      if (r.black) stats.blackPixels++;
      if (r.flags & FLAG.CUT_CLAMP) stats.cutClampPixels++;
      if (r.flags & FLAG.CUT_MONOTONE) stats.cutMonotonePixels++;
      if (r.flags & FLAG.CROSS_BRACKET) stats.crossBracketPixels++;
      if (r.flags & FLAG.CROSS_GATED) stats.gatedPixels++;
      if (r.flags & FLAG.OOB_CLAMP) stats.oobClampPixels++;
      if (r.flags & FLAG.OOB_LOOP) stats.oobLoopPixels++;
    }
  }
  if (!Number.isFinite(stats.minT)) {
    stats.minT = timeline.pts[0];
    stats.maxT = timeline.pts[timeline.n - 1];
  }
  return { timeMap, flagsMap, frameMap, blackMap, stats };
}

const FLAG_BITS = [
  FLAG.OOB_CLAMP, FLAG.OOB_BLACK, FLAG.OOB_LOOP, FLAG.CROSS_BRACKET,
  FLAG.CUT_CLAMP, FLAG.CUT_MONOTONE, FLAG.CROSS_GATED,
];
const FLAG_NAME = {
  [FLAG.OOB_CLAMP]: 'oobClamp',
  [FLAG.OOB_BLACK]: 'oobBlack',
  [FLAG.OOB_LOOP]: 'oobLoop',
  [FLAG.CROSS_BRACKET]: 'crossBracket',
  [FLAG.CUT_CLAMP]: 'cutClamp',
  [FLAG.CUT_MONOTONE]: 'cutMonotone',
  [FLAG.CROSS_GATED]: 'crossGated',
};

/** Colorize a time map into RGBA pixels using a deterministic perceptual ramp. */
export function colorizeTimeMap(timeMap, minT, maxT, outRGBA) {
  const span = maxT - minT || 1;
  for (let i = 0; i < timeMap.length; i++) {
    const u = clamp((timeMap[i] - minT) / span, 0, 1);
    // Turbo-ish ramp: dark blue -> cyan -> green -> yellow -> red.
    let r, g, b;
    if (u < 0.25) {
      const k = u / 0.25;
      r = lerp2(20, 0, k); g = lerp2(30, 170, k); b = lerp2(90, 220, k);
    } else if (u < 0.5) {
      const k = (u - 0.25) / 0.25;
      r = lerp2(0, 40, k); g = lerp2(170, 220, k); b = lerp2(220, 120, k);
    } else if (u < 0.75) {
      const k = (u - 0.5) / 0.25;
      r = lerp2(40, 240, k); g = lerp2(220, 220, k); b = lerp2(120, 40, k);
    } else {
      const k = (u - 0.75) / 0.25;
      r = lerp2(240, 200, k); g = lerp2(220, 40, k); b = lerp2(40, 30, k);
    }
    const o = i * 4;
    outRGBA[o] = r; outRGBA[o + 1] = g; outRGBA[o + 2] = b; outRGBA[o + 3] = 255;
  }
}
function lerp2(a, b, t) { return Math.round(a + (b - a) * t); }
