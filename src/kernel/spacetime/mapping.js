// Mapping planner (pure): turn a row map + params into a per-frame source-time
// map AND the source frame-index ranges that must be read to render it.
//
// This is the deterministic half of the scheduler split: no async, no I/O. The
// scheduler (scheduler.js) takes these ranges and performs the actual reads.
// Because the plan depends only on the mapping content, two callers resolving
// the same mapping get byte-identical plans and therefore identical identities
// across preview and export.
import { rowMapIdentity, timeMapsFromRowMap } from './rowmap.js';

/**
 * Per-row required frame range from the row's source-time extent.
 * @returns {{start:number,end:number}[]} one range per row (inclusive indices)
 */
export function planRowFrames(rowMap, timeline, params) {
  const cfg = { shotPolicy: params.shotPolicy, bandSec: params.bandSec, oob: params.oob };
  const ranges = [];
  for (const row of rowMap) {
    // Use the time map builder's own resolution to avoid drifting from sampling.
    const maps = timeMapsFromRowMap([row], { ...params, outHeight: 1 }, timeline);
    let tMin = Infinity;
    let tMax = -Infinity;
    for (let x = 0; x < maps.timeMap.length; x++) {
      const t = maps.timeMap[x];
      if (t < tMin) tMin = t;
      if (t > tMax) tMax = t;
    }
    ranges.push(timeline.requiredIndexRange(tMin, tMax));
  }
  return ranges;
}

/**
 * Full frame plan for one output frame: the time map, the union frame range and
 * the per-row ranges. `identity` is the mapping content hash so the scheduler can
 * tag read tasks and drop stale generations.
 */
export function planFrame(rowMap, params, timeline) {
  const maps = timeMapsFromRowMap(rowMap, params, timeline);
  const identity = rowMapIdentity(rowMap);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < maps.timeMap.length; i++) {
    const t = maps.timeMap[i];
    if (t < lo) lo = t;
    if (t > hi) hi = t;
  }
  const unionRange = timeline.requiredIndexRange(lo, hi);
  return {
    identity,
    timeMap: maps.timeMap,
    flagsMap: maps.flagsMap,
    frameMap: maps.frameMap,
    blackMap: maps.blackMap,
    stats: maps.stats,
    unionRange,
    rowRanges: planRowFrames(rowMap, timeline, params),
  };
}

/** Union of several inclusive index ranges. */
export function unionRanges(ranges) {
  let start = Infinity;
  let end = -Infinity;
  for (const r of ranges) {
    if (!r) continue;
    if (r.start < start) start = r.start;
    if (r.end > end) end = r.end;
  }
  if (!Number.isFinite(start)) return null;
  return { start, end };
}
