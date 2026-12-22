'use strict';
// Project state lives in the app's own data folder. The evidence folder is never written to.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let BASE = null;
function init(baseDir) { BASE = path.join(baseDir, 'projects'); fs.mkdirSync(BASE, { recursive: true }); }
function baseDir() { return path.dirname(BASE); }
function idFor(folder) { return crypto.createHash('sha1').update(path.resolve(folder)).digest('hex').slice(0, 12); }
// a hand-picked set of files is its own case, identified by exactly which files were picked
function idForFiles(files) { return crypto.createHash('sha1').update('files:' + [...files].map((f) => path.resolve(f)).sort().join('\n')).digest('hex').slice(0, 12); }
function casePath(id) { return path.join(BASE, id); }
function dir(id) { const d = casePath(id); fs.mkdirSync(d, { recursive: true }); return d; }
function file(id) { return path.join(casePath(id), 'project.json'); }
function setAsideDir() { const d = path.join(baseDir(), 'set-aside'); fs.mkdirSync(d, { recursive: true }); return d; }
// Reviewer work kept in the case folder besides review.json (casework.json, findings.json, …)
const isWorkFile = (n) => /^[a-z][a-z-]*\.json$/.test(n) && n !== 'project.json' && n !== 'review.json';
function workFiles(id) { try { return fs.readdirSync(casePath(id)).filter(isWorkFile); } catch (_) { return []; } }
function ids() { try { return fs.readdirSync(BASE, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch (_) { return []; } }

function load(id) {
  try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch (_) { return null; }
}
function save(id, project) {
  dir(id);
  project.updatedAt = Date.now();
  const tmp = file(id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(project));
  fs.renameSync(tmp, file(id));
}
// Change a few fields of a case. It is read again right before writing, so a long-running job can never put back
// an old copy of something the user changed in the meantime.
function update(id, fn) {
  const p = load(id);
  if (!p) return false;
  fn(p);
  save(id, p);
  return true;
}
function recents() {
  const out = [];
  let ents = [];
  try { ents = fs.readdirSync(BASE, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const p = load(e.name);
    if (p && p.folder) out.push({ id: p.id, folder: p.folder, name: p.name, updatedAt: p.updatedAt || 0, cameras: (p.groups || []).length, exists: fs.existsSync(p.folder), selection: p.selection || null, cacheBytes: dirBytes(path.join(BASE, e.name)), proxyBytes: dirBytes(path.join(BASE, e.name, 'proxies')), audioBytes: dirBytes(path.join(BASE, e.name, 'audio')) });
  }
  // the newest twelve, plus every older case whose folder is missing, so its work can still be located
  return out.sort((a, b) => b.updatedAt - a.updatedAt).filter((r, i) => i < 12 || !r.exists);
}
function dirBytes(d) {
  let total = 0;
  const walk = (p) => { let ents = []; try { ents = fs.readdirSync(p, { withFileTypes: true }); } catch (_) { return; } for (const e of ents) { const q = path.join(p, e.name); if (e.isDirectory()) walk(q); else { try { total += fs.statSync(q).size; } catch (_) { /* ignore */ } } } };
  walk(d);
  return total;
}
function cacheBytes(id) {
  let total = 0;
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : (total += fs.statSync(p).size); } };
  try { walk(dir(id)); } catch (_) { /* ignore */ }
  return total;
}

module.exports = { init, baseDir, idFor, idForFiles, casePath, setAsideDir, isWorkFile, workFiles, ids, dir, load, save, update, recents, cacheBytes };
