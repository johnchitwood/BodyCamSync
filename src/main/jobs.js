'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const media = require('./media');
const store = require('./store');
const staging = require('./staging');

// ---------- local proxies (derived copies; originals are never touched) ----------
const proxyJobs = new Map(); // key -> AbortController
const DISK_RESERVE = 15e9; // always leave at least this much free
function freeBytes() { try { const s = fs.statfsSync(store.baseDir()); return Number(s.bavail) * Number(s.bsize); } catch (_) { return Infinity; } }
// At most two encodes at once: enough to keep the drive busy without starving playback of bandwidth.
let active = 0;
const waiters = [];
const acquire = () => new Promise((res) => { if (active < 2) { active++; res(); } else waiters.push(res); });
const release = () => { active--; const n = waiters.shift(); if (n) { active++; n(); } };

async function buildProxy(projectId, groupId, angle, emit) {
  const project = store.load(projectId);
  const g = project && project.groups.find((x) => x.id === groupId);
  const f = g && g.files.find((x) => x.angle === angle);
  if (!f) throw new Error('Unknown camera angle');
  const dir = path.join(store.dir(projectId), 'proxies');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${groupId}_${angle}.mp4`);
  const tmp = out.replace(/\.mp4$/, '.part.mp4');
  const key = `${groupId}_${angle}`;
  if (proxyJobs.has(key)) return;
  if (fs.existsSync(out)) { emit({ groupId, angle, state: 'done', pct: 1 }); return; }
  const ac = new AbortController();
  proxyJobs.set(key, ac);
  let held = false;
  try {
    emit({ groupId, angle, state: 'queued', pct: 0 });
    await acquire();
    held = true;
    if (ac.signal.aborted) throw new Error('cancelled');
    // Never fill the disk: keep a generous reserve free (checked again before every copy).
    const need = Math.round((f.duration || 0) * 5e6 / 8 * 1.15);
    const free = freeBytes();
    if (free - need < DISK_RESERVE) throw new Error(`Not enough free disk space for local copies (${(free / 1e9).toFixed(0)} GB free; keeping ${(DISK_RESERVE / 1e9).toFixed(0)} GB in reserve).`);
    const enc = await media.proxyEncoder();
    // Read the temporary local copy made while the audio was prepared, if there is one, instead of the drive again.
    const input = staging.find(projectId, groupId, angle, f) || f.path;
    const scale = f.height > 720 ? 'scale=1280:-2:flags=bicubic' : 'scale=iw:ih';
    // Short keyframe interval (-g 15) and no B-frames keep seeking instant. Hardware encoders are rate-controlled.
    const hw = (name, extra = []) => ['-c:v', name, '-b:v', '5M', '-maxrate', '8M', '-g', '15', '-bf', '0', ...extra];
    const codecArgsFor = (codec) => codec === 'h264_videotoolbox' ? hw(codec, ['-profile:v', 'high'])
      : codec === 'h264_nvenc' ? hw(codec, ['-profile:v', 'high', '-preset', 'p4'])
      : codec === 'h264_qsv' ? hw(codec, ['-profile:v', 'high'])
      : codec === 'h264_amf' ? hw(codec, ['-usage', 'transcoding'])
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-g', '15', '-bf', '0'];
    // Decoding the original on the graphics card (-hwaccel auto: VideoToolbox on a Mac; D3D11VA, DXVA2, CUDA or QSV on
    // Windows) takes most of the remaining work off the processor. ffmpeg decodes in software by itself when no
    // hardware decoder fits the file. Set BCS_NO_HWACCEL=1 to turn it off.
    const hwDecode = process.env.BCS_NO_HWACCEL === '1' ? [] : ['-hwaccel', 'auto'];
    // Whole-GPU path (NVIDIA): frames stay on the card from decoding through resizing (scale_cuda) to encoding,
    // instead of being copied to the processor to be resized and back again. nv12 is 8-bit 4:2:0, the same as yuv420p.
    const gpuScale = f.height > 720 ? 'scale_cuda=1280:-2:format=nv12' : 'scale_cuda=format=nv12';
    const argsFor = (codec, dec, gpu) => [...dec, '-i', input, '-map', '0:v:0', '-an', '-vf', gpu ? gpuScale : scale, ...codecArgsFor(codec), ...(gpu ? [] : ['-pix_fmt', 'yuv420p']), '-fps_mode', 'cfr', '-r', '30', '-movflags', '+faststart', '-f', 'mp4', tmp];
    emit({ groupId, angle, state: 'running', pct: 0 });
    const opts = { duration: f.duration, signal: ac.signal, onProgress: (p) => emit({ groupId, angle, state: 'running', pct: p }) };
    // Fastest first; each step falls back to something more conservative if the one before fails on this file:
    // NVDEC (NVIDIA only) or other GPU decode + chosen encoder, then software decode + chosen encoder, then all software.
    const ladder = [];
    const add = (bin, codec, dec, gpu = false) => { if (!ladder.some((x) => x.bin === bin && x.codec === codec && x.gpu === gpu && x.dec.join(' ') === dec.join(' '))) ladder.push({ bin, codec, dec, gpu }); };
    // With an NVIDIA encoder, first keep every frame on the card (NVDEC -> scale_cuda -> NVENC), then ask for NVIDIA's
    // decoder (NVDEC, via CUDA) by name with resizing on the processor; -hwaccel auto may pick D3D11VA.
    if (hwDecode.length && enc.codec === 'h264_nvenc') add(enc.bin, enc.codec, ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'], true);
    if (hwDecode.length && enc.codec === 'h264_nvenc') add(enc.bin, enc.codec, ['-hwaccel', 'cuda']);
    if (hwDecode.length) add(enc.bin, enc.codec, hwDecode);
    add(enc.bin, enc.codec, []);
    add(media.FFMPEG, 'libx264', []);
    for (let i = 0; i < ladder.length; i++) {
      const step = ladder[i];
      try { await media.runFfmpeg(step.bin, argsFor(step.codec, step.dec, step.gpu), opts); break; }
      catch (e) {
        if (ac.signal.aborted || i === ladder.length - 1) throw e;
        fs.rmSync(tmp, { force: true });
      }
    }
    fs.renameSync(tmp, out);
    emit({ groupId, angle, state: 'done', pct: 1 });
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    emit({ groupId, angle, state: e.message === 'cancelled' ? 'cancelled' : 'error', pct: 0, error: e.message });
  } finally {
    if (held) release();
    proxyJobs.delete(key);
    staging.remove(projectId, groupId, angle, f);
  }
}
// Is a local-copy job queued or running for this camera file?
const proxyClaimed = (groupId, angle) => proxyJobs.has(`${groupId}_${angle}`);
function cancelProxies() { for (const ac of proxyJobs.values()) ac.abort(); }
function removeProxies(projectId) { for (const d of ['proxies', 'staging']) fs.rmSync(path.join(store.dir(projectId), d), { recursive: true, force: true }); }

// ---------- SHA-256 fingerprints ----------
let hashAbort = null;

async function hashFiles(projectId, emit) {
  const project = store.load(projectId);
  if (!project) return;
  if (hashAbort) hashAbort.abort();
  const ac = new AbortController();
  hashAbort = ac;
  const files = project.groups.flatMap((g) => g.files);
  const total = files.reduce((p, f) => p + f.size, 0);
  let doneBytes = 0;
  const known = project.hashes || {};
  for (const f of files) {
    if (ac.signal.aborted) break;
    const cur = known[f.path];
    if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) { doneBytes += f.size; emit({ path: f.path, state: 'cached', overall: doneBytes / total }); continue; }
    emit({ path: f.path, state: 'running', pct: 0, overall: doneBytes / total });
    try {
      const sha = await new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const rs = fs.createReadStream(f.path, { highWaterMark: 4 << 20 });
        let n = 0, last = 0;
        const abort = () => { rs.destroy(new Error('cancelled')); };
        ac.signal.addEventListener('abort', abort, { once: true });
        rs.on('data', (d) => {
          h.update(d); n += d.length;
          const now = Date.now();
          if (now - last > 250) { last = now; emit({ path: f.path, state: 'running', pct: n / f.size, overall: (doneBytes + n) / total }); }
        });
        rs.on('error', reject);
        rs.on('end', () => resolve(h.digest('hex')));
      });
      doneBytes += f.size;
      // only the fingerprint is written; sync adjustments and settings changed meanwhile stay as they are
      store.update(projectId, (p) => { p.hashes = { ...(p.hashes || {}), [f.path]: { sha256: sha, size: f.size, mtimeMs: f.mtimeMs, at: Date.now() } }; });
      emit({ path: f.path, state: 'done', sha256: sha, overall: doneBytes / total });
    } catch (e) {
      emit({ path: f.path, state: e.message === 'cancelled' ? 'cancelled' : 'error', error: e.message });
      if (e.message === 'cancelled') break;
    }
  }
  if (hashAbort === ac) hashAbort = null;
  emit({ state: 'finished', overall: 1 });
}
function cancelHash() { if (hashAbort) hashAbort.abort(); }

module.exports = { freeBytes, DISK_RESERVE, proxyClaimed, buildProxy, cancelProxies, removeProxies, hashFiles, cancelHash };
