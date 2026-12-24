'use strict';
// "Find people and objects": looks through each camera's original video on this computer and records where objects and
// faces appear. Nothing is sent anywhere; the only network use is the one-time download of the three models.
//
// Models, chosen because their licenses allow use in a business (many better-known ones are research-only or AGPL):
//   YOLOX  (Megvii, Apache-2.0)            objects; "m" on the graphics card, the lighter "s" on the processor
//   YuNet  (Shiqi Yu / OpenCV Zoo, MIT)    finds faces and the eyes, nose and mouth in them
//   SFace  (OpenCV Zoo, Apache-2.0)        turns a face into 128 numbers that can be compared with other faces
const { fork } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { pathToFileURL } = require('url');
const media = require('./media');
const store = require('./store');

const VERSION = 1;
const YOLOX = 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/';
const ZOO = 'https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/';
// The checksum is what makes a download trustworthy: anything other than exactly this file is thrown away.
const MODELS = {
  objects: { file: 'yolox_m.onnx', url: YOLOX + 'yolox_m.onnx', size: 101259744, sha256: '21ff6cfdeb53b013bac2249599e55f00bff3cfdfdab37ed7a4620818c1d15b3f' },
  objectsLight: { file: 'yolox_s.onnx', url: YOLOX + 'yolox_s.onnx', size: 35858002, sha256: 'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063' },
  faces: { file: 'face_detection_yunet_2026may.onnx', url: ZOO + 'face_detection_yunet/face_detection_yunet_2026may.onnx', size: 229738, sha256: 'ebafce4e3c118d6554634be5c27ab333b4c047a9a8c3faf1d7cf93101c22f0f0' },
  compare: { file: 'face_recognition_sface_2021dec.onnx', url: ZOO + 'face_recognition_sface/face_recognition_sface_2021dec.onnx', size: 38696353, sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79' },
};
const GPU = process.platform === 'win32' ? 'dml' : process.platform === 'darwin' ? 'coreml' : null; // DirectML works on NVIDIA, AMD and Intel
const FPS = { gpu: 5, cpu: 3 };       // pictures looked at per second of video
const MAX_WIDTH = 1280;
let gpuFailed = !!process.env.BCS_NO_GPU, gpuError = '';

const modelsDir = () => { const d = path.join(store.baseDir(), 'models'); fs.mkdirSync(d, { recursive: true }); return d; };
const modelPath = (m) => path.join(modelsDir(), m.file);
const haveModel = (m) => { try { return fs.statSync(modelPath(m)).size === m.size; } catch (_) { return false; } };
const missing = () => Object.values(MODELS).filter((m) => !haveModel(m));

function status() {
  const need = missing();
  return { ready: !need.length, downloadMB: Math.round(need.reduce((a, m) => a + m.size, 0) / 1e6), gpu: !!GPU && !gpuFailed, gpuError, running: !!current };
}

// ---------- model download ----------
function fetchTo(url, dest, onBytes, redirects = 6) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'BodyCamSync' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) { res.resume(); return resolve(fetchTo(new URL(res.headers.location, url).href, dest, onBytes, redirects - 1)); }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`Download failed (HTTP ${res.statusCode})`)); }
      const h = crypto.createHash('sha256'), out = fs.createWriteStream(dest);
      res.on('data', (d) => { h.update(d); onBytes(d.length); });
      res.on('aborted', () => reject(new Error('The download was interrupted')));
      res.on('error', reject); out.on('error', reject);
      out.on('finish', () => resolve(h.digest('hex')));
      res.pipe(out);
    });
    req.setTimeout(60000, () => req.destroy(new Error('The download stopped responding')));
    req.on('error', reject);
  });
}
let downloading = false;
async function downloadModels(emit) {
  if (downloading) return;
  downloading = true;
  const need = missing(), total = need.reduce((a, m) => a + m.size, 0) || 1;
  let got = 0, last = 0;
  try {
    for (const m of need) {
      const part = modelPath(m) + '.part';
      const sha = await fetchTo(m.url, part, (n) => { got += n; const now = Date.now(); if (now - last > 250) { last = now; emit({ state: 'downloading', pct: Math.min(1, got / total) }); } });
      if (sha !== m.sha256) { fs.rmSync(part, { force: true }); throw new Error(`${m.file} did not match its expected fingerprint, so it was not used.`); }
      fs.renameSync(part, modelPath(m));
    }
    emit({ state: 'ready', pct: 1 });
  } catch (e) { emit({ state: 'error', error: e.message }); } finally { downloading = false; }
}

// ---------- results on disk ----------
const root = (id) => path.join(store.dir(id), 'vision');
const slot = (g, f) => `${g.id}_${f.angle}`;
const keyOf = (f) => `${VERSION}|${f.name}|${f.size}|${f.mtimeMs}`; // not the path: a case folder may be moved
function read(id, g, f) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(root(id), slot(g, f), 'found.json'), 'utf8'));
    return r.key === keyOf(f) ? r : null;
  } catch (_) { return null; }
}
function getResults(id) {
  const project = store.load(id), out = {};
  if (!project) return out;
  for (const g of project.groups) for (const f of g.files) {
    const r = read(id, g, f);
    if (r) out[slot(g, f)] = { ...r, thumbs: pathToFileURL(path.join(root(id), slot(g, f))).href + '/' };
  }
  return out;
}

// ---------- running ----------
let current = null;

function runWorker(job, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const file = path.join(__dirname, 'visionWorker.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    const child = fork(file, [], { execPath: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let err = '', settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; signal.removeEventListener('abort', abort); try { child.kill(); } catch (_) { /* gone */ } fn(v); };
    const abort = () => finish(reject, new Error('cancelled'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('message', (m) => {
      if (m.progress != null) onProgress(m.progress);
      else if (m.error) finish(reject, new Error(m.error.split('\n')[0]));
      else if (m.done) finish(resolve, m);
    });
    child.on('error', (e) => finish(reject, e));
    child.on('exit', (code) => finish(reject, new Error(err.trim().split('\n').pop() || `The video scanner stopped (${code})`)));
    child.send(job);
  });
}

// Display size after any rotation flag, no wider than MAX_WIDTH, both sides even.
async function frameSize(f) {
  const info = await media.probe(f.path), v = (info.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error('No picture in this file');
  const side = (v.side_data_list || []).find((s) => s.rotation != null);
  const turned = Math.abs(Number((side && side.rotation) || (v.tags && v.tags.rotate) || 0)) % 180 === 90;
  const [sn, sd] = String(v.sample_aspect_ratio || '1:1').split(':').map(Number);
  let w = v.width * (sn > 0 && sd > 0 ? sn / sd : 1), h = v.height;
  if (turned) [w, h] = [h, w];
  const s = Math.min(1, MAX_WIDTH / Math.max(w, h));
  return { width: Math.max(2, Math.round((w * s) / 2) * 2), height: Math.max(2, Math.round((h * s) / 2) * 2) };
}

async function scanFile(id, g, f, onProgress, signal) {
  const dir = path.join(root(id), slot(g, f)), tmp = dir + '.part';
  const size = await frameSize(f);
  let hwaccel = process.platform !== 'linux' && !process.env.BCS_NO_HWACCEL;
  for (;;) {
    const gpu = !!GPU && !gpuFailed;
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
    try {
      const r = await runWorker({
        video: f.path, ffmpeg: media.FFMPEG, hwaccel, duration: f.duration, ...size, fps: gpu ? FPS.gpu : FPS.cpu, provider: gpu ? GPU : 'cpu', outDir: tmp,
        models: { objects: modelPath(gpu ? MODELS.objects : MODELS.objectsLight), faces: modelPath(MODELS.faces), compare: modelPath(MODELS.compare) },
      }, (p) => onProgress(p, gpu), signal);
      fs.writeFileSync(path.join(tmp, 'found.json'), JSON.stringify({ key: keyOf(f), at: Date.now(), fps: gpu ? FPS.gpu : FPS.cpu, device: gpu ? 'gpu' : 'cpu', frames: r.frames, objects: r.objects, faces: r.faces }));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); fs.renameSync(tmp, dir);
      return;
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      if (signal.aborted) throw new Error('cancelled');
      const video = /^VIDEO /.test(e.message);
      if (video && hwaccel) { hwaccel = false; continue; }   // the graphics card couldn't decode it; try the processor
      if (!video && gpu) { gpuFailed = true; gpuError = e.message; continue; }     // driver, memory or start-up trouble: use the processor from here on
      throw new Error(e.message.replace(/^VIDEO /, 'This video could not be read: '));
    }
  }
}

// `slots`: which files to look through, as "<camera id>_<angle>".
async function scanProject(id, slots, emit) {
  if (current) return;
  const project = store.load(id);
  if (!project) return;
  const ac = new AbortController();
  current = { ac };
  const list = project.groups.flatMap((g) => g.files.map((f) => ({ g, f, p: 0 }))).filter(({ g, f }) => slots.includes(slot(g, f)));
  const total = list.reduce((a, { f }) => a + (f.duration || 1), 0) || 1;
  const overall = () => list.reduce((a, x) => a + x.p * (x.f.duration || 1), 0) / total;
  const queue = [...list], failed = [];
  const work = async () => {
    for (let x = queue.shift(); x && !ac.signal.aborted; x = queue.shift()) {
      const at = { slot: slot(x.g, x.f), groupId: x.g.id, projectId: id };
      try {
        await scanFile(id, x.g, x.f, (p, gpu) => { x.p = p; emit({ ...at, state: 'running', overall: overall(), gpu }); }, ac.signal);
        x.p = 1; emit({ ...at, state: 'done', overall: overall() });
      } catch (e) {
        if (ac.signal.aborted) return;
        x.p = 1; failed.push({ groupId: x.g.id, error: e.message });
        emit({ ...at, state: 'error', error: e.message, overall: overall() });
      }
    }
  };
  try {
    // Two videos at once keep a graphics card busy; the processor is fully used by one.
    await Promise.all(Array.from({ length: GPU && !gpuFailed ? 2 : 1 }, work));
  } finally { current = null; }
  emit({ projectId: id, state: ac.signal.aborted ? 'cancelled' : 'finished', overall: 1, failed });
}
function cancel() { if (current) current.ac.abort(); }

module.exports = { MODELS, status, downloadModels, getResults, scanProject, cancel };
