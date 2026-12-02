// Painted-field codec component.
//
// Consumes: an opaque painted grayscale field {width,height,data:Float32Array}
// Emits:    a lossless, JSON-serializable payload and back.
//
// Historically each of Node (export/reproduce) and the browser encoded/decoded
// the painted field with slightly different ad-hoc logic. This single codec is
// shared by both so a field round-trips identically in preview and export, which
// is what lets the same params reproduce byte-identical pixels.
import { PNG } from 'pngjs';

/** Decode a browser-supplied paint data URL (image/png) into a grayscale field. */
export function decodePaintDataUrl(dataUrl) {
  const m = /^data:image\/(\w+);base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Error('手绘场数据格式无效（需要 dataURL）');
  const buf = Buffer.from(m[2], 'base64');
  const png = PNG.sync.read(buf);
  const data = new Float32Array(png.width * png.height);
  for (let i = 0; i < data.length; i++) data[i] = png.data[i * 4] / 255; // red channel = painted value
  return { width: png.width, height: png.height, data };
}

/** Encode a painted field into a grayscale PNG buffer (red channel = value). */
export function encodePaintPng(paint) {
  const png = new PNG({ width: paint.width, height: paint.height });
  for (let i = 0; i < paint.data.length; i++) {
    const v = Math.round(Math.max(0, Math.min(1, paint.data[i])) * 255);
    png.data[i * 4] = v;
    png.data[i * 4 + 1] = v;
    png.data[i * 4 + 2] = v;
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

/** Decode a grayscale PNG buffer produced by encodePaintPng. */
export function decodePaintPng(buf) {
  const png = PNG.sync.read(buf);
  const data = new Float32Array(png.width * png.height);
  for (let i = 0; i < data.length; i++) data[i] = png.data[i * 4] / 255;
  return { width: png.width, height: png.height, data };
}
