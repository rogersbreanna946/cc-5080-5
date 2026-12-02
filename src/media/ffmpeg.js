// ffmpeg-static bridge: decode uploaded video into an PNG image sequence with
// real presentation timestamps parsed from showinfo (VFR-safe), and encode the
// exported slice frames into MP4/WebM/GIF.
import ffmpegPath from 'ffmpeg-static';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const FFMPEG_BIN = ffmpegPath;

export function runFfmpeg(args, { timeoutMs = 600000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG_BIN, ['-hide_banner', '-y', ...args], { windowsHide: true });
    let stderr = '';
    let stdout = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`ffmpeg 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stderr, stdout });
      else reject(new Error(`ffmpeg 退出码 ${code}\n${stderr.slice(-3000)}`));
    });
  });
}

const PTS_RE = /pts_time:([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/;

/**
 * Decode a video file to <outDir>/frames/frame_%05d.png and return frame
 * descriptors with PTS from showinfo (falls back to index/fps).
 */
export async function decodeVideoToSequence(inputPath, outDir, { fpsFallback = 30 } = {}) {
  const framesDir = path.join(outDir, 'frames');
  mkdirSync(framesDir, { recursive: true });
  const pattern = path.join(framesDir, 'frame_%05d.png');
  const { stderr } = await runFfmpeg([
    '-i', inputPath,
    '-vf', 'showinfo',
    '-pix_fmt', 'rgb24',
    '-fps_mode', 'passthrough',
    pattern,
  ]);

  const ptsList = [];
  for (const line of stderr.split('\n')) {
    if (line.includes('showinfo') && line.includes('pts_time:')) {
      const m = PTS_RE.exec(line);
      if (m) ptsList.push(parseFloat(m[1]));
    }
  }

  const files = readdirSync(framesDir)
    .filter((f) => /^frame_\d+\.png$/.test(f))
    .sort();
  if (files.length === 0) throw new Error('视频解码未产生任何帧');

  const frames = files.map((f, i) => ({
    file: `frames/${f}`,
    pts: Number.isFinite(ptsList[i]) ? ptsList[i] : i / fpsFallback,
  }));

  // Probe dimensions from the first PNG via ffmpeg stderr? Use pngjs in caller.
  return { frames, ptsFromShowinfo: ptsList.length === files.length, ptsCount: ptsList.length };
}

/** Encode a PNG sequence (CFR at outFps) to MP4 H.264. */
export async function encodeMp4(framesDir, outPath, outFps) {
  const pattern = path.join(framesDir, 'frame_%05d.png');
  await runFfmpeg([
    '-framerate', String(outFps),
    '-i', pattern,
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-crf', '18',
    '-preset', 'medium',
    '-movflags', '+faststart',
    outPath,
  ], { timeoutMs: 900000 });
  return outPath;
}

/** Encode a PNG sequence to WebM VP9. */
export async function encodeWebm(framesDir, outPath, outFps) {
  const pattern = path.join(framesDir, 'frame_%05d.png');
  await runFfmpeg([
    '-framerate', String(outFps),
    '-i', pattern,
    '-c:v', 'libvpx-vp9',
    '-b:v', '0',
    '-crf', '32',
    '-pix_fmt', 'yuv420p',
    outPath,
  ], { timeoutMs: 900000 });
  return outPath;
}

/** Encode a PNG sequence to an animated GIF via paletteuse. */
export async function encodeGif(framesDir, outPath, outFps, { width } = {}) {
  const pattern = path.join(framesDir, 'frame_%05d.png');
  const scale = width ? `,scale=${width}:-1:flags=lanczos` : '';
  await runFfmpeg([
    '-framerate', String(outFps),
    '-i', pattern,
    '-vf', `split[s0][s1];[s0]palettegen=stats_mode=full[p];[s1][p]paletteuse=dither=sierra2_4a${scale ? `,scale=${width}:-1` : ''}`,
    outPath,
  ], { timeoutMs: 900000 });
  return outPath;
}

/** Read basic media info (duration) from ffmpeg's stderr banner. */
export async function probeDuration(inputPath) {
  try {
    const { stderr } = await runFfmpeg(['-i', inputPath, '-f', 'null', '-'], { timeoutMs: 60000 });
    const m = /Duration:\s*(\d+):(\d+):([0-9.]+)/.exec(stderr);
    if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
  } catch { /* ignore */ }
  return null;
}
