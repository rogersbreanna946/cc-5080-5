// Shot-cut detection over a PNG image sequence, processing one decoded frame at
// a time (only the previous frame's pixels are retained) so long/high-res
// sources stay within memory budget.
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

/**
 * @param {string[]} pngPaths absolute paths in frame order
 * @param {object} opts {threshold, minGap, sampleStep}
 * @returns {Array<{frame:number, mad:number}>} cut frame indices (first frame of new shot)
 */
export function detectCutsFromPngFiles(pngPaths, opts = {}) {
  const threshold = opts.threshold ?? 22;
  const minGap = opts.minGap ?? 6;
  const sampleStep = opts.sampleStep ?? 16; // bytes step (4 px * 4 channels)
  const cuts = [];
  let lastCut = -minGap;
  let prevData = null;

  for (let i = 0; i < pngPaths.length; i++) {
    const png = PNG.sync.read(readFileSync(pngPaths[i]));
    const data = png.data;
    if (prevData && prevData.length === data.length) {
      let sum = 0;
      let count = 0;
      for (let p = 0; p < data.length; p += sampleStep) {
        sum += Math.abs(data[p] - prevData[p]) + Math.abs(data[p + 1] - prevData[p + 1]) + Math.abs(data[p + 2] - prevData[p + 2]);
        count += 3;
      }
      const mad = sum / count;
      if (mad > threshold && i - lastCut >= minGap) {
        cuts.push({ frame: i, mad: +mad.toFixed(2) });
        lastCut = i;
      }
    }
    prevData = data;
  }
  return cuts;
}

export function pngDimensions(pngPath) {
  const png = PNG.sync.read(readFileSync(pngPath));
  return { width: png.width, height: png.height };
}

export function isPngBuffer(buf) {
  return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}
