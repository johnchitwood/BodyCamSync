'use strict';
// "Clearer listening copy": a filtered copy of a camera's sound for listening only. The original file and the app's
// unfiltered audio are never changed, and sync, transcripts and speaker detection never use the filtered copy.
// It lives beside the prepared audio (audio/<camera>/clear<track>.flac), so "Free up space" removes it with that audio.
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { pathToFileURL } = require('url');
const media = require('./media');
const store = require('./store');
const playback = require('./playback');
const jobs = require('./jobs');

const VERSION = 1; // part of the file name, so a changed filter never reuses an older copy
const RESERVE = 5e9;
const outPath = (t) => path.join(path.dirname(t.wav), `clear${t.index}.v${VERSION}.flac`);

function tracksOf(project) {
  const out = [];
  for (const g of project.groups) for (const t of g.tracks || []) if (!t.silent && t.wav) out.push({ g, t });
  return out;
}

// { "<camera>_<track>": file URL } for every copy that has been made
function status(projectId) {
  const p = store.load(projectId); const out = {};
  if (p) for (const { g, t } of tracksOf(p)) { const f = outPath(t); if (fs.existsSync(f)) out[`${g.id}_${t.index}`] = pathToFileURL(f).href; }
  return out;
}

let current = null; // { cancelled, worker }

function filter(input, output, duration, job, onProgress) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'listenWorker.js'), { workerData: { ffmpeg: media.FFMPEG, input, output, duration } });
    job.worker = w;
    let settled = false;
    const fin = (fn, v) => { if (settled) return; settled = true; job.worker = null; w.terminate(); fn(v); };
    w.on('message', (m) => { if (m.error) fin(reject, new Error(m.error)); else if (m.done) fin(resolve, m); else onProgress(m.pct); });
    w.on('error', (e) => fin(reject, e));
    w.on('exit', () => fin(reject, new Error('The filter stopped unexpectedly.')));
  });
}

// `wanted`: list of { groupId, track }
async function build(projectId, wanted, emit) {
  if (current) return false;
  const project = store.load(projectId); if (!project) return false;
  const want = new Set((Array.isArray(wanted) ? wanted : []).map((x) => `${x.groupId}_${x.track}`));
  const list = tracksOf(project).filter(({ g, t }) => want.has(`${g.id}_${t.index}`) && !fs.existsSync(outPath(t)));
  const job = current = { cancelled: false, worker: null };
  let made = 0, tmp = null;
  try {
    for (let i = 0; i < list.length; i++) {
      const { g, t } = list[i];
      const input = playback.playbackPath(t) || t.wav;
      if (jobs.freeBytes() < RESERVE) throw new Error('Not enough free disk space (5 GB is kept free).');
      const dur = await playback.durationOf(input);
      if (job.cancelled) break;
      const step = (pct) => emit({ projectId, state: 'running', groupId: g.id, track: t.index, overall: (i + pct) / list.length });
      step(0);
      const out = outPath(t); tmp = out.replace(/\.flac$/, '.part.flac');
      const r = await filter(input, tmp, dur, job, step);
      if (job.cancelled) break;
      // It must be as long as the sound it came from, or it would drift away from the picture.
      if (dur && Math.abs(r.seconds - dur) > 0.05) throw new Error('The filtered copy did not match the length of the original sound, so it was discarded.');
      fs.renameSync(tmp, out); tmp = null; made++;
    }
    emit({ projectId, state: job.cancelled ? 'cancelled' : 'finished', overall: 1, made });
  } catch (e) {
    emit(job.cancelled ? { projectId, state: 'cancelled', made } : { projectId, state: 'error', error: String((e && e.message) || e), made });
  } finally {
    if (tmp) { try { fs.rmSync(tmp, { force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) { /* removed with the audio cache */ } }
    current = null;
  }
  return true;
}
function cancel() { if (current) { current.cancelled = true; if (current.worker) current.worker.postMessage('stop'); } }

function remove(projectId) {
  const p = store.load(projectId); if (!p) return false;
  for (const { t } of tracksOf(p)) fs.rmSync(outPath(t), { force: true, maxRetries: 5, retryDelay: 100 });
  return true;
}

module.exports = { status, build, cancel, remove };
