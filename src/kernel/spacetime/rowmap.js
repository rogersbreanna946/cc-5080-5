// Row-mapping component: screen position -> source time for a spatiotemporal slice.
//
// This is the layer that turns the per-pixel field into an editable, ROW-BASED
// piecewise mapping. Each output scanline (row) carries contiguous horizontal
// segments. A segment maps a screen span to a slice of source time:
//
//   localU = (x - x0) / (x1 - x0)             -> [0,1] across the row segment
//   sourceT = sharedContent(localU) + phaseSec
//
// `sharedContent` is the segment's SOURCE CONTENT (center offset + span, or a
// frozen instant). It is shared by every segment that carries the same
// `sourceEditId`. `phaseSec` is THIS instance's playback placement.
//
// The separation is the whole point:
//   * editSourceContent(sourceEditId, ...)  changes every segment referencing
//     that edit (all instances move together).
//   * moveInstance(y, segmentId, ...)        changes only this instance's
//     playback placement; shared content and every other instance are untouched.
//
// Two first-class placements:
//   freezeSec : a still frame — the segment samples ONE source instant for all of
//               its columns, so many screen columns (and many output times) map
//               to one source frame.
//   timeScale : a slow-motion region — the shared span is multiplied by timeScale
//               (<1), so source time advances slower than screen position and one
//               source instant spans several columns.
//
// Units: in screenPixel, out sourceSeconds. Edges: x outside every segment
// clamps to that row's nearest segment edge. Mapping identity is a content hash,
// so any two call sites that resolve the same mapping derive the same id — the
// proof that preview and export read the same edit. `sourceEditIdentity` hashes
// ONLY shared content (stable across instance moves); `rowMapIdentity` hashes the
// full mapping including placement.
import { clamp, contentHash } from '../util.js';
import { FLAG } from '../timeline.js';
import { buildTimeMap, querySourceTime } from './media-time.js';

export const ROW_MAP_FORMAT = 'spacetime-rowmap/v1';

/** Default base segment: the whole row scans the requested window. offsetSec is the window CENTER. */
export function makeBaseSegment(win, editId = 'base') {
  return {
    id: 'base',
    x0: 0,
    x1: 1,
    offsetSec: (win.start + win.end) / 2,
    spanSec: win.end - win.start,
    phaseSec: 0,
    kind: 'normal', // normal | freeze | slow
    timeScale: 1,
    sourceEditId: editId,
  };
}

/**
 * Normalize a row-segment list so x intervals are ordered, in-range and
 * non-overlapping. Columns not covered by any segment are filled with the base
 * segment, so every screen column maps deterministically.
 */
export function normalizeSegments(segments, win, baseEditId = 'base') {
  const segs = (segments || []).map((s, i) => {
    const kind = s.kind === 'freeze' ? 'freeze' : s.kind === 'slow' ? 'slow' : 'normal';
    return {
      id: String(s.id ?? `s${i}`),
      x0: clamp(Number(s.x0) ?? 0, 0, 1),
      x1: clamp(Number(s.x1) ?? 1, 0, 1),
      offsetSec: Number(s.offsetSec ?? (win.start + win.end) / 2),
      spanSec: Math.max(0, Number(s.spanSec ?? win.end - win.start)),
      phaseSec: Number(s.phaseSec ?? 0),
      kind,
      timeScale: Math.max(1e-6, Number(s.timeScale ?? 1)),
      freezeSec: s.freezeSec != null ? Number(s.freezeSec) : undefined,
      sourceEditId: String(s.sourceEditId ?? (kind === 'normal' ? baseEditId : s.id ?? `s${i}`)),
    };
  }).filter((s) => s.x1 > s.x0).sort((a, b) => a.x0 - b.x0);

  const out = [];
  let cursor = 0;
  for (const s of segs) {
    if (s.x0 > cursor + 1e-9) {
      out.push({ ...makeBaseSegment(win, baseEditId), id: `gap${cursor}`, x0: cursor, x1: s.x0 });
    }
    const x0 = Math.max(s.x0, cursor);
    if (s.x1 <= x0) continue;
    out.push({ ...s, x0, x1: s.x1 });
    cursor = s.x1;
  }
  if (cursor < 1 - 1e-9) {
    out.push({ ...makeBaseSegment(win, baseEditId), id: `gap${cursor}`, x0: cursor, x1: 1 });
  }
  return out;
}

/** Shared source content of a segment, independent of its playback phase. */
export function segmentContent(seg) {
  if (seg.kind === 'freeze') {
    const at = seg.freezeSec != null ? seg.freezeSec : seg.offsetSec;
    return { offsetSec: at, spanSec: 0, frozen: true };
  }
  // A slow region plays at `timeScale` (<1) speed, so the same screen width
  // covers a proportionally SMALLER source span: one source instant stretches
  // across several columns.
  const span = seg.kind === 'slow' ? seg.spanSec * seg.timeScale : seg.spanSec;
  return { offsetSec: seg.offsetSec, spanSec: span, frozen: false };
}

/** Screen x -> sourceSeconds for one segment (shared content + this instance's phase). */
export function segmentSourceTime(seg, x) {
  const localU = seg.x1 > seg.x0 ? clamp((x - seg.x0) / (seg.x1 - seg.x0), 0, 1) : 0;
  const content = segmentContent(seg);
  if (content.frozen) return content.offsetSec + seg.phaseSec;
  return content.offsetSec + seg.phaseSec + (localU - 0.5) * content.spanSec;
}

/** Pick the segment covering fractional x, or the nearest edge segment. */
export function segmentAtX(row, x) {
  const segs = row.segments;
  for (let i = 0; i < segs.length; i++) {
    if (x >= segs[i].x0 && x < segs[i].x1) return i;
  }
  if (x >= segs[segs.length - 1].x1) return segs.length - 1;
  return 0;
}

/** Source seconds for a fractional screen x on a row. */
export function mapRowXToSourceTime(row, x) {
  const segs = row.segments;
  if (!segs.length) return row.baseSec ?? 0;
  const i = segmentAtX(row, clamp(x, 0, 1));
  return segmentSourceTime(segs[i], clamp(x, 0, 1));
}

function contentSignature(s) {
  const c = segmentContent(s);
  return {
    x0: +s.x0.toFixed(9), x1: +s.x1.toFixed(9),
    edit: s.sourceEditId,
    content: [+c.offsetSec.toFixed(9), +c.spanSec.toFixed(9), !!c.frozen],
    kind: s.kind,
  };
}

function segSignature(s) {
  return { ...contentSignature(s), placement: +s.phaseSec.toFixed(9) };
}

/**
 * Source-edit identity of one row: hashes ONLY shared content (never the
 * playback placement), so it stays stable when an instance is moved and changes
 * only when the shared source content is edited.
 */
export function sourceEditIdentity(row) {
  return contentHash({ format: ROW_MAP_FORMAT, y: row.y, segs: (row.segments || []).map(contentSignature) });
}

/** Full mapping identity of one row, including placement. */
export function rowSegmentIdentity(row) {
  return contentHash({ format: ROW_MAP_FORMAT, y: row.y, full: (row.segments || []).map(segSignature) });
}

/** Full mapping identity across all rows, including placement. */
export function rowMapIdentity(rows) {
  return contentHash({
    format: ROW_MAP_FORMAT,
    rows: rows.map((r) => ({ y: r.y, segs: (r.segments || []).map(segSignature) })),
  });
}

/**
 * Edit the SHARED source content of a given edit id. Every segment (on any row)
 * that references that id is updated, so all references stay in sync.
 * Returns a new row list (does not mutate the input).
 */
export function editSourceContent(rows, sourceEditId, patch) {
  return rows.map((r) => ({
    ...r,
    segments: (r.segments || []).map((s) => {
      if (s.sourceEditId !== sourceEditId) return s;
      const next = { ...s };
      if (patch.offsetSec != null) {
        next.offsetSec = Number(patch.offsetSec);
        // A freeze samples its frozen instant, not offsetSec, so editing a
        // freeze's source content must move that instant too.
        if (next.kind === 'freeze') next.freezeSec = Number(patch.offsetSec);
      }
      if (patch.spanSec != null) next.spanSec = Math.max(0, Number(patch.spanSec));
      if (patch.freezeSec != null) next.freezeSec = Number(patch.freezeSec);
      if (patch.timeScale != null) next.timeScale = Math.max(1e-6, Number(patch.timeScale));
      return next;
    }),
  }));
}

/**
 * Move ONLY this instance's playback placement (phaseSec). Shared content and
 * every other instance are untouched. Returns a new row list.
 */
export function moveInstance(rows, y, segmentId, phaseSec) {
  return rows.map((r) => {
    if (r.y !== y) return r;
    return {
      ...r,
      segments: (r.segments || []).map((s) => (s.id === segmentId ? { ...s, phaseSec: Number(phaseSec) } : s)),
    };
  });
}

/**
 * Reverse-infer the source-edit point under a screen pixel.
 *
 * The rule that matters: ONLY when working from a rendered SNAPSHOT must the
 * reverse inference of a unique source edit point be forbidden. A snapshot is a
 * flattened image — it no longer records whether a visible instant came from a
 * freeze, from a shared edit or from one instance's move, so inferring a single
 * edit point from it would be guesswork. Pass { snapshotOnly:true } to refuse.
 *
 * In live editing mode inference is allowed when the pixel genuinely pins one
 * segment; a freeze (many columns -> one instant) or an ambiguous multi-segment
 * row is still refused because the pixel does not identify a unique point.
 *
 * Content shared across rows is NOT treated as ambiguity: it is one edit point
 * that legitimately affects all references, which is the intended behavior.
 */
export function inferSourceEditPoint(rows, x, y, opts = {}) {
  if (opts.snapshotOnly) {
    return { allowed: false, reason: 'snapshot-only', detail: '渲染快照禁止逆推唯一源编辑点' };
  }
  const row = rows.find((r) => r.y === y) || rows[clamp(Math.round(y), 0, rows.length - 1)];
  if (!row) return { allowed: false, reason: 'no-row' };
  const segs = row.segments || [];
  if (segs.length === 0) return { allowed: false, reason: 'no-segment' };
  const idx = segmentAtX(row, clamp(Number(x) || 0, 0, 1));
  const seg = segs[idx];
  if (!seg) return { allowed: false, reason: 'no-segment' };
  if (seg.kind === 'freeze') {
    return { allowed: false, reason: 'freeze-maps-many-columns', sourceTime: segmentContent(seg).offsetSec };
  }
  // A row with several segments can still pin this one segment; report every
  // segment that shares the edit id so the caller can show all references.
  const references = [];
  for (const r of rows) {
    for (const s of r.segments || []) {
      if (s.sourceEditId === seg.sourceEditId) references.push({ y: r.y, segmentId: s.id });
    }
  }
  return {
    allowed: true,
    reason: 'unique',
    y: row.y,
    segmentId: seg.id,
    sourceEditId: seg.sourceEditId,
    offsetSec: segmentContent(seg).offsetSec,
    spanSec: segmentContent(seg).spanSec,
    references,
    referenceCount: references.length,
  };
}

/**
 * Correspondence anomalies between rows and the source frames they resolve to:
 * stale rows, cross-shot brackets, out-of-range-black and unresolved segments.
 */
export function rowCorrespondence(rows, timeline, cfg = {}) {
  const anomalies = [];
  for (const row of rows) {
    if (row.stale) anomalies.push({ y: row.y, kind: 'stale' });
    const t0 = mapRowXToSourceTime(row, 0);
    const t1 = mapRowXToSourceTime(row, 1);
    const q0 = querySourceTime(t0, timeline, cfg);
    const q1 = querySourceTime(t1, timeline, cfg);
    if (q1.flags & FLAG.CROSS_BRACKET) anomalies.push({ y: row.y, kind: 'cross-bracket', at: 1 });
    if (q0.flags & FLAG.OOB_BLACK) anomalies.push({ y: row.y, kind: 'oob-black', at: 0 });
    if (q1.flags & FLAG.OOB_BLACK) anomalies.push({ y: row.y, kind: 'oob-black', at: 1 });
    for (const seg of row.segments || []) {
      if (!Number.isFinite(seg.offsetSec) || !Number.isFinite(seg.spanSec)) {
        anomalies.push({ y: row.y, kind: 'unresolved-segment', segmentId: seg.id });
      }
    }
  }
  return anomalies;
}

/** Build a full-height row map: one uniform row per output line. */
export function buildRowMap({ H, win, rows }) {
  const out = [];
  for (let y = 0; y < H; y++) {
    const src = rows && rows[y];
    out.push({ y, segments: normalizeSegments(src?.segments || [makeBaseSegment(win)], win) });
  }
  return out;
}

/**
 * Insert a freeze and a slow region into a row, splitting the base segment.
 * freezeRange / slowRange are [u0,u1] fractions of the row width.
 */
export function insertFreezeAndSlow(row, win, { freezeRange, slowRange, freezeSec, slowScale = 0.5 }) {
  const segs = row.segments || [makeBaseSegment(win)];
  // Only split a normal segment; keep the rest intact.
  const baseIdx = segs.findIndex((s) => s.kind === 'normal');
  if (baseIdx < 0) return row;
  const base = segs[baseIdx];
  const uToX = (u) => base.x0 + u * (base.x1 - base.x0);
  const content = segmentContent(base);
  const tAt = (x) => content.offsetSec + (base.x1 > base.x0 ? (x - base.x0) / (base.x1 - base.x0) : 0) * content.spanSec - content.spanSec / 2;

  const [fz0, fz1] = freezeRange.map(uToX);
  const [sl0, sl1] = slowRange.map(uToX);
  const frozenT = freezeSec != null ? freezeSec : tAt((fz0 + fz1) / 2);

  const parts = [];
  const pushNormal = (a, b) => {
    if (b - a > 1e-9) parts.push({ id: `n${a.toFixed(3)}`, x0: a, x1: b, offsetSec: tAt(a) + (tAt(b) - tAt(a)) / 2, spanSec: tAt(b) - tAt(a), phaseSec: 0, kind: 'normal', timeScale: 1, sourceEditId: base.sourceEditId });
  };
  const cuts = [...new Set([base.x0, fz0, fz1, sl0, sl1, base.x1])].sort((a, b) => a - b);
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i];
    const b = cuts[i + 1];
    const mid = (a + b) / 2;
    if (mid >= fz0 && mid <= fz1) {
      parts.push({ id: 'freeze', x0: a, x1: b, offsetSec: frozenT, spanSec: 0, phaseSec: 0, kind: 'freeze', timeScale: 1, freezeSec: frozenT, sourceEditId: 'freeze' });
    } else if (mid >= sl0 && mid <= sl1) {
      parts.push({ id: 'slow', x0: a, x1: b, offsetSec: tAt(a) + (tAt(b) - tAt(a)) / 2, spanSec: tAt(b) - tAt(a), phaseSec: 0, kind: 'slow', timeScale: slowScale, sourceEditId: 'slow' });
    } else {
      pushNormal(a, b);
    }
  }
  const rest = segs.filter((_, i) => i !== baseIdx);
  return { ...row, segments: normalizeSegments([...rest, ...parts], win) };
}

/**
 * Build a row-map-derived time map compatible with the field-derived time map
 * (same shape), so the renderer and diagnostics can consume either source.
 * VFR stays real-time: each x resolves a sourceSeconds then querySourceTime
 * picks frames from real PTS.
 */
export function timeMapsFromRowMap(rowMap, params, timeline) {
  return buildTimeMap(params, timeline, (x, y, W, H, T, win) => {
    const row = rowMap[Math.min(rowMap.length - 1, y)];
    const xf = W > 1 ? x / (W - 1) : 0;
    return mapRowXToSourceTime(row, xf);
  });
}
