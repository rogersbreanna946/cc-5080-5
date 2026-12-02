// Pipeline orchestrator: composes the replaceable slice components.
//
//   field-eval  -> media-time  -> [time map]  -> resample  -> rgba frame
//   rowmap      -> media-time  -> [time map]  -> resample  -> rgba frame
//                                  decode-cache (FrameStore) provides source frames
//
// Two mapping sources are accepted, chosen by params.mapping:
//   * 'field'   (default): spatial field -> source time, exactly the legacy path.
//   * 'rows'    : an editable row map (freeze / slow regions, shared edits); see rowmap.js.
//
// Tiles bound the resident frame set under a memory budget: each tile's required
// PTS index range is pinned only while its pixels render, then released. The
// requested time interval is never clipped; cache pressure only re-decodes.
import { computeTimeMap } from './media-time.js';
import { timeMapsFromRowMap, rowMapIdentity } from './rowmap.js';
import { renderTileInto } from './resample.js';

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

/** Produce the per-pixel time map from whichever mapping source params selects. */
export function computeMapsForParams(params, timeline) {
  if (params.mapping === 'rows' && Array.isArray(params.rowMap)) {
    return timeMapsFromRowMap(params.rowMap, params, timeline);
  }
  return computeTimeMap(params, timeline);
}

/** Mapping identity for params (row maps hash their content; fields are null). */
export function mappingIdentityForParams(params) {
  if (params.mapping === 'rows' && Array.isArray(params.rowMap)) return rowMapIdentity(params.rowMap);
  return null;
}

/**
 * Render one output frame.
 * @param {object} params full serializable slice params
 * @param {import('./timeline.js').Timeline} timeline
 * @param {object} store FrameStore with getFrame(i) and optional async ensureIndices(range, opts)
 * @param {object} [hooks]
 * @param {object} [precomputed] a plan from computeMapsForParams/planFrame to reuse
 *   (avoids recomputing the time map when the caller already registered it with
 *   the scheduler); must carry timeMap/flagsMap/frameMap/blackMap/stats and identity.
 * @returns {Promise<{image, timeMap, flagsMap, frameMap, blackMap, stats, cacheStats, mappingIdentity}>}
 */
export async function renderOutputFrame(params, timeline, store, hooks = {}, precomputed = null) {
  const W = params.outWidth;
  const H = params.outHeight;
  if (!W || !H) throw new Error('参数缺少 outWidth/outHeight');

  const maps = precomputed || computeMapsForParams(params, timeline);
  const mappingIdentity = precomputed?.identity ?? mappingIdentityForParams(params);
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
    hooks.onTile?.({ tileIndex, tileCount: rects.length, rect, range, mappingIdentity });
  }

  return {
    image,
    timeMap: maps.timeMap,
    flagsMap: maps.flagsMap,
    frameMap: maps.frameMap,
    blackMap: maps.blackMap,
    stats: maps.stats,
    cacheStats: typeof store.getStats === 'function' ? store.getStats() : null,
    mappingIdentity,
  };
}

/** Synchronous whole-frame render for stores that already hold every frame (tests). */
export function renderFrameSync(params, timeline, store) {
  const maps = computeMapsForParams(params, timeline);
  const image = { width: params.outWidth, height: params.outHeight, data: new Uint8ClampedArray(params.outWidth * params.outHeight * 4) };
  renderTileInto(image.data, maps, params, timeline, store, { x0: 0, y0: 0, w: params.outWidth, h: params.outHeight });
  return { image, ...maps, mappingIdentity: mappingIdentityForParams(params) };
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
    mapping: 'field', // field | rows
    rowMap: null, // when mapping==='rows'
  };
  return { ...base, ...overrides };
}
