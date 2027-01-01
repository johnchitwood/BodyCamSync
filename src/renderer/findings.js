'use strict';
// Advanced menu, Analysis: gaps in picture or sound, suggested key moments, the stop timer, and clearer listening copies.
// What the reviewer enters is saved in findings.json for the case. Everything found by the computer is a suggestion.
(function () {
  const bcs = window.bcs;
  const C = () => window.BCS.ctx;
  const { gaps, keymoments: KM } = window.BCS;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const blank = () => ({ version: 1, events: [], moments: [], measure: null });
  const PRESETS = ['Stop', 'First contact', 'Out of the vehicle', 'Miranda warning', 'Consent asked', 'Search begins', 'Arrest'];

  const F = {};
  function clear() {
    Object.assign(F, { data: blank(), loadError: '', checks: null, checkError: '', checking: false, view: F.view || 'gaps', cat: 'all', show: 'open', draft: '', build: null, buildError: '', editing: null, ready: false, _km: null });
  }
  clear();

  const S = () => C().S;
  const hms = (t, ms) => C().hms(t, ms);
  const cam = (id) => S().cams.find((c) => c.id === id) || null;
  const tm = (t, ms) => C().tm(t, ms);
  // Cameras go by name on screen and by letter in the saved notes, which list whose letter is whose.
  const camName = (id, doc) => { const c = cam(id); return !c ? '' : doc ? c.letter : c.shortLabel; };
  const camList = (ids, doc) => ids.map((id) => camName(id, doc)).filter(Boolean).join(', ');
  const isMine = (projectId) => S().project && S().project.id === projectId;
  const refresh = () => { if (VIEWS[S().tab]) C().renderPanel(); if (S().timeline) S().timeline.invalidate(); };
  const looseSync = (c) => !!c && ['estimate', 'weak'].includes((c.group.syncQuality || {}).level);

  // 75.3 -> "1 min 15 s"
  function dur(t) {
    if (t < 10) return `${(Math.round(t * 10) / 10)} s`;
    t = Math.round(t); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return [h ? `${h} h` : '', m ? `${m} min` : '', s || t === 0 ? `${s} s` : ''].filter(Boolean).join(' ');
  }
  const clock = (t) => { const r = Math.round(t * 10) / 10; return `${hms(r + 1e-6)}.${Math.floor((r * 10 + 1e-6) % 10)}`; };

  // ---------- saving ----------
  // Saved at once, against the case it belongs to. Saves run one after another so the newest is always last.
  let saving = Promise.resolve();
  function save() {
    const id = S().project.id, data = JSON.parse(JSON.stringify(F.data));
    saving = saving.then(() => bcs.invoke('findings:save', id, data)).then((r) => { if (!r.ok) C().toast('Your change could not be saved: ' + r.error, 12000); });
    refresh();
  }
  const canEdit = () => { if (F.loadError) C().toast('This case’s saved analysis could not be read, so nothing is being changed.', 7000); return !F.loadError; };

  // ---------- opening a case ----------
  async function open() {
    clear();
    const p = S().project, id = p.id;
    S().engine.clearer = false; // a case always opens on the original sound
    S().timeline.setAnalysis({ flags: () => (S().tab === 'timer' ? events().map((e, i) => ({ t: e.T, n: i + 1 })) : []), silences });
    const [f, l] = await Promise.all([bcs.invoke('findings:get', id), bcs.invoke('listening:status', id)]);
    if (S().project !== p) return;
    if (f.ok) F.data = Object.assign(blank(), f.data); else F.loadError = f.error;
    F.ready = f.ok;
    if (l.ok) setUrls(l.data);
    refresh();
    F.checking = true;
    const r = await bcs.invoke('findings:sound', id);
    if (S().project !== p) return;
    F.checking = false;
    if (r.ok) F.checks = r.data; else F.checkError = r.error;
    refresh();
  }

  // ---------- gaps ----------
  const gapList = () => gaps.find(S().cams, F.checks);
  function silences(c) {
    if (!F.checks || !c.track) return [];
    const r = F.checks.find((x) => x.groupId === c.id && x.track === c.track.index);
    return r && !r.error ? r.spans.map((x) => ({ s: c.start + x.s, e: c.start + x.e })) : [];
  }
  function gapText(g, doc) {
    const len = dur(g.e - g.s), c = cam(g.camId), mic = g.name ? ` (${g.name})` : '';
    switch (g.type) {
      case 'late': return { title: `Starts ${len} after the first camera`, note: '' };
      case 'early': return { title: `Stops ${len} before the last camera`, note: '' };
      case 'between': return { title: `${len} between two recordings`, note: doc ? `Camera ${cam(g.prevId).letter} and camera ${c.letter} have the same officer name and camera type.` : 'Both recordings have the same officer name and camera type.' };
      case 'notrack': return { title: 'No sound track in this video', note: '' };
      case 'unreadable': return { title: 'Sound track could not be read', note: 'The file has sound the app cannot decode, so it was not checked.' };
      case 'unchecked': return { title: `Sound not checked${mic}`, note: 'The prepared audio could not be read. Re-analyze the case under Advanced, Sync.' };
      default: break;
    }
    if (g.whole) return { title: `Silent for the whole recording${mic}`, note: '' };
    if (g.short) return { title: `Sound track is ${len} shorter than the picture${mic}`, note: 'Shown at the end, but the missing sound could be earlier in the recording.' };
    const notes = [];
    if (g.atStart) notes.push('At the very start. Some body cameras save a short stretch from before activation without sound.');
    if (g.otherTrack) notes.push('Another microphone on this camera does have sound here.');
    return { title: `${g.kind === 'none' ? 'No sound' : 'Almost no sound'} for ${len}${mic}`, note: notes.join(' ') };
  }
  function gapOthers(g, doc) {
    if (g.type !== 'sound') return g.others.length ? `Recording then: ${camList(g.others, doc)}` : 'No other camera was recording during this time';
    if (!g.others.length) return 'No other camera was recording during this time';
    const quiet = g.others.filter((id) => !g.heard.includes(id));
    return [g.heard.length ? `Recording with sound: ${camList(g.heard, doc)}` : '', quiet.length ? `Recording without sound: ${camList(quiet, doc)}` : ''].filter(Boolean).join('. ');
  }
  function viewGaps() {
    const list = gapList();
    let h = `<div class="say"><p>Places where one camera has no picture or no sound.</p><p>A silence can be a muted microphone, a camera feature or a fault. The app cannot tell which. Differences under ${gaps.START_STOP} seconds in starting or stopping, and silences under 2 seconds, are not listed. On the timeline, a dotted line marks silence.</p></div>`;
    if (F.checking) h += `<div class="row"><span class="hint">Checking every sound track for silence…</span><span class="spin"></span></div>`;
    if (F.checkError) h += `<p class="bad">The sound check failed, so silences are not listed: ${esc(F.checkError)}</p>`;
    if (!list.length && !F.checking && !F.checkError) h += `<div class="hint">No gaps found${S().cams.length === 1 ? '. With one camera, only its own sound can be checked' : ''}.</div>`;
    list.forEach((g, i) => {
      const t = gapText(g), c = cam(g.camId);
      h += `<div class="an-row an-gap"><button class="an-time" data-gap="${i}" title="Jump here">${tm(g.s)} to ${tm(g.e)}</button><div><div class="an-h">${esc(t.title)}</div><div>${esc(c.shortLabel)}</div>
        <div class="an-sub">${esc(gapOthers(g))}</div>${t.note ? `<div class="an-sub">${esc(t.note)}</div>` : ''}
        ${looseSync(c) ? '<div class="warn">This camera was not firmly matched by sound, so these times are approximate.</div>' : ''}</div></div>`;
    });
    return h;
  }

  // ---------- key moments ----------
  function transcriptLines() {
    const TR = window.BCS.transcript.TR, out = [];
    for (const l of TR.allLines || []) if (!l.deleted && cam(l.camId) === l.cam) out.push({ gk: l.gk, camId: l.camId, t: l.cam.start + l.local, local: l.local, len: l.len, text: l.text, omitted: !!l.flag });
    // Lines the transcript set aside as possible noise can still hold a real "stop". Read them here if the transcript
    // view does not already include them (it marks them with `flag`).
    if (out.length && 'flag' in TR.allLines[0]) return out;
    for (const tr of TR.data.tracks || []) {
      const c = cam(tr.groupId); if (!c || !Array.isArray(tr.omitted)) continue;
      for (const s of tr.omitted) if (s && s.text && Number.isFinite(s.s)) out.push({ gk: `${tr.groupId}_${tr.track}`, camId: c.id, t: c.start + s.s, local: s.s, len: Math.max(0, (s.e || s.s) - s.s), text: s.text, omitted: true });
    }
    return out;
  }
  function moments() {
    const TR = window.BCS.transcript.TR;
    const starts = S().cams.map((c) => c.start).join();
    if (!F._km || F._km.lines !== TR.allLines || F._km.data !== TR.data || F._km.starts !== starts) F._km = { lines: TR.allLines, data: TR.data, starts, found: KM.find(transcriptLines()) };
    const used = new Set();
    const list = F._km.found.map((m) => {
      const d = F.data.moments.filter((x) => KM.matches(x, m)); d.forEach((x) => used.add(x));
      return { ...m, status: d.length ? d[d.length - 1].status : 'open' };
    });
    // a confirmed moment stays listed even if a new transcript no longer contains the words
    for (const d of F.data.moments) {
      const c = cam(d.camId);
      if (d.status === 'confirmed' && !used.has(d) && c) list.push({ cat: d.cat, t: c.start + d.local, end: c.start + d.local, camId: d.camId, local: d.local, cams: [d.camId], labels: d.labels || [], quote: d.quote || '', hits: [{ camId: d.camId, local: d.local }], status: d.status, orphan: true });
    }
    return list.sort((a, b) => a.t - b.t);
  }
  const catName = (id) => (KM.CATS.find((c) => c.id === id) || {}).name || id;
  // one specific finding ("Refuses a search") says more on the timer than its category does
  const momentName = (m) => (m.cat !== 'miranda' && m.labels.length === 1 ? m.labels[0][0].toUpperCase() + m.labels[0].slice(1) : catName(m.cat));
  function decide(m, status) {
    if (!canEdit()) return;
    F.data.moments = F.data.moments.filter((d) => !KM.matches(d, m));
    if (status !== 'open') F.data.moments.push({ cat: m.cat, camId: m.camId, local: Math.round(m.local * 1000) / 1000, status, labels: m.labels, quote: m.quote, at: Date.now() });
    save();
  }
  const SHOWN = { open: 'To review', confirmed: 'Confirmed', dismissed: 'Dismissed' };
  const shownMoments = () => moments().filter((m) => m.status === F.show && (F.cat === 'all' || m.cat === F.cat));
  function viewMoments() {
    const TR = window.BCS.transcript.TR;
    const all = moments(), have = (TR.data.tracks || []).length, expected = TR.data.expected || 0;
    let h = `<div class="say"><p>Phrases in the transcript that may matter. Listen to each one, then confirm or dismiss it.</p><p>These come from a machine transcript. A phrase that is missing here may still have been said, so this list cannot show that a warning was not given.</p></div>`;
    if (!have && !all.length) return h + `<div class="hint">This case has no transcript yet. Make one in the <button class="linkbtn" id="an-totr">Transcript tab</button> and suggestions will appear here.</div>`;
    if (have < expected) h += `<p class="warn" style="padding-bottom:10px">Only ${have} of ${expected} sound tracks have been transcribed, so this list is incomplete.</p>`;
    h += `<span class="mini-seg out">${Object.entries(SHOWN).map(([k, n]) => `<button data-show="${k}" class="${F.show === k ? 'on' : ''}">${n} ${all.filter((m) => m.status === k).length}</button>`).join('')}</span>`;
    const inShow = all.filter((m) => m.status === F.show);
    h += `<div class="an-filter"><button class="chipbtn ${F.cat === 'all' ? 'on' : ''}" data-cat="all">All</button>${KM.CATS.filter((c) => inShow.some((m) => m.cat === c.id) || F.cat === c.id).map((c) => `<button class="chipbtn ${F.cat === c.id ? 'on' : ''}" data-cat="${c.id}">${c.name} ${inShow.filter((m) => m.cat === c.id).length}</button>`).join('')}</div>`;
    const list = shownMoments();
    if (!list.length) h += `<div class="hint">${F.show === 'open' ? (all.length ? 'Nothing left to review here.' : 'No matching phrases were found in the transcript.') : 'None yet.'}</div>`;
    list.forEach((m, i) => {
      h += `<div class="an-row an-moment"><button class="an-time" data-moment="${i}" title="Play from here">${tm(m.t)}</button><div><div class="an-top"><div class="an-h">${esc(catName(m.cat))}</div><span>${esc(camList(m.cams))}</span></div>
        <div class="an-sub">${esc(m.labels.join(', '))}</div>
        <div class="an-quote">“${esc(m.quote.length > 320 ? m.quote.slice(0, 319) + '…' : m.quote)}”</div>
        ${m.noise ? '<div class="warn">The transcript set this line aside as possible noise.</div>' : ''}${m.orphan ? '<div class="warn">You confirmed this, but the current transcript no longer has these words here.</div>' : ''}
        <div class="an-tools">${m.status === 'open' ? `<button class="btn ghost" style="font-weight:700;color:var(--text)" data-do="confirmed" data-i="${i}">Confirm</button><button class="btn small ghost" data-do="dismissed" data-i="${i}">Dismiss</button>` : `<button class="btn small ghost" data-do="open" data-i="${i}">Move back to review</button>`}${m.status === 'dismissed' ? '' : `<button class="btn small ghost" data-time="${i}">Add to timer</button>`}</div></div></div>`;
    });
    return h;
  }

  // ---------- stop timer ----------
  // An event is kept as a camera and a time in that camera's file, so it follows any later sync adjustment.
  function events() {
    return F.data.events.map((e) => { const c = e.camId ? cam(e.camId) : null; return { ...e, cam: c, T: c ? c.start + e.local : e.t }; }).sort((a, b) => a.T - b.T);
  }
  function anchor(T) {
    const s = S(), covers = (c) => c && T >= c.start && T <= c.start + c.duration;
    const c = [cam(s.engine.activeId), ...s.cams].find(covers) || null;
    return { camId: c ? c.id : null, local: c ? T - c.start : null, t: T };
  }
  function addEvent(label, at, src) {
    if (!canEdit()) return;
    label = String(label || '').trim() || `Event ${F.data.events.length + 1}`;
    F.data.events.push({ id: 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), label, src, at: Date.now(), ...at });
    F.draft = ''; save();
    C().toast(`Added “${label}” at ${tm(at.t)}`);
  }
  function measured(ev) {
    const m = F.data.measure || {};
    const from = ev.find((e) => e.id === m.from) || ev[0], to = ev.find((e) => e.id === m.to) || ev[ev.length - 1];
    return { from, to };
  }
  const approx = (...evs) => evs.some((e) => e.src === 'transcript');
  const span = (a, b) => { const d = Math.abs(b.T - a.T); return approx(a, b) ? `about ${hms(Math.round(d))}` : clock(d); };
  const crossLoose = (a, b) => a.camId !== b.camId && (looseSync(a.cam) || looseSync(b.cam));
  function viewTimer() {
    const ev = events();
    let h = '';
    if (ev.length >= 2) {
      const { from, to } = measured(ev), about = approx(from, to), long = Math.abs(to.T - from.T) >= 3600;
      const opts = (sel) => ev.map((e, i) => `<option value="${e.id}" ${e.id === sel.id ? 'selected' : ''}>${i + 1}. ${esc(e.label)}, ${tm(e.T)}</option>`).join('');
      h += `<div class="an-measure"><div class="an-pick"><select class="select" id="an-from" aria-label="First event">${opts(from)}</select><span>to</span><select class="select" id="an-to" aria-label="Second event">${opts(to)}</select></div>
        <div class="an-span"><span class="an-big ${about ? 'about' : ''}">${about ? 'about ' : ''}${shortSpan(from, to)}</span><span class="hint">${long ? 'hours, minutes and seconds' : 'minutes and seconds'}</span></div>
        ${crossLoose(from, to) ? '<p class="warn" style="margin-top:10px">These events are on different cameras, and one was not firmly matched by sound. Check the alignment under Advanced, Sync, before relying on this time.</p>' : ''}</div>`;
    } else h += '<div class="say"><p>Add events as you watch, then read the time between any two.</p></div>';
    h += `<div class="an-add"><input class="field" id="an-label" placeholder="Name this event" aria-label="Name this event" value="${esc(F.draft)}" spellcheck="true" maxlength="120"><button class="btn primary" id="an-mark">Add event</button></div>
      <div class="an-filter">${PRESETS.map((p) => `<button class="chipbtn" data-preset="${esc(p)}">${esc(p)}</button>`).join('')}</div>
      <p class="hint" style="padding-bottom:12px">Pause on the exact frame and use the arrow keys before you add an event. Events added from the transcript are good to about a second until you set them to the video.</p>`;
    ev.forEach((e, i) => {
      const name = F.editing === e.id ? `<input class="field" id="an-rename" aria-label="Event name" value="${esc(e.label)}" maxlength="120">` : `<div class="an-h">${esc(e.label)}</div>`;
      h += `<div class="an-row an-event"><span><span class="no ev">${i + 1}</span></span><div>${name}<div class="an-sub">${i ? `${approx(ev[i - 1], e) ? 'About ' : ''}${shortSpan(ev[i - 1], e)} after ${i}` : 'First event'}${e.cam ? `, ${esc(e.cam.shortLabel)} at ${tm(e.local)} in its file` : ', no camera was recording here'}</div></div>
        <div class="right"><button class="an-time" data-event="${e.id}" title="Jump here">${e.src === 'transcript' ? 'about ' + tm(e.T) : shortClock(e.T)}</button>
        <div class="an-tools"><button class="btn ghost" data-rename="${e.id}">Rename</button><button class="btn ghost" data-set="${e.id}" title="Move this event to the moment on screen">Set to now</button><button class="btn ghost" data-del="${e.id}">Delete</button></div></div></div>`;
    });
    return h;
  }

  // ---------- clearer listening copies ----------
  function setUrls(urls) { for (const c of S().cams) for (const t of c.group.tracks) t.clearUrl = urls[`${c.id}_${t.index}`] || null; }
  // Hours only when there are any: 0:09.0, 10:12.0, 1:02:03.4
  const shortClock = (t) => { const r = Math.round(t * 10) / 10; return `${tm(r + 1e-6)}.${Math.floor((r * 10 + 1e-6) % 10)}`; };
  const shortSpan = (a, b) => { const d = Math.abs(b.T - a.T); return approx(a, b) ? tm(Math.round(d)) : shortClock(d); };
  function viewListening() {
    const s = S(), cams = s.cams.filter((c) => c.track), ready = cams.filter((c) => c.track.clearUrl), missing = cams.filter((c) => !c.track.clearUrl);
    const act = cam(s.engine.activeId), on = s.engine.clearer;
    let h = `<div class="say"><p>Makes a second copy of the sound with steady noise turned down: wind rumble, radio hiss, engine and road noise.</p><p>It is for listening only. Your original files, the transcript and the sync never use it. Filtering can soften or change quiet words, so check anything important against the original sound.</p></div>`;
    if (ready.length) h += `<div class="hear">You are hearing<div><button data-hear="0" class="${on ? '' : 'on'}" aria-pressed="${!on}">Original sound</button><button data-hear="1" class="${on ? 'on' : ''}" aria-pressed="${!!on}">Clearer copy</button></div></div>`;
    if (on && act && act.track && !act.track.clearUrl) h += `<p class="warn" style="padding-top:12px">${esc(act.shortLabel)} has no clearer copy yet, so you are hearing its original sound.</p>`;
    if (cams.length) h += `<div class="section-label group-title"><span>Clearer copies</span>${ready.length && !F.build ? '<button class="btn ghost" id="an-remove">Remove copies</button>' : ''}</div>`;
    for (const c of cams) h += `<div class="set-row"><span${c === act ? ' style="font-weight:700"' : ''}>${esc(c.shortLabel)}${c.group.tracks.filter((t) => !t.silent).length > 1 ? ` <span class="hint">${esc(c.track.friendly)}</span>` : ''}</span><span class="hint">${c.track.clearUrl ? 'Ready' : F.build && F.build.groupId === c.id ? 'Working…' : 'Not made'}</span></div>`;
    if (F.build) h += `<div class="progress" style="margin-top:14px"><div style="width:${Math.round((F.build.overall || 0) * 100)}%"></div></div><div class="row" style="margin-top:10px"><span class="hint">${Math.round((F.build.overall || 0) * 100)}%. You can keep watching.</span><button class="btn small" id="an-stop">Stop</button></div>`;
    else {
      h += `<div class="acts" style="padding-top:16px">${act && act.track && !act.track.clearUrl ? `<button class="btn small primary" data-make="one">Make a copy for ${esc(act.shortLabel)}</button>` : ''}${missing.length > 1 || (missing.length && (!act || !missing.includes(act))) ? `<button class="btn small" data-make="all">Make copies for all cameras</button>` : ''}</div>`;
      if (F.buildError) h += `<p class="bad">${esc(F.buildError)}</p>`;
    }
    if (!cams.length) h += '<div class="hint">No camera in this case has sound.</div>';
    return h;
  }
  async function make(cams) {
    const wanted = cams.filter((c) => c.track && !c.track.clearUrl).map((c) => ({ groupId: c.id, track: c.track.index }));
    if (!wanted.length) return;
    F.build = { overall: 0, groupId: wanted[0].groupId }; F.buildError = ''; refresh();
    const r = await bcs.invoke('listening:build', S().project.id, wanted);
    if (!r.ok) { F.build = null; F.buildError = r.error; refresh(); }
  }
  bcs.on('listening:progress', async (m) => {
    if (!C() || !isMine(m.projectId)) return;
    if (m.state === 'running') { F.build = m; if (S().tab === 'listening') refresh(); return; }
    const p = S().project, r = await bcs.invoke('listening:status', p.id);
    if (S().project !== p) return;
    F.build = null;
    if (r.ok) setUrls(r.data);
    if (m.state === 'error') { F.buildError = 'The copy could not be made: ' + m.error; C().toast(F.buildError, 8000); }
    // the reviewer asked for the copy, so play it; the tile says "Filtered sound" while it is on
    if (m.made) { S().engine.setClearer(true); if (m.state === 'finished') C().toast('Clearer copy ready. You are now hearing filtered sound.', 7000, { label: 'Use original', fn: () => { S().engine.setClearer(false); refresh(); } }); }
    refresh();
  });

  // ---------- saving a list to a file ----------
  function exportText() {
    const out = ['VIDEO ANALYSIS NOTES. Verify every entry against the recordings before relying on it.', `Case: ${S().project.name}`, `Saved: ${new Date().toLocaleString()}`,
      'Times are hh:mm:ss from the start of the earliest camera. "File" is the time within that camera’s own video.',
      'Cameras: ' + S().cams.map((c) => `${c.letter} = ${c.shortLabel} (${c.file.name})`).join('; ')];
    const loose = S().cams.filter(looseSync);
    if (loose.length) out.push(`Not firmly matched by sound, so times across cameras are approximate: ${loose.map((c) => c.letter).join(', ')}`);
    const ev = events();
    out.push('', '--- TIMED EVENTS (marked by the reviewer) ---');
    ev.forEach((e, i) => out.push(`${i + 1}. ${e.src === 'transcript' ? 'about ' + hms(e.T) : clock(e.T)}  ${e.label}${e.cam ? `  [Camera ${e.cam.letter}, file ${hms(e.local)}]` : ''}${i ? `  (${span(ev[i - 1], e)} after ${i})` : ''}`));
    if (ev.length > 1) { const { from, to } = measured(ev); out.push(`Between "${from.label}" and "${to.label}": ${span(from, to)}`); }
    if (!ev.length) out.push('None.');
    const ms = moments(), conf = ms.filter((m) => m.status === 'confirmed'), openCount = ms.filter((m) => m.status === 'open').length;
    out.push('', '--- KEY MOMENTS CONFIRMED BY THE REVIEWER (words from the machine transcript) ---');
    conf.forEach((m) => out.push(`${hms(m.t)}  ${catName(m.cat)} (${m.labels.join(', ')})  [Camera ${(cam(m.camId) || {}).letter}, file ${hms(m.local)}]  "${m.quote}"`));
    if (!conf.length) out.push('None.');
    if (openCount) out.push(`${openCount} suggested moment${openCount === 1 ? ' has' : 's have'} not been reviewed and ${openCount === 1 ? 'is' : 'are'} not listed.`);
    out.push('', '--- GAPS IN PICTURE OR SOUND (found by the app; the cause is not known) ---');
    const gl = gapList();
    gl.forEach((g) => { const t = gapText(g, true); out.push(`${hms(g.s)} to ${hms(g.e)}  Camera ${cam(g.camId).letter}: ${t.title}. ${gapOthers(g, true)}.${t.note ? ' ' + t.note : ''}`); });
    if (!F.checks) out.push('Sound was not checked, so silences are not listed.'); else if (!gl.length) out.push('None found.');
    return out.join('\n') + '\n';
  }

  async function saveText() {
    const r = await bcs.invoke('findings:export', `Analysis - ${S().project.name}.txt`, exportText());
    if (!r.ok) C().toast('The analysis could not be saved: ' + r.error, 8000); else if (r.data) C().toast('Analysis saved');
  }

  // ---------- the panel ----------
  const VIEWS = { gaps: ['Gaps', viewGaps], moments: ['Moments', viewMoments], timer: ['Timer', viewTimer], listening: ['Listening', viewListening] };
  function panel(p) {
    const s = S(), e = s.engine;
    // typing survives the panel being redrawn by playback or background work
    const was = document.activeElement, typing = was && p.contains(was) && ['an-label', 'an-rename'].includes(was.id) ? { id: was.id, v: was.value, a: was.selectionStart, b: was.selectionEnd } : null;
    p.innerHTML = `<div class="adv-head"><h2>${VIEWS[F.view][0]}</h2><button class="btn ghost" id="an-export" title="Saves the timer events, confirmed moments and gaps to one text file">Save analysis…</button></div>
      ${F.loadError ? `<p class="bad">The saved analysis for this case could not be read, so it is not shown and nothing will be overwritten: ${esc(F.loadError)}</p>` : ''}${VIEWS[F.view][1]()}`;
    const on = (sel, fn) => { const el = $(sel, p); if (el) el.onclick = fn; };
    const each = (sel, fn) => $$(sel, p).forEach((b) => { b.onclick = () => fn(b); });
    const go = (t, camId, play) => { e.seek(Math.max(0, t), { precise: true }); if (camId) C().selectCam(camId); if (play && !e.playing) e.play(); };

    on('#an-export', saveText);
    on('#an-totr', () => window.BCS.app.selectTab('transcript'));

    const gl = F.view === 'gaps' ? gapList() : [];
    // land just before the gap, on a camera that is recording there
    each('[data-gap]', (b) => { const g = gl[+b.dataset.gap]; go(g.type === 'sound' || g.type === 'early' ? g.s - 2 : g.s, ['late', 'between'].includes(g.type) ? g.others[0] : g.camId); });

    const ml = F.view === 'moments' ? shownMoments() : [];
    each('[data-show]', (b) => { F.show = b.dataset.show; F.cat = 'all'; C().renderPanel(); });
    each('[data-cat]', (b) => { F.cat = b.dataset.cat; C().renderPanel(); });
    each('[data-moment]', (b) => { const m = ml[+b.dataset.moment]; go(m.t - 2, m.camId, true); });
    each('[data-do]', (b) => decide(ml[+b.dataset.i], b.dataset.do));
    each('[data-time]', (b) => { const m = ml[+b.dataset.time]; addEvent(momentName(m), { camId: m.camId, local: m.local, t: m.t }, 'transcript'); });

    const mark = (label) => addEvent(label, anchor(e.T), 'video');
    const lab = $('#an-label', p);
    if (lab) { lab.oninput = () => { F.draft = lab.value; }; lab.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); mark(lab.value); } }; }
    on('#an-mark', () => mark(F.draft));
    each('[data-preset]', (b) => mark(b.dataset.preset));
    const pick = () => { if (!canEdit()) return; F.data.measure = { from: $('#an-from', p).value, to: $('#an-to', p).value }; save(); };
    ['#an-from', '#an-to'].forEach((q) => { const el = $(q, p); if (el) el.onchange = pick; });
    const byId = (id) => F.data.events.find((x) => x.id === id);
    // Undo only acts on the case the change was made in, and only once its saved analysis has been read
    const pid = s.project.id, undoable = (fn) => () => (S().project && S().project.id === pid && F.ready ? fn() : false);
    each('[data-event]', (b) => { const x = events().find((q) => q.id === b.dataset.event); go(x.T, x.cam && x.camId); });
    each('[data-rename]', (b) => { if (!canEdit()) return; F.editing = b.dataset.rename; C().renderPanel(); setTimeout(() => { const el = $('#an-rename'); if (el) { el.focus(); el.select(); } }, 150); });
    const rn = $('#an-rename', p);
    if (rn) {
      const id = F.editing;
      const done = (keep) => { if (F.editing !== id) return; F.editing = null; const x = byId(id), v = rn.value.trim(); if (keep && x && v && v !== x.label) { x.label = v; save(); } else refresh(); };
      rn.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); done(true); } else if (ev.key === 'Escape') { ev.preventDefault(); done(false); } };
      rn.onblur = () => { if (rn.isConnected) done(true); };
    }
    each('[data-set]', (b) => {
      if (!canEdit()) return;
      const x = byId(b.dataset.set), old = { ...x };
      Object.assign(x, anchor(e.T), { src: 'video' }); save();
      const u = window.BCS.undo.add('Move Timer Event', undoable(() => { const y = byId(old.id); if (y) { Object.assign(y, old, { label: y.label }); save(); } }));
      C().toast(`Moved “${x.label}” to ${tm(e.T)}`, 7000, { label: 'Undo', fn: () => window.BCS.undo.run(u) });
    });
    each('[data-del]', (b) => {
      if (!canEdit()) return;
      const x = byId(b.dataset.del);
      F.data.events = F.data.events.filter((q) => q !== x); save();
      const u = window.BCS.undo.add('Delete Timer Event', undoable(() => { if (!byId(x.id)) { F.data.events.push(x); save(); } }));
      C().toast(`Deleted “${x.label}”`, 8000, { label: 'Undo', fn: () => window.BCS.undo.run(u) });
    });

    each('[data-hear]', (b) => { e.setClearer(b.dataset.hear === '1'); refresh(); });
    each('[data-make]', (b) => make(b.dataset.make === 'all' ? s.cams : [cam(e.activeId)]));
    on('#an-stop', () => bcs.invoke('listening:cancel'));
    on('#an-remove', async () => {
      e.setClearer(false); setUrls({}); // let go of the files before deleting them
      const r = await bcs.invoke('listening:remove', s.project.id);
      const l = await bcs.invoke('listening:status', s.project.id); if (l.ok) setUrls(l.data);
      C().toast(r.ok ? 'Clearer copies removed' : 'Some copies could not be removed: ' + r.error); refresh();
    });

    if (typing) { const el = document.getElementById(typing.id); if (el) { el.value = typing.v; el.focus(); el.setSelectionRange(typing.a, typing.b); } }
  }

  function render(p) { const y = p.scrollTop; F.view = S().tab; panel(p); p.scrollTop = y; }
  function linesChanged() { if (C() && S().project && S().tab === 'moments') refresh(); }

  window.BCS.findings = { open, render, linesChanged, F, gapList, moments, events, exportText, saveText, addNow: () => addEvent(F.draft, anchor(S().engine.T), 'video'), addEvent, make };
})();
