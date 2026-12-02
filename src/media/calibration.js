// Built-in calibration material: a real image sequence with explicit VFR PTS.
// Every frame contains numbered moving color bands whose y-trajectories are
// deterministic functions of presentation time (recorded in groundtruth.json),
// plus a per-frame shot badge and frame/PTS readout for human cross-checking.
// Generated with a real 2D canvas so the exported animation has legible numbers.
import { createCanvas } from '@napi-rs/canvas';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mulberry32 } from '../kernel/util.js';

export const CALIB_WIDTH = 640;
export const CALIB_HEIGHT = 360;
export const CALIB_SEED = 20261202;

const rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

function luminance(c) {
  return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
}

// Deterministic shot / band / trajectory specification. The audit suite reads
// the serialized groundtruth.json and re-evaluates these same formulas
// independently (it does not import this drawing code).
export function buildCalibrationSpec(seed = CALIB_SEED) {
  const rnd = mulberry32(seed);

  const shotDefs = [
    {
      id: 'A', name: 'SHOT A', count: 40, baseInterval: 0.072, jitter: 0.02,
      bgTop: [16, 26, 54], bgBottom: [8, 12, 30], grid: [120, 160, 255],
      bands: [
        { number: 1, color: [255, 69, 58], h: 22, traj: { kind: 'linear', y0: 58, vy: 6 } },
        { number: 2, color: [255, 159, 10], h: 22, traj: { kind: 'linear', y0: 108, vy: 9 } },
        { number: 3, color: [255, 214, 10], h: 22, traj: { kind: 'linear', y0: 158, vy: 5 } },
        { number: 4, color: [48, 209, 88], h: 22, traj: { kind: 'sine', y0: 208, amp: 8, freq: 1 / 1.8, phase: 0 } },
        { number: 5, color: [100, 210, 255], h: 22, traj: { kind: 'linear', y0: 258, vy: 7 } },
        { number: 6, color: [10, 132, 255], h: 22, traj: { kind: 'linear', y0: 300, vy: 8 } },
      ],
      marker: { color: [255, 0, 255], r: 9, traj: { kind: 'lissajousA' } },
    },
    {
      id: 'B', name: 'SHOT B', count: 40, baseInterval: 0.052, jitter: 0.015,
      bgTop: [42, 18, 66], bgBottom: [18, 8, 34], grid: [210, 150, 255],
      bands: [
        { number: 1, color: [191, 90, 242], h: 22, traj: { kind: 'linear', y0: 70, vy: -8 } },
        { number: 2, color: [255, 55, 95], h: 22, traj: { kind: 'linear', y0: 130, vy: -11 } },
        { number: 3, color: [255, 214, 10], h: 22, traj: { kind: 'sine', y0: 190, amp: 10, freq: 1 / 1.5, phase: 1 } },
        { number: 4, color: [48, 209, 88], h: 22, traj: { kind: 'linear', y0: 250, vy: -7 } },
        { number: 5, color: [0, 199, 190], h: 22, traj: { kind: 'linear', y0: 310, vy: -6 } },
      ],
      marker: { color: [0, 255, 220], r: 9, traj: { kind: 'lissajousB' } },
    },
    {
      id: 'C', name: 'SHOT C', count: 40, baseInterval: 0.088, jitter: 0.024,
      bgTop: [12, 46, 40], bgBottom: [6, 20, 18], grid: [120, 255, 210],
      bands: [
        { number: 1, color: [255, 69, 58], h: 24, traj: { kind: 'linear', y0: 56, vy: 10 } },
        { number: 2, color: [255, 159, 10], h: 24, traj: { kind: 'linear', y0: 106, vy: -12 } },
        { number: 3, color: [255, 214, 10], h: 24, traj: { kind: 'linear', y0: 156, vy: 8 } },
        { number: 4, color: [48, 209, 88], h: 24, traj: { kind: 'linear', y0: 206, vy: -10 } },
        { number: 5, color: [100, 210, 255], h: 24, traj: { kind: 'linear', y0: 256, vy: 12 } },
        { number: 6, color: [191, 90, 242], h: 24, traj: { kind: 'linear', y0: 306, vy: -8 } },
      ],
      marker: { color: [255, 255, 0], r: 9, traj: { kind: 'lissajousC' } },
    },
  ];

  // Build the VFR presentation timeline (strictly increasing PTS).
  const frames = [];
  const shots = [];
  const groundShots = [];
  let t = 0;
  let globalIndex = 0;
  for (const def of shotDefs) {
    const first = globalIndex;
    const t0 = t;
    for (let i = 0; i < def.count; i++) {
      frames.push({ index: globalIndex, file: `frames/frame_${String(globalIndex + 1).padStart(5, '0')}.png`, pts: t, shot: def.id, shotLocal: i });
      globalIndex++;
      // Next interval (also after the last frame, so the next shot's first PTS is strict).
      let dt = def.baseInterval + (rnd() * 2 - 1) * def.jitter + 0.004 * Math.sin(i * 1.3 + def.id.charCodeAt(0));
      dt = Math.max(0.028, dt);
      t += dt;
    }
    const last = globalIndex - 1;
    const t1 = frames[last].pts;
    shots.push({
      id: def.id, name: def.name, first, last,
      bgTop: def.bgTop, bgBottom: def.bgBottom, grid: def.grid,
    });
    groundShots.push({
      id: def.id, name: def.name, first, last, t0, t1,
      bands: def.bands.map((b) => ({ number: b.number, color: b.color, h: b.h, traj: b.traj })),
      marker: def.marker,
    });
  }

  return {
    seed,
    width: CALIB_WIDTH,
    height: CALIB_HEIGHT,
    frames,
    shots,
    groundtruth: {
      generator: 'src/media/calibration.js',
      width: CALIB_WIDTH,
      height: CALIB_HEIGHT,
      timeConvention: 'PTS seconds; band y evaluated at tau = pts - shot.t0',
      shots: groundShots,
    },
  };
}

/** Evaluate a recorded trajectory at shot-relative time tau. Shared by renderer & audit formula spec. */
export function evalBandY(traj, tau) {
  if (traj.kind === 'linear') return traj.y0 + traj.vy * tau;
  if (traj.kind === 'sine') return traj.y0 + traj.amp * Math.sin(2 * Math.PI * traj.freq * tau + (traj.phase || 0));
  return traj.y0;
}

function evalMarker(kind, tau, duration, W, H) {
  const u = duration > 0 ? tau / duration : 0;
  if (kind === 'lissajousA') {
    return { x: 70 + 500 * u, y: 180 + 95 * Math.sin((2 * Math.PI * tau) / 2.6) };
  }
  if (kind === 'lissajousB') {
    return { x: 320 + 210 * Math.sin((2 * Math.PI * tau) / 2.0), y: 180 + 105 * Math.sin((2 * Math.PI * tau) / 1.3 + 1) };
  }
  return { x: W / 2 + 220 * Math.sin(2 * Math.PI * u), y: H / 2 + 110 * Math.cos(2 * Math.PI * u * 1.5) };
}

/** Render one calibration frame to a @napi-rs/canvas canvas. */
export function renderCalibCanvas(spec, frame) {
  const gtShot = spec.groundtruth.shots.find((s) => s.id === frame.shot);
  const def = spec.shots.find((s) => s.id === frame.shot);
  const W = spec.width;
  const H = spec.height;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const tau = frame.pts - gtShot.t0;
  const duration = gtShot.t1 - gtShot.t0;

  // Background gradient.
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, rgb(def.bgTop));
  grad.addColorStop(1, rgb(def.bgBottom));
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // Coordinate grid.
  ctx.strokeStyle = rgba(def.grid, 0.07);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 40; x < W; x += 40) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
  for (let y = 40; y < H; y += 40) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
  ctx.stroke();

  // Numbered moving bands (full-width strips; y is the recorded trajectory).
  for (const band of gtShot.bands) {
    const y = evalBandY(band.traj, tau);
    ctx.fillStyle = rgb(band.color);
    ctx.fillRect(0, Math.round(y - band.h / 2), W, band.h);
    // Subtle edge shading keeps band boundaries readable after slicing.
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    ctx.fillRect(0, Math.round(y - band.h / 2), W, 2);
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.fillRect(0, Math.round(y + band.h / 2) - 2, W, 2);
    // Number with halo for legibility.
    const text = String(band.number);
    ctx.font = 'bold 22px "DejaVu Sans", "Arial", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(0,0,0,0.65)';
    ctx.strokeText(text, 16, y + 1);
    ctx.fillStyle = luminance(band.color) > 0.55 ? '#101010' : '#ffffff';
    ctx.fillText(text, 16, y + 1);
  }

  // Known 2D trajectory marker (visual reference; band trajectories are the audit channel).
  const mk = evalMarker(gtShot.marker.traj.kind, tau, duration, W, H);
  ctx.beginPath();
  ctx.arc(mk.x, mk.y, gtShot.marker.r + 3, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(mk.x, mk.y, gtShot.marker.r, 0, Math.PI * 2);
  ctx.fillStyle = rgb(gtShot.marker.color);
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  // Shot / frame / PTS badge (human source-moment readout).
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 15px "DejaVu Sans Mono", "Courier New", monospace';
  const badge = `${def.name}   F=${String(frame.index).padStart(3, '0')}   PTS=${frame.pts.toFixed(3)}s   VFR`;
  const bw = ctx.measureText(badge).width + 20;
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(8, 8, bw, 26);
  ctx.strokeStyle = 'rgba(255,255,255,0.25)';
  ctx.lineWidth = 1;
  ctx.strokeRect(8.5, 8.5, bw - 1, 25);
  ctx.fillStyle = '#eef4ff';
  ctx.fillText(badge, 18, 22);

  // Bottom-right coordinate-free time stamp panel.
  const stamp = `tau=${tau.toFixed(3)}s / shot ${def.id}`;
  ctx.font = '13px "DejaVu Sans Mono", "Courier New", monospace';
  const sw = ctx.measureText(stamp).width + 16;
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(W - sw - 8, H - 30, sw, 22);
  ctx.fillStyle = '#cfe0ff';
  ctx.fillText(stamp, W - sw, H - 19);

  // Outer border.
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, W - 2, H - 2);

  return canvas;
}

/** Generate the full image-sequence material on disk. */
export async function generateCalibration(outDir, seed = CALIB_SEED) {
  const spec = buildCalibrationSpec(seed);
  const framesDir = path.join(outDir, 'frames');
  mkdirSync(framesDir, { recursive: true });

  for (const frame of spec.frames) {
    const canvas = renderCalibCanvas(spec, frame);
    const buf = canvas.toBuffer('image/png');
    writeFileSync(path.join(outDir, frame.file), buf);
  }

  const timeline = {
    kind: 'image-sequence',
    width: spec.width,
    height: spec.height,
    fps: null,
    vfr: true,
    timeUnit: 'seconds',
    frames: spec.frames.map((f) => ({ file: f.file, pts: Number(f.pts.toFixed(6)), shot: f.shot })),
    shots: spec.shots,
  };
  writeFileSync(path.join(outDir, 'timeline.json'), JSON.stringify(timeline, null, 2));
  writeFileSync(path.join(outDir, 'groundtruth.json'), JSON.stringify(spec.groundtruth, null, 2));
  writeFileSync(path.join(outDir, 'spec.json'), JSON.stringify({ seed: spec.seed, width: spec.width, height: spec.height }, null, 2));
  return { timeline, groundtruth: spec.groundtruth, dir: outDir };
}
