'use strict';
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { pathToFileURL } = require('url');
const media = require('./media');
const store = require('./store');
const dsp = require('./dsp');
const { readSoundTrackNames } = require('./mp4names');
const playback = require('./playback');
const staging = require('./staging');
const jobs = require('./jobs');
const verify = require('./verify');

const EXTRACT_VERSION = 2;
const SYNC_VERSION = 1;

const fileKey = (f) => `${f.path}|${f.size}|${f.mtimeMs}`;

// After a failure no new item is started, and it is reported only once those under way have ended, so nothing is still
// writing to the case's folder afterwards.
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0, failed = null;
  const run = async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try { results[i] = await fn(items[i], i); } catch (e) { failed = failed || e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  if (failed) throw failed;
  return results;
}
const stopIf = (signal) => { if (signal && signal.aborted) throw new Error('cancelled'); };

function projectName(folder) {
  const base = path.basename(folder);
  return /^(videos?|media|footage|bwc|discovery|files?)$/i.test(base) ? path.basename(path.dirname(folder)) : base;
}

// ---------- audio extraction ----------
function audioSource(g) {
  // Use the smallest original file that has audio to minimise reads from slow drives.
  const cands = g.files.filter((f) => media.decodableAudio(f).length && !f.derivative).sort((a, b) => a.size - b.size);
  return cands[0] || g.files.filter((f) => media.decodableAudio(f).length).sort((a, b) => a.size - b.size)[0];
}

// `stageFor`: a case id when this file should first be copied to this computer (see staging.js), else null.
// The sound is made in a folder of its own and replaces what the case already has only once it is whole, so stopping or
// failing part way leaves the earlier sound in use (the originals may be on a drive that isn't connected next time).
async function extractGroupAudio(g, src, pdir, emit, label, stageFor = null, signal = null) {
  if (!src) return null;
  const final = path.join(pdir, 'audio', g.id), out = `${final}.new`;
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  try {
    const r = await makeGroupAudio(g, src, out, emit, label, stageFor, signal);
    stopIf(signal);
    fs.rmSync(final, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    try { fs.renameSync(out, final); } catch (_) { fs.cpSync(out, final, { recursive: true }); } // a virus scanner can hold a new file open for a moment on Windows
    for (const t of r.tracks) t.wav = path.join(final, path.basename(t.wav));
    return r;
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
}
async function makeGroupAudio(g, src, out, emit, label, stageFor, signal) {
  const audio = media.decodableAudio(src);
  let input = src.path, fingerprint = null, readShare = 0;
  if (stageFor) {
    readShare = 0.7;
    try {
      const st = await staging.stage(stageFor, g.id, src.angle, src, { signal, onProgress: (p) => emit(label, p * readShare) });
      input = st.path;
      fingerprint = { sha256: st.sha256, size: src.size, mtimeMs: src.mtimeMs, at: Date.now() };
    } catch (_) { input = src.path; } // fall back to reading the original directly
    stopIf(signal);
  }
  const args = ['-i', input];
  for (const a of audio) {
    args.push('-map', `0:a:${a.index}`, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', path.join(out, `s${a.index}.wav`));
    // playback copy: a lossless 16-bit FLAC always; for AAC also the original track copied unchanged, which replaces
    // the FLAC if (and only if) it is verified to line up with the analysis audio along the whole recording
    args.push('-map', `0:a:${a.index}`, '-vn', '-c:a', 'flac', '-sample_fmt', 's16', '-compression_level', '4', path.join(out, `p${a.index}.flac`));
    if (playback.canCopy(a)) args.push('-map', `0:a:${a.index}`, '-vn', '-c:a', 'copy', path.join(out, `p${a.index}.m4a`));
  }
  await media.runFfmpeg(media.FFMPEG, args, { duration: src.duration, signal, onProgress: (p) => emit(label, readShare + p * (1 - readShare)) });

  const tracks = [];
  for (const a of audio) {
    const wavPath = path.join(out, `s${a.index}.wav`);
    const flacPath = path.join(out, `p${a.index}.flac`);
    const m4aPath = path.join(out, `p${a.index}.m4a`);
    const { samples } = dsp.readWav(wavPath);
    const level = dsp.rms(samples);
    const silent = level < 4;
    const env = dsp.envelope(samples, 16000, 0.25);
    const pooled = [];
    for (let i = 0; i + 1 < env.length; i += 2) {
      const v = Math.max(env[i], env[i + 1]);
      pooled.push(Math.max(0, Math.min(255, Math.round((20 * Math.log10(v + 1) / 90) * 255))));
    }
    if (silent) { fs.rmSync(flacPath, { force: true }); fs.rmSync(m4aPath, { force: true }); }
    else if (fs.existsSync(m4aPath)) {
      const good = await playback.verifyM4a(m4aPath, src.duration) && await playback.alignmentOk(m4aPath, wavPath, src.duration);
      if (good) fs.rmSync(flacPath, { force: true });   // the original audio, unchanged, replaces the lossless copy
      else fs.rmSync(m4aPath, { force: true });          // keep the lossless 16-bit copy instead
    }
    tracks.push({ index: a.index, name: a.name, friendly: a.friendly, channels: a.channels, silent, rms: Math.round(level * 10) / 10, wav: wavPath, flac: null, env: pooled, envHop: 0.5 });
  }
  return { source: src.name, sourceKey: fileKey(src), tracks, duration: src.duration, fingerprint: fingerprint && { path: src.path, ...fingerprint } };
}

// ---------- pairwise sync ----------
function makePool(n) {
  const workers = [];
  const waiting = [];
  const pending = new Map();
  let seq = 0;
  for (let i = 0; i < n; i++) {
    const w = new Worker(path.join(__dirname, 'syncWorker.js'));
    w.busy = false;
    w.on('message', (m) => {
      const cb = pending.get(m.id);
      if (m.progress != null) { if (cb && cb.onProgress) cb.onProgress(m.progress); return; }
      pending.delete(m.id);
      w.busy = false;
      if (cb) m.error ? cb.reject(new Error(m.error)) : cb.resolve(m.result);
      const nxt = waiting.shift();
      if (nxt) dispatch(w, nxt);
    });
    w.on('error', (e) => { for (const cb of pending.values()) cb.reject(e); pending.clear(); });
    workers.push(w);
  }
  function dispatch(w, job) { w.busy = true; pending.set(job.id, job.cb); w.postMessage(job.msg); }
  return {
    run(aPath, bPath, onProgress) {
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const job = { id, msg: { id, aPath, bPath }, cb: { resolve, reject, onProgress } };
        const free = workers.find((w) => !w.busy);
        free ? dispatch(free, job) : waiting.push(job);
      });
    },
    close() {
      workers.forEach((w) => w.terminate());
      for (const cb of [...pending.values(), ...waiting.map((j) => j.cb)]) cb.reject(new Error('cancelled'));
      pending.clear(); waiting.length = 0;
    },
  };
}

function isStrong(r) { return r && r.ok && r.agree >= 10 && r.spreadMs <= 12; }

// How many camera pairs to match at once. Each one needs roughly 18 bytes of memory per sample of the longer
// recording (about 0.5 GB for 30 minutes) and one processor core; leave some of both for the rest of the app.
function syncWorkers(groups, pairs) {
  const os = require('os');
  const longest = Math.max(1, ...groups.map((g) => g.duration || 0));
  const perPair = longest * 16000 * 18 + 64e6;
  const byMem = Math.floor((os.freemem() * 0.6) / perPair);
  const byCpu = (os.cpus() || []).length - 2;
  return Math.max(1, Math.min(8, byCpu, byMem, pairs));
}

// `known` holds the ids of cameras already compared with each other, so only pairs with another camera are matched.
async function syncGroups(groups, emit, known = new Set(), signal = null) {
  const pairs = [];
  for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) if (!(known.has(groups[i].id) && known.has(groups[j].id))) pairs.push([i, j]);
  if (!pairs.length) return [];
  const n = syncWorkers(groups, pairs.length);
  const wp = makePool(n);
  let done = 0, lastLabel = '';
  const partial = new Map(); // pair -> how far along it is, 0..1
  const report = () => {
    const sum = [...partial.values()].reduce((a, p) => a + p, 0);
    emit([`${done} of ${pairs.length} camera pair${pairs.length === 1 ? '' : 's'} compared`, lastLabel].filter(Boolean).join(' · '), sum / pairs.length);
  };
  const edges = [];
  const onAbort = () => wp.close();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    await pool(pairs, n, async ([i, j]) => {
      stopIf(signal);
      const A = groups[i].tracks.filter((t) => !t.silent);
      const B = groups[j].tracks.filter((t) => !t.silent);
      let best = null, tried = 0;
      const pair = `${i}-${j}`, combos = A.length * B.length;
      outer: for (const ta of A) {
        for (const tb of B) {
          let r;
          try { r = await wp.run(ta.wav, tb.wav, (p) => { partial.set(pair, (tried + p) / combos); report(); }); } catch (e) { stopIf(signal); r = { ok: false, error: String(e) }; }
          tried++;
          if (r.ok && (!best || r.score > best.r.score)) best = { r, ta, tb };
          if (isStrong(r)) break outer;
        }
      }
      done++;
      partial.set(pair, 1); lastLabel = `${groups[i].label} ↔ ${groups[j].label}`;
      report();
      if (best) {
        const r = best.r;
        edges.push({ a: groups[i].id, b: groups[j].id, aTrack: best.ta.index, bTrack: best.tb.index, lag: r.lag, delta: -r.lag, spreadMs: r.spreadMs, agree: r.agree, good: r.good, total: r.total, score: r.score, driftPpm: r.driftPpm });
      }
    });
  } finally { wp.close(); if (signal) signal.removeEventListener('abort', onAbort); }
  return edges;
}

// `fixed` (camera id -> saved camera) are cameras already lined up. They stay exactly where they are and the others are
// placed around them. It must include the first camera, unless it is empty.
function solve(groups, edges, fixed = new Map()) {
  const idx = new Map(groups.map((g, i) => [g.id, i]));
  const starts = new Array(groups.length).fill(null);
  const via = new Array(groups.length).fill(null);
  const used = new Set();
  starts[0] = 0;
  groups.forEach((g, i) => { if (fixed.has(g.id)) starts[i] = fixed.get(g.id).start; });
  for (;;) {
    let best = null;
    for (const e of edges) {
      const ia = idx.get(e.a), ib = idx.get(e.b);
      const ha = starts[ia] !== null, hb = starts[ib] !== null;
      if (ha === hb) continue;
      if (!best || e.score > best.e.score) best = { e, ia, ib, ha };
    }
    if (!best) break;
    const { e, ia, ib, ha } = best;
    if (ha) { starts[ib] = starts[ia] + e.delta; via[ib] = e; } else { starts[ia] = starts[ib] - e.delta; via[ia] = e; }
    used.add(e);
  }
  // anything unreachable falls back to the timestamp in the filename (approximate)
  const ref = groups[0];
  for (let i = 0; i < groups.length; i++) {
    if (starts[i] !== null) continue;
    const g = groups[i];
    starts[i] = starts[0] + (ref.nominalStart && g.nominalStart ? g.nominalStart - ref.nominalStart : 0);
    via[i] = { estimate: true };
  }
  const min = Math.min(...starts);
  const residuals = [];
  for (const e of edges) {
    if (used.has(e)) continue;
    const r = (starts[idx.get(e.b)] - starts[idx.get(e.a)]) - e.delta;
    residuals.push({ a: e.a, b: e.b, ms: Math.round(r * 1000 * 10) / 10 });
  }
  groups.forEach((g, i) => {
    g.start = starts[i] - min;
    const v = via[i], was = fixed.get(g.id);
    if (was) { g.syncMethod = was.syncMethod; g.syncQuality = was.syncQuality; }
    else if (i === 0 && !v) { g.syncMethod = 'reference'; g.syncQuality = { level: 'reference' }; }
    else if (v && v.estimate) { g.syncMethod = 'filename'; g.syncQuality = { level: 'estimate' }; }
    else {
      g.syncMethod = 'audio';
      const lvl = v.agree >= 8 && v.spreadMs <= 15 ? 'strong' : v.agree >= 3 ? 'moderate' : 'weak';
      g.syncQuality = { level: lvl, agree: v.agree, good: v.good, total: v.total, spreadMs: Math.round(v.spreadMs * 10) / 10, driftPpm: Math.round(v.driftPpm * 10) / 10 };
    }
  });
  // If the first group's own offset isn't zero after normalisation, mark it as audio-anchored.
  return residuals;
}

// ---------- main entry ----------
// `files` (optional): a hand-picked list of video files, used instead of scanning a whole folder.
// `notFrom` (optional): earlier cases the user said this one is not a continuation of.
// `add` (optional): videos from anywhere to add to this case. They are remembered in the case's `added` list, apart from
// its folder or selection, so the case keeps its id and everything saved under it.
// `signal` (optional): stops the work; analyze then fails with the message "cancelled" once nothing is running any more.
async function analyze(folder, { emit, force = false, files: selected = null, notFrom = [], add = [], signal = null }) {
  const id = selected ? store.idForFiles(selected) : store.idFor(folder);
  const pdir = store.dir(id);
  const saved = store.load(id);
  const prev = force ? null : saved;
  // `part` is how far along the current step is (0..1). `work` says how much there is to do in the slow steps, once
  // that is known, so the screen can estimate the time left: bytes to read, and seconds of audio to compare.
  const SPAN = { scan: [0, 0.05], audio: [0.05, 0.6], sync: [0.6, 0.98], done: [0, 1] };
  let work = null;
  const send = (phase, label, pct, detail) => {
    const [a, b] = SPAN[phase];
    emit({ phase, label, pct, detail, part: Math.max(0, Math.min(1, (pct - a) / (b - a))), work });
  };

  send('scan', selected ? 'Reading files' : 'Reading folder', 0);
  const skipped = [];
  const paths = selected ? selected.filter((p) => fs.existsSync(p)).sort() : media.listVideos(folder, 3, skipped);
  if (selected) for (const p of selected) if (!fs.existsSync(p)) skipped.push({ path: p, reason: 'missing' });
  if (!paths.length) throw new Error(selected ? 'None of the selected files could be found.' : 'No video files found in that folder.');
  // videos added after the first import
  const own = new Set(paths), adding = new Set(add.filter((p) => !own.has(p)));
  let added = [...new Set([...((saved && saved.added) || []), ...adding])].filter((p) => !own.has(p));
  for (const p of added) { if (fs.existsSync(p)) paths.push(p); else skipped.push({ path: p, reason: 'missing' }); }

  const prevFiles = new Map();
  if (prev) for (const g of prev.groups) for (const f of g.files) prevFiles.set(fileKey(f), f);
  let scanned = 0;
  const summaries = await pool(paths, 4, async (p) => {
    stopIf(signal);
    let st;
    try { st = fs.statSync(p); } catch (e) { scanned++; skipped.push({ path: p, reason: 'unreadable', detail: e.code || e.message }); return null; }
    const k = `${p}|${st.size}|${Math.round(st.mtimeMs)}`;
    let s = prevFiles.get(k);
    if (s && s.summaryVersion !== 4) s = null;
    if (!s) {
      try { s = media.summarize(p, st, await media.probe(p), await readSoundTrackNames(p)); } catch (e) { s = null; skipped.push({ path: p, reason: 'unreadable', detail: String((e && e.message) || e).slice(0, 300) }); }
    }
    scanned++;
    send('scan', 'Reading folder', (scanned / paths.length) * 0.05, path.basename(p));
    return s;
  });
  const files = summaries.filter(Boolean);
  if (!files.length) throw new Error(`None of the ${paths.length} video file${paths.length === 1 ? '' : 's'} could be read. ${skipped.filter((x) => x.reason === 'unreadable').slice(0, 3).map((x) => `${path.basename(x.path)}: ${x.detail}`).join('; ')}`);
  // A video that was just picked but can't be read is not made part of the case.
  const notAdded = skipped.filter((x) => adding.has(x.path));
  if (notAdded.length) { const bad = new Set(notAdded.map((x) => x.path)); added = added.filter((p) => !bad.has(p)); }
  const savedGroups = new Map(((saved && saved.groups) || []).map((g) => [g.id, g]));
  const wasOrder = (saved && (saved.order || (saved.groups || []).map((g) => g.id))) || [];
  const groups = media.groupFiles(files, { order: wasOrder, groups: [...savedGroups.values()], added });
  // Keep the sound source a camera already has: its transcript and sync were made from it.
  const sourceOf = new Map(groups.map((g) => {
    const was = savedGroups.get(g.id);
    return [g.id, (was && was.sourceKey && g.files.find((f) => fileKey(f) === was.sourceKey && media.decodableAudio(f).length)) || audioSource(g)];
  }));

  // reuse prior audio analysis where the source file is unchanged
  const prevGroups = new Map(prev ? prev.groups.map((g) => [g.id, g]) : []);
  const todo = [];
  for (const g of groups) {
    const pg = prevGroups.get(g.id);
    const src = sourceOf.get(g.id);
    const reusable = pg && pg.extractVersion === EXTRACT_VERSION && src && pg.sourceKey === fileKey(src) && pg.tracks && pg.tracks.every((t) => fs.existsSync(t.wav) && (t.silent || playback.playbackPath(t)));
    if (reusable) {
      // refresh display names from the (possibly newer) file summary
      pg.tracks.forEach((t) => { const a = src.audio[t.index]; if (a) { t.name = a.name; t.friendly = a.friendly; } });
      g.tracks = pg.tracks; g.audioSource = pg.audioSource; g.sourceKey = pg.sourceKey; g.extractVersion = EXTRACT_VERSION; }
    else todo.push(g);
  }
  const syncAgain = groups.length > 1 && (todo.length > 0 || !(prev && prev.sync && prev.sync.key === SYNC_VERSION + '|' + groups.map((g) => g.id + ':' + g.sourceKey).join(',')));
  // Cameras lined up earlier, from the same sound, are not compared with each other again. Those matched by sound stay
  // where they are; one that was only placed by its file name may now be matched through a new camera.
  const known = new Set(), fixed = new Map();
  if (prev && prev.sync && String(prev.sync.key).startsWith(SYNC_VERSION + '|')) {
    for (const g of groups) {
      const pg = prevGroups.get(g.id), src = sourceOf.get(g.id);
      if (!pg || !Number.isFinite(pg.start) || (pg.sourceKey || null) !== (src ? fileKey(src) : null)) continue;
      known.add(g.id);
      if (pg.syncMethod !== 'filename') fixed.set(g.id, pg);
    }
    if (!fixed.has(groups[0].id)) { known.clear(); fixed.clear(); }
  }
  work = { audio: 0, sync: 0 };
  for (const g of todo) { const src = sourceOf.get(g.id); if (src) work.audio += src.size; }
  if (syncAgain) groups.forEach((a, i) => groups.slice(i + 1).forEach((b) => { if (known.has(a.id) && known.has(b.id)) return; work.sync += Math.max(a.files[0].duration || 0, b.files[0].duration || 0); }));

  // audio tracks no decoder exists for: left out of extraction, listed so the reviewer knows they weren't heard
  for (const g of groups) {
    g.skippedAudio = [];
    for (const f of g.files) for (const a of media.undecodableAudio(f)) {
      g.skippedAudio.push({ file: f.name, index: a.index, friendly: a.friendly, codec: a.codec || '', codecTag: a.codecTag || '', handler: a.handler || '' });
    }
  }

  let finished = 0;
  const frac = new Map();
  const reportAudio = () => {
    const sum = todo.reduce((p, g) => p + (frac.get(g.id) || 0), 0);
    send('audio', 'Preparing audio', 0.05 + 0.55 * (sum / Math.max(1, todo.length)), [...frac.entries()].filter(([, v]) => v < 1).map(([k]) => groups.find((x) => x.id === k).label).join(', '));
  };
  // Which files to copy to this computer first, so the local video copy made next doesn't read the drive again:
  // only where that copy will be made automatically (same rules as the Playback tab), and only with room to spare.
  const prefs = (prev && prev.prefs) || {};
  const toStage = new Set();
  if (prefs.autoProxies !== false && process.env.BCS_NO_STAGING !== '1') {
    const watched = groups.filter((g) => !(prefs.visible && prefs.visible[g.id] === false));
    const est = watched.reduce((a, g) => a + (g.duration || 0) * 5e6 / 8 * 1.15, 0);
    let room = jobs.freeBytes() - est - 25e9;
    if (est <= 8e9) {
      for (const g of todo) {
        if (!watched.includes(g)) continue;
        const src = sourceOf.get(g.id);
        const shown = (prefs.angle && prefs.angle[g.id]) || (g.files[0] && g.files[0].angle);
        if (!src || src.angle !== shown) continue;
        if (fs.existsSync(path.join(pdir, 'proxies', `${g.id}_${src.angle}.mp4`))) continue;
        if (room - src.size < 0) continue;
        room -= src.size;
        toStage.add(g.id);
      }
    }
  }
  const fingerprints = [];
  if (todo.length) {
    await pool(todo, 2, async (g) => {
      stopIf(signal);
      const r = await extractGroupAudio(g, sourceOf.get(g.id), pdir, (_, p) => { frac.set(g.id, p); reportAudio(); }, g.label, toStage.has(g.id) ? id : null, signal);
      if (r && r.fingerprint) fingerprints.push(r.fingerprint);
      if (!r) { g.tracks = []; g.audioSource = null; g.extractVersion = EXTRACT_VERSION; frac.set(g.id, 1); return; }
      g.tracks = r.tracks; g.audioSource = r.source; g.sourceKey = r.sourceKey; g.extractVersion = EXTRACT_VERSION;
      frac.set(g.id, 1); finished++; reportAudio();
    });
  }

  // sync
  const syncKey = SYNC_VERSION + '|' + groups.map((g) => g.id + ':' + g.sourceKey).join(',');
  let sync;
  const reuseSync = prev && prev.sync && prev.sync.key === syncKey;
  if (reuseSync) {
    sync = prev.sync;
    for (const g of groups) { const pg = prevGroups.get(g.id); g.start = pg.start; g.syncMethod = pg.syncMethod; g.syncQuality = pg.syncQuality; }
  } else if (groups.length > 1) {
    send('sync', 'Matching audio between cameras', 0.6, '');
    const edges = known.size ? prev.sync.edges.filter((e) => known.has(e.a) && known.has(e.b)) : [];
    edges.push(...await syncGroups(groups, (label, p) => send('sync', 'Matching audio between cameras', 0.6 + 0.38 * p, label), known, signal));
    const residuals = solve(groups, edges, fixed);
    sync = { key: syncKey, edges, residuals, solvedAt: Date.now() };
  } else {
    groups[0].start = 0; groups[0].syncMethod = 'reference'; groups[0].syncQuality = { level: 'reference' };
    sync = { key: syncKey, edges: [], residuals: [], solvedAt: Date.now() };
  }

  stopIf(signal);
  // Read the saved case again: the user may have changed something while this ran.
  const now = store.load(id) || saved || {};
  // "Re-analyze" keeps manual adjustments too, except on a camera whose computed position came out different:
  // an adjustment made to the old position would be wrong there. Those are listed so the user can redo them.
  const nudges = { ...(now.nudges || {}) };
  // Positions are compared relative to the first camera: a new camera that starts earlier moves them all alike.
  const droppedNudges = [];
  const wasFirst = savedGroups.get(groups[0].id);
  const moved = wasFirst ? groups[0].start - (wasFirst.start || 0) : 0;
  if ((force || known.size) && saved) for (const g of groups) {
    const was = savedGroups.get(g.id);
    if (nudges[g.id] && was && Math.abs((was.start || 0) + moved - g.start) > 0.005) { droppedNudges.push({ id: g.id, seconds: nudges[g.id] }); delete nudges[g.id]; }
  }

  const project = {
    id, folder: path.resolve(folder), version: 1,
    name: selected ? `${projectName(path.resolve(folder))} · ${paths.length} file${paths.length === 1 ? '' : 's'}` : projectName(path.resolve(folder)),
    selection: selected ? [...selected] : null,
    added,
    order: [...new Set([...wasOrder, ...groups.map((g) => g.id)])],
    groups, sync,
    skipped: skipped.filter((x) => !adding.has(x.path)).map((x) => ({ ...x, name: path.basename(x.path) })),
    nudges,
    prefs: now.prefs || {},
    hashes: now.hashes || {},
    earlierHashes: now.earlierHashes || [],
    earlierFolders: now.earlierFolders || [],
    notFrom: [...new Set([...(now.notFrom || []), ...notFrom])],
    // New sound: transcripts and speakers are made without being asked for. Each is cleared once it has run or was
    // stopped, so work cut short by closing the app goes on next time.
    autoSpeech: todo.length ? { transcript: true, speakers: true } : now.autoSpeech || {},
  };
  // Fingerprints taken while copying (the same bytes the Files tab would read), so those files needn't be read again.
  // If a file has changed since it was first fingerprinted, that first fingerprint goes on the permanent list.
  const replaced = [];
  for (const fp of fingerprints) {
    const { path: p, ...rest } = fp, was = project.hashes[p];
    if (was && was.sha256 && was.sha256 !== rest.sha256) replaced.push({ path: p, ...was });
    project.hashes[p] = rest;
  }
  store.save(id, project);
  if (replaced.length) verify.record(id, replaced);
  // Temporary copies that no local-copy job picks up within a minute (copies turned off, not enough room, another
  // case opened) are deleted, as are any left from other cases.
  staging.sweep(id);
  if (toStage.size) setTimeout(() => staging.sweepUnclaimed(id, jobs.proxyClaimed), 60000).unref();
  send('done', 'Ready', 1);
  if (!add.length) return { ...project, droppedNudges };
  const placed = groups.filter((g) => g.files.some((f) => adding.has(f.path)));
  return { ...project, droppedNudges, addResult: { files: files.filter((f) => adding.has(f.path)).length, cameras: placed.map((g) => g.id), notAdded: notAdded.map((x) => ({ name: path.basename(x.path), detail: x.detail })), moved } };
}

// Add file:// URLs for the renderer (kept out of the saved JSON).
function decorate(project) {
  const p = JSON.parse(JSON.stringify(project));
  const pdir = store.dir(p.id);
  const added = new Set(p.added || []);
  for (const g of p.groups) {
    for (const f of g.files) {
      f.added = added.has(f.path);
      f.url = pathToFileURL(f.path).href;
      const prox = path.join(pdir, 'proxies', `${g.id}_${f.angle}.mp4`);
      f.proxyUrl = fs.existsSync(prox) ? pathToFileURL(prox).href : null;
      f.exists = fs.existsSync(f.path);
      f.hash = (p.hashes && p.hashes[f.path]) || null;
    }
    for (const t of g.tracks || []) { const pp = t.silent ? null : playback.playbackPath(t); t.url = pp ? pathToFileURL(pp).href : null; }
  }
  p.cacheBytes = store.cacheBytes(p.id);
  return p;
}

// After opening was cancelled: remove what a case that was never finished left on this computer. A case opened before
// keeps everything; any sound that was being prepared is prepared again next time.
function discard(folder, files) {
  const id = files ? store.idForFiles(files) : store.idFor(folder);
  staging.sweepUnclaimed(id, jobs.proxyClaimed);
  if (!store.load(id)) fs.rmSync(path.join(store.casePath(id), 'audio'), { recursive: true, force: true });
}

// Before adding videos to a case: the returned function removes sound made since then, for cameras that were not added after all.
function soundGuard(id) {
  const dir = path.join(store.casePath(id), 'audio');
  const list = () => { try { return fs.readdirSync(dir); } catch (_) { return []; } };
  const had = new Set(list());
  return () => { for (const n of list()) if (!had.has(n)) fs.rmSync(path.join(dir, n), { recursive: true, force: true }); };
}

module.exports = { analyze, decorate, discard, soundGuard };
