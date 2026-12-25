'use strict';
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

// ---------- binaries ----------
function unpacked(p) {
  return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}
function findBin(name) {
  const env = process.env['BCS_' + name.toUpperCase()];
  if (env && fs.existsSync(env)) return env;
  // The "arm64" Mac ffprobe inside ffprobe-static is really an Intel program, which needs Rosetta to run.
  const appleSilicon = process.platform === 'darwin' && process.arch === 'arm64';
  const bundled = name === 'ffmpeg' ? [() => require('ffmpeg-static')]
    : [...(appleSilicon ? [() => path.join(path.dirname(require.resolve('@ffprobe-installer/darwin-arm64/package.json')), 'ffprobe')] : []), () => require('ffprobe-static').path];
  for (const find of bundled) {
    try {
      const p = unpacked(find());
      if (p && fs.existsSync(p)) return p;
    } catch (_) { /* fall through */ }
  }
  const dirs = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  for (const dir of dirs) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return name; // fall back to PATH
}
const FFMPEG = findBin('ffmpeg');
const FFPROBE = findBin('ffprobe');

let encoderCache = null;
// Hardware H.264 encoders worth trying, best first. Listing an encoder is not enough (a PC without the
// matching GPU still lists it), so each one is test-encoded for a fraction of a second before it is chosen.
const HW_ENCODERS = process.platform === 'darwin' ? ['h264_videotoolbox']
  : process.platform === 'win32' ? ['h264_nvenc', 'h264_qsv', 'h264_amf'] : [];
function testEncoder(bin, codec) {
  return new Promise((resolve) => {
    execFile(bin, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=30:d=0.4', '-frames:v', '6', '-c:v', codec, '-pix_fmt', 'yuv420p', '-f', 'null', '-'],
      { timeout: 15000 }, (err) => resolve(!err));
  });
}
async function proxyEncoder() {
  if (encoderCache) return encoderCache;
  const bins = [FFMPEG];
  if (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/bin/ffmpeg')) bins.push('/opt/homebrew/bin/ffmpeg');
  for (const bin of bins) {
    for (const codec of HW_ENCODERS) {
      if (await testEncoder(bin, codec)) { encoderCache = { bin, codec }; return encoderCache; }
    }
  }
  encoderCache = { bin: FFMPEG, codec: 'libx264' };
  return encoderCache;
}

// ---------- probing ----------
function probe(file) {
  return new Promise((resolve, reject) => {
    execFile(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { maxBuffer: 1 << 26 }, (err, out, errOut) => {
      if (err) { const why = String(errOut || '').trim().split('\n').pop().replace(file, '').replace(/^[:\s]+/, ''); return reject(new Error(why || err.message)); }
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
  });
}

const FRIENDLY_AUDIO = {
  cabincamera: 'Cabin mic',
  wired1: 'Officer mic',
  wired2: 'Officer mic 2',
  front: 'Body mic',
  rear: 'Rear mic',
};
function friendlyAudio(name, idx) {
  const k = String(name || '').toLowerCase();
  return FRIENDLY_AUDIO[k] || (name ? name : `Audio ${idx + 1}`);
}

function summarize(file, stat, info, trackNames = []) {
  const v = (info.streams || []).find((s) => s.codec_type === 'video');
  const audio = (info.streams || []).filter((s) => s.codec_type === 'audio').map((s, i) => ({
    index: i,
    streamIndex: s.index,
    name: (s.tags && s.tags.name) || trackNames[i] || '',
    friendly: friendlyAudio((s.tags && s.tags.name) || trackNames[i], i),
    channels: s.channels,
    codec: s.codec_name,
    codecTag: s.codec_tag_string || '',
    handler: (s.tags && s.tags.handler_name) || '',
    rate: Number(s.sample_rate) || 0,
  }));
  const fmt = info.format || {};
  const encoder = (fmt.tags && fmt.tags.encoder) || (v && v.tags && v.tags.encoder) || '';
  const fr = (r) => { if (!r) return 0; const [a, b] = r.split('/').map(Number); return b ? a / b : 0; };
  return {
    summaryVersion: 4,
    path: file,
    name: path.basename(file),
    size: stat.size,
    mtimeMs: Math.round(stat.mtimeMs),
    duration: Number(fmt.duration) || 0,
    width: v ? v.width : 0,
    height: v ? v.height : 0,
    codec: v ? v.codec_name : '',
    fps: v ? fr(v.r_frame_rate) : 0,
    avgFps: v ? fr(v.avg_frame_rate) : 0,
    frames: v ? Number(v.nb_frames) || 0 : 0,
    variableFrameRate: !!(v && Math.abs(fr(v.r_frame_rate) - fr(v.avg_frame_rate)) > 0.01),
    audio,
    encoder,
    derivative: /handbrake/i.test(encoder),
    createdTag: (fmt.tags && fmt.tags.creation_time) || '',
  };
}

// An audio stream ffmpeg doesn't recognise (ffprobe reports its codec as missing, "none" or "unknown") can't be
// decoded, and asking ffmpeg to decode it fails the whole extraction. Some cameras write such a track beside the
// real ones, so those tracks are left out and reported instead.
const isDecodable = (a) => !!a && !!a.codec && a.codec !== 'none' && a.codec !== 'unknown';
const decodableAudio = (f) => ((f && f.audio) || []).filter(isDecodable);
const undecodableAudio = (f) => ((f && f.audio) || []).filter((a) => !isDecodable(a));

// ---------- scanning ----------
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.avi', '.mts', '.m2ts', '.wmv', '.webm']);

// Video formats the app does not open. They are reported, so a camera is never missing without a word.
const OTHER_VIDEO_EXT = new Set(['.asf', '.mpg', '.mpeg', '.ts', '.m2v', '.3gp', '.flv', '.f4v', '.vob', '.ogv', '.mxf', '.divx', '.264', '.h264', '.265', '.h265', '.hevc', '.dav', '.g64', '.g64x', '.ave', '.avc']);

// `skipped` (optional) collects { path, reason, detail } for everything that was left out.
function listVideos(root, maxDepth = 3, skipped = []) {
  const out = [];
  const walk = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { skipped.push({ path: dir, reason: 'folder', detail: e.code || e.message }); return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < maxDepth) walk(p, depth + 1); else skipped.push({ path: p, reason: 'depth' }); }
      else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) out.push(p);
      else if (OTHER_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) skipped.push({ path: p, reason: 'format' });
    }
  };
  walk(root, 0);
  return out.sort();
}

// A selection can mix files and folders; folders contribute the videos inside them.
// `skipped` (optional) collects what was left out, as in listVideos.
function expandPaths(paths, skipped = []) {
  const out = new Set();
  for (const p of paths) {
    let st; try { st = fs.statSync(p); } catch (_) { skipped.push({ path: p, reason: 'missing' }); continue; }
    if (st.isDirectory()) listVideos(p, 3, skipped).forEach((v) => out.add(v));
    else if (VIDEO_EXT.has(path.extname(p).toLowerCase()) && !path.basename(p).startsWith('.')) out.add(p);
    else skipped.push({ path: p, reason: 'format' });
  }
  return [...out].sort();
}
function commonDir(paths) {
  if (!paths.length) return '';
  const parts = paths.map((p) => path.dirname(path.resolve(p)).split(path.sep));
  let n = Math.min(...parts.map((x) => x.length)), i = 0;
  while (i < n && parts.every((x) => x[i] === parts[0][i])) i++;
  let common = parts[0].slice(0, i).join(path.sep) || path.sep;
  if (/^[A-Za-z]:$/.test(common)) common += path.sep; // a bare "C:" means "the current folder on C:", not its root
  return common;
}

// ---------- naming / grouping ----------
function prettyName(raw) {
  return raw.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim();
}

// "EvanDavick_202505262200_CG71-1-2.mp4" -> officer, minute stamp, unit
function parseName(file) {
  const base = path.basename(file, path.extname(file));
  const m = base.match(/^(.+?)_(\d{12})_(.+)$/);
  if (!m) return { officer: '', stamp: null, rest: base, unit: base, suffix: '' };
  const rest = m[3];
  const unit = rest.replace(/(-\d+)+$/, '');
  const suffix = rest.slice(unit.length).replace(/^-/, '');
  const s = m[2];
  const epoch = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12)) / 1000;
  return { officer: m[1], stamp: s, epoch, rest, unit, suffix };
}

function kindOf(unit) {
  if (/^BWC/i.test(unit) || /body/i.test(unit)) return 'bwc';
  if (/^(CG|ICV|CAR|VEH)/i.test(unit)) return 'incar';
  return 'other';
}

// `keep` (optional) holds what must not change once a case exists: `order` (camera ids in the order they were lettered),
// `groups` (the saved cameras, whose files keep their angle letter) and `added` (paths of videos added to the case later).
// Camera letters get cited, and local copies and face results are filed by angle, so new videos only ever go at the end.
function groupFiles(files, keep = {}) {
  const map = new Map();
  const added = new Set(keep.added || []);
  files = [...files.filter((f) => !added.has(f.path)), ...files.filter((f) => added.has(f.path))];
  for (const f of files) {
    const pn = parseName(f.path);
    let key = pn.stamp ? `${pn.officer}|${pn.stamp}|${pn.unit}` : `file|${f.name}`;
    // An added video that merely has the same plain name ("Video 1.mp4") as another is a different camera, not an angle of it.
    if (!pn.stamp && added.has(f.path) && map.has(key)) key = `file|${f.name}|${f.size}`;
    if (!map.has(key)) map.set(key, { key, pn, files: [] });
    map.get(key).files.push({ ...f, suffix: pn.suffix });
  }
  const groups = [];
  const savedAngles = new Map((keep.groups || []).map((g) => [g.key, new Map(g.files.map((f) => [`${f.name}|${f.size}`, f.angle]))]));
  for (const g of map.values()) {
    const kind = g.pn.stamp ? kindOf(g.pn.unit) : 'other';
    // order: originals first, then by resolution, then name
    g.files.sort((a, b) => (a.derivative - b.derivative) || ((b.width * b.height) - (a.width * a.height)) || a.name.localeCompare(b.name));
    const was = savedAngles.get(g.key) || new Map(), used = new Set();
    for (const f of g.files) { const a = was.get(`${f.name}|${f.size}`); f.angle = a && !used.has(a) ? a : null; if (f.angle) used.add(f.angle); }
    let next = 65;
    for (const f of g.files) if (!f.angle) { while (used.has(String.fromCharCode(next))) next++; f.angle = String.fromCharCode(next); used.add(f.angle); }
    g.files.sort((a, b) => (a.angle < b.angle ? -1 : 1));
    const durations = g.files.map((f) => f.duration);
    groups.push({
      id: require('crypto').createHash('sha1').update(g.key).digest('hex').slice(0, 10),
      key: g.key,
      officer: g.pn.officer ? prettyName(g.pn.officer) : '',
      unit: g.pn.unit,
      kind,
      nominalStart: g.pn.epoch || null,
      duration: Math.max(...durations),
      files: g.files,
    });
  }
  // stable order: officer, kind (in-car first), unit
  groups.sort((a, b) => a.officer.localeCompare(b.officer) || (a.kind === 'incar' ? -1 : 1) - (b.kind === 'incar' ? -1 : 1) || a.unit.localeCompare(b.unit));
  // cameras already in the case keep their place (and so their letter); the rest follow
  const rank = new Map((keep.order || []).map((id, i) => [id, i]));
  if (rank.size) groups.sort((a, b) => (rank.has(a.id) ? rank.get(a.id) : Infinity) - (rank.has(b.id) ? rank.get(b.id) : Infinity) || 0);
  // labels
  for (const g of groups) {
    const last = g.officer ? g.officer.split(' ').slice(-1)[0] : '';
    const kindLabel = g.kind === 'incar' ? 'In-car' : g.kind === 'bwc' ? 'Body camera' : '';
    g.label = [last, kindLabel].filter(Boolean).join(' · ') || g.files[0].name;
    g.sub = g.unit;
  }
  return groups;
}

// ---------- ffmpeg runner with progress ----------
function runFfmpeg(bin, args, { duration, onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-nostdin', '-hide_banner', '-v', 'error', '-progress', 'pipe:1', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
        if (m && duration && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / duration));
      }
    });
    p.stderr.on('data', (d) => { err += d.toString(); });
    const onAbort = () => { try { p.kill('SIGKILL'); } catch (_) { /* ignore */ } };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    p.on('error', reject);
    p.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) return reject(new Error('cancelled'));
      code === 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exited ${code}`));
    });
  });
}

module.exports = { FFMPEG, FFPROBE, probe, summarize, decodableAudio, undecodableAudio, listVideos, expandPaths, commonDir, groupFiles, runFfmpeg, proxyEncoder, parseName };
