'use strict';
// "Who spoke when", with the same method and models as sherpa-onnx's OfflineSpeakerDiarization, in steps:
//   1. every 10 s window, one second apart: where up to three people speak   (sherpa, one window at a time)
//   2. a voice print for each of them                                        (sherpa)
//   3. voice prints that are alike become one voice                          (here)
//   4. the voices of overlapping windows are put on one timeline             (here)
// The library can do all four in one call, but there its step 4 makes a full table (589 moments x every voice) for every
// window. An hour of noisy audio gives over a thousand separate "voices", so that took some 16 GB: Electron on a Mac
// stops the process there (SIGTRAP), and other computers would run out of memory. Here only the voices present are kept.
const RATE = 16000, WINDOW = 160000, SHIFT = 16000, FRAME_SHIFT = 270, FRAME_SIZE = 991, FRAMES = 589, LOCAL = 3; // of the pyannote 3.0 model
const f32 = Math.fround;
const SCALE = f32(FRAME_SHIFT / RATE), OFFSET = f32(0.5 * FRAME_SIZE / RATE);
const frameStart = (w) => Math.round(f32(f32(w * SHIFT) / FRAME_SHIFT)); // first moment of window w on the whole timeline

// ---------- 1 ----------
// One window's speech as LOCAL rows of FRAMES zeros and ones.
function windowLabels(segments) {
  const m = new Uint8Array(LOCAL * FRAMES), at = (t) => Math.round((t - OFFSET) / SCALE);
  for (const s of segments) {
    const a = at(s.start), b = at(s.end); // b is the first silent moment, or the last moment if speech runs to the end
    m.fill(1, s.speaker * FRAMES + a, s.speaker * FRAMES + (b >= FRAMES - 1 ? FRAMES : b));
  }
  return m;
}
const windowCount = (n) => (n <= WINDOW ? 1 : Math.floor((n - WINDOW) / SHIFT) + 1 + ((n - WINDOW) % SHIFT > 0 ? 1 : 0));

// Stretches of sound (from, to) in which only this person speaks, or null if that is too little to go by.
function soloRanges(m, who, w) {
  const solo = (k) => m[who * FRAMES + k] && m[k] + m[FRAMES + k] + m[2 * FRAMES + k] < 2;
  const sample = (k) => Math.trunc(f32(f32(f32(k / FRAMES) * WINDOW) + w * SHIFT));
  const out = []; let from = -1, sum = 0;
  for (let k = 0; k < FRAMES; k++) {
    if (solo(k)) { sum++; if (from < 0) from = k; }
    else if (from >= 0) { out.push([sample(from), sample(k)]); from = -1; }
  }
  if (from >= 0) out.push([sample(from), sample(FRAMES - 1)]);
  return sum < 10 ? null : out;
}

// ---------- 3 ----------
// Complete-linkage grouping on cosine distance: two groups join while even their least alike members are closer than
// `limit`. Returns a group number for each print, numbered in order of appearance.
function group(prints, limit, onProgress = () => {}) {
  const n = prints.length;
  if (!n) return [];
  const unit = prints.map((p) => { let s = 0; for (const x of p) s += x * x; s = Math.sqrt(s) || 1; return Float32Array.from(p, (x) => x / s); });
  const D = new Float32Array(n * (n - 1) / 2), row = (i) => i * (2 * n - i - 1) / 2 - i - 1; // D[row(i) + j], i < j
  const d = (i, j) => (i < j ? D[row(i) + j] : D[row(j) + i]);
  const dim = unit[0].length;
  for (let i = 0; i < n; i++) {
    const a = unit[i], r = row(i);
    for (let j = i + 1; j < n; j++) { const b = unit[j]; let s = 0; for (let k = 0; k < dim; k++) s += a[k] * b[k]; D[r + j] = Math.max(0, 1 - s); }
    if (i % 100 === 0) onProgress(i / n);
  }
  // Nearest-neighbour chain. A group whose nearest neighbour is too far can never join another one, so it is finished.
  const into = Int32Array.from({ length: n }, (_, i) => i), open = new Uint8Array(n).fill(1);
  let live = Array.from({ length: n }, (_, i) => i), chain = [];
  while (live.length) {
    if (!chain.length) chain.push(live[0]);
    const a = chain[chain.length - 1], prev = chain[chain.length - 2];
    let best = prev === undefined ? -1 : prev, bd = prev === undefined ? Infinity : d(a, prev);
    for (const j of live) if (j !== a) { const x = d(a, j); if (x < bd) { bd = x; best = j; } }
    if (!(bd < limit)) { open[a] = 0; live = live.filter((j) => j !== a); chain = []; continue; }
    if (best !== prev) { chain.push(best); continue; }
    chain.length -= 2;
    const keep = Math.min(a, best), gone = Math.max(a, best);
    into[gone] = keep; open[gone] = 0; live = live.filter((j) => j !== gone);
    for (const j of live) if (j !== keep) { const x = d(gone, j); if (x > d(keep, j)) { if (keep < j) D[row(keep) + j] = x; else D[row(j) + keep] = x; } }
  }
  const root = (i) => { while (into[i] !== i) i = into[i]; return i; };
  const number = new Map();
  return Array.from({ length: n }, (_, i) => { const r = root(i); if (!number.has(r)) number.set(r, number.size); return number.get(r); });
}

// ---------- 4 ----------
// labels: windowLabels() of every window. voiceOf(window, local speaker) -> voice number or undefined.
// At each moment as many voices speak as the windows covering it say on average: those that most windows agree on.
function timeline(labels, voiceOf, samples, { minOn = 0.3, minOff = 0.5 } = {}) {
  const N = labels.length, all = Math.floor((WINDOW + (N - 1) * SHIFT) / FRAME_SHIFT) + 1;
  const total = (samples - WINDOW) % SHIFT > 0 ? Math.min(all, Math.floor(samples / FRAME_SHIFT) + 1) : all;
  const starts = labels.map((_, w) => frameStart(w)), voices = labels.map((_, w) => Array.from({ length: LOCAL }, (_x, s) => voiceOf(w, s)));
  const speaking = new Map(), runs = []; // voice -> first moment
  let lo = 0, hi = 0;
  for (let f = 0; f < total; f++) {
    while (hi < N && starts[hi] <= f) hi++;
    while (lo < hi && starts[lo] + FRAMES <= f) lo++;
    let sum = 0; const votes = new Map();
    for (let w = lo; w < hi; w++) {
      const m = labels[w], k = f - starts[w], here = [];
      for (let s = 0; s < LOCAL; s++) if (m[s * FRAMES + k]) { sum++; const v = voices[w][s]; if (v !== undefined && !here.includes(v)) here.push(v); }
      for (const v of here) votes.set(v, (votes.get(v) || 0) + 1);
    }
    const count = hi > lo ? Math.floor(f32(sum / (hi - lo)) + 0.5) : 0;
    const top = count ? [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, count).map((x) => x[0]) : [];
    for (const [v, from] of speaking) if (!top.includes(v)) { runs.push([v, from, f]); speaking.delete(v); }
    for (const v of top) if (!speaking.has(v)) speaking.set(v, f);
  }
  for (const [v, from] of speaking) runs.push([v, from, total - 1]);
  const time = (f) => f32(f32(f * SCALE) + OFFSET), byVoice = new Map();
  for (const [v, a, b] of runs) { if (!byVoice.has(v)) byVoice.set(v, []); byVoice.get(v).push({ start: time(a), end: time(b), speaker: v }); }
  const out = [];
  for (const list of byVoice.values()) {
    list.sort((a, b) => a.start - b.start);
    const joined = [];
    for (const s of list) { const p = joined[joined.length - 1]; if (p && f32(p.end + minOff) >= s.start) p.end = s.end; else joined.push(s); }
    out.push(...joined.filter((s) => f32(s.end - s.start) > f32(minOn)));
  }
  return out.sort((a, b) => a.start - b.start || a.speaker - b.speaker);
}

// ---------- all together ----------
// samples: Float32Array at 16 kHz. Returns [{ start, end, speaker }] in seconds, in order of time.
function diarize(sherpa, samples, { segModel, embModel, threshold, threads = 4 }, onProgress = () => {}) {
  const n = samples.length;
  if (!n) return [];
  const embedding = { model: embModel, numThreads: threads, debug: false, provider: 'cpu' };
  // Tiny limits, so single windows come back exactly as the model saw them (zero would mean the library's defaults).
  const seg = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: segModel }, numThreads: threads, debug: false, provider: 'cpu' },
    embedding, clustering: { numClusters: -1, threshold }, minDurationOn: 1e-6, minDurationOff: 1e-6,
  });
  const emb = new sherpa.SpeakerEmbeddingExtractor(embedding);
  const N = windowCount(n), labels = [], people = [];
  for (let w = 0; w < N; w++) {
    let x = samples.subarray(w * SHIFT, w * SHIFT + WINDOW);
    if (x.length < WINDOW) { const pad = new Float32Array(WINDOW); pad.set(x); x = pad; }
    const m = windowLabels(seg.process(x));
    labels.push(m);
    for (let s = 0; s < LOCAL; s++) { const ranges = soloRanges(m, s, w); if (ranges) people.push({ w, s, ranges }); }
    onProgress(0.33 * (w + 1) / N);
  }
  const known = [];
  people.forEach((p, i) => {
    const st = emb.createStream();
    for (const [a, b] of p.ranges) if (Math.min(b, n) > a) st.acceptWaveform({ samples: samples.subarray(a, Math.min(b, n)), sampleRate: RATE });
    st.inputFinished();
    if (emb.isReady(st)) { p.print = emb.compute(st, false); if (!p.print.some(Number.isNaN)) known.push(p); }
    onProgress(0.33 + 0.62 * (i + 1) / people.length);
  });
  const groups = group(known.map((p) => p.print), threshold, (f) => onProgress(0.95 + 0.04 * f));
  const voice = new Map(known.map((p, i) => [p.w * LOCAL + p.s, groups[i]]));
  return timeline(labels, (w, s) => voice.get(w * LOCAL + s), n);
}

module.exports = { diarize, group, timeline, FRAMES, LOCAL, WINDOW, SHIFT };
