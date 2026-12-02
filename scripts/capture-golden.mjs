// Capture the PRE-REFACTOR external behavior of the pixel-time evaluation as a
// golden fixture. Run this against the original kernel; later the audit suite
// proves the component split is behavior-preserving by comparing against it
// (source-time error and sampled-color difference).
//
// Usage: node scripts/capture-golden.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Timeline, computeTimeMap, resolvePixelTime, renderFrameSync, makeParams, defaultField,
} from '../src/kernel/index.js';
import { ArrayFrameStore } from '../src/media/framestore.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const outDir = path.join(root, 'media', 'golden');
mkdirSync(outDir, { recursive: true });

// Non-uniform frame spacing (VFR): intervals differ by design so any hidden
// fixed-frame-rate assumption (round(t*fps)) would diverge from real PTS math.
const PTS = [0, 0.07, 0.19, 0.2, 0.41, 0.66, 0.9, 1.3, 1.31, 1.8];
const W = 48;
const H = 32;

function syntheticFrames() {
  return PTS.map((_, i) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4;
        data[o] = (x * 5 + i * 37) % 256;
        data[o + 1] = (y * 7 + i * 53 + 20) % 256;
        data[o + 2] = ((x + y) * 3 + i * 91 + 60) % 256;
        data[o + 3] = 255;
      }
    }
    return { width: W, height: H, data };
  });
}

const frames = syntheticFrames();
const timeline = new Timeline({
  width: W, height: H, pts: PTS,
  shots: [{ id: 'A', first: 0, last: 4 }, { id: 'B', first: 5, last: 9 }],
});

// Out-of-bounds time field: the window intentionally extends past the PTS range
// on both ends, so OOB boundary handling is part of the frozen contract.
const timeWindow = { start: -0.4, end: 2.2 };
const field = {
  type: 'horizontal', angleDeg: 0, invert: true, shape: 'gamma', gamma: 1.7,
  overflow: 'wrap', motion: { mode: 'linear', speed: 0.4, offset: 0, amp: 0.25, freq: 0.5, phase: 0 },
};

const cases = [];
for (const shotPolicy of ['raw', 'clamp', 'monotone']) {
  for (const oob of ['clamp', 'black', 'loop']) {
    for (const recon of ['nearest', 'linear']) {
      for (const T of [0, 0.5]) {
        const params = makeParams({
          outWidth: W, outHeight: H, outputTime: T,
          field, timeWindow, shotPolicy, bandSec: 0.12, recon, oob,
        });
        const maps = computeTimeMap(params, timeline);
        const store = new ArrayFrameStore(timeline, frames);
        const rendered = renderFrameSync(params, timeline, store);
        cases.push({
          key: `${shotPolicy}/${oob}/${recon}/T${T}`,
          params: { shotPolicy, oob, recon, outputTime: T },
          timeMap: Array.from(maps.timeMap),
          flagsMap: Array.from(maps.flagsMap),
          frameMap: Array.from(maps.frameMap),
          blackMap: Array.from(maps.blackMap),
          timeRange: [maps.stats.minT, maps.stats.maxT],
          pixels: Array.from(rendered.image.data),
        });
      }
    }
  }
}

// Per-pixel resolution probe on a coarse grid, in original (field coord -> t).
const probe = [];
for (let y = 0; y < H; y += 7) {
  for (let x = 0; x < W; x += 5) {
    const r = resolvePixelTime({
      field, x, y, W, H, T: 0, timeWindow, timeline,
      shotPolicy: 'clamp', bandSec: 0.12, oob: 'loop',
    });
    probe.push({
      x, y,
      v: r.v, tRaw: r.tRaw, tUsed: r.tUsed,
      boundaryKind: r.boundaryKind, cutIndex: r.cutIndex,
      flags: r.flags, primaryFrame: r.primaryFrame,
      shotIndex: r.shotIndex, gated: r.gated,
    });
  }
}

const payload = {
  format: 'spacetime-golden/v1',
  note: 'Captured from the original kernel before the component split. Do not regenerate casually.',
  width: W, height: H, pts: PTS,
  shots: [{ id: 'A', first: 0, last: 4 }, { id: 'B', first: 5, last: 9 }],
  timeWindow, field,
  probe,
  cases,
};
writeFileSync(path.join(outDir, 'stress.json'), JSON.stringify(payload));
console.log(`golden captured: ${cases.length} cases, ${probe.length} probes -> media/golden/stress.json`);
