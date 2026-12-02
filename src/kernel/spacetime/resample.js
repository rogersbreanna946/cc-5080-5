// Pixel resampling component.
//
// Consumes: sourceSeconds + resolved VFR neighborhood (frameIndex pairs)
// Emits:    one RGBA pixel
//
// Spatial reconstruction is bilinear across output->source scale; temporal
// reconstruction is nearest-PTS or a time-weighted linear blend over the real
// PTS neighbourhood. VFR is handled by real presentation seconds only: the blend
// weight is derived from PTS gaps, never from frame numbers. Cross-shot brackets
// are blended only under shotPolicy 'raw'; otherwise the resolver marks them
// gated and the nearer edge frame is used.
import { clamp } from '../util.js';
import { FLAG } from '../timeline.js';

/** Cache fast path: FrameStore.peekFrame avoids per-pixel LRU/stats bookkeeping. */
function frameAt(store, i) {
  return typeof store.peekFrame === 'function' ? store.peekFrame(i) : store.getFrame(i);
}

/** Bilinear RGB sample of one frame at fractional source coordinates. Writes into dst[o..o+2]. */
export function sampleBilinearRGB(frame, sx, sy, dst, o) {
  const fw = frame.width;
  const fh = frame.height;
  const x = clamp(sx, 0, fw - 1);
  const y = clamp(sy, 0, fh - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(fw - 1, x0 + 1);
  const y1 = Math.min(fh - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const d = frame.data;
  const r00 = d[(y0 * fw + x0) * 4];
  const g00 = d[(y0 * fw + x0) * 4 + 1];
  const b00 = d[(y0 * fw + x0) * 4 + 2];
  const r10 = d[(y0 * fw + x1) * 4];
  const g10 = d[(y0 * fw + x1) * 4 + 1];
  const b10 = d[(y0 * fw + x1) * 4 + 2];
  const r01 = d[(y1 * fw + x0) * 4];
  const g01 = d[(y1 * fw + x0) * 4 + 1];
  const b01 = d[(y1 * fw + x0) * 4 + 2];
  const r11 = d[(y1 * fw + x1) * 4];
  const g11 = d[(y1 * fw + x1) * 4 + 1];
  const b11 = d[(y1 * fw + x1) * 4 + 2];
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  dst[o] = r00 * w00 + r10 * w10 + r01 * w01 + r11 * w11;
  dst[o + 1] = g00 * w00 + g10 * w10 + g01 * w01 + g11 * w11;
  dst[o + 2] = b00 * w00 + b10 * w10 + b01 * w01 + b11 * w11;
}

/**
 * Render one rectangular tile of the output into `out` (RGBA, full-frame sized).
 * maps = a time-map result (computeTimeMap or the row-mapping layer) for the whole frame.
 */
export function renderTileInto(out, maps, params, timeline, store, rect) {
  const W = params.outWidth;
  const H = params.outHeight;
  const srcW = timeline.width || W;
  const srcH = timeline.height || H;
  const scaleX = srcW / W;
  const scaleY = srcH / H;
  const { timeMap, flagsMap, blackMap } = maps;
  const recon = params.recon || 'linear';

  // Reusable sample scratch.
  const sA = [0, 0, 0];
  const sB = [0, 0, 0];

  const xEnd = Math.min(W, rect.x0 + rect.w);
  const yEnd = Math.min(H, rect.y0 + rect.h);

  for (let y = rect.y0; y < yEnd; y++) {
    for (let x = rect.x0; x < xEnd; x++) {
      const p = y * W + x;
      const o = p * 4;
      if (blackMap[p]) {
        out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 255;
        continue;
      }
      const t = timeMap[p];
      const flags = flagsMap[p];
      const sx = x * scaleX;
      const sy = y * scaleY;
      const nb = timeline.neighborhood(t);

      const useNearest = recon === 'nearest' || (flags & FLAG.CROSS_GATED);
      if (useNearest || nb.exact >= 0 || nb.i0 === nb.i1) {
        const fi = nb.exact >= 0 ? nb.exact : timeline.nearestFrameIndex(t);
        const frame = frameAt(store, fi);
        if (!frame) throw new Error(`内核采样失败：源帧 #${fi} 未在缓存中（时间 ${t.toFixed(4)}s）`);
        sampleBilinearRGB(frame, sx, sy, out, o);
        out[o + 3] = 255;
        continue;
      }

      // Temporal linear blend of the two bracketing frames (time-weighted, VFR-correct).
      const fA = frameAt(store, nb.i0);
      const fB = frameAt(store, nb.i1);
      if (!fA || !fB) {
        throw new Error(`内核采样失败：邻域帧 #${nb.i0}/#${nb.i1} 未在缓存中（t=${t.toFixed(4)}s）`);
      }
      sampleBilinearRGB(fA, sx, sy, sA, 0);
      sampleBilinearRGB(fB, sx, sy, sB, 0);
      const w = clamp(nb.w, 0, 1);
      out[o] = sA[0] * (1 - w) + sB[0] * w;
      out[o + 1] = sA[1] * (1 - w) + sB[1] * w;
      out[o + 2] = sA[2] * (1 - w) + sB[2] * w;
      out[o + 3] = 255;
    }
  }
}
