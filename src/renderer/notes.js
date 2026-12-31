'use strict';
// Notes tab: the confirmed time of day, bookmarks with notes, and clips and stills for exhibits.
//
//  * Bookmarks and the time of day are tied to a camera and a moment in its file, so they stay on the
//    right picture if the sync between cameras is adjusted later.
//  * The time of day is only ever what the reviewer confirmed. File names and metadata are offered as a
//    starting value, never applied on their own.
//  * Bookmark titles and notes are work product: they are never put into a clip, a still or its record.
(function () {
  const bcs = window.bcs;
  const I = window.BCS.icons;
  const C = () => window.BCS.ctx;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const p2 = (n) => String(n).padStart(2, '0');
  const SUGGEST = ['First contact', 'Reason for the stop', 'Request to search', 'Consent', 'Search', 'Field sobriety tests', 'Breath test', 'Use of force', 'Handcuffed', 'Arrest', 'Miranda warning', 'Request for a lawyer', 'Statement', 'Camera muted'];
  const SOURCES = { picture: 'the clock shown in the picture', cad: 'a CAD or dispatch record', filename: 'the file name', other: 'another source' };
  const MAX_STRIP_MIN = 30;

  const fresh = () => ({ bookmarks: [], clock: null, checks: [], in: null, out: null, editing: null, clockOpen: false, draft: {}, busy: null, opt: { mode: 'exact', strip: true, clock: true, sound: true, record: true } });
  let N = fresh();

  // ---------- time ----------
  const S = () => C().S;
  const cam = (id) => S().cams.find((c) => c.id === id) || null;
  const at = (x) => { const c = cam(x.camId); return c && x.local != null ? c.start + x.local : x.t || 0; };
  const activeCam = () => cam(S().engine.activeId);
  // The camera being heard, or if it wasn't recording at this moment, one that was.
  function camAt(T) { const e = S().engine; const a = activeCam(); return a && e.covers(a, T) ? a : S().cams.find((c) => c.visible && e.covers(c, T)) || S().cams.find((c) => e.covers(c, T)) || null; }
  // Clock times are plain wall-clock readings. They are held as if they were UTC so no time zone is ever applied.
  const wall = (T) => (N.clock ? N.clock.epoch + (T - at(N.clock)) * 1000 : null);
  function fmtWall(ms, secs = true) { const d = new Date(Math.floor(ms / 1000) * 1000); const h = d.getUTCHours(); return `${h % 12 || 12}:${p2(d.getUTCMinutes())}${secs ? ':' + p2(d.getUTCSeconds()) : ''} ${h < 12 ? 'AM' : 'PM'}`; }
  const fmtDate = (ms) => { const d = new Date(ms); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`; };
  const clockText = (T) => (N.clock ? fmtWall(wall(T)) : '');
  const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
  const isoTime = (ms) => new Date(ms).toISOString().slice(11, 19);
  function clockBasis(screen) {
    if (!N.clock) return '';
    const c = cam(N.clock.camId);
    return `Time of day was set by the reviewer from ${SOURCES[N.clock.source] || SOURCES.other}: ${fmtDate(N.clock.epoch)} ${fmtWall(N.clock.epoch)} at ${(screen ? C().tm : C().hms)(N.clock.local || 0)} of ${c ? (screen ? `${c.shortLabel} (${c.file.name})` : `Camera ${c.letter} (${c.file.name})`) : 'a camera'}. Other times are counted from there.`;
  }

  // ---------- loading and saving ----------
  async function load() {
    const id = S().project.id;
    await flush();
    const d = await bcs.invoke('casework:get', id);
    if (!S().project || S().project.id !== id || !d) return;
    N.bookmarks = d.bookmarks; N.clock = d.clock; N.checks = d.checks; N.langs = d.langs; N.exhibits = d.exhibits;
    N.ready = true;
    changed();
  }
  function reset() { closeMark(); N = fresh(); }
  async function save(part) {
    const ok = await bcs.invoke('casework:set', S().project.id, part, N[part]).catch(() => false);
    if (!ok) C().toast('Your change could not be saved on this computer. Check that the disk is not full.', 9000);
  }
  // Titles and notes are saved as they are typed.
  let typing = null; // the save waiting to happen
  function saveTyping() {
    if (typing) clearTimeout(typing.timer);
    const id = S().project.id, mine = N; // this case, even if another one is opened meanwhile
    const run = () => {
      typing = null;
      if (mine === N) { marks(); if (S().tab === 'transcript') window.BCS.transcript.fillList(); if (S().tab === 'notes' && !N.editing) C().renderPanel(); } // not while typing in the panel itself
      return bcs.invoke('casework:set', id, 'bookmarks', mine.bookmarks).catch(() => false).then((ok) => { if (!ok) C().toast('Your last note could not be saved on this computer. Check that the disk is not full.', 9000); });
    };
    typing = { run, timer: setTimeout(run, 350) };
  }
  const flush = async () => { if (typing) { clearTimeout(typing.timer); await typing.run(); } };
  // Marked moments in time order, with the number each one carries on the timeline, in the transcript and in Notes
  const numbered = () => sorted().map((b, i) => ({ id: b.id, t: at(b), title: b.title, n: i + 1 }));
  function marks() {
    const tl = S().timeline;
    window.BCS.menuState();
    if (tl) { tl.setNotes(numbered()); tl.setRange(N.in, N.out); tl.setClock(N.clock ? clockText : null); }
  }
  function changed() {
    marks();
    C().refreshTime();
    if (S().tab === 'notes') C().renderPanel();
    if (S().tab === 'transcript') { window.BCS.transcript.fillLangs(); window.BCS.transcript.fillList(); }
  }

  // ---------- bookmarks ----------
  function addBookmark(title, note) {
    if (!N.ready) return null;
    const T = S().engine.T; const c = camAt(T);
    const b = { id: 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), camId: c ? c.id : null, local: c ? T - c.start : null, t: T, title: String(title || '').trim() || 'Marked moment', note: String(note || '').trim(), at: Date.now() };
    N.bookmarks.push(b);
    save('bookmarks'); changed();
    return b;
  }
  // Fields that write straight into a bookmark. An empty title is kept as "Marked moment".
  function bindFields(b, title, note, close) {
    title.oninput = () => { b.title = title.value.trim() || 'Marked moment'; saveTyping(); };
    note.oninput = () => { b.note = note.value.trim(); saveTyping(); };
    const key = (e) => { if (e.key === 'Escape' || (e.key === 'Enter' && e.target === title)) { e.preventDefault(); close(); } e.stopPropagation(); }; // typing must not drive playback
    title.onkeydown = key; note.onkeydown = key;
  }
  // M: the bookmark is saved at once, and a small box beside the button takes a title and notes. The tab stays as it is.
  let markId = null;
  function quickBookmark() {
    closeMark();
    const b = addBookmark(); if (!b) return;
    const box = $('#mark-box'), c = cam(b.camId);
    markId = b.id;
    box.innerHTML = `<div class="mark-top"><span class="no">${sorted().indexOf(b) + 1}</span><b>Moment marked</b><span>${N.clock ? clockText(at(b)) : C().tm(at(b))}${c ? `, ${esc(c.shortLabel)}` : ''}</span></div>
      <input id="mark-title" list="mark-list" placeholder="What happens here?" spellcheck="true" aria-label="Title"><datalist id="mark-list">${SUGGEST.map((s) => `<option value="${s}">`).join('')}</datalist>
      <textarea id="mark-note" rows="2" placeholder="Notes (optional)" spellcheck="true" aria-label="Notes"></textarea>
      <div class="row"><span class="hint">Saved as you type. Esc closes.</span><span class="acts"><button class="btn ghost" id="mark-del">Remove</button><button class="btn small primary" id="mark-done">Done</button></span></div>`;
    box.hidden = false;
    bindFields(b, $('#mark-title'), $('#mark-note'), closeMark);
    $('#mark-done').onclick = closeMark;
    $('#mark-del').onclick = () => removeBookmark(b.id);
    $('#mark-title').focus();
  }
  function closeMark() {
    if (!markId) return;
    markId = null;
    const box = $('#mark-box'); box.hidden = true; box.innerHTML = '';
  }
  // Undo only acts on the case the change was made in, and only once that case's saved work has been read
  function undoable(fn) { const pid = S().project.id; return () => (S().project && S().project.id === pid && N.ready ? fn() : false); }
  function removeBookmark(id) {
    const i = N.bookmarks.findIndex((b) => b.id === id); if (i < 0) return;
    if (markId === id) closeMark();
    if (N.editing === id) N.editing = null;
    const [b] = N.bookmarks.splice(i, 1);
    save('bookmarks'); changed();
    const u = window.BCS.undo.add('Remove Mark', undoable(() => { if (!N.bookmarks.some((x) => x.id === b.id)) N.bookmarks.push(b); save('bookmarks'); changed(); }));
    C().toast('Mark removed', 7000, { label: 'Undo', fn: () => window.BCS.undo.run(u) });
  }
  function jump(b) {
    S().engine.seek(at(b), { precise: true });
    if (cam(b.camId)) C().selectCam(b.camId);
  }
  const sorted = () => [...N.bookmarks].sort((a, b) => at(a) - at(b));

  async function exportNotes() {
    const hms = C().hms, clock = !!N.clock;
    const cols = [...(clock ? [{ label: 'Time of day', w: 13 }] : []), { label: 'Elapsed', w: 10 }, { label: 'Camera and file time', w: 20 }, { label: 'Bookmark and notes', w: 57 }];
    const rows = sorted().map((b) => { const c = cam(b.camId); return [...(clock ? [clockText(at(b))] : []), hms(at(b)), c ? `${c.letter}, ${c.shortLabel}\n${hms(b.local || 0)}` : '', b.title + (b.note ? '\n' + b.note : '')]; });
    await saveDoc(`Notes - ${S().project.name}.docx`, { title: 'Video notes', footer: 'Attorney work product', blocks: [
      { p: 'ATTORNEY WORK PRODUCT', bold: true, small: true }, { h: `Video notes: ${S().project.name}` },
      { p: 'Elapsed time runs from the start of the earliest camera. File time runs from the start of that camera’s own file.', small: true },
      ...(clock ? [{ p: clockBasis(), small: true }] : []), { table: { cols, rows } }, camerasBlock()] });
  }
  const camerasBlock = () => ({ p: 'Cameras: ' + S().cams.map((c) => `${c.letter} = ${c.shortLabel} (${c.file.name})`).join('; '), small: true });
  async function saveDoc(name, model) {
    const r = await bcs.invoke('doc:save', name, model);
    if (r && r.error) C().toast('The document could not be saved: ' + r.error, 9000);
    else if (r) C().toast('Word document saved', 8000, { label: 'Show', fn: () => bcs.invoke('shell:reveal', r.file) });
    return r;
  }

  // ---------- time of day ----------
  function suggestedClock() {
    const T = S().engine.T, c = camAt(T); if (!c) return null;
    if (N.clock) return { ms: wall(T), from: '' };
    if (c.group.nominalStart) return { ms: (c.group.nominalStart + (T - c.start)) * 1000, from: 'filename' };
    return { ms: null, from: '' };
  }
  function openClock() {
    const s = suggestedClock();
    N.draft.cdate = s && s.ms != null ? isoDate(s.ms) : ''; N.draft.ctime = s && s.ms != null ? isoTime(s.ms) : '';
    N.draft.csrc = N.clock ? N.clock.source : s && s.from ? s.from : 'picture'; N.clockOpen = true;
    S().engine.pause(); C().renderPanel();
  }
  function setClock() {
    const T = S().engine.T, c = camAt(T);
    const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(N.draft.cdate || ''), t = /^(\d\d):(\d\d)(?::(\d\d))?/.exec(N.draft.ctime || '');
    if (!c) { C().toast('No camera was recording at this moment. Move to a moment with footage.'); return; }
    if (!m || !t) { C().toast('Enter both the date and the time.'); return; }
    const was = N.clock;
    N.clock = { epoch: Date.UTC(+m[1], +m[2] - 1, +m[3], +t[1], +t[2], +(t[3] || 0)), camId: c.id, local: T - c.start, t: T, source: N.draft.csrc, setAt: Date.now() };
    N.clockOpen = false; save('clock'); changed();
    if (was) window.BCS.undo.add('Change Time of Day', undoable(() => { N.clock = was; save('clock'); changed(); }));
  }
  function clearClock() {
    const was = N.clock;
    N.clock = null; save('clock'); changed();
    const u = window.BCS.undo.add('Remove Time of Day', undoable(() => {
      if (N.clock) { C().toast('A new time of day has been set since, so that one was kept.', 6000); return; }
      N.clock = was; save('clock'); changed();
    }));
    C().toast('Time of day removed', 8000, { label: 'Undo', fn: () => window.BCS.undo.run(u) });
  }
  // Jump to a time of day typed the way people write it: 22:14:05, 10:14 pm, 2214
  function parseTod(s) {
    const m = /^\s*(\d{1,2})[:.]?(\d\d)(?:[:.]?(\d\d))?\s*([ap])?\.?m?\.?\s*$/i.exec(s); if (!m) return null;
    let h = +m[1]; const mi = +m[2], sec = +(m[3] || 0);
    if (m[4]) { if (h < 1 || h > 12) return null; h = (h % 12) + (/p/i.test(m[4]) ? 12 : 0); }
    return h > 23 || mi > 59 || sec > 59 ? null : { sec: h * 3600 + mi * 60 + sec, ambiguous: !m[4] && +m[1] >= 1 && +m[1] <= 12 };
  }
  function gotoTod(str) {
    const v = parseTod(str); if (!v) { C().toast('Type a time such as 10:14:05 PM or 22:14:05.'); return; }
    const dur = S().engine.duration, w0 = wall(0), day0 = Math.floor(w0 / 864e5) * 864e5;
    const found = [];
    for (const s of v.ambiguous ? [v.sec, (v.sec + 43200) % 86400] : [v.sec]) for (let d = -1; d <= 2; d++) { const T = (day0 + d * 864e5 + s * 1000 - w0) / 1000; if (T >= -0.5 && T <= dur) found.push(Math.max(0, T)); }
    if (!found.length) { C().toast(`That time is outside this recording, which runs from ${clockText(0)} to ${clockText(dur)}.`, 7000); return; }
    S().engine.seek(found[0], { precise: true });
  }

  // ---------- in and out points ----------
  function setIn() { N.in = S().engine.T; if (N.out != null && N.out <= N.in) N.out = null; changed(); }
  function setOut() { N.out = S().engine.T; if (N.in != null && N.in >= N.out) N.in = null; changed(); }

  // ---------- caption strip: drawn here, placed below the picture by the exporter ----------
  function drawStrip(W, H, info, fileT, clockMs) {
    const cv = drawStrip.cv || (drawStrip.cv = document.createElement('canvas'));
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d'), fs = Math.round(H * 0.32), pad = Math.round(H * 0.24);
    g.fillStyle = '#000000'; g.fillRect(0, 0, W, H);
    g.textBaseline = 'middle';
    const row = (y, left, right, weight) => {
      g.font = `${weight} ${fs}px "Archivo", system-ui, sans-serif`;
      g.fillStyle = '#ffffff'; g.textAlign = 'right';
      if (right) g.fillText(right, W - pad, y);
      const room = W - pad * 2 - (right ? g.measureText(right).width + pad : 0);
      let t = left; if (g.measureText(t).width > room) { while (t.length > 1 && g.measureText(t + '…').width > room) t = t.slice(0, -1); t += '…'; }
      g.textAlign = 'left'; g.fillText(t, pad, y);
    };
    row(H * 0.29, info.camera, info.label, 650);
    row(H * 0.72, info.file, `File ${C().hms(fileT)}${clockMs != null ? `   Time of day ${fmtWall(clockMs)}` : ''}`, 450);
    return new Promise((res) => cv.toBlob(async (b) => res(new Uint8Array(await b.arrayBuffer())), 'image/png'));
  }
  const stripInfo = (c) => ({ camera: `Camera ${c.letter}, ${c.shortLabel}`, file: c.file.name, label: (N.draft.exlabel || '').trim() });
  const stripHeight = (w) => Math.max(44, Math.round(w * 0.026) * 2);
  // One picture for each stretch of time in which the displayed seconds stay the same.
  async function stripImages(c, from, to, W, H, withClock) {
    const c0 = withClock ? wall(c.start + from) / 1000 : null;
    const cuts = new Set([0]);
    for (const base of [from, c0]) if (base != null) for (let x = Math.ceil(base + 1e-6) - base; x < to - from; x += 1) cuts.add(Math.round(x * 1000) / 1000);
    const xs = [...cuts].sort((a, b) => a - b).filter((x, i, a) => !i || x - a[i - 1] > 0.004);
    const out = [];
    for (let i = 0; i < xs.length; i++) {
      const next = i + 1 < xs.length ? xs[i + 1] : to - from, mid = xs[i] + Math.min(0.006, (next - xs[i]) / 2);
      out.push({ dur: next - xs[i], png: await drawStrip(W, H, stripInfo(c), from + mid, c0 == null ? null : (c0 + mid) * 1000) });
    }
    return out;
  }

  // ---------- exporting ----------
  function clipRange() {
    const c = activeCam(); if (!c || N.in == null || N.out == null) return null;
    const from = Math.max(0, N.in - c.start), to = Math.min(c.duration, N.out - c.start);
    return { c, from, to, none: to - from < 0.1, cut: from > N.in - c.start + 0.05 || to < N.out - c.start - 0.05 };
  }
  const stamp = (t) => C().hms(t).replace(/:/g, '-');
  function done(r, what) {
    if (r && r.error) { if (r.error !== 'cancelled') C().toast(`The ${what} could not be saved: ${r.error}`, 11000); else C().toast('Export stopped. Nothing was saved.'); return; }
    if (r) C().toast(`${what[0].toUpperCase() + what.slice(1)} saved${r.record ? ', with its record beside it' : ''}`, 9000, { label: 'Show', fn: () => bcs.invoke('shell:reveal', r.file) });
  }
  async function saveClip() {
    const r = clipRange(); if (!r || r.none || N.busy) return;
    const { c, from, to } = r, o = N.opt, id = S().project.id, mine = N;
    const copy = o.mode === 'copy', strip = !copy && o.strip;
    if (strip && to - from > MAX_STRIP_MIN * 60) { C().toast(`The caption strip works on clips up to ${MAX_STRIP_MIN} minutes. Shorten the clip or turn the strip off.`, 8000); return; }
    const name = `${(N.draft.exlabel || '').trim() ? N.draft.exlabel.trim() + ' - ' : ''}Camera ${c.letter} ${stamp(from)} to ${stamp(to)}${copy ? ' (unaltered copy)' : ''}`;
    const ext = copy ? (c.file.name.match(/\.([A-Za-z0-9]+)$/) || [0, 'mp4'])[1].toLowerCase() : 'mp4';
    const where = await bcs.invoke('exhibit:save', id, 'clip', `${name}.${ext}`, ext);
    if (!where) return; if (where.error) return done(where, 'clip');
    mine.busy = { pct: 0 }; C().renderPanel();
    try {
      const opts = { camId: c.id, angle: c.angle, track: o.sound && c.track ? c.track.index : null, from, to, mode: o.mode, record: o.record, clock: N.clock ? clockBasis() : null };
      if (strip) {
        const d = await bcs.invoke('exhibit:dims', id, c.id, c.angle); if (d.error) return done(d, 'clip');
        const H = stripHeight(d.width);
        opts.strip = { height: H, images: await stripImages(c, from, to, d.width, H, o.clock && !!N.clock) };
      }
      done(await bcs.invoke('exhibit:clip', id, where.dest, opts), 'clip');
    } catch (e) { done({ error: e.message }, 'clip'); } finally { mine.busy = null; if (S().tab === 'notes') C().renderPanel(); }
  }
  async function saveStill() {
    const T = S().engine.T, c = activeCam(), o = N.opt, id = S().project.id;
    if (!c || !S().engine.covers(c, T)) { C().toast('The selected camera has no footage at this moment.'); return; }
    S().engine.pause();
    const local = S().engine.T - c.start;
    const where = await bcs.invoke('exhibit:save', id, 'still', `${(N.draft.exlabel || '').trim() ? N.draft.exlabel.trim() + ' - ' : ''}Camera ${c.letter} ${stamp(local)}.png`, 'png');
    if (!where) return; if (where.error) return done(where, 'still image');
    const opts = { camId: c.id, angle: c.angle, at: local, record: o.record, clock: N.clock ? clockBasis() : null };
    try {
      if (o.strip) {
        const d = await bcs.invoke('exhibit:dims', id, c.id, c.angle); if (d.error) return done(d, 'still image');
        const H = stripHeight(d.width);
        opts.strip = { height: H, png: await drawStrip(d.width, H, stripInfo(c), local, o.clock && N.clock ? wall(c.start + local) : null) };
      }
      done(await bcs.invoke('exhibit:still', id, where.dest, opts), 'still image');
    } catch (e) { done({ error: e.message }, 'still image'); }
  }
  bcs.on('exhibit:progress', (m) => { if (!N.busy) return; N.busy.pct = m.pct; const b = $('#cl-bar'); if (b) { b.style.width = Math.round(m.pct * 100) + '%'; $('#cl-pct').textContent = Math.round(m.pct * 100) + '%'; } });

  // ---------- the panel ----------
  const tog = (k, text, on) => `<div class="set-row"><span>${text}</span><button class="toggle ${on ? 'on' : ''}" data-opt="${k}" aria-label="${text}" aria-pressed="${!!on}"></button></div>`;
  function clockHtml() {
    const T = S().engine.T;
    if (N.clockOpen) {
      const c = camAt(T), sug = !N.clock && N.draft.csrc === 'filename';
      return `<div class="card"><p>Stop on a moment when you know the time, then enter it. The clock printed in the picture is usually best.</p>
        <div class="nt-form"><label>Date<input type="date" id="ck-date" data-d="cdate" value="${esc(N.draft.cdate)}"></label><label>Time<input type="time" step="1" id="ck-time" data-d="ctime" value="${esc(N.draft.ctime)}"></label></div>
        <label class="nt-lab">Where the time comes from<select class="select" id="ck-src" data-d="csrc">${[['picture', 'Clock shown in the picture'], ['cad', 'CAD or dispatch record'], ['filename', 'File name'], ['other', 'Other']].map(([v, t]) => `<option value="${v}" ${N.draft.csrc === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        ${sug ? '<p class="hint">Filled in from the file name, which is only good to the minute. Check it against the picture.</p>' : ''}
        <div class="row"><span class="hint">Applies at <span id="ck-now">${C().tm(T)}</span>${c ? ` on ${esc(c.shortLabel)}` : ''}</span><span class="acts"><button class="btn ghost" id="ck-cancel">Cancel</button><button class="btn small primary" id="ck-save">Confirm time</button></span></div></div>`;
    }
    if (!N.clock) return `<div class="card"><p>Put the actual time of day on the large clock, so you can compare the video with CAD and reports.</p><button class="btn small" id="ck-open">Set the time of day…</button></div>`;
    return `<div class="card"><p class="hint">${esc(clockBasis(true))} Each camera’s own printed clock may differ.</p>
      <div class="nt-go"><input id="ck-go" data-d="go" placeholder="Go to a time, e.g. 10:14:05 PM" value="${esc(N.draft.go || '')}" spellcheck="false"><button class="btn small" id="ck-gobtn">Go</button></div>
      <div class="acts" style="margin-top:8px"><button class="btn ghost" id="ck-open">Change…</button><button class="btn ghost" id="ck-clear">Remove</button></div></div>`;
  }
  function bookmarkHtml(b, i) {
    const c = cam(b.camId), T = at(b), n = i + 1;
    if (N.editing === b.id) return `<div class="bk editing" data-id="${b.id}"><span><span class="no">${n}</span></span><div><input id="bk-edit-title" value="${esc(b.title)}" list="bk-list" spellcheck="true" aria-label="Title"><textarea id="bk-edit-note" rows="3" placeholder="Notes (optional)">${esc(b.note)}</textarea><div class="row"><span></span><span class="acts"><button class="btn ghost" data-a="cancel" title="Put back the title and notes as they were">Cancel</button><button class="btn small primary" data-a="save">Done</button></span></div></div></div>`;
    return `<div class="bk" data-id="${b.id}"><span><span class="no">${n}</span></span><button class="bk-main" data-a="jump" title="Jump here${c ? `, on ${esc(c.shortLabel)}` : ''}"><b>${esc(b.title)}</b>${b.note ? `<span class="bk-note">${esc(b.note)}</span>` : ''}${!c && b.camId ? '<span class="hint">Its camera is no longer in this case.</span>' : ''}</button><div class="bk-right"><b>${C().tm(T)}</b>${N.clock ? `<em>${clockText(T)}</em>` : ''}<div class="bk-tools"><button data-a="edit">Edit</button><button data-a="clip" title="Start a clip here">Clip</button><button data-a="del">Remove</button></div></div></div>`;
  }
  function clipHtml() {
    const o = N.opt, c = activeCam(), r = clipRange(), copy = o.mode === 'copy', tm = C().tm;
    if (N.busy) return `<div class="card"><h4>Saving the clip…</h4><div class="progress"><div id="cl-bar" style="width:${Math.round(N.busy.pct * 100)}%"></div></div><div class="row" style="margin-top:10px"><span class="hint" id="cl-pct">${Math.round(N.busy.pct * 100)}%</span><button class="btn small" id="cl-stop">Stop</button></div></div>`;
    return `<div class="card"><p>Made from the original file of the camera you are hearing${c ? `: <b>${esc(c.shortLabel)}</b>` : ''}.</p>
      <div class="clip-ends"><span>Start <b>${N.in == null ? 'not set' : tm(N.in + 1e-6, true)}</b><button class="btn ghost" id="cl-in" title="I">Start here</button></span><span>End <b>${N.out == null ? 'not set' : tm(N.out + 1e-6, true)}</b><button class="btn ghost" id="cl-out" title="O">End here</button></span></div>
      <div class="set-row"><span>Method</span><span class="mini-seg"><button data-mode="exact" class="${copy ? '' : 'on'}">Exact start and end</button><button data-mode="copy" class="${copy ? 'on' : ''}">Unaltered copy</button></span></div>
      <p class="hint" style="padding-bottom:10px">${copy ? 'Copies the camera’s own picture and sound data without re-encoding. It may begin up to a few seconds early, and it can’t carry a caption strip.' : 'Re-encodes at high quality so it starts and ends exactly where you choose.'}</p>
      ${tog('sound', 'Include sound', o.sound)}
      ${tog('strip', copy ? 'Caption strip (stills only)' : 'Caption strip below the picture', o.strip)}
      ${N.clock && o.strip ? tog('clock', 'Time of day in the strip', o.clock) : ''}
      ${tog('record', 'Save a record of the source beside it', o.record)}
      <label class="nt-lab">Exhibit label (optional)<input id="cl-label" data-d="exlabel" value="${esc(N.draft.exlabel || '')}" placeholder="Exhibit 4" spellcheck="false"></label>
      ${r && r.none ? '<p class="hint nt-warn">This camera has no footage in that range.</p>' : r && r.cut ? `<p class="hint nt-warn">This camera covers only part of that range, so the clip will run ${tm(r.to - r.from)}.</p>` : ''}
      <div class="row" style="margin-top:10px"><button class="btn small" id="cl-still">Save this frame…</button><button class="btn small primary" id="cl-save" ${r && !r.none ? '' : 'disabled'}>Save clip${r && !r.none ? ` (${tm(r.to - r.from)})` : ''}…</button></div></div>`;
  }

  function panel(p) {
    const was = document.activeElement && p.contains(document.activeElement) ? { id: document.activeElement.id, s: document.activeElement.selectionStart, v: document.activeElement.value } : null;
    const list = sorted();
    p.innerHTML = `<div class="bar-row"><input id="bk-title" data-d="btitle" list="bk-list" placeholder="What happens here?" aria-label="What happens here?" style="border-bottom-color:transparent" value="${esc(N.draft.btitle || '')}" spellcheck="true"><button class="btn ghost" id="bk-add" title="Marks the moment on screen">Mark</button>${list.length ? '<button class="btn ghost" id="bk-export" title="Saves every marked moment as a Word table">Export to Word</button>' : ''}</div>
      <datalist id="bk-list">${SUGGEST.map((s) => `<option value="${s}">`).join('')}</datalist>
      <div class="bk-items">${list.map(bookmarkHtml).join('') || '<p style="padding:8px 0 14px">Press M at any moment to mark it. Each one gets a yellow number here, on the timeline and in the transcript.</p>'}</div>
      ${list.length ? '<p class="hint" style="padding:10px 0 14px">Your notes are kept out of every clip and still.</p>' : ''}
      <div class="rule"></div><div class="section-label group-title">Time of day</div>${clockHtml()}
      <div class="rule"></div><div class="section-label group-title">Clips and stills</div>${clipHtml()}`;
    const on = (s, fn) => { const e = $(s, p); if (e) e.onclick = fn; };
    $$('[data-d]', p).forEach((e) => { e.oninput = () => { N.draft[e.dataset.d] = e.value; }; });
    const add = () => { const v = (N.draft.btitle || '').trim(); N.draft.btitle = ''; addBookmark(v); };
    on('#bk-add', add); on('#bk-export', exportNotes);
    const key = (s, fn) => { const e = $(s, p); if (e) e.onkeydown = (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); fn(); } ev.stopPropagation(); }; };
    key('#bk-title', add); key('#ck-go', () => gotoTod(N.draft.go || ''));
    const editing = list.find((x) => x.id === N.editing);
    const commit = () => { N.editing = null; C().renderPanel(); flush(); };
    const revert = () => { Object.assign(editing, N.before); N.editing = null; saveTyping(); flush(); };
    if (editing) bindFields(editing, $('#bk-edit-title', p), $('#bk-edit-note', p), commit);
    $('.bk-items', p).onclick = (e) => {
      const a = e.target.closest('[data-a]'); if (!a) return;
      const id = a.closest('.bk').dataset.id, b = N.bookmarks.find((x) => x.id === id); if (!b) return;
      ({ jump: () => jump(b), edit: () => { if (markId === id) closeMark(); N.editing = id; N.before = { title: b.title, note: b.note }; C().renderPanel(); }, save: commit, cancel: revert, del: () => removeBookmark(id), clip: () => { jump(b); N.in = at(b); N.out = null; changed(); } })[a.dataset.a]();
    };
    on('#ck-open', openClock); on('#ck-cancel', () => { N.clockOpen = false; C().renderPanel(); }); on('#ck-save', setClock);
    on('#ck-gobtn', () => gotoTod(N.draft.go || '')); on('#ck-clear', clearClock);
    on('#cl-in', setIn); on('#cl-out', setOut); on('#cl-save', saveClip); on('#cl-still', saveStill); on('#cl-stop', () => bcs.invoke('exhibit:cancel'));
    $$('[data-mode]', p).forEach((b) => { b.onclick = () => { N.opt.mode = b.dataset.mode; C().renderPanel(); }; });
    $$('[data-opt]', p).forEach((b) => { b.onclick = () => { N.opt[b.dataset.opt] = !N.opt[b.dataset.opt]; C().renderPanel(); }; });
    nowRow();
    // a redraw must not interrupt typing
    if (was && was.id) { const e = document.getElementById(was.id); if (e) { if (/^bk-edit/.test(was.id)) e.value = was.v; e.focus(); try { e.setSelectionRange(was.s, was.s); } catch (_) { /* date and time fields have no caret */ } } }
  }
  const onTime = () => { const e = $('#ck-now'); if (e) e.textContent = C().tm(S().engine.T); nowRow(); };
  // Whichever moment was marked last before the one on screen is the black row; the button says what it will mark.
  function nowRow() {
    const box = $('.bk-items'); if (!box || S().tab !== 'notes') return;
    const T = S().engine.T, b = $('#bk-add'), say = 'Mark ' + (N.clock ? clockText(T) : C().tm(T));
    if (b && b.textContent !== say) b.textContent = say;
    const past = numbered().filter((x) => x.t <= T + 0.15), id = past.length ? past[past.length - 1].id : '';
    $$('.bk', box).forEach((el) => el.classList.toggle('now', el.dataset.id === id && !el.classList.contains('editing')));
  }
  function key(k) { if (k === 'm') quickBookmark(); else if (k === 'i') setIn(); else if (k === 'o') setOut(); }

  window.BCS.notes = { load, reset, flush, panel, key, onTime, clockText, wall, fmtWall, clockBasis, camerasBlock, saveDoc, setLangs: (l) => { N.langs = l; return save('langs'); }, get N() { return N; }, saveClip, saveStill, gotoTod, parseTod, quickBookmark, exportNotes, numbered, jumpTo: (id) => { const b = N.bookmarks.find((x) => x.id === id); if (b) jump(b); } };
})();
