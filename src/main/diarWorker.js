'use strict';
// Runs in its own process so a problem in the native speaker library can never take the app down.
// Input (IPC): { wav, segModel, embModel, threshold, minClusterSec, threads, provider }
// Output: { segments: [{ s, e, c }], clusters: [{ c, sec, n, rms }] }  (c = -1 means "other / minor voices")
const sherpa = require('sherpa-onnx-node');
const addon = require('sherpa-onnx-node/addon.js');
const fs = require('fs');

function readWavInt16(path) {
  const buf = fs.readFileSync(path);
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      const start = off + 8;
      if (start + size > buf.length || size === 0xffffffff) size = buf.length - start;
      size -= size % 2;
      return new Int16Array(buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + start + size));
    }
    off += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}

// Finding where anyone speaks takes about the first third of the time and reports nothing; comparing the voices is the rest.
const FIRST_PASS = 0.35;
let engine = null; // kept here so it isn't freed while the library is still using it in the background

process.on('message', async (job) => {
  try {
    engine = new sherpa.OfflineSpeakerDiarization({
      segmentation: { pyannote: { model: job.segModel }, numThreads: job.threads, debug: false, provider: job.provider },
      embedding: { model: job.embModel, numThreads: job.threads, debug: false, provider: job.provider },
      clustering: { numClusters: -1, threshold: job.threshold },
      minDurationOn: 0.3,
      minDurationOff: 0.5,
    });
    // Decode the audio ourselves: the library's own wav reader hands back memory that Electron forbids.
    const pcm = readWavInt16(job.wav);
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    const wave = { samples, sampleRate: 16000 };
    let last = -1;
    // The library's plain process() takes no progress callback, so its background version is called directly.
    const raw = await addon.offlineSpeakerDiarizationProcessAsync(engine.handle, wave.samples, (done, total) => {
      const p = Math.floor((100 * done) / total);
      if (p !== last) { last = p; process.send({ progress: FIRST_PASS + (1 - FIRST_PASS) * p / 100 }); }
    });

    // total speech and loudness per voice
    const sr = wave.sampleRate;
    const stats = new Map();
    for (const s of raw) {
      const st = stats.get(s.speaker) || { sec: 0, n: 0, sq: 0, cnt: 0 };
      st.sec += s.end - s.start; st.n++;
      const a = Math.max(0, Math.floor(s.start * sr)), b = Math.min(pcm.length, Math.floor(s.end * sr));
      for (let i = a; i < b; i += 5) { st.sq += pcm[i] * pcm[i]; st.cnt++; }
      stats.set(s.speaker, st);
    }
    // Minor voices (a few seconds in total) are noise more often than people: fold them into "other".
    const major = [...stats.entries()].filter(([, st]) => st.sec >= job.minClusterSec).sort((x, y) => y[1].sec - x[1].sec);
    const remap = new Map(major.map(([k], i) => [k, i]));
    const segments = raw.map((s) => ({ s: Math.round(s.start * 100) / 100, e: Math.round(s.end * 100) / 100, c: remap.has(s.speaker) ? remap.get(s.speaker) : -1 }));
    const clusters = major.map(([, st], i) => ({ c: i, sec: Math.round(st.sec), n: st.n, rms: Math.round(Math.sqrt(st.sq / Math.max(1, st.cnt))) }));
    let osec = 0, on = 0; for (const [k, st] of stats) if (!remap.has(k)) { osec += st.sec; on += st.n; }
    if (on) clusters.push({ c: -1, sec: Math.round(osec), n: on, rms: 0 });
    process.send({ done: true, segments, clusters });
  } catch (e) {
    process.send({ error: String((e && e.stack) || e) });
  }
});
