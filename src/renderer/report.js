'use strict';
// Report tab: each statement in a police report beside the video moments that may bear on it.
//
// The app only suggests moments. Whether the video supports or contradicts a statement, or does not show it, is
// always the reviewer's mark; nothing is marked automatically. Reports, marks and notes are saved in the app's own
// case folder (reports.json) and never leave this computer.
(function () {
  const bcs = window.bcs;
  const C = () => window.BCS.ctx;
  const M = () => window.BCS.reportMatch;
  const TR = () => window.BCS.transcript.TR;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const MARKS = [['supported', 'Supported', 'The video backs this statement up'], ['contradicted', 'Contradicted', 'The video shows or says something different'], ['notshown', 'Not shown', 'The video neither backs this up nor contradicts it']];
  const FILTERS = [['all', 'All'], ['open', 'Not marked'], ...MARKS.map(([k, t]) => [k, t])];

  const empty = () => ({ version: 1, active: null, reports: [], marks: {} });
  const R = { caseId: null, data: empty(), loaded: false, filter: 'all', q: '', entries: false, open: new Set(), adding: false, pasting: false, draft: { name: '', text: '' }, busy: false, confirmRemove: false, error: '' };
  let index = null, indexFor = null, cache = new Map();
  let noteTimer = 0;
  let waiting = [], waitTimer = 0, drawUntil = 0;

  // ---------- saving ----------
  // The case id is fixed when the change is made, so a late save can never land in another case.
  function persist() {
    clearTimeout(noteTimer); noteTimer = 0;
    if (!R.loaded) return;
    bcs.invoke('report:save', R.caseId, R.data).catch((e) => C().toast('Your last mark or note was not saved: ' + (e && e.message || e), 10000));
  }
  const flush = async () => { if (noteTimer) { clearTimeout(noteTimer); noteTimer = 0; await bcs.invoke('report:save', R.caseId, R.data); } };
  const persistSoon = () => { clearTimeout(noteTimer); noteTimer = setTimeout(persist, 400); };

  function reset() {
    if (noteTimer) persist();
    clearTimeout(waitTimer); waiting = [];
    Object.assign(R, { caseId: null, data: empty(), loaded: false, filter: 'all', q: '', entries: false, open: new Set(), adding: false, pasting: false, draft: { name: '', text: '' }, busy: false, confirmRemove: false, error: '' });
    index = null; indexFor = null; cache = new Map();
  }
  async function load() {
    const S = C().S; if (!S.project) return;
    const id = S.project.id;
    const r = await bcs.invoke('report:get', id);
    if (!S.project || S.project.id !== id) return;
    R.caseId = id; R.data = r.data; R.loaded = true;
    if (r.problem) C().toast(r.problem, 15000);
  }

  // ---------- data ----------
  const report = () => R.data.reports.find((r) => r.id === R.data.active) || R.data.reports[0] || null;
  const markOf = (rep, s) => (R.data.marks[rep.id] || {})[s.id] || {};
  function change(rep, s, fn, soon) {
    const all = R.data.marks[rep.id] = R.data.marks[rep.id] || {};
    const m = { moments: [], ...all[s.id] };
    fn(m);
    m.at = Date.now();
    if (!m.status && !m.note && !m.moments.length) delete all[s.id]; else all[s.id] = m;
    if (soon) persistSoon(); else persist();
  }
  const camOf = (id) => C().S.cams.find((c) => c.id === id);
  // Moments are kept in the camera's own time, so they stay right if the sync is adjusted later.
  const timeOf = (m) => { const c = camOf(m.camId); return c ? c.start + m.local : null; };

  function ensureIndex() {
    const lines = TR().lines;
    if (indexFor === lines) return;
    indexFor = lines; cache = new Map();
    index = M().createIndex(lines.filter((l) => !l.deleted).map((l) => ({ t: l.cam.start + l.local, text: l.text, ref: l })));
  }
  function suggestions(rep, s) {
    ensureIndex();
    const k = rep.id + s.id;
    if (!cache.has(k)) cache.set(k, index.suggest(s.text));
    return cache.get(k);
  }
  // What is said right after a line, on any camera: the answer often matters more than the question.
  function nextText(l) {
    const t = l.cam.start + l.local, all = TR().lines, i = all.indexOf(l);
    const n = i < 0 ? null : all.slice(i + 1).find((x) => !x.deleted);
    return n && n.cam.start + n.local - (t + l.len) <= 8 ? n.text : '';
  }
  const thenHtml = (t) => (t ? ` <span class="rp-then">Then: ${esc(t)}</span>` : '');
  const speakerOf = (l) => (l.person ? (l.person.name || `${l.person.label || 'Speaker'}, unconfirmed`) : '');

  // ---------- drawing ----------
  function visible(rep) {
    const q = R.q.trim().toLowerCase();
    return rep.statements.filter((s) => {
      const m = markOf(rep, s);
      if (s.kind === 'entry' && !R.entries && !m.status && !m.note && !(m.moments || []).length) return false;
      if (R.filter === 'open' && m.status) return false;
      if (!['all', 'open'].includes(R.filter) && m.status !== R.filter) return false;
      return !q || s.text.toLowerCase().includes(q) || (m.note || '').toLowerCase().includes(q);
    });
  }
  function counts(rep) {
    const c = { all: 0, open: 0, supported: 0, contradicted: 0, notshown: 0 };
    for (const s of rep.statements) {
      const m = markOf(rep, s);
      if (s.kind === 'entry' && !R.entries && !m.status) continue;
      c.all++; c[m.status || 'open']++;
    }
    return c;
  }

  function momentHtml(camId, t, who, text, extra) {
    const c = camOf(camId);
    return `<button class="rp-go" data-act="go" title="Play from here"><u>${t == null ? 'Camera not in this case' : C().tm(Math.max(0, t))}</u>${who ? `<b>${esc(who)}</b>` : ''}${c ? `<span>${esc(c.shortLabel)}</span>` : ''}</button>
      ${text ? `<div class="rp-quote">${text}</div>` : ''}${extra}`;
  }

  function rightHtml(rep, s) {
    const m = markOf(rep, s);
    const mine = m.moments || [];
    const ready = !drawUntil || Date.now() < drawUntil || cache.has(rep.id + s.id);
    if (!ready) waiting.push(s);
    const sug = (ready ? suggestions(rep, s) : []).filter((x) => !mine.some((a) => a.camId === x.line.ref.camId && Math.abs(a.local - x.line.ref.local) < 2));
    const showSug = !(m.status || mine.length) || R.open.has(s.id);
    let v = mine.map((a, i) => `<div class="rp-m mine" data-mine="${i}">${momentHtml(a.camId, timeOf(a), a.who, a.text ? esc(a.text) + thenHtml(a.next) : '', '<button class="linkbtn" data-act="drop">Remove</button>')}</div>`).join('');
    if (showSug) {
      if (sug.length) {
        v += `<div class="rp-sub">Suggested moments</div>` + sug.map((x, i) => {
          const l = x.line.ref;
          const why = x.quote === 'same' ? 'Same words as the quotation' : x.quote ? 'Close to the quotation' : x.topic ? `Topic: ${x.topic}` : `Shared words: ${x.shared.join(', ')}`;
          const text = M().markShared(l.text, x.terms).map(([w, hit]) => (hit ? `<u>${esc(w)}</u>` : esc(w))).join('') + thenHtml(nextText(l));
          return `<div class="rp-m" data-sug="${i}">${momentHtml(l.camId, x.line.t, speakerOf(l), text, `<div class="rp-why"><span>${esc(why)}${x.level === 'possible' ? ' (weak)' : ''}</span><button class="btn ghost" data-act="use">Attach</button></div>`)}</div>`;
        }).join('');
      } else if (!ready) v += '<div class="hint">Looking for moments…</div>';
      else if (!mine.length) v += `<div class="hint">${TR().lines.length ? 'No matching words in the transcript. That does not mean the video lacks it.' : 'No transcript to search yet.'}</div>`;
    } else if (sug.length) v += `<button class="linkbtn" data-act="more">Show ${sug.length} suggested</button>`;
    return `${v}<button class="linkbtn rp-add" data-act="here" title="Attach the moment now on screen, from the camera you are listening to">Attach current moment</button>`;
  }

  function stmtHtml(rep, s) {
    const m = markOf(rep, s);
    const cite = [s.page != null ? `p. ${s.page}` : '', s.ocr ? 'from a scan' : ''].filter(Boolean).join(', ');
    return `<article class="rp-s ${m.status || ''}" data-s="${s.id}">
      <div class="rp-n">${s.n != null ? s.n : ''}</div><div class="rp-left"><div class="rp-text">${esc(s.text)}</div>${cite || s.n == null ? `<div class="rp-cite">${[s.n == null ? 'Form box or heading' : '', cite].filter(Boolean).join(', ')}</div>` : ''}
        <div class="mini-seg rp-marks" role="group" aria-label="Your mark">${MARKS.map(([k, t, tip]) => `<button data-act="mark" data-v="${k}" class="${m.status === k ? 'on' : ''}" aria-pressed="${m.status === k}" title="${tip}">${t}</button>`).join('')}</div>
        <textarea class="rp-note" rows="1" placeholder="Note" aria-label="Note" spellcheck="true">${esc(m.note || '')}</textarea></div>
      <div class="rp-right">${rightHtml(rep, s)}</div></article>`;
  }

  const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = Math.min(200, ta.scrollHeight + 2) + 'px'; };

  function fillList() {
    const box = $('#rp-list'), rep = report(); if (!box || !rep) return;
    const vis = visible(rep);
    ensureIndex();
    clearTimeout(waitTimer); waiting = []; drawUntil = Date.now() + 120;
    box.innerHTML = vis.length ? vis.map((s) => stmtHtml(rep, s)).join('') : `<div class="hint rp-none">${R.q ? 'No statements match your search.' : 'No statements here.'}</div>`;
    $$('.rp-note', box).forEach((ta) => { if (ta.value) grow(ta); });
    drawUntil = 0;
    if (waiting.length) waitTimer = setTimeout(() => fillWaiting(rep), 0);
    fillCounts();
  }
  // A long report is matched a little at a time, so the video and the window stay responsive.
  function fillWaiting(rep) {
    const stop = Date.now() + 40;
    while (waiting.length && Date.now() < stop) {
      const s = waiting.shift(), el = $(`#rp-list [data-s="${s.id}"] .rp-right`);
      if (!el) { waiting = []; return; } // the list has been redrawn or closed
      el.innerHTML = rightHtml(rep, s);
    }
    if (waiting.length) waitTimer = setTimeout(() => fillWaiting(rep), 15);
  }
  function fillCounts() {
    const rep = report(), box = $('#rp-filters'); if (!rep || !box) return;
    const c = counts(rep);
    $$('button', box).forEach((b) => { b.classList.toggle('on', b.dataset.f === R.filter); $('em', b).textContent = c[b.dataset.f]; });
  }
  // Redraw one statement in place, so the list does not jump while marking.
  function refresh(rep, s) {
    const el = $(`#rp-list [data-s="${s.id}"]`); if (!el) return;
    const t = document.createElement('template'); t.innerHTML = stmtHtml(rep, s);
    const nu = t.content.firstElementChild; el.replaceWith(nu);
    const ta = $('.rp-note', nu); if (ta.value) grow(ta);
    fillCounts();
  }

  const pageList = (a) => (a.length > 12 ? a.slice(0, 12).join(', ') + ` and ${a.length - 12} more` : a.join(', '));
  function warnings(rep) {
    const w = [];
    if (rep.thinPages.length) w.push(`Little or no text was found on page${rep.thinPages.length === 1 ? '' : 's'} ${pageList(rep.thinPages)}. ${rep.thinPages.length === 1 ? 'It is' : 'They are'} probably scanned or photos, and nothing from ${rep.thinPages.length === 1 ? 'it' : 'them'} is listed below. Run text recognition (OCR) on the PDF and add that copy, or paste the text.`);
    if (rep.ocrPages.length) w.push(`Page${rep.ocrPages.length === 1 ? '' : 's'} ${pageList(rep.ocrPages)} came from text recognition, which makes mistakes. Check the wording against the original report.`);
    return w;
  }

  function addCard(first) {
    return `<div class="card">${first ? `<h4>Check a police report against the video</h4>
      <p>Add a report and each statement appears beside the transcript moments that may bear on it. You play the moment, then mark the statement supported, contradicted or not shown.</p>` : ''}
      ${R.pasting ? `<input class="rp-in" id="rp-name" placeholder="Report name, such as Officer Smith narrative" value="${esc(R.draft.name)}" spellcheck="false" aria-label="Report name"><textarea class="rp-in" id="rp-paste" rows="8" placeholder="Paste the report text here" aria-label="Report text">${esc(R.draft.text)}</textarea>
        <div class="rp-btns"><button class="btn small primary" id="rp-paste-go">Add this text</button><button class="btn small ghost" id="rp-paste-no">Cancel</button></div>`
      : `<div class="rp-btns"><button class="btn small primary" id="rp-file" ${R.busy ? 'disabled' : ''}>${R.busy ? 'Reading the report…' : 'Add a report…'}</button><button class="btn small ghost" id="rp-paste-open">Paste text</button></div>`}
      ${R.error ? `<p class="rp-err">${esc(R.error)}</p>` : ''}
      ${first ? '<p class="hint" style="margin-top:8px">PDF, Word, Markdown or text. The report is read on this computer and nothing is sent anywhere.</p>' : ''}</div>`;
  }

  function panel(p) {
    if (!R.loaded) { p.innerHTML = '<p class="hint" style="padding-top:14px">Opening…</p>'; return; }
    const rep = report();
    if (!rep) { p.innerHTML = addCard(true); wireAdd(); return; }
    const entries = rep.statements.filter((s) => s.kind === 'entry').length;
    const dropped = rep.dropped || [];
    p.innerHTML = `<div class="bar-row"><input class="search" id="rp-q" type="search" placeholder="Search the report and your notes" aria-label="Search the report and your notes" value="${esc(R.q)}" spellcheck="false"><button class="btn ghost" id="rp-add">${R.adding ? 'Close' : 'Add report'}</button><button class="btn ghost" id="rp-export" title="Saves the statements listed below as a Word table">Export to Word</button></div>
      ${R.adding ? addCard(false) : ''}
      <div class="rp-title">${R.data.reports.length > 1 ? `<select class="select" id="rp-sel" aria-label="Report">${R.data.reports.map((r) => `<option value="${r.id}" ${r.id === rep.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select>` : `<h2 title="${esc(rep.path || '')}">${esc(rep.name)}</h2>`}
        ${rep.path ? '<button class="btn ghost" id="rp-show">Show file</button>' : ''}<button class="btn ghost" id="rp-remove">Remove</button></div>
      ${R.confirmRemove ? `<div class="card"><p>Remove this report and its ${Object.keys(R.data.marks[rep.id] || {}).length} marked or noted statements? This can’t be undone. The report file itself is not touched.</p><div class="rp-btns"><button class="btn small primary" id="rp-rm-yes">Remove report</button><button class="btn small ghost" id="rp-rm-no">Keep it</button></div></div>` : ''}
      ${warnings(rep).map((w) => `<p class="rp-warn">${esc(w)}</p>`).join('')}
      ${TR().lines.length ? '' : '<p class="rp-warn">This case has no transcript yet, so no moments can be suggested. Make one in the Transcript tab. You can still mark statements and attach the current moment.</p>'}
      <div class="rp-filters" id="rp-filters">${FILTERS.map(([k, t]) => `<button class="chipbtn" data-f="${k}">${t} <em></em></button>`).join('')}</div>
      <div class="band rp-head"><span></span><span>The report says</span><span>The video shows</span></div>
      <div id="rp-list"></div>
      <div class="rp-foot">${entries ? `<label class="follow"><button class="toggle ${R.entries ? 'on' : ''}" id="rp-entries" aria-label="Show form boxes and headings"></button><span>Show form boxes and headings (${entries})</span></label>` : ''}
        ${dropped.length ? `<details><summary>Repeated headers and footers left out (${dropped.length})</summary>${dropped.map((d) => `<div>${esc(d.text)} <em>on ${d.count} page${d.count === 1 ? '' : 's'}</em></div>`).join('')}</details>` : ''}
        <p class="hint">Suggestions compare words, so they miss things that happen in silence, such as driving, balance or appearance. Watch the video for those. The transcript is machine-made; check it against the audio.</p></div>`;
    wireAdd(); wire(rep); fillList();
  }

  // ---------- actions ----------
  function added(r) {
    R.data.reports.push(r); R.data.active = r.id;
    Object.assign(R, { filter: 'all', q: '', adding: false, adding: false, pasting: false, draft: { name: '', text: '' }, error: '', confirmRemove: false });
    persist();
  }
  async function bring(channel, ...args) {
    const id = R.caseId;
    R.error = ''; R.busy = true; C().renderPanel();
    let r;
    try { r = await bcs.invoke(channel, ...args); } catch (e) { r = { error: String(e && e.message || e) }; }
    if (R.caseId !== id) return; // another case was opened meanwhile
    R.busy = false;
    if (r && r.error) R.error = r.error;
    if (r && r.report) {
      const twin = r.report.sha256 && R.data.reports.find((x) => x.sha256 === r.report.sha256);
      if (twin) { R.data.active = twin.id; R.adding = false; persist(); C().toast('This report was already added, so it was opened with your marks.'); } else added(r.report);
    }
    C().renderPanel();
  }
  function wireAdd() {
    const on = (id, fn) => { const b = $(id); if (b) b.onclick = fn; };
    on('#rp-file', () => bring('report:pick'));
    on('#rp-paste-open', () => { R.pasting = true; R.error = ''; C().renderPanel(); });
    on('#rp-paste-no', () => { R.pasting = false; R.error = ''; C().renderPanel(); });
    on('#rp-paste-go', () => bring('report:paste', R.draft.name, R.draft.text));
    const nm = $('#rp-name'), tx = $('#rp-paste');
    if (nm) { nm.oninput = () => { R.draft.name = nm.value; }; tx.oninput = () => { R.draft.text = tx.value; }; tx.onkeydown = (e) => e.stopPropagation(); }
  }

  function play(camId, t) {
    if (t == null) { C().toast('That camera is not part of this case any more.'); return; }
    const S = C().S;
    S.engine.seek(Math.max(0, t - 1), { precise: true }); // transcript times are good to about a second
    C().selectCam(camId);
    S.engine.play();
  }

  function wire(rep) {
    const on = (id, fn) => { const b = $(id); if (b) b.onclick = fn; };
    on('#rp-add', () => { R.adding = !R.adding; R.pasting = false; R.error = ''; C().renderPanel(); });
    on('#rp-export', () => exportWord(rep));
    on('#rp-show', () => bcs.invoke('shell:reveal', rep.path));
    on('#rp-remove', () => { R.confirmRemove = true; C().renderPanel(); });
    on('#rp-rm-no', () => { R.confirmRemove = false; C().renderPanel(); });
    on('#rp-rm-yes', () => { R.data.reports = R.data.reports.filter((r) => r.id !== rep.id); delete R.data.marks[rep.id]; R.data.active = null; R.confirmRemove = false; persist(); C().renderPanel(); });
    on('#rp-entries', () => { R.entries = !R.entries; $('#rp-entries').classList.toggle('on', R.entries); fillList(); });
    const sel = $('#rp-sel'); if (sel) sel.onchange = () => { R.data.active = sel.value; R.confirmRemove = false; persist(); $('#panel').scrollTop = 0; C().renderPanel(); };
    const q = $('#rp-q'); q.oninput = C().debounce(() => { R.q = q.value; fillList(); }, 160);
    $$('#rp-filters button').forEach((b) => { b.onclick = () => { R.filter = b.dataset.f; fillList(); }; });

    const list = $('#rp-list');
    const stmt = (e) => { const a = e.target.closest('[data-s]'); return a && rep.statements.find((s) => s.id === a.dataset.s); };
    list.onclick = (e) => {
      const b = e.target.closest('[data-act]'), s = stmt(e); if (!b || !s) return;
      const act = b.dataset.act, row = b.closest('.rp-m');
      const mine = row && row.dataset.mine != null ? Number(row.dataset.mine) : null;
      // the same list stmtHtml drew
      const sug = () => { const m = markOf(rep, s).moments || []; return suggestions(rep, s).filter((x) => !m.some((a) => a.camId === x.line.ref.camId && Math.abs(a.local - x.line.ref.local) < 2))[Number(row.dataset.sug)]; };
      if (act === 'mark') change(rep, s, (m) => { m.status = m.status === b.dataset.v ? undefined : b.dataset.v; });
      else if (act === 'go') {
        if (mine != null) { const a = markOf(rep, s).moments[mine]; play(a.camId, timeOf(a)); } else { const x = sug(); play(x.line.ref.camId, x.line.t); }
        return;
      } else if (act === 'use') { const l = sug().line.ref; change(rep, s, (m) => { m.moments = [...m.moments, { camId: l.camId, local: l.local, who: speakerOf(l), text: l.text, next: nextText(l) }]; }); } else if (act === 'drop') change(rep, s, (m) => { m.moments = m.moments.filter((_, i) => i !== mine); });
      else if (act === 'more') R.open.add(s.id);
      else if (act === 'here') {
        const S = C().S, c = camOf(S.engine.activeId), local = c ? S.engine.T - c.start : -1;
        if (!c || local < 0 || local > c.duration) { C().toast('The camera you are listening to has no footage at this moment. Pick another camera first.'); return; }
        change(rep, s, (m) => { m.moments = [...m.moments, { camId: c.id, local, who: '', text: '' }]; });
      } else return;
      refresh(rep, s);
    };
    list.oninput = (e) => {
      if (!e.target.classList.contains('rp-note')) return;
      const s = stmt(e); grow(e.target);
      change(rep, s, (m) => { m.note = e.target.value.trim() ? e.target.value : undefined; }, true);
    };
    list.onkeydown = (e) => { if (e.target.classList.contains('rp-note')) e.stopPropagation(); }; // typing must not drive playback
    list.onfocusout = () => { if (noteTimer) persist(); };
  }

  async function exportWord(rep) {
    const S = C().S, hms = C().hms;
    const vis = visible(rep), c = counts(rep);
    if (!vis.length) { C().toast('There are no statements in this view to export.'); return; }
    const name = (cam) => `Camera ${cam.letter}, ${cam.shortLabel}`;
    const filter = { all: 'all statements', open: 'statements not yet marked', supported: 'statements marked supported', contradicted: 'statements marked contradicted', notshown: 'statements marked not shown' }[R.filter] + (R.q.trim() ? ` that contain “${R.q.trim()}”` : '');
    const doc = {
      caseName: S.project.name, report: rep.name, reportHash: rep.sha256, filter,
      counts: { supported: c.supported, contradicted: c.contradicted, notshown: c.notshown, unmarked: c.open },
      cameras: S.cams.map((x) => `${x.letter} = ${x.shortLabel} (${x.file.name})`), notes: warnings(rep),
      rows: vis.map((s) => {
        const m = markOf(rep, s);
        return { n: s.n, page: s.page, ocr: s.ocr, text: s.text, status: m.status, note: m.note, moments: (m.moments || []).map((a) => {
          const cam = camOf(a.camId);
          return cam ? { time: hms(Math.max(0, timeOf(a))), cam: name(cam), file: cam.file.name, fileTime: hms(a.local), quote: a.text, next: a.next } : { time: '', cam: 'Camera no longer in this case', file: a.camId, fileTime: hms(a.local), quote: a.text, next: a.next };
        }) };
      }),
    };
    const r = await bcs.invoke('report:export', `Report check - ${rep.name.replace(/\.[a-z]{2,8}$/i, '')}.docx`, doc);
    if (r && r.error) C().toast(r.error, 9000);
    else if (r && r.path) C().toast('Report check saved', 7000, { label: 'Show', fn: () => bcs.invoke('shell:reveal', r.path) });
  }

  window.BCS = window.BCS || {};
  window.BCS.report = { reset, load, flush, panel, R, ready: () => !!report(), exportWord: () => exportWord(report()) };
})();
