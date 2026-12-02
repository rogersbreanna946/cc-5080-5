// Media-time query component.
//
// Consumes: outputSeconds T (+ a fieldCoordinate v for a single pixel)
// Emits:    sourceSeconds, resolved frameIndex, shot id, flags
//
// This layer owns the source-time semantics that used to live in resolver.js:
// the time window map, shot-boundary transform, out-of-range policy and the
// VFR presentation neighbourhood. It replaces the old monolithic
// resolvePixelTime / computeTimeMap pair with explicit, independently testable
// functions, while keeping a thin compatibility adapter for the legacy entry
// points (see legacySliceAdapter).
//
// Units: every time here is REAL presentation seconds (timeline PTS). Frame
// indices are derived from PTS, never from a fixed-fps multiplication.
import { clamp } from '../util.js';
import { fieldCoordinate } from './field-eval.js';
import { FLAG } from '../timeline.js';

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
 * Layer 1: fieldCoordinate -> raw requested sourceSeconds, before shot/OOB policy.
 * v is normalized [0,1]; the window is the requested t0..t1 source interval.
 */
export function mapFieldCoordinateToSourceTime(v, timeWindow, timeline) {
  const win = timeWindow || { start: timeline.pts[0], end: timeline.pts[timeline.n - 1] };
  return win.start + v * (win.end - win.start);
}

/**
 * Layer 2: apply shot-boundary policy, out-of-range policy and derive the VFR
 * neighborhood + primary frame. Pure function of (sourceSeconds, timeline, config).
 */
export function querySourceTime(tRaw, timeline, cfg = {}) {
  const shotPolicy = cfg.shotPolicy || 'raw';
  const bandSec = cfg.bandSec || 0;
  const oob = cfg.oob || 'clamp';

  const bt = boundaryTransform(tRaw, timeline.cuts, shotPolicy, bandSec);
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
    tRaw, tUsed: t,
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
 * Full spatial query for one pixel: screenPixel -> sourceSeconds -> frame.
 * Keeps the original result shape (x,y,T,v,tRaw,tUsed,...) so callers can adopt
 * it without changing their consumers.
 */
export function evaluatePixelTime(args) {
  const { field, x, y, W, H, T, timeWindow, timeline, shotPolicy, bandSec, oob } = args;
  const v = fieldCoordinate(field, x, y, W, H, T);
  const tRaw = mapFieldCoordinateToSourceTime(v, timeWindow, timeline);
  const q = querySourceTime(tRaw, timeline, { shotPolicy, bandSec, oob });
  return { x, y, T, v, ...q };
}

/**
 * Compatibility adapter for the pre-split entry point.
 * Historically this function signature (field-based args) was the public pixel
 * query. It now simply forwards to evaluatePixelTime so existing callers and old
 * samples keep running unchanged; new code should prefer mapFieldCoordinateToSourceTime /
 * querySourceTime directly.
 */
export function resolvePixelTime(args) {
  return evaluatePixelTime(args);
}

/**
 * Generic per-pixel time-map builder shared by every mapping source.
 * `rawTimeAt(x, y, W, H, T, win)` returns the raw requested sourceSeconds for a
 * pixel (field-based or row-map based); this core applies shot/OOB policy and
 * accumulates the audited stats. Keeps a single implementation of the map +
 * stats contract so field and row-map diagnostics can never drift.
 */
export function buildTimeMap(params, timeline, rawTimeAt) {
  const W = params.outWidth;
  const H = params.outHeight;
  const count = W * H;
  const timeMap = new Float32Array(count);
  const flagsMap = new Uint8Array(count);
  const frameMap = new Int32Array(count);
  const blackMap = new Uint8Array(count);

  const T = params.outputTime || 0;
  const win = params.timeWindow || { start: timeline.pts[0], end: timeline.pts[timeline.n - 1] };
  const cfg = {
    shotPolicy: params.shotPolicy || 'raw',
    bandSec: params.bandSec || 0,
    oob: params.oob || 'clamp',
  };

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
      const tRaw = rawTimeAt(x, y, W, H, T, win);
      const r = querySourceTime(tRaw, timeline, cfg);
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

/**
 * Compute the full per-pixel time map for one output frame from the spatial field.
 * Returns { timeMap, flagsMap, frameMap, blackMap, stats }.
 */
export function computeTimeMap(params, timeline) {
  const field = params.field;
  return buildTimeMap(params, timeline, (x, y, W, H, T, win) => {
    const v = fieldCoordinate(field, x, y, W, H, T);
    return mapFieldCoordinateToSourceTime(v, win, timeline);
  });
}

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
