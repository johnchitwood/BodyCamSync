'use strict';
// Decides which sightings of faces could be the same person. Plain arithmetic, checked by scripts/smoke.js.
//
// A sighting is one unbroken appearance of a face on one camera: { key, cam, t0, t1, e (128 numbers or null), q, mixed }.
// The reviewer's decisions are { yes: { key: personId }, no: { key: [personId] } }. Suggestions are measured only
// against sightings the reviewer has confirmed, never against other suggestions, so one wrong guess cannot spread.
(function () {
  // Cosine similarity needed before a match is suggested. The makers of the face model use 0.363 for good photographs;
  // body camera pictures are worse, so the normal setting asks for more.
  const LEVELS = { loose: 0.36, normal: 0.45, strict: 0.55 };

  const similarity = (a, b) => { let s = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return s / (Math.sqrt(x * y) || 1); };
  // Two faces in one camera's picture at the same moment are two people, however alike they look.
  const together = (a, b) => a.cam === b.cam && a.key !== b.key && Math.min(a.t1, b.t1) - Math.max(a.t0, b.t0) > 0.3;
  const usable = (s) => !!s.e && !s.mixed;

  function sort(sightings, { yes = {}, no = {} } = {}, level = 'normal') {
    const need = LEVELS[level] || LEVELS.normal;
    const people = new Map(); // personId -> { confirmed: [], possible: [{ s, score }] }
    const rest = [];
    for (const s of sightings) {
      const id = yes[s.key];
      if (id) { if (!people.has(id)) people.set(id, { confirmed: [], possible: [] }); people.get(id).confirmed.push(s); } else rest.push(s);
    }
    const left = [];
    for (const s of rest) {
      let best = null, score = need;
      if (usable(s)) for (const [id, p] of people) {
        if ((no[s.key] || []).includes(id) || p.confirmed.some((c) => together(c, s))) continue;
        for (const c of p.confirmed) if (c.e) { const v = similarity(s.e, c.e); if (v >= score) { score = v; best = id; } }
      }
      if (best) people.get(best).possible.push({ s, score }); else left.push(s);
    }
    // One person can't be in the same picture twice: of two suggestions that overlap, only the closer one stays.
    for (const p of people.values()) {
      p.possible.sort((a, b) => b.score - a.score);
      const keep = [];
      for (const x of p.possible) if (keep.some((k) => together(k.s, x.s))) left.push(x.s); else keep.push(x);
      p.possible = keep;
      p.confirmed.sort((a, b) => a.t0 - b.t0);
    }
    return { people, groups: group(left, need + 0.03) };
  }

  // Faces nobody has named: put look-alikes together, clearest first. Prefers two groups for one person over one group
  // for two people.
  function group(list, need) {
    const groups = [];
    for (const s of [...list].sort((a, b) => b.q - a.q)) {
      let home = null, score = need;
      if (usable(s)) for (const g of groups) {
        if (!g.sum || g.items.some((x) => together(x, s))) continue;
        const v = similarity(s.e, g.sum);
        if (v >= score) { score = v; home = g; }
      }
      if (home) { home.items.push(s); home.sum = home.sum.map((x, i) => x + s.e[i]); } else groups.push({ items: [s], sum: usable(s) ? [...s.e] : null });
    }
    for (const g of groups) { g.seconds = g.items.reduce((a, s) => a + s.t1 - s.t0, 0); g.best = g.items[0]; g.items.sort((a, b) => a.t0 - b.t0); }
    return groups.sort((a, b) => b.seconds - a.seconds);
  }

  // Where a box is at frame position k (may fall between two looks). Null when the thing wasn't seen around then.
  function boxAt(b, k, gap = 2) {
    let lo = 0, hi = b.length / 6 - 1, i = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m * 6] <= k) { i = m; lo = m + 1; } else hi = m - 1; }
    if (i < 0) return b[0] - k <= 0.5 ? b.slice(1, 6) : null;
    const p = i * 6, q = p + 6;
    if (q >= b.length) return k - b[p] <= 0.5 ? b.slice(p + 1, p + 6) : null;
    if (b[q] - b[p] > gap) return k - b[p] <= 0.5 ? b.slice(p + 1, p + 6) : b[q] - k <= 0.5 ? b.slice(q + 1, q + 6) : null;
    const f = (k - b[p]) / (b[q] - b[p]);
    return [1, 2, 3, 4, 5].map((n) => b[p + n] + (b[q + n] - b[p + n]) * f);
  }

  const api = { LEVELS, similarity, together, sort, boxAt };
  if (typeof module !== 'undefined') module.exports = api;
  else { window.BCS = window.BCS || {}; window.BCS.facematch = api; }
})();
