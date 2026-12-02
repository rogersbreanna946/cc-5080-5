// Explicit time-unit contract for every replaceable slice component.
//
// There are four distinct coordinates in the pipeline and they must never be
// conflated:
//   screenPixel     integer/fractional output-image position (x, y)
//   fieldCoordinate normalized scalar v in [0,1] produced by the spatial field
//   sourceSeconds   real presentation seconds from the source timeline (PTS)
//   frameIndex      integer index into the source frame sequence
// Variable frame rate means sourceSeconds -> frameIndex is NOT linear; a fixed
// frame-number index (round(t*fps)) is never a substitute for real PTS time.
//
// Each component documents which unit it consumes and emits, and the boundary
// behavior at the edges of its domain.

export const TIME_UNIT = Object.freeze({
  SCREEN_PIXEL: 'screenPixel',
  FIELD_COORD: 'fieldCoordinate',
  SOURCE_SECONDS: 'sourceSeconds',
  OUTPUT_SECONDS: 'outputSeconds',
  FRAME_INDEX: 'frameIndex',
});

export const COMPONENT_BOUNDARY = Object.freeze({
  fieldEval: {
    consumes: [TIME_UNIT.SCREEN_PIXEL, TIME_UNIT.OUTPUT_SECONDS],
    emits: TIME_UNIT.FIELD_COORD,
    boundary: 'output pixel (x,y) inclusive [0,W-1]x[0,H-1]; v clamped/folded to [0,1] by overflow policy',
  },
  sourceTime: {
    consumes: [TIME_UNIT.FIELD_COORD],
    emits: TIME_UNIT.SOURCE_SECONDS,
    boundary: 'v normalized [0,1] mapped onto the requested window; shot band + out-of-range policies define edges',
  },
  rowMap: {
    consumes: [TIME_UNIT.SCREEN_PIXEL],
    emits: TIME_UNIT.SOURCE_SECONDS,
    boundary: 'x in [0,W-1] / y picks a row; outside all segments clamps to nearest segment edge',
  },
  decodeCache: {
    consumes: [TIME_UNIT.FRAME_INDEX],
    emits: 'rgbaFrame',
    boundary: 'index clamped to [0,n-1]; cache pressure re-decodes, never truncates a requested range',
  },
  resampler: {
    consumes: [TIME_UNIT.SOURCE_SECONDS, TIME_UNIT.FRAME_INDEX],
    emits: 'rgbaPixel',
    boundary: 'neighbourhood from real PTS; nearest or time-weighted linear between bracketing frames',
  },
});

/** Human-readable unit table used by docs and the audit report. */
export function describeUnits() {
  return Object.entries(COMPONENT_BOUNDARY).map(([name, def]) => ({
    component: name,
    consumes: [...def.consumes],
    emits: def.emits,
    boundary: def.boundary,
  }));
}
