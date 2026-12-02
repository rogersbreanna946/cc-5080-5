// Spacetime Slice Animator — browser editor.
// The preview path calls the SAME isomorphic kernel as the Node audit/export:
// renderOutputFrame -> computeTimeMap is the single time-map source for pixels,
// the diagnostic heatmap, the cursor probe and the t(x) chart. Nothing here is
// a static distortion overlay.
import {
  Timeline,
  renderOutputFrame,
  resolvePixelTime,
  colorizeTimeMap,
  defaultField,
  LiveClock,
  estimateRequiredMaxT,
  KERNEL_VERSION,
  FLAG,
  makeBaseSegment,
  normalizeSegments,
  buildRowMap,
  insertFreezeAndSlow,
  editSourceContent,
  moveInstance,
  inferSourceEditPoint,
  rowCorrespondence,
  sourceEditIdentity,
  rowMapIdentity,
  mapRowXToSourceTime,
  segmentAtX,
  querySourceTime,
  FrameReadScheduler,
  runScheduledRead,
  planFrame,
} from '/kernel/index.js';
import { FrameStore } from '/framestore.js';
import { serializeRowMap, paintRowMapCanvas } from '/rowmap-editor.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const POLICY_HINTS = {
  raw: '直接取样：时间邻域若跨越切点会做时间加权混合，跨镜头对象可能被拼接到同一像素（诊断中以红/紫标记）。',
  clamp: '边界钳位：切点 ±带宽 内的请求时刻全部塌缩到切点帧，形成冻结缝条带；跨镜头邻域一律门控到较近边缘帧。',
  monotone: '单调过渡：带宽内用奇 smoothstep 把 tRaw 单调重映射到切点附近，时间不回退、不反转，且不跨镜头混合。',
};

const state = {
  sources: [],
  sourceId: null,
  manifest: null,
  sourceMeta: null,
  timeline: null,
  store: null,
  field: defaultField(),
  shotPolicy: 'clamp',
  bandSec: 0.18,
  recon: 'linear',
  oob: 'clamp',
  budgetMB: 384,
  resChoice: 'source',
  customW: null,
  outWidth: 640,
  outHeight: 360,
  T: 0,
  renderT: 0,
  lastRenderedT: -1,
  playing: false,
  live: false,
  liveClock: null,
  view: 'slice',
  cursor: { x: 320, y: 180 },
  currentResult: null,
  dirty: false,
  thumbToken: 0,
  lastTs: 0,
  mapping: 'field',
  rowMap: null,
  selectedRow: 0,
  editingSegment: null,
  scheduler: new FrameReadScheduler(),
};

let diagBuffer = null;
let thumbOff = null;
let toastTimer = 0;

// ------------------------------------------------------------------ feedback
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (kind ? ` ${kind}` : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}

function setKernelStatus(kind, text) {
  const el = $('kernelStatus');
  el.className = 'kernel-status' + (kind === 'busy' ? ' busy' : kind === 'error' ? ' error' : '');
  el.replaceChildren();
  const led = document.createElement('span');
  led.className = 'led';
  const txt = document.createElement('span');
  txt.textContent = text;
  el.append(led, txt);
}

function showKernelError(err) {
  const box = $('kernelError');
  const msg = err?.message || String(err);
  const stack = err?.stack ? String(err.stack).split('\n').slice(1, 8).join('\n') : '';
  box.textContent = `内核采样失败（错误已反馈到结果区）\n${msg}${stack ? `\n\n${stack}` : ''}`;
  box.hidden = false;
}

function clearKernelError() {
  $('kernelError').hidden = true;
}

// ------------------------------------------------------------------ paint field
const paintCanvas = $('fieldCanvas');
const pctx = paintCanvas.getContext('2d', { willReadFrequently: true });
const PAINT_W = paintCanvas.width;
const PAINT_H = paintCanvas.height;
const paint = { width: PAINT_W, height: PAINT_H, data: new Float32Array(PAINT_W * PAINT_H) };

function syncPaintFromCanvas() {
  const img = pctx.getImageData(0, 0, PAINT_W, PAINT_H).data;
  for (let i = 0; i < paint.data.length; i++) paint.data[i] = img[i * 4] / 255;
  state.field.paint = paint;
}

function paintPreset(kind) {
  pctx.clearRect(0, 0, PAINT_W, PAINT_H);
  if (kind === 'h' || kind === 'v') {
    const g = kind === 'h'
      ? pctx.createLinearGradient(0, 0, PAINT_W, 0)
      : pctx.createLinearGradient(0, 0, 0, PAINT_H);
    g.addColorStop(0, '#000');
    g.addColorStop(1, '#fff');
    pctx.fillStyle = g;
    pctx.fillRect(0, 0, PAINT_W, PAINT_H);
  } else if (kind === 'r') {
    const g = pctx.createRadialGradient(PAINT_W / 2, PAINT_H / 2, 0, PAINT_W / 2, PAINT_H / 2, Math.hypot(PAINT_W, PAINT_H) / 2);
    g.addColorStop(0, '#000');
    g.addColorStop(1, '#fff');
    pctx.fillStyle = g;
    pctx.fillRect(0, 0, PAINT_W, PAINT_H);
  } else if (kind === 'w') {
    const img = pctx.createImageData(PAINT_W, PAINT_H);
    for (let y = 0; y < PAINT_H; y++) {
      for (let x = 0; x < PAINT_W; x++) {
        const v = 0.5 + 0.5 * Math.sin(x * 0.075 + y * 0.05 + 1.2 * Math.sin(y * 0.06));
        const g = Math.round(Math.max(0, Math.min(1, v)) * 255);
        const o = (y * PAINT_W + x) * 4;
        img.data[o] = g; img.data[o + 1] = g; img.data[o + 2] = g; img.data[o + 3] = 255;
      }
    }
    pctx.putImageData(img, 0, 0);
  } else if (kind === 'clear') {
    pctx.fillStyle = '#808080';
    pctx.fillRect(0, 0, PAINT_W, PAINT_H);
  }
  syncPaintFromCanvas();
}

function paintPos(e) {
  const r = paintCanvas.getBoundingClientRect();
  return {
    x: ((e.clientX - r.left) / r.width) * PAINT_W,
    y: ((e.clientY - r.top) / r.height) * PAINT_H,
    cssX: e.clientX - r.left,
    cssY: e.clientY - r.top,
  };
}

function stampPaint(x, y) {
  const size = Number($('brushSize').value);
  const v = Number($('brushValue').value);
  const g = Math.round(v * 255);
  if ($('softBrush').checked) {
    const rad = Math.max(0.5, size / 2);
    const grad = pctx.createRadialGradient(x, y, 0, x, y, rad);
    grad.addColorStop(0, `rgba(${g},${g},${g},1)`);
    grad.addColorStop(1, `rgba(${g},${g},${g},0)`);
    pctx.fillStyle = grad;
    pctx.beginPath();
    pctx.arc(x, y, rad, 0, Math.PI * 2);
    pctx.fill();
  } else {
    pctx.fillStyle = `rgb(${g},${g},${g})`;
    pctx.beginPath();
    pctx.arc(x, y, Math.max(0.5, size / 2), 0, Math.PI * 2);
    pctx.fill();
  }
}

let painting = false;
let lastStamp = null;

paintCanvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  try { paintCanvas.setPointerCapture(e.pointerId); } catch { /* */ }
  painting = true;
  selectFieldType('custom');
  const p = paintPos(e);
  stampPaint(p.x, p.y);
  lastStamp = { x: p.x, y: p.y };
  syncPaintFromCanvas();
  state.dirty = true;
});

paintCanvas.addEventListener('pointermove', (e) => {
  updateBrushCursor(e);
  if (!painting) return;
  const p = paintPos(e);
  if (lastStamp) {
    const dx = p.x - lastStamp.x;
    const dy = p.y - lastStamp.y;
    const dist = Math.hypot(dx, dy);
    const step = Math.max(2, Number($('brushSize').value) / 6);
    const n = Math.max(1, Math.floor(dist / step));
    for (let i = 1; i <= n; i++) stampPaint(lastStamp.x + (dx * i) / n, lastStamp.y + (dy * i) / n);
  } else {
    stampPaint(p.x, p.y);
  }
  lastStamp = { x: p.x, y: p.y };
  syncPaintFromCanvas();
  state.dirty = true;
});

function endPaint() { painting = false; lastStamp = null; }
paintCanvas.addEventListener('pointerup', endPaint);
paintCanvas.addEventListener('pointercancel', endPaint);
paintCanvas.addEventListener('pointerleave', () => { if (!painting) $('brushCursor').style.display = 'none'; });

function updateBrushCursor(e) {
  const cur = $('brushCursor');
  const r = paintCanvas.getBoundingClientRect();
  cur.style.display = 'block';
  cur.style.left = `${e.clientX - r.left}px`;
  cur.style.top = `${e.clientY - r.top}px`;
  const sizeCss = Number($('brushSize').value) * (r.width / PAINT_W);
  cur.style.width = `${sizeCss}px`;
  cur.style.height = `${sizeCss}px`;
}

document.querySelectorAll('.paint-presets [data-paint]').forEach((btn) => {
  btn.addEventListener('click', () => {
    paintPreset(btn.dataset.paint);
    selectFieldType('custom');
    state.dirty = true;
    toast(`手绘场预设：${btn.textContent.trim()}`, 'ok');
  });
});

// ------------------------------------------------------------------ params
function collectParams(T) {
  const ws = Number($('winStart').value);
  const we = Number($('winEnd').value);
  if (!Number.isFinite(ws) || !Number.isFinite(we) || we <= ws) {
    throw new Error('时间窗口无效：t1 必须是大于 t0 的数字（请求区间不会被偷偷裁剪）');
  }
  const dur = Number($('durationInput').value) || 6;
  return {
    outWidth: state.outWidth,
    outHeight: state.outHeight,
    outputTime: T,
    outFps: Number($('fpsSelect').value) || 30,
    outDuration: dur,
    field: state.field,
    timeWindow: { start: ws, end: we },
    shotPolicy: state.shotPolicy,
    bandSec: state.bandSec,
    recon: state.recon,
    oob: state.oob,
    tileSize: 96,
    mapping: state.mapping,
    rowMap: state.mapping === 'rows' && state.rowMap ? serializeRowMap(state.rowMap).rows : null,
  };
}

function computeOutputSize() {
  const m = state.manifest;
  const sw = m?.width || 640;
  const sh = m?.height || 360;
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  switch (state.resChoice) {
    case 'source': return { W: sw, H: sh };
    case 'custom': {
      const w = state.customW || sw;
      return { W: even(w), H: even((w / sw) * sh) };
    }
    default: {
      const s = Number(state.resChoice) || 1;
      return { W: even(sw * s), H: even(sh * s) };
    }
  }
}

function applyOutputSize() {
  const { W, H } = computeOutputSize();
  state.outWidth = W;
  state.outHeight = H;
  $('stage').style.aspectRatio = `${W} / ${H}`;
  state.cursor = {
    x: Math.min(state.cursor?.x ?? W >> 1, W - 1),
    y: Math.min(state.cursor?.y ?? H >> 1, H - 1),
  };
  state.rowMap = null;
  if (state.mapping === 'rows') ensureRowMap();
  state.dirty = true;
}

function updateResOptions(m) {
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  const set = (value, label) => {
    const o = $('resSelect').querySelector(`option[value="${value}"]`);
    if (o) o.textContent = label;
  };
  set('source', `与源一致（${m.width}×${m.height}）`);
  set('0.5', `预览 0.5×（${even(m.width * 0.5)}×${even(m.height * 0.5)}）`);
  set('0.75', `预览 0.75×（${even(m.width * 0.75)}×${even(m.height * 0.75)}）`);
  set('1', `1×（${even(m.width)}×${even(m.height)}）`);
}

// ------------------------------------------------------------------ source I/O
function makeBrowserLoader(sourceId) {
  return async (i) => {
    const resp = await fetch(`/api/frame/${encodeURIComponent(sourceId)}/${i}`);
    if (!resp.ok) throw new Error(`源帧 #${i} 加载失败（HTTP ${resp.status}）`);
    const blob = await resp.blob();
    const bmp = await createImageBitmap(blob);
    const w = bmp.width;
    const h = bmp.height;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(bmp, 0, 0);
    const idata = cx.getImageData(0, 0, w, h);
    bmp.close?.();
    return { width: w, height: h, data: new Uint8ClampedArray(idata.data) };
  };
}

function drawSourceInfo(m, tl) {
  const el = $('sourceInfo');
  el.replaceChildren();
  const big = document.createElement('span');
  big.className = 'big';
  big.textContent = state.sourceMeta?.name || state.sourceId;
  el.appendChild(big);
  const badges = document.createElement('div');
  badges.className = 'badge-row';
  const rows = [
    [`${m.width}×${m.height}`, ''],
    [`${tl.n} 帧`, ''],
    [`${tl.pts[tl.n - 1].toFixed(2)}s`, ''],
    tl.vfr ? ['VFR 变帧率', 'vfr'] : [`恒定 ${tl.fpsNominal || 30} fps`, ''],
    [`${tl.shots.length} 镜头`, ''],
  ];
  for (const [txt, cls] of rows) {
    const b = document.createElement('span');
    b.className = `badge ${cls}`.trim();
    b.textContent = txt;
    badges.appendChild(b);
  }
  el.appendChild(badges);
}

function drawShots(tl) {
  const list = $('shotsList');
  list.replaceChildren();
  for (const s of tl.shots) {
    const d = document.createElement('div');
    d.className = 'shot-item';
    const head = document.createElement('div');
    head.className = 'shot-head';
    const name = document.createElement('span');
    name.textContent = s.name;
    const range = document.createElement('span');
    range.textContent = `#${s.first}–${s.last}`;
    head.append(name, range);
    const meta = document.createElement('div');
    meta.className = 'shot-meta';
    meta.textContent = `PTS ${s.t0.toFixed(3)} – ${s.t1.toFixed(3)} s · ${s.last - s.first + 1} 帧`;
    d.append(head, meta);
    list.appendChild(d);
  }
  for (const c of tl.cuts) {
    const d = document.createElement('div');
    d.className = 'cut-item';
    d.textContent = `切点 ${c.time.toFixed(4)}s：${tl.shots[c.shotA]?.id ?? '?'} → ${tl.shots[c.shotB]?.id ?? '?'}（新镜头首帧 #${c.frameB}）`;
    list.appendChild(d);
  }
  if (!tl.cuts.length) {
    const d = document.createElement('div');
    d.className = 'cut-item';
    d.style.borderLeftColor = 'var(--accent)';
    d.style.color = 'var(--text-faint)';
    d.textContent = '单一镜头（无切点）';
    list.appendChild(d);
  }
}

async function loadSource(id) {
  if (!id) return;
  setKernelStatus('busy', '加载源时间线与 PTS…');
  clearKernelError();
  try {
    const resp = await fetch(`/api/source/${encodeURIComponent(id)}/manifest`);
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${resp.status}`);
    }
    const payload = await resp.json();
    state.sourceId = id;
    state.manifest = payload.manifest;
    state.sourceMeta = payload.source;
    state.timeline = new Timeline(payload.manifest);
    const tl = state.timeline;

    $('winStart').value = tl.pts[0].toFixed(3);
    $('winEnd').value = tl.pts[tl.n - 1].toFixed(3);
    $('winRangeInfo').textContent =
      `源时间范围 ${tl.pts[0].toFixed(3)} – ${tl.pts[tl.n - 1].toFixed(3)} s · ${tl.n} 帧 · ` +
      `${tl.vfr ? 'VFR：按呈现时间二分找邻域' : `恒定 ${tl.fpsNominal || 30} fps`} · ${tl.shots.length} 镜头 / ${tl.cuts.length} 切点`;

    updateResOptions(payload.manifest);
    state.resChoice = 'source';
    state.customW = null;
    $('resSelect').value = 'source';
    applyOutputSize();

    state.store = new FrameStore(tl, makeBrowserLoader(id), { maxBytes: state.budgetMB * 1048576 });
    state.currentResult = null;
    state.renderT = 0;
    state.lastRenderedT = -1;
    state.T = 0;
    $('timeScrub').max = String(Number($('durationInput').value) || 6);
    updateScrubUI();
    state.liveClock = new LiveClock({
      sourceDuration: tl.pts[tl.n - 1] - tl.pts[0],
      sourceLatency: Number($('latencyRange').value) || 0,
    });
    $('liveBadge').hidden = true;

    drawSourceInfo(payload.manifest, tl);
    drawShots(tl);
    drawChart();
    $('sourceThumb').getContext('2d').clearRect(0, 0, 224, 126);
    $('sourceThumbCap').textContent = '移动光标查看对应源帧';
    updateCacheStats(null);

    setKernelStatus('ok', `内核 v${KERNEL_VERSION} · 源 ${payload.manifest.width}×${payload.manifest.height} · ${tl.n} 帧 PTS`);
    state.dirty = true;
  } catch (err) {
    console.error('[source]', err);
    showKernelError(err);
    setKernelStatus('error', '源加载失败 — 见结果区');
    toast(`源加载失败：${err.message}`, 'error');
  }
}

async function refreshSourceList(selectId) {
  const data = await fetch('/api/sources').then((r) => {
    if (!r.ok) throw new Error(`源列表 HTTP ${r.status}`);
    return r.json();
  });
  state.sources = data.sources || [];
  const sel = $('sourceSelect');
  sel.replaceChildren();
  for (const s of state.sources) {
    const o = document.createElement('option');
    o.value = s.id;
    o.textContent = `${s.name}（${s.frames ?? '?'} 帧）`;
    sel.appendChild(o);
  }
  const want = selectId && state.sources.some((s) => s.id === selectId)
    ? selectId
    : state.sources.some((s) => s.id === 'calibration')
      ? 'calibration'
      : state.sources[0]?.id;
  if (want) {
    sel.value = want;
    await loadSource(want);
  }
}

// ------------------------------------------------------------------ render loop
function paintResult(r, params) {
  const W = params.outWidth;
  const H = params.outHeight;
  const sc = $('sliceCanvas');
  const dc = $('diagCanvas');
  if (sc.width !== W || sc.height !== H) {
    sc.width = W;
    sc.height = H;
    dc.width = W;
    dc.height = H;
    $('stage').style.aspectRatio = `${W} / ${H}`;
  }
  sc.getContext('2d').putImageData(new ImageData(r.image.data, W, H), 0, 0);

  if (!diagBuffer || diagBuffer.length !== W * H * 4) diagBuffer = new Uint8ClampedArray(W * H * 4);
  colorizeTimeMap(r.timeMap, r.stats.minT, r.stats.maxT, diagBuffer);
  dc.getContext('2d').putImageData(new ImageData(diagBuffer, W, H), 0, 0);
  applyView();

  const flagged = Object.values(r.stats.flagCounts || {}).reduce((a, b) => a + b, 0);
  $('resultMeta').textContent =
    `${W}×${H} · T=${params.outputTime.toFixed(3)}s · t∈[${r.stats.minT.toFixed(3)}, ${r.stats.maxT.toFixed(3)}]s · 标记像素 ${flagged}`;
}

async function renderCurrent() {
  const T = state.T;
  let params;
  try {
    params = collectParams(T);
  } catch (err) {
    showKernelError(err);
    setKernelStatus('error', '参数无效 — 见结果区');
    return;
  }
  // Advance the read generation for this mapping version so any late-returning
  // read from a previous mapping is dropped instead of corrupting the preview.
  // The plan (pure) fixes the mapping identity and the source frames this frame
  // needs; the scheduler (async) owns the actual read and decides commit/drop.
  const plan = state.mapping === 'rows' && state.rowMap
    ? planFrame(state.rowMap, params, state.timeline)
    : null;
  const identity = plan ? plan.identity : null;
  state.scheduler.advance(identity);
  const generation = state.scheduler.generation;
  setKernelStatus('busy', `内核逐像素采样 ${params.outWidth}×${params.outHeight} · T=${T.toFixed(2)}s`);
  const t0 = performance.now();
  try {
    let r;
    if (plan) {
      // Offline read scheduler: pre-warm the plan's union range, tag the task
      // with the mapping identity, and only commit if this generation is live.
      const outcome = await runScheduledRead(state.scheduler, {
        range: plan.unionRange,
        meta: { outputTime: T },
        run: () => renderOutputFrame(params, state.timeline, state.store, {}, plan),
      });
      if (!outcome.committed) return; // superseded by a newer mapping
      r = outcome.value;
    } else {
      r = await renderOutputFrame(params, state.timeline, state.store);
      if (generation !== state.scheduler.generation) return; // a newer mapping superseded this render
    }
    state.currentResult = r;
    state.renderT = T;
    state.lastRenderedT = T;
    paintResult(r, params);
    updateProbe();
    updateCacheStats(r.cacheStats);
    updateRowMapPanel();
    clearKernelError();
    const ms = Math.round(performance.now() - t0);
    setKernelStatus(
      'ok',
      `内核 v${KERNEL_VERSION} · ${r.image.width}×${r.image.height} · ${ms}ms/帧 · t ${r.stats.minT.toFixed(2)}–${r.stats.maxT.toFixed(2)}s`
        + (r.mappingIdentity ? ` · map ${r.mappingIdentity}` : ''),
    );
  } catch (err) {
    console.error('[slice] render failed', err);
    showKernelError(err);
    setKernelStatus('error', '采样失败 — 错误已反馈到结果区');
    toast(`切片渲染失败：${err.message}`, 'error');
  }
}

function startRenderWorker() {
  (async () => {
    for (;;) {
      if (!state.dirty) {
        await sleep(25);
        continue;
      }
      state.dirty = false;
      if (!state.timeline || !state.store) continue;
      await renderCurrent();
    }
  })();
}

// ------------------------------------------------------------------ playback / live
function setPlaying(p) {
  state.playing = p;
  $('playBtn').textContent = p ? '❚❚' : '▶';
  state.lastTs = 0;
}

function updateScrubUI() {
  const dur = Number($('durationInput').value) || 6;
  $('timeScrub').value = String(Math.min(state.T, dur));
  $('timeReadout').textContent = `${state.T.toFixed(2)} / ${dur.toFixed(2)} s`;
}

function handleDurationWrap() {
  const dur = Number($('durationInput').value) || 6;
  if (state.T >= dur) {
    if ($('loopChk').checked) {
      state.T = state.T % dur;
    } else {
      state.T = dur;
      setPlaying(false);
    }
  }
}

function frameTick(now) {
  requestAnimationFrame(frameTick);
  if (!state.playing || !state.timeline) {
    state.lastTs = now;
    return;
  }
  if (!state.lastTs) state.lastTs = now;
  let dt = (now - state.lastTs) / 1000;
  state.lastTs = now;
  dt = Math.min(dt, 0.1);
  try {
    if (state.live) {
      if (!state.liveClock) {
        const tl = state.timeline;
        state.liveClock = new LiveClock({
          sourceDuration: tl.pts[tl.n - 1] - tl.pts[0],
          sourceLatency: Number($('latencyRange').value) || 0,
        });
      }
      const decision = state.liveClock.advance(dt, now, (T) => {
        const p = collectParams(T);
        return estimateRequiredMaxT(p, state.timeline, T);
      });
      const badge = $('liveBadge');
      if (decision.held) {
        badge.hidden = false;
        badge.replaceChildren();
        const dot = document.createElement('span');
        dot.className = 'dot';
        badge.append(
          dot,
          document.createTextNode(
            `实时等待未来源 · 必要延迟 ${(decision.delayMs / 1000).toFixed(2)}s · 可读 ${decision.horizon.toFixed(2)}s / 需求 ${decision.requiredMax.toFixed(2)}s`,
          ),
        );
        state.T = decision.outputT;
        updateScrubUI();
        if (Math.abs(state.T - state.lastRenderedT) > 1e-6) state.dirty = true;
      } else {
        badge.hidden = true;
        state.T = decision.outputT;
        handleDurationWrap();
        updateScrubUI();
        state.dirty = true;
      }
    } else {
      state.T += dt;
      handleDurationWrap();
      updateScrubUI();
      state.dirty = true;
    }
  } catch (err) {
    console.error('[playback]', err);
    setPlaying(false);
    showKernelError(err);
  }
}

// ------------------------------------------------------------------ cursor probe / chart / thumb
const stage = $('stage');

stage.addEventListener('pointermove', (e) => {
  if (!state.outWidth) return;
  const rect = stage.getBoundingClientRect();
  const x = Math.max(0, Math.min(state.outWidth - 1, Math.floor(((e.clientX - rect.left) / rect.width) * state.outWidth)));
  const y = Math.max(0, Math.min(state.outHeight - 1, Math.floor(((e.clientY - rect.top) / rect.height) * state.outHeight)));
  state.cursor = { x, y };
  if (state.mapping === 'rows') {
    state.selectedRow = y;
    const row = state.rowMap?.[Math.min(state.rowMap.length - 1, y)];
    if (row) {
      const idx = segmentAtX(row, state.outWidth > 1 ? x / (state.outWidth - 1) : 0);
      state.editingSegment = row.segments[idx]?.id ?? null;
    }
    updateRowMapPanel();
  }
  const tag = $('cursorTag');
  tag.hidden = false;
  tag.style.left = `${e.clientX - rect.left}px`;
  tag.style.top = `${e.clientY - rect.top}px`;
  const t = state.currentResult ? state.currentResult.timeMap[y * state.outWidth + x] : null;
  tag.textContent = `x=${x} y=${y}${t != null ? ` · t=${t.toFixed(3)}s` : ''}`;
  updateProbe();
});

stage.addEventListener('pointerleave', () => {
  $('cursorTag').hidden = true;
});

function flagChips(flags) {
  const chips = [];
  if (flags & FLAG.OOB_CLAMP) chips.push(['越界 → 钳位边缘', 'on-oob']);
  if (flags & FLAG.OOB_BLACK) chips.push(['越界 → 黑屏', 'on-oob']);
  if (flags & FLAG.OOB_LOOP) chips.push(['越界 → 时间循环', 'on-oob']);
  if (flags & FLAG.CROSS_BRACKET) chips.push(['时间邻域跨镜头', 'on-cross']);
  if (flags & FLAG.CUT_CLAMP) chips.push(['切点钳位缝', 'on-cut']);
  if (flags & FLAG.CUT_MONOTONE) chips.push(['切点单调过渡', 'on-cut']);
  if (flags & FLAG.CROSS_GATED) chips.push(['跨镜混合已门控', 'on-cross']);
  return chips.length ? chips : [['无边界标记', '']];
}

async function updateThumb(pr) {
  const token = ++state.thumbToken;
  const fi = pr.primaryFrame;
  try {
    if (state.store && !state.store.peekFrame(fi)) {
      await state.store.ensureIndices(fi, fi, { pin: false });
    }
    const frame = state.store?.peekFrame(fi);
    if (token !== state.thumbToken || !frame) return;
    const cv = $('sourceThumb');
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    const scale = Math.min(cv.width / frame.width, cv.height / frame.height);
    const dw = frame.width * scale;
    const dh = frame.height * scale;
    const dx = (cv.width - dw) / 2;
    const dy = (cv.height - dh) / 2;
    if (!thumbOff || thumbOff.width !== frame.width || thumbOff.height !== frame.height) {
      thumbOff = document.createElement('canvas');
      thumbOff.width = frame.width;
      thumbOff.height = frame.height;
    }
    thumbOff.getContext('2d').putImageData(new ImageData(frame.data, frame.width, frame.height), 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(thumbOff, dx, dy, dw, dh);

    const sx = state.cursor.x * (state.timeline.width / state.outWidth);
    const sy = state.cursor.y * (state.timeline.height / state.outHeight);
    const cxp = dx + (sx / frame.width) * dw;
    const cyp = dy + (sy / frame.height) * dh;
    ctx.strokeStyle = 'rgba(0,0,0,.75)';
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.moveTo(cxp - 10, cyp); ctx.lineTo(cxp + 10, cyp);
    ctx.moveTo(cxp, cyp - 10); ctx.lineTo(cxp, cyp + 10);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(34,211,238,.95)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(cxp - 9, cyp); ctx.lineTo(cxp + 9, cyp);
    ctx.moveTo(cxp, cyp - 9); ctx.lineTo(cxp, cyp + 9);
    ctx.stroke();

    $('sourceThumbCap').textContent =
      `源帧 #${fi} · PTS ${state.timeline.pts[fi].toFixed(3)}s · ${pr.shot} · 采样点 (${sx.toFixed(0)}, ${sy.toFixed(0)})`;
  } catch (err) {
    console.warn('[thumb]', err);
  }
}

function updateProbe() {
  const c = state.cursor;
  if (!c || !state.timeline) return;
  let params;
  try {
    params = collectParams(state.renderT || state.T);
  } catch {
    return;
  }
  let r;
  try {
    if (params.mapping === 'rows' && state.rowMap) {
      // Same row-map resolution the renderer uses; derive the frame from real PTS.
      const row = state.rowMap[Math.min(state.rowMap.length - 1, c.y)];
      const tRaw = mapRowXToSourceTime(row, state.outWidth > 1 ? c.x / (state.outWidth - 1) : 0);
      const q = querySourceTime(tRaw, state.timeline, {
        shotPolicy: params.shotPolicy, bandSec: params.bandSec, oob: params.oob,
      });
      r = { x: c.x, y: c.y, T: params.outputTime, v: null, ...q };
    } else {
      r = resolvePixelTime({
        field: params.field,
        x: c.x, y: c.y, W: state.outWidth, H: state.outHeight,
        T: params.outputTime,
        timeWindow: params.timeWindow,
        timeline: state.timeline,
        shotPolicy: params.shotPolicy,
        bandSec: params.bandSec,
        oob: params.oob,
      });
    }
  } catch (err) {
    console.warn('[probe]', err);
    return;
  }
  $('ciXY').textContent = `${c.x}, ${c.y}`;
  $('ciV').textContent = r.v == null ? '逐行映射' : r.v.toFixed(4);
  $('ciTRaw').textContent = `${r.tRaw.toFixed(4)} s`;
  $('ciTUsed').textContent = `${r.tUsed.toFixed(4)} s`;
  const shot = state.timeline.shots[r.shotIndex];
  $('ciShot').textContent = `${r.shot || '—'} · 帧 #${r.primaryFrame}${shot ? `（${shot.name}）` : ''}`;
  const nb = r.neighborhood;
  if (r.gated) {
    $('ciRecon').textContent = `跨镜门控 → 较近边缘帧 #${r.primaryFrame}`;
  } else if (params.recon === 'nearest' || nb.exact >= 0 || nb.i0 === nb.i1) {
    $('ciRecon').textContent = `最近 PTS 帧 #${r.primaryFrame}（t=${state.timeline.pts[r.primaryFrame].toFixed(3)}s）`;
  } else {
    $('ciRecon').textContent = `时间加权混合 #${nb.i0}/#${nb.i1}，w=${nb.w.toFixed(3)}（VFR 按 PTS）`;
  }
  const flags = $('ciFlags');
  flags.replaceChildren();
  for (const [txt, cls] of flagChips(r.flags)) {
    const s = document.createElement('span');
    s.className = `flag-chip ${cls}`.trim();
    s.textContent = txt;
    flags.appendChild(s);
  }
  updateThumb(r);
  drawChart();
}

function drawChart() {
  const cv = $('timeChart');
  const ctx = cv.getContext('2d');
  const W = cv.width;
  const H = cv.height;
  ctx.fillStyle = '#0a0d15';
  ctx.fillRect(0, 0, W, H);
  const r = state.currentResult;
  const tl = state.timeline;
  if (!r || !tl) {
    ctx.fillStyle = '#6b7896';
    ctx.font = '12px sans-serif';
    ctx.fillText('加载素材后，这里绘制光标所在行每列的内核解析时间曲线', 16, H / 2);
    return;
  }
  const outW = state.outWidth;
  const outH = state.outHeight;
  const yRow = Math.max(0, Math.min(outH - 1, state.cursor?.y ?? outH >> 1));
  const padL = 50;
  const padR = 14;
  const padT = 16;
  const padB = 24;
  const pw = W - padL - padR;
  const ph = H - padT - padB;
  const tMin = tl.pts[0];
  const tMax = tl.pts[tl.n - 1];
  const span = tMax - tMin || 1;
  const yOf = (t) => padT + ph * (1 - (Math.max(tMin, Math.min(tMax, t)) - tMin) / span);
  const xOf = (x) => padL + (outW <= 1 ? 0 : (x / (outW - 1)) * pw);

  ctx.font = '10px "DejaVu Sans Mono", monospace';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const t = tMin + (span * i) / 4;
    const y = yOf(t);
    ctx.strokeStyle = 'rgba(255,255,255,.07)';
    ctx.beginPath();
    ctx.moveTo(padL, y + 0.5);
    ctx.lineTo(W - padR, y + 0.5);
    ctx.stroke();
    ctx.fillStyle = '#6b7896';
    ctx.fillText(`${t.toFixed(1)}s`, 6, y + 3);
  }

  for (const c of tl.cuts) {
    const y = yOf(c.time);
    ctx.strokeStyle = 'rgba(251,191,36,.85)';
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(W - padR, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#fbbf24';
    ctx.fillText(`切点 ${c.time.toFixed(2)}s`, padL + 5, y - 4);
  }

  let params = null;
  try { params = collectParams(state.renderT || state.T); } catch { /* */ }
  if (params) {
    ctx.strokeStyle = 'rgba(154,167,194,.5)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    let started = false;
    for (let x = 0; x < outW; x += 2) {
      const rr = resolvePixelTime({
        field: params.field, x, y: yRow, W: outW, H: outH,
        T: params.outputTime, timeWindow: params.timeWindow, timeline: tl,
        shotPolicy: params.shotPolicy, bandSec: params.bandSec, oob: params.oob,
      });
      const px = xOf(x);
      const py = yOf(rr.tRaw);
      if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  for (let x = 0; x < outW; x++) {
    const t = r.timeMap[yRow * outW + x];
    const px = xOf(x);
    const py = yOf(t);
    if (x === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.stroke();

  if (state.cursor) {
    const cx = xOf(state.cursor.x);
    const t = r.timeMap[state.cursor.y * outW + state.cursor.x];
    const cy = yOf(t);
    ctx.strokeStyle = 'rgba(255,255,255,.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, padT);
    ctx.lineTo(cx, padT + ph);
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(cx, cy, 3.4, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = '#6b7896';
  ctx.fillText(`行 y=${yRow} · 列 x →`, W - padR - 92, H - 7);
  ctx.fillStyle = '#22d3ee';
  ctx.fillRect(padL + 4, H - 12, 10, 3);
  ctx.fillStyle = '#9aa7c2';
  ctx.fillText('tUsed', padL + 18, H - 8);
  ctx.fillStyle = 'rgba(154,167,194,.8)';
  ctx.fillRect(padL + 62, H - 12, 10, 3);
  ctx.fillStyle = '#9aa7c2';
  ctx.fillText('tRaw', padL + 76, H - 8);
}

// ------------------------------------------------------------------ row mapping
function winRange() {
  return {
    start: Number($('winStart').value) || 0,
    end: Number($('winEnd').value) || (state.timeline ? state.timeline.pts[state.timeline.n - 1] : 1),
  };
}

function ensureRowMap() {
  if (state.rowMap) return state.rowMap;
  if (!state.timeline) return null;
  const win = winRange();
  state.rowMap = buildRowMap({ H: state.outHeight, win });
  return state.rowMap;
}

function updateRowMapPanel() {
  const cv = $('rowMapCanvas');
  if (!cv) return;
  const statusEl = $('rowMapStatus');
  const anomalyEl = $('rowMapAnomalies');
  anomalyEl.replaceChildren();
  if (state.mapping !== 'rows' || !state.rowMap) {
    statusEl.textContent = '时间场模式：启用“逐行切片”后可插入静止帧与慢放区。';
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#0a0d15';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = '#6b7896';
    ctx.font = '12px sans-serif';
    ctx.fillText('逐行映射未启用（当前使用连续时间场）', 14, cv.height / 2);
    return;
  }
  const tl = state.timeline;
  const tMin = tl ? tl.pts[0] : 0;
  const tMax = tl ? tl.pts[tl.n - 1] : 1;
  paintRowMapCanvas(cv, state.rowMap, tMin, tMax);

  const win = winRange();
  const identity = rowMapIdentity(state.rowMap);
  const editIdentity = sourceEditIdentity(state.rowMap[Math.min(state.selectedRow, state.rowMap.length - 1)]);
  const anomalies = tl ? rowCorrespondence(state.rowMap, tl, {
    shotPolicy: state.shotPolicy, bandSec: state.bandSec, oob: state.oob,
  }) : [];
  statusEl.textContent =
    `逐行切片启用 · 映射身份 ${identity} · 选中行 ${state.selectedRow} 源编辑身份 ${editIdentity}`;
  for (const a of anomalies.slice(0, 8)) {
    const chip = document.createElement('span');
    chip.className = 'flag-chip on-cross';
    chip.textContent = `行 ${a.y} · ${a.kind}`;
    anomalyEl.appendChild(chip);
  }
  if (anomalies.length > 8) {
    const more = document.createElement('span');
    more.className = 'flag-chip';
    more.textContent = `+${anomalies.length - 8} 项`;
    anomalyEl.appendChild(more);
  }
  if (!anomalies.length) {
    const ok = document.createElement('span');
    ok.className = 'flag-chip';
    ok.textContent = '逐行映射与源帧对应正常';
    anomalyEl.appendChild(ok);
  }
}

function selectMapping(mode) {
  state.mapping = mode;
  document.querySelectorAll('#mappingSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mapping === mode));
  if (mode === 'rows') ensureRowMap();
  state.dirty = true;
  updateRowMapPanel();
}

function onInsertFreezeSlow() {
  if (!state.timeline) return;
  ensureRowMap();
  const win = winRange();
  const y = Math.max(0, Math.min(state.rowMap.length - 1, Number($('rowYInput').value) | 0));
  const freezeT = Number($('freezeTInput').value);
  const row = state.rowMap[y];
  // Insert a frozen strip on the left half and a 0.5x slow region on the right.
  const updated = insertFreezeAndSlow(row, win, {
    freezeRange: [0.3, 0.45],
    slowRange: [0.55, 0.85],
    freezeSec: Number.isFinite(freezeT) && freezeT !== 0 ? freezeT : (win.start + win.end) / 2,
    slowScale: 0.5,
  });
  state.rowMap[y] = updated;
  state.selectedRow = y;
  state.editingSegment = updated.segments.find((s) => s.kind === 'freeze')?.id || null;
  selectMapping('rows');
  toast(`行 ${y} 插入静止帧 + 慢放区`, 'ok');
}

function onEditSource() {
  if (state.mapping !== 'rows' || !state.rowMap) { toast('请先启用逐行切片', 'error'); return; }
  const y = Math.max(0, Math.min(state.rowMap.length - 1, Number($('rowYInput').value) | 0));
  const seg = state.rowMap[y].segments[Math.max(0, state.rowMap[y].segments.findIndex((s) => s.id === state.editingSegment))];
  if (!seg) { toast('该行没有可编辑片段', 'error'); return; }
  const before = rowMapIdentity(state.rowMap);
  // Edit the SHARED source content: offset every reference to this edit id.
  const win = winRange();
  state.rowMap = editSourceContent(state.rowMap, seg.sourceEditId, {
    offsetSec: (win.start + win.end) / 2 + 0.15,
    spanSec: Math.max(0.01, (win.end - win.start) * 0.75),
  });
  state.selectedRow = y;
  state.dirty = true;
  updateRowMapPanel();
  const refs = state.rowMap.reduce((n, r) => n + r.segments.filter((s) => s.sourceEditId === seg.sourceEditId).length, 0);
  toast(`编辑源内容 ${seg.sourceEditId} · 影响 ${refs} 处引用`, 'ok');
  void before;
}

function onMoveInstance() {
  if (state.mapping !== 'rows' || !state.rowMap) { toast('请先启用逐行切片', 'error'); return; }
  const y = Math.max(0, Math.min(state.rowMap.length - 1, Number($('rowYInput').value) | 0));
  const target = state.rowMap[y].segments.find((s) => s.id === state.editingSegment)
    || state.rowMap[y].segments[Math.min(1, state.rowMap[y].segments.length - 1)];
  if (!target) { toast('该行没有可移动片段', 'error'); return; }
  const nextPhase = (Number(target.phaseSec) || 0) + 0.2;
  state.rowMap = moveInstance(state.rowMap, y, target.id, nextPhase);
  state.selectedRow = y;
  state.dirty = true;
  updateRowMapPanel();
  toast(`仅移动行 ${y} 实例 ${target.id} 的播放时间 → phase ${nextPhase.toFixed(2)}s`, 'ok');
}

function onResetRows() {
  if (!state.timeline) return;
  state.rowMap = buildRowMap({ H: state.outHeight, win: winRange() });
  state.selectedRow = 0;
  state.editingSegment = null;
  state.dirty = true;
  updateRowMapPanel();
  toast('逐行映射已重置', 'ok');
}

function updateCacheStats(s) {
  const el = $('cacheStats');
  if (!s) {
    el.textContent = 'cache: 渲染后显示 LRU / 预算统计';
    return;
  }
  el.textContent =
    `resident ${s.residentFrames}/${state.timeline?.n ?? '?'} 帧 · ${s.residentMB} MB / ${s.budgetMB} MB\n` +
    `loads ${s.loads} · hits ${s.cacheHits} · evictions ${s.evictions} · peak ${s.peakMB} MB\n` +
    `pinned ${s.pinnedFrames} · budget overruns ${s.budgetOverruns}`;
}

function applyView() {
  const v = state.view;
  $('diagCanvas').hidden = v === 'slice';
  $('diagCanvas').style.opacity = v === 'overlay' ? '0.55' : '1';
  $('sliceCanvas').style.visibility = v === 'diag' ? 'hidden' : 'visible';
  document.querySelectorAll('#viewTabs .tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === v);
  });
}

// ------------------------------------------------------------------ jobs
async function pollJob(jobId, onTick, intervalMs = 900) {
  for (;;) {
    await sleep(intervalMs);
    const r = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
    if (!r.ok) throw new Error(`任务状态查询失败 HTTP ${r.status}`);
    const job = await r.json();
    onTick?.(job);
    if (job.status === 'done' || job.status === 'error') return job;
  }
}

function renderVerifyResult(res) {
  const el = $('verifySummary');
  el.replaceChildren();
  if (!res) return;
  const pill = document.createElement('div');
  pill.className = `verify-pill ${res.failed ? 'bad' : 'ok'}`;
  pill.textContent = `${res.passed}/${res.total} 项通过${res.failed ? ` · ${res.failed} 项失败` : ''}`;
  el.appendChild(pill);
  for (const c of res.checks || []) {
    const row = document.createElement('div');
    row.className = `verify-check${c.ok ? '' : ' fail'}`;
    row.title = c.detail || c.error || '';
    const mk = document.createElement('span');
    mk.className = 'mk';
    mk.textContent = c.ok ? '✓' : '✗';
    const name = document.createElement('span');
    name.textContent = c.name + (c.ok ? '' : ` — ${c.error || c.detail || '失败'}`);
    row.append(mk, name);
    el.appendChild(row);
  }
}

function renderJobResult(job) {
  const res = job.result || {};
  const box = $('jobResult');
  box.replaceChildren();
  const addLink = (href, label, ext) => {
    const a = document.createElement('a');
    a.className = 'job-link';
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    const sp = document.createElement('span');
    sp.textContent = label;
    const ex = document.createElement('span');
    ex.className = 'ext';
    ex.textContent = ext || '打开 ↗';
    a.append(sp, ex);
    box.appendChild(a);
  };
  for (const [name, url] of Object.entries(res.urls || {})) addLink(url, name);
  toast(`导出完成：${res.frameCount ?? ''} 帧，参数与审计可复算`, 'ok');
}

// ------------------------------------------------------------------ UI wiring
function bindRange(id, valId, format, apply) {
  const el = $(id);
  const lab = valId ? $(valId) : null;
  const update = () => {
    const v = Number(el.value);
    if (lab) lab.textContent = format ? format(v) : String(v);
    apply(v);
  };
  el.addEventListener('input', update);
  update();
}

function updateMotionRows() {
  const mode = state.field.motion.mode;
  $('speedRow').hidden = mode !== 'linear';
  $('ampRow').hidden = mode === 'none' || mode === 'linear';
  $('freqRow').hidden = mode === 'none' || mode === 'linear';
  $('phaseRow').hidden = mode === 'none' || mode === 'linear';
}

function selectFieldType(type) {
  state.field.type = type;
  document.querySelectorAll('#fieldTypeSeg .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.type === type);
  });
  $('ctlHorizontal').hidden = type !== 'horizontal';
  $('ctlRadial').hidden = type !== 'radial';
  $('paintCtl').hidden = type !== 'custom';
  state.dirty = true;
}

function bindUI() {
  document.querySelectorAll('#fieldTypeSeg .seg-btn').forEach((b) => {
    b.addEventListener('click', () => selectFieldType(b.dataset.type));
  });

  bindRange('angleRange', 'angleVal', (v) => `${v}°`, (v) => { state.field.angleDeg = v; });
  $('invertChk').addEventListener('change', (e) => { state.field.invert = e.target.checked; state.dirty = true; });
  bindRange('cxRange', 'cxVal', (v) => v.toFixed(2), (v) => { state.field.centerX = v; });
  bindRange('cyRange', 'cyVal', (v) => v.toFixed(2), (v) => { state.field.centerY = v; });
  bindRange('rgRange', 'rgVal', (v) => v.toFixed(2), (v) => { state.field.radialGain = v; });

  $('shapeSelect').addEventListener('change', (e) => {
    state.field.shape = e.target.value;
    $('gammaRow').hidden = e.target.value !== 'gamma';
    state.dirty = true;
  });
  bindRange('gammaRange', 'gammaVal', (v) => v.toFixed(2), (v) => { state.field.gamma = v; });
  $('overflowSelect').addEventListener('change', (e) => { state.field.overflow = e.target.value; state.dirty = true; });

  $('motionSelect').addEventListener('change', (e) => {
    state.field.motion.mode = e.target.value;
    updateMotionRows();
    state.dirty = true;
  });
  bindRange('speedRange', 'speedVal', (v) => v.toFixed(3), (v) => { state.field.motion.speed = v; });
  bindRange('ampRange', 'ampVal', (v) => v.toFixed(2), (v) => { state.field.motion.amp = v; });
  bindRange('freqRange', 'freqVal', (v) => v.toFixed(2), (v) => { state.field.motion.freq = v; });
  bindRange('phaseRange', 'phaseVal', (v) => v.toFixed(2), (v) => { state.field.motion.phase = v; });
  bindRange('brushSize', 'brushSizeVal', (v) => String(v), () => {});
  bindRange('brushValue', 'brushValueVal', (v) => v.toFixed(2), () => {});

  $('winFullBtn').addEventListener('click', () => {
    if (!state.timeline) return;
    $('winStart').value = state.timeline.pts[0].toFixed(3);
    $('winEnd').value = state.timeline.pts[state.timeline.n - 1].toFixed(3);
    state.dirty = true;
  });
  $('winStart').addEventListener('input', () => { state.dirty = true; });
  $('winEnd').addEventListener('input', () => { state.dirty = true; });

  document.querySelectorAll('#shotPolicySeg .seg-btn').forEach((b) => {
    b.addEventListener('click', () => {
      state.shotPolicy = b.dataset.policy;
      document.querySelectorAll('#shotPolicySeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      $('policyHint').textContent = POLICY_HINTS[state.shotPolicy];
      state.dirty = true;
    });
  });
  $('policyHint').textContent = POLICY_HINTS.clamp;
  bindRange('bandRange', 'bandVal', (v) => v.toFixed(2), (v) => { state.bandSec = v; });
  $('reconSelect').addEventListener('change', (e) => { state.recon = e.target.value; state.dirty = true; });
  $('oobSelect').addEventListener('change', (e) => { state.oob = e.target.value; state.dirty = true; });

  document.querySelectorAll('#viewTabs .tab').forEach((t) => {
    t.addEventListener('click', () => {
      state.view = t.dataset.view;
      applyView();
    });
  });

  document.querySelectorAll('#mappingSeg .seg-btn').forEach((b) => {
    b.addEventListener('click', () => selectMapping(b.dataset.mapping));
  });
  $('insertSegBtn').addEventListener('click', onInsertFreezeSlow);
  $('editSourceBtn').addEventListener('click', onEditSource);
  $('moveInstanceBtn').addEventListener('click', onMoveInstance);
  $('resetRowsBtn').addEventListener('click', onResetRows);
  $('rowYInput').addEventListener('change', () => {
    state.selectedRow = Math.max(0, Math.min((state.rowMap?.length ?? 1) - 1, Number($('rowYInput').value) | 0));
    updateRowMapPanel();
  });

  $('playBtn').addEventListener('click', () => {
    if (!state.timeline) return;
    setPlaying(!state.playing);
  });
  $('timeScrub').addEventListener('input', (e) => {
    state.T = Number(e.target.value);
    updateScrubUI();
    state.dirty = true;
  });
  $('durationInput').addEventListener('change', (e) => {
    const dur = Math.max(0.5, Number(e.target.value) || 6);
    e.target.value = String(dur);
    $('timeScrub').max = String(dur);
    if (state.T > dur) state.T = dur;
    updateScrubUI();
    state.dirty = true;
  });
  $('liveChk').addEventListener('change', (e) => {
    state.live = e.target.checked;
    $('latencyWrap').style.opacity = state.live ? '1' : '.55';
    if (state.live && state.timeline) {
      const tl = state.timeline;
      state.liveClock = new LiveClock({
        sourceDuration: tl.pts[tl.n - 1] - tl.pts[0],
        sourceLatency: Number($('latencyRange').value) || 0,
      });
      toast('实时模式：字段请求超过可读地平线时，输出时钟会等待并显示必要延迟', 'ok');
    } else {
      $('liveBadge').hidden = true;
    }
  });
  $('latencyWrap').style.opacity = '.55';
  bindRange('latencyRange', 'latencyVal', (v) => `${v.toFixed(1)}s`, (v) => {
    if (state.liveClock) state.liveClock.sourceLatency = v;
  });

  bindRange('budgetRange', 'budgetVal', (v) => `${v} MB`, (v) => {
    state.budgetMB = v;
    if (state.store) {
      state.store.maxBytes = v * 1048576;
      state.store._evict?.();
      updateCacheStats(state.store.getStats());
    }
  });

  $('resSelect').addEventListener('change', async (e) => {
    const prev = state.resChoice;
    if (e.target.value === 'custom') {
      const w = Number(prompt('自定义输出宽度（像素），高度按源比例自动取偶数：', String(state.customW || state.outWidth)));
      if (!w || w < 16) {
        e.target.value = prev;
        return;
      }
      state.customW = Math.max(16, Math.round(w));
    }
    state.resChoice = e.target.value;
    applyOutputSize();
  });

  $('sourceSelect').addEventListener('change', (e) => loadSource(e.target.value));
  $('uploadBtn').addEventListener('click', () => $('uploadInput').click());
  $('uploadInput').addEventListener('change', onUpload);
  $('detectShotsBtn').addEventListener('click', onDetectShots);
  $('verifyBtn').addEventListener('click', onVerify);
  $('exportBtn').addEventListener('click', onExport);

  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button') return;
    e.preventDefault();
    if (state.timeline) setPlaying(!state.playing);
  });
}

// ------------------------------------------------------------------ action handlers
async function onUpload(e) {
  const files = [...(e.target.files || [])];
  if (!files.length) return;
  const fd = new FormData();
  for (const f of files) fd.append('files', f, f.name);
  fd.append('fps', $('fpsSelect').value);
  const btn = $('uploadBtn');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '上传 / 解码中…';
  try {
    const resp = await fetch('/api/upload', { method: 'POST', body: fd });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    toast(`素材已导入：${data.name}（${data.manifestSummary.frames} 帧 / ${data.manifestSummary.shots?.length ?? 0} 镜头）`, 'ok');
    await refreshSourceList(data.sourceId);
  } catch (err) {
    console.error('[upload]', err);
    toast(`上传失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
    e.target.value = '';
  }
}

async function onDetectShots() {
  if (!state.sourceId) return;
  const btn = $('detectShotsBtn');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '检测中…';
  try {
    const resp = await fetch(`/api/detect-shots/${encodeURIComponent(state.sourceId)}`, { method: 'POST' });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    toast(data.note || `检测到 ${data.cuts?.length ?? 0} 个切点，时间线已重写`, 'ok');
    await loadSource(state.sourceId);
  } catch (err) {
    toast(`镜头检测失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function onVerify() {
  const btn = $('verifyBtn');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '核对运行中…';
  $('verifySummary').replaceChildren();
  const pill = document.createElement('div');
  pill.className = 'verify-pill';
  pill.textContent = '内核核对进行中（17 组检查，含拆分等价、逐行映射与导出复算）…';
  $('verifySummary').appendChild(pill);
  try {
    const resp = await fetch('/api/verify', { method: 'POST' });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    const job = await pollJob(data.jobId);
    renderVerifyResult(job.result);
    $('reportLink').hidden = false;
    if (job.status === 'done') {
      toast(`内核核对通过：${job.result.passed}/${job.result.total}`, 'ok');
    } else {
      toast(`核对存在失败项：${job.result?.failed ?? ''}，详见下方清单`, 'error');
    }
  } catch (err) {
    console.error('[verify]', err);
    $('verifySummary').innerHTML = `<div class="job-error">${escapeHtml(err.stack || err.message)}</div>`;
    toast(`核对任务失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function onExport() {
  if (!state.timeline) {
    toast('请先选择或上传素材', 'error');
    return;
  }
  let params;
  try {
    params = collectParams(0);
  } catch (err) {
    showKernelError(err);
    toast(err.message, 'error');
    return;
  }
  const formats = [];
  if ($('fmtMp4').checked) formats.push('mp4');
  if ($('fmtGif').checked) formats.push('gif');

  // The server normalizer decodes the paint data URL; never send a live typed array.
  const field = { ...state.field, motion: { ...state.field.motion } };
  delete field.paint;
  if (field.type === 'custom') field.paintPngDataUrl = paintCanvas.toDataURL('image/png');
  params.field = field;

  const body = {
    sourceId: state.sourceId,
    params,
    options: {
      outFps: Number($('fpsSelect').value) || 30,
      outDuration: Number($('durationInput').value) || 6,
      maxBytes: state.budgetMB * 1048576,
      formats,
      makeZip: $('fmtZip').checked,
    },
  };

  const btn = $('exportBtn');
  btn.disabled = true;
  $('jobProgress').hidden = false;
  $('progressFill').style.width = '3%';
  $('jobDetail').textContent = '提交导出任务…';
  $('jobResult').replaceChildren();
  try {
    const resp = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    const job = await pollJob(data.jobId, (j) => {
      const p = j.progress || {};
      if (p.frameCount) {
        $('progressFill').style.width = `${Math.min(99, ((p.frame || 0) / p.frameCount) * 100)}%`;
      }
      $('jobDetail').textContent = p.detail || p.phase || '处理中…';
    }, 800);
    $('progressFill').style.width = job.status === 'done' ? '100%' : $('progressFill').style.width;
    if (job.status === 'done') {
      $('jobDetail').textContent = `完成 · ${job.result.frameCount} 帧`;
      renderJobResult(job);
    } else {
      $('jobResult').innerHTML = `<div class="job-error">${escapeHtml(job.error || '导出任务失败')}</div>`;
      $('jobDetail').textContent = '导出失败';
      toast('导出失败：错误已显示在导出卡片', 'error');
    }
  } catch (err) {
    console.error('[export]', err);
    $('jobResult').innerHTML = `<div class="job-error">${escapeHtml(err.stack || err.message)}</div>`;
    toast(`导出请求失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ boot
function init() {
  paintPreset('h');
  bindUI();
  applyView();
  updateMotionRows();
  setPlaying(false);
  updateScrubUI();
  setKernelStatus('ok', `内核模块已加载 v${KERNEL_VERSION}（浏览器与 Node 审计/导出同构）`);
  startRenderWorker();
  requestAnimationFrame(frameTick);
  refreshSourceList().catch((err) => {
    console.error('[boot]', err);
    showKernelError(err);
    setKernelStatus('error', '本地服务连接失败');
    toast(`无法加载素材列表：${err.message}（请确认 npm start 服务正在运行）`, 'error');
  });
}

init();
