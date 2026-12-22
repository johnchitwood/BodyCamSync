'use strict';
// Looks through one video for objects and faces. Runs in its own process, so a problem in a graphics driver or the
// model library can never take the app down. The video is only read; results and small pictures go to the app's folder.
//
// Input (IPC): { video, ffmpeg, hwaccel, duration, width, height, fps, provider, models: { objects, faces, compare }, outDir }
// Output: { progress } while running, then { done, objects, faces }.
// Boxes are [frame, x, y, w, h, score%] with positions in thousandths of the picture; time in seconds = frame / fps.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ort = require('onnxruntime-node');
const V = require('./visionCore');

const SIZE = 640;                 // what the object model takes
const MIN_FACE = 14;              // pixels, in a 1280-wide frame
const MIN_COMPARE = 28;           // smaller faces are listed but never compared
const LOOKS = 6, LOOK_GAP = 0.6;  // compare a face using its best few looks, at least this many seconds apart

async function openModels(job) {
  const opts = { logSeverityLevel: 3 };
  if (job.provider !== 'cpu') Object.assign(opts, { executionProviders: [job.provider], enableMemPattern: false, executionMode: 'sequential' });
  const open = (file, extra) => ort.InferenceSession.create(file, { ...opts, ...extra });
  const objects = await open(job.models.objects);
  const faces = await open(job.models.faces, { freeDimensionOverrides: { height: job.ph, width: job.pw } });
  const compare = await open(job.models.compare);
  return { objects, faces, compare };
}

async function* frames(job) {
  const args = ['-nostdin', '-hide_banner', '-v', 'error', ...(job.hwaccel ? ['-hwaccel', 'auto'] : []), '-i', job.video, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', V.sampling(job.fps, job.width, job.height), '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'];
  const p = spawn(job.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  process.on('exit', () => { try { p.kill('SIGKILL'); } catch (_) { /* already gone */ } });
  let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  const closed = new Promise((res) => { p.on('close', res); p.on('error', (e) => { err += e.message; res(-1); }); });
  const size = job.width * job.height * 3;
  let buf = Buffer.allocUnsafe(size), n = 0;
  for await (const chunk of p.stdout) {
    let o = 0;
    while (o < chunk.length) {
      const take = Math.min(size - n, chunk.length - o);
      chunk.copy(buf, n, o, o + take); n += take; o += take;
      if (n === size) { yield buf; n = 0; }
    }
  }
  const code = await closed;
  if (code !== 0) throw new Error(`VIDEO ${err.trim().split('\n').pop() || 'could not be read'}`);
}

async function run(job) {
  const { width: W, height: H, fps } = job;
  job.pw = Math.ceil(W / 32) * 32; job.ph = Math.ceil(H / 32) * 32;
  const M = await openModels(job);
  const objIn = new Float32Array(3 * SIZE * SIZE), faceIn = new Float32Array(3 * job.pw * job.ph), cmpIn = new Float32Array(3 * 112 * 112);
  const name = { o: M.objects.inputNames[0], f: M.faces.inputNames[0], c: M.compare.inputNames[0] };
  fs.mkdirSync(job.outDir, { recursive: true });

  const objects = [], faces = [], ending = [];
  const out = (t) => ({ id: t.id, t0: t.b[0][0] / fps, t1: (t.b[t.b.length - 1][0] + 1) / fps, score: Math.round(t.best * 100), hits: t.hits, thumb: null });
  const save = (file, rgb, w, h) => { fs.writeFileSync(path.join(job.outDir, file), V.png(rgb, w, h)); return file; };
  const objTrack = new V.Tracker({ fps, start: 0.5, low: 0.2, minHits: 3, onEnd: (t) => { objects.push(Object.assign(out(t), { cls: V.CLASSES[t.cls], thumb: t.pic ? save(`o${t.id}.png`, t.pic, 96, 72) : null, b: t.b })); } });
  const faceTrack = new V.Tracker({ fps, start: 0.75, low: 0.5, minHits: 2, onEnd: (t) => ending.push(t) });

  const embed = async (crop) => {
    V.sfaceInput(crop, cmpIn);
    const r = await M.compare.run({ [name.c]: new ort.Tensor('float32', cmpIn, [1, 3, 112, 112]) });
    return V.unit(r[M.compare.outputNames[0]].data);
  };
  // When a face leaves the picture: turn its best looks into one set of numbers to compare with other faces.
  const settle = async () => {
    while (ending.length) {
      const t = ending.shift(), looks = (t.looks || []).sort((a, b) => b.q - a.q);
      const f = Object.assign(out(t), { px: Math.round(Math.max(...t.b.map((b) => b[3]))), q: 0, e: null, mixed: false, thumb: t.pic ? save(`f${t.id}.png`, t.pic, 96, 96) : null, b: t.b });
      if (looks.length) {
        const es = []; for (const l of looks) es.push(await embed(l.crop));
        const mean = V.meanUnit(es);
        f.q = Math.round(looks[0].q * 100); f.e = mean.map((x) => Math.round(x * 1000));
        // Looks that disagree this much suggest that the track jumped from one person to another.
        f.mixed = es.some((e, i) => looks[i].q > 0.25 && V.dot(e, mean) < 0.45);
      }
      faces.push(f);
    }
  };

  let k = 0, prev = null, told = 0;
  const total = Math.max(1, Math.round(job.duration * fps));
  for await (const rgb of frames(job)) {
    const small = V.tiny(rgb, W, H);
    const s = prev ? V.shiftBetween(prev, small) : { dx: 0, dy: 0 };
    prev = small;
    const shift = { dx: s.dx * W, dy: s.dy * H };

    const r = V.yoloxInput(rgb, W, H, SIZE, objIn);
    const o = await M.objects.run({ [name.o]: new ort.Tensor('float32', objIn, [1, 3, SIZE, SIZE]) });
    for (const d of objTrack.step(k, V.yoloxOutput(o[M.objects.outputNames[0]].data, SIZE, r, W, H, 0.2), shift)) {
      const t = d.track; if (!t) continue;
      const v = d.s * Math.sqrt(Math.min(1, (d.w * d.h) / (W * H * 0.05)));
      if (!t.pic || v > t.picV * 1.1) { t.pic = V.cropRgb(rgb, W, H, d, 96, 72, 1.15); t.picV = v; }
    }

    V.yunetInput(rgb, W, H, job.pw, job.ph, faceIn);
    const fo = await M.faces.run({ [name.f]: new ort.Tensor('float32', faceIn, [1, 3, job.ph, job.pw]) });
    const found = V.yunetOutput(fo, job.pw, job.ph, W, H, 0.5).filter((d) => Math.min(d.w, d.h) >= MIN_FACE);
    for (const d of faceTrack.step(k, found, shift)) {
      const t = d.track; if (!t) continue;
      const crop = V.alignFace(rgb, W, H, d.pts), q = V.faceQuality(d, crop);
      if (!t.pic || q > t.picQ) { t.pic = V.cropRgb(rgb, W, H, d, 96, 96, 1.5); t.picQ = q; }
      if (Math.min(d.w, d.h) < MIN_COMPARE || d.s < 0.7) continue;
      t.looks = t.looks || [];
      const near = t.looks.findIndex((l) => (k - l.k) / fps < LOOK_GAP);
      if (near >= 0) { if (t.looks[near].q < q) t.looks[near] = { k, q, crop }; } else {
        t.looks.push({ k, q, crop });
        if (t.looks.length > LOOKS) t.looks.splice(t.looks.reduce((m, l, i, a) => (l.q < a[m].q ? i : m), 0), 1);
      }
    }
    await settle();
    k++;
    const now = Date.now();
    if (now - told > 300) { told = now; process.send({ progress: Math.min(0.999, k / total) }); }
  }
  if (!k) throw new Error('VIDEO has no pictures that could be read');
  objTrack.finish(); faceTrack.finish(); await settle();
  V.linkBodies(faces, objects.filter((x) => x.cls === 'person'));
  const flat = (t) => { t.b = t.b.flatMap(([f, x, y, w, h, s]) => [f, Math.round(x / W * 1000), Math.round(y / H * 1000), Math.round(w / W * 1000), Math.round(h / H * 1000), Math.round(s * 100)]); return t; };
  return { frames: k, objects: objects.map(flat), faces: faces.map(flat) };
}

process.on('message', (job) => {
  run(job).then((r) => process.send({ done: true, ...r }), (e) => process.send({ error: String((e && e.message) || e) }));
});
process.on('disconnect', () => process.exit(0)); // the app has closed
