// Shared kernel utilities — isomorphic (browser ESM + Node ESM), no DOM / Node deps.

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export const lerp = (a, b, t) => a + (b - a) * t;

export function smoothstep(t) {
  t = clamp(t, 0, 1);
  return t * t * (3 - 2 * t);
}

/** Largest index i such that arr[i] <= value (arr sorted ascending). -1 if none. */
export function lowerBoundIndex(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Smallest index i such that arr[i] >= value (arr sorted ascending). arr.length if none. */
export function upperBoundIndex(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Deterministic seeded PRNG (mulberry32), used by calibration / tests. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function formatSeconds(t, digits = 3) {
  if (!Number.isFinite(t)) return String(t);
  return `${t.toFixed(digits)}s`;
}

/** Tiny deterministic FNV-1a hash of a number/string array-ish input. */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic key-sorted JSON, used for stable content hashing. */
export function stableStringify(value) {
  const seen = new WeakSet();
  const walk = (v) => {
    if (v && typeof v === 'object') {
      if (seen.has(v)) return '"[cycle]"';
      seen.add(v);
      if (Array.isArray(v)) return `[${v.map(walk).join(',')}]`;
      const keys = Object.keys(v).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${walk(v[k])}`).join(',')}}`;
    }
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
    return JSON.stringify(v ?? null);
  };
  return walk(value);
}

/** Short stable content hash (hex) for mapping identities. */
export function contentHash(value) {
  return (fnv1a(stableStringify(value)) >>> 0).toString(16).padStart(8, '0');
}
