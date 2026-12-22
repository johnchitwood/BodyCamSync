'use strict';
// Platform smoke test (also run by the Windows build): ffmpeg/ffprobe run, the audio sync engine finds a
// known offset to the millisecond, the speech engine and the speaker-detection library load.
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

  // Two recordings of the same 200 s of sound; the second starts 7.35 s later into it.
  const ref = path.join(tmp, 'ref.wav'), a = path.join(tmp, 'a.wav'), b = path.join(tmp, 'b.wav');
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=200:c=pink:r=16000:a=0.3:seed=7', '-ac', '1', '-c:a', 'pcm_s16le', ref]);
  ff(['-i', ref, '-t', '150', '-c:a', 'pcm_s16le', a]);
  ff(['-ss', '7.35', '-i', ref, '-t', '150', '-c:a', 'pcm_s16le', b]);
  const A = dsp.readWav(a), B = dsp.readWav(b);
  const r = dsp.correlatePair(A.samples || A, B.samples || B);
  ok('sync engine finds the offset', r.ok && Math.abs(Math.abs(r.lag) - 7.35) < 0.002, `lag=${r.lag && r.lag.toFixed(4)} s (expected ±7.35)`);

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
