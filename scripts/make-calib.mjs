// Generate the built-in numbered-band calibration image sequence.
// Usage: node scripts/make-calib.mjs [seed]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateCalibration, CALIB_SEED } from '../src/media/calibration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const outDir = path.join(root, 'media', 'calibration');
const seed = process.argv[2] ? Number(process.argv[2]) : CALIB_SEED;

const { timeline, groundtruth } = await generateCalibration(outDir, seed);
console.log(`校准素材已生成: ${outDir}`);
console.log(`  帧数: ${timeline.frames.length}  尺寸: ${timeline.width}x${timeline.height}`);
console.log(`  镜头: ${timeline.shots.map((s) => `${s.id}(${s.first}-${s.last})`).join(' ')}`);
console.log(`  PTS 范围: ${timeline.frames[0].pts.toFixed(3)}s .. ${timeline.frames.at(-1).pts.toFixed(3)}s (VFR)`);
console.log(`  每镜头色带数: ${groundtruth.shots.map((s) => `${s.id}:${s.bands.length}`).join(' ')}`);
