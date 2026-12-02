// Browser-side row-map authoring helpers, served from /rowmap-editor.js.
// Imported by app.js; all mapping math comes from the shared isomorphic kernel
// (served at /kernel/*), so the preview reads exactly the same mapping identity
// that export derives from params.rowMap.
import {
  makeBaseSegment,
  normalizeSegments,
  insertFreezeAndSlow,
  buildRowMap,
  segmentAtX,
  segmentSourceTime,
  mapRowXToSourceTime,
  editSourceContent,
  moveInstance,
  inferSourceEditPoint,
  rowCorrespondence,
  sourceEditIdentity,
  rowMapIdentity,
  ROW_MAP_FORMAT,
} from '/kernel/index.js';

export {
  makeBaseSegment, normalizeSegments, insertFreezeAndSlow, buildRowMap,
  segmentAtX, segmentSourceTime, mapRowXToSourceTime,
  editSourceContent, moveInstance, inferSourceEditPoint, rowCorrespondence,
  sourceEditIdentity, rowMapIdentity, ROW_MAP_FORMAT,
};

/** Serialize a row map for transport/params (segments only; no typed arrays here). */
export function serializeRowMap(rowMap) {
  return { format: ROW_MAP_FORMAT, rows: rowMap.map((r) => ({ y: r.y, segments: r.segments })) };
}

/**
 * Draw a row map as a time-colour band image (source time -> perceptual ramp),
 * so the editor can see the freeze strip and slow region per row.
 */
export function paintRowMapCanvas(canvas, rowMap, tMin, tMax) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const img = ctx.createImageData(W, H);
  const span = tMax - tMin || 1;
  for (let y = 0; y < H; y++) {
    const row = rowMap[Math.min(rowMap.length - 1, Math.floor((y / H) * rowMap.length))];
    for (let x = 0; x < W; x++) {
      const t = mapRowXToSourceTime(row, W > 1 ? x / (W - 1) : 0);
      const u = Math.max(0, Math.min(1, (t - tMin) / span));
      const o = (y * W + x) * 4;
      img.data[o] = Math.round(20 + u * 220);
      img.data[o + 1] = Math.round(60 + (1 - Math.abs(u - 0.5) * 2) * 150);
      img.data[o + 2] = Math.round(230 - u * 200);
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}
