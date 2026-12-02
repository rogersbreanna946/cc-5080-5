// Export pipeline: renders the ACTUAL spatiotemporal slice with the shared kernel
// for every output frame, writes a PNG sequence, GIF (gifenc) and MP4 (ffmpeg),
// plus reproducible params.json, per-pixel time audit CSV/JSON and a diagnostic
// time-map image. Everything is bundled into a zip. No static warp textures.
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import gifenc from 'gifenc';
import {
  renderOutputFrame, computeTimeMap, resolvePixelTime, colorizeTimeMap, KERNEL_VERSION,
} from '../kernel/index.js';
import { encodeMp4, encodeWebm } from './ffmpeg.js';
import { writeZip, crc32 } from './zip.js';

const { GIFEncoder, quantize, applyPalette } = gifenc;

export function encodePngBuffer(rgba, width, height) {
  const png = new PNG({ width, height });
  png.data.set(rgba);
  return PNG.sync.write(png);
}

/** Decode a browser-supplied paint data URL (image/png) into a grayscale Float32 field. */
export function paintFromDataUrl(dataUrl) {
  const m = /^data:image\/(\w+);base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Error('手绘场数据格式无效（需要 dataURL）');
  const buf = Buffer.from(m[2], 'base64');
  const png = PNG.sync.read(buf);
  const data = new Float32Array(png.width * png.height);
  for (let i = 0; i < data.length; i++) data[i] = png.data[i * 4] / 255; // red channel = painted value
  return { width: png.width, height: png.height, data };
}

/**
 * Normalize an incoming params object into kernel-ready params.
 * Handles paint payloads from the browser (dataURL / base64 floats / plain arrays).
 */
export function normalizeParams(input) {
  const p = JSON.parse(JSON.stringify(input, (_k, v) => (v instanceof Float32Array ? Array.from(v) : v)));
  if (p.field) {
    const f = p.field;
    if (f.paintPngDataUrl) {
      f.paint = paintFromDataUrl(f.paintPngDataUrl);
      delete f.paintPngDataUrl;
    } else if (f.paint && Array.isArray(f.paint.data)) {
      f.paint = { width: f.paint.width, height: f.paint.height, data: Float32Array.from(f.paint.data) };
    } else if (f.paint && f.paint.dataBase64) {
      const buf = Buffer.from(f.paint.dataBase64, 'base64');
      f.paint = { width: f.paint.width, height: f.paint.height, data: new Float32Array(buf.buffer, buf.byteOffset, f.paint.width * f.paint.height) };
    }
  }
  if (!p.outWidth || !p.outHeight) throw new Error('缺少输出尺寸 outWidth/outHeight');
  return p;
}

/** Serializable copy of params (paint replaced by a file reference). */
function serializableParams(params, paintFile) {
  const clone = JSON.parse(JSON.stringify(params));
  if (clone.field?.paint) {
    const pw = clone.field.paint.width;
    const ph = clone.field.paint.height;
    clone.field.paint = paintFile
      ? { file: paintFile, width: pw, height: ph, encoding: 'grayscale-png-red-channel' }
      : null;
  }
  return clone;
}

function buildProbeCsv(params, timeline) {
  const W = params.outWidth;
  const H = params.outHeight;
  const lines = ['x,y,v,tRaw,tUsed,shot,frame,flags,boundary'];
  // One row per output pixel: the same resolvePixelTime the kernel's
  // computeTimeMap evaluates (and the renderer samples) for frame T=0.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const r = resolvePixelTime({
        field: params.field, x, y, W, H, T: params.outputTime || 0,
        timeWindow: params.timeWindow || { start: timeline.pts[0], end: timeline.pts[timeline.n - 1] },
        timeline, shotPolicy: params.shotPolicy, bandSec: params.bandSec, oob: params.oob,
      });
      lines.push([x, y, r.v.toFixed(6), r.tRaw.toFixed(6), r.tUsed.toFixed(6), r.shot, r.primaryFrame, r.flags, r.boundaryKind].join(','));
    }
  }
  return lines.join('\n');
}

/**
 * Run a full export job.
 * @param {object} args
 * @param {import('./source.js').ImageSequenceSource} source
 * @param {object} params kernel params (already normalized)
 * @param {string} jobDir
 * @param {object} options { formats, outFps, outDuration, maxBytes, makeZip, onProgress }
 */
export async function exportAnimation({ source, params, jobDir, options = {}, onProgress = () => {} }) {
  mkdirSync(jobDir, { recursive: true });
  const framesDir = path.join(jobDir, 'frames');
  mkdirSync(framesDir, { recursive: true });

  const timeline = source.timeline;
  const outFps = options.outFps || params.outFps || 30;
  const outDuration = options.outDuration || params.outDuration || 3;
  const frameCount = Math.max(1, Math.round(outDuration * outFps));
  const maxBytes = options.maxBytes || 384 * 1024 * 1024;

  params.outFps = outFps;
  params.outDuration = outDuration;
  params.outputTime = 0;
  if (!params.timeWindow) params.timeWindow = { start: timeline.pts[0], end: timeline.pts[timeline.n - 1] };

  // Persist the painted field as a grayscale PNG so params.json is reproducible.
  let paintFile = null;
  if (params.field?.paint) {
    const paint = params.field.paint;
    const ppng = new PNG({ width: paint.width, height: paint.height });
    for (let i = 0; i < paint.data.length; i++) {
      const v = Math.round(Math.max(0, Math.min(1, paint.data[i])) * 255);
      ppng.data[i * 4] = v; ppng.data[i * 4 + 1] = v; ppng.data[i * 4 + 2] = v; ppng.data[i * 4 + 3] = 255;
    }
    paintFile = 'field-paint.png';
    writeFileSync(path.join(jobDir, paintFile), PNG.sync.write(ppng));
  }

  const store = source.createStore({ maxBytes });
  const wantGif = options.formats ? options.formats.includes('gif') : true;
  const gif = wantGif ? GIFEncoder() : null;
  const frameAudits = [];
  const t0 = Date.now();

  for (let k = 0; k < frameCount; k++) {
    const T = k / outFps;
    const frameParams = { ...params, outputTime: T };
    const result = await renderOutputFrame(frameParams, timeline, store, {
      onTile: ({ tileIndex, tileCount }) => {
        if (tileIndex === tileCount - 1) onProgress({ phase: 'render', frame: k + 1, frameCount, detail: `frame ${k + 1}/${frameCount} T=${T.toFixed(3)}s` });
      },
    });

    const pngBuf = encodePngBuffer(result.image.data, result.image.width, result.image.height);
    const name = `frame_${String(k + 1).padStart(5, '0')}.png`;
    writeFileSync(path.join(framesDir, name), pngBuf);

    const palette = quantize(result.image.data, 256);
    const index = applyPalette(result.image.data, palette);
    if (gif) gif.writeFrame(index, result.image.width, result.image.height, { palette, delay: Math.round(1000 / outFps) });

    frameAudits.push({
      frame: k, outputTime: Number(T.toFixed(4)),
      timeRange: [Number(result.stats.minT.toFixed(4)), Number(result.stats.maxT.toFixed(4))],
      flags: result.stats.flagCounts,
      blackPixels: result.stats.blackPixels,
      cache: result.cacheStats ? { loads: result.cacheStats.loads, evictions: result.cacheStats.evictions, residentMB: result.cacheStats.residentMB, peakMB: result.cacheStats.peakMB } : null,
    });

    onProgress({ phase: 'render', frame: k + 1, frameCount, detail: `已渲染 ${k + 1}/${frameCount}` });
  }
  if (gif) {
    gif.finish();
    writeFileSync(path.join(jobDir, 'slice.gif'), Buffer.from(gif.bytes()));
  }

  // Diagnostic time map for T=0 (same array the renderer sampled).
  const maps0 = computeTimeMap({ ...params, outputTime: 0 }, timeline);
  const diag = new Uint8ClampedArray(params.outWidth * params.outHeight * 4);
  colorizeTimeMap(maps0.timeMap, maps0.stats.minT, maps0.stats.maxT, diag);
  writeFileSync(path.join(jobDir, 'time-map-t0.png'), encodePngBuffer(diag, params.outWidth, params.outHeight));

  // Dense per-pixel source-time probe (CSV) for the first output frame.
  writeFileSync(path.join(jobDir, 'pixel-times-t0.csv'), buildProbeCsv(params, timeline));

  const paramsOut = {
    format: 'spacetime-slice-params',
    kernelVersion: KERNEL_VERSION,
    createdAt: new Date().toISOString(),
    source: {
      id: source.sourceId || 'custom',
      dir: path.basename(source.dir),
      sourceDir: source.dir,
      timeline: timeline.describe(),
    },
    output: { width: params.outWidth, height: params.outHeight, fps: outFps, durationSec: outDuration, frames: frameCount },
    params: serializableParams(params, paintFile),
    reproduction: {
      command: 'npm run reproduce -- <params.json>',
      note: 'params.json 内嵌完整字段参数；若含 field.paint.file，需与 field-paint.png 同目录；源时间线见 source.timeline。',
    },
  };
  writeFileSync(path.join(jobDir, 'params.json'), JSON.stringify(paramsOut, null, 2));

  const audit = {
    kernelVersion: KERNEL_VERSION,
    createdAt: new Date().toISOString(),
    frameCount, outFps, outDuration,
    requestedWindow: params.timeWindow,
    shotPolicy: params.shotPolicy,
    bandSec: params.bandSec,
    recon: params.recon,
    oob: params.oob,
    memoryBudgetMB: +(maxBytes / 1048576).toFixed(1),
    renderMs: Date.now() - t0,
    finalCacheStats: store.getStats(),
    frames: frameAudits,
    consistency: 'time-map-t0.png 与 pixel-times-t0.csv 均来自 computeTimeMap/resolvePixelTime，即渲染像素使用的同一时间坐标。',
  };
  writeFileSync(path.join(jobDir, 'audit.json'), JSON.stringify(audit, null, 2));

  // MP4 (best effort; GIF + PNG sequence always succeed).
  const artifacts = [];
  if (wantGif) artifacts.push('slice.gif');
  artifacts.push('params.json', 'audit.json', 'pixel-times-t0.csv', 'time-map-t0.png');
  if (paintFile) artifacts.push(paintFile);
  const mp4Path = path.join(jobDir, 'slice.mp4');
  if (options.formats?.includes('mp4') !== false) {
    try {
      await encodeMp4(framesDir, mp4Path, outFps);
      artifacts.push('slice.mp4');
      onProgress({ phase: 'encode', detail: 'MP4 (H.264) 编码完成' });
    } catch (err) {
      writeFileSync(path.join(jobDir, 'mp4-error.txt'), String(err.message || err));
      onProgress({ phase: 'encode', detail: `MP4 编码失败（已保留 GIF/PNG）: ${err.message}` });
    }
  }
  if (options.formats?.includes('webm')) {
    try {
      await encodeWebm(framesDir, path.join(jobDir, 'slice.webm'), outFps);
      artifacts.push('slice.webm');
    } catch (err) {
      writeFileSync(path.join(jobDir, 'webm-error.txt'), String(err.message || err));
    }
  }

  // Bundle zip (frames + all artifacts).
  let zipName = null;
  if (options.makeZip !== false) {
    zipName = 'slice-export.zip';
    const entries = [];
    for (const name of artifacts) entries.push({ name, data: readFileSync(path.join(jobDir, name)) });
    for (const f of readdirSafe(framesDir)) entries.push({ name: `frames/${f}`, data: readFileSync(path.join(framesDir, f)) });
    writeZip(path.join(jobDir, zipName), entries);
    artifacts.push(zipName);
  }

  return { jobDir, artifacts, frameCount, audit, paramsOut };
}

function readdirSafe(dir) {
  try { return readdirSync(dir).filter((f) => f.endsWith('.png')).sort(); } catch { return []; }
}

export { crc32 };
