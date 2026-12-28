'use strict';
// Transcript tab: merged speech from every camera, speaker labels, search, and the reviewer's edit layer.
//
// Integrity model: the machine transcript (and the machine speaker detection) are never modified.
// Everything the reviewer does -- renaming voices, reassigning speakers, correcting words, splitting or
// deleting lines -- is stored separately (review.json) with a history, and can be reverted line by line.
(function () {
  const bcs = window.bcs;
  const P = window.BCS.progress;
  const C = () => window.BCS.ctx;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const PALETTE = ['#ff9f7a', '#7ad1ff', '#b6e36b', '#ffcf5c', '#d99bff', '#6ee7c8', '#ff8fb1', '#9aa7ff', '#e0b48a', '#8fd6a8'];
  const emptyReview = () => ({ version: 1, people: [], clusters: {}, lines: {}, log: [], base: {}, dismissed: [] });
  const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); };

  const TR = {
    status: null, spkStatus: null, data: { tracks: [] }, spk: {}, review: emptyReview(), stale: new Set(),
    lines: [], vis: [], q: '', hideRepeats: true, off: new Set(), follow: true, showDeleted: false, showFlagged: true, flagged: 0, leftOut: 0, peopleOpen: false,
    running: false, queued: false, progress: {}, overall: 0, model: null, error: '',
    asked: false, spkStopped: false, // the user pressed the button for this case; the user stopped speaker identification
    spkRun: { running: false, overall: 0, progress: {} }, spkModel: null, spkError: '',
    editing: null, draft: null, _now: -1, lastScroll: 0, matchCount: 0, sel: new Set(), lastSelIdx: null, _batch: null,
  };

  // ---------- helpers ----------
  const gkey = (gid, track) => `${gid}_${track}`;
  // Corrections are kept apart for each language a microphone was transcribed in (English keeps the plain key).
  const ekey = (t) => gkey(t.groupId, t.track) + (t.lang && t.lang !== 'en' ? '@' + t.lang : '');
  const lineT = (l) => l.cam.start + l.local;
  const markRe = (q) => new RegExp('(' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig');
  // Work goes on for a case that is no longer on screen; its messages are not about this one.
  const isOpen = (m) => { const p = C().S.project; return !!p && (!m.projectId || m.projectId === p.id); };
  const newId = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

  const personById = (id) => TR.review.people.find((p) => p.id === id) || null;
  const virtuals = new Map();
  function virtualPerson(gk, c) {
    const id = `auto:${gk}:${c}`;
    let v = virtuals.get(id);
    if (!v) { v = { id, auto: true, gk, c, name: '', label: c < 0 ? 'Other voices' : `Speaker ${c + 1}`, color: c < 0 ? '#6b737e' : PALETTE[(hash(gk) + c) % PALETTE.length] }; virtuals.set(id, v); }
    return v;
  }
  const displayName = (p) => (p ? (p.name || p.label || 'Speaker') : 'Unassigned');

  function resolvePerson(l) {
    if (l.override !== undefined) return l.override === null ? null : (personById(l.override) || null);
    if (l.cluster == null) return null;
    const map = TR.review.clusters[l.gk] || {};
    if (Object.prototype.hasOwnProperty.call(map, l.cluster)) {
      const m = map[l.cluster];
      if (m === null) return null;
      return personById(m) || virtualPerson(l.gk, l.cluster);
    }
    return virtualPerson(l.gk, l.cluster);
  }

  const STOP = new Set('the a an and or of to in on is it that this was for with as at be you i we he she they are not but if so do did have has had your my me can will just um uh'.split(' '));
  const toks = (t) => new Set(t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}' ]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)));
  function similar(a, b) {
    if (!a.size || !b.size) return false;
    let inter = 0; for (const x of a) if (b.has(x)) inter++;
    return inter / Math.min(a.size, b.size) >= 0.6 && inter >= 2;
  }

  // which detected voice overlaps a transcript segment the most
  function clusterFor(sp, s, e) {
    if (!sp || !sp.segments) return null;
    const acc = new Map();
    for (const d of sp.segments) {
      if (d.e <= s) continue;
      if (d.s >= e) break;
      const ov = Math.min(e, d.e) - Math.max(s, d.s);
      if (ov > 0) acc.set(d.c, (acc.get(d.c) || 0) + ov);
    }
    let best = null, bv = 0;
    for (const [c, v] of acc) if (v > bv) { bv = v; best = c; }
    return bv >= Math.min(0.5, (e - s) * 0.3) ? best : null;
  }

  // ---------- review persistence ----------
  let saveTimer = 0, pending = null;
  function persist() {
    clearTimeout(saveTimer);
    const S = C().S; if (!S.project) return;
    const id = S.project.id, review = TR.review; // the case being edited, even if another one is opened meanwhile
    pending = () => { pending = null; clearTimeout(saveTimer); return bcs.invoke('review:save', id, review); };
    saveTimer = setTimeout(() => pending && pending(), 300);
  }
  const flush = async () => { if (pending) await pending(); };
  function stamp(key) { const gk = key.replace(/_x?\d+$/, ''); const t = TR.data.tracks.find((x) => ekey(x) === gk); if (t && t.key) TR.review.base[gk] = t.key; }

  // ---------- loading ----------
  function reset() {
    const S = C().S;
    TR.sel.clear(); TR.lastSelIdx = null;
    if (TR.caseId && dirty()) unfinished.set(TR.caseId, TR.draft); // a correction not yet saved waits for the case to be opened again
    TR.caseId = S.project ? S.project.id : null;
    TR.off.clear(); TR.q = ''; TR.progress = {}; TR.running = false; TR.error = ''; endEdit(); TR._now = -1;
    TR.queued = false; TR.asked = false; TR.spkStopped = false; TR._afterSpkModel = null; P.stop('transcript'); P.stop('speakers');
    TR.data = { tracks: [] }; TR.lines = []; TR.allLines = []; TR.vis = [];
    TR.spkRun = { running: false, overall: 0, progress: {} }; TR.spkError = ''; TR.review = emptyReview(); TR.spk = {}; TR.stale.clear();
    virtuals.clear(); closeMenu();
    S.tr = TR;
  }

  async function load() {
    const S = C().S;
    if (!S.project) return;
    const id = S.project.id;
    await flush(); // recordings finish while the reviewer is working: save the latest edit before reading the edits back
    const [status, data, spkStatus, spk, saved] = await Promise.all([bcs.invoke('transcript:status'), bcs.invoke('transcript:get', id), bcs.invoke('speakers:status', id), bcs.invoke('speakers:get', id), bcs.invoke('review:get', id)]);
    if (!S.project || S.project.id !== id) return; // another case was opened meanwhile
    Object.assign(TR, { status, data, spkStatus, spk });
    let rec = null;
    if (!pending) { TR.review = Object.assign(emptyReview(), saved); rec = TR.review.recovered; delete TR.review.recovered; } // else: edited just now, and newer than what was read
    if (rec) C().toast(rec === 'copy' ? 'The saved corrections for this case were damaged. The most recent good copy was restored; check your last few edits.' : 'The saved corrections for this case were damaged and no good copy was found. The damaged file was kept.', 15000);
    TR.leftOut = TR.data.tracks.reduce((a, t) => a + (t.leftOut || 0), 0);
    TR.running = !!TR.data.running || TR.running;
    TR.spkRun.running = !!spkStatus.running || TR.spkRun.running;
    TR.stale.clear();
    for (const t of TR.data.tracks) { const gk = ekey(t); const b = TR.review.base[gk]; if (b && t.key && b !== t.key) TR.stale.add(gk); }
    buildLines();
    if (unfinished.has(id) && !TR.editing) { TR.draft = unfinished.get(id); TR.editing = TR.draft.key; unfinished.delete(id); }
    checkDraft();
  }

  // ---------- building the visible list ----------
  function buildLines() {
    const S = C().S;
    const lines = [];
    for (const tr of TR.data.tracks || []) {
      const cam = S.cams.find((c) => c.id === tr.groupId); if (!cam) continue;
      const tk = cam.group.tracks.find((t) => t.index === tr.track);
      const gk = gkey(tr.groupId, tr.track);
      const sp = TR.spk[gk];
      const ek = ekey(tr);
      const stale = TR.stale.has(ek);
      // Lines that match a known noise pattern are numbered separately (x0, x1…) and shown marked, never dropped.
      const all = [...tr.segments.map((s, idx) => [s, idx, `${ek}_${idx}`]), ...(tr.omitted || []).map((s, idx) => [s, idx, `${ek}_x${idx}`])];
      all.forEach(([s, idx, key]) => {
        const flag = s.reason || null;
        const ed = stale ? null : (TR.review.lines[key] || null);
        const cluster = clusterFor(sp, s.s, s.e);
        const base = { key, seg: idx, camId: cam.id, track: tr.track, mic: tk ? tk.friendly : '', cam, gk, lang: tr.lang || 'en', cluster, conf: s.conf, machine: s.text, ed, flag: ed ? null : flag };
        if (ed && ed.parts) {
          ed.parts.forEach((p, pi) => {
            if (p.deleted && !TR.showDeleted) return;
            const t0 = p.t0 || 0;
            const next = ed.parts.slice(pi + 1).find((q) => !q.deleted);
            const t1 = next ? next.t0 : 1;
            lines.push({ ...base, part: pi, split: true, local: s.s + (s.e - s.s) * t0, len: (s.e - s.s) * (t1 - t0), text: p.text, w: null, edited: true, deleted: !!p.deleted, override: p.person, noMerge: true });
          });
          return;
        }
        if (ed && ed.deleted && !TR.showDeleted) return;
        const edited = !!(ed && ed.text != null && ed.text !== s.text);
        lines.push({ ...base, local: s.s, len: s.e - s.s, text: edited ? ed.text : s.text, w: edited ? null : s.w, edited, deleted: !!(ed && ed.deleted), override: ed && ed.person !== undefined ? ed.person : undefined, noMerge: edited || !!(ed && (ed.deleted || ed.person !== undefined)) });
      });
    }
    for (const l of lines) { l.person = resolvePerson(l); l.alts = []; l.toks = toks(l.text); }
    lines.sort((a, b) => lineT(a) - lineT(b));
    TR.allLines = lines; // every line, before repeats are folded (used to match voices across cameras)
    if (window.BCS.findings) setTimeout(() => window.BCS.findings.linesChanged(), 0); // suggested key moments follow edits

    // fold the same utterance heard on several microphones into one line (best-heard version shown)
    const groups = [];
    for (const l of lines) {
      let home = null;
      if (TR.hideRepeats && !l.noMerge) {
        for (let i = groups.length - 1; i >= 0 && lineT(l) - lineT(groups[i][0]) < 6; i--) {
          const g = groups[i], k = g[0];
          if (k.noMerge) continue;
          if (g.some((x) => x.camId === l.camId && x.track === l.track)) continue;
          if (similar(k.toks, l.toks)) { home = g; break; }
        }
      }
      if (home) home.push(l); else groups.push([l]);
    }
    const kept = [];
    for (const g of groups) {
      let rep = g[0];
      for (const x of g) if (rep.flag && !x.flag) rep = x; else if (!!x.flag === !!rep.flag && x.conf * x.text.length > rep.conf * rep.text.length * 1.15) rep = x;
      rep = g.find((x) => TR.editing === editKeyOf(x)) || rep; // a line being corrected stays in sight
      rep.alts = g.filter((x) => x !== rep);
      kept.push(rep);
    }
    kept.sort((a, b) => lineT(a) - lineT(b));
    // Running line numbers, like a pleading page. Deleted lines have none, so showing them never changes a cite.
    // Possible-noise lines keep their number while hidden, for the same reason.
    let num = 0;
    kept.forEach((l) => { l.n = l.deleted ? null : ++num; });
    TR.flagged = kept.filter((l) => l.flag).length;
    TR.flaggedHidden = TR.showFlagged ? 0 : TR.flagged;
    TR.lines = TR.showFlagged ? kept : kept.filter((l) => !l.flag || TR.editing === editKeyOf(l));
    if (window.BCS.captions) setTimeout(() => window.BCS.captions.update(), 0); // on-screen captions follow edits
  }

  // ---------- one line ----------
  const LINES_PER_PAGE = 25;
  const pageOf = (l) => (l.n == null ? null : Math.ceil(l.n / LINES_PER_PAGE));
  const lineOnPage = (l) => (l.n == null ? null : ((l.n - 1) % LINES_PER_PAGE) + 1);

  function lineHtml(l, i) {
    const editing = TR.editing === l.key + (l.part != null ? '#' + l.part : '');
    let body;
    if (editing) {
      body = `<div class="tl-edit-wrap" style="grid-column:2/4"><textarea class="tl-edit" rows="3" spellcheck="true">${esc(TR.draft ? TR.draft.text : l.text)}</textarea>
        <div class="tl-edit-bar"><button class="btn small primary" data-act="save">Save</button><button class="btn small ghost" data-act="cancel">Cancel</button><span class="grow"></span>
        <button class="btn small ghost" data-act="split" title="Split into two lines at the cursor">Split here</button>
        <button class="btn small ghost" data-act="delete">${l.deleted ? 'Restore' : 'Delete'}</button>
        ${l.edited && !l.split ? '<button class="btn small ghost" data-act="revert" title="Go back to the machine text">Revert</button>' : ''}${l.split ? '<button class="btn small ghost" data-act="unsplit" title="Rejoin the split line">Unsplit</button>' : ''}</div>
        <div class="tl-edit-keys"><button class="linkbtn" data-act="replay">Hear it again</button> ${window.BCS_KEYS.mod}J<button class="linkbtn" data-act="toggle">Play or pause</button> ${window.BCS_KEYS.mod}K</div></div>`;
    } else {
      const words = (l.w && l.w.length ? l.w : [[l.text, 1]]).map(([w, p]) => {
        let h = esc(w);
        if (TR.q) h = h.replace(markRe(esc(TR.q)), '<mark>$1</mark>');
        return p < 0.45 ? `<span class="lowc" title="Low confidence">${h}</span>` : h;
      }).join(' ');
      const why = l.deleted ? 'Deleted' : l.edited ? `<span title="Machine text: ${esc(l.machine)}">Edited by you</span>` : l.flag ? `<b title="${l.flag === 'repeat' ? 'The same line several times in a row. It may really have been repeated, or the software may have repeated it over noise.' : 'A phrase the software sometimes makes up over noise. It may also have been said.'}">Check audio</b> before relying on this line` : '';
      body = `<div><div class="tl-text" title="Double-click to edit">${words}</div>${why ? `<span class="tl-flags">${why}</span>` : ''}</div>`;
    }
    const p = l.person;
    const voices = Object.keys(TR.spk).length;
    // Before anyone's voice has been told apart, the best answer to "who" is whose camera heard it.
    const who = p || l.cluster != null || voices
      ? `<button class="spk-chip ${p ? '' : 'none'}" data-act="speaker" title="${p && p.auto ? 'Detected voice, not named yet. Click to name or change' : 'Change speaker'}">${esc(p ? displayName(p) : 'Unassigned')}${p && p.auto ? '<em>(unconfirmed)</em>' : ''}</button>`
      : `<span class="tl-cam">${esc(l.cam.shortLabel)}</span>`;
    const also = l.alts.length ? ` title="Also picked up by ${esc(l.alts.map((a) => a.cam.shortLabel + (a.mic ? ' (' + a.mic + ')' : '')).join(', '))}"` : '';
    const more = `<span${also}>${l.n == null ? '' : `Page ${pageOf(l)}, line ${lineOnPage(l)}, `}${esc(l.cam.shortLabel)}${l.mic && l.cam.group.tracks.filter((t) => !t.silent).length > 1 ? `, ${esc(l.mic)}` : ''}${l.alts.length ? ` and ${l.alts.length} more` : ''}</span><button class="pen" data-act="edit">Edit</button>`;
    return `<div class="tl ${l.deleted ? 'deleted' : ''} ${editing ? 'editing' : ''} ${TR.sel.has(editKeyOf(l)) ? 'sel' : ''}" data-i="${i}">
      <button class="tl-time" title="Jump here${l.n == null ? '' : `. Page ${pageOf(l)}, line ${lineOnPage(l)}`}">${C().tm(Math.max(0, lineT(l)))}</button>
      ${editing ? '' : `<div class="tl-who">${who}</div>`}${body}${editing ? '' : `<div class="tl-more">${more}</div>`}</div>`;
  }

  function visibleLines() {
    const q = TR.q.trim().toLowerCase();
    return TR.lines.filter((l) => TR.editing === editKeyOf(l) || !TR.off.has(l.camId) && (!q || l.text.toLowerCase().includes(q) || displayName(l.person).toLowerCase().includes(q)));
  }

  function fillList() {
    const box = $('#tr-list'); if (!box) return;
    const S = C().S;
    const vis = visibleLines();
    TR.vis = vis; TR.matchCount = vis.length;
    if (!TR.lines.length) { box.innerHTML = ''; S.timeline && S.timeline.setMarks([]); return; }
    let lastPage = 0;
    // moments the reviewer marked stand as headings at their place in the talk (not among search results)
    const marks = TR.q ? [] : window.BCS.notes.numbered().map((m) => ({ ...m }));
    const heads = (from, end, next) => { // a mark goes above the line being spoken when it was made, or the line about to start
      const until = Math.max(from + 0.75, Math.min(end, next - 0.75));
       let h = ''; while (marks.length && marks[0].t < until) { const m = marks.shift(); h += `<button class="tl-mark" data-mark="${m.id}" title="Jump here"><span><span class="no">${m.n}</span></span><b>${esc(m.title)}</b><span>${C().tm(m.t)}</span></button>`; } return h; };
    box.innerHTML = vis.length ? vis.map((l, i) => { const pg = pageOf(l) || lastPage; const page = pg !== lastPage ? `<div class="tl-page">Page ${pg}</div>` : ''; lastPage = pg; return page + heads(lineT(l), lineT(l) + Math.min(l.len, 2), vis[i + 1] ? lineT(vis[i + 1]) : Infinity) + lineHtml(l, i); }).join('') + heads(Infinity, Infinity, Infinity) : '<p style="padding:14px 0">No matches.</p>';
    const cnt = $('#tr-count');
    if (cnt) {
      cnt.textContent = [TR.q ? `${vis.length} match${vis.length === 1 ? '' : 'es'}` : '', TR.flaggedHidden ? `${TR.flaggedHidden} possible-noise line${TR.flaggedHidden === 1 ? '' : 's'} hidden (shown from the end of the transcript)` : ''].filter(Boolean).join('. ');
      cnt.hidden = !cnt.textContent;
    }
    S.timeline && S.timeline.setMarks(TR.q ? vis.map(lineT) : []);
    TR._now = -2; markNow(true);
    const ta = $('.tl-edit', box); if (ta) {
      autosize(ta);
      const f = document.activeElement;
      if (!f || !/^(INPUT|SELECT|TEXTAREA)$/.test(f.tagName)) { const at = TR.draft ? TR.draft.at : ta.value.length; ta.focus({ preventScroll: true }); ta.setSelectionRange(at, at); }
    }
  }
  const autosize = (ta) => { ta.style.height = 'auto'; ta.style.height = Math.min(220, ta.scrollHeight + 2) + 'px'; };

  function markNow(scroll) {
    const box = $('#tr-list'); if (!box || !TR.vis) return;
    const S = C().S;
    const T = S.engine.T + 0.15;
    let lo = 0, hi = TR.vis.length - 1, idx = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (lineT(TR.vis[mid]) <= T) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    if (idx >= 0 && T - lineT(TR.vis[idx]) > Math.max(4, TR.vis[idx].len + 2)) idx = -1;
    if (TR._now === idx && !scroll) return;
    const prev = box.querySelector('.tl.now'); if (prev) prev.classList.remove('now');
    TR._now = idx;
    if (idx < 0) return;
    const el = box.querySelector(`.tl[data-i="${idx}"]`);
    if (!el) return;
    el.classList.add('now');
    if (TR.follow && S.tab === 'transcript' && !TR.editing && Date.now() - TR.lastScroll > 4000) {
      const p = $('#panel'); const r = el.getBoundingClientRect(), pr = p.getBoundingClientRect();
      if (r.top < pr.top + 120 || r.bottom > pr.bottom - 40) p.scrollTop += r.top - pr.top - 150;
    }
  }

  function jumpTo(l) {
    const S = C().S;
    // Speech-to-text timestamps are good to about a second; start a little early so no words are missed.
    S.engine.seek(Math.max(0, lineT(l) - 1.0), { precise: true });
    C().selectCam(l.camId);
  }

  // ---------- editing ----------
  function snapshot(key) { return TR.review.lines[key] ? JSON.parse(JSON.stringify(TR.review.lines[key])) : null; }

  function logEdit(l, kind, from, to, prev) {
    TR.review.log.push({ at: Date.now(), key: l.key, kind, t: Math.round(lineT(l) * 10) / 10, cam: l.cam.shortLabel, from: from == null ? '' : String(from), to: to == null ? '' : String(to), prev, batch: TR._batch || undefined });
    if (TR.review.log.length > 3000) TR.review.log.splice(0, TR.review.log.length - 3000);
  }

  // Apply a change to the target of a line (the whole segment, or one part of a split segment).
  function mutate(l, kind, from, to, fn, defer = false) {
    const prev = snapshot(l.key);
    stamp(l.key);
    let ed = TR.review.lines[l.key] ? { ...TR.review.lines[l.key] } : {};
    if (ed.parts) ed.parts = ed.parts.map((p) => ({ ...p }));
    const target = l.part != null ? ed.parts[l.part] : ed;
    fn(target, ed);
    const clean = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; };
    clean(ed); if (ed.parts) ed.parts.forEach(clean);
    if (!Object.keys(ed).length) delete TR.review.lines[l.key]; else TR.review.lines[l.key] = ed;
    logEdit(l, kind, from, to, prev);
    if (!defer) { persist(); afterChange(); }
  }

  function afterChange() { buildLines(); fillList(); fillPeople(); }

  function saveText(l, text) {
    text = text.replace(/\s+/g, ' ').trim();
    if (text === l.text) return;
    if (!text) return mutate(l, 'delete', l.text, '', (t) => { t.deleted = true; });
    mutate(l, 'text', l.text, text, (t, ed) => {
      if (l.part != null) t.text = text;
      else if (text === l.machine) delete t.text; else t.text = text;
    });
  }
  function setPerson(l, personId) { // personId: string | null (unassigned) | undefined (back to detected voice)
    const was = displayName(l.person);
    mutate(l, 'speaker', was, personId === undefined ? '(detected voice)' : displayName(personId === null ? null : personById(personId)), (t) => { t.person = personId; });
  }
  function setCluster(gk, c, personId, line) {
    const prev = JSON.stringify(TR.review.clusters[gk] || {});
    TR.review.clusters[gk] = { ...(TR.review.clusters[gk] || {}), [c]: personId };
    TR.review.log.push({ at: Date.now(), key: gk + '*', kind: 'voice', t: line ? Math.round(lineT(line) * 10) / 10 : 0, cam: line ? line.cam.shortLabel : '', from: '', to: personId ? displayName(personById(personId)) : 'Unassigned', prevClusters: prev, gk, batch: TR._batch || undefined });
    persist(); afterChange();
  }
  function splitLine(l, text, cursor) {
    const a = text.slice(0, cursor).trim(), b = text.slice(cursor).trim();
    if (!a || !b) { C().toast('Put the cursor between two words to split.'); return false; }
    const frac = Math.min(0.95, Math.max(0.05, cursor / Math.max(1, text.length)));
    mutate(l, 'split', l.text, `${a} | ${b}`, (t, ed) => {
      const personId = l.override !== undefined ? l.override : (l.person && !l.person.auto ? l.person.id : undefined);
      if (l.part != null) {
        const cur = ed.parts[l.part];
        const t0 = cur.t0 || 0;
        const next = ed.parts.slice(l.part + 1).find((q) => !q.deleted);
        const t1 = next ? next.t0 : 1;
        const mid = t0 + (t1 - t0) * frac;
        cur.text = a;
        ed.parts.splice(l.part + 1, 0, { text: b, t0: mid, person: cur.person });
      } else {
        delete ed.text; delete ed.person; delete ed.deleted;
        ed.parts = [{ text: a, t0: 0, person: personId }, { text: b, t0: frac, person: personId }];
      }
    });
    return true;
  }
  function revertLine(l) { mutate(l, 'revert', l.text, l.machine, (t) => { delete t.text; }); }
  function unsplit(l) {
    const prev = snapshot(l.key);
    delete TR.review.lines[l.key];
    logEdit(l, 'unsplit', '', '', prev);
    persist(); afterChange();
  }
  function deleteLine(l) { mutate(l, l.deleted ? 'restore' : 'delete', l.text, '', (t) => { t.deleted = l.deleted ? undefined : true; }); }

  // With a target (the entry a notice's Undo button belongs to), only that change is undone; if newer
  // changes have been made since, or another case is open, say so instead of undoing something else.
  function undoLast(target) {
    const log = TR.review.log;
    const undoable = (x) => x.kind === 'voice' || (x.kind === 'merge' || x.kind === 'remove') && x.snap || x.kind === 'notsame' || (x.prev !== undefined && x.key);
    let i = log.length - 1;
    while (i >= 0 && !undoable(log[i])) i--;
    if (i < 0) { C().toast('Nothing to undo'); return false; }
    if (target && target.kind !== undefined && log[i] !== target && !(target.batch && log[i].batch === target.batch)) {
      C().toast('You have made newer changes since. Use Undo in the transcript panel to step back one change at a time.', 6000);
      return false;
    }
    // a bulk change (many lines, or a matched pair of voices) is undone as one step
    const e = log[i];
    const group = e.batch ? log.filter((x) => x.batch === e.batch && undoable(x)) : [e];
    for (let j = group.length - 1; j >= 0; j--) {
      const x = group[j];
      log.splice(log.indexOf(x), 1);
      if (x.kind === 'notsame') TR.review.dismissed = TR.review.dismissed.filter((k) => k !== x.pair);
      else if (x.snap) { // people merged, or a person removed
        const sn = x.snap;
        if (!TR.review.people.some((p) => p.id === sn.person.id)) TR.review.people.splice(Math.min(sn.at, TR.review.people.length), 0, sn.person);
        for (const [gk, c] of sn.clusters) if (TR.review.clusters[gk]) TR.review.clusters[gk][c] = sn.person.id;
        for (const [key, ed] of sn.lines) TR.review.lines[key] = ed;
        for (const key of sn.faces || []) if (x.kind === 'remove' || TR.review.faces.yes[key]) TR.review.faces.yes[key] = sn.person.id;
      } else if (x.kind === 'voice') TR.review.clusters[x.gk] = JSON.parse(x.prevClusters);
      else if (x.prev === null) delete TR.review.lines[x.key];
      else TR.review.lines[x.key] = x.prev;
    }
    prunePeople(group.map((x) => x.createdPerson).filter(Boolean));
    persist(); afterChange();
    C().toast(group.length > 1 ? `Undid the last change (${group.length} items)` : 'Undid the last change');
    return true;
  }

  // people the app created for a match ("Unnamed person N") disappear again if nothing uses them
  function prunePeople(createdIds = []) {
    const used = new Set();
    for (const m of Object.values(TR.review.clusters)) for (const v of Object.values(m)) if (v) used.add(v);
    for (const ed of Object.values(TR.review.lines)) { if (ed.person) used.add(ed.person); (ed.parts || []).forEach((p) => { if (p.person) used.add(p.person); }); }
    for (const v of Object.values((TR.review.faces || {}).yes || {})) used.add(v); // named from a face in the Find tab
    TR.review.people = TR.review.people.filter((p) => used.has(p.id) || !(createdIds.includes(p.id) || /^Unnamed person \d+$/.test(p.name)));
  }

  // ---------- selecting several lines ----------
  const editKeyOf = (l) => l.key + (l.part != null ? '#' + l.part : '');
  function selectedLines() { return TR.lines.filter((l) => TR.sel.has(editKeyOf(l))); }
  function refreshSel() {
    $$('#tr-list .tl').forEach((row) => { const l = TR.vis[parseInt(row.dataset.i, 10)]; row.classList.toggle('sel', !!l && TR.sel.has(editKeyOf(l))); });
    const bar = $('#tr-selbar'); if (!bar) return;
    const n = selectedLines().length;
    bar.hidden = n === 0;
    const c = $('#tr-selcount', bar); if (c) c.textContent = `${n} selected`;
  }
  function toggleSel(l, i) { const k = editKeyOf(l); if (TR.sel.has(k)) TR.sel.delete(k); else TR.sel.add(k); TR.lastSelIdx = i; refreshSel(); }
  function rangeSel(i) {
    const a = Math.min(TR.lastSelIdx, i), b = Math.max(TR.lastSelIdx, i);
    for (let j = a; j <= b; j++) if (TR.vis[j]) TR.sel.add(editKeyOf(TR.vis[j]));
    TR.lastSelIdx = i; refreshSel();
  }
  function clearSel() { TR.sel.clear(); TR.lastSelIdx = null; refreshSel(); }
  function bulk(kind, perLine) {
    const lines = selectedLines(); if (!lines.length) return;
    TR._batch = 'b' + Date.now().toString(36);
    for (const l of lines) perLine(l);
    TR._batch = null;
    TR.sel.clear(); TR.lastSelIdx = null;
    persist(); afterChange(); refreshSel();
    C().toast(`${kind} ${lines.length} line${lines.length === 1 ? '' : 's'}. ${window.BCS_KEYS.mod}Z to undo`);
  }
  function bulkAssign(personId) {
    bulk('Reassigned', (l) => mutate(l, 'speaker', displayName(l.person), personId === undefined ? '(detected voice)' : displayName(personId === null ? null : personById(personId)), (t) => { t.person = personId; }, true));
  }
  function bulkDelete() { bulk('Deleted', (l) => { if (!l.deleted) mutate(l, 'delete', l.text, '', (t) => { t.deleted = true; }, true); }); }

  // ---------- speaker menu ----------
  function closeMenu() { const m = $('#spk-menu'); if (m) m.remove(); document.removeEventListener('mousedown', onDocDown, true); }
  function onDocDown(e) { const m = $('#spk-menu'); if (m && !m.contains(e.target)) closeMenu(); }

  function openMenu(l, anchor, bulkMode = false) {
    closeMenu();
    const m = document.createElement('div');
    m.id = 'spk-menu'; m.className = 'menu';
    const canVoice = !bulkMode && l.cluster != null;
    const counts = new Map();
    for (const x of TR.lines) if (x.person) counts.set(x.person.id, (counts.get(x.person.id) || 0) + 1);
    const items = TR.review.people.map((p) => `<button class="mi" data-pid="${p.id}"><span>${esc(p.name)}</span><em>${counts.get(p.id) || 0}</em></button>`).join('');
    m.innerHTML = `<div class="mh">${bulkMode ? `Assign ${selectedLines().length} lines to…` : 'Who is speaking?'}</div>${items ? `<div class="ml">${items}</div>` : ''}
      <button class="mi" data-pid="__none"><span>Unassigned</span></button>
      <div class="mnew"><input id="mnew" placeholder="Name a new person…" spellcheck="false"><button class="btn small" data-new>Add</button></div>
      ${canVoice ? `<label class="mchk"><input type="checkbox" id="mall"> <span>Apply to every line from this voice on ${esc(l.cam.shortLabel)}</span></label>` : ''}
      ${bulkMode ? '<button class="mi sub" data-pid="__detected">Use the detected voices again</button>' : (l.override !== undefined && canVoice ? '<button class="mi sub" data-pid="__detected">Use the detected voice again</button>' : '')}`;
    document.body.appendChild(m);
    const r = anchor.getBoundingClientRect();
    const mw = 300;
    m.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.left)) + 'px';
    const below = r.bottom + 6, mh = m.offsetHeight;
    m.style.top = (below + mh > window.innerHeight - 8 ? Math.max(8, r.top - mh - 6) : below) + 'px';
    const choose = (pid) => {
      const all = $('#mall') && $('#mall').checked;
      closeMenu();
      const target = pid === '__none' ? null : pid;
      if (bulkMode) return bulkAssign(pid === '__detected' ? undefined : target);
      if (pid === '__detected') return setPerson(l, undefined);
      if (all && l.cluster != null) { if (l.override !== undefined) setPerson(l, undefined); setCluster(l.gk, l.cluster, target, l); }
      else setPerson(l, target);
    };
    m.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pid]'); if (b) return choose(b.dataset.pid);
      if (e.target.closest('[data-new]')) addFromInput();
    });
    const addFromInput = () => {
      const v = $('#mnew', m).value.trim(); if (!v) return;
      let p = TR.review.people.find((x) => x.name.toLowerCase() === v.toLowerCase());
      if (!p) { p = { id: newId(), name: v, color: PALETTE[TR.review.people.length % PALETTE.length] }; TR.review.people.push(p); persist(); }
      choose(p.id);
    };
    $('#mnew', m).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addFromInput(); } if (e.key === 'Escape') closeMenu(); e.stopPropagation(); });
    setTimeout(() => document.addEventListener('mousedown', onDocDown, true), 0);
    setTimeout(() => $('#mnew', m) && $('#mnew', m).focus(), 30);
  }

  // ---------- people panel ----------
  function voiceRows() {
    const S = C().S;
    const rows = [];
    for (const [gk, sp] of Object.entries(TR.spk)) {
      const [gid, track] = [gk.slice(0, gk.lastIndexOf('_')), Number(gk.slice(gk.lastIndexOf('_') + 1))];
      const cam = S.cams.find((c) => c.id === gid); if (!cam) continue;
      const tk = cam.group.tracks.find((t) => t.index === track);
      const loudest = sp.clusters.filter((c) => c.c >= 0).sort((a, b) => b.rms - a.rms)[0];
      for (const cl of sp.clusters) {
        const person = (() => { const map = TR.review.clusters[gk] || {}; if (Object.prototype.hasOwnProperty.call(map, cl.c)) return map[cl.c] === null ? null : (personById(map[cl.c]) || virtualPerson(gk, cl.c)); return virtualPerson(gk, cl.c); })();
        const lineCount = TR.lines.filter((x) => x.gk === gk && x.cluster === cl.c).length;
        if (!lineCount && cl.c < 0) continue;
        const wearer = cam.group.kind === 'bwc' || (tk && /officer/i.test(tk.friendly));
        rows.push({ gk, cam, tk, cl, person, lineCount });
      }
    }
    // the voices that talk the most first; "other voices" last
    rows.sort((a, b) => ((a.cl.c < 0) - (b.cl.c < 0)) || (b.cl.sec - a.cl.sec));
    return rows;
  }

  // ---------- matching voices across cameras ----------
  // The same sentence heard on two cameras at the same moment was almost certainly said by one person,
  // so the voice that said it on each camera is probably the same. This uses the synchronized timeline.
  const parseNode = (n) => { const i = n.lastIndexOf(':'); return [n.slice(0, i), Number(n.slice(i + 1))]; };
  function realPersonOf(gk, c) { const m = TR.review.clusters[gk] || {}; return Object.prototype.hasOwnProperty.call(m, c) && m[c] ? personById(m[c]) : null; }
  function nodeLabel(n) {
    const S = C().S;
    const [gk, c] = parseNode(n);
    const gid = gk.slice(0, gk.lastIndexOf('_')), track = Number(gk.slice(gk.lastIndexOf('_') + 1));
    const cam = S.cams.find((x) => x.id === gid);
    const tk = cam && cam.group.tracks.find((t) => t.index === track);
    const who = realPersonOf(gk, c);
    return { text: who ? who.name : 'Speaker ' + (c + 1), cam: cam ? cam.shortLabel + (tk && track > 0 ? ', ' + tk.friendly : '') : '', color: who ? who.color : virtualPerson(gk, c).color };
  }

  function matchSuggestions() {
    const L = TR.allLines || [];
    const key = (l) => `${l.gk}:${l.cluster}`;
    const ev = new Map(), example = new Map(), heard = new Set();
    for (let i = 0; i < L.length; i++) {
      const a = L[i];
      if (a.cluster == null || a.cluster < 0 || a.deleted || a.flag) continue;
      for (let j = i + 1; j < L.length && lineT(L[j]) - lineT(a) < 6; j++) {
        const b = L[j];
        if (b.gk === a.gk || b.cluster == null || b.cluster < 0 || b.deleted || b.flag) continue;
        if (!similar(a.toks, b.toks)) continue;
        const k = [key(a), key(b)].sort().join('|');
        ev.set(k, (ev.get(k) || 0) + 1);
        if (!example.has(k)) example.set(k, a);
        heard.add(a); heard.add(b);
      }
    }
    const linked = new Map();
    for (const l of heard) linked.set(key(l), (linked.get(key(l)) || 0) + 1);
    const partnerCounts = (n) => [...ev.entries()].filter(([k]) => k.split('|').includes(n)).map(([, v]) => v).sort((x, y) => y - x);
    const out = [];
    for (const [k, c] of ev) {
      if (c < 3 || TR.review.dismissed.includes(k)) continue;
      const [a, b] = k.split('|');
      const support = c / Math.min(linked.get(a), linked.get(b));
      if (support < 0.35) continue;
      const [ga, ca] = parseNode(a), [gb, cb] = parseNode(b);
      const pa = realPersonOf(ga, ca), pb = realPersonOf(gb, cb);
      if (pa && pb && pa.id === pb.id) continue; // already matched
      // a voice with two or more equally strong partners is probably several people lumped together
      const mixed = [a, b].some((n) => partnerCounts(n).filter((v) => v >= 0.6 * c && v >= 3).length > 1);
      out.push({ k, a, b, n: c, support, mixed, strong: c >= 8 && support >= 0.6 && !mixed, example: example.get(k) });
    }
    out.sort((x, y) => (y.strong - x.strong) || (y.n - x.n));
    return out;
  }

  function acceptMatch(s, name) {
    const [ga, ca] = parseNode(s.a), [gb, cb] = parseNode(s.b);
    const pa = realPersonOf(ga, ca), pb = realPersonOf(gb, cb);
    // merging two named people is reversible (Undo in the notice), so no confirmation
    TR._batch = 'm' + Date.now().toString(36);
    try {
      if (pa && pb) { if (pa.id !== pb.id) mergePeople(pb.id, pa.id); }
      else if (pa) setCluster(gb, cb, pa.id);
      else if (pb) setCluster(ga, ca, pb.id);
      else {
        const nm = String(name || '').trim() || `Unnamed person ${TR.review.people.filter((p) => /^Unnamed person \d+$/.test(p.name)).length + 1}`;
        let p = TR.review.people.find((x) => x.name.toLowerCase() === nm.toLowerCase());
        const created = !p;
        if (!p) { p = { id: newId(), name: nm, color: PALETTE[TR.review.people.length % PALETTE.length] }; TR.review.people.push(p); }
        setCluster(ga, ca, p.id); setCluster(gb, cb, p.id);
        // remember that this match created the person, so undoing the match removes them again
        if (created) { const mine = TR.review.log.filter((x) => x.batch === TR._batch); if (mine[0]) mine[0].createdPerson = p.id; }
      }
    } finally { TR._batch = null; }
    const mark = TR.review.log[TR.review.log.length - 1];
    C().toast(pa && pb && pa.id !== pb.id ? `Merged “${pb.name}” into “${pa.name}”` : 'Matched', 8000, mark ? { label: 'Undo', fn: () => undoLast(mark) } : undefined);
  }
  function dismissMatch(s) {
    const A = nodeLabel(s.a), B = nodeLabel(s.b), entry = { at: Date.now(), kind: 'notsame', key: '', t: 0, cam: '', from: '', to: `${A.text} (${A.cam}) and ${B.text} (${B.cam})`, pair: s.k };
    TR.review.dismissed.push(s.k); TR.review.log.push(entry);
    persist(); fillPeople();
    C().toast('Marked as not the same person', 8000, { label: 'Undo', fn: () => undoLast(entry) });
  }
  function hearMatch(s) {
    const S = C().S, l = s.example; if (!l) return;
    S.engine.seek(Math.max(0, lineT(l) - 1), { precise: true });
    C().selectCam(l.camId);
    S.engine.play();
  }

  function fillPeople() {
    const box = $('#tr-people'); if (!box) return;
    const rows = voiceRows();
    const named = TR.review.people;
    const ms = matchSuggestions();
    const btn = $('#tr-people-btn'); if (btn) { btn.textContent = ms.length ? `People, ${ms.length} to match` : 'People'; btn.title = rows.length ? `${named.length} named, ${rows.filter((r) => r.person && r.person.auto).length} unnamed` : 'No voices yet'; }
    box.hidden = !TR.peopleOpen;
    if (!TR.peopleOpen) return;
    const personOpts = (selfId) => named.filter((p) => p.id !== selfId).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    let h = '';
    if (ms.length) {
      h += '<div class="pp-title">Possibly the same person</div><div class="hint" style="margin:-2px 0 8px">These voices were heard saying the same words on two cameras at the same moment.</div>';
      for (const s of ms.slice(0, TR.showAllMatches ? 60 : 6)) {
        const A = nodeLabel(s.a), B = nodeLabel(s.b);
        const [ga, ca] = parseNode(s.a), [gb, cb] = parseNode(s.b);
        const neither = !realPersonOf(ga, ca) && !realPersonOf(gb, cb);
        h += `<div class="ms" data-k="${esc(s.k)}">
          <div class="ms-pair"><span class="ms-v"><b>${esc(A.text)}</b><em>${esc(A.cam)}</em></span><span class="ms-eq">=</span><span class="ms-v"><b>${esc(B.text)}</b><em>${esc(B.cam)}</em></span></div>
          <div class="ms-meta"><span class="badge ${s.strong ? 'good' : 'warn'}">${s.strong ? 'Strong' : 'Possible'}</span><span>heard together on ${s.n} lines${s.mixed ? ', may be a mix of people' : ''}</span></div>
          <div class="ms-tools">${neither ? '<input class="ms-name" placeholder="Name (optional)" spellcheck="false">' : ''}<button class="btn small primary" data-ms="yes">Same person</button><button class="btn small ghost" data-ms="no">Not the same</button><button class="btn small ghost" data-ms="hear">Hear</button></div></div>`;
      }
      if (ms.length > 6 && !TR.showAllMatches) h += `<button class="linkbtn" id="ms-more" style="margin:4px 0 6px">Show ${ms.length - 6} more</button>`;
    }
    if (named.length) {
      h += '<div class="pp-title">People</div>';
      for (const p of named) {
        const n = TR.lines.filter((x) => x.person && x.person.id === p.id).length;
        h += `<div class="pp" data-pid="${p.id}"><input class="pp-name" value="${esc(p.name)}" spellcheck="false" aria-label="Name"><span class="pp-n">${n} line${n === 1 ? '' : 's'}</span>
          ${named.length > 1 ? `<select class="select pp-merge" title="Same person as…"><option value="">Merge…</option>${personOpts(p.id)}</select>` : ''}<button class="btn ghost pp-del" title="Remove this person (their lines become unassigned)">Remove</button></div>`;
      }
    }
    h += '<div class="pp-title">Detected voices</div>';
    if (!rows.length) h += '<div class="hint">Run “Identify speakers” to detect who is talking on each camera.</div>';
    for (const r of rows) {
      const p = r.person;
      const mins = r.cl.sec >= 90 ? Math.round(r.cl.sec / 60) + ' min' : r.cl.sec + ' s';
      h += `<div class="pv" data-gk="${r.gk}" data-c="${r.cl.c}">
        <div class="pv-top"><span class="pv-name">${esc(p ? displayName(p) : 'Unassigned')}</span><span class="pv-n">${r.lineCount} line${r.lineCount === 1 ? '' : 's'}, ${mins}</span></div>
        <div class="pv-sub">${esc(r.cam.shortLabel)}${r.tk ? ', ' + esc(r.tk.friendly) : ''}</div>
        <div class="pv-tools">
          <input class="pv-input" placeholder="${p && !p.auto ? esc(p.name) : 'Name this voice'}" spellcheck="false">
          <select class="select pv-same" title="Same person as…"><option value="">Same as…</option>${named.map((x) => `<option value="${x.id}" ${p && p.id === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="__none">Unassigned</option></select>
          <button class="btn small ghost pv-hear" title="Jump to where this voice talks">Hear</button></div>
      </div>`;
    }
    box.innerHTML = h;

    $$('.ms', box).forEach((row) => {
      const s = ms.find((x) => x.k === row.dataset.k); if (!s) return;
      row.addEventListener('click', (e) => {
        const b = e.target.closest('[data-ms]'); if (!b) return;
        const a = b.dataset.ms;
        if (a === 'yes') { const nm = $('.ms-name', row); acceptMatch(s, nm ? nm.value : ''); }
        else if (a === 'no') dismissMatch(s);
        else if (a === 'hear') hearMatch(s);
      });
      const nm = $('.ms-name', row); if (nm) nm.onkeydown = (e) => { if (e.key === 'Enter') acceptMatch(s, nm.value); e.stopPropagation(); };
    });
    const more = $('#ms-more', box); if (more) more.onclick = () => { TR.showAllMatches = true; fillPeople(); };

    $$('.pp', box).forEach((row) => {
      const id = row.dataset.pid;
      const inp = $('.pp-name', row);
      const commit = () => { const p = personById(id); const v = inp.value.trim(); if (p && v && v !== p.name) { p.name = v; persist(); afterChange(); } };
      inp.onchange = commit; inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); e.stopPropagation(); };
      const mg = $('.pp-merge', row);
      if (mg) mg.onchange = () => { if (mg.value) mergePeople(id, mg.value); };
      $('.pp-del', row).onclick = () => removePerson(id);
    });
    $$('.pv', box).forEach((row) => {
      const gk = row.dataset.gk, c = Number(row.dataset.c);
      const inp = $('.pv-input', row);
      inp.onkeydown = (e) => { if (e.key === 'Enter') { nameVoice(gk, c, inp.value); } e.stopPropagation(); };
      inp.onchange = () => nameVoice(gk, c, inp.value);
      $('.pv-same', row).onchange = (e) => { const v = e.target.value; if (!v) return; setCluster(gk, c, v === '__none' ? null : v); };
      $('.pv-hear', row).onclick = () => hearVoice(gk, c);
    });
  }

  function nameVoice(gk, c, name) {
    name = String(name || '').trim(); if (!name) return;
    let p = TR.review.people.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!p) { p = { id: newId(), name, color: PALETTE[TR.review.people.length % PALETTE.length] }; TR.review.people.push(p); }
    setCluster(gk, c, p.id);
  }
  // The person with this name, added to the case if new. Used by the Find tab, which shares these people.
  function personNamed(name) {
    let p = TR.review.people.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!p) { p = { id: newId(), name, color: PALETTE[TR.review.people.length % PALETTE.length] }; TR.review.people.push(p); persist(); }
    return p;
  }
  // Everything that carries this person's name, so that taking it away can be undone.
  function snapPerson(id) {
    const R = TR.review, at = R.people.findIndex((p) => p.id === id), yes = (R.faces || {}).yes || {};
    return {
      person: JSON.parse(JSON.stringify(R.people[at])), at,
      clusters: Object.keys(R.clusters).flatMap((gk) => Object.keys(R.clusters[gk]).filter((c) => R.clusters[gk][c] === id).map((c) => [gk, c])),
      lines: Object.entries(R.lines).filter(([, ed]) => ed.person === id || (ed.parts || []).some((p) => p.person === id)).map(([key, ed]) => [key, JSON.parse(JSON.stringify(ed))]),
      faces: Object.keys(yes).filter((k) => yes[k] === id),
    };
  }
  function mergePeople(fromId, intoId) {
    const from = personById(fromId), into = personById(intoId); if (!from || !into || fromId === intoId) return;
    const snap = snapPerson(fromId);
    for (const [gk, c] of snap.clusters) TR.review.clusters[gk][c] = intoId;
    for (const ed of Object.values(TR.review.lines)) {
      if (ed.person === fromId) ed.person = intoId; if (ed.parts) ed.parts.forEach((p) => { if (p.person === fromId) p.person = intoId; });
    }
    for (const k of snap.faces) TR.review.faces.yes[k] = intoId;
    TR.review.people = TR.review.people.filter((p) => p.id !== fromId);
    const entry = { at: Date.now(), kind: 'merge', key: '', t: 0, cam: '', from: from.name, to: into.name, snap, batch: TR._batch || undefined };
    TR.review.log.push(entry);
    persist(); afterChange();
    if (!TR._batch) C().toast(`Merged “${from.name}” into “${into.name}”`, 8000, { label: 'Undo', fn: () => undoLast(entry) });
  }
  function removePerson(id) {
    const p = personById(id); if (!p) return;
    const snap = snapPerson(id), n = TR.lines.filter((l) => l.person && l.person.id === id).length;
    for (const gk of Object.keys(TR.review.clusters)) for (const c of Object.keys(TR.review.clusters[gk])) if (TR.review.clusters[gk][c] === id) delete TR.review.clusters[gk][c];
    for (const ed of Object.values(TR.review.lines)) { if (ed.person === id) delete ed.person; if (ed.parts) ed.parts.forEach((q) => { if (q.person === id) delete q.person; }); }
    const F = TR.review.faces; if (F) for (const k of Object.keys(F.yes)) if (F.yes[k] === id) delete F.yes[k];
    TR.review.people = TR.review.people.filter((x) => x.id !== id);
    const lines = `${n} line${n === 1 ? '' : 's'}`, entry = { at: Date.now(), kind: 'remove', key: '', t: 0, cam: '', from: p.name, to: `Name taken off ${lines}`, snap };
    TR.review.log.push(entry);
    persist(); afterChange();
    C().toast(`Removed “${p.name}” from ${lines}`, 10000, { label: 'Undo', fn: () => undoLast(entry) });
  }
  function hearVoice(gk, c) {
    const S = C().S;
    const sp = TR.spk[gk]; if (!sp) return;
    const gid = gk.slice(0, gk.lastIndexOf('_'));
    const cam = S.cams.find((x) => x.id === gid); if (!cam) return;
    const segs = sp.segments.filter((s) => s.c === c).sort((a, b) => (b.e - b.s) - (a.e - a.s));
    const seg = segs[0]; if (!seg) return;
    S.engine.seek(Math.max(0, cam.start + seg.s - 0.3), { precise: true });
    C().selectCam(cam.id);
    S.engine.play();
  }

  // ---------- status cards ----------
  function fillStatus() {
    const el = $('#tr-status'); if (!el) return;
    const st = TR.status || {};
    const expected = TR.data.expected || 0, have = (TR.data.tracks || []).length;
    let h = '';
    if (!st.engine) {
      h = `<div class="card"><h4>Transcription isn’t set up yet</h4><p class="hint">The local speech engine isn’t installed on this computer. Once it is, recognition runs entirely on this computer and nothing is sent anywhere.</p></div>`;
    } else if (!st.model) {
      const m = TR.model;
      h = `<div class="card"><h4>Download the speech model</h4><p class="hint">One-time download (about ${st.modelSizeMB} MB). After that, transcription works offline and nothing leaves this computer.</p>
        ${m && m.state === 'downloading' ? `${P.html('model')}` : `<button class="btn small primary" id="tr-dl">Download model</button>`}
        ${m && m.state === 'error' ? `<p class="bad" style="margin-top:8px">${esc(m.error)}</p>` : ''}</div>`;
    } else if (TR.running) {
      const S = C().S;
      const names = Object.values(TR.progress).filter((p) => p.state === 'running').map((p) => { const c = S.cams.find((x) => x.id === p.groupId); return c ? c.shortLabel : ''; }).join(', ');
      h = `<div class="card"><h4>Transcribing…</h4>${P.html('transcript')}
        <div class="row" style="margin-top:10px"><span class="hint">${esc(names || (TR.queued ? 'waiting for another case to finish' : 'starting'))}${(() => { const d = Object.values(TR.progress).filter((p) => p.state === 'running' && p.device).map((p) => p.device)[0]; return d ? ', on the ' + esc(d.starting ? d.name : d.gpu ? 'graphics card' : 'processor') : ''; })()}</span><button class="btn small" id="tr-cancel">Stop</button></div>
        <p class="hint" style="margin:8px 0 0">You can keep watching. Finished cameras appear below as they complete.</p>${autoRow()}</div>`;
    } else if (have < expected) {
      const mins = TR.data.audioMinutes || 0;
      h = `<div class="card"><h4>${have ? 'Finish the transcript' : 'Create a transcript'}</h4><p class="hint">Turns what each camera heard into searchable text on the shared timeline, and works out who is speaking. About ${mins} minutes of audio; ${(() => { const mac = bcs.platform === 'darwin'; const lo = Math.max(2, Math.round(mins / (mac ? 40 : 6))), hi = Math.max(5, Math.round(mins / (mac ? 14 : 2))); return mac ? `usually ${lo}–${hi} minutes on this computer` : st.gpu ? `roughly ${lo}–${hi} minutes on the processor alone, usually less when the graphics card can be used (a rough guess for this computer, not measured)` : `roughly ${lo}–${hi} minutes, depending on your processor (a rough guess for this computer, not measured)`; })()}. Runs locally.</p>
        ${st.gpuFailed ? `<p class="hint" style="margin:0 0 10px">The graphics card could not be used for transcription, so the processor is being used instead.</p>` : ''}
        <button class="btn small primary" id="tr-go">${have ? 'Continue' : 'Generate transcript'}</button>${TR.error ? `<p class="bad" style="margin-top:8px">${esc(TR.error)}</p>` : ''}${autoRow()}</div>`;
    }
    // speaker detection card
    const spkHave = Object.keys(TR.spk).length;
    if (expected > 0 && spkHave < expected && (TR.spkRun.running || (!TR.running && have >= expected))) {
      const ss = TR.spkStatus || {};
      if (TR.spkRun.running) {
        h += `<div class="card"><h4>Identifying speakers…</h4>${P.html('speakers')}
          <div class="row" style="margin-top:10px"><span class="hint">You can keep watching.</span><button class="btn small" id="spk-cancel">Stop</button></div></div>`;
      } else if (TR.spkModel && TR.spkModel.state === 'downloading') {
        h += `<div class="card"><h4>Downloading speaker models…</h4>${P.html('spkModel')}</div>`;
      } else {
        h += `<div class="card"><h4>Identify who is speaking</h4><p class="hint">Detects the different voices on each camera so lines can be labeled by speaker. ${ss.ready ? '' : 'One-time download of two small models (about 70 MB). '}Runs locally. You can name the voices and correct any line afterwards.</p>
          <button class="btn small primary" id="spk-go">${ss.ready ? 'Identify speakers' : 'Download and identify'}</button>${TR.spkError ? `<p class="bad" style="margin-top:8px">${esc(TR.spkError)}</p>` : ''}</div>`;
      }
    }
    if (!TR.running && have && TR.leftOut) h += `<div class="card"><h4>Some lines were left out</h4><p class="hint">An earlier version of this app left up to ${TR.leftOut} line${TR.leftOut === 1 ? '' : 's'} out of this transcript because they looked like noise: short phrases such as “thank you”, and the same line repeated in a row. Transcribe those recordings again to see them, marked “Check audio”. Your corrections carry over when the other lines come out the same; if they don’t, the corrections stay saved but are hidden.</p><button class="btn small primary" id="tr-redo">Transcribe again</button></div>`;
    if (TR.stale.size) h += `<div class="card"><h4>Edits not applied</h4><p class="hint">The transcript for ${TR.stale.size} source${TR.stale.size === 1 ? '' : 's'} was regenerated after you edited it, so those edits can’t be matched to the new lines and are hidden. They are still saved.</p></div>`;
    el.innerHTML = h;
    const bind = (id, fn) => { const b = $(id); if (b) b.onclick = fn; };
    bind('#tr-dl', () => { TR.model = { state: 'downloading', pct: 0 }; P.start('model'); bcs.invoke('transcript:downloadModel'); fillStatus(); });
    bind('#tr-go', () => { TR.asked = true; TR.spkStopped = false; startTranscript(); if (sideBySide() && speakersMissing()) startSpeakers(); });
    bind('#tr-redo', async () => { await flush(); startTranscript({ redo: true }); });
    bind('#tr-cancel', () => bcs.invoke('transcript:cancel', C().S.project.id));
    bind('#spk-go', () => { TR.spkStopped = false; startSpeakers(); });
    bind('#spk-cancel', () => { TR.spkStopped = true; bcs.invoke('speakers:cancel', C().S.project.id); });
    bind('#tr-auto', () => { setAuto(!autoOn()); fillStatus(); });
  }

  // ---------- starting by itself after an import ----------
  const AUTO_KEY = 'bcs.autoSpeech'; // one setting for every case, on unless turned off
  const autoOn = () => { try { return localStorage.getItem(AUTO_KEY) !== 'off'; } catch (_) { return true; } };
  const setAuto = (on) => { try { localStorage.setItem(AUTO_KEY, on ? 'on' : 'off'); } catch (_) { /* ignore */ } };
  const autoRow = () => `<div class="row" style="margin-top:10px"><span class="hint">Start automatically after import</span><button class="toggle ${autoOn() ? 'on' : ''}" id="tr-auto" aria-label="Start automatically after import"></button></div>`;
  // Transcription on the graphics card leaves the processor free for speaker identification, so both can run at once.
  // On the processor they would only slow each other down, so speakers wait until the transcripts are finished.
  const sideBySide = () => !!(TR.status && TR.status.gpu);
  const speakersMissing = () => (TR.data.expected || 0) > 0 && Object.keys(TR.spk).length < TR.data.expected && !TR.spkRun.running;

  // `notes`: a message about the import that is still on screen, kept in front of this one.
  function autoStart(notes = '') {
    const auto = C().S.project.autoSpeech || {}, st = TR.status || {};
    if (!autoOn()) return;
    const wanted = auto.transcript && st.engine && st.model && (TR.data.tracks || []).length < (TR.data.expected || 0);
    const text = wanted && !TR.running;
    if (text) startTranscript();
    // Never downloads anything without being asked, so the speaker models must already be here.
    const who = auto.speakers && TR.spkStatus && TR.spkStatus.ready && speakersMissing() && (sideBySide() || !TR.running) && (wanted || (TR.data.tracks || []).length > 0);
    if (who) startSpeakers();
    if (text || who) C().toast(`${notes ? notes + ' ' : ''}${text ? 'Transcribing' : 'Identifying speakers'}${text && who ? ' and identifying speakers' : ''} in the background. Follow or stop it in the Transcript tab.`, notes ? 15000 : 7000);
  }

  function startTranscript(opts) {
    Object.assign(TR, { error: '', running: true, queued: false, progress: {}, overall: 0 });
    P.start('transcript'); bcs.invoke('transcript:start', C().S.project.id, opts); fillStatus();
  }

  function startSpeakers() {
    TR.spkError = '';
    const id = C().S.project.id;
    const run = () => { if (!C().S.project || C().S.project.id !== id) return; TR.spkRun = { running: true, overall: 0, progress: {} }; P.start('speakers'); bcs.invoke('speakers:start', C().S.project.id); fillStatus(); };
    if (TR.spkStatus && TR.spkStatus.ready) return run();
    TR.spkModel = { state: 'downloading', pct: 0 };
    P.start('spkModel');
    bcs.invoke('speakers:downloadModels');
    TR._afterSpkModel = run;
    fillStatus();
  }

  // ---------- export ----------
  function exportText() {
    const S = C().S, hms = C().hms;
    const out = [];
    const edited = TR.lines.filter((l) => l.edited || l.deleted);
    out.push('TRANSCRIPT — MACHINE-GENERATED, THEN REVIEWED BY A PERSON. Verify every passage against the recording before relying on it.');
    out.push(`Case folder: ${S.project.name}`);
    out.push(`Generated: ${new Date().toLocaleString()}   Model: ${(TR.status && TR.status.modelName) || ''}`);
    out.push('Citations are page:line, 25 lines to a page, numbered in the order shown when repeated lines are combined. Times are on the shared timeline (hh:mm:ss from the start of the earliest camera); each line also gives the camera and its own file time.');
    out.push('Cameras: ' + S.cams.map((c) => `${c.letter} = ${c.shortLabel} (${c.file.name})`).join('; '));
    out.push('Speaker labels come from automatic voice detection and the reviewer’s naming; they are not verified identifications.');
    if (TR.review.people.length) out.push('People named by the reviewer: ' + TR.review.people.map((p) => p.name).join('; '));
    out.push(`Lines edited by the reviewer: ${edited.filter((l) => l.edited).length}; deleted: ${edited.filter((l) => l.deleted).length}. Original machine text for each is listed at the end.`);
    const flagged = TR.lines.filter((l) => l.flag).length;
    if (flagged) out.push(`Lines marked CHECK AUDIO: ${flagged}. They match patterns the software sometimes makes up over noise (stock phrases, or one line repeated in a row). They may also have been said.`);
    if (TR.flaggedHidden) out.push(`NOT INCLUDED: ${TR.flaggedHidden} line(s) that may be noise were hidden when this was exported.`);
    if (TR.leftOut) out.push(`NOT INCLUDED: an earlier version of the app left out up to ${TR.leftOut} line(s) that looked like noise. Transcribe again to see them.`);
    if ((S.project.skipped || []).length) out.push(`NOT INCLUDED: items in the case folder that could not be opened: ${S.project.skipped.map((x) => x.name).join('; ')}`);
    const unheard = S.project.groups.flatMap((g) => (g.skippedAudio || []).map((a) => `${a.friendly} in ${a.file}`));
    if (unheard.length) out.push(`NOT INCLUDED: sound tracks this app could not read: ${unheard.join('; ')}`);
    out.push('');
    for (const l of TR.lines) {
      if (l.deleted) continue;
      const also = l.alts.length ? `  [also heard on: ${l.alts.map((a) => a.cam.shortLabel).join(', ')}]` : '';
      const who = l.person ? displayName(l.person) + (l.person.auto ? ' (unnamed voice)' : '') : (Object.keys(TR.spk).length ? 'Unassigned' : '');
      out.push(`${pageOf(l)}:${String(lineOnPage(l)).padStart(2)}  [${hms(Math.max(0, lineT(l)))}] ${who ? who + ' — ' : ''}Camera ${l.cam.letter}, ${l.cam.shortLabel}${l.mic ? ' (' + l.mic + ')' : ''} @ file ${hms(l.local)}: ${l.text}${l.edited ? '  (edited)' : ''}${l.flag ? '  (CHECK AUDIO)' : ''}${also}`);
    }
    if (edited.length) {
      out.push(''); out.push('--- REVIEWER EDITS: ORIGINAL MACHINE TEXT ---');
      for (const l of edited) out.push(`${l.n == null ? '--' : `${pageOf(l)}:${String(lineOnPage(l)).padStart(2)}`}  [${hms(Math.max(0, lineT(l)))}] Camera ${l.cam.letter}: ${l.machine}${l.deleted ? '  → DELETED' : l.split ? '  → SPLIT' : ''}`);
    }
    return out.join('\n') + '\n';
  }

  // ---------- Word ----------
  const citeOf = (a, b) => (a === b ? `${pageOf(a)}:${lineOnPage(a)}` : pageOf(a) === pageOf(b) ? `${pageOf(a)}:${lineOnPage(a)}–${lineOnPage(b)}` : `${pageOf(a)}:${lineOnPage(a)}–${pageOf(b)}:${lineOnPage(b)}`);
  // `picked`: the selected lines, or null for the whole transcript.
  function wordModel(picked) {
    const S = C().S, hms = C().hms, NT = window.BCS.notes, clock = !!NT.N.clock;
    const lines = (picked || TR.lines).filter((l) => l.n != null);
    const full = !picked;
    const who = (l) => (l.person ? displayName(l.person) + (l.person.auto ? ' (unconfirmed)' : '') : '');
    const cols = [{ label: 'Line', w: 7 }, { label: 'Elapsed', w: 10 }, ...(clock ? [{ label: 'Time of day', w: 13 }] : []), { label: 'Cam', w: 6 }, { label: 'Speaker', w: 18 }, { label: 'Words', w: clock ? 46 : 59 }];
    const row = (l) => [String(lineOnPage(l)), hms(Math.max(0, lineT(l))), ...(clock ? [NT.clockText(lineT(l))] : []), l.cam.letter, who(l), l.text + (l.edited ? ' *' : '') + (l.flag ? ' [check audio]' : '')];
    // full transcript: one block per page of 25 lines; excerpt: one block per unbroken run of lines
    const runs = [];
    for (const l of lines) { const r = runs[runs.length - 1], p = r && r[r.length - 1]; if (p && (full ? pageOf(p) === pageOf(l) : p.n + 1 === l.n)) r.push(l); else runs.push([l]); }
    const edited = lines.filter((l) => l.edited);
    const langs = [...new Set(lines.map((l) => l.lang).filter((x) => x && x !== 'en'))];
    const blocks = [
      { h: `${full ? 'Transcript' : 'Transcript excerpts'}: ${S.project.name}` },
      { p: 'Machine-generated transcript. Verify every passage against the recording before relying on it.', bold: true },
      { p: `Cites are page:line of the BodyCamSync transcript, ${LINES_PER_PAGE} lines to a page, as it stood on ${new Date().toLocaleString()} with repeated lines ${TR.hideRepeats ? 'combined' : 'shown separately'}. A long line can take more than one printed row. Later corrections can change the numbering${full ? '' : ', so save the full transcript at the same time'}.`, small: true },
      { p: 'Elapsed time runs from the start of the earliest camera and is good to about a second. Speaker names were assigned by the reviewer. “Speaker N (unconfirmed)” is a voice grouped by the computer, not an identification.', small: true },
      ...(clock ? [{ p: NT.clockBasis(), small: true }] : []),
      ...(langs.length ? [{ p: `Some words are in ${langs.map(langName).join(', ')}, as recognized by the computer. They are not translated.`, small: true }] : []),
      ...(lines.some((l) => l.flag) ? [{ p: 'Lines marked [check audio] match patterns the software sometimes makes up over noise. They may also have been said.', small: true }] : []),
      ...(TR.leftOut ? [{ p: `Not included: an earlier version of the app left out up to ${TR.leftOut} line(s) that looked like noise. Transcribe again to see them.`, small: true }] : []),
      ...(TR.flaggedHidden ? [{ p: `Not included: ${TR.flaggedHidden} line(s) of possible noise that were hidden when this was saved. They keep their line numbers, so the numbering skips them.`, small: true }] : []),
      NT.camerasBlock(),
    ];
    runs.forEach((r, i) => {
      if (full) blocks.push({ pageBreak: true });
      blocks.push({ sub: full ? `Page ${pageOf(r[0])}` : citeOf(r[0], r[r.length - 1]) }, { table: { cols: full ? cols : cols.map((c, k) => (k ? c : { ...c, label: 'Cite', w: 9 })), rows: r.map((l) => (full ? row(l) : [citeOf(l, l), ...row(l).slice(1)])), size: full ? 18 : 20 } });
    });
    if (edited.length) {
      if (full) blocks.push({ pageBreak: true });
      blocks.push({ sub: '* Lines corrected by the reviewer: original machine text' }, { table: { cols: [{ label: 'Cite', w: 10 }, { label: 'Machine text', w: 90 }], rows: edited.map((l) => [citeOf(l, l), l.machine]), size: 18 } });
    }
    // the printed sheets don't match the transcript's own page numbers, so they aren't numbered
    return { title: full ? 'Transcript' : 'Transcript excerpts', footer: `${S.project.name}: machine-generated transcript`, numberPages: false, blocks };
  }
  function exportWord(picked) {
    if (picked && !picked.some((l) => l.n != null)) { C().toast('Select at least one line that isn’t deleted.'); return null; }
    return window.BCS.notes.saveDoc(`${picked ? 'Transcript excerpts' : 'Transcript'} - ${C().S.project.name}.docx`, wordModel(picked));
  }

  // ---------- languages ----------
  // What the speech model can write down. It has no Hmong, Karen or Oromo.
  const LANGS = { en: 'English', auto: 'Detect automatically', es: 'Spanish', so: 'Somali', am: 'Amharic', ar: 'Arabic', yue: 'Cantonese', zh: 'Mandarin Chinese', fr: 'French', de: 'German', ht: 'Haitian Creole', hi: 'Hindi', km: 'Khmer', ko: 'Korean', lo: 'Lao', my: 'Burmese', ne: 'Nepali', fa: 'Persian or Dari', ps: 'Pashto', pl: 'Polish', pt: 'Portuguese', ru: 'Russian', sw: 'Swahili', tl: 'Tagalog', th: 'Thai', uk: 'Ukrainian', ur: 'Urdu', vi: 'Vietnamese' };
  const langName = (c) => (c === 'auto' ? 'a language detected automatically' : LANGS[c] || c);
  function langRows() {
    const S = C().S, langs = window.BCS.notes.N.langs || {};
    return S.cams.flatMap((c) => c.group.tracks.filter((t) => !t.silent).map((t) => ({ gk: gkey(c.id, t.index), cam: c, tk: t, lang: langs[gkey(c.id, t.index)] || 'en' })));
  }
  function fillLangs() {
    const box = $('#tr-langs'); if (!box) return;
    const rows = langRows(); if (!rows.length || !window.BCS.notes.N.ready) { box.innerHTML = ''; return; }
    const names = [...new Set(rows.map((r) => LANGS[r.lang] || r.lang))].join(', ');
    const opts = (v) => Object.entries(LANGS).map(([k, n]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${n}</option>`).join('');
    const heard = (r) => { const t = (TR.data.tracks || []).find((x) => gkey(x.groupId, x.track) === r.gk); return r.lang === 'auto' && t && t.heard ? ` <em>heard as ${esc(LANGS[t.heard] || t.heard)}</em>` : ''; };
    box.innerHTML = `<div class="row" style="min-height:36px"><span>Language spoken: ${esc(names)}</span><button class="btn ghost" id="lg-btn" aria-expanded="${!!TR.langOpen}">${TR.langOpen ? 'Close' : 'Change'}</button></div>${TR.langOpen ? `<div>
      <p class="hint" style="margin-top:0">Choose the language spoken on each microphone, then transcribe it. Each language keeps its own transcript and corrections, so you can switch back. Words are written in the language spoken and are not translated. Automatic picks one language for the whole recording.</p>
      <p class="hint">Hmong, Karen and Oromo are not supported. Have a qualified interpreter check anything you plan to rely on.</p>
      ${rows.map((r) => `<div class="lg-row"><span>${esc(r.cam.shortLabel)}<em> ${esc(r.tk.friendly)}</em>${heard(r)}</span><select class="select" data-gk="${r.gk}" ${TR.running ? 'disabled' : ''}>${opts(r.lang)}</select></div>`).join('')}</div>` : ''}`;
    $('#lg-btn').onclick = () => { TR.langOpen = !TR.langOpen; fillLangs(); };
    $$('select[data-gk]', box).forEach((s) => { s.onchange = async () => {
      TR.sel.clear();
      await window.BCS.notes.setLangs({ ...(window.BCS.notes.N.langs || {}), [s.dataset.gk]: s.value });
      await load(); C().renderPanel();
    }; });
  }

  // ---------- history ----------
  function historyHtml() {
    const log = TR.review.log.filter((e) => e.kind !== 'person').slice(-60).reverse();
    if (!log.length) return '<div class="hint">No edits yet.</div>';
    const when = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const label = { text: 'Edited text', speaker: 'Changed speaker', voice: 'Named a voice', delete: 'Deleted line', restore: 'Restored line', split: 'Split line', unsplit: 'Rejoined line', revert: 'Reverted to machine text', merge: 'Merged people', remove: 'Removed a person', notsame: 'Marked as not the same person', face: 'Reviewed a face' };
    return log.map((e) => `<div class="hl"><div class="hl-top"><b>${label[e.kind] || e.kind}</b><span>${when(e.at)}</span></div>${e.t ? `<div class="hint">${C().tm(e.t)}, ${esc(e.cam)}</div>` : ''}${e.from || e.to ? `<div class="hl-diff">${e.from ? `<s>${esc(e.from).slice(0, 140)}</s>` : ''}${e.to ? `<span>${esc(e.to).slice(0, 140)}</span>` : ''}</div>` : ''}</div>`).join('');
  }

  // ---------- the panel ----------
  function panel(p) {
    const S = C().S;
    S.tr = TR;
    const has = TR.lines.length > 0, sw = (id, on, text) => `<label class="follow"><button class="toggle ${on ? 'on' : ''}" id="${id}" aria-label="${text}" aria-pressed="${!!on}"></button><span>${text}</span></label>`;
    p.innerHTML = `${has ? `<div class="bar-row"><input id="tr-q" class="search" type="search" placeholder="Search transcript" aria-label="Search words or speakers" value="${esc(TR.q)}" spellcheck="false">
        <button class="btn ghost ${TR.peopleOpen ? 'on' : ''}" id="tr-people-btn" aria-expanded="${!!TR.peopleOpen}">People</button><button class="btn ghost ${TR.optsOpen ? 'on' : ''}" id="tr-opts-btn" aria-expanded="${!!TR.optsOpen}">Options</button>
        <button class="btn ghost" id="tr-word" title="Save the whole transcript as a Word document">Export to Word</button></div>
      <div id="tr-people" class="drawer sticky" hidden></div>
      <div id="tr-opts" class="drawer sticky" ${TR.optsOpen ? '' : 'hidden'}>
        ${sw('tr-follow', TR.follow, 'Keep the current line in view')}${sw('tr-rep', TR.hideRepeats, 'Combine a line heard on several cameras')}
        <div class="hint" style="margin-top:6px">Lines from</div>
        <div class="tr-chips">${S.cams.filter((c) => (TR.data.tracks || []).some((t) => t.groupId === c.id)).map((c) => `<button class="chipbtn ${TR.off.has(c.id) ? '' : 'on'}" data-cam="${c.id}" aria-pressed="${!TR.off.has(c.id)}">${esc(c.shortLabel)}</button>`).join('')}</div>
        <div id="tr-langs"></div>
        <div class="acts" style="margin-top:8px"><button class="btn ghost" id="tr-undo" title="${window.BCS_KEYS.mod}Z">Undo last edit</button><button class="btn ghost" id="tr-export">Save as text…</button></div></div>` : ''}
      <div id="tr-status"></div>
      ${has ? '' : '<div id="tr-langs"></div>'}
      <p class="hint tr-count" id="tr-count" hidden></p>
      <div id="tr-list" class="tr-list"></div>
      <div id="tr-selbar" class="selbar" hidden><span id="tr-selcount"></span><span class="grow"></span><button class="btn ghost" id="sel-word" title="Save the selected lines, with page and line cites">Word…</button><button class="btn ghost" id="sel-assign">Speaker…</button><button class="btn ghost" id="sel-delete">Delete</button><button class="btn ghost" id="sel-clear">Clear</button></div>
      ${TR.lines.length || TR.flagged ? `<div class="tr-foot">${sw('tr-deleted', TR.showDeleted, 'Show deleted lines')}${TR.flagged ? sw('tr-flagged', TR.showFlagged, `Show possible noise (${TR.flagged})`) : ''}<button class="btn ghost" id="tr-hist">Edit history</button>
        <div id="tr-history" class="history" hidden></div>
        <p class="hint" style="margin-top:10px">Machine-generated and imperfect, especially in noise. Underlined words are low-confidence. Double-click any line to correct it. ${window.BCS_KEYS.mod === '⌘' ? '⌘' : 'Ctrl'}-click or Shift-click lines to select several, then reassign them together or save them to Word with cites. Your corrections are kept separately and the original text is never overwritten. Always check against the audio.</p></div>` : ''}`;
    fillStatus(); fillLangs(); fillList(); fillPeople(); refreshSel();
    const on = (id, fn) => { const b = $(id); if (b) b.onclick = fn; };
    on('#tr-word', () => exportWord(null));
    $('#sel-word').onclick = () => exportWord(selectedLines());
    $('#sel-assign').onclick = (e) => openMenu(null, e.currentTarget, true);
    $('#sel-delete').onclick = bulkDelete;
    $('#sel-clear').onclick = clearSel;
    on('#tr-follow', () => { TR.follow = !TR.follow; $('#tr-follow').classList.toggle('on', TR.follow); markNow(true); });
    on('#tr-undo', () => undoLast());
    on('#tr-export', async () => { const f = await bcs.invoke('transcript:export', `Transcript - ${S.project.name}.txt`, exportText()); if (f) C().toast('Transcript saved'); });
    const q = $('#tr-q'); if (q) q.oninput = C().debounce(() => { TR.q = q.value; fillList(); }, 160);
    $$('.chipbtn', p).forEach((b) => { b.onclick = () => { const id = b.dataset.cam; TR.off.has(id) ? TR.off.delete(id) : TR.off.add(id); b.classList.toggle('on', !TR.off.has(id)); fillList(); }; });
    on('#tr-rep', () => { TR.hideRepeats = !TR.hideRepeats; $('#tr-rep').classList.toggle('on', TR.hideRepeats); buildLines(); fillList(); });
    const drawer = (which) => { // one at a time
      TR.peopleOpen = which === 'people' && !TR.peopleOpen; TR.optsOpen = which === 'opts' && !TR.optsOpen;
      for (const [id, open] of [['#tr-people-btn', TR.peopleOpen], ['#tr-opts-btn', TR.optsOpen]]) { $(id).classList.toggle('on', open); $(id).setAttribute('aria-expanded', String(open)); }
      $('#tr-opts').hidden = !TR.optsOpen; fillPeople();
    };
    on('#tr-people-btn', () => drawer('people')); on('#tr-opts-btn', () => drawer('opts'));
    const dl = $('#tr-deleted'); if (dl) dl.onclick = () => { TR.showDeleted = !TR.showDeleted; dl.classList.toggle('on', TR.showDeleted); buildLines(); fillList(); };
    const fl = $('#tr-flagged'); if (fl) fl.onclick = () => { TR.showFlagged = !TR.showFlagged; fl.classList.toggle('on', TR.showFlagged); buildLines(); fillList(); };
    const hb = $('#tr-hist'); if (hb) hb.onclick = () => { const h = $('#tr-history'); h.hidden = !h.hidden; if (!h.hidden) h.innerHTML = historyHtml(); };

    const list = $('#tr-list');
    list.onclick = (e) => {
      const mk = e.target.closest('[data-mark]'); if (mk) { window.BCS.notes.jumpTo(mk.dataset.mark); return; }
      const row = e.target.closest('.tl'); if (!row) return;
      const l = TR.vis[parseInt(row.dataset.i, 10)]; if (!l) return;
      const act = e.target.closest('[data-act]');
      const idx = parseInt(row.dataset.i, 10);
      if (!act && !TR.editing && !e.target.closest('.tl-edit')) {
        if (e.metaKey || e.ctrlKey) { toggleSel(l, idx); return; }
        if (e.shiftKey) { if (TR.lastSelIdx == null) toggleSel(l, idx); else rangeSel(idx); return; }
      }
      if (act) {
        const a = act.dataset.act;
        if (a === 'speaker') return openMenu(l, act);
        if (a === 'edit') return startEdit(l);
        if (a === 'replay') return replay(l);
        if (a === 'toggle') return C().S.engine.toggle();
        const ta = $('.tl-edit', row);
        if (a === 'save') { finishEdit(l, ta.value); return; }
        if (a === 'cancel') { cancelEdit(); return; }
        if (a === 'split') { const idx = ta.selectionStart; const text = ta.value; if (splitLine(l, text, idx)) { endEdit(); afterChange(); } return; }
        if (a === 'delete') { endEdit(); deleteLine(l); return; }
        if (a === 'revert') { endEdit(); revertLine(l); return; }
        if (a === 'unsplit') { endEdit(); unsplit(l); return; }
        return;
      }
      if (e.target.closest('.tl-edit')) return;
      if (TR.editing) return;
      jumpTo(l);
    };
    list.ondblclick = (e) => { const t = e.target.closest('.tl-text'); if (!t) return; const row = t.closest('.tl'); const l = TR.vis[parseInt(row.dataset.i, 10)]; if (l) startEdit(l); };
    list.onkeydown = (e) => {
      const ta = e.target.closest('.tl-edit'); if (!ta) return;
      const row = ta.closest('.tl'); const l = TR.vis[parseInt(row.dataset.i, 10)];
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finishEdit(l, ta.value); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
      else if ((e.metaKey || e.ctrlKey) && !e.altKey && /^[jk]$/i.test(e.key)) { e.preventDefault(); if (/j/i.test(e.key)) replay(l); else C().S.engine.toggle(); }
      e.stopPropagation();
    };
    // kept as it is typed, so a redraw of the list or another tab never loses it
    const keep = (e) => { const ta = e.target; if (TR.draft && ta.classList && ta.classList.contains('tl-edit')) { TR.draft.text = ta.value; TR.draft.at = ta.selectionStart; } };
    list.oninput = (e) => { keep(e); if (e.target.classList.contains('tl-edit')) autosize(e.target); };
    list.onkeyup = keep; list.onmouseup = keep;
    // the buttons under the text don't take the cursor out of it
    list.onmousedown = (e) => { if (e.target.closest('.tl-edit-bar, .tl-edit-keys')) e.preventDefault(); };
    $('#panel').onwheel = () => { TR.lastScroll = Date.now(); };
  }

  // ---------- the correction being typed ----------
  const unfinished = new Map(); // case -> draft, for a case that was left in the middle of a correction
  const dirty = () => !!TR.draft && TR.draft.text !== TR.draft.was;
  function endEdit() { TR.editing = null; TR.draft = null; }
  function startEdit(l) {
    const key = editKeyOf(l);
    if (TR.editing && TR.editing !== key && dirty() && TR.allLines.some((x) => editKeyOf(x) === TR.editing)) {
      const row = $('#tr-list .tl.editing');
      if (row) { row.scrollIntoView({ block: 'center' }); $('.tl-edit', row).focus(); }
      C().toast('Save or cancel this correction before you start another.');
      return;
    }
    TR.editing = key; TR.draft = { key, was: l.text, text: l.text, at: l.text.length };
    fillList();
  }
  // The line under a correction can change or go away when its transcript is made again. Never put the words on another line.
  function checkDraft() {
    if (!TR.draft) return;
    const l = TR.allLines.find((x) => editKeyOf(x) === TR.editing);
    if (l && l.text === TR.draft.was) return;
    const { text } = TR.draft, lost = dirty();
    endEdit();
    const ta = $('#tr-list .tl-edit'); if (ta) ta.blur(); // lets the list be redrawn now
    if (lost) C().toast(`The line you were correcting has changed, so your words were not saved: “${text}”`, 30000, { label: 'Copy', fn: () => navigator.clipboard.writeText(text) });
  }
  function replay(l) {
    const S = C().S;
    if (S.engine.activeId !== l.camId) C().selectCam(l.camId);
    S.engine.seek(Math.max(0, lineT(l) - 1), { precise: true }); // timestamps are good to about a second
    S.engine.play();
  }
  function cancelEdit() { endEdit(); fillList(); }
  function finishEdit(l, text) { if (!TR.draft) return; endEdit(); const before = TR.review.log.length; saveText(l, text); if (TR.review.log.length === before) fillList(); }

  // ---------- events ----------
  // Redraw the tab, but never while something is being typed there: that text would be lost. It is redrawn afterwards.
  let redrawTimer = 0;
  function redraw() {
    clearTimeout(redrawTimer);
    if (C().S.tab !== 'transcript') return;
    const el = document.activeElement;
    if (TR.editing || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.closest('#panel'))) { fillStatus(); redrawTimer = setTimeout(redraw, 700); return; }
    C().renderPanel();
  }

  bcs.on('transcript:progress', async (m) => {
    const S = C().S; if (!isOpen(m)) return;
    if (m.state === 'queued') TR.queued = true;
    else if (TR.queued) { TR.queued = false; P.start('transcript'); }
    if (m.groupId != null) TR.progress[`${m.groupId}_${m.track}`] = m;
    if (m.overall != null) { TR.overall = m.overall; P.update('transcript', m.overall, 1, { skip: !!m.cached }); }
    if (m.state === 'error') { TR.error = m.error; TR.running = false; C().toast('Transcription stopped: ' + m.error, 8000); }
    if (m.state === 'done') { await load(); if (isOpen(m)) redraw(); }
    if (m.state === 'finished' || m.state === 'cancelled') {
      TR.running = false; await load(); if (!isOpen(m)) return;
      TR.running = false; // an earlier load may still have been reporting "running"
      const expected = TR.data.expected || 0, ready = TR.spkStatus && TR.spkStatus.ready;
      if (m.state === 'finished' && (TR.data.tracks || []).length >= expected && speakersMissing() && !TR.error && !TR.spkError && !TR.spkStopped && !TR._afterSpkModel && (ready || TR.asked)) startSpeakers();
      redraw();
      return;
    }
    if (S.tab === 'transcript') fillStatus();
  });
  bcs.on('transcript:model', async (m) => { TR.model = m; if (m.pct != null) P.update('model', m.pct, 1); if (m.state === 'ready') TR.status = await bcs.invoke('transcript:status'); if (C().S.tab === 'transcript') fillStatus(); });

  bcs.on('speakers:progress', async (m) => {
    const S = C().S; if (!isOpen(m)) return;
    if (m.overall != null) { TR.spkRun.overall = m.overall; P.update('speakers', m.overall, 1, { skip: !!m.cached }); }
    if (m.state === 'error') { TR.spkError = m.error; TR.spkRun.running = false; C().toast('Speaker detection stopped: ' + m.error, 8000); }
    if (m.state === 'done') { const spk = await bcs.invoke('speakers:get', S.project.id); if (!isOpen(m)) return; TR.spk = spk; buildLines(); redraw(); }
    if (m.state === 'finished' || m.state === 'cancelled') { TR.spkRun.running = false; await load(); if (!isOpen(m)) return; TR.spkRun.running = false; redraw(); return; }
    if (S.tab === 'transcript') fillStatus();
  });
  bcs.on('speakers:model', async (m) => {
    TR.spkModel = m;
    if (m.pct != null) P.update('spkModel', m.pct, 1);
    if (m.state === 'ready') { TR.spkStatus = await bcs.invoke('speakers:status', C().S.project && C().S.project.id); const f = TR._afterSpkModel; TR._afterSpkModel = null; if (f) f(); }
    if (m.state === 'error') TR.spkError = m.error;
    if (C().S.tab === 'transcript') fillStatus();
  });

  // ⌘Z inside the transcript tab
  document.addEventListener('keydown', (e) => {
    const S = C() && C().S; if (!S || S.tab !== 'transcript') return;
    if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'input') return; // let text fields undo typing
      e.preventDefault(); undoLast();
    }
  });

  window.BCS = window.BCS || {};
  window.BCS.transcript = { reset, load, autoStart, flush, panel, markNow, TR, buildLines, exportText, exportWord, wordModel, fillLangs, fillList, mergePeople, undoLast, persist, personNamed };
})();
