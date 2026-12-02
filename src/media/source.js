// Image-sequence source with real time coordinates: loads timeline.json + PNG
// frames from a directory and builds the shared Timeline + budgeted FrameStore.
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { Timeline } from '../kernel/timeline.js';
import { FrameStore } from './framestore.js';

export class ImageSequenceSource {
  /**
   * @param {string} dir directory containing timeline.json (or a manifest object) + frame files
   * @param {object} [manifestOverride]
   */
  constructor(dir, manifest = null) {
    this.dir = dir;
    this.manifest = manifest;
    this.timeline = null;
    this.files = [];
  }

  async load() {
    let manifest = this.manifest;
    if (!manifest) {
      const raw = await readFile(path.join(this.dir, 'timeline.json'), 'utf8');
      manifest = JSON.parse(raw);
    }
    this.manifest = manifest;
    this.timeline = new Timeline(manifest);
    this.files = (manifest.frames || []).map((f) => (typeof f === 'string' ? f : f.file));
    if (this.files.length !== this.timeline.n) {
      throw new Error(`清单帧数不一致: frames=${this.files.length} pts=${this.timeline.n}`);
    }
    return this;
  }

  async loadFrame(i) {
    const rel = this.files[i];
    if (!rel) throw new Error(`源缺少第 ${i} 帧路径`);
    const buf = await readFile(path.join(this.dir, rel));
    const png = PNG.sync.read(buf);
    const data = new Uint8ClampedArray(png.width * png.height * 4);
    data.set(png.data);
    return { width: png.width, height: png.height, data };
  }

  createStore(opts = {}) {
    return new FrameStore(this.timeline, (i) => this.loadFrame(i), opts);
  }

  frameUrl(i) {
    return `/api/frame/${this.sourceId || 'custom'}/${i}`;
  }

  get exists() {
    return existsSync(path.join(this.dir, 'timeline.json'));
  }
}

/** Decode an uploaded standalone image (png/jpg/...) to RGBA via pngjs or ffmpeg. */
export async function loadImageFile(filePath) {
  if (/\.png$/i.test(filePath)) {
    const buf = await readFile(filePath);
    const png = PNG.sync.read(buf);
    const data = new Uint8ClampedArray(png.width * png.height * 4);
    data.set(png.data);
    return { width: png.width, height: png.height, data };
  }
  return null; // caller routes other formats through ffmpeg
}
