'use strict';
// Search every case prepared on this computer: transcript lines (as corrected by the reviewer), people and
// officers' names, and bookmarks. Reads only the app's own files, so it works while the evidence drive is away.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const review = require('./review');
const casework = require('./casework');
const transcribe = require('./transcribe');

const PER_CASE = 40;
const fold = (s) => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").toLowerCase();

function caseIds() {
  try { return fs.readdirSync(path.join(store.baseDir(), 'projects'), { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(store.baseDir(), 'projects', e.name, 'project.json'))).map((e) => e.name); } catch (_) { return []; }
}

// The lines of one track with the reviewer's corrections applied. Deleted lines are left out.
function linesOf(track, rv) {
  const ek = transcribe.editKey(track.groupId, track.track, track.lang);
  const stale = rv.base && rv.base[ek] && rv.base[ek] !== track.key; // edits belong to an older transcript
  const out = [];
  // Possible-noise lines (x0, x1…) are searched too, and marked.
  const all = [...track.segments.map((s, i) => [s, `${ek}_${i}`]), ...(track.omitted || []).map((s, i) => [s, `${ek}_x${i}`])];
  all.forEach(([s, key]) => {
    const ed = stale ? null : rv.lines[key];
    if (!ed) { out.push({ local: s.s, text: s.text, flag: !!s.reason }); return; }
    if (ed.parts) { for (const p of ed.parts) if (!p.deleted) out.push({ local: s.s + (s.e - s.s) * (p.t0 || 0), text: p.text, person: p.person }); return; }
    if (!ed.deleted) out.push({ local: s.s, text: ed.text != null ? ed.text : s.text, person: ed.person });
  });
  return out;
}

function searchCase(id, q) {
  const p = store.load(id);
  if (!p || !p.folder || !p.groups) return null;
  const rv = review.load(id), cw = casework.load(id);
  const start = (gid) => { const g = p.groups.find((x) => x.id === gid); return g ? (g.start || 0) + ((p.nudges || {})[gid] || 0) : 0; };
  const label = (gid) => { const g = p.groups.find((x) => x.id === gid); return g ? g.label : ''; };
  const hits = [];
  for (const g of p.groups) if (fold([g.officer, g.unit, g.label].join(' ')).includes(q) || g.files.some((f) => fold(f.name).includes(q))) hits.push({ kind: 'camera', camId: g.id, t: start(g.id), text: g.files[0].name, cam: g.label });
  for (const x of rv.people || []) if (fold(x.name).includes(q)) hits.push({ kind: 'person', text: x.name });
  for (const b of cw.bookmarks) if (fold(b.title + ' ' + (b.note || '')).includes(q)) hits.push({ kind: 'bookmark', camId: b.camId, t: b.local != null ? start(b.camId) + b.local : b.t, text: [b.title, b.note].filter(Boolean).join(': '), cam: label(b.camId) });
  const names = new Map((rv.people || []).map((x) => [x.id, x.name]));
  const lines = [];
  const tr = transcribe.getTranscripts(id);
  for (const t of tr.tracks) for (const l of linesOf(t, rv)) if (fold(l.text).includes(q)) lines.push({ kind: 'line', camId: t.groupId, local: l.local, t: start(t.groupId) + l.local, text: l.text, cam: label(t.groupId), who: names.get(l.person) || '', flag: !!l.flag });
  lines.sort((a, b) => a.t - b.t);
  const total = hits.length + lines.length;
  return { id, name: p.name, folder: p.folder, selection: p.selection || null, updatedAt: p.updatedAt || 0, reachable: fs.existsSync(p.folder), transcribed: tr.tracks.length, expected: p.groups.reduce((a, g) => a + (g.tracks || []).filter((t) => !t.silent).length, 0), total, hits: [...hits, ...lines].slice(0, PER_CASE) };
}

function searchAll(query) {
  const q = fold(query).replace(/\s+/g, ' ').trim();
  const out = { query: String(query || ''), cases: [], searched: 0, incomplete: [], failed: [] };
  if (q.length < 2) return out;
  for (const id of caseIds()) {
    try {
      const r = searchCase(id, q);
      if (!r) { out.failed.push(id); continue; }
      out.searched++;
      if (r.transcribed < r.expected) out.incomplete.push(r.name);
      if (r.total) out.cases.push(r);
    } catch (_) { out.failed.push(id); }
  }
  out.cases.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

module.exports = { searchAll, linesOf };
