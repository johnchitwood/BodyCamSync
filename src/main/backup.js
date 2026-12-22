'use strict';
// One file holding everything a person would have to redo if this computer were lost: transcripts, speaker
// detection, names, corrections and sync adjustments. No video or audio is included.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const review = require('./review');
const verify = require('./verify');

const FORMAT = 'bodycamsync-case-backup';
const KINDS = ['transcripts', 'speakers'];
const SAFE = /^[a-f0-9]{10}_\d+[A-Za-z0-9_.-]*\.json$/; // <camera id>_<track>.json, possibly with a language code

function build(id, appVersion) {
  const p = store.load(id);
  if (!p) throw new Error('This case could not be read.');
  verify.seed(id); // so the first fingerprint of every file goes with the backup
  const out = {
    format: FORMAT, version: 1, at: Date.now(), app: appVersion, name: p.name, folder: p.folder,
    files: p.groups.flatMap((g) => g.files.map((f) => ({ camera: g.id, name: f.name, size: f.size }))),
    nudges: p.nudges || {}, hashes: p.hashes || {}, review: review.load(id), other: {},
  };
  for (const kind of KINDS) {
    out[kind] = {};
    const d = path.join(store.casePath(id), kind);
    let names = []; try { names = fs.readdirSync(d); } catch (_) { /* none yet */ }
    for (const n of names) if (SAFE.test(n)) { try { out[kind][n] = JSON.parse(fs.readFileSync(path.join(d, n), 'utf8')); } catch (_) { /* unreadable cache */ } }
  }
  for (const n of store.workFiles(id)) { try { out.other[n] = JSON.parse(fs.readFileSync(path.join(store.casePath(id), n), 'utf8')); } catch (_) { throw new Error(`Part of this case’s work (${n}) could not be read, so no backup was made.`); } }
  return out;
}

function write(id, file, appVersion) {
  const text = JSON.stringify(build(id, appVersion));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  JSON.parse(fs.readFileSync(tmp, 'utf8')); // read it back before calling it a backup
  fs.renameSync(tmp, file);
}

function read(file) {
  let b;
  try { b = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { throw new Error('That file is not a readable BodyCamSync backup.'); }
  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  if (!isObj(b) || b.format !== FORMAT || !Array.isArray(b.files) || !isObj(b.review)) throw new Error('That file is not a BodyCamSync backup.');
  if (b.version !== 1) throw new Error('That backup was made by a newer version of BodyCamSync.');
  return b;
}

// How many of the backup's videos are in this case
function match(id, b) {
  const p = store.load(id);
  const have = new Set((p ? p.groups : []).flatMap((g) => g.files.map((f) => `${g.id}|${f.name}|${f.size}`)));
  return { matched: b.files.filter((f) => have.has(`${f.camera}|${f.name}|${f.size}`)).length, total: b.files.length };
}

function restore(id, b) {
  if (!match(id, b).matched) throw new Error('None of the videos in that backup are in this case.');
  review.keepCopy(id, true); // the current corrections stay available in the case's backups folder
  for (const kind of KINDS) {
    const d = path.join(store.dir(id), kind);
    fs.mkdirSync(d, { recursive: true });
    for (const [n, data] of Object.entries(b[kind] || {})) if (SAFE.test(n)) fs.writeFileSync(path.join(d, n), JSON.stringify(data));
  }
  review.save(id, b.review);
  for (const [n, data] of Object.entries(b.other || {})) {
    if (!store.isWorkFile(n)) continue;
    const f = path.join(store.casePath(id), n);
    if (fs.existsSync(f)) { fs.mkdirSync(path.join(store.casePath(id), 'backups'), { recursive: true }); fs.copyFileSync(f, path.join(store.casePath(id), 'backups', n.replace('.json', `-${Date.now()}.json`))); }
    fs.writeFileSync(f + '.tmp', JSON.stringify(data));
    fs.renameSync(f + '.tmp', f);
  }
  store.update(id, (p) => { p.nudges = { ...(b.nudges || {}) }; });
}

module.exports = { write, read, match, restore };
