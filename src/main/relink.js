'use strict';
// Reconnects a case to its saved work after its folder was moved, renamed or copied.
//
// A case is stored under an id made from its folder path, so the same videos in a new place look like a new
// case. Here the videos themselves (file name + exact size) are used to recognise the earlier case, and its
// transcripts, corrections, names and sync adjustments are brought over. Evidence folders are only ever read.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const review = require('./review');

const sig = (name, size) => `${name}|${size}`;
const caseFiles = (p) => (p.groups || []).flatMap((g) => g.files || []);
const exists = (p) => { try { fs.statSync(p); return true; } catch (_) { return false; } };

// name, size and modified time of each video
function describe(paths) {
  const out = [];
  for (const p of paths) { try { const st = fs.statSync(p); out.push({ path: p, name: path.basename(p), size: st.size, mtimeMs: Math.round(st.mtimeMs) }); } catch (_) { /* unreadable: reported by the analysis */ } }
  return out;
}

// Something a person did (as opposed to files the app can make again by itself).
function hasReviewWork(id) {
  const p = store.load(id);
  if (p && Object.keys(p.nudges || {}).length) return true;
  return review.hasContent(id) || store.workFiles(id).length > 0;
}
function hasTranscripts(id) {
  try { return fs.readdirSync(path.join(store.casePath(id), 'transcripts')).some((f) => f.endsWith('.json')); } catch (_) { return false; }
}

function matchCount(project, files) {
  const have = new Set(files.map((f) => sig(f.name, f.size)));
  // Videos added from another folder that are still there didn't move with the case, so they don't count either way.
  const added = new Set(project.added || []);
  const old = caseFiles(project).filter((f) => !(added.has(f.path) && !have.has(sig(f.name, f.size)) && exists(f.path)));
  return { matched: old.filter((f) => have.has(sig(f.name, f.size))).length, total: old.length };
}

// Two paths to the very same folder (a mapped drive letter and its \\server\share name, for example).
function sameFolder(a, b) {
  try {
    const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true });
    return x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
  } catch (_) { return false; }
}

// The earlier case these videos most likely belong to, or null. `targetId` is the id for the new location.
function findEarlierCase(targetId, files) {
  if (!files.length || hasReviewWork(targetId)) return null;
  const target = store.load(targetId);
  const declined = new Set((target && target.notFrom) || []);
  const paths = new Set(files.map((f) => f.path));
  const others = store.ids().filter((id) => id !== targetId).map((id) => [id, store.load(id)]).filter(([, p]) => p && p.folder);
  // Another case already uses these files right here: this is a different selection of them, not a move.
  // (A video merely added to another case says nothing about where that case's folder is.)
  if (others.some(([, p]) => { const added = new Set(p.added || []); return caseFiles(p).some((f) => paths.has(f.path) && !added.has(f.path)); })) return null;
  let best = null;
  for (const [id, p] of others) {
    if (declined.has(id)) continue;
    const m = matchCount(p, files);
    if (m.matched * 2 < m.total || !m.matched) continue;
    const work = hasReviewWork(id);
    if (!work && !hasTranscripts(id)) continue;
    const cand = { id, project: p, ...m, work, folderGone: !exists(p.folder) };
    const rank = (c) => [c.work ? 1 : 0, c.matched, c.project.updatedAt || 0];
    if (!best || rank(cand).reduce((r, v, i) => r || v - rank(best)[i], 0) > 0) best = cand;
  }
  return best;
}

// project.json rewritten for the new location. Files that did not turn up there are kept as they were, and
// the analysis that follows drops them.
function rewrite(project, newId, folder, selection, files) {
  const p = JSON.parse(JSON.stringify(project));
  const bySig = new Map(files.map((f) => [sig(f.name, f.size), f]));
  const key = (f) => `${f.path}|${f.size}|${f.mtimeMs}`;
  const newKey = new Map();
  p.earlierHashes = p.earlierHashes || [];
  for (const g of p.groups || []) {
    for (const f of g.files) {
      const n = bySig.get(sig(f.name, f.size));
      if (!n) continue;
      const before = key(f), was = f.path;
      if (n.path === was) continue;
      f.path = n.path; f.mtimeMs = n.mtimeMs;
      if (p.added) p.added = p.added.map((x) => (x === was ? n.path : x));
      newKey.set(before, key(f));
      // A fingerprint describes the file that was read at the time. It is kept on record, but not shown as
      // the fingerprint of the file in the new place until that one has been read too.
      const h = p.hashes && p.hashes[was];
      if (h) { p.earlierHashes.push({ ...h, name: f.name, path: was }); delete p.hashes[was]; }
    }
    if (newKey.has(g.sourceKey)) g.sourceKey = newKey.get(g.sourceKey);
    for (const t of g.tracks || []) if (t.wav) t.wav = path.join(store.casePath(newId), 'audio', g.id, path.basename(t.wav.replace(/\\/g, '/')));
  }
  if (p.sync && p.sync.key) for (const [a, b] of newKey) p.sync.key = p.sync.key.split(a).join(b);
  p.earlierFolders = [...(p.earlierFolders || []), { folder: project.folder, until: Date.now() }];
  p.id = newId; p.folder = path.resolve(folder); p.selection = selection || null;
  return p;
}

// Large files the app made (audio, local video copies) are shared rather than duplicated; any that can't be
// shared are simply made again.
function linkTree(from, to) {
  let ents = [];
  try { ents = fs.readdirSync(from, { withFileTypes: true }); } catch (_) { return; }
  fs.mkdirSync(to, { recursive: true });
  for (const e of ents) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) linkTree(a, b);
    else { try { fs.linkSync(a, b); } catch (_) { /* made again when needed */ } }
  }
}
// Plain recursive copy. fs.cpSync is avoided: on Windows some Node versions end the whole process, with no error,
// when a path contains an accented letter.
function copyTree(from, to) {
  if (!fs.statSync(from).isDirectory()) { fs.copyFileSync(from, to); return; }
  fs.mkdirSync(to, { recursive: true });
  for (const n of fs.readdirSync(from)) copyTree(path.join(from, n), path.join(to, n));
}
const BIG = new Set(['audio', 'proxies', 'staging']);
function copyCase(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (name === 'staging') continue;
    if (BIG.has(name)) linkTree(path.join(from, name), path.join(to, name));
    else copyTree(path.join(from, name), path.join(to, name));
  }
}

// Bring the work of case `oldId` to the new location. When the old folder is gone the case moves; when it is
// still there (the folder was copied) the old case keeps its work and the new one gets a copy.
function adopt(oldId, { newId, folder, selection = null, files }) {
  const old = store.load(oldId);
  if (!old) throw new Error('The earlier case could not be read.');
  if (hasReviewWork(newId)) throw new Error('This location already has its own saved corrections, so nothing was changed.');
  const project = rewrite(old, newId, folder, selection, files);
  const from = store.casePath(oldId), to = store.casePath(newId);

  // What was already stored for the new location holds no corrections, but it is set aside, not deleted.
  let aside = null;
  if (exists(to)) {
    aside = path.join(store.setAsideDir(), `${newId}-${Date.now()}`);
    fs.renameSync(to, aside);
  }
  let moved = false;
  try {
    if (!exists(old.folder)) { try { fs.renameSync(from, to); moved = true; } catch (_) { /* in use: copy instead */ } }
    if (!moved) copyCase(from, to);
    store.save(newId, project);
  } catch (e) {
    if (moved) fs.renameSync(to, from); else fs.rmSync(to, { recursive: true, force: true });
    if (aside) fs.renameSync(aside, to);
    throw e;
  }
  if (aside) for (const big of BIG) { try { fs.rmSync(path.join(aside, big), { recursive: true, force: true }); } catch (_) { /* ignore */ } }
  return { moved };
}

module.exports = { copyTree, describe, caseFiles, findEarlierCase, matchCount, adopt, sameFolder, hasReviewWork };
