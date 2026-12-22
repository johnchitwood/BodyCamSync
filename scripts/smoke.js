'use strict';
// Platform smoke test (also run by the Windows build): ffmpeg/ffprobe run, the audio sync engine finds a
// known offset to the millisecond, the speech engine and the speaker-detection library load, and the people-and-objects
// finder tracks and matches as it should.
//   node scripts/smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const media = require('../src/main/media');
const dsp = require('../src/main/dsp');

const V = require('../src/main/visionCore');
const facematch = require('../src/renderer/facematch');

let failed = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!cond) failed++; };

(async () => {
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-smoke-'));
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

  // Speech engine
  require('../src/main/store').init(path.join(tmp, 'userdata')); // the app normally does this at start-up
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

  // People and objects: a brightness ramp shows that picture k is the one on screen at k / fps seconds
  const ramp = path.join(tmp, 'ramp.mkv');
  ff(['-f', 'lavfi', '-i', "color=c=black:s=64x64:r=25:d=4,format=gray,geq=lum='N*2'", '-c:v', 'ffv1', ramp]);
  const px = execFileSync(media.FFMPEG, ['-v', 'error', '-i', ramp, '-vf', V.sampling(5, 64, 64), '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  const at = Array.from({ length: Math.min(19, px.length / 4096) }, (_, k) => px[k * 4096] / 2);
  ok('sampled pictures are on time', at.length === 19 && at.every((n, k) => Math.abs(n - k * 5) <= 1), at.join(' '));

  // A person walking right while the camera swings, missed for three pictures, next to someone standing still
  const ended = [], tr = new V.Tracker({ fps: 5, start: 0.5, low: 0.2, minHits: 3, onEnd: (x) => ended.push(x) });
  for (let k = 0, cam = 0; k < 60; k++) { // (a weak look can't start a track, so the walker is first followed from picture 1)
    const move = 60 * Math.sin(k / 3); cam += move;
    const seen = [{ x: 300 + cam, y: 200, w: 60, h: 160, s: 0.9, cls: 0 }];
    if (k < 20 || k > 22) seen.push({ x: 700 + cam + k * 8, y: 210, w: 60, h: 160, s: k % 7 ? 0.8 : 0.3, cls: 0 });
    tr.step(k, seen, { dx: move, dy: 0 });
  }
  tr.finish();
  ok('tracking holds through a swinging camera and a short gap', ended.length === 2 && ended.every((x) => x.hits >= 56), `${ended.length} tracks: ${ended.map((x) => x.hits).join(', ')} looks`);

  const noise = new Uint8Array(1280 * 720 * 3); { let v = 1; for (let y = 0; y < 720; y += 40) for (let x = 0; x < 1280; x += 40) { v = (v * 16807) % 2147483647; for (let j = 0; j < 40; j++) noise.fill(v & 255, ((y + j) * 1280 + x) * 3, ((y + j) * 1280 + x + 40) * 3); } }
  const moved = new Uint8Array(noise.length); for (let y = 0; y < 720; y++) moved.set(noise.subarray(y * 3840, y * 3840 + 3840 - 160 * 3), y * 3840 + 160 * 3);
  const sh = V.shiftBetween(V.tiny(noise, 1280, 720), V.tiny(moved, 1280, 720));
  ok('camera movement is measured', Math.abs(sh.dx * 1280 - 160) < 17 && Math.abs(sh.dy) < 0.03, `${Math.round(sh.dx * 1280)} px (expected 160)`);

  // Matching: a and b are the same face, c another; d looks like a but shares the picture with it
  const face = (key, cam, t0, t1, e, more = {}) => ({ key, cam, t0, t1, e, q: 50, mixed: false, ...more });
  const A1 = [1000, 0, 0, 0], list = [face('a', 1, 0, 10, A1), face('b', 2, 0, 10, [900, 300, 0, 0]), face('c', 2, 0, 10, [0, 0, 1000, 0]), face('d', 1, 5, 9, [950, 100, 0, 0]), face('m', 2, 20, 30, A1, { mixed: true }), face('n', 2, 20, 30, null)];
  let r2 = facematch.sort(list, { yes: { a: 'p' } }).people.get('p');
  ok('look-alikes are suggested, not confirmed', r2.confirmed.length === 1 && r2.possible.map((x) => x.s.key).join() === 'b', `suggested: ${r2.possible.map((x) => x.s.key)}`);
  r2 = facematch.sort(list, { yes: { a: 'p' }, no: { b: ['p'] } }).people.get('p');
  ok('a rejected match stays rejected', r2.possible.length === 0);
  const mid = facematch.boxAt([0, 0, 0, 100, 100, 90, 1, 100, 0, 100, 100, 90, 9, 500, 0, 100, 100, 90], 0.5);
  ok('boxes move smoothly and vanish in gaps', mid[0] === 50 && facematch.boxAt([0, 0, 0, 1, 1, 1, 9, 5, 0, 1, 1, 1], 5) === null);

  let ortOk = true, ortWhy = '';
  // In its own process, as in the app: the speaker library brings a different onnxruntime.dll, and Windows can't load both.
  try { execFileSync(process.execPath, ['-e', "require('onnxruntime-node')"], { cwd: path.join(__dirname, '..'), stdio: 'pipe' }); } catch (e) { ortOk = false; ortWhy = String(e.stderr || e.message).trim().split('\n').find((l) => /Error/.test(l)) || e.message; }
  ok('people-and-objects library loads', ortOk, ortWhy);

  // The real thing, once, from download to results. Needs the network, so only where it is asked for.
  if (process.env.BCS_SMOKE_MODELS) {
    const store = require('../src/main/store'), vision = require('../src/main/vision');
    let last = {};
    await vision.downloadModels((m) => { last = m; });
    ok('people-and-objects models download and match their fingerprints', last.state === 'ready' && vision.status().ready, last.error || '');
    const clip = path.join(tmp, 'clip é.mp4');
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
    const s = fs.statSync(clip), file = { path: clip, name: path.basename(clip), size: s.size, mtimeMs: Math.round(s.mtimeMs), duration: 3, angle: 'A' };
    store.save('abcdefabcdef', { id: 'abcdefabcdef', groups: [{ id: 'cam', files: [file] }] });
    let end = {};
    await vision.scanProject('abcdefabcdef', ['cam_A'], (m) => { end = m; });
    const got = vision.getResults('abcdefabcdef').cam_A;
    ok('a video is looked through', end.state === 'finished' && !!got && got.frames >= got.fps * 3 - 1, got ? `${got.frames} pictures on the ${got.device === 'gpu' ? 'graphics card' : 'processor'}` : JSON.stringify(end));
    if (vision.status().gpuError) console.log(`INFO  the graphics card was not used for this: ${vision.status().gpuError}`);
  }
} catch (e) {
  console.log('FAIL  ' + (e && e.message)); failed++;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
})();
