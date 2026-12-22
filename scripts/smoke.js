'use strict';
// Platform smoke test (also run by the Windows build): ffmpeg/ffprobe run, the audio sync engine finds a
// known offset to the millisecond, progress estimates add up, the speech engine and the speaker-detection library load.
//   node scripts/smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const media = require('../src/main/media');
const dsp = require('../src/main/dsp');

let failed = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!cond) failed++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-smoke-'));
(async () => {
try {
  const ff = (args) => execFileSync(media.FFMPEG, ['-v', 'error', '-y', ...args], { stdio: 'pipe' });
  ok('ffmpeg runs', /ffmpeg version/.test(execFileSync(media.FFMPEG, ['-version']).toString()));
  ok('ffprobe runs', /ffprobe version/.test(execFileSync(media.FFPROBE, ['-version']).toString()));

  // Analysis tab logic (gaps, key moments, listening filter)
  try { execFileSync(process.execPath, [path.join(__dirname, 'check-analysis.js')], { stdio: 'pipe' }); ok('analysis checks', true); }
  catch (e) { ok('analysis checks', false, String(e.stdout || e.message).split('\n').filter((x) => /^FAIL/.test(x)).join('; ')); }

  // Two recordings of the same 200 s of sound; the second starts 7.35 s later into it.
  const ref = path.join(tmp, 'ref.wav'), a = path.join(tmp, 'a.wav'), b = path.join(tmp, 'b.wav');
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=200:c=pink:r=16000:a=0.3:seed=7', '-ac', '1', '-c:a', 'pcm_s16le', ref]);
  ff(['-i', ref, '-t', '150', '-c:a', 'pcm_s16le', a]);
  ff(['-ss', '7.35', '-i', ref, '-t', '150', '-c:a', 'pcm_s16le', b]);
  const A = dsp.readWav(a), B = dsp.readWav(b);
  const reports = []; dsp.watchProgress((p) => reports.push(p));
  const r = dsp.correlatePair(A.samples || A, B.samples || B);
  dsp.watchProgress(null);
  ok('sync engine finds the offset', r.ok && Math.abs(Math.abs(r.lag) - 7.35) < 0.002, `lag=${r.lag && r.lag.toFixed(4)} s (expected ±7.35)`);

  ok('sync engine reports progress', reports.length > 10 && reports.every((p, i) => p <= 1 && (!i || p > reports[i - 1])), `${reports.length} reports, last ${reports[reports.length - 1]}`);

  // A path with spaces and non-ASCII characters (common on PCs)
  const odd = path.join(tmp, 'Reed, Rosemary é', 'Videos'); fs.mkdirSync(odd, { recursive: true });
  fs.copyFileSync(a, path.join(odd, 'clip a.wav'));
  ff(['-i', path.join(odd, 'clip a.wav'), '-t', '1', '-f', 'null', '-']);
  ok('ffmpeg reads paths with spaces and accents', true);
  const common = media.commonDir([path.join(odd, 'x.mp4'), path.join(odd, 'y.mp4')]);
  ok('commonDir', common === odd, common);
  if (process.platform === 'win32') ok('commonDir keeps a drive root', media.commonDir(['C:\\a.mp4', 'C:\\b.mp4']) === 'C:\\');

  const store = require('../src/main/store');
  store.init(path.join(tmp, 'userdata')); // the app normally does this at start-up

  // Exhibits, fingerprints and Word documents, on a 12 s test video with a keyframe every 2 s
  const vid = path.join(odd, 'cam a.mp4'), out = path.join(tmp, 'Exhibits é'); fs.mkdirSync(out);
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=12', '-i', a, '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', vid]);
  const png = path.join(tmp, 'strip.png'); ff(['-f', 'lavfi', '-i', 'color=navy:s=640x44', '-frames:v', '1', png]);
  const strip = { height: 44, images: [{ dur: 0.5, png: fs.readFileSync(png) }, { dur: 2.5, png: fs.readFileSync(png) }] };
  const id = 'abcdef012345', st0 = fs.statSync(vid);
  const f = { ...media.summarize(vid, st0, await media.probe(vid)), angle: 'A' };
  store.save(id, { id, folder: odd, groups: [{ id: 'g1', label: 'Test', files: [f], tracks: [{ index: 0, friendly: 'Mic', silent: false }], audioSource: f.name }], hashes: {} });
  const exhibits = require('../src/main/exhibits'), verify = require('../src/main/verify');
  const base = { camId: 'g1', angle: 'A', track: 0, from: 5, to: 8, record: true }, no = () => {};
  const secs = async (p) => { const i = await media.probe(p); return { d: Number(i.format.duration), h: i.streams.find((s) => s.codec_type === 'video').height, n: i.streams.length }; };
  await exhibits.clip(id, path.join(out, 'exact.mp4'), { ...base, mode: 'exact', strip }, no);
  const e1 = await secs(path.join(out, 'exact.mp4'));
  ok('exact clip has the right length, sound and caption strip', Math.abs(e1.d - 3) < 0.05 && e1.h === 404 && e1.n === 2, JSON.stringify(e1));
  const c1 = await exhibits.clip(id, path.join(out, 'copy.mp4'), { ...base, mode: 'copy' }, no);
  const e2 = await secs(path.join(out, 'copy.mp4'));
  ok('unaltered clip starts on the keyframe before', Math.abs(c1.start - 4) < 0.01 && Math.abs(e2.d - 4) < 0.1 && e2.h === 360, JSON.stringify({ start: c1.start, ...e2 }));
  const s1 = await exhibits.still(id, path.join(out, 'still.png'), { camId: 'g1', angle: 'A', at: 5.01, record: true });
  ok('still is the frame on screen', Math.abs(s1.at - 5) < 0.001, `at=${s1.at}`);
  ok('each exhibit has a record', ['exact', 'copy', 'still'].every((n) => /SHA-256 of exported file: [0-9a-f]{64}/.test(fs.readFileSync(path.join(out, `${n} - record.txt`), 'utf8'))));
  let refused = 0; for (const p of [vid, path.join(odd, 'new.mp4')]) await exhibits.clip(id, p, { ...base, mode: 'exact' }, no).catch(() => { refused++; });
  ok('originals and the evidence folder are protected', refused === 2 && fs.statSync(vid).size === st0.size);
  const states = async () => (await verify.check(id, no)).results.map((x) => x.status).join();
  const seen = [await states(), await states()]; fs.appendFileSync(vid, 'x'); seen.push(await states(), await states());
  ok('fingerprint re-check notices a changed file, every time', seen.join(' ') === 'new match changed changed', seen.join(' '));
  const docx = await require('../src/main/docs').build({ title: 'Test', footer: 'x', blocks: [{ h: 'Test' }, { table: { cols: [{ label: 'Line', w: 1 }, { label: 'Words', w: 5 }], rows: [['1', '¿Sí? \u0007 ok']] } }] });
  ok('Word document builds', docx.length > 2000 && docx.slice(0, 2).toString() === 'PK');
  // Progress estimates (percent, elapsed, time left), run against a pretend clock
  const { Meter, AnalysisMeter, clock, about } = require('../src/renderer/progress');
  const near = (x, want, tol) => x !== null && Math.abs(x - want) <= tol;
  let m = new Meter(0);
  ok('no time estimate before there is enough to go on', m.eta(1) === null);
  for (let s = 1; s <= 50; s++) m.update(s, 200, { now: s });
  ok('time left at a steady speed', near(m.eta(50), 150, 2) && m.fraction() === 0.25, `${m.eta(50)} s (expected 150)`);
  ok('counts down between reports', near(m.eta(51), 149, 2));
  ok('grows when reports stop', m.eta(110) > 300, `${Math.round(m.eta(110))} s after a 60 s stall`);
  for (let s = 51; s <= 150; s++) m.update(50 + (s - 50) * 0.5, 200, { now: s });
  ok('follows a change of speed', near(m.eta(150), 200, 5), `${Math.round(m.eta(150))} s (expected 200)`);
  m.update(0, 200, { now: 151 });
  ok('starts over after a fallback, keeps elapsed time', m.eta(152) === null && m.snapshot(152).elapsed === 152);
  m = new Meter(0); m.update(0.5, 1, { skip: true, now: 0.1 });
  for (let s = 1; s <= 10; s++) m.update(0.5 + s * 0.01, 1, { now: s });
  ok('work finished earlier does not inflate the speed', near(m.eta(10), 40, 2), `${m.eta(10)} s (expected 40)`);

  // Opening a folder: 100 s of audio work, then 60 s of matching; an earlier folder read its audio 20% slower.
  let learned = { audio: 1.2, sync: 1 };
  const an = new AnalysisMeter({ rates: learned, onLearn: (r) => { learned = r; }, now: 0 });
  const work = { audio: 100, sync: 60 };
  let last = 0, monotonic = true, worst = 0, worstLater = 0;
  const step = (phase, part, t) => {
    an.update({ phase, part, work }, t);
    const f = an.fraction(); if (f < last) monotonic = false; last = f;
    if (t <= 0 || t >= 160) return;
    const off = an.eta(t) === null ? 999 : Math.abs(an.eta(t) - (160 - t));
    worst = Math.max(worst, off); if (t >= 10) worstLater = Math.max(worstLater, off);
  };
  for (let t = 0; t <= 100; t++) step('audio', t / 100, t);
  for (let t = 100; t <= 160; t++) step('sync', Math.floor((t - 100) / 10) / 6, t);
  step('done', 1, 160);
  ok('folder estimate covers the steps still to come', worst <= 21 && worstLater <= 5, `off by at most ${worst.toFixed(1)} s of 160, ${worstLater.toFixed(1)} s once measured`);
  ok('folder percent never goes backwards and ends at 100', monotonic && last === 1);
  ok('step speeds are remembered', near(learned.audio, 1.1, 0.05) && near(learned.sync, 1, 0.05));
  ok('times are written out', clock(75) === '1:15' && clock(3675) === '1:01:15' && about(134) === 'about 2 min 10 sec' && about(596) === 'about 10 min' && about(5400) === 'about 1 hr 30 min');

  // Speech engine
  const t = require('../src/main/transcribe');
  const st = t.status();
  ok('speech engine (whisper) found', !!st.engine, st.engine || '');
  if (st.engine) {
    try { execFileSync(st.engine, ['-h'], { stdio: 'pipe' }); ok('speech engine starts', true); }
    catch (e) { ok('speech engine starts', /usage/i.test(String((e.stdout || '') + (e.stderr || ''))), 'exit ' + e.status); }
  }

  // Graphics-card speech engine (Windows build only). Reported, not required: a build machine without a graphics
  // driver may be unable to start it, and the app falls back to the processor engine in that case.
  const gpuEngine = path.join(__dirname, '..', 'resources', 'win', 'whisper-cli-gpu.exe');
  if (process.platform === 'win32' && fs.existsSync(gpuEngine)) {
    let started = false;
    try { execFileSync(gpuEngine, ['-h'], { stdio: 'pipe' }); started = true; }
    catch (e) { started = /usage/i.test(String((e.stdout || '') + (e.stderr || ''))); }
    console.log(`INFO  graphics-card speech engine ${started ? 'starts' : 'did not start here (no Vulkan driver on this machine?)'}`);
  }

  // Speaker detection library
  let sherpaOk = true, why = '';
  try { require('sherpa-onnx-node'); } catch (e) { sherpaOk = false; why = e.message.split('\n')[0]; }
  ok('speaker-detection library loads', sherpaOk, why);
} catch (e) {
  console.log('FAIL  ' + (e && e.message)); failed++;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
})();
