// Spatial field evaluation component.
//
// Consumes: screenPixel (x, y) + outputSeconds (T)
// Emits:    fieldCoordinate v in [0,1]
//
// Pure and side-effect free. This is the ONLY place the spatial field family
// (horizontal / radial / painted) and its motion-over-output-time is defined.
// It knows nothing about source timelines, cuts or caching, so it is freely
// replaceable with any other v(x,y,T) producer that honours the unit contract.
import { clamp, smoothstep } from '../util.js';

/** Scalar motion offset (in field-coordinate units) at output time T. */
export function motionValue(motion, T) {
  const m = motion || {};
  const mode = m.mode || 'none';
  const phase = m.phase || 0;
  switch (mode) {
    case 'linear':
      return (m.speed || 0) * T + (m.offset || 0);
    case 'sine':
      return (m.amp || 0) * Math.sin(2 * Math.PI * (m.freq || 0) * T + phase);
    case 'pingpong': {
      const f = (m.freq || 0) * T + phase / (2 * Math.PI);
      const frac = f - Math.floor(f);
      const tri = 1 - Math.abs(2 * frac - 1); // 0..1..0
      return (m.amp || 0) * (tri * 2 - 1); // -amp..+amp
    }
    default:
      return m.offset || 0;
  }
}

/** Monotone shaping of the normalized coordinate. */
export function shapeApply(u, shape, gamma) {
  u = clamp(u, 0, 1);
  if (shape === 'smooth') return smoothstep(u);
  if (shape === 'gamma') return Math.pow(u, clamp(gamma || 1, 0.1, 4));
  return u; // linear
}

/** How coordinates outside [0,1] are folded back. */
export function overflowApply(q, mode) {
  if (mode === 'wrap') {
    const w = q - Math.floor(q);
    return w < 0 ? w + 1 : w;
  }
  if (mode === 'mirror') {
    const f = q - Math.floor(q);
    const whole = Math.floor(q);
    return Math.abs(whole) % 2 === 1 ? 1 - f : f;
  }
  return clamp(q, 0, 1); // clamp (edge hold)
}

/** Bilinear sample of a painted grayscale field {width,height,data:Float32Array}. */
export function samplePaint(paint, nx, ny) {
  if (!paint || !paint.data) return 0.5;
  const w = paint.width;
  const h = paint.height;
  const px = clamp(nx, 0, 1) * (w - 1);
  const py = clamp(ny, 0, 1) * (h - 1);
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = px - x0;
  const fy = py - y0;
  const d = paint.data;
  const v00 = d[y0 * w + x0];
  const v10 = d[y0 * w + x1];
  const v01 = d[y1 * w + x0];
  const v11 = d[y1 * w + x1];
  return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
}

/**
 * Evaluate the spatial field for one pixel.
 * @returns {number} v in [0,1] — the coordinate fed to the source time window map.
 */
export function fieldCoordinate(field, x, y, W, H, T) {
  const f = field || {};
  const nx = W > 1 ? x / (W - 1) : 0;
  const ny = H > 1 ? y / (H - 1) : 0;
  const m = motionValue(f.motion, T);
  const angle = ((f.angleDeg || 0) * Math.PI) / 180;
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);

  let q;
  if (f.type === 'radial') {
    const cx = f.centerX ?? 0.5;
    const cy = f.centerY ?? 0.5;
    // Pixel-space distance normalized by half the image diagonal (so corner ~= 1).
    const dxPx = (nx - cx) * W;
    const dyPx = (ny - cy) * H;
    const r = Math.hypot(dxPx, dyPx) / (0.5 * Math.hypot(W, H));
    q = r * (f.radialGain ?? 1) + m;
    if (f.invert) q = 1 - q;
    q = overflowApply(q, f.overflow || 'clamp');
  } else if (f.type === 'custom') {
    // Motion translates the sampling window through the painted field along the scan axis.
    const px = nx + m * ca;
    const py = ny + m * sa;
    q = samplePaint(f.paint, px, py);
    if (f.invert) q = 1 - q;
    q = clamp(q, 0, 1);
  } else {
    // horizontal (default): projection onto the field direction. angle 0 -> left to right.
    q = nx * ca + ny * sa + m;
    if (f.invert) q = 1 - q;
    q = overflowApply(q, f.overflow || 'clamp');
  }

  return shapeApply(q, f.shape || 'linear', f.gamma ?? 1);
}

/**
 * Analytically bound the field coordinate over the whole image for a given T.
 * Used by the live scheduler / cache planning (conservative).
 */
export function fieldCoordinateBounds(field, W, H, T) {
  // Sample the four corners + center is not enough for radial; evaluate a coarse grid.
  let lo = Infinity;
  let hi = -Infinity;
  const step = 16;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const v = fieldCoordinate(field, x, y, W, H, T);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  // Include exact last row/col.
  for (const [x, y] of [[0, 0], [W - 1, 0], [0, H - 1], [W - 1, H - 1]]) {
    const v = fieldCoordinate(field, x, y, W, H, T);
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return [lo, hi];
}

/** Default editable field preset (used by the UI and tests). */
export function defaultField() {
  return {
    type: 'horizontal',
    angleDeg: 0,
    centerX: 0.5,
    centerY: 0.5,
    radialGain: 1,
    invert: false,
    shape: 'linear',
    gamma: 1,
    overflow: 'wrap',
    motion: { mode: 'linear', speed: 1 / 6, offset: 0, amp: 0.25, freq: 0.5, phase: 0 },
    paint: null,
  };
}
