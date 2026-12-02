// Spacetime Slice Animator — local editor server.
// Serves the web editor and the isomorphic kernel, owns source registry,
// video/image upload decode (ffmpeg), export jobs and the verification run.
// Start: npm start  ->  http://127.0.0.1:8787
import http from 'node:http';
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { existsSync, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseMultipart, readBody } from './multipart.js';
import { ImageSequenceSource } from '../media/source.js';
import { generateCalibration } from '../media/calibration.js';
import { decodeVideoToSequence, FFMPEG_BIN } from '../media/ffmpeg.js';
import { detectCutsFromPngFiles, pngDimensions, isPngBuffer } from '../media/shotdetect.js';
import { exportAnimation, normalizeParams } from '../media/export.js';
import { runAudit } from '../verify/audit.js';
import { manifestFromCuts } from '../kernel/timeline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const WEB_DIR = path.join(ROOT, 'src', 'web');
const KERNEL_DIR = path.join(ROOT, 'src', 'kernel');
const MEDIA_DIR = path.join(ROOT, 'src', 'media');
const CALIB_DIR = path.join(ROOT, 'media', 'calibration');
const TMP_DIR = path.join(ROOT, 'tmp');
const SOURCES_DIR = path.join(TMP_DIR, 'sources');
const JOBS_DIR = path.join(ROOT, 'outputs', 'jobs');
const OUTPUTS_DIR = path.join(ROOT, 'outputs');
const REGISTRY_FILE = path.join(SOURCES_DIR, 'registry.json');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const sources = new Map(); // id -> { id, dir, name, kind, createdAt }
const jobs = new Map();

async function loadRegistry() {
  sources.set('calibration', { id: 'calibration', dir: CALIB_DIR, name: '内置校准素材 · 编号移动色带', kind: 'calibration', createdAt: null });
  try {
    const reg = JSON.parse(await readFile(REGISTRY_FILE, 'utf8'));
    for (const entry of reg.sources || []) {
      if (existsSync(path.join(entry.dir, 'timeline.json'))) sources.set(entry.id, entry);
    }
  } catch { /* first run */ }
}

async function saveRegistry() {
  const entries = [...sources.values()].filter((s) => s.kind !== 'calibration');
  await mkdir(SOURCES_DIR, { recursive: true });
  await writeFile(REGISTRY_FILE, JSON.stringify({ sources: entries }, null, 2));
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function safeJoin(base, rel) {
  const target = path.normalize(path.join(base, rel));
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

async function serveFile(res, filePath, downloadName) {
  let st;
  try { st = await stat(filePath); } catch { res.writeHead(404); res.end('not found'); return; }
  if (st.isDirectory()) { res.writeHead(403); res.end('directory'); return; }
  const ext = path.extname(filePath).toLowerCase();
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
  if (downloadName) headers['Content-Disposition'] = `attachment; filename="${downloadName}"`;
  res.writeHead(200, headers);
  createReadStream(filePath).pipe(res);
}

async function readJson(req) {
  const buf = await readBody(req, 64 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

function getSourceOr404(id, res) {
  const s = sources.get(id);
  if (!s) { json(res, 404, { error: `未知素材源: ${id}` }); return null; }
  return s;
}

async function sourceManifest(id) {
  const s = sources.get(id);
  const manifest = JSON.parse(await readFile(path.join(s.dir, 'timeline.json'), 'utf8'));
  let groundtruth = null;
  const gtPath = path.join(s.dir, 'groundtruth.json');
  if (existsSync(gtPath)) groundtruth = JSON.parse(await readFile(gtPath, 'utf8'));
  return { source: { id: s.id, name: s.name, kind: s.kind, dir: s.dir }, manifest, groundtruth };
}

// ------------------------------------------------------------- upload handling
async function handleUpload(req, res) {
  const body = await readBody(req);
  const ct = req.headers['content-type'] || '';
  if (!ct.includes('multipart/form-data')) return json(res, 400, { error: '需要 multipart/form-data 上传' });
  const { fields, files } = parseMultipart(body, ct);
  if (!files.length) return json(res, 400, { error: '未收到文件' });

  const id = `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const dir = path.join(SOURCES_DIR, id);
  const uploadsDir = path.join(dir, 'uploads');
  const framesDir = path.join(dir, 'frames');
  await mkdir(uploadsDir, { recursive: true });
  await mkdir(framesDir, { recursive: true });

  const fps = Number(fields.get('fps') || 30);
  const videoExt = /\.(mp4|mov|webm|mkv|avi|m4v|mov)$/i;
  const videoFile = files.find((f) => videoExt.test(f.filename) || f.type.startsWith('video/'));

  let manifest;
  const providedName = (fields.get('name') || '').trim();
  let name = providedName || `上传素材 ${id.slice(-6)}`;

  if (videoFile) {
    const ext = path.extname(videoFile.filename) || '.mp4';
    const inputPath = path.join(uploadsDir, `input${ext}`);
    await writeFile(inputPath, videoFile.data);
    const decoded = await decodeVideoToSequence(inputPath, dir, { fpsFallback: fps });
    const firstPng = path.join(dir, decoded.frames[0].file);
    const dims = pngDimensions(firstPng);
    const cutFrames = detectCutsFromPngFiles(decoded.frames.map((f) => path.join(dir, f.file)));
    const base = {
      kind: 'image-sequence', width: dims.width, height: dims.height,
      fps: decoded.ptsFromShowinfo ? null : fps, vfr: true, timeUnit: 'seconds',
      frames: decoded.frames.map((f) => ({ file: f.file, pts: Number(f.pts.toFixed(6)) })),
      shots: [],
    };
    manifest = cutFrames.length ? manifestFromCuts(base, cutFrames) : { ...base, shots: [{ id: 'S0', name: '镜头 1', first: 0, last: decoded.frames.length - 1 }] };
    name = providedName || videoFile.filename.replace(/\.[^.]+$/, '');
  } else {
    // Image sequence upload.
    const timelineFile = files.find((f) => f.filename === 'timeline.json');
    const images = files
      .filter((f) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.filename) || f.type.startsWith('image/'))
      .sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true }));
    if (!images.length) return json(res, 400, { error: '未找到可识别的图片或视频文件' });

    const frameDescriptors = [];
    for (let i = 0; i < images.length; i++) {
      const f = images[i];
      const outName = `frame_${String(i + 1).padStart(5, '0')}.png`;
      const outPath = path.join(framesDir, outName);
      if (isPngBuffer(f.data)) {
        await writeFile(outPath, f.data);
      } else {
        const inPath = path.join(uploadsDir, `img_${i}_${f.filename}`);
        await writeFile(inPath, f.data);
        await new Promise((resolve, reject) => {
          import('node:child_process').then(({ spawn }) => {
            const p = spawn(FFMPEG_BIN, ['-hide_banner', '-y', '-i', inPath, '-pix_fmt', 'rgb24', outPath], { windowsHide: true });
            let err = '';
            p.stderr.on('data', (d) => (err += d));
            p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('图片转 PNG 失败: ' + err.slice(-800)))));
          }).catch(reject);
        });
      }
      frameDescriptors.push({ file: `frames/${outName}`, pts: i / fps });
    }

    let ptsOverride = null;
    let shotsOverride = null;
    if (timelineFile) {
      try {
        const tl = JSON.parse(timelineFile.data.toString('utf8'));
        if (Array.isArray(tl.pts) && tl.pts.length === images.length) ptsOverride = tl.pts;
        if (Array.isArray(tl.shots)) shotsOverride = tl.shots;
      } catch { /* ignore malformed timeline */ }
    }
    const dims = pngDimensions(path.join(framesDir, frameDescriptors[0].file));
    const cutFrames = detectCutsFromPngFiles(frameDescriptors.map((f) => path.join(dir, f.file)));
    const base = {
      kind: 'image-sequence', width: dims.width, height: dims.height, fps: ptsOverride ? null : fps,
      vfr: !!ptsOverride, timeUnit: 'seconds',
      frames: frameDescriptors.map((f, i) => ({ file: f.file, pts: ptsOverride ? Number(ptsOverride[i].toFixed(6)) : Number(f.pts.toFixed(6)) })),
      shots: shotsOverride || [],
    };
    manifest = shotsOverride ? { ...base, shots: shotsOverride }
      : cutFrames.length ? manifestFromCuts(base, cutFrames)
      : { ...base, shots: [{ id: 'S0', name: '镜头 1', first: 0, last: images.length - 1 }] };
    name = fields.get('name') || `图像序列 ${images.length} 帧`;
  }

  await writeFile(path.join(dir, 'timeline.json'), JSON.stringify(manifest, null, 2));
  sources.set(id, { id, dir, name, kind: videoFile ? 'video-upload' : 'image-sequence-upload', createdAt: new Date().toISOString() });
  await saveRegistry();
  json(res, 200, { ok: true, sourceId: id, name, manifestSummary: summarizeManifest(manifest) });
}

function summarizeManifest(m) {
  return {
    width: m.width, height: m.height, frames: m.frames?.length || m.pts?.length || 0,
    fps: m.fps || null, vfr: !!m.vfr || (m.frames?.some((f) => f.pts != null) && !m.fps),
    shots: (m.shots || []).map((s) => ({ id: s.id, name: s.name, first: s.first, last: s.last })),
  };
}

// ------------------------------------------------------------- jobs
function createJob(type) {
  const id = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const job = { id, type, status: 'running', progress: { phase: 'queued', detail: '' }, result: null, error: null, createdAt: new Date().toISOString(), logs: [] };
  jobs.set(id, job);
  return job;
}

async function handleExport(req, res) {
  const body = await readJson(req);
  const sourceId = body.sourceId || 'calibration';
  const reg = sources.get(sourceId);
  if (!reg) return json(res, 404, { error: `未知素材源: ${sourceId}` });
  let params;
  try {
    params = normalizeParams(body.params || {});
  } catch (err) {
    return json(res, 400, { error: `参数无效（内核拒绝）: ${err.message}` });
  }
  const options = body.options || {};
  const job = createJob('export');
  const jobDir = path.join(JOBS_DIR, job.id);
  job.jobDir = jobDir;

  (async () => {
    try {
      const source = new ImageSequenceSource(reg.dir);
      source.sourceId = sourceId;
      await source.load();
      const result = await exportAnimation({
        source, params, jobDir, options,
        onProgress: (p) => { job.progress = p; },
      });
      job.status = 'done';
      job.progress = { phase: 'done', detail: '导出完成' };
      job.result = {
        artifacts: result.artifacts,
        frameCount: result.frameCount,
        urls: Object.fromEntries(result.artifacts.map((a) => [a, `/outputs/jobs/${job.id}/${a.split(path.sep).join('/')}`])),
        paramsUrl: `/outputs/jobs/${job.id}/params.json`,
        auditUrl: `/outputs/jobs/${job.id}/audit.json`,
      };
    } catch (err) {
      job.status = 'error';
      job.error = String(err?.stack || err.message || err);
      job.progress = { phase: 'error', detail: err.message };
    }
  })();

  json(res, 202, { jobId: job.id });
}

async function handleVerify(req, res) {
  const job = createJob('verify');
  (async () => {
    try {
      const report = await runAudit({ quick: false });
      job.status = report.failed ? 'error' : 'done';
      job.result = {
        total: report.total, passed: report.passed, failed: report.failed,
        reportUrl: '/outputs/verify-report.json',
        overlayUrl: '/outputs/band-trajectory-overlay.png',
        checks: report.checks.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail, error: c.error ? String(c.error).split('\n')[0] : null })),
      };
      if (report.failed) job.error = `${report.failed} 项核对未通过`;
    } catch (err) {
      job.status = 'error';
      job.error = String(err?.stack || err);
    }
  })();
  json(res, 202, { jobId: job.id });
}

// ------------------------------------------------------------- router
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = decodeURIComponent(url.pathname);

    if (req.method === 'OPTIONS') { res.writeHead(240); res.end(); return; }

    // API
    if (p.startsWith('/api/')) {
      if (p === '/api/health' && req.method === 'GET') {
        return json(res, 200, { ok: true, kernel: '2.0.0', ffmpeg: existsSync(FFMPEG_BIN), sources: sources.size, time: new Date().toISOString() });
      }
      if (p === '/api/sources' && req.method === 'GET') {
        const list = [];
        for (const s of sources.values()) {
          let summary = null;
          try { const m = JSON.parse(await readFile(path.join(s.dir, 'timeline.json'), 'utf8')); summary = summarizeManifest(m); } catch { /* */ }
          list.push({ id: s.id, name: s.name, kind: s.kind, ...summary });
        }
        return json(res, 200, { sources: list });
      }
      let mm;
      if (mm = /^\/api\/source\/([^/]+)\/manifest$/.exec(p)) {
        if (!getSourceOr404(mm[1], res)) return;
        return json(res, 200, await sourceManifest(mm[1]));
      }
      if (mm = /^\/api\/frame\/([^/]+)\/(\d+)$/.exec(p)) {
        const reg = getSourceOr404(mm[1], res);
        if (!reg) return;
        const manifest = JSON.parse(await readFile(path.join(reg.dir, 'timeline.json'), 'utf8'));
        const i = Number(mm[2]);
        const desc = manifest.frames?.[i];
        const rel = typeof desc === 'string' ? desc : desc?.file;
        if (!rel) return json(res, 404, { error: `帧 ${i} 不存在` });
        const file = safeJoin(reg.dir, rel);
        if (!file) return json(res, 400, { error: '非法路径' });
        return serveFile(res, file);
      }
      if (p === '/api/upload' && req.method === 'POST') return await handleUpload(req, res);
      if ((mm = /^\/api\/detect-shots\/([^/]+)$/.exec(p)) && req.method === 'POST') {
        const reg = getSourceOr404(mm[1], res);
        if (!reg) return;
        if (reg.id === 'calibration') return json(res, 200, { ok: true, note: '内置校准素材已带权威镜头标注', timeline: JSON.parse(await readFile(path.join(reg.dir, 'timeline.json'), 'utf8')) });
        const manifest = JSON.parse(await readFile(path.join(reg.dir, 'timeline.json'), 'utf8'));
        const paths = manifest.frames.map((f) => path.join(reg.dir, typeof f === 'string' ? f : f.file));
        const cutFrames = detectCutsFromPngFiles(paths);
        const updated = cutFrames.length ? manifestFromCuts(manifest, cutFrames) : { ...manifest, shots: [{ id: 'S0', name: '镜头 1', first: 0, last: paths.length - 1 }] };
        await writeFile(path.join(reg.dir, 'timeline.json'), JSON.stringify(updated, null, 2));
        return json(res, 200, { ok: true, cuts: cutFrames, manifestSummary: summarizeManifest(updated) });
      }
      if (p === '/api/export' && req.method === 'POST') return await handleExport(req, res);
      if (p === '/api/verify' && req.method === 'POST') return await handleVerify(req, res);
      if ((mm = /^\/api\/jobs\/([^/]+)$/.exec(p)) && req.method === 'GET') {
        const job = jobs.get(mm[1]);
        if (!job) return json(res, 404, { error: '任务不存在' });
        return json(res, 200, job);
      }
      if (p === '/api/verify-report' && req.method === 'GET') {
        const f = path.join(OUTPUTS_DIR, 'verify-report.json');
        if (!existsSync(f)) return json(res, 404, { error: '尚无核对报告，请先运行核对' });
        return serveFile(res, f);
      }
      return json(res, 404, { error: `未知 API: ${p}` });
    }

    // Static: outputs (reports / job artifacts)
    if (p.startsWith('/outputs/')) {
      const file = safeJoin(OUTPUTS_DIR, p.slice('/outputs/'.length));
      if (!file) { res.writeHead(400); return res.end('bad path'); }
      return serveFile(res, file);
    }

    // Static: kernel modules (isomorphic, no Node deps)
    if (p.startsWith('/kernel/')) {
      const rel = p.slice('/kernel/'.length);
      // Allow one level of subdirectory (spacetime/*.js) in addition to root modules.
      if (!/^(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+\.js$/.test(rel)) { res.writeHead(403); return res.end('forbidden'); }
      const file = safeJoin(KERNEL_DIR, rel);
      if (!file) { res.writeHead(400); return res.end('bad path'); }
      return serveFile(res, file);
    }
    if (p === '/framestore.js') return serveFile(res, path.join(MEDIA_DIR, 'framestore.js'));
    if (p === '/rowmap-editor.js') return serveFile(res, path.join(WEB_DIR, 'rowmap-editor.js'));

    // Web app
    if (p === '/' || p === '/index.html') return serveFile(res, path.join(WEB_DIR, 'index.html'));
    if (p === '/app.js') return serveFile(res, path.join(WEB_DIR, 'app.js'));
    if (p === '/styles.css') return serveFile(res, path.join(WEB_DIR, 'styles.css'));

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  } catch (err) {
    console.error('[server]', err);
    if (!res.headersSent) json(res, 500, { error: String(err?.message || err) });
    else res.end();
  }
});

await loadRegistry();
if (!existsSync(path.join(CALIB_DIR, 'timeline.json'))) {
  console.log('首次启动：生成内置校准素材…');
  await generateCalibration(CALIB_DIR);
}
await mkdir(JOBS_DIR, { recursive: true });

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  时空切片动画器 / Spacetime Slice Animator');
  console.log(`  编辑器界面:  http://127.0.0.1:${PORT}/`);
  console.log(`  健康检查:    http://127.0.0.1:${PORT}/api/health`);
  console.log(`  内核核对:    npm run verify`);
  console.log('');
});
