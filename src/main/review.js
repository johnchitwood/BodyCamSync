'use strict';
// The reviewer's layer on top of the machine transcript: names, speaker assignments, text edits,
// and a history of every change. The machine transcript itself is never modified.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const KEEP_COPIES = 40;
const COPY_EVERY_MS = 10 * 60 * 1000;

const empty = () => ({ version: 1, people: [], clusters: {}, lines: {}, log: [] });
const file = (id) => path.join(store.casePath(id), 'review.json');
const copiesDir = (id) => path.join(store.casePath(id), 'backups');

function parse(f) {
  const r = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('not a review file');
  return r;
}
function copies(id) { try { return fs.readdirSync(copiesDir(id)).filter((n) => /^review-\d+\.json$/.test(n)).sort(); } catch (_) { return []; } }

function load(id) {
  if (!fs.existsSync(file(id))) return empty();
  try { return Object.assign(empty(), parse(file(id))); } catch (e) {
    if (e.code) throw e; // the file is there but can't be opened right now; don't present that as "no corrections"
  }
  // Damaged: set it aside and go back to the newest copy that can be read.
  try { fs.renameSync(file(id), path.join(store.casePath(id), `review.damaged-${Date.now()}.json`)); } catch (_) { /* leave it */ }
  for (const f of [file(id) + '.bak', ...copies(id).reverse().map((n) => path.join(copiesDir(id), n))]) {
    try { const r = Object.assign(empty(), parse(f)); fs.copyFileSync(f, file(id)); return { ...r, recovered: 'copy' }; } catch (_) { /* try an older one */ }
  }
  return { ...empty(), recovered: 'none' };
}

function hasContent(id) {
  try {
    const r = parse(file(id));
    return [r.people, r.log, Object.keys(r.lines || {}), Object.keys(r.clusters || {})].some((x) => x && x.length);
  } catch (_) { return fs.existsSync(file(id)); } // unreadable counts as work, so it is never replaced
}

// Keep the file as it stands now as a dated copy, at most one every ten minutes unless `always`.
function keepCopy(id, always = false) {
  try {
    parse(file(id));
    const have = copies(id);
    const last = have.length ? Number(have[have.length - 1].match(/\d+/)[0]) : 0;
    if (!always && Date.now() - last < COPY_EVERY_MS) return;
    fs.mkdirSync(copiesDir(id), { recursive: true });
    fs.copyFileSync(file(id), path.join(copiesDir(id), `review-${Date.now()}.json`));
    for (const n of copies(id).slice(0, -KEEP_COPIES)) fs.rmSync(path.join(copiesDir(id), n), { force: true });
  } catch (_) { /* nothing worth keeping yet */ }
}

function save(id, review) {
  store.dir(id);
  keepCopy(id);
  const data = { ...review }; delete data.recovered;
  const tmp = file(id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  // the version being replaced becomes review.json.bak
  try { parse(file(id)); fs.copyFileSync(file(id), file(id) + '.bak'); } catch (_) { /* first save */ }
  fs.renameSync(tmp, file(id));
  return true;
}

module.exports = { load, save, hasContent, keepCopy };
