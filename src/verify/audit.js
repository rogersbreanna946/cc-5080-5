// Headless verification suite for the spacetime-slice kernel.
// Every assertion is executed against the REAL kernel + generated calibration
// image sequence; the band-trajectory check reads groundtruth.json and
// re-evaluates trajectory formulas independently of the renderer.
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { createCanvas } from '@napi-rs/canvas';

import {
  Timeline, renderFrameSync, renderOutputFrame,
  computeTimeMap, resolvePixelTime, makeParams, defaultField,
  LiveClock, estimateRequiredMaxT, KERNEL_VERSION, FLAG,
} from '../kernel/index.js';
import { FrameStore, ArrayFrameStore } from '../media/framestore.js';
import { ImageSequenceSource } from '../media/source.js';
import { generateCalibration } from '../media/calibration.js';
import { exportAnimation } from '../media/export.js';
import { probeDuration } from '../media/ffmpeg.js';

const WORKSPACE = path.resolve(new URL('../../', import.meta.url).pathname);
const CALIB_DIR = path.join(WORKSPACE, 'media', 'calibration');
const OUT_DIR = path.join(WORKSPACE, 'outputs');

export async function runAudit({ quick = false } = {}) {
  const checks = [];
  const record = (name, fn) => {
    try {
      const detail = fn();
      checks.push({ name, ok: true, detail: detail ?? null });
      console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      checks.push({ name, ok: false, error: String(err?.stack || err) });
      console.log(`  FAIL  ${name}\n        ${String(err?.message || err)}`);
    }
  };
  const asyncRecord = async (name, fn) => {
    try {
      const detail = await fn();
      checks.push({ name, ok: true, detail: detail ?? null });
      console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      checks.push({ name, ok: false, error: String(err?.stack || err) });
      console.log(`  FAIL  ${name}\n        ${String(err?.message || err)}`);
    }
  };

  console.log(`\n=== 时空切片内核核对 (kernel ${KERNEL_VERSION}) ===`);

  // Ensure calibration material exists.
  if (!existsSync(path.join(CALIB_DIR, 'timeline.json'))) {
    console.log('  生成校准素材…');
    await generateCalibration(CALIB_DIR);
  }
  const timelineManifest = JSON.parse(readFileSync(path.join(CALIB_DIR, 'timeline.json'), 'utf8'));
  const groundtruth = JSON.parse(readFileSync(path.join(CALIB_DIR, 'groundtruth.json'), 'utf8'));
  const calib = await new ImageSequenceSource(CALIB_DIR).load();
  const tl = calib.timeline;
  const gtA = groundtruth.shots.find((s) => s.id === 'A');

  // ---------------------------------------------------------------- 1. VFR
  record('VFR 时间线按呈现时间建邻域（非帧序号×帧率）', () => {
    const t2 = new Timeline({ width: 4, height: 4, frames: [{ pts: 0 }, { pts: 0.1 }, { pts: 0.4 }] });
    if (!t2.vfr) throw new Error('应识别为 VFR');
    const nb = t2.neighborhood(0.25);
    if (nb.i0 !== 1 || nb.i1 !== 2) throw new Error(`邻域索引错误 ${nb.i0}/${nb.i1}`);
    if (Math.abs(nb.w - (0.25 - 0.1) / (0.4 - 0.1)) > 1e-12) throw new Error(`时间权重错误 w=${nb.w}`);
    const nb2 = t2.neighborhood(0.2);
    if (Math.abs(nb2.w - 1 / 3) > 1e-12) throw new Error(`VFR 权重应为 1/3，实际 ${nb2.w}`);
    const desc = tl.describe();
    if (!desc.vfr) throw new Error('校准素材应为 VFR');
    return `${tl.n} 帧, ${desc.shots.length} 镜头, ${desc.cuts.length} 切点, 时长 ${tl.pts[tl.n - 1].toFixed(2)}s`;
  });

  // ------------------------------------------------------- 2. field basics
  record('时间场基础坐标（水平/径向/运动）', () => {
    const f = defaultField();
    f.motion = { mode: 'none' };
    f.overflow = 'clamp'; // endpoint exactness checked under clamp; wrap maps q=1 -> 0 by design
    const W = 640, H = 360;
    const r0 = resolvePixelTime({ field: f, x: 0, y: 180, W, H, T: 0, timeline: tl, shotPolicy: 'raw', oob: 'clamp' });
    if (Math.abs(r0.v - 0) > 1e-12) throw new Error(`左缘 v 应为 0，实际 ${r0.v}`);
    const r1 = resolvePixelTime({ field: f, x: 639, y: 180, W, H, T: 0, timeline: tl, shotPolicy: 'raw', oob: 'clamp' });
    if (Math.abs(r1.v - 1) > 1e-12) throw new Error(`右缘 v 应为 1，实际 ${r1.v}`);
    const fw = defaultField();
    fw.motion = { mode: 'none' };
    fw.overflow = 'wrap';
    const rw = resolvePixelTime({ field: fw, x: 639, y: 180, W, H, T: 0, timeline: tl, shotPolicy: 'raw', oob: 'clamp' });
    if (Math.abs(rw.v - 0) > 1e-6) throw new Error(`wrap 下 q=1 应折回 0，实际 ${rw.v}`);
    const rf = { type: 'radial', centerX: 0.5, centerY: 0.5, radialGain: 1, shape: 'linear', motion: { mode: 'none' }, overflow: 'clamp' };
    const rc = resolvePixelTime({ field: rf, x: 320, y: 180, W, H, T: 0, timeline: tl, shotPolicy: 'raw', oob: 'clamp' });
    if (rc.v > 0.005) throw new Error(`径向中心 v 应≈0（像素网格约定下整数点有亚像素偏差），实际 ${rc.v}`);
    const rcExact = resolvePixelTime({ field: rf, x: 319.5, y: 179.5, W, H, T: 0, timeline: tl, shotPolicy: 'raw', oob: 'clamp' });
    if (rcExact.v > 1e-9) throw new Error(`径向几何中心 v 应为 0，实际 ${rcExact.v}`);
    const fm = { type: 'horizontal', angleDeg: 0, shape: 'linear', overflow: 'wrap', motion: { mode: 'linear', speed: 1, phase: 0 } };
    const rm = resolvePixelTime({ field: fm, x: 0, y: 0, W, H, T: 0.25, timeline: tl, shotPolicy: 'raw', oob: 'clamp' });
    // q = 0 + 0.25 -> wrap 0.25
    if (Math.abs(rm.v - 0.25) > 1e-9) throw new Error(`线性扫描运动错误 v=${rm.v}`);
    return '水平两端/径向中心/扫描位移均正确';
  });

  // --------------------------------------------- 3. per-pixel time map exact
  record('逐像素源时刻与字段参数严格一致（独立公式）', () => {
    const W = 640, H = 360;
    const win = { start: 0.5, end: 7.5 };
    const params = makeParams({
      outWidth: W, outHeight: H, outputTime: 0,
      field: { type: 'horizontal', angleDeg: 0, shape: 'linear', invert: false, overflow: 'clamp', motion: { mode: 'none' } },
      timeWindow: win, shotPolicy: 'raw', bandSec: 0, recon: 'nearest', oob: 'clamp',
    });
    const { timeMap } = computeTimeMap(params, tl);
    for (const y of [0, 100, 180, 359]) {
      for (let x = 0; x < W; x += 17) {
        const expected = win.start + (x / (W - 1)) * (win.end - win.start);
        const got = timeMap[y * W + x];
        if (Math.abs(got - expected) > 2e-6) throw new Error(`(${x},${y}) t=${got} 期望 ${expected}`);
      }
    }
    // Shape gamma is monotone and applied before the window map.
    const pg = { ...params, field: { ...params.field, shape: 'gamma', gamma: 2 } };
    const tg = computeTimeMap(pg, tl).timeMap;
    const x = 320;
    const expectedV = Math.pow(x / (W - 1), 2);
    const expectedT = win.start + expectedV * (win.end - win.start);
    if (Math.abs(tg[180 * W + x] - expectedT) > 1e-6) throw new Error(`gamma 映射错误 ${tg[180 * W + x]} vs ${expectedT}`);
    return '4 行 × 38 列 + gamma 曲线全部吻合';
  });

  // --------------------------------------- 4. solid-color source exact provenance
  await asyncRecord('纯色编码源：输出像素颜色==其时刻所选源帧（端到端溯源）', async () => {
    const W = 32, H = 32;
    const pts = [0, 0.13, 0.31, 0.57, 0.9, 1.4];
    const frames = pts.map((p, i) => {
      const data = new Uint8ClampedArray(W * H * 4);
      const r = (i * 47) % 256, g = (i * 91 + 30) % 256, b = (i * 173 + 60) % 256;
      for (let k = 0; k < W * H; k++) { data[k * 4] = r; data[k * 4 + 1] = g; data[k * 4 + 2] = b; data[k * 4 + 3] = 255; }
      return { width: W, height: H, data, pts: p };
    });
    const t2 = new Timeline({ width: W, height: H, pts });
    const store = new ArrayFrameStore(t2, frames);
    const win = { start: pts[0], end: pts[pts.length - 1] };

    // nearest path
    const pNear = makeParams({
      outWidth: W, outHeight: H, outputTime: 0,
      field: { type: 'horizontal', shape: 'linear', overflow: 'clamp', motion: { mode: 'none' } },
      timeWindow: win, shotPolicy: 'raw', recon: 'nearest', oob: 'clamp',
    });
    const res = renderFrameSync(pNear, t2, store);
    let checked = 0;
    for (let x = 0; x < W; x++) {
      const t = win.start + (x / (W - 1)) * (win.end - win.start);
      let fi = 0; let best = Infinity;
      for (let i = 0; i < pts.length; i++) { const d = Math.abs(pts[i] - t); if (d < best) { best = d; fi = i; } }
      const o = (10 * W + x) * 4;
      const f = frames[fi].data;
      for (let c = 0; c < 3; c++) {
        if (Math.abs(res.image.data[o + c] - f[(10 * W + x) * 4 + c]) > 0) throw new Error(`nearest 溯源失败 x=${x} fi=${fi}`);
      }
      checked++;
    }

    // linear path with independent time-weight reference
    const pLin = { ...pNear, recon: 'linear' };
    const resL = renderFrameSync(pLin, t2, store);
    let blendChecked = 0;
    for (const x of [3, 7, 11, 19, 25, 30]) {
      const t = win.start + (x / (W - 1)) * (win.end - win.start);
      let i1 = pts.findIndex((p) => p >= t);
      if (i1 < 1) continue;
      const i0 = i1 - 1;
      const w = (t - pts[i0]) / (pts[i1] - pts[i0]);
      const o = (20 * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const expected = frames[i0].data[(20 * W + x) * 4 + c] * (1 - w) + frames[i1].data[(20 * W + x) * 4 + c] * w;
        if (Math.abs(resL.image.data[o + c] - expected) > 1.5) throw new Error(`linear 重建不符 x=${x} c=${c} got=${resL.image.data[o + c]} exp=${expected}`);
      }
      blendChecked++;
    }
    return `nearest ${checked} 列逐像素一致；linear ${blendChecked} 列时间权重混合一致`;
  });

  // ----------------------------- 5. numbered band trajectory E2E (the key audit)
  await asyncRecord('编号移动色带轨迹：每列检出位置 == 独立公式预测的来源时刻轨迹', async () => {
    const W = 640, H = 360;
    const tA0 = gtA.t0, tA1 = gtA.t1;
    const params = makeParams({
      outWidth: W, outHeight: H, outputTime: 0,
      field: { type: 'horizontal', angleDeg: 0, invert: false, shape: 'linear', gamma: 1, overflow: 'clamp', motion: { mode: 'none' } },
      timeWindow: { start: tA0, end: tA1 },
      shotPolicy: 'raw', bandSec: 0, recon: 'nearest', oob: 'clamp',
      tileSize: 128,
    });
    const store = calib.createStore({ maxBytes: 64 * 1024 * 1024 });
    const rendered = await renderOutputFrame(params, tl, store);
    const img = rendered.image.data;

    const predictY = (traj, tau) => {
      if (traj.kind === 'linear') return traj.y0 + traj.vy * tau;
      if (traj.kind === 'sine') return traj.y0 + traj.amp * Math.sin(2 * Math.PI * traj.freq * tau + (traj.phase || 0));
      return traj.y0;
    };
    const nearestPts = (t) => {
      let fi = 0, best = Infinity;
      for (let i = 0; i < tl.n; i++) { const d = Math.abs(tl.pts[i] - t); if (d < best) { best = d; fi = i; } }
      return fi;
    };
    const colorDist = (o, c) => Math.hypot(img[o] - c[0], img[o + 1] - c[1], img[o + 2] - c[2]);

    let total = 0, pass = 0;
    const errors = [];
    const overlay = createCanvas(W, H);
    const octx = overlay.getContext('2d');
    const oimg = octx.createImageData(W, H);
    oimg.data.set(img);
    octx.putImageData(oimg, 0, 0);

    for (const band of gtA.bands) {
      const [br, bg, bb] = band.color;
      octx.strokeStyle = `rgba(255,255,255,0.9)`;
      octx.lineWidth = 1;
      octx.beginPath();
      let first = true;
      for (let x = 90; x <= 630; x += 6) {
        const tExpected = tA0 + (x / (W - 1)) * (tA1 - tA0);
        const f = nearestPts(tExpected);
        const tau = tl.pts[f] - tA0;
        const yPred = predictY(band.traj, tau);
        if (first) { octx.moveTo(x, yPred); first = false; } else octx.lineTo(x, yPred);

        // Detect the band center in this output column by color matching.
        const hits = [];
        for (let y = 20; y < H - 20; y++) {
          const o = (y * W + x) * 4;
          if (colorDist(o, band.color) < 52) hits.push(y);
        }
        total++;
        if (hits.length < band.h * 0.4) { errors.push(`band#${band.number} x=${x} 未检出 (hits=${hits.length})`); continue; }
        // Median of hits (robust to edge highlights / marker occlusion).
        hits.sort((a, b) => a - b);
        const yDet = hits[hits.length >> 1];
        const tol = band.h / 2 + 5;
        if (Math.abs(yDet - yPred) <= tol) pass++;
        else if (errors.length < 8) errors.push(`band#${band.number} x=${x}: 检出 y=${yDet} 预测 y=${yPred.toFixed(1)} t=${tExpected.toFixed(3)} f=${f}`);
      }
      octx.stroke();
    }
    octx.strokeStyle = 'rgba(255,80,255,0.9)';
    octx.font = '12px monospace';
    octx.fillStyle = 'rgba(255,255,255,0.85)';
    octx.fillText('white polylines = independently predicted band trajectories', 12, H - 12);
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(path.join(OUT_DIR, 'band-trajectory-overlay.png'), overlay.toBuffer('image/png'));

    const rate = pass / total;
    if (rate < 0.93) throw new Error(`色带轨迹命中率 ${(rate * 100).toFixed(1)}% (${pass}/${total}); ${errors.slice(0, 5).join(' | ')}`);
    if (errors.length > 0 && pass / total < 0.985) throw new Error(`轨迹误差过多: ${errors.slice(0, 5).join(' | ')}`);
    return `${pass}/${total} 列-色带吻合 (${(rate * 100).toFixed(1)}%)，叠加图 outputs/band-trajectory-overlay.png`;
  });

  // ----------------------------- 6. shot boundary policies (synthetic 2-shot)
  record('镜头边界策略：raw 跨镜头混合 / clamp 钳位冻结缝 / monotone 单调过渡', () => {
    const W = 160, H = 120;
    const pts = [0, 0.1, 0.2, 0.3, 0.35, 0.45, 0.55, 0.65];
    const red = [200, 40, 40];
    const blue = [40, 80, 220];
    const frames = pts.map((p, i) => {
      const c = i < 4 ? red : blue;
      const data = new Uint8ClampedArray(W * H * 4);
      for (let k = 0; k < W * H; k++) { data[k * 4] = c[0]; data[k * 4 + 1] = c[1]; data[k * 4 + 2] = c[2]; data[k * 4 + 3] = 255; }
      return { width: W, height: H, data };
    });
    const t2 = new Timeline({
      width: W, height: H, pts,
      shots: [{ id: 'A', name: 'A', first: 0, last: 3 }, { id: 'B', name: 'B', first: 4, last: 7 }],
    });
    const store = new ArrayFrameStore(t2, frames);
    const win = { start: 0, end: 0.65 };
    const field = { type: 'horizontal', shape: 'linear', overflow: 'clamp', motion: { mode: 'none' } };
    const y = 60;
    const px = (res, x, c) => res.image.data[(y * W + x) * 4 + c];
    const close = (v, c, tol = 6) => Math.abs(v - c) <= tol;

    // raw + linear: x=80 -> t≈0.327, bracket crosses cut -> purple blend.
    const raw = renderFrameSync(makeParams({ outWidth: W, outHeight: H, field, timeWindow: win, shotPolicy: 'raw', bandSec: 0.06, recon: 'linear' }), t2, store);
    const t80 = (80 / (W - 1)) * 0.65;
    const w = (t80 - 0.3) / 0.05;
    const expR = red[0] * (1 - w) + blue[0] * w;
    if (!close(px(raw, 80, 0), expR, 3)) throw new Error(`raw 跨镜头混合错误 r=${px(raw, 80, 0)} exp=${expR}`);
    if (!(raw.flagsMap[y * W + 80] & FLAG.CROSS_BRACKET)) throw new Error('raw 像素应标记 CROSS_BRACKET');

    // clamp band 0.06: x=80 lies in band -> tUsed=cut 0.35 -> exact blue frame.
    const clamp = renderFrameSync(makeParams({ outWidth: W, outHeight: H, field, timeWindow: win, shotPolicy: 'clamp', bandSec: 0.06, recon: 'linear' }), t2, store);
    if (Math.abs(clamp.timeMap[y * W + 80] - 0.35) > 1e-6) throw new Error(`clamp 平台时刻应为 0.35，实际 ${clamp.timeMap[y * W + 80]}`);
    if (!close(px(clamp, 80, 2), blue[2], 2)) throw new Error(`clamp 缝带应采样切点蓝帧，b=${px(clamp, 80, 2)}`);
    for (let x = 74; x <= 99; x += 3) {
      if (!close(px(clamp, x, 0), blue[0], 4)) throw new Error(`clamp 平台列 x=${x} 不是切点帧颜色`);
    }
    if (!(clamp.flagsMap[y * W + 80] & FLAG.CUT_CLAMP)) throw new Error('clamp 像素应标记 CUT_CLAMP');
    // Far left stays shot A red.
    if (!close(px(clamp, 10, 0), red[0], 4)) throw new Error('clamp 左缘应保持镜头 A');

    // monotone: time map non-decreasing; eased value at mid-band column matches formula.
    const mono = renderFrameSync(makeParams({ outWidth: W, outHeight: H, field, timeWindow: win, shotPolicy: 'monotone', bandSec: 0.06, recon: 'nearest' }), t2, store);
    for (let x = 1; x < W; x++) {
      if (mono.timeMap[y * W + x] + 1e-9 < mono.timeMap[y * W + x - 1]) throw new Error('monotone 时间映射出现回跳');
    }
    const xm = 93;
    const tRaw = (xm / (W - 1)) * 0.65;
    const z = (tRaw - 0.35) / 0.06;
    const s = (() => { const a = Math.abs(z); return a * a * (3 - 2 * a); })();
    const phi = z < 0 ? -s : s;
    const expectedT = 0.35 + 0.06 * phi;
    if (Math.abs(mono.timeMap[y * W + xm] - expectedT) > 0.002) throw new Error(`monotone 缓动值错误 ${mono.timeMap[y * W + xm]} vs ${expectedT}`);
    return `raw@x80 混合 R=${Math.round(px(raw, 80, 0))}; clamp 平台 x74-99 全蓝且 t=0.35; monotone 全单调、x93 缓动吻合`;
  });

  // ------------------------------------------------------------- 7. OOB policy
  record('边界外请求政策：clamp 钳位 / black 黑屏 / loop 循环', () => {
    const W = 16, H = 16;
    const pts = [0, 1, 2, 3];
    const frames = pts.map((p, i) => {
      const data = new Uint8ClampedArray(W * H * 4);
      for (let k = 0; k < W * H; k++) { data[k * 4] = (i + 1) * 50; data[k * 4 + 1] = 0; data[k * 4 + 2] = 0; data[k * 4 + 3] = 255; }
      return { width: W, height: H, data };
    });
    const t2 = new Timeline({ width: W, height: H, pts });
    const store = new ArrayFrameStore(t2, frames);
    const field = { type: 'horizontal', shape: 'linear', overflow: 'clamp', motion: { mode: 'none' } };
    const win = { start: -1, end: 4 };
    const x0 = 0, x1 = 15, y = 8;
    const o = (y * W + x0) * 4;

    const clamp = renderFrameSync(makeParams({ outWidth: W, outHeight: H, field, timeWindow: win, shotPolicy: 'raw', recon: 'nearest', oob: 'clamp' }), t2, store);
    if (clamp.image.data[o] !== 50) throw new Error(`oob clamp 左缘应取帧0(R=50)，实际 ${clamp.image.data[o]}`);
    const oR = (y * W + x1) * 4;
    if (clamp.image.data[oR] !== 200) throw new Error(`oob clamp 右缘应取帧3(R=200)，实际 ${clamp.image.data[oR]}`);

    const black = renderFrameSync(makeParams({ outWidth: W, outHeight: H, field, timeWindow: win, shotPolicy: 'raw', recon: 'nearest', oob: 'black' }), t2, store);
    if (black.image.data[o] !== 0 || black.image.data[o + 2] !== 0) throw new Error('oob black 左缘应为黑');
    if (!(black.flagsMap[y * W + x0] & FLAG.OOB_BLACK)) throw new Error('应标记 OOB_BLACK');

    const loop = renderFrameSync(makeParams({ outWidth: W, outHeight: H, field, timeWindow: win, shotPolicy: 'raw', recon: 'nearest', oob: 'loop' }), t2, store);
    // x=0 -> tRaw=-1 -> loop into span [0,3]: t=2 -> frame index 2 -> R=150
    if (loop.image.data[o] !== 150) throw new Error(`oob loop 左缘应循环到 t=2 帧(R=150)，实际 ${loop.image.data[o]}`);
    return '三种越界政策像素行为均正确';
  });

  // ------------------------------------------------------------- 8. Live clock
  record('实时模式：未来帧不可读时输出时钟被延迟并报告必要等待', () => {
    const clock = new LiveClock({ sourceDuration: 8, sourceLatency: 0.5, rate: 1, startWall: 0 });
    // wall 1.0s -> horizon 0.5s; a modest request is fine.
    const ok = clock.advance(1 / 30, 1000, () => 0.2);
    if (!ok.advanced || Math.abs(clock.outputT - 1 / 30) > 1e-9) throw new Error('可用范围内应正常推进');
    // wall 0.6s (use a fresh clock at early wall) -> horizon 0.1; field needs 0.5.
    const clock2 = new LiveClock({ sourceDuration: 8, sourceLatency: 0.5, rate: 1, startWall: 0 });
    const blocked = clock2.advance(1 / 30, 600, () => 0.5);
    if (!blocked.held || blocked.advanced) throw new Error('未来内容不可读时必须保持输出时钟');
    if (clock2.outputT !== 0) throw new Error('被阻塞时 outputT 不应前进');
    if (Math.abs(blocked.delayMs - 400) > 1) throw new Error(`必要延迟应为 ~400ms，实际 ${blocked.delayMs}`);
    const need = estimateRequiredMaxT(makeParams({ outWidth: 640, outHeight: 360, field: defaultField(), shotPolicy: 'clamp', bandSec: 0.18 }), tl, 0);
    if (!(need > tl.pts[0])) throw new Error('所需最大源时刻估算异常');
    return `阻塞时报告延迟 ${Math.round(blocked.delayMs)}ms，输出时钟保持；需求上界 tMax=${need.toFixed(2)}s`;
  });

  // --------------------------------------------- 9. cache budget correctness
  await asyncRecord('内存预算：小预算 LRU 缓存驱逐不改变像素、不裁请求区间', async () => {
    const W = 640, H = 360;
    const params = makeParams({
      outWidth: W, outHeight: H, outputTime: 0,
      field: { type: 'horizontal', shape: 'linear', overflow: 'clamp', motion: { mode: 'none' } },
      timeWindow: { start: 0, end: tl.pts[tl.n - 1] },
      shotPolicy: 'clamp', bandSec: 0.2, recon: 'linear', oob: 'clamp', tileSize: 96,
    });
    const smallStore = calib.createStore({ maxBytes: 10 * 1024 * 1024 }); // ~11 frames
    const rSmall = await renderOutputFrame(params, tl, smallStore);
    const stats = smallStore.getStats();

    // Reference: all frames resident.
    const allFrames = [];
    for (let i = 0; i < tl.n; i++) allFrames.push(await calib.loadFrame(i));
    const refStore = new ArrayFrameStore(tl, allFrames);
    const rRef = renderFrameSync(params, tl, refStore);

    let diffs = 0;
    for (let i = 0; i < rSmall.image.data.length; i++) if (rSmall.image.data[i] !== rRef.image.data[i]) diffs++;
    if (diffs > 0) throw new Error(`缓存压力导致 ${diffs} 个像素不一致`);
    if (stats.evictions === 0 && stats.residentFrames >= tl.n) throw new Error('小预算下应发生驱逐或预算约束生效');
    // Every requested time was resolved (render completed) and audit maps cover all pixels.
    if (rSmall.timeMap.length !== W * H) throw new Error('时间图覆盖不完整（请求区间被裁剪？）');
    return `loads=${stats.loads} evictions=${stats.evictions} peakMB=${stats.peakMB} budget=10MB；与全量驻留参考逐像素一致 (diffs=0)`;
  });

  // ------------------------------------------------------- 10. export + reproduce
  await asyncRecord('导出真实动画 + params.json 可复算（MP4/GIF/PNG/ZIP）', async () => {
    const jobDir = path.join(OUT_DIR, 'verify-export');
    mkdirSync(jobDir, { recursive: true });
    const params = makeParams({
      outWidth: 320, outHeight: 180, outputTime: 0, outFps: 10, outDuration: 0.4,
      field: { type: 'horizontal', angleDeg: 0, shape: 'smooth', overflow: 'wrap', motion: { mode: 'linear', speed: 0.8 } },
      timeWindow: { start: gtA.t0, end: gtA.t1 },
      shotPolicy: 'clamp', bandSec: 0.12, recon: 'linear', oob: 'clamp',
    });
    const source = await new ImageSequenceSource(CALIB_DIR).load();
    // Export uses a downscaled output but source is 640x360 -> kernel maps coordinates.
    const result = await exportAnimation({
      source, params, jobDir,
      options: { formats: ['mp4', 'gif'], outFps: 10, outDuration: 0.4, maxBytes: 64 * 1024 * 1024, makeZip: true },
      onProgress: () => {},
    });
    const must = ['slice.mp4', 'slice.gif', 'params.json', 'audit.json', 'pixel-times-t0.csv', 'time-map-t0.png', 'slice-export.zip', 'frames/frame_00001.png', 'frames/frame_00004.png'];
    for (const f of must) {
      if (!existsSync(path.join(jobDir, f))) throw new Error(`导出缺少产物 ${f}`);
    }
    const dur = await probeDuration(path.join(jobDir, 'slice.mp4'));
    if (dur == null || dur < 0.3 || dur > 0.7) throw new Error(`MP4 时长异常 ${dur}`);

    // Reproduce frame 1 from params.json and compare to exported PNG losslessly.
    const saved = JSON.parse(readFileSync(path.join(jobDir, 'params.json'), 'utf8'));
    const reproParams = { ...saved.params, outputTime: 0 };
    const reproStore = source.createStore({ maxBytes: 128 * 1024 * 1024 });
    const repro = await renderOutputFrame(reproParams, source.timeline, reproStore);
    const exportedPng = PNG.sync.read(readFileSync(path.join(jobDir, 'frames', 'frame_00001.png')));
    let mism = 0;
    const n = exportedPng.width * exportedPng.height * 4;
    for (let i = 0; i < n; i++) if (repro.image.data[i] !== exportedPng.data[i]) mism++;
    if (mism > 0) throw new Error(`params.json 复算帧与导出 PNG 有 ${mism} 字节差异`);
    return `4 帧 @10fps MP4 时长 ${dur.toFixed(2)}s；GIF/ZIP/审计齐全；params.json 复算帧与 frame_00001.png 字节一致`;
  });

  const passed = checks.filter((c) => c.ok).length;
  const report = {
    tool: 'spacetime-slice-animator audit',
    kernelVersion: KERNEL_VERSION,
    ranAt: new Date().toISOString(),
    quick: !!quick,
    total: checks.length,
    passed,
    failed: checks.length - passed,
    checks,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(path.join(OUT_DIR, 'verify-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n=== 核对结果: ${passed}/${checks.length} 通过；报告 outputs/verify-report.json ===\n`);
  return report;
}

// Allow direct execution: node scripts/verify.mjs
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const quick = process.argv.includes('--quick');
  runAudit({ quick }).then((r) => process.exit(r.failed ? 1 : 0)).catch((err) => {
    console.error('核对套件执行失败:', err);
    process.exit(2);
  });
}
