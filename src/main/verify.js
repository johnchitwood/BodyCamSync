'use strict';
// Checks the original files against the first fingerprint (SHA-256) recorded for each of them.
// The first recorded fingerprint is kept for good: a file that later changes is reported, never re-baselined.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const casework = require('./casework');

function sha256(file, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(file, { highWaterMark: 4 << 20 });
    let n = 0;
    const abort = () => rs.destroy(new Error('cancelled'));
    if (signal) { if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true }); }
    const done = (fn, v) => { if (signal) signal.removeEventListener('abort', abort); fn(v); };
    rs.on('data', (d) => { h.update(d); n += d.length; if (onProgress) onProgress(n); });
    rs.on('error', (e) => done(reject, e));
    rs.on('end', () => done(resolve, h.digest('hex')));
  });
}

const parts = (p) => p.split(/[\\/]/).filter(Boolean).map((x) => x.toLowerCase());
const samePathEnd = (a, b) => { const x = parts(a).reverse(), y = parts(b).reverse(); let n = 0; while (n < x.length && n < y.length && x[n] === y[n]) n++; return n; };

// The first fingerprint for a file: by its path, or, if the case folder has moved, the entry whose file name (and as
// much of the folder path as possible) matches. `others` are the case's own files, which can't be this file's old home.
function baselineFor(fingerprints, file, others = []) {
  if (fingerprints[file]) return { ...fingerprints[file], from: file };
  const taken = new Set(others);
  const cands = Object.keys(fingerprints).filter((k) => !taken.has(k)).map((k) => [k, samePathEnd(k, file)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (!cands.length || (cands[1] && cands[1][1] === cands[0][1])) return null; // none, or can't tell which
  return { ...fingerprints[cands[0][0]], from: cands[0][0] };
}
const casePaths = (project) => (project ? project.groups.flatMap((g) => g.files.map((f) => f.path)) : []);

// Keep the first fingerprint of each file. Existing entries are never replaced, and nothing is written if none are new.
function record(id, entries) {
  const known = casework.load(id).fingerprints, others = casePaths(store.load(id));
  const fresh = entries.filter((e) => e && e.sha256 && !baselineFor(known, e.path, others));
  if (!fresh.length) return;
  casework.update(id, (d) => { for (const e of fresh) if (!d.fingerprints[e.path]) d.fingerprints[e.path] = { sha256: e.sha256, size: e.size, mtimeMs: e.mtimeMs, at: e.at || Date.now() }; });
}
// Copy fingerprints made by the Files tab into the permanent list.
function seed(id) {
  const p = store.load(id);
  if (!p) return;
  for (const h of p.earlierHashes || []) record(id, [h]); // taken before the case folder was moved, so these came first
  record(id, Object.entries(p.hashes || {}).map(([k, h]) => ({ path: k, ...h })));
}

let current = null;

async function check(id, emit) {
  if (current) return null;
  const project = store.load(id);
  if (!project) return null;
  const ac = new AbortController();
  current = ac;
  try {
    seed(id);
    const { fingerprints } = casework.load(id);
    const files = project.groups.flatMap((g) => g.files.map((f) => ({ f, label: g.label })));
    const total = files.reduce((a, x) => a + x.f.size, 0) || 1;
    const startedAt = Date.now();
    const results = [];
    const matched = new Set();
    let done = 0, last = 0;
    for (const { f, label } of files) {
      const base = baselineFor(fingerprints, f.path, casePaths(project));
      if (base) matched.add(base.from);
      const row = { path: f.path, name: f.name, label, first: base ? base.sha256 : null, firstAt: base ? base.at : null, firstSize: base ? base.size : null, movedFrom: base && base.from !== f.path ? base.from : null };
      emit({ state: 'running', name: f.name, overall: done / total });
      try {
        const st = fs.statSync(f.path);
        row.size = st.size; row.mtimeMs = Math.round(st.mtimeMs);
        row.now = await sha256(f.path, { signal: ac.signal, onProgress: (n) => { const t = Date.now(); if (t - last > 250) { last = t; emit({ state: 'running', name: f.name, overall: Math.min(1, (done + n) / total) }); } } });
        row.status = !base ? 'new' : row.now === base.sha256 ? 'match' : 'changed';
      } catch (e) {
        if (ac.signal.aborted) throw e;
        row.status = e.code === 'ENOENT' ? 'missing' : 'unreadable';
        row.error = e.message;
      }
      row.at = Date.now();
      done += f.size;
      results.push(row);
    }
    // fingerprinted earlier, but no longer one of the files in this case
    for (const [p, b] of Object.entries(fingerprints)) {
      if (matched.has(p)) continue;
      results.push({ path: p, name: p.split(/[\\/]/).pop(), label: '', first: b.sha256, firstAt: b.at, firstSize: b.size, status: fs.existsSync(p) ? 'notincase' : 'missing', at: Date.now() });
    }
    const result = { startedAt, finishedAt: Date.now(), results };
    casework.update(id, (d) => { d.checks.push(result); d.checks = d.checks.slice(-20); });
    // files seen for the first time get their first fingerprint now
    record(id, results.filter((r) => r.status === 'new').map((r) => ({ path: r.path, sha256: r.now, size: r.size, mtimeMs: r.mtimeMs, at: r.at })));
    emit({ state: 'finished', overall: 1 });
    return result;
  } catch (e) {
    emit(ac.signal.aborted ? { state: 'cancelled' } : { state: 'error', error: e.message });
    return null;
  } finally { current = null; }
}
function cancel() { if (current) current.abort(); }

module.exports = { sha256, record, seed, baselineFor, casePaths, check, cancel };
