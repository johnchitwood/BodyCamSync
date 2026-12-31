'use strict';
// Find tab: people and objects seen in the video, and the boxes drawn over the picture.
//
//  * Boxes are an on-screen layer only. Nothing is drawn into a video and no original is written to.
//  * A name appears on a face only after a reviewer gave it one. Every other look-alike is shown as a possible match,
//    with a dashed box and a question mark, until the reviewer says yes or no. Matching is limited to this case's video.
//  * Decisions are kept with the rest of the reviewer's work (review.json) and use the same people as the transcript.
(function () {
  const bcs = window.bcs;
  const C = () => window.BCS.ctx;
  const TX = () => window.BCS.transcript;
  const M = window.BCS.facematch;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  const howLong = (d) => (d < 1 ? 'under a second' : d < 59.5 ? plural(Math.round(d), 'second') : C().tm(Math.round(d)));
  const GREY = '#c9ced6';
  const PAGE = 60;

  const fresh = () => ({ project: null, status: null, results: {}, running: false, overall: 0, active: {}, startedAt: 0, errors: [], model: null, modelError: '', open: null, more: {}, draft: '', small: false, sorted: null, seen: [] });
  let V = fresh();

  // ---------- the reviewer's decisions ----------
  // refs remembers where each decided face was, so decisions survive looking through the video again.
  function book() {
    const r = TX().TR.review;
    if (!r.faces) r.faces = { yes: {}, no: {}, refs: {}, level: 'normal' };
    return r.faces;
  }
  const person = (id) => TX().TR.review.people.find((p) => p.id === id) || null;
  const nameOf = (id) => { const p = person(id); return p ? p.name || p.label || 'Unnamed' : 'Unnamed'; };

  function remember(s) {
    const b = s.f.b, i = Math.floor(b.length / 12) * 6;
    book().refs[s.key] = { slot: s.slot, t: b[i] / s.fps, b: b.slice(i + 1, i + 5) };
  }
  // Apply a change to several faces at once, note it in the history, and offer to undo it.
  function decide(list, change, note) {
    const F = book(), id = V.project;
    const before = list.map((s) => [s.key, F.yes[s.key], F.no[s.key] && [...F.no[s.key]]]);
    for (const s of list) { remember(s); change(F, s.key); if (F.no[s.key] && !F.no[s.key].length) delete F.no[s.key]; }
    const log = list.map((s) => ({ at: Date.now(), kind: 'face', key: '', t: Math.round(s.t0 * 10) / 10, cam: s.cam_.shortLabel, from: '', to: note }));
    TX().TR.review.log.push(...log);
    changed();
    const u = window.BCS.undo.add('Face Decision', () => {
      if (V.project !== id) { C().toast('Another case is open now, so that change was kept.'); return false; }
      const G = book();
      for (const [k, yes, no] of before) { if (yes) G.yes[k] = yes; else delete G.yes[k]; if (no) G.no[k] = no; else delete G.no[k]; }
      const review = TX().TR.review; review.log = review.log.filter((e) => !log.includes(e));
      changed();
    });
    C().toast(note, 7000, { label: 'Undo', fn: () => window.BCS.undo.run(u) });
  }
  const confirm = (list, pid) => decide(list, (F, k) => { F.yes[k] = pid; F.no[k] = (F.no[k] || []).filter((x) => x !== pid); }, `Confirmed as ${nameOf(pid)}${list.length > 1 ? ` in ${list.length} places` : ''}`);
  const reject = (list, pid) => decide(list, (F, k) => { delete F.yes[k]; F.no[k] = [...new Set([...(F.no[k] || []), pid])]; }, `Marked as not ${nameOf(pid)}`);
  const unname = (list, pid) => decide(list, (F, k) => { delete F.yes[k]; }, `Took the name ${nameOf(pid)} off ${plural(list.length, 'face')}`);

  function changed() { TX().persist(); V.sorted = null; marks(); render(); draw(true); }

  // After the video is looked through again every face has a new key. Find each decided face by where it was.
  function carryOver() {
    const F = TX().TR.review.faces; if (!F) return;
    const all = new Map(sightings().map((s) => [s.key, s]));
    const area = (a, b) => { const x = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]), y = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]); if (x <= 0 || y <= 0) return 0; return (x * y) / (a[2] * a[3] + b[2] * b[3] - x * y); };
    let moved = 0, lost = 0;
    for (const [key, ref] of Object.entries(F.refs)) {
      if (all.has(key) || !V.results[ref.slot] || !(F.yes[key] || F.no[key])) continue;
      let best = null, score = 0.3;
      for (const s of all.values()) if (s.slot === ref.slot) { const at = M.boxAt(s.f.b, ref.t * s.fps); const v = at ? area(at, ref.b) : 0; if (v > score) { score = v; best = s; } }
      if (!best) { if (F.yes[key]) lost++; continue; }
      if (F.yes[key] && !F.yes[best.key]) F.yes[best.key] = F.yes[key];
      if (F.no[key]) F.no[best.key] = [...new Set([...(F.no[best.key] || []), ...F.no[key]])];
      remember(best); delete F.yes[key]; delete F.no[key]; delete F.refs[key]; moved++;
    }
    V.lost = lost;
    if (moved) TX().persist();
  }

  // ---------- what was seen ----------
  const slotOf = (cam) => `${cam.id}_${cam.angle}`;
  function sightings() {
    const out = [];
    for (const cam of C().S.cams) {
      const slot = slotOf(cam), r = V.results[slot]; if (!r) continue;
      for (const f of r.faces) out.push({ key: `${slot}:${r.at}:${f.id}`, slot, cam: cam.id, cam_: cam, fps: r.fps, f, e: f.e, q: f.q, mixed: f.mixed, t0: cam.start + f.t0, t1: cam.start + f.t1, thumb: f.thumb ? r.thumbs + f.thumb : '' });
    }
    return out;
  }
  function sorted() {
    if (V.sorted) return V.sorted;
    const F = TX().TR.review.faces || { yes: {}, no: {} };
    const yes = {}; for (const [k, id] of Object.entries(F.yes)) if (person(id)) yes[k] = id; // people can be deleted in the transcript
    const list = sightings(), r = M.sort(list, { yes, no: F.no }, F.level);
    const label = new Map(); // key -> { id, sure }
    for (const [id, p] of r.people) { p.confirmed.forEach((s) => label.set(s.key, { id, sure: true })); p.possible.forEach((x) => label.set(x.s.key, { id, sure: false, score: x.score })); }
    // A body carries the name of its face, unless faces of two different people were tied to it
    // or the reviewer said one of its faces is not that person.
    const bodies = new Map();
    for (const s of list) { const l = label.get(s.key); if (!l || s.f.body == null) continue; const k = `${s.slot}:${s.f.body}`; const was = bodies.get(k); bodies.set(k, was && was.id !== l.id ? { id: null } : was || { id: l.id }); }
    for (const s of list) { const b = bodies.get(`${s.slot}:${s.f.body}`); if (b && (F.no[s.key] || []).includes(b.id)) b.off = true; }
    V.sorted = { ...r, list, label, bodies, byKey: new Map(list.map((s) => [s.key, s])) };
    return V.sorted;
  }
  function objects(cls) {
    const out = [];
    for (const cam of C().S.cams) {
      const slot = slotOf(cam), r = V.results[slot]; if (!r) continue;
      for (const o of r.objects) if (!cls || o.cls === cls) out.push({ key: `${slot}:o${o.id}`, slot, cam: cam.id, cam_: cam, f: o, t0: cam.start + o.t0, t1: cam.start + o.t1, thumb: o.thumb ? r.thumbs + o.thumb : '' });
    }
    return out.sort((a, b) => a.t0 - b.t0);
  }

  // What is selected in the panel: { person: id } | { face: key of the group's clearest face } | { cls: 'car' }
  function selected() {
    const o = V.open; if (!o) return [];
    if (o.cls) return objects(o.cls).map((s) => ({ s, sure: true, color: '#000' }));
    const r = sorted();
    if (o.person) { const p = r.people.get(o.person); const color = (person(o.person) || {}).color || GREY; return p ? [...p.confirmed.map((s) => ({ s, sure: true, color })), ...p.possible.map((x) => ({ s: x.s, sure: false, color, score: x.score }))] : []; }
    const g = r.groups.find((x) => x.items.some((s) => s.key === o.face));
    return g ? g.items.map((s) => ({ s, sure: true, color: GREY })) : [];
  }
  function marks() {
    const S = C().S;
    if (S.timeline) S.timeline.setSpans(S.tab === 'find' || V.show === 'selected' ? selected().map(({ s, sure, color }) => ({ cam: s.cam, t0: s.t0, t1: s.t1, color, faint: !sure })) : []);
  }
  function jump(s) {
    const S = C().S, cam = S.cams.find((c) => c.id === s.cam); if (!cam) return;
    S.engine.seek(Math.max(cam.start, s.t0), { precise: true });
    if (S.engine.activeId !== cam.id) C().selectCam(cam.id);
    if (S.engine.playing === false) draw(true);
  }
  function hop(dir) { // to the next or previous time the selected person or thing appears
    const T = C().S.engine.T, list = selected().map((x) => x.s).sort((a, b) => a.t0 - b.t0);
    const s = dir > 0 ? list.find((x) => x.t0 > T + 0.05) : list.reverse().find((x) => x.t0 < T - 0.5);
    if (s) jump(s); else C().toast(dir > 0 ? 'No later appearance' : 'No earlier appearance');
  }

  // ---------- loading and running ----------
  function reset() { const show = C().S.vision; V = fresh(); V.show = show || 'selected'; for (const c of C().S.cams) c._vz = null; }
  async function load() {
    const S = C().S, id = S.project && S.project.id; if (!id) return;
    const [status, results] = [await bcs.invoke('vision:status'), await bcs.invoke('vision:get', id)];
    if (!S.project || S.project.id !== id) return;
    V.project = id; V.status = status; V.results = results; V.sorted = null; V.open = V.open || null;
    carryOver(); marks(); render(); draw(true);
  }
  const waiting = () => C().S.cams.filter((c) => c.file.width && !V.results[slotOf(c)]);
  function start(cams) {
    if (!cams.length) return;
    V.running = true; V.overall = 0; V.active = {}; V.errors = []; V.startedAt = Date.now();
    bcs.invoke('vision:start', C().S.project.id, cams.map(slotOf)); render();
  }
  bcs.on('vision:model', (m) => {
    if (m.state === 'downloading') { const first = !V.model; V.model = m; if (first) render(); else tick(); return; }
    V.model = null; V.modelError = m.state === 'error' ? m.error : '';
    bcs.invoke('vision:status').then((s) => { V.status = s; if (s.ready) start(waiting()); else render(); });
  });
  bcs.on('vision:progress', (m) => {
    if (m.projectId !== V.project) return;
    V.overall = m.overall;
    if (m.state === 'running') { const first = !V.active[m.slot]; V.active[m.slot] = m; V.gpu = m.gpu; if (first) render(); else tick(); return; }
    if (m.slot) delete V.active[m.slot];
    if (m.state === 'error') V.errors.push(m);
    if (m.state === 'finished' || m.state === 'cancelled') V.running = false;
    load();
  });
  function progressText() {
    if (V.model) return `${Math.round(V.model.pct * 100)}%`;
    const sec = (Date.now() - V.startedAt) / 1000, left = V.overall > 0.01 && sec > 8 ? (sec / V.overall) * (1 - V.overall) : null;
    return `${Math.floor(V.overall * 100)}%${left == null ? '' : left < 90 ? ', about a minute left' : `, about ${Math.round(left / 60)} min left`}`;
  }
  function tick() { // progress only, so a name being typed is left alone
    const bar = $('#vz-bar'), txt = $('#vz-pct');
    if (bar) bar.style.width = Math.round((V.model ? V.model.pct : V.overall) * 100) + '%';
    if (txt) txt.textContent = progressText();
  }

  // ---------- panel ----------
  const render = () => { if (C().S.tab === 'find') C().renderPanel(); };
  const thumb = (s, cls = '') => (s.thumb ? `<img class="vz-pic ${cls}" src="${esc(s.thumb)}" alt="">` : `<span class="vz-pic ${cls}"></span>`);

  function statusCard() {
    const st = V.status; if (!st) return '';
    const todo = waiting(), S = C().S;
    if (V.model) return `<div class="card"><h4>Downloading…</h4><div class="progress"><div id="vz-bar" style="width:${Math.round(V.model.pct * 100)}%"></div></div><div class="hint" id="vz-pct" style="margin-top:8px">${progressText()}</div></div>`;
    if (V.running) {
      const names = Object.values(V.active).map((a) => { const c = S.cams.find((x) => x.id === a.groupId); return c ? c.shortLabel : ''; }).join(', ');
      return `<div class="card"><h4>Looking through the video…</h4><div class="progress"><div id="vz-bar" style="width:${Math.round(V.overall * 100)}%"></div></div>
        <div class="row" style="margin-top:10px"><span class="hint"><span id="vz-pct">${progressText()}</span>${names ? `, ${esc(names)}, on the ${V.gpu ? 'graphics card' : 'processor'}` : ', starting'}</span><button class="btn small" id="vz-stop">Stop</button></div>
        <p class="hint" style="margin:8px 0 0">You can keep working. Each camera’s results appear when it finishes.</p></div>`;
    }
    const errs = V.errors.map((e) => { const c = S.cams.find((x) => x.id === e.groupId); return `<p class="bad">${esc(c ? c.shortLabel : '')}: ${esc(e.error)}</p>`; }).join('');
    if (!todo.length) {
      const light = S.cams.some((c) => (V.results[slotOf(c)] || {}).device === 'cpu');
      return errs || (light && st.gpu) ? `<div class="card">${errs}${light && st.gpu ? '<div class="row"><span class="hint">Some cameras were done on the processor with the lighter object model.</span><button class="btn small" id="vz-again">Look again</button></div>' : ''}</div>` : '';
    }
    const mins = Math.round(todo.reduce((a, c) => a + c.file.duration, 0) / 60), some = todo.length < S.cams.length;
    return `<div class="card"><h4>${some ? `Look through ${plural(todo.length, 'more camera')}` : 'Find people and objects'}</h4>
      <p class="hint">Looks through ${mins < 1 ? 'less than a minute' : `about ${plural(mins, 'minute')}`} of video for faces, people, vehicles and everyday objects, and follows each one from picture to picture. Runs on this computer; no video or face leaves it.${st.ready ? '' : ` Needs a one-time ${st.downloadMB} MB download.`}${st.gpu ? '' : ' The graphics card isn’t available for this, so it will run on the processor and take much longer.' + (st.gpuError ? ` (${esc(st.gpuError)})` : '')}</p>
      <button class="btn small primary" id="vz-go">${st.ready ? 'Look through the video' : 'Download and start'}</button>
      ${V.modelError ? `<p class="bad">${esc(V.modelError)}</p>` : ''}${errs}</div>`;
  }

  function sightRow(s, act, extra = '') {
    return `<div class="vz-row" data-key="${esc(s.key)}"><button class="vz-go" data-act="jump" title="Go to this moment">${thumb(s)}<span class="vz-when"><b>${C().tm(s.t0)}</b>&ensp;${esc(s.cam_.shortLabel)}<em>In view for ${howLong(s.t1 - s.t0)}${extra}</em></span></button><span class="vz-acts">${act}</span></div>`;
  }
  const hopBar = '<span class="hops"><button data-act="prev" title="Previous appearance">Previous</button><button data-act="next" title="Next appearance">Next</button></span>';

  function personHtml(id, p) {
    const o = V.open && V.open.person === id, face = [...p.confirmed].sort((a, b) => b.q - a.q)[0];
    let h = `<div class="vz-person ${o ? 'open' : ''}" data-pid="${esc(id)}"><div class="vz-top"><button class="vz-head" data-act="person" aria-expanded="${!!o}">${thumb(face)}<span><b>${esc(nameOf(id))}</b><em>${p.confirmed.length} confirmed${p.possible.length ? `, ${p.possible.length} to check` : ''}</em></span></button>${o ? `${hopBar}<button class="btn ghost" style="font-weight:400" data-act="unname">Remove name</button>` : ''}</div>`;
    if (o) {
      h += '<div class="vz-body">';
      if (p.possible.length) h += `<div class="row vz-sub"><b>Is this ${esc(nameOf(id))}?</b>${p.possible.length > 1 ? `<button class="linkbtn" data-act="yesall">Yes to all ${p.possible.length}</button>` : ''}</div>${p.possible.slice(0, V.more.p || PAGE).map(({ s, score }) => sightRow(s, '<button class="btn small primary" data-act="yes">Yes</button><button class="btn small" data-act="no">No</button>', `, similarity ${score.toFixed(2)}`)).join('')}${more('p', p.possible.length)}`;
      h += `<div class="vz-sub"><b>Confirmed</b></div>${p.confirmed.slice(0, V.more.c || PAGE).map((s) => sightRow(s, '<button class="btn ghost" data-act="no" title="This is someone else">Not them</button>')).join('')}${more('c', p.confirmed.length)}</div>`;
    }
    return h + '</div>';
  }
  const more = (k, n) => (n > (V.more[k] || PAGE) ? `<button class="linkbtn vz-more" data-more="${k}">Show more (${n - (V.more[k] || PAGE)} left)</button>` : '');

  function facesHtml(groups) {
    const clear = groups.filter((g) => g.sum), small = groups.length - clear.length;
    const list = V.small ? groups : clear;
    let h = '';
    if (list.length) {
      const o = V.open && V.open.face ? list.find((g) => g.items.some((s) => s.key === V.open.face)) : null;
      if (o) h += `<div class="vz-name" data-key="${esc(o.best.key)}"><div class="row">${thumb(o.best, 'big')}<span class="grow"><b>Who is this?</b><form id="vz-form"><input id="vz-input" list="vz-people" placeholder="Name" autocomplete="off" value="${esc(V.draft)}"><datalist id="vz-people">${TX().TR.review.people.map((p) => `<option value="${esc(p.name)}">`).join('')}</datalist><button class="btn small primary">Save</button></form></span></div>
        <p class="hint">${o.items.length > 1 ? 'Naming confirms this picture. The look-alikes below are then yours to check one by one.' : 'The app will then look for this face on every camera.'}</p>
        <div class="row">${hopBar}<button class="btn ghost" data-act="close">Close</button></div>${o.items.slice(0, V.more.f || PAGE).map((s) => sightRow(s, '')).join('')}${more('f', o.items.length)}</div>`;
      h += `<div class="vz-grid">${list.slice(0, V.more.g || PAGE).map((g) => `<button data-act="face" data-key="${esc(g.best.key)}" class="${o === g ? 'on' : ''}" title="Seen ${plural(g.items.length, 'time')}, first at ${C().tm(g.items[0].t0)}">${thumb(g.best)}<span>${g.items.length > 1 ? g.items.length + ' times' : C().tm(g.items[0].t0)}</span></button>`).join('')}</div>${more('g', list.length)}`;
    } else h += '<p class="hint">No clear faces left to name.</p>';
    if (small) h += `<button class="linkbtn vz-more" id="vz-small">${V.small ? 'Hide' : 'Show'} ${plural(small, 'face')} too small, blurred or mixed to compare</button>`;
    return h;
  }

  function panel(p) {
    const done = Object.keys(V.results).length && C().S.cams.some((c) => V.results[slotOf(c)]);
    let h = '<div class="vz">';
    if (!done) h += statusCard();
    else {
      const r = sorted(), F = TX().TR.review.faces || {}, counts = {};
      for (const o of objects()) counts[o.f.cls] = (counts[o.f.cls] || 0) + 1;
      h += `<div class="bar-row vz-show"><span class="grow">Boxes on the video</span><span class="mini-seg" id="vz-show">${[['off', 'Off'], ['selected', 'Selected'], ['faces', 'Faces'], ['all', 'All']].map(([v, t]) => `<button data-v="${v}" class="${V.show === v ? 'on' : ''}">${t}</button>`).join('')}</span></div>`;
      h += statusCard();
      if (V.lost) h += `<p class="bad">${plural(V.lost, 'confirmed face')} from an earlier look could not be found again. The decision is still saved.</p>`;
      h += '<div class="section-label group-title">People you named</div>';
      const named = [...r.people].sort((a, b) => nameOf(a[0]).localeCompare(nameOf(b[0])));
      h += named.length ? named.map(([id, x]) => personHtml(id, x)).join('') + `<div class="row vz-level"><span class="hint">How alike a face must be to suggest it</span><span class="mini-seg" id="vz-level">${[['loose', 'Loose'], ['normal', 'Normal'], ['strict', 'Strict']].map(([v, t]) => `<button data-v="${v}" class="${(F.level || 'normal') === v ? 'on' : ''}">${t}</button>`).join('')}</span></div>`
        : '<p class="hint">Pick a face below, or click one in the video, and give it a name. The app then looks for that person on every camera and asks you about each match.</p>';
      h += `<div class="rule"></div><div class="section-label group-title">Faces without a name</div>${facesHtml(r.groups)}`;
      h += `<div class="section-label group-title">Objects</div><div class="vz-chips">${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([c, n]) => `<button data-act="cls" data-cls="${esc(c)}" class="${V.open && V.open.cls === c ? 'on' : ''}">${esc(c)} <em>${n}</em></button>`).join('') || '<span class="hint">None found.</span>'}</div>`;
      if (V.open && V.open.cls) { const list = objects(V.open.cls); h += `<div class="row vz-sub">${hopBar}<span class="hint">${plural(list.length, 'appearance')}</span></div>${list.slice(0, V.more.o || PAGE).map((s) => sightRow(s, '', `, score ${(s.f.score / 100).toFixed(2)}`)).join('')}${more('o', list.length)}`; }
      h += `<div class="vz-end"></div><p class="vz-note"><b>These are leads, not identifications.</b> Look-alikes, bad light and turned heads cause wrong and missed matches, and object names can be wrong. The object finder has no category for firearms, Tasers, badges, drugs or paperwork, so “not listed” never means “not there”. Check the original video before relying on anything here.</p>`;
    }
    p.innerHTML = h + '</div>';
    wire(p);
  }

  function wire(p) {
    const on = (id, fn) => { const b = $(id, p); if (b) b.onclick = fn; };
    on('#vz-go', () => { V.modelError = ''; if (V.status.ready) start(waiting()); else { V.model = { state: 'downloading', pct: 0 }; bcs.invoke('vision:downloadModels'); render(); } });
    on('#vz-stop', () => bcs.invoke('vision:cancel'));
    on('#vz-again', () => start(C().S.cams.filter((c) => (V.results[slotOf(c)] || {}).device === 'cpu')));
    on('#vz-small', () => { V.small = !V.small; render(); });
    $$('#vz-show button', p).forEach((b) => { b.onclick = () => { V.show = C().S.vision = b.dataset.v; C().savePrefs(); marks(); render(); draw(true); }; });
    $$('#vz-level button', p).forEach((b) => { b.onclick = () => { book().level = b.dataset.v; changed(); }; });
    $$('[data-more]', p).forEach((b) => { b.onclick = () => { V.more[b.dataset.more] = (V.more[b.dataset.more] || PAGE) + PAGE * 2; render(); }; });
    const form = $('#vz-form', p);
    if (form) {
      const inp = $('#vz-input', form);
      inp.oninput = () => { V.draft = inp.value; };
      inp.onkeydown = (e) => e.stopPropagation();
      form.onsubmit = (e) => {
        e.preventDefault();
        const name = inp.value.trim(), s = sorted().byKey.get(form.closest('.vz-name').dataset.key); if (!name || !s) return;
        const who = TX().personNamed(name);
        V.draft = ''; V.open = { person: who.id }; V.more = {};
        confirm([s], who.id);
      };
      if (V.focus) { V.focus = false; inp.focus(); }
    }
    const root = $('.vz', p);
    root.onclick = (e) => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const act = b.dataset.act, box = b.closest('[data-pid]'), pid = box && box.dataset.pid, row = b.closest('.vz-row');
      const s = row && (sorted().byKey.get(row.dataset.key) || objects().find((x) => x.key === row.dataset.key));
      if (act === 'jump') jump(s);
      else if (act === 'prev' || act === 'next') hop(act === 'next' ? 1 : -1);
      else if (act === 'yes') confirm([s], pid);
      else if (act === 'no') reject([s], pid);
      else if (act === 'yesall') confirm(sorted().people.get(pid).possible.map((x) => x.s), pid);
      else if (act === 'unname') { V.open = null; unname(sorted().people.get(pid).confirmed, pid); }
      else if (act === 'close') open(null);
      else if (act === 'person') open(V.open && V.open.person === pid ? null : { person: pid });
      else if (act === 'face') open({ face: b.dataset.key }, true);
      else if (act === 'cls') open(V.open && V.open.cls === b.dataset.cls ? null : { cls: b.dataset.cls });
    };
  }
  function open(what, focus) { V.open = what; V.more = { g: V.more.g }; V.draft = ''; V.focus = !!focus; marks(); render(); draw(true); }

  // ---------- boxes over the picture ----------
  function boxesFor(cam, T) {
    const slot = slotOf(cam), r = V.results[slot], out = [];
    if (!r || V.show === 'off') return out;
    const l = T - cam.start, k = l * r.fps, o = V.open || {}, S = sorted();
    const near = (t) => l >= t.t0 - 0.2 && l <= t.t1 + 0.2;
    const pickGroup = V.show === 'selected' && o.face ? S.groups.find((g) => g.items.some((s) => s.key === o.face)) : null;
    const shownBodies = new Set();
    for (const f of r.faces) {
      if (!near(f)) continue;
      const at = M.boxAt(f.b, k); if (!at) continue;
      if (f.body != null) shownBodies.add(f.body);
      const key = `${slot}:${r.at}:${f.id}`, who = S.label.get(key);
      if (V.show === 'selected' && !(who && who.id === o.person) && !(pickGroup && pickGroup.items.some((s) => s.key === key))) continue;
      out.push({ key, at, face: true, color: who ? (person(who.id) || {}).color : GREY, text: who ? nameOf(who.id) + (who.sure ? '' : '?') : '', dashed: !!who && !who.sure });
    }
    for (const t of r.objects) {
      if (!near(t)) continue;
      // While the face can't be seen, the name stays with the body the face belonged to. Always shown as unsure.
      const who = t.cls === 'person' && !shownBodies.has(t.id) ? S.bodies.get(`${slot}:${t.id}`) : null, named = who && !who.off && who.id;
      if (!(V.show === 'all' || (V.show === 'faces' && named) || (V.show === 'selected' && ((named && who.id === o.person) || o.cls === t.cls)))) continue;
      const at = M.boxAt(t.b, k); if (!at) continue;
      out.push({ key: `${slot}:o${t.id}`, at, text: named ? `${nameOf(who.id)}? (face not visible)` : t.cls, dashed: !!named });
    }
    return out;
  }
  function draw(force) {
    const S = C() && C().S; if (!S || !S.project || V.project !== S.project.id) return;
    const T = S.engine.T;
    for (const cam of S.cams) {
      if (!cam.tile) continue;
      const live = cam.visible && S.engine.covers(cam, T);
      const boxes = live ? boxesFor(cam, T) : [];
      let z = cam._vz;
      if (!z || !z.el.isConnected) {
        if (!boxes.length) continue;
        const el = document.createElement('div'); el.className = 'vz-layer'; cam.tile.querySelector('.tile-view').append(el);
        z = cam._vz = { el, items: new Map() };
      }
      if (!boxes.length && !z.items.size && !force) continue;
      const v = cam.video, vw = v.videoWidth || cam.file.width, vh = v.videoHeight || cam.file.height;
      const W = z.el.clientWidth, H = z.el.clientHeight, s = Math.min(W / vw, H / vh), w = vw * s, h = vh * s, x0 = (W - w) / 2, y0 = (H - h) / 2;
      const keep = new Set();
      for (const b of boxes) {
        keep.add(b.key);
        let d = z.items.get(b.key);
        if (!d) { d = document.createElement(b.face ? 'button' : 'div'); d.append(document.createElement('span')); d.dataset.key = b.key; if (b.face) d.title = 'Click to see or name this person'; z.items.set(b.key, d); z.el.append(d); }
        d.className = `vz-box${b.face ? ' face' : ''}${b.dashed ? ' maybe' : ''}`;
        d.style.cssText = `left:${x0 + (b.at[0] / 1000) * w}px;top:${y0 + (b.at[1] / 1000) * h}px;width:${(b.at[2] / 1000) * w}px;height:${(b.at[3] / 1000) * h}px`;
        if (d.firstChild.textContent !== b.text) d.firstChild.textContent = b.text;
      }
      for (const [k, d] of z.items) if (!keep.has(k)) { d.remove(); z.items.delete(k); }
    }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.vz-box.face'); if (!b) return;
    e.stopPropagation(); e.preventDefault();
    const S = C().S, s = sorted().byKey.get(b.dataset.key), who = sorted().label.get(b.dataset.key); if (!s) return;
    if (S.engine.playing) S.engine.pause();
    if (!s.f.e || s.f.mixed) V.small = true;
    if (S.engine.activeId !== s.cam) C().selectCam(s.cam);
    window.BCS.app.selectTab('find');
    open(who ? { person: who.id } : { face: s.key }, !who);
  }, true);
  document.addEventListener('dblclick', (e) => { if (e.target.closest && e.target.closest('.vz-box.face')) e.stopPropagation(); }, true);

  window.BCS.vision = { load, reset, panel, draw, marks, _state: () => V, _sorted: sorted };
})();
