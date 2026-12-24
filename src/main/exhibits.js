'use strict';
// Clips and still images for exhibits. Always made from the ORIGINAL file, never from a 720p local copy, and
// never written over an original or into a folder that is scanned as a case.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const media = require('./media');
const store = require('./store');
const casework = require('./casework');
const verify = require('./verify');

const ff = (n) => Math.max(0, n).toFixed(6);
const hms = (t) => {
  const ms = Math.round(Math.max(0, t) * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`;
};

// Find the camera file inside the saved case, so the window can only ever name files that belong to it.
function source(id, camId, angle, trackIndex) {
  const project = store.load(id);
  const g = project && project.groups.find((x) => x.id === camId);
  const f = g && g.files.find((x) => x.angle === angle);
  if (!f) throw new Error('That camera is not part of this case.');
  if (!fs.existsSync(f.path)) throw new Error('The original video isn’t reachable. Is the drive connected?');
  const track = trackIndex == null ? null : (g.tracks || []).find((t) => t.index === trackIndex && !t.silent);
  let audio = null;
  if (track) {
    // another angle of the same camera can hold the sound
    const af = f.audio[track.index] ? f : g.files.find((x) => x.name === g.audioSource);
    if (af && fs.existsSync(af.path)) audio = { file: af, index: track.index, friendly: track.friendly };
  }
  return { project, g, f, audio };
}

function probeJson(args) {
  return new Promise((resolve, reject) => execFile(media.FFPROBE, ['-v', 'error', '-print_format', 'json', ...args], { maxBuffer: 1 << 28 }, (err, out) => {
    if (err) return reject(err);
    try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
  }));
}

// Size of the picture as shown: square pixels, turned the right way up, and even (H.264 needs even sizes).
async function dims(file) {
  const info = await media.probe(file);
  const v = (info.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error('This file has no picture.');
  const [n, d] = String(v.sample_aspect_ratio || '1:1').split(':').map(Number);
  let w = v.width * (n && d ? n / d : 1), h = v.height;
  const rot = ((v.side_data_list || []).find((s) => s.rotation != null) || {}).rotation || 0;
  if (Math.abs(rot) % 180 === 90) [w, h] = [h, w];
  const even = (x) => Math.max(2, Math.round(x / 2) * 2);
  return { width: even(w), height: even(h), startTime: Number((info.format || {}).start_time) || 0 };
}
async function dimsFor(id, camId, angle) { const { f } = source(id, camId, angle, null); const d = await dims(f.path); return { width: d.width, height: d.height }; }

// Presentation times (from the start of the file) of the frames, or only the keyframes, at or before `t`.
async function lastBefore(file, t, startTime, keyframes) {
  for (const back of [2, 12, 60, 600, Infinity]) {
    const a = Math.max(0, t - back), b = t + 0.05;
    // packets are read rather than decoded frames; it is far quicker and gives the same times
    const j = await probeJson(['-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-read_intervals', `${ff(a + startTime)}%${ff(b + startTime + 0.5)}`, file]);
    const times = (j.packets || []).filter((p) => p.pts_time != null && (!keyframes || /K/.test(p.flags || ''))).map((p) => Number(p.pts_time) - startTime).filter((x) => x <= t + 0.001 && x >= -0.001);
    if (times.length) return Math.max(...times);
    if (a === 0) break;
  }
  return 0;
}

const inside = (dir, p) => { const r = path.relative(path.resolve(dir), path.resolve(p)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const samePath = (a, b) => (process.platform === 'linux' ? path.resolve(a) === path.resolve(b) : path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase());
// Why `dest` can't be used, or null if it can.
function badDestination(project, dest, isVideo) {
  for (const g of project.groups) for (const f of g.files) if (samePath(f.path, dest)) return 'That is one of the original files. Choose another name.';
  if (isVideo && !project.selection && inside(project.folder, dest)) return 'That is inside the case’s video folder, where the clip would be picked up as another camera. Choose a folder outside it.';
  return null;
}

function writeRecord(dest, lines) {
  const p = dest.replace(/\.[^.]+$/, '') + ' - record.txt';
  fs.writeFileSync(p, lines.filter((l) => l != null).join('\r\n') + '\r\n', 'utf8');
  return p;
}
// Facts about where an exhibit came from. Bookmark titles and notes are never included.
async function provenance({ project, f, audio, dest, id, what, version, clock }) {
  const { fingerprints } = casework.load(id);
  const base = verify.baselineFor(fingerprints, f.path, verify.casePaths(project));
  return [
    `EXHIBIT RECORD`, '',
    `Exported file: ${path.basename(dest)}`,
    `SHA-256 of exported file: ${await verify.sha256(dest)}`,
    `Exported: ${new Date().toLocaleString()}`, '',
    `Source file: ${f.name}`,
    `Source size: ${f.size} bytes`,
    base ? `SHA-256 of source file (recorded ${new Date(base.at).toLocaleString()}): ${base.sha256}` : 'SHA-256 of source file: not recorded (use Files, Fingerprint originals)',
    f.derivative ? 'Note: the source file itself appears to have been re-encoded after it left the camera system.' : null,
    audio ? `Sound: ${audio.friendly}${audio.file !== f ? ` (from ${audio.file.name})` : ''}` : null, '',
    ...what,
    clock || null, '',
    `Made with BodyCamSync ${version || ''}. The source file was opened read-only.`,
  ];
}

let current = null;
const cancel = () => { if (current) current.abort(); };

// opts: { camId, angle, track, from, to (file seconds), mode: 'exact' | 'copy', strip: { height, images: [{ dur, png }] }, record, clock }
async function clip(id, dest, opts, emit, version) {
  if (current) throw new Error('Another export is still running.');
  const { project, f, audio } = source(id, opts.camId, opts.angle, opts.track);
  const bad = badDestination(project, dest, true);
  if (bad) throw new Error(bad);
  const from = Math.max(0, Math.min(Number(opts.from) || 0, f.duration)), to = Math.max(0, Math.min(Number(opts.to) || 0, f.duration));
  if (to - from < 0.1) throw new Error('The clip is empty. Set an end point after the start point.');
  const ac = new AbortController();
  current = ac;
  const ext = path.extname(dest);
  const part = dest.slice(0, dest.length - ext.length) + '.part' + ext;
  let tmp = null;
  try {
    const d = await dims(f.path);
    const copy = opts.mode === 'copy';
    const sep = audio && audio.file !== f;
    const args = ['-y'];
    let start = from;
    if (copy) {
      // An unaltered copy can only begin on a keyframe, so it starts at the last one before the chosen point.
      start = await lastBefore(f.path, from, d.startTime, true);
      const ss = start > 0 ? ['-ss', ff(start + 0.002)] : [];
      args.push(...ss, '-i', f.path);
      if (sep) args.push(...ss, '-i', audio.file.path);
      args.push('-t', ff(to - start), '-map', '0:v:0');
      if (audio) args.push('-map', `${sep ? 1 : 0}:a:${audio.index}`);
      args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero', part);
    } else {
      args.push('-ss', ff(from), '-i', f.path);
      let n = 1, ai = 0;
      if (sep) { args.push('-ss', ff(from), '-i', audio.file.path); ai = n++; }
      let filter = `[0:v:0]scale=${d.width}:${d.height}:flags=lanczos,setsar=1`;
      const strip = opts.strip && opts.strip.images && opts.strip.images.length ? opts.strip : null;
      if (strip) {
        // The caption strip sits below the picture, so nothing in the footage is covered.
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-clip-'));
        const list = ['ffconcat version 1.0'];
        strip.images.forEach((im, i) => { fs.writeFileSync(path.join(tmp, `s${i}.png`), Buffer.from(im.png)); list.push(`file s${i}.png`, `duration ${ff(im.dur)}`); });
        list.push(`file s${strip.images.length - 1}.png`);
        fs.writeFileSync(path.join(tmp, 'list.txt'), list.join('\n') + '\n');
        args.push('-f', 'concat', '-safe', '0', '-i', path.join(tmp, 'list.txt'));
        const h = Math.max(2, Math.round(strip.height / 2) * 2);
        filter += `,pad=${d.width}:${d.height + h}:0:0:color=black[p];[p][${n}:v]overlay=0:${d.height}:eof_action=repeat`;
      }
      args.push('-filter_complex', filter + '[v]', '-map', '[v]');
      if (audio) args.push('-map', `${ai}:a:${audio.index}`, '-c:a', 'aac', '-b:a', '192k');
      args.push('-t', ff(to - from), '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p', '-fps_mode', 'vfr',
        '-map_metadata', '-1', '-metadata', `comment=Excerpt of ${f.name}`, '-movflags', '+faststart', part);
    }
    await media.runFfmpeg(media.FFMPEG, args, { duration: to - start, signal: ac.signal, onProgress: (p) => emit({ state: 'running', pct: p }) });
    fs.renameSync(part, dest);
    let record = null;
    if (opts.record) {
      record = writeRecord(dest, await provenance({ project, f, audio, dest, id, version, clock: opts.clock, what: [
        `Excerpt: ${hms(start)} to ${hms(to)} of the source file (hh:mm:ss.mmm from its start)`,
        copy ? `Method: copied without re-encoding. The picture and sound data are unchanged from the source file. A copy can only begin on a keyframe, so it starts ${(from - start).toFixed(3)} s before the chosen point (${hms(from)}).`
          : 'Method: re-encoded (H.264 video, AAC sound) so the clip starts and ends exactly at the chosen points. No picture or sound enhancement was applied.',
        !copy && opts.strip ? 'A caption strip was added below the picture. It does not cover any of the footage.' : null,
      ] }));
    }
    casework.update(id, (c) => { c.exhibits.push({ at: Date.now(), kind: 'clip', file: dest, source: f.name, camId: opts.camId, from: start, to, mode: copy ? 'copy' : 'exact' }); });
    return { file: dest, record, start, to };
  } finally {
    current = null;
    fs.rmSync(part, { force: true });
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// opts: { camId, angle, at (file seconds), strip: { height, png }, record, clock }
async function still(id, dest, opts, version) {
  const { project, f } = source(id, opts.camId, opts.angle, null);
  const bad = badDestination(project, dest, false);
  if (bad) throw new Error(bad);
  const d = await dims(f.path);
  // the frame on screen is the last one that started at or before this moment
  const t = await lastBefore(f.path, Math.max(0, Number(opts.at) || 0), d.startTime, false);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-still-'));
  try {
    const args = ['-y', ...(t > 0.001 ? ['-ss', ff(t - 0.0005)] : []), '-i', f.path];
    let filter = `[0:v:0]scale=${d.width}:${d.height}:flags=lanczos,setsar=1`;
    if (opts.strip && opts.strip.png) {
      fs.writeFileSync(path.join(tmp, 's.png'), Buffer.from(opts.strip.png));
      const h = Math.max(2, Math.round(opts.strip.height / 2) * 2);
      args.push('-i', path.join(tmp, 's.png'));
      filter += `,pad=${d.width}:${d.height + h}:0:0:color=black[p];[p][1:v]overlay=0:${d.height}`;
    }
    const out = path.join(tmp, 'still.png');
    await media.runFfmpeg(media.FFMPEG, [...args, '-filter_complex', filter + '[v]', '-map', '[v]', '-frames:v', '1', '-update', '1', out], {});
    if (!fs.existsSync(out)) throw new Error('No picture was found at that moment.');
    fs.copyFileSync(out, dest);
    let record = null;
    if (opts.record) record = writeRecord(dest, await provenance({ project, f, audio: null, dest, id, version, clock: opts.clock, what: [
      `Frame: ${hms(t)} of the source file (hh:mm:ss.mmm from its start), ${d.width} × ${d.height}`,
      'Method: one frame decoded from the source file and saved as a PNG. No enhancement was applied.',
      opts.strip ? 'A caption strip was added below the picture. It does not cover any of the footage.' : null,
    ] }));
    casework.update(id, (c) => { c.exhibits.push({ at: Date.now(), kind: 'still', file: dest, source: f.name, camId: opts.camId, from: t }); });
    return { file: dest, record, at: t };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

module.exports = { clip, still, dimsFor, cancel, badDestination, lastBefore };
