'use strict';
// The reviewer's case work: bookmarks and notes, the confirmed time of day, the language chosen for each
// microphone, the first fingerprint recorded for each file, and a list of the exhibits exported.
//
// Kept in its own file (casework.json) beside review.json. Every change is a read-modify-write of one part,
// done in a single step in the main process, so a slow background job can never put back an old copy.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const empty = () => ({ version: 1, bookmarks: [], clock: null, langs: {}, fingerprints: {}, checks: [], exhibits: [] });
const file = (id) => path.join(store.dir(id), 'casework.json');

function load(id) {
  let raw;
  try { raw = fs.readFileSync(file(id), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return empty();
    throw e; // exists but can't be read right now: never treat that as "no notes"
  }
  try { return Object.assign(empty(), JSON.parse(raw)); } catch (_) {
    // A damaged file is set aside, not overwritten, so its contents can still be recovered by hand.
    fs.renameSync(file(id), file(id) + '.damaged-' + Date.now());
    return empty();
  }
}

function write(id, data) {
  const tmp = file(id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file(id));
}

// Change the case work in one step. `fn` edits the object in place.
function update(id, fn) {
  const d = load(id);
  const r = fn(d);
  write(id, d);
  return r === undefined ? d : r;
}

// The parts the review window may replace. Fingerprints, checks and exhibits are only written by the main process.
const PARTS = { bookmarks: Array.isArray, clock: (v) => v === null || typeof v === 'object', langs: (v) => !!v && typeof v === 'object' };
function setPart(id, part, value) {
  if (!Object.prototype.hasOwnProperty.call(PARTS, part) || !PARTS[part](value)) return false;
  update(id, (d) => { d[part] = value; });
  return true;
}

module.exports = { load, update, setPart };
