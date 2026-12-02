// Slice renderer: orchestrates the pure time-map + tile sampling against a
// FrameStore. Tiles keep the resident frame set bounded under a memory budget:
// each tile's required PTS index range is ensured (pinned) only while its pixels
// are rendered, then released for LRU eviction. The requested time interval is
// never clipped — cache pressure only causes re-decoding, never missing pixels.
import { computeTimeMap } from './resolver.js';
import { renderTileInto } from './sampler.js';

export const TILE_SIZE = 96;

export function tileRects(W, H, tile = TILE_SIZE) {
  const rects = [];
  for (let y0 = 0; y0 < H; y0 += tile) {
    for (let x0 = 0; x0 < W; x0 += tile) {
      rects.push({ x0, y0, w: Math.min(tile, W - x0), h: Math.min(tile, H - y0) });
    }
  }
  return rects;
}

/**
 * Render one output frame.
 * @param {object} params full serializable slice params (outWidth/outHeight/outputTime/...)
 * @param {import('./timeline.js').Timeline} timeline
 * @param {object} store FrameStore with getFrame(i) and optional async ensureIndices(range, opts)
 * @returns {Promise<{image:{width,height,data:Uint8ClampedArray}, timeMap, flagsMap, frameMap, blackMap, stats, cacheStats}>}
 */
export async function renderOutputFrame(params, timeline, store, hooks = {}) {
  const W = params.outWidth;
  const H = params.outHeight;
  if (!W || !H) throw new Error('参数缺少 outWidth/outHeight');

  const maps = computeTimeMap(params, timeline);
  const image = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };

  const rects = tileRects(W, H, params.tileSize || TILE_SIZE);
  let tileIndex = 0;
  for (const rect of rects) {
    // Time extent inside this tile -> required source frame index range.
    let tMin = Infinity;
    let tMax = -Infinity;
    for (let y = rect.y0; y < rect.y0 + rect.h; y++) {
      const row = y * W;
      for (let x = rect.x0; x < rect.x0 + rect.w; x++) {
        const t = maps.timeMap[row + x];
        if (t < tMin) tMin = t;
        if (t > tMax) tMax = t;
      }
    }
    const range = timeline.requiredIndexRange(tMin, tMax);
    if (typeof store.ensureIndices === 'function') {
      await store.ensureIndices(range.start, range.end, { pin: true, reason: 'tile' });
    }
    try {
      renderTileInto(image.data, maps, params, timeline, store, rect);
    } finally {
      if (typeof store.unpinRange === 'function') store.unpinRange(range.start, range.end);
    }
    tileIndex++;
    hooks.onTile?.({ tileIndex, tileCount: rects.length, rect, range });
  }

  return {
    image,
    timeMap: maps.timeMap,
    flagsMap: maps.flagsMap,
    frameMap: maps.frameMap,
    blackMap: maps.blackMap,
    stats: maps.stats,
    cacheStats: typeof store.getStats === 'function' ? store.getStats() : null,
  };
}

/** Synchronous whole-frame render for stores that already hold every frame (tests). */
export function renderFrameSync(params, timeline, store) {
  const maps = computeTimeMap(params, timeline);
  const image = { width: params.outWidth, height: params.outHeight, data: new Uint8ClampedArray(params.outWidth * params.outHeight * 4) };
  renderTileInto(image.data, maps, params, timeline, store, { x0: 0, y0: 0, w: params.outWidth, h: params.outHeight });
  return { image, ...maps };
}

/** Build the canonical serializable params object with defaults filled in. */
export function makeParams(overrides = {}) {
  const base = {
    outWidth: 640,
    outHeight: 360,
    outputTime: 0,
    outFps: 30,
    outDuration: 6,
    field: null, // filled by caller via defaultField()
    timeWindow: null, // {start,end} -> timeline extent
    shotPolicy: 'clamp', // raw | clamp | monotone
    bandSec: 0.18,
    recon: 'linear', // nearest | linear
    oob: 'clamp', // clamp | black | loop
    tileSize: TILE_SIZE,
  };
  return { ...base, ...overrides };
}
