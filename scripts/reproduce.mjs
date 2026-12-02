// Reproduce an export from its params.json: re-run the shared kernel and compare
// against the exported PNG sequence (pixel-exact).
// Usage: node scripts/reproduce.mjs <jobDir-or-params.json> [--source <image-sequence-dir>]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { renderOutputFrame } from '../src/kernel/index.js';
import { ImageSequenceSource } from '../src/media/source.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const arg = process.argv[2];
if (!arg) {
  console.error('用法: node scripts/reproduce.mjs <导出目录或 params.json> [--source <源序列目录>]');
  process.exit(2);
}
const paramsPath = arg.endsWith('params.json') ? arg : path.join(arg, 'params.json');
const jobDir = path.dirname(paramsPath);
const saved = JSON.parse(readFileSync(paramsPath, 'utf8'));
const p = saved.params || saved;

const sourceArgIdx = process.argv.indexOf('--source');
const sourceOverride = sourceArgIdx >= 0 ? process.argv[sourceArgIdx + 1] : null;
let sourceDir = sourceOverride || saved.source?.sourceDir;
if (!sourceDir || !existsSync(path.join(sourceDir, 'timeline.json'))) {
  if (saved.source?.id === 'calibration' || saved.source?.dir === 'calibration') sourceDir = path.join(root, 'media', 'calibration');
}
if (!sourceDir || !existsSync(path.join(sourceDir, 'timeline.json'))) {
  console.error('找不到源图像序列目录，请用 --source 指定（需含 timeline.json）');
  process.exit(2);
}

// Restore painted field from field-paint.png (either field or row-map paint).
import { decodePaintPng } from '../src/media/paint-codec.js';
function restorePaint(obj) {
  if (obj?.paint?.file) {
    const pngBuf = readFileSync(path.join(jobDir, obj.paint.file));
    obj.paint = decodePaintPng(pngBuf);
  }
}
if (p.field?.paint?.file) restorePaint(p.field);
for (const row of p.rowMap?.rows || []) {
  for (const seg of row.segments || []) restorePaint(seg);
}

const source = await new ImageSequenceSource(sourceDir).load();
const fps = p.outFps || saved.output?.fps || 30;
const duration = p.outDuration || saved.output?.durationSec || 1;
const count = Math.max(1, Math.round(duration * fps));
const outDir = path.join(jobDir, 'reproduced');
mkdirSync(outDir, { recursive: true });

const store = source.createStore({ maxBytes: 256 * 1024 * 1024 });
let mismatches = 0;
for (let k = 0; k < count; k++) {
  const rp = { ...p, outputTime: k / fps };
  const res = await renderOutputFrame(rp, source.timeline, store);
  const png = new PNG({ width: res.image.width, height: res.image.height });
  png.data.set(res.image.data);
  const outBuf = PNG.sync.write(png);
  const name = `frame_${String(k + 1).padStart(5, '0')}.png`;
  writeFileSync(path.join(outDir, name), outBuf);

  const origPath = path.join(jobDir, 'frames', name);
  if (existsSync(origPath)) {
    const orig = PNG.sync.read(readFileSync(origPath));
    let diff = 0;
    for (let i = 0; i < orig.data.length; i++) if (orig.data[i] !== png.data[i]) diff++;
    if (diff) { mismatches += diff; console.log(`  差异 ${name}: ${diff} 字节`); }
  }
  console.log(`  复算 ${k + 1}/${count} T=${(k / fps).toFixed(3)}s -> reproduced/${name}`);
}
console.log(mismatches === 0 ? `复算完成：${count} 帧与导出序列像素一致。` : `复算完成，但有 ${mismatches} 字节差异。`);
process.exit(mismatches === 0 ? 0 : 1);
