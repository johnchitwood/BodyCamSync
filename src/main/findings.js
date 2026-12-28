'use strict';
// Data for Gaps, Moments, Timer and Listening (Advanced menu).
//  * findings.json: what the reviewer entered (timer events, confirmed or dismissed key moments). Written only when the
//    reviewer does something, never just because a case was opened.
//  * the sound check: where each audio track goes silent. Cached beside the prepared audio it was measured from.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const empty = () => ({ version: 1, events: [], moments: [], measure: null });
const file = (id) => path.join(store.dir(id), 'findings.json');

function load(id) {
  let raw;
  try { raw = fs.readFileSync(file(id), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return empty(); throw e; }
  // An unreadable file is reported rather than treated as empty: the next save would replace the reviewer's work.
  return Object.assign(empty(), JSON.parse(raw));
}
function save(id, data) {
  const tmp = file(id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ ...data, updatedAt: Date.now() }));
  fs.renameSync(tmp, file(id));
  return true;
}

// ---------- sound check ----------
const LEVEL_VERSION = 1;
const RATE = 16000, WIN = RATE / 10;      // the analysis copies are 16 kHz mono 16-bit; measured every 0.1 s
const NO_SOUND_PEAK = 4;                  // out of 32768: a switched-off microphone, not a quiet room
const FAINT_RMS = 15;                     // nearly nothing, on a track that is normally much louder
const FAINT_RATIO = 20;
const MIN_SPAN = 2, BRIDGE = 0.5;         // seconds

function dataOffset(fd) {
  const h = Buffer.alloc(4096); const n = fs.readSync(fd, h, 0, h.length, 0);
  if (h.toString('latin1', 0, 4) !== 'RIFF') throw new Error('Not a WAV file');
  let p = 12;
  while (p + 8 <= n) { const id = h.toString('latin1', p, p + 4); if (id === 'data') return p + 8; const sz = h.readUInt32LE(p + 4); p += 8 + sz + (sz & 1); }
  throw new Error('No audio data in WAV file');
}

// Reads a track in pieces, so long recordings neither fill memory nor freeze the window.
async function levels(wav) {
  const fd = fs.openSync(wav, 'r');
  let start; try { start = dataOffset(fd); } finally { fs.closeSync(fd); }
  const peaks = [], rms = [];
  let peak = 0, sum = 0, n = 0, total = 0, left = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(wav, { start, highWaterMark: 1 << 20 })) {
    const buf = left.length ? Buffer.concat([left, chunk]) : chunk;
    const m = buf.length >> 1;
    for (let i = 0; i < m; i++) {
      const v = buf.readInt16LE(i * 2), a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
      if (++n === WIN) { peaks.push(peak); rms.push(Math.sqrt(sum / n)); peak = 0; sum = 0; n = 0; }
    }
    total += m; left = buf.subarray(m * 2);
  }
  return { peaks, rms, seconds: total / RATE };
}

function spansOf(peaks, rms) {
  const sorted = [...rms].sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length / 2)] || 0;
  const kindAt = (i) => (peaks[i] <= NO_SOUND_PEAK ? 'none' : rms[i] < FAINT_RMS && typical > rms[i] * FAINT_RATIO ? 'faint' : null);
  const runs = [];
  for (let i = 0; i < rms.length; i++) {
    const k = kindAt(i); if (!k) continue;
    const s = i / 10, e = (i + 1) / 10, last = runs[runs.length - 1];
    if (last && s - last.e <= BRIDGE + 1e-6) { last.e = e; last[k]++; } else runs.push({ s, e, none: 0, faint: 0, [k]: 1 });
  }
  return runs.filter((r) => r.e - r.s >= MIN_SPAN - 1e-6).map((r) => ({ s: r.s, e: r.e, kind: r.none >= r.faint ? 'none' : 'faint' }));
}

async function soundCheck(projectId) {
  const project = store.load(projectId); if (!project) return [];
  const out = [];
  for (const g of project.groups) for (const t of g.tracks || []) {
    const row = { groupId: g.id, track: t.index, name: t.friendly, silent: !!t.silent, seconds: 0, spans: [] };
    out.push(row);
    try {
      const st = fs.statSync(t.wav), key = `${LEVEL_VERSION}|${st.size}|${Math.round(st.mtimeMs)}`;
      const cache = path.join(path.dirname(t.wav), `levels${t.index}.json`);
      let c = null; try { c = JSON.parse(fs.readFileSync(cache, 'utf8')); } catch (_) { /* not measured yet */ }
      if (!c || c.key !== key) {
        const l = await levels(t.wav);
        c = { key, seconds: l.seconds, spans: spansOf(l.peaks, l.rms) };
        fs.writeFileSync(cache, JSON.stringify(c));
      }
      row.seconds = c.seconds; row.spans = c.spans;
    } catch (e) { row.error = String((e && e.message) || e); }
  }
  return out;
}

module.exports = { load, save, soundCheck, spansOf, levels };
