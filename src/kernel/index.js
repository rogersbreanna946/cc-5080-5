// Spacetime Slice kernel — public isomorphic API.
// The SAME modules run in the browser (preview/editor) and in Node (audit/export).
//
// The slice pipeline is split into replaceable components under ./spacetime/:
//   units.js       explicit time-unit contract + component boundaries
//   field-eval.js  screenPixel + outputSeconds -> fieldCoordinate
//   media-time.js  fieldCoordinate -> sourceSeconds -> frame (also legacy adapters)
//   rowmap.js      screenPixel -> sourceSeconds (freeze / slow, shared edits, identity)
//   resample.js    sourceSeconds + neighborhood -> rgba pixel
//   pipeline.js    composition (field or row map), tile orchestration
//   scheduler.js   offline read scheduler with stale-generation dropping
//   mapping.js     pure frame planning (time map + required index ranges)
//
// Root-level timefield/resolver/sampler/slice remain as compatibility re-exports
// so legacy spacetime-slice callers keep working.
export * from './util.js';
export * from './units.js';
export * from './timefield.js';
export * from './timeline.js';
export * from './resolver.js';
export * from './sampler.js';
export * from './slice.js';
export * from './liveclock.js';
export * from './spacetime/rowmap.js';
export * from './spacetime/mapping.js';
export * from './spacetime/scheduler.js';

export const KERNEL_VERSION = '2.0.0';
