'use strict';
// Starts the finished Mac app from its disk image and takes it through a small made-up case: two cameras with a spoken
// conversation, synced, transcribed and looked through, with a picture of the main tabs. Used by the build workflow.
//   node scripts/check-mac-app.js     (macOS only; writes to mac-check/)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const media = require('../src/main/media');

const root = path.join(__dirname, '..'), out = path.join(root, 'mac-check');
fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-mac-')), ev = path.join(tmp, 'Traffic stop'), vol = path.join(tmp, 'volume');
fs.mkdirSync(ev); fs.mkdirSync(vol);
const ff = (args) => execFileSync(media.FFMPEG, ['-v', 'error', '-y', ...args]);

const say = path.join(tmp, 'say.aiff');
execFileSync('say', ['-o', say, 'Good evening. Do you know why I stopped you tonight? [[slnc 1500]] No sir, I do not. [[slnc 1500]] You were speeding. Have you had anything to drink tonight? [[slnc 1500]] I had one beer with dinner. [[slnc 1500]] Can I search your car? [[slnc 1500]] No, I do not consent to a search. [[slnc 1500]] You have the right to remain silent.']);
const wav = path.join(tmp, 's.wav');
ff(['-i', say, '-f', 'lavfi', '-i', 'anoisesrc=d=60:c=pink:a=0.004:seed=3', '-filter_complex', '[0]aresample=48000,adelay=6000:all=1,apad[a];[1]aresample=48000[b];[a][b]amix=2:duration=shortest:normalize=0', '-t', '60', '-ac', '1', wav]);
for (const [name, at, colour] of [['Officer Reed', 0, 'navy'], ['Officer Diaz', 4, 'maroon']]) ff(['-f', 'lavfi', '-i', `color=c=${colour}:s=1280x720:r=30:d=50`, '-ss', String(at), '-t', '50', '-i', wav, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(ev, `${name}.mp4`)]);

const script = `(async () => {
  const b = window.bcs, w = (ms) => new Promise((r) => setTimeout(r, ms)), R = { errors: [], steps: [] };
  const save = () => b.invoke('debug:write', ${JSON.stringify(path.join(out, 'result.json'))}, JSON.stringify(R, null, 2));
  const step = async (s) => { R.steps.push(s); await save(); };
  window.addEventListener('error', (e) => R.errors.push(e.message)); window.addEventListener('unhandledrejection', (e) => R.errors.push(String((e.reason && e.reason.stack) || e.reason)));
  const until = async (what, fn, secs) => { for (let i = 0; i < secs * 2; i++) { const v = await fn(); if (v) return v; await w(500); } throw new Error('Timed out: ' + what); };
  const shot = (n) => b.invoke('debug:capture', ${JSON.stringify(out)} + '/' + n + '.png');
  try {
    await until('window', () => window.BCS && window.BCS.autotestReady, 20); await shot('welcome');
    window.BCS.app.openFolder(${JSON.stringify(ev)});
    await until('case opened', () => document.querySelector('#app').dataset.view === 'workspace', 120);
    const S = window.BCS.app.S, id = S.project.id;
    R.offset = Math.abs(S.project.groups[0].start - S.project.groups[1].start); await step('opened');
    let end = null; b.on('speakers:model', (m) => { if (m.state === 'ready' || m.state === 'error') end = m; });
    b.invoke('speakers:downloadModels'); await until('speaker models', () => end, 200); if (end.error) throw new Error(end.error);
    let spk = false; b.on('speakers:progress', (m) => { if (m.error) R.errors.push('speakers: ' + m.error); if (m.state === 'finished') spk = true; });
    b.invoke('speakers:start', id); await until('speakers', () => spk, 200);
    R.speakers = Object.keys(await b.invoke('speakers:get', id)).length; await step('speakers identified');
    end = null; b.on('transcript:model', (m) => { if (m.state === 'ready' || m.state === 'error') end = m; });
    b.invoke('transcript:downloadModel'); await until('speech model', () => end, 400); if (end.error) throw new Error(end.error); await step('speech model');
    let done = false; b.on('transcript:progress', (m) => { if (m.error) R.errors.push(m.error); if (m.state === 'finished') done = true; });
    b.invoke('transcript:start', id); await until('transcript', () => done, 600);
    const st = await b.invoke('transcript:status'); R.speech = { device: st.lastDevice, gpuFailed: st.gpuFailed };
    R.text = (await b.invoke('transcript:get', id)).tracks.map((t) => t.segments.map((s) => s.text).join(' ')); await step('transcribed');
    end = null; b.on('vision:model', (m) => { if (m.state === 'ready' || m.state === 'error') end = m; });
    b.invoke('vision:downloadModels'); await until('Find models', () => end, 200); if (end.error) throw new Error(end.error);
    let seen = null; b.on('vision:progress', (m) => { if (m.state === 'finished') seen = m; });
    b.invoke('vision:start', id, S.cams.map((c) => c.id + '_' + c.angle)); await until('Find', () => seen, 400);
    const v = await b.invoke('vision:status'); R.find = { failed: seen.failed, gpu: v.gpu, gpuError: v.gpuError }; await step('looked through');
    await until('local copies', () => S.cams.every((c) => c.usingProxy), 120); R.localCopies = true;
    S.engine.seek(20); await w(1500);
    for (const t of ['transcript', 'analysis', 'find', 'files']) { window.BCS.app.selectTab(t); await w(1200); await shot(t); }
    await step('finished');
  } catch (e) { R.errors.push(String(e.stack || e)); await shot('failed'); await save(); }
  await b.invoke('debug:quit');
})();`;
fs.writeFileSync(path.join(tmp, 'auto.js'), script);

// The virtual graphics of a hosted build machine ("Apple Paravirtual device") can hang on the speech engine. Runs the
// app's own engine by itself first. Only on such a machine, and only if it gets stuck there, is the app then checked on
// the processor. On real Apple graphics a failure here is a failure.
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin'; // as in src/main/transcribe.js
let speech = '';
function speechOnGraphics(app) {
  const engine = path.join(app, 'Contents', 'Resources', 'bin', 'whisper-cli'), model = path.join(tmp, 'model.bin'), wav16 = path.join(tmp, 's16.wav');
  execFileSync('curl', ['-fsSL', '--retry', '3', '-o', model, MODEL_URL], { stdio: 'inherit' });
  ff(['-i', wav, '-ar', '16000', '-ac', '1', wav16]);
  const time = (args) => {
    const t = Date.now(), r = spawnSync(engine, ['-m', model, '-f', wav16, '-t', '6', ...args], { timeout: 150000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 1 << 26 });
    return { ok: r.status === 0 && /consent/i.test(r.stdout), secs: Math.round((Date.now() - t) / 1000), log: r.stderr || '' };
  };
  const gpu = time([]), cpu = time(['-ng']);
  const name = (gpu.log.match(/(?:picking default device|GPU name|found device):\s*(.+)/) || [])[1] || 'unknown';
  speech = `speech engine by itself: graphics (${name}) ${gpu.ok ? 'worked' : 'did not finish'} in ${gpu.secs} s, processor ${cpu.ok ? 'worked' : 'did not finish'} in ${cpu.secs} s`;
  console.log(speech);
  if (!gpu.ok) console.log(gpu.log.split('\n').slice(-25).join('\n'));
  if (!cpu.ok) bad.push('the speech engine does not work on the processor');
  if (!gpu.ok && !/paravirtual/i.test(gpu.log)) bad.push('the speech engine does not work on the graphics');
  return gpu.ok;
}

let bad = [];
execFileSync('hdiutil', ['attach', path.join(root, 'dist', 'BodyCamSync-TEST-Mac.dmg'), '-nobrowse', '-readonly', '-mountpoint', vol], { stdio: 'inherit' });
try {
  const app = path.join(tmp, 'BodyCamSync Test.app');
  execFileSync('ditto', [path.join(vol, 'BodyCamSync Test.app'), app]);
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  const { BCS_WHISPER, ...env } = process.env; // eslint-disable-line no-unused-vars
  if (!speechOnGraphics(app)) env.BCS_NO_GPU = '1';
  try { execFileSync(path.join(app, 'Contents', 'MacOS', 'BodyCamSync Test'), [], { env: { ...env, BCS_DEBUG: '1', BCS_AUTOTEST: path.join(tmp, 'auto.js') }, stdio: 'inherit', timeout: 25 * 60000 }); } catch (e) { bad.push('app: ' + e.message.split('\n')[0]); }
} finally { try { execFileSync('hdiutil', ['detach', vol, '-force']); } catch (_) { /* the machine is discarded */ } }

let R = { errors: ['the app wrote no result'], steps: [] };
try { R = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')); } catch (_) { /* reported below */ }
console.log(JSON.stringify(R, null, 2));
bad.push(...R.errors);
if (!R.steps.includes('finished')) bad.push('did not finish');
if (!(Math.abs(R.offset - 4) < 0.02)) bad.push(`offset ${R.offset}, expected 4`);
if (!(R.text || []).some((t) => /consent/i.test(t) && /stopped you/i.test(t))) bad.push('the transcript is missing what was said');
if (R.steps.includes('speakers identified') && R.speakers !== 2) bad.push(`speakers were identified on ${R.speakers} of 2 cameras`);
if (R.find && R.find.failed && R.find.failed.length) bad.push('Find failed: ' + JSON.stringify(R.find.failed));
const data = path.join(os.homedir(), 'Library', 'Application Support');
if (!fs.existsSync(path.join(data, 'BodyCamSync Test', 'projects')) || fs.existsSync(path.join(data, 'BodyCamSync'))) bad.push('data is not in its own folder');
console.log(speech);
console.log(bad.length ? 'FAIL\n' + bad.join('\n') : 'PASS  the Mac app opens, syncs, transcribes and looks through a case');
process.exit(bad.length ? 1 : 0);
