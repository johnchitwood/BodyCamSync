'use strict';
// Local speech-to-text via whisper.cpp. Nothing leaves this computer.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const store = require('./store');
const casework = require('./casework');

const MODEL_NAME = 'ggml-large-v3-turbo-q5_0.bin';
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/' + MODEL_NAME;
const VAD_NAME = 'ggml-silero-v5.1.2.bin';
const VAD_URL = 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/' + VAD_NAME;
const CACHE_VERSION = 3;

function modelsDir() { const d = path.join(store.baseDir(), 'models'); fs.mkdirSync(d, { recursive: true }); return d; }

// Engines, best first. On Windows the build ships two: whisper-cli-gpu.exe (Vulkan: NVIDIA, AMD or Intel graphics)
// and whisper-cli.exe (processor only). On a Mac the one engine uses the GPU (Metal) unless told -ng.
// Set BCS_NO_GPU=1 to force the processor.
function findFile(cands) { return cands.filter(Boolean).find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || null; }
function engineCandidates(exe) {
  const plat = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
  return [
    process.resourcesPath && path.join(process.resourcesPath, 'bin', exe),
    path.join(__dirname, '..', '..', 'resources', plat, exe),
  ];
}
function findEngine() {
  const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  return findFile([
    process.env.BCS_WHISPER,
    ...engineCandidates(exe),
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli'] : []),
  ]);
}
function findGpuEngine() {
  if (process.env.BCS_WHISPER_GPU) return findFile([process.env.BCS_WHISPER_GPU]);
  return process.platform === 'win32' ? findFile(engineCandidates('whisper-cli-gpu.exe')) : null;
}

// What to try, in order. Each attempt is { bin, args, gpu }. A failed GPU attempt falls through to the processor.
let gpuFailed = null; // reason the GPU last failed in this session; the processor is used from then on
let lastDevice = null; // what the last successful run actually used, from the engine's own log
function attempts() {
  const cpu = findEngine(), gpu = findGpuEngine();
  const noGpu = process.env.BCS_NO_GPU === '1' || !!gpuFailed;
  const out = [];
  if (!noGpu && gpu) out.push({ bin: gpu, args: [], gpu: true });
  if (cpu) {
    if (!noGpu && !gpu && process.platform === 'darwin') out.push({ bin: cpu, args: [], gpu: true });
    out.push({ bin: cpu, args: ['-ng'], gpu: false });
  } else if (gpu) out.push({ bin: gpu, args: ['-ng'], gpu: false }); // the GPU build also runs on the processor
  return out;
}

function status() {
  const md = modelsDir();
  const model = path.join(md, MODEL_NAME), vad = path.join(md, VAD_NAME);
  const plan = attempts();
  return {
    engine: plan.length ? plan[0].bin : null,
    gpu: plan.length ? plan[0].gpu : false, // whether the next run will try the graphics card first
    gpuFailed, lastDevice,
    model: fs.existsSync(model) ? model : null, vad: fs.existsSync(vad) ? vad : null, modelName: MODEL_NAME, modelSizeMB: 574,
  };
}

// ---------- model download ----------
function download(url, dest, onProgress, signal, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'BodyCamSync' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).href, dest, onProgress, signal, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`Download failed (HTTP ${res.statusCode})`)); }
      const total = Number(res.headers['content-length']) || 0;
      const tmp = dest + '.part';
      const out = fs.createWriteStream(tmp);
      let n = 0, last = 0;
      res.on('data', (d) => { n += d.length; const t = Date.now(); if (total && t - last > 250) { last = t; onProgress(n / total); } });
      res.pipe(out);
      out.on('finish', () => { fs.renameSync(tmp, dest); resolve(); });
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    if (signal) signal.addEventListener('abort', () => req.destroy(new Error('cancelled')), { once: true });
  });
}

async function downloadModels(emit) {
  const md = modelsDir();
  const jobs = [[VAD_URL, path.join(md, VAD_NAME), 0, 0.02], [MODEL_URL, path.join(md, MODEL_NAME), 0.02, 1]];
  try {
    for (const [url, dest, a, b] of jobs) {
      if (fs.existsSync(dest)) continue;
      await download(url, dest, (p) => emit({ state: 'downloading', pct: a + (b - a) * p }));
    }
    emit({ state: 'ready', pct: 1 });
  } catch (e) { emit({ state: 'error', error: e.message }); }
}

// ---------- parsing ----------
const NOISE = [/^\[?\s*(blank[_ ]audio|silence|music|noise|inaudible)\s*\]?$/i, /^\(.*\)$/, /^\[.*\]$/, /^[♪♫\s.\-–—]+$/, /thank(s| you)( so much)? for (watching|listening)/i, /subscribe to (the|my|our)/i, /^you$/i, /^thank you\.?$/i, /^bye\.?$/i, /please (like|subscribe)/i, /amara\.org|subtitles by/i];

const MARKER = /^\[_[A-Za-z]+(?:_\d+)?_?\]$/;
const MARKER_G = /\[_[A-Za-z]+(?:_\d+)?_?\]/g;

function parseWhisperJson(json) {
  const out = [];
  for (const seg of json.transcription || []) {
    // whisper's internal markers ([_TT_1157], [_BEG_], <|...|>) are not speech
    const text = String(seg.text || '').replace(MARKER_G, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const from = seg.offsets ? seg.offsets.from / 1000 : 0;
    const to = seg.offsets ? seg.offsets.to / 1000 : from;
    // group sub-word tokens into words with their probabilities
    const words = [];
    let psum = 0, pn = 0;
    for (const tk of seg.tokens || []) {
      const t = String(tk.text || '');
      if (!t.trim() || MARKER.test(t.trim()) || /^<\|.*\|>$/.test(t.trim())) continue;
      const p = typeof tk.p === 'number' ? tk.p : 1;
      psum += p; pn++;
      if (/^\s/.test(t) || !words.length) words.push([t.trim(), p, p]);
      else { const w = words[words.length - 1]; w[0] += t; w[1] = Math.min(w[1], p); }
    }
    out.push({ s: from, e: to, text, conf: pn ? Math.round((psum / pn) * 100) / 100 : 1, w: words.map((w) => [w[0], Math.round(w[1] * 100) / 100]) });
  }
  return out;
}

// Whisper invents text over silence and noise, with some common signatures: stock phrases, and the same line over
// and over. The same words can also be real ("Stop. Stop. Stop."), so nothing with words in it is thrown away:
// these lines go to `omitted` with the reason, and the transcript shows them marked for checking.
// `segments` keeps its numbering, because saved corrections refer to it.
const EMPTY = [/^\[?\s*(blank[_ ]audio|silence)\s*\]?$/i, /^[♪♫\s.\-–—]+$/];
function clean(segs) {
  const out = [], omitted = [];
  let dropped = 0; // nothing but silence markers or punctuation
  for (const s of segs) {
    if (EMPTY.some((re) => re.test(s.text))) { dropped++; continue; }
    if (NOISE.some((re) => re.test(s.text))) { omitted.push({ ...s, reason: 'phrase' }); continue; }
    const prev = out[out.length - 1];
    const prev2 = out[out.length - 2];
    const norm = (t) => t.toLowerCase().replace(/[^\p{L}\p{M}\p{N} ]/gu, '').trim();
    if (prev && norm(prev.text) === norm(s.text) && prev2 && norm(prev2.text) === norm(s.text)) { omitted.push({ ...s, reason: 'repeat' }); continue; } // repetition loop
    out.push(s);
  }
  return { segments: out, omitted, dropped };
}

// ---------- running ----------
let current = null; // { ac, child }

// whisper.cpp logs "whisper_backend_init_gpu: using <device> backend" when it picks a graphics card,
// and "no GPU found" when it falls back to the processor by itself.
function deviceFromLog(log, gpu) {
  if (!gpu) return { gpu: false, name: 'processor' };
  const m = log.match(/whisper_backend_init_gpu: using (.+?) backend/);
  if (m && !/no GPU found/.test(log)) {
    const dev = m[1].trim();
    if (/^MTL/.test(dev)) return { gpu: true, name: 'Apple graphics (Metal)' };
    const vk = dev.match(/^Vulkan(\d+)$/);
    if (vk) { // the Vulkan backend may also log the card's model ("ggml_vulkan: 0 = <name> (<driver>) | ...")
      const card = log.match(new RegExp('ggml_vulkan: ' + vk[1] + ' = (.+?) \\('));
      return { gpu: true, name: card ? card[1].trim() + ' (Vulkan)' : 'graphics card (Vulkan)' };
    }
    return { gpu: true, name: dev };
  }
  return { gpu: false, name: 'processor (no usable graphics card found)' };
}

function runEngine(attempt, args, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(attempt.bin, [...args, ...attempt.args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    const onData = (d) => {
      const s = d.toString(); log += s;
      if (log.length > 1e6) log = log.slice(-5e5);
      const m = s.match(/progress\s*=\s*(\d+)%/g);
      if (m) { const last = m[m.length - 1].match(/(\d+)%/); onProgress(Number(last[1]) / 100); }
    };
    child.stderr.on('data', onData); child.stdout.on('data', onData);
    const abort = () => { try { child.kill('SIGKILL'); } catch (_) { /* ignore */ } };
    if (signal) signal.addEventListener('abort', abort, { once: true });
    child.on('error', (e) => { if (signal) signal.removeEventListener('abort', abort); reject(e); });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', abort);
      if (signal && signal.aborted) return reject(new Error('cancelled'));
      if (code !== 0) return reject(new Error((log.trim().split('\n').slice(-3).join(' ') || `Engine exited with code ${code}`)));
      resolve(log);
    });
  });
}

async function transcribeWav(wav, lang, onProgress, signal, onDevice) {
  const st = status();
  if (!st.engine) throw new Error('The transcription engine is not installed.');
  if (!st.model) throw new Error('The speech model has not been downloaded yet.');
  const tmpBase = path.join(path.dirname(wav), 'tr_' + path.basename(wav, '.wav'));
  const args = ['-m', st.model, '-f', wav, '-l', lang, '--output-json-full', '--output-file', tmpBase, '--print-progress', '--max-context', '0', '--suppress-nst', '--max-len', '110', '--split-on-word', '-t', '6'];
  if (st.vad) args.push('--vad', '--vad-model', st.vad);
  const plan = attempts();
  let lastErr = null;
  for (let i = 0; i < plan.length; i++) {
    const a = plan[i];
    if (signal && signal.aborted) throw new Error('cancelled');
    fs.rmSync(tmpBase + '.json', { force: true });
    if (onDevice) onDevice({ gpu: a.gpu, name: a.gpu ? 'graphics card' : 'processor', starting: true });
    try {
      const log = await runEngine(a, args, onProgress, signal);
      let json;
      try { json = JSON.parse(fs.readFileSync(tmpBase + '.json', 'utf8')); } catch (e) { throw new Error('Could not read the engine output: ' + e.message); }
      fs.rmSync(tmpBase + '.json', { force: true });
      lastDevice = deviceFromLog(log, a.gpu);
      if (onDevice) onDevice(lastDevice);
      return json;
    } catch (e) {
      if (e.message === 'cancelled') throw e;
      lastErr = e;
      // A graphics card that fails (missing or old driver, out of video memory) is not tried again this session.
      if (a.gpu && i < plan.length - 1) { gpuFailed = lastErr.message; onProgress(0); continue; }
      throw lastErr;
    }
  }
  throw lastErr || new Error('The transcription engine is not installed.');
}

function trackList(project) {
  const out = [];
  for (const g of project.groups) for (const t of g.tracks || []) if (!t.silent && t.wav && fs.existsSync(t.wav)) out.push({ g, t });
  return out;
}

// Each microphone has one chosen language (English unless changed). Transcripts in other languages are kept in their
// own files, with their own corrections, so switching back and forth never loses either one.
const langCode = (v) => (/^(auto|[a-z]{2,3})$/.test(String(v || '')) ? String(v) : 'en');
function langOf(langs, g, t) { return langCode((langs || {})[`${g.id}_${t.index}`]); }
const editKey = (groupId, track, lang) => `${groupId}_${track}${lang && lang !== 'en' ? '@' + lang : ''}`;
function cachePath(projectId, g, t, lang) { const d = path.join(store.dir(projectId), 'transcripts'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${g.id}_${t.index}${lang === 'en' ? '' : '.' + lang}.json`); }
function trackKey(t, lang) { let sz = 0; try { sz = fs.statSync(t.wav).size; } catch (_) { /* ignore */ } return `${CACHE_VERSION}|${MODEL_NAME}|${sz}${lang === 'en' ? '' : '|' + lang}`; }

// A transcript is current if it was made from this audio with this model. Its key may carry a suffix (see newKey).
const isCurrent = (c, t, lang = 'en') => { const k = trackKey(t, lang); return !!c && typeof c.key === 'string' && (c.key === k || c.key.startsWith(k + '|')); };
// Made by a version that threw lines away instead of keeping them
const isIncomplete = (c) => !Array.isArray(c.omitted) && c.dropped > 0;
// Corrections are tied to a transcript's key. Making it again keeps the key only if every line came out the same,
// so a correction can never land on a different line.
function newKey(old, segments, t, lang = 'en') {
  if (!isCurrent(old, t, lang)) return trackKey(t, lang);
  const same = old.segments.length === segments.length && old.segments.every((s, i) => s.text === segments[i].text && s.s === segments[i].s && s.e === segments[i].e);
  return same ? old.key : `${trackKey(t, lang)}|${Date.now()}`;
}

// redo: also make transcripts again that an older version left lines out of
async function transcribeProject(projectId, emit, { redo = false } = {}) {
  if (current) return;
  const project = store.load(projectId);
  if (!project) return;
  const ac = new AbortController();
  current = { ac, id: projectId };
  const list = trackList(project);
  const { langs } = casework.load(projectId);
  const totalDur = list.reduce((a, { g }) => a + (g.files[0].duration || 0), 0) || 1;
  let doneDur = 0;
  try {
    for (const { g, t } of list) {
      if (ac.signal.aborted) break;
      const lang = langOf(langs, g, t);
      const file = cachePath(projectId, g, t, lang);
      const dur = g.files[0].duration || 0;
      let cached = null;
      try { cached = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* none */ }
      if (isCurrent(cached, t, lang) && !(redo && isIncomplete(cached))) { doneDur += dur; emit({ groupId: g.id, track: t.index, state: 'done', overall: doneDur / totalDur, cached: true }); continue; }
      emit({ groupId: g.id, track: t.index, state: 'running', pct: 0, overall: doneDur / totalDur });
      try {
        let device = null;
        const json = await transcribeWav(t.wav, lang, (p) => emit({ groupId: g.id, track: t.index, state: 'running', pct: p, overall: (doneDur + dur * p) / totalDur, device }), ac.signal, (d) => { device = d; });
        const { segments, omitted, dropped } = clean(parseWhisperJson(json));
        fs.writeFileSync(file, JSON.stringify({ key: newKey(cached, segments, t, lang), model: MODEL_NAME, lang, heard: (json.result && json.result.language) || null, at: Date.now(), device: device && device.name, dropped, omitted, segments }));
        doneDur += dur;
        emit({ groupId: g.id, track: t.index, state: 'done', overall: doneDur / totalDur, device });
      } catch (e) {
        if (e.message === 'cancelled') { emit({ groupId: g.id, track: t.index, state: 'cancelled' }); break; }
        emit({ groupId: g.id, track: t.index, state: 'error', error: e.message });
        break;
      }
    }
  } finally { current = null; }
  emit({ state: 'finished', overall: 1 });
}

// Stops this case's job. Returns whether there was one.
function cancel(id) { const mine = busy(id); if (mine) current.ac.abort(); return mine; }
const busy = (id) => !!current && current.id === id;
const busyElsewhere = (id) => !!current && current.id !== id; // one case at a time

function getTranscripts(projectId) {
  const project = store.load(projectId);
  if (!project) return { tracks: [] };
  const tracks = [];
  const { langs } = casework.load(projectId);
  for (const { g, t } of trackList(project)) {
    const lang = langOf(langs, g, t);
    try {
      const c = JSON.parse(fs.readFileSync(cachePath(projectId, g, t, lang), 'utf8'));
      if (isCurrent(c, t, lang)) tracks.push({ groupId: g.id, track: t.index, lang, heard: c.heard || null, friendly: t.friendly, key: c.key, segments: c.segments, omitted: c.omitted || [], leftOut: isIncomplete(c) ? c.dropped : 0 });
    } catch (_) { /* not transcribed yet */ }
  }
  const audioMinutes = Math.round(trackList(project).reduce((a, { g }) => a + (g.files[0].duration || 0), 0) / 60);
  return { tracks, expected: trackList(project).length, audioMinutes, running: busy(projectId) };
}

module.exports = { editKey, clean, newKey, deviceFromLog, status, downloadModels, transcribeProject, cancel, busyElsewhere, getTranscripts };
