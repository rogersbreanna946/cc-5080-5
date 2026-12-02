// Compatibility re-export: the media-time query moved to
// ./spacetime/media-time.js as a replaceable component. The LEGACY entry points
// resolvePixelTime / computeTimeMap are still exported there, so the old
// spacetime-slice callers keep running. New code should prefer the explicit
// layers: mapFieldCoordinateToSourceTime -> querySourceTime.
export * from './spacetime/media-time.js';
