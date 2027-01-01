'use strict';
(function () {
  const { Engine, Timeline, icons: I, fmtTime, FRAME, progress: P } = window.BCS;
  const bcs = window.bcs;
  const TX = () => window.BCS.transcript;
  const CC = () => window.BCS.captions;
  const NT = () => window.BCS.notes;
  const RP = () => window.BCS.report;
  const VZ = () => window.BCS.vision;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // On screen a camera goes by its name. In saved documents it also has a letter (A, B, C…), short enough to cite;
  // Advanced, Cameras shows which letter is whose.
  const letterOf = (i) => (i < 26 ? String.fromCharCode(65 + i) : String(i + 1));
  const KIND = { incar: 'In-car', bwc: 'Body cam', other: '' };

  const S = {
    project: null, engine: new Engine(), timeline: null, cams: [],
    mode: 'focus', tab: 'transcript', syncSel: null,
    proxy: {}, hash: { running: false, overall: 0, files: {} }, bench: null, useProxies: false,
  };

  // ---------- helpers ----------
  const bytes = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(0) + ' MB' : Math.round(n / 1e3) + ' KB');
  const hms = (t, ms = false) => {
    t = Math.max(0, t) + 1e-6; // sync leaves times like 37.9999999, which are 38
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
    const base = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return ms ? base + '.' + String(Math.floor((t % 1) * 1000)).padStart(3, '0') : base;
  };

  const signedMs = (s) => `${s > 0 ? '+' : '−'}${Math.abs(s * 1000).toFixed(1)} ms`;

  // Notices stack, newest at the bottom, so one never covers another. The same words again replace the earlier notice.
  function hideToast(el) {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 180);
  }
  const clearToasts = () => { $('#toasts').textContent = ''; };
  // action: { label, fn } adds a button (e.g. Undo). Pressing its × dismisses it; it also fades on its own.
  function toast(msg, ms = 4200, action) {
    const box = $('#toasts'), el = document.createElement('div');
    el.className = 'toast';
    for (const old of [...box.children]) if ($('.toast-msg', old).textContent === msg) old.remove();
    while (box.children.length >= 4) box.firstChild.remove();
    const t = document.createElement('span'); t.className = 'toast-msg'; t.textContent = msg; el.append(t);
    if (action) {
      const b = document.createElement('button'); b.className = 'toast-act'; b.textContent = action.label;
      b.onclick = () => { hideToast(el); action.fn(); };
      el.append(b);
    }
    const x = document.createElement('button'); x.className = 'toast-x'; x.setAttribute('aria-label', 'Dismiss'); x.textContent = '×'; x.onclick = () => hideToast(el);
    el.append(x);
    box.append(el);
    setTimeout(() => hideToast(el), ms);
  }
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const throttle = (fn, ms) => { let t = 0, pend = false; return (...a) => { if (t) { pend = true; return; } fn(...a); t = setTimeout(() => { t = 0; if (pend) { pend = false; fn(...a); } }, ms); }; };

  // A long folder path reduced to its last few parts, written with the system's own separator.
  const shortPath = (p) => {
    const sep = p.includes('\\') && !p.includes('/') ? '\\' : '/';
    const parts = String(p).split(/[\\/]/).filter(Boolean);
    return parts.length > 4 ? '…' + sep + parts.slice(-3).join(sep) : p;
  };
  // "Today", "Yesterday", or a date (with the year only when it is not this one)
  const dayName = (at) => {
    if (!at) return '';
    const d = new Date(at), now = new Date(), days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 864e5);
    return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString([], { month: 'long', day: 'numeric', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  };
  const IS_MAC = bcs.platform === 'darwin';
  document.documentElement.dataset.platform = bcs.platform;
  // The window buttons and the title bar's height stay the same size on screen whatever the text size is.
  const fitSize = () => document.documentElement.style.setProperty('--z', String(bcs.size() || 1));
  fitSize(); window.addEventListener('resize', fitSize); bcs.on('view:size', (z) => { fitSize(); $$('.toast').filter((n) => $('.toast-msg', n).textContent.startsWith('Text size ')).forEach((n) => n.remove()); toast(`Text size ${Math.round(z * 100)}%`, 1800); });
  // Windows/Linux: the menus are in the title bar, since the system menu bar is hidden there.
  if (!IS_MAC) {
    const nav = $('#tb-menus'); nav.hidden = false;
    const pop = (btn) => { const r = btn.getBoundingClientRect(); bcs.invoke('menu:popup', btn.dataset.menu, r.left, r.bottom); };
    nav.querySelectorAll('.tb-menu').forEach((btn) => { btn.onclick = () => pop(btn); btn.onmousedown = (e) => e.preventDefault(); }); // the cursor stays in its text field, for Cut, Copy and Paste
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const k = e.key.toLowerCase(), btn = [...nav.children].find((b) => b.dataset.menu[0] === k);
      if (btn) { e.preventDefault(); pop(btn); }
    });
  }
  window.BCS_KEYS = { mod: IS_MAC ? '⌘' : 'Ctrl+', shift: IS_MAC ? '⇧' : 'Shift' };
  function setView(v) {
    $('#app').dataset.view = v; renderTitlebar(); menuState();
  }

  function renderTitlebar() {
    const v = $('#app').dataset.view;
    const title = $('#tb-title'); const actions = $('#tb-actions');
    actions.innerHTML = '';
    if (v === 'workspace' && S.project) {
      title.textContent = S.project.name;
      const st = document.createElement('span');
      st.className = 'tb-status'; st.id = 'tb-status'; st.hidden = true;
      const b = document.createElement('button');
      b.className = 'btn small ghost tb-open'; b.textContent = 'Open folder…';
      b.onclick = chooseFolder;
      const bf = document.createElement('button');
      bf.className = 'btn small ghost tb-open'; bf.textContent = 'Open files…';
      bf.onclick = chooseFiles;
      const ba = document.createElement('button');
      ba.className = 'btn small'; ba.id = 'tb-add'; ba.innerHTML = `${I.plus(12)} Add videos…`;
      ba.title = 'Add more videos to this case, from any folder. You can also drop them on this window.';
      ba.onclick = () => addVideos();
      const all = document.createElement('button');
      all.className = 'btn small ghost'; all.id = 'tb-home'; all.textContent = 'All cases';
      all.title = 'Leave this case and go back to the start screen. Your work is saved.';
      all.onclick = goHome;
      const miss = (S.project.skipped || []).length, unheard = unheardTracks(S.project).length, left = miss + unheard;
      if (left) {
        const w = document.createElement('button');
        w.className = 'btn small warn-btn'; w.id = 'tb-skipped'; w.textContent = !miss ? `${unheard} sound track${unheard === 1 ? '' : 's'} not readable` : `${left} item${left === 1 ? '' : 's'} ${unheard ? 'left out' : 'not opened'}`;
        w.title = [miss && `${miss} item${miss === 1 ? '' : 's'} could not be opened.`, unheard && `${unheard} sound track${unheard === 1 ? '' : 's'} could not be read, so what ${unheard === 1 ? 'that microphone' : 'those microphones'} heard is missing here.`, 'Click to see which.'].filter(Boolean).join(' ');
        w.onclick = () => { $$('.toast').filter((n) => !$('.toast-act', n)).forEach(hideToast); selectTab('files'); }; // notices would cover the list; one with an Undo stays
        actions.append(w);
      }
      actions.append(st, all, ba, bf, b);
      updateStatus();
    } else title.textContent = bcs.test ? 'BodyCamSync Test' : 'BodyCamSync';
  }

  // Local copies being made now, measured in seconds of footage so long and short recordings count fairly.
  // Copies that already existed, and ones that failed or were cancelled, are not part of the job.
  const proxyJobs = () => S.cams.map((c) => ({ c, st: S.proxy[`${c.id}_${c.angle}`] })).filter(({ st }) => st && ['queued', 'running', 'done'].includes(st.state));
  const proxiesBusy = () => proxyJobs().some(({ st }) => st.state !== 'done');
  function measureProxies() {
    const jobs = proxyJobs();
    const sec = (c) => c.file.duration || 1;
    P.update('proxy', jobs.reduce((a, { c, st }) => a + sec(c) * (st.state === 'done' ? 1 : st.pct || 0), 0), jobs.reduce((a, { c }) => a + sec(c), 0));
  }

  // Quiet progress readout while local copies are being prepared in the background.
  function updateStatus() {
    const el = $('#tb-status'); if (!el) return;
    if (!proxiesBusy()) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    if (!el.firstChild) el.innerHTML = '<span class="spin"></span><span data-prog="proxy">Preparing local copies, <span class="prog-pct"></span><span class="tb-elapsed">, <span class="prog-elapsed"></span> elapsed</span>, <span class="prog-left"></span></span>';
    P.refresh('proxy');
    el.title = 'Smaller copies are being made on this computer so seeking is instant. Your originals are not changed.';
  }

  function updateTags() {
    for (const c of S.cams) { const t = c.tile && $('.t-tag', c.tile); if (t) t.textContent = c.usingProxy ? 'Local copy' : ''; if (t) t.hidden = !c.usingProxy; const q = c.tile && $('.t-filtered', c.tile); if (q) q.hidden = !c.filtered; }
  }

  // ---------- welcome ----------
  async function loadRecents() {
    const list = await bcs.invoke('recents:list');
    const box = $('#recents'); const el = $('#recents-list');
    box.hidden = !list.length; $('#welcome').classList.toggle('alone', !list.length);
    el.innerHTML = '';
    for (const r of list) {
      const row = document.createElement('div'); row.className = 'recent-row';
      const b = document.createElement('button');
      b.className = 'recent'; b.disabled = !r.exists;
      b.innerHTML = `<span class="r-name">${esc(r.name)}</span><span class="r-meta">${esc(dayName(r.updatedAt))}</span><span class="r-path" title="${esc(r.folder)}">${r.exists ? '' : 'Not found: '}${esc(shortPath(r.folder))}</span><span class="r-meta">${r.cameras} camera${r.cameras === 1 ? '' : 's'}</span>`;
      b.onclick = () => openFolder(r.selection || r.folder);
      row.append(b);
      if (!r.exists) {
        const loc = document.createElement('button');
        loc.className = 'btn small'; loc.textContent = 'Locate…';
        loc.title = 'The folder was moved, renamed, or is on a drive that is not connected. If it moved, show where it is now to keep your corrections and names.';
        loc.onclick = async () => {
          const x = await bcs.invoke('case:locate', r.id);
          if (!x.ok) { toast(x.error, 9000); return; }
          if (x.target) openFolder(x.target);
        };
        row.append(loc);
      }
      if ((r.proxyBytes || 0) > 2e8) {
        const f = document.createElement('button');
        f.className = 'btn ghost'; f.textContent = `Free up ${bytes(r.proxyBytes)}`;
        f.title = 'Removes the local video copies for this case. Your original files are not touched, and the copies can be rebuilt later.';
        f.onclick = () => {
          const box = document.createElement('span'); box.className = 'inline-confirm';
          box.innerHTML = `<span>Remove copies? Originals stay untouched.</span>`;
          const keep = document.createElement('button'); keep.className = 'btn small ghost'; keep.textContent = 'Keep';
          const go = document.createElement('button'); go.className = 'btn small primary'; go.textContent = `Remove ${bytes(r.proxyBytes)}`;
          keep.onclick = () => { box.replaceWith(f); f.focus(); };
          go.onclick = async () => { go.disabled = true; await bcs.invoke('proxy:remove', r.id); toast(`Freed ${bytes(r.proxyBytes)}`); loadRecents(); };
          box.append(keep, go); f.replaceWith(box); keep.focus();
        };
        row.append(f);
      }
      el.append(row);
    }
    const total = list.reduce((a, r) => a + (r.cacheBytes || 0), 0);
    const { free } = await bcs.invoke('disk:free');
    const note = document.createElement('div');
    note.className = 'hint recents-note';
    note.textContent = `The app’s own copies for these cases use ${bytes(total)} on this computer. ${bytes(free)} free.`;
    el.append(note);
    S.recentList = list; S.freeDisk = free;
    const reclaim = list.reduce((a, r) => a + (r.proxyBytes || 0) + (r.shrinkBytes || 0), 0);
    const fb = $('#free-btn');
    if (fb) { fb.textContent = reclaim > 2e8 ? `Free up ${bytes(reclaim)}` : 'Free up space'; fb.onclick = () => { S.freeOpen = !S.freeOpen; renderFreePanel(); }; }
    renderFreePanel();
  }

  // ---- "Free up space": choose what to remove, across all cases ----
  // Only files the app made on this computer are ever removed. Originals, transcripts, speaker names and edits are untouched.
  function renderFreePanel() {
    const panel = $('#free-panel'); if (!panel) return;
    if (!S.freeOpen) { panel.hidden = true; panel.innerHTML = ''; return; }
    panel.hidden = false;

    // while audio is being shrunk, show progress instead of choices
    if (S.compacting) {
      const c = S.compact || { overall: 0, label: '' };
      panel.innerHTML = `<div class="card free"><h4>Shrinking audio copies…</h4>
        ${P.html('compact')}
        <div class="row" style="margin-top:10px"><span class="hint" id="cmp-label">${esc(c.label || '')}</span><button class="btn small" id="cmp-cancel">Stop</button></div>
        <p class="hint" style="margin:8px 0 0">The original videos are read once. Each audio copy is checked before the larger one is removed. You can stop at any time; nothing is lost.</p></div>`;
      $('#cmp-cancel').onclick = () => bcs.invoke('compact:cancel');
      return;
    }

    const list = (S.recentList || []).filter((r) => (r.proxyBytes || 0) > 2e8 || (r.audioBytes || 0) > 2e8 || (r.shrinkBytes || 0) > 1e8);
    if (!list.length) { panel.innerHTML = '<div class="card"><h4>Free up space</h4><p class="hint">Nothing sizeable to remove right now.</p></div>'; return; }
    S.freeSel = S.freeSel || {};
    for (const r of list) if (!S.freeSel[r.id]) S.freeSel[r.id] = { shrink: (r.shrinkBytes || 0) > 1e8, proxies: (r.proxyBytes || 0) > 2e8, audio: false };
    let h = `<div class="card free"><h4>Free up space</h4>
      <p class="hint">These are files the app made on this computer so cases open and play quickly. Your original videos, transcripts, speaker names and edits are never removed.</p>`;
    for (const r of list) {
      const s = S.freeSel[r.id];
      h += `<div class="free-case"><div class="free-name">${esc(r.name)}</div>
        ${(r.shrinkBytes || 0) > 1e8 ? `<label class="free-opt"><input type="checkbox" data-id="${r.id}" data-k="shrink" ${s.shrink && !s.audio ? 'checked' : ''} ${s.audio ? 'disabled' : ''}><span>Shrink audio copies <em>(recommended: swaps the large lossless copies for the original audio track, copied unchanged. Reads the videos once, a few minutes)</em></span><b>saves ${bytes(r.shrinkBytes)}</b></label>` : ''}
        ${(r.proxyBytes || 0) > 2e8 ? `<label class="free-opt"><input type="checkbox" data-id="${r.id}" data-k="proxies" ${s.proxies ? 'checked' : ''}><span>Local video copies</span><b>${bytes(r.proxyBytes)}</b></label>` : ''}
        ${(r.audioBytes || 0) > 2e8 ? `<label class="free-opt"><input type="checkbox" data-id="${r.id}" data-k="audio" ${s.audio ? 'checked' : ''}><span>Remove all prepared audio <em>(re-made the next time you open this case, a few minutes)</em></span><b>${bytes(r.audioBytes)}</b></label>` : ''}</div>`;
    }
    h += `<div class="free-foot"><span class="hint" id="free-total"></span><span class="grow"></span><button class="btn small ghost" id="free-cancel">Cancel</button><button class="btn small primary" id="free-go">Free up</button></div></div>`;
    panel.innerHTML = h;
    const parts = (r) => { const s = S.freeSel[r.id]; return { shrink: s.shrink && !s.audio ? r.shrinkBytes || 0 : 0, proxies: s.proxies ? r.proxyBytes || 0 : 0, audio: s.audio ? r.audioBytes || 0 : 0 }; };
    const total = () => list.reduce((a, r) => { const p = parts(r); return a + p.shrink + p.proxies + p.audio; }, 0);
    const upd = () => { const t = total(); $('#free-total').textContent = t ? `Frees about ${bytes(t)}` : 'Nothing selected'; $('#free-go').disabled = !t; };
    $$('input[type=checkbox]', panel).forEach((cb) => { cb.onchange = () => { S.freeSel[cb.dataset.id][cb.dataset.k] = cb.checked; if (cb.dataset.k === 'audio') renderFreePanel(); else upd(); }; });
    $('#free-cancel').onclick = () => { S.freeOpen = false; renderFreePanel(); };
    $('#free-go').onclick = () => {
      const t = total(); if (!t) return;
      const chosen = list.filter((r) => { const p = parts(r); return p.shrink || p.proxies || p.audio; });
      const shrinkIds = chosen.filter((r) => parts(r).shrink).map((r) => r.id);
      const foot = $('.free-foot', panel);
      foot.classList.add('confirming');
      foot.innerHTML = `<span class="hint">Free about ${bytes(t)} across ${chosen.length} case${chosen.length === 1 ? '' : 's'}? Your original videos, transcripts, names and edits are not touched.${shrinkIds.length ? ' Shrinking reads the originals once, so keep the drive connected.' : ''}</span><span class="grow"></span><button class="btn small ghost" id="free-back">Back</button><button class="btn small primary" id="free-yes">Yes, free up</button>`;
      $('#free-back').onclick = () => renderFreePanel();
      $('#free-yes').onclick = () => { $('#free-yes').disabled = true; $('#free-back').disabled = true; run(chosen, shrinkIds); };
      $('#free-back').focus();
    };
    const run = async (chosen, shrinkIds) => {
      let freedNow = 0;
      for (const r of chosen) { const s = S.freeSel[r.id]; const p = parts(r); if (p.proxies || p.audio) { await bcs.invoke('cache:clear', r.id, { proxies: !!p.proxies, audio: !!p.audio }); freedNow += p.proxies + p.audio; } }
      S.freedNow = freedNow;
      if (shrinkIds.length) { S.compacting = true; S.compact = { overall: 0, label: '' }; P.start('compact'); renderFreePanel(); bcs.invoke('compact:start', shrinkIds); return; }
      S.freeOpen = false; S.freeSel = null;
      toast(`Freed about ${bytes(freedNow)}`);
      loadRecents();
    };
    upd();
  }

  bcs.on('compact:progress', (m) => {
    S.compact = Object.assign(S.compact || {}, { overall: m.overall != null ? m.overall : (S.compact || {}).overall || 0, label: m.label != null ? m.label : (S.compact || {}).label });
    if (m.state === 'running') {
      P.update('compact', S.compact.overall, 1);
      const lb = $('#cmp-label'); if (lb) lb.textContent = S.compact.label || '';
      return;
    }
    // finished, stopped, or failed
    S.compacting = false; S.freeOpen = false; S.freeSel = null;
    const total = (S.freedNow || 0) + (m.freed || 0);
    const note = (m.skipped && m.skipped.length) ? ` ${m.skipped.length} item${m.skipped.length === 1 ? ' was' : 's were'} left as they were.` : '';
    if (m.state === 'finished') toast(`Freed about ${bytes(total)}.${note}`, 9000);
    else if (m.state === 'cancelled') toast(`Stopped. Freed about ${bytes(total)} so far.${note}`, 8000);
    else toast(`Shrinking stopped: ${m.error || 'unknown error'}. Freed about ${bytes(total)}.`, 9000);
    S.freedNow = 0;
    loadRecents();
  });

  async function chooseFolder() {
    const f = await bcs.invoke('dialog:openFolder');
    if (f) openFolder(f);
  }
  async function chooseFiles() {
    const f = await bcs.invoke('dialog:openFiles');
    if (f && f.length) openFolder(f);
  }

  // File menu: back up or restore the work on the open case
  async function caseFile(channel) {
    if ($('#app').dataset.view !== 'workspace' || !S.project) { toast('Open the case first.'); return; }
    const id = S.project.id;
    await TX().flush(); await RP().flush();
    const r = await bcs.invoke(channel, id);
    if (!r.ok) { toast(r.error, 9000); return; }
    if (r.file) toast('Backup saved. It holds transcripts, corrections, names, notes, report marks, analysis and sync adjustments, but no video.', 7000);
    if (r.restored) { S.engine.pause(); if (await openFolder(S.project.selection || S.project.folder)) toast('Backup restored'); }
  }

  function initWelcome() {
    const drop = $('#drop');
    $('#pick-folder').onclick = chooseFolder;
    $('#pick-files').onclick = chooseFiles;
    ['dragenter', 'dragover'].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); if ($('#app').dataset.view === 'welcome') drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); if (ev === 'dragleave' && e.relatedTarget) return; drop.classList.remove('over'); }));
    document.addEventListener('drop', (e) => {
      const view = $('#app').dataset.view;
      if (view !== 'welcome' && view !== 'workspace') return;
      const paths = Array.from((e.dataTransfer && e.dataTransfer.files) || []).map((f) => bcs.pathForFile(f)).filter(Boolean);
      // dropped on an open case: added to it
      if (view === 'workspace') { if (paths.length) addVideos(paths); return; }
      // a dropped folder opens as a folder; dropped files open as just those files
      if (paths.length) openFolder(paths.length === 1 ? paths[0] : paths);
    });
    $('#search-all').onclick = () => window.BCS.searchAll.open();
    bcs.on('menu:open', chooseFolder);
    bcs.on('cases:copied', () => { if ($('#app').dataset.view === 'welcome') loadRecents(); });
    if (bcs.test) { document.title = 'BodyCamSync Test'; $('#tb-test').hidden = false; }
    bcs.on('menu:openFiles', chooseFiles);
    bcs.on('menu:addVideos', () => addVideos());
    bcs.on('menu:backup', () => caseFile('case:backup'));
    bcs.on('menu:restore', () => caseFile('case:restore'));
    bcs.on('menu:openRecent', (sel) => { if (sel) openFolder(sel); });
    loadRecents();
  }

  // ---------- processing ----------
  const STEP_ORDER = ['scan', 'audio', 'sync'];
  // How long each step took is remembered on this computer, so the next folder's estimate starts from real speeds.
  const loadRates = () => { try { return JSON.parse(localStorage.getItem('bcs.stepRates')) || {}; } catch (_) { return {}; } };
  const saveRates = (r) => { try { localStorage.setItem('bcs.stepRates', JSON.stringify(r)); } catch (_) { /* ignore */ } };

  function setStep(m) {
    const { phase } = m;
    const idx = STEP_ORDER.indexOf(phase);
    const meter = S.analysis;
    meter.update(m);
    const detail = [phase === 'audio' || phase === 'sync' ? `${Math.floor(m.part * 100)}%` : '', m.detail].filter(Boolean).join(', ');
    const took = (step) => (meter.took[step] >= 1 ? `Done in ${P.clock(meter.took[step])}` : 'Done');
    $$('.step').forEach((el) => {
      const i = STEP_ORDER.indexOf(el.dataset.step);
      el.classList.toggle('active', i === idx);
      el.classList.toggle('done', i < idx || phase === 'done');
      if (i === idx) $('.step-detail', el).textContent = detail || '';
      else if (i < idx || phase === 'done') $('.step-detail', el).textContent = took(el.dataset.step);
    });
    P.refresh('analysis');
  }

  let opening = 0;        // counts openings: only the newest one may change the screen
  let backTo = 'welcome'; // where Cancel leads
  const saveWork = async () => { await TX().flush(); await RP().flush(); await NT().flush(); };

  // Resolves to true once the case is on screen, or false if that failed, was cancelled, or another case was chosen instead.
  async function openFolder(folder, opts = {}) {
    if (S.compacting) { toast('Audio copies are being shrunk. Let it finish, or stop it first.', 5000); return false; }
    const mine = ++opening, view = $('#app').dataset.view, list = (x) => JSON.stringify([].concat(x));
    // Cancel goes back to the case on screen, unless that case itself is being prepared again.
    if (view !== 'processing') backTo = view;
    if (opts.force || (S.project && list(folder) === list(S.project.selection || S.project.folder))) backTo = 'welcome';
    S.engine.pause();
    await saveWork(); // save the last edit to the open case before leaving it
    if (mine !== opening) return false;
    const name = Array.isArray(folder) ? `${folder.length} selected files` : folder.split(/[\\/]/).filter(Boolean).slice(-2).join(' / ');
    const r = await showPreparing(mine, name, () => bcs.invoke('project:open', folder, opts));
    if (r) enterWorkspace(r.project);
    return !!r;
  }

  // The progress screen while `run` prepares a case. Resolves to its result, or to null once that failed, was cancelled,
  // or another case was chosen instead (`mine` is this opening's number).
  async function showPreparing(mine, name, run) {
    $('#proc-name').textContent = name;
    $('#proc-error').hidden = true; $('#proc-back').hidden = true;
    $('#proc-cancel').hidden = false; $('#proc-cancel').disabled = false; $('#proc-cancel').textContent = 'Cancel';
    $$('.step').forEach((el) => { el.classList.remove('active', 'done'); $('.step-detail', el).textContent = ''; });
    S.analysis = P.start('analysis', new P.AnalysisMeter({ rates: loadRates(), onLearn: saveRates }));
    $('#proc-progress').hidden = false;
    P.refresh('analysis');
    setView('processing');
    const off = bcs.on('analysis:progress', setStep);
    const r = await run();
    off();
    if (mine !== opening) return null; // another case was chosen meanwhile, and the screen is about that one
    P.stop('analysis');
    $('#proc-cancel').hidden = true;
    if (r.cancelled) { if (r.adopted && S.project && r.adopted === S.project.id) backTo = 'welcome'; goBack(); return null; }
    if (!r.ok) {
      $('#proc-progress').hidden = true;
      $('#proc-error').hidden = false; $('#proc-error').textContent = r.error;
      $('#proc-back').hidden = false; $('#proc-back').onclick = goBack;
      return null;
    }
    return r;
  }

  // Add videos to the open case. Cameras already there keep their letters, positions and all work on them.
  async function addVideos(paths) {
    if ($('#app').dataset.view !== 'workspace' || !S.project) { toast('Open a case first, then add videos to it.'); return; }
    if (S.compacting) { toast('Audio copies are being shrunk. Let it finish, or stop it first.', 5000); return; }
    const list = paths || await bcs.invoke('dialog:openFiles', true);
    if (!list || !list.length) return;
    const mine = ++opening, id = S.project.id;
    backTo = 'workspace';
    const back = await leaveWorkspace();
    if (mine !== opening) return;
    const r = await showPreparing(mine, `Adding videos to ${S.project.name}`, () => bcs.invoke('case:add', id, list));
    if (!r) return;
    const names = (a) => a.slice(0, 3).join(', ') + (a.length > 3 ? `, and ${a.length - 3} more` : '');
    const notes = [];
    const left = [...r.leftOut.map((x) => x.name), ...(r.project ? r.project.addResult.notAdded.map((x) => x.name) : [])];
    if (r.already.length) notes.push(`Already in this case: ${names(r.already)}.`);
    if (left.length) notes.push(`Could not be opened, so not added: ${names(left)}.`);
    if (!r.project) { goBack(); toast(notes.join(' ') || 'No videos were found to add.', 9000); return; }
    enterWorkspace(r.project, { notes });
    back();
  }
  // Before the open case is prepared again: save what is pending, and remember the moment on screen.
  async function leaveWorkspace() {
    S.engine.pause();
    await saveWork(); await writePrefs();
    const id = S.engine.activeId, was = S.cams.find((c) => c.id === id), local = was ? S.engine.T - was.start : 0;
    return () => { const c = S.cams.find((x) => x.id === id); if (c) { selectCam(id); S.engine.seek(Math.max(0, c.start + local), { precise: true }); } };
  }
  async function removeAdded(file) {
    const back = await leaveWorkspace();
    await bcs.invoke('case:removeAdded', S.project.id, file);
    if (await openFolder(S.project.selection || S.project.folder)) back();
  }
  // What to tell the reviewer about videos that were just added.
  const fmtDelta = (s) => (s < 60 ? `${Math.round(s * 10) / 10} seconds` : hms(Math.round(s)));
  function addedNotes({ files, cameras, moved }) {
    const cams = cameras.map((id) => S.cams.find((c) => c.id === id)).filter(Boolean), out = [];
    if (!files) return out;
    const which = (l) => l.map((c) => c.shortLabel).join(', ');
    out.push(`Added ${files} video${files === 1 ? '' : 's'}: ${which(cams)}.`);
    const unsure = cams.filter((c) => ['estimate', 'weak', 'moderate'].includes((c.group.syncQuality || {}).level));
    if (unsure.length) out.push(`Check the position of ${which(unsure)} under Advanced, Sync: the sound did not give a sure match.`);
    if (moved > 0.0005) out.push(`The timeline now starts ${fmtDelta(moved)} earlier, so elapsed times are later by that much. Notes and transcripts moved with their cameras.`);
    return out;
  }

  function cancelOpening() {
    $('#proc-cancel').disabled = true; $('#proc-cancel').textContent = 'Stopping…';
    bcs.invoke('project:cancelOpen');
  }
  function goBack() {
    if (backTo !== 'workspace' || !S.project) { goHome(); return; }
    setView('workspace'); S.timeline.resize();
  }

  // Leave the open case for the start screen. Work under way for it (transcript, local copies) goes on.
  async function goHome() {
    const mine = ++opening;
    const busy = S.project && TX().TR.running ? S.project.name : '';
    await saveWork();
    if (mine !== opening) return; // another case was chosen meanwhile
    S.engine.dispose();
    S.project = null; S.cams = [];
    TX().reset(); NT().reset(); clearToasts();
    setView('welcome');
    loadRecents();
    if (busy) toast(`The transcript for “${busy}” is still being made. Open the case again to see it.`, 7000);
  }

  // ---------- workspace ----------
  // Short, distinguishing labels for files that don't follow a known naming pattern: drop every part the
  // files all share (dates, common words) and keep what tells them apart.
  function shortNames(names) {
    const toks = names.map((n) => n.replace(/\.[A-Za-z0-9]{2,4}$/, '').replace(/Stream[_\s-]*(\d+)/i, 'S$1').split(/[_\s-]+/).filter(Boolean));
    const df = new Map();
    toks.forEach((t) => new Set(t).forEach((x) => df.set(x, (df.get(x) || 0) + 1)));
    const out = toks.map((t, i) => {
      const seen = new Set(), keep = [];
      for (const x of t) {
        if (seen.has(x)) continue; seen.add(x);
        if (names.length > 1 && df.get(x) === names.length) continue;
        if (/^\d{8}$/.test(x)) continue;
        keep.push(/^\d{4}$/.test(x) ? x.slice(0, 2) + ':' + x.slice(2) : x);
      }
      const s = keep.join(' ') || names[i];
      return s.length > 40 ? s.slice(0, 39) + '…' : s;
    });
    const count = new Map();
    return out.map((s) => { const k = (count.get(s) || 0) + 1; count.set(s, k); return out.filter((x) => x === s).length > 1 ? `${s} #${k}` : s; });
  }

  function buildCams(project) {
    const prefs = project.prefs || {};
    const plain = project.groups.filter((g) => !g.officer);
    const shorts = new Map();
    if (plain.length) shortNames(plain.map((g) => g.files[0].name)).forEach((s, k) => shorts.set(plain[k].id, s));
    return project.groups.map((g, i) => {
      const angle = (prefs.angle && prefs.angle[g.id]) || g.files[0].angle;
      const file = g.files.find((f) => f.angle === angle) || g.files[0];
      const usable = g.tracks.filter((t) => !t.silent);
      const track = usable.find((t) => t.index === (prefs.track && prefs.track[g.id])) || usable[0] || null;
      const last = g.officer ? g.officer.split(' ').slice(-1)[0] : '';
      return {
        id: g.id, group: g, letter: letterOf(i),
        label: g.label, shortLabel: [last, (KIND[g.kind] || '').toLowerCase()].filter(Boolean).join(' ') || shorts.get(g.id) || g.files[0].name,
        start: g.start + ((project.nudges || {})[g.id] || 0),
        duration: file.duration, file, angle, track,
        env: track ? track.env : [], envHop: track ? track.envHop : 0.5,
        visible: !(prefs.visible && prefs.visible[g.id] === false),
      };
    });
  }

  const writePrefs = async () => {
    if (!S.project) return;
    const prefs = { visible: {}, angle: {}, track: {}, mode: S.mode, active: S.engine.activeId, proxies: S.useProxies, autoProxies: S.autoProxies, captions: S.captions, capSpeakers: S.capSpeakers, capSize: S.capSize, vision: S.vision };
    for (const c of S.cams) { prefs.visible[c.id] = c.visible !== false; prefs.angle[c.id] = c.angle; if (c.track) prefs.track[c.id] = c.track.index; }
    S.project.prefs = prefs;
    await bcs.invoke('project:setPrefs', S.project.id, prefs);
  };
  const savePrefs = debounce(writePrefs, 400);

  function enterWorkspace(project, extra = {}) {
    clearToasts(); // they were about the case before
    if (S.projectId !== project.id) { window.BCS.undo.reset(); S.hash = { running: false, overall: 0, files: {} }; P.stop('hash'); }
    S.project = project; S.projectId = project.id;
    P.stop('proxy');
    S.cams = buildCams(project);
    const prefs = project.prefs || {};
    S.mode = prefs.mode || 'focus';
    S.useProxies = prefs.proxies !== false;
    S.autoProxies = prefs.autoProxies !== false;
    // Captions are off unless the reviewer turned them on for this case.
    S.captions = ['off', 'active', 'all'].includes(prefs.captions) ? prefs.captions : 'off';
    S.capSpeakers = prefs.capSpeakers !== false;
    S.capSize = ['s', 'm', 'l'].includes(prefs.capSize) ? prefs.capSize : 'm';
    S.vision = ['off', 'selected', 'faces', 'all'].includes(prefs.vision) ? prefs.vision : 'selected'; // boxes on the video
    S.proxy = {};
    S.engine.useProxies = S.useProxies;
    S.engine.load(S.cams);
    // Start at the first moment a camera on screen has footage, listening to one that was recording then.
    const shown = S.cams.some((c) => c.visible) ? S.cams.filter((c) => c.visible) : S.cams;
    const T0 = Math.max(0, Math.min(...shown.map((c) => c.start)));
    const there = shown.filter((c) => S.engine.covers(c, T0));
    const active = there.find((c) => c.id === prefs.active) || there.find((c) => c.track) || there[0] || shown[0];
    S.engine.setActive(active.id, { instant: true });
    S.syncSel = active.id;
    buildStage();
    setView('workspace');
    if (!S.timeline) S.timeline = new Timeline($('#timeline'), S.engine, { onSelect: selectCam });
    S.timeline.resize();
    S.timeline.setCams(S.cams);
    fitTimeline();
    layoutStage();
    selectTab(S.tab);
    updateTransport();
    window.BCS.findings.open();
    S.engine.seek(T0);
    loadRecents();
    updateTags();
    S.engine.on('source', updateTags);
    const add = project.addResult;
    const notes = [...(add ? addedNotes(add) : []), ...(extra.notes || [])];
    const miss = project.skipped || [];
    if (miss.length && !add) notes.push(`${miss.length} item${miss.length === 1 ? ' was' : 's were'} not opened: ${miss.slice(0, 3).map((x) => x.name).join(', ')}${miss.length > 3 ? ', …' : ''}. Listed under Advanced, Files.`);
    const redo = (project.droppedNudges || []).map((d) => { const c = S.cams.find((x) => x.id === d.id); return c ? `${c.shortLabel} (${signedMs(d.seconds)})` : ''; }).filter(Boolean);
    if (redo.length) notes.push(`The new sync placed these cameras differently, so their manual adjustment was removed: ${redo.join(', ')}.`);
    const unheard = skippedAudioNote(add ? { groups: project.groups.filter((g) => add.cameras.includes(g.id)) } : project);
    if (notes.length) toast(notes.join(' '), 15000);
    if (unheard) toast(unheard, 15000);
    TX().reset();
    CC().reset();
    NT().reset(); S.timeline.setNotes([]); S.timeline.setRange(null, null); S.timeline.setClock(null);
    NT().load();
    RP().reset();
    RP().load().then(() => { if (S.tab === 'report') renderPanel(); });
    VZ().reset();
    TX().load().then(() => { if (S.project !== project) return; TX().autoStart(); VZ().load(); if (['transcript', 'report', 'playback'].includes(S.tab)) renderPanel(); CC().refresh(); updateTransport(); });
    if (!S._trWired) { S._trWired = true; S.engine.on('time', throttle(() => TX().markNow(false), 250)); }
    // Make local copies in the background (they make seeking instant), and measure seek speed meanwhile.
    if (S.autoProxies) setTimeout(() => { if (S.project === project) maybeAutoProxies(); }, 2500);
    setTimeout(() => { if (S.project === project) autoBenchmark(); }, 1800);
  }

  // ---- stage -----------------------------------------------------------
  function buildStage() {
    const stage = $('#stage');
    stage.innerHTML = '';
    for (const c of S.cams) {
      const t = document.createElement('div');
      t.className = 'tile'; t.dataset.cam = c.id;
      // Labels sit in a caption bar below the picture so they never cover burned-in footage metadata.
      const view = document.createElement('div'); view.className = 'tile-view';
      view.append(c.video);
      const empty = document.createElement('div'); empty.className = 'tile-empty';
      empty.innerHTML = `<b>No footage at this moment</b><span class="t-empty"></span>`;
      view.append(empty);
      const cap = document.createElement('div'); cap.className = 'tile-cap';
      cap.innerHTML = `<span class="cap-l"><span class="t-label">${esc(c.shortLabel)}</span><span class="spk">${I.speaker(16)}<i>Sound on</i></span><span class="tag t-tag" hidden title="This picture is a smaller copy kept on this computer. The original file is unchanged."></span><span class="tag t-filtered" hidden title="You are hearing a filtered listening copy, not the original sound. Change it under Advanced, Listening.">Filtered sound</span></span><span class="t-time"></span>`;
      t.append(view, cap);
      t.tabIndex = 0; t.setAttribute('role', 'button');
      t.addEventListener('keydown', (e) => { if (e.target === t && (e.key === 'Enter' || (e.key === ' ' && tabbing))) { e.preventDefault(); e.stopPropagation(); selectCam(c.id); } });
      t.addEventListener('click', () => selectCam(c.id));
      t.addEventListener('dblclick', () => { selectCam(c.id); setMode(S.mode === 'grid' ? 'focus' : 'grid'); });
      c.tile = t; nameTile(c);
      c.video.addEventListener('waiting', () => { if (S.engine.playing) t.classList.add('loading'); });
      ['playing', 'canplay', 'seeked', 'pause'].forEach((ev) => c.video.addEventListener(ev, () => t.classList.remove('loading')));
      stage.append(t);
    }
  }

  // What a screen reader says for a picture: whose it is, and whether it has anything to show now
  function nameTile(c) { c.tile.setAttribute('aria-label', c.shortLabel + (c.tile.classList.contains('out') ? ', no footage at this moment' : '')); }

  function layoutStage() {
    const stage = $('#stage');
    if (!S.cams.every((c) => c.tile)) return;
    const vis = S.cams.filter((c) => c.visible);
    for (const c of S.cams) { c.tile.classList.toggle('hidden', !c.visible); c.tile.classList.toggle('active', c.id === S.engine.activeId); c.tile.setAttribute('aria-pressed', String(c.id === S.engine.activeId)); c.tile.classList.remove('main'); }
    stage.style.gridTemplateColumns = ''; stage.style.gridTemplateRows = '';
    const n = vis.length;
    if (!n) return;
    if (S.mode === 'focus' && n > 1) {
      const main = vis.find((c) => c.id === S.engine.activeId) || vis[0];
      const rest = vis.filter((c) => c !== main);
      // three to a row fill the width under the large picture; more than three share it, and one or two keep that size
      const k = Math.max(3, rest.length), wide = (stage.clientWidth - 28 - 12 * (k - 1)) / k;
      stage.style.gridTemplateRows = `minmax(0, 1fr) min(${Math.round(wide * 9 / 16) + 28}px, 34%)`;
      stage.style.gridTemplateColumns = `repeat(${k}, minmax(0, 1fr))`;
      main.tile.classList.add('main'); main.tile.style.gridColumn = '1 / -1'; main.tile.style.gridRow = '1';
      rest.forEach((c, i) => { c.tile.style.gridColumn = `${i + 1}`; c.tile.style.gridRow = '2'; });
    } else {
      const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
      const rows = Math.ceil(n / cols);
      stage.style.gridTemplateColumns = `repeat(${cols * 2}, minmax(0, 1fr))`;
      // each row is as tall as a 16:9 picture and its caption, so the name sits right under the picture
      const wide = (stage.clientWidth - 28 - 12 * (cols - 1)) / cols, tall = Math.max(60, Math.min(Math.round(wide * 9 / 16) + 28, Math.floor((stage.clientHeight - 14) / rows)));
      stage.style.gridTemplateRows = `repeat(${rows}, ${tall}px)`;
      vis.forEach((c, i) => {
        const r = Math.floor(i / cols);
        const inRow = Math.min(cols, n - r * cols);
        const startCol = 1 + (cols - inRow) + (i % cols) * 2;
        c.tile.style.gridColumn = `${startCol} / span 2`; c.tile.style.gridRow = `${r + 1}`;
      });
    }
    stage.dataset.mode = S.mode === 'focus' && n > 1 ? 'focus' : 'grid';
    $$('#mode-seg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.mode));
  }

  function setMode(m) { S.mode = m; menuState(); layoutStage(); savePrefs(); CC().update(); }

  // ---- captions ----------------------------------------------------------
  // Remembers the last "on" choice so the button and the C key restore it.
  function setCaptions(mode) {
    S.captions = mode;
    if (mode !== 'off') S._capLast = mode;
    updateTransport(); savePrefs(); CC().refresh();
    if (S.tab === 'playback') renderPanel();
  }
  function toggleCaptions() {
    if (S.captions && S.captions !== 'off') { setCaptions('off'); return; }
    setCaptions(S._capLast || 'active');
    if (!CC().hasTranscript()) toast('Captions come from the transcript. This case has none yet: make one in the Transcript tab.', 7000);
  }

  function selectCam(id) {
    const c = S.cams.find((x) => x.id === id);
    if (!c) return;
    if (!c.visible) { c.visible = true; S.engine.seek(S.engine.T, { precise: true }); }
    S.engine.setActive(id);
    S.syncSel = id;
    layoutStage();
    renderPanel();
    S.timeline && S.timeline.invalidate();
    savePrefs();
  }

  function toggleVisible(id) {
    const c = S.cams.find((x) => x.id === id);
    if (!c) return;
    const visCount = S.cams.filter((x) => x.visible).length;
    if (c.visible && visCount === 1) return;
    c.visible = !c.visible;
    if (!c.visible && S.engine.activeId === id) { const nx = S.cams.find((x) => x.visible); if (nx) S.engine.setActive(nx.id); }
    if (c.visible) S.engine.seek(S.engine.T, { precise: true });
    else { c.video.pause(); if (c.audio) c.audio.pause(); }
    layoutStage(); renderPanel(); savePrefs();
  }

  // ---- transport ---------------------------------------------------------
  function updateTransport() {
    menuState();
    $('#btn-play').setAttribute('aria-label', S.engine.playing ? 'Pause' : 'Play');
    S.timeline && S.timeline.describe();
    $('#btn-play').innerHTML = S.engine.playing ? I.pause(20) : I.play(20);
    $('#btn-back').innerHTML = I.frameBack(18);
    $('#btn-fwd').innerHTML = I.frameFwd(18);
    $$('#mode-seg button').forEach((b) => { b.innerHTML = b.dataset.mode === 'grid' ? I.grid(18) : I.focus(18); const on = b.dataset.mode === S.mode; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    const v = S.engine.volume;
    $('#vol-icon').innerHTML = v === 0 ? I.mute(18) : v < 0.5 ? I.speakerLow(18) : I.speaker(18);
    $('#vol').style.setProperty('--fill', v * 100 + '%');
    const cc = $('#btn-cc');
    if (cc) {
      cc.innerHTML = I.captions(19);
      const on = S.captions && S.captions !== 'off';
      cc.classList.toggle('on', !!on);
      cc.setAttribute('aria-pressed', on ? 'true' : 'false');
      cc.title = (on ? 'Hide captions' : 'Show captions') + '  C';
    }
  }

  let lastText = '';
  function onTime() {
    const T = S.engine.T;
    // The large clock is the time of day once that is set for the case, and elapsed time until then.
    // Thousandths show while paused, when the exact frame matters.
    const tod = NT().clockText(T), at = fmtTime(T), ms = S.engine.playing ? '' : fmtTime(T, true).slice(-4), of = 'of ' + fmtTime(S.engine.duration);
    const tc = [tod, at, ms, of].join();
    if (tc !== lastText) {
      lastText = tc;
      $('#timecode').textContent = tod || at;
      if (!tod && ms) { const s = document.createElement('small'); s.textContent = ms; $('#timecode').append(s); }
      $('#timecode-sub').textContent = tod ? `${at}${ms} ${of}` : of;
    }
    NT().onTime();
    for (const c of S.cams) {
      if (!c.visible || !c.tile) continue;
      const l = T - c.start;
      const cov = l >= 0 && l <= c.duration - 0.05;
      const timeEl = $('.t-time', c.tile);
      if (timeEl) timeEl.textContent = cov ? fmtTime(l) : '';
      if (c.tile.classList.contains('out') === cov) { c.tile.classList.toggle('out', !cov); nameTile(c); }
      if (!cov) { const e = $('.t-empty', c.tile); if (e) e.textContent = l < 0 ? `Starts in ${fmtTime(-l)}` : 'Recording ended'; }
    }
  }

  // Someone moving through the controls with Tab expects Space and the arrow keys to work the control they are on.
  // After a mouse click those keys belong to the video.
  let tabbing = false;
  document.addEventListener('keydown', (e) => { if (e.key === 'Tab') tabbing = true; }, true);
  document.addEventListener('pointerdown', () => { tabbing = false; }, true);
  const handBack = (el) => { if (!tabbing) el.blur(); };

  function initTransport() {
    $('#btn-play').onclick = () => S.engine.toggle();
    $('#btn-back').onclick = () => S.engine.step(-1);
    $('#btn-fwd').onclick = () => S.engine.step(1);
    $('#speed').onchange = (e) => { S.engine.setRate(parseFloat(e.target.value)); menuState(); handBack(e.target); };
    $('#vol').oninput = (e) => { S.engine.setVolume(parseFloat(e.target.value)); updateTransport(); };
    $('#vol').onchange = (e) => handBack(e.target);
    $$('#mode-seg button').forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });
    $('#btn-cc').onclick = toggleCaptions;
    $('#btn-mark').innerHTML = I.bookmark(17) + 'Mark';
    $('#btn-mark').onclick = () => NT().key('m');
    S.engine.on('time', onTime);
    S.engine.on('time', throttle(() => CC().update(), 90));
    S.engine.on('time', () => VZ().draw());
    S.engine.on('state', updateTransport);
    S.engine.on('active', () => { layoutStage(); renderPanel(); CC().update(); });
    S.engine.on('coverage', () => { onTime(); CC().update(); VZ().draw(true); });
    new ResizeObserver(() => { if (S.cams.length) { layoutStage(); VZ().draw(true); } }).observe($('#stage'));

    document.addEventListener('keydown', (e) => {
      if ($('#app').dataset.view !== 'workspace') return;
      const tag = (e.target.tagName || '').toLowerCase();
      if (typingIn(e.target)) return;
      const k = e.key;
      if (tabbing && (tag === 'input' ? /^(Arrow|Home$|End$|Page)/.test(k) : k === ' ' && e.target.closest('button, a, summary, [role=button]'))) return;
      const meta = e.metaKey || e.ctrlKey;
      if (meta && (k === 'f' || k === 'F')) { e.preventDefault(); menuDo({ cmd: 'findText' }); return; }
      if (meta && !e.shiftKey && (k === 'z' || k === 'Z')) { e.preventDefault(); undoNow('key'); return; }
      if (k === ' ') { e.preventDefault(); S.engine.toggle(); }
      else if (k === 'ArrowLeft') { e.preventDefault(); e.shiftKey ? S.engine.seek(S.engine.T - 1, { precise: true }) : S.engine.step(-1); }
      else if (k === 'ArrowRight') { e.preventDefault(); e.shiftKey ? S.engine.seek(S.engine.T + 1, { precise: true }) : S.engine.step(1); }
      else if (k === ',') S.engine.step(-1);
      else if (k === '.') S.engine.step(1);
      else if (k === 'j' || k === 'J') S.engine.seek(S.engine.T - 10, { precise: true });
      else if (k === 'l' || k === 'L') S.engine.seek(S.engine.T + 10, { precise: true });
      else if (k === 'Home') S.engine.seek(0, { precise: true });
      else if (k === 'g' || k === 'G') setMode(S.mode === 'grid' ? 'focus' : 'grid');
      else if (!meta && (k === 'c' || k === 'C')) toggleCaptions();
      else if (!meta && !e.altKey && /^[mio]$/i.test(k)) { e.preventDefault(); NT().key(k.toLowerCase()); }
      else if (!meta && /^[1-9]$/.test(k)) { const c = S.cams[parseInt(k, 10) - 1]; if (c) selectCam(c.id); }
    });
  }

  const typingIn = (el) => { const tag = ((el && el.tagName) || '').toLowerCase(); return (tag === 'input' && !['range', 'checkbox', 'radio', 'button'].includes(el.type)) || tag === 'select' || tag === 'textarea'; };

  // ---------- menus ----------
  // Undo can reach us twice for one press, from the key and from the menu that owns the same shortcut.
  let undid = { by: '', at: 0 };
  function undoNow(by) {
    if (undid.by && undid.by !== by && Date.now() - undid.at < 500) return;
    undid = { by, at: Date.now() };
    if (typingIn(document.activeElement)) document.execCommand('undo');
    else if (S.project && $('#app').dataset.view === 'workspace') window.BCS.undo.undo();
  }
  // Everything the menus can ask for (src/main/menus.js)
  const COMMANDS = {
    home: () => goHome(),
    exportTranscript: () => TX().exportWord(), exportNotes: () => NT().exportNotes(), exportReport: () => RP().exportWord(), exportAnalysis: () => window.BCS.findings.saveText(),
    findText: () => { selectTab('transcript'); setTimeout(() => { const q = $('#tr-q'); if (q) { q.focus(); q.select(); } }, 160); },
    tab: (t) => { if (t === S.tab) menuSent = ''; selectTab(t); },
    layout: () => setMode(S.mode === 'grid' ? 'focus' : 'grid'), captions: () => toggleCaptions(),
    play: () => S.engine.toggle(), frame: (n) => S.engine.step(n), skip: (s) => S.engine.seek(S.engine.T + s, { precise: true }), start: () => S.engine.seek(0, { precise: true }),
    rate: (r) => { S.engine.setRate(r); $('#speed').value = String(r); menuState(); }, camera: (id) => selectCam(id),
    mark: () => NT().key('m'), clipStart: () => NT().key('i'), clipEnd: () => NT().key('o'),
    timerEvent: () => { selectTab('timer'); window.BCS.findings.addNow(); },
  };
  function menuDo({ cmd, arg }) {
    if (cmd === 'undo') { undoNow('menu'); return; }
    if ($('#app').dataset.view === 'workspace' && S.project && Object.hasOwn(COMMANDS, cmd)) COMMANDS[cmd](arg);
  }
  // Tell the menus what to tick, dim and name. Sent only when something they show has changed.
  let menuSent = '';
  const menuState = debounce(() => {
    const open = $('#app').dataset.view === 'workspace' && !!S.project;
    const st = !open ? { open } : { open, tab: S.tab, mode: S.mode, captions: !!S.captions && S.captions !== 'off', rate: S.engine.rate, cams: S.cams.map((c) => ({ id: c.id, name: c.shortLabel })), active: S.engine.activeId,
      undo: window.BCS.undo.label(), marks: NT().numbered().length, transcript: TX().TR.lines.length > 0, reports: RP().ready() };
    const s = JSON.stringify(st);
    if (s !== menuSent) { menuSent = s; bcs.invoke('menu:state', st); }
  }, 120);
  window.BCS.menuState = menuState;

  // ---------- side panel ----------
  // Used less often while reviewing, so these eight share the Advanced menu. The first four are drawn by findings.js.
  const ANALYSIS = ['gaps', 'moments', 'timer', 'listening'];
  const ADVANCED = [...ANALYSIS, 'cameras', 'sync', 'playback', 'files'];
  function selectTab(t) {
    if (t !== S.tab) $('#panel').scrollTop = 0;
    S.tab = t;
    closeAdvanced();
    const adv = ADVANCED.includes(t);
    $$('#tabs [data-tab]').forEach((b) => { b.classList.toggle('on', b.dataset.tab === t); if (b.dataset.tab === t) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    $('#tab-advanced').classList.toggle('on', adv);
    VZ().marks();
    if (S.timeline) S.timeline.invalidate(); // timer events are drawn only while the Timer is open
    renderPanel(); menuState();
    if (t === 'transcript') { TX().TR.lastScroll = 0; TX().markNow(true); } // open at the line being spoken
  }

  // ---- the Advanced menu ----
  function closeAdvanced(refocus) {
    if ($('#adv-menu').hidden) return;
    $('#adv-menu').hidden = true; $('#tab-advanced').setAttribute('aria-expanded', 'false');
    if (refocus) $('#tab-advanced').focus();
  }
  function openAdvanced() {
    $('#adv-menu').hidden = false; $('#tab-advanced').setAttribute('aria-expanded', 'true');
    ($(`#adv-menu [data-tab="${S.tab}"]`) || $('#adv-menu [data-tab]')).focus();
  }
  function initAdvanced() {
    const btn = $('#tab-advanced'), menu = $('#adv-menu'), items = $$('[data-tab]', menu), rows = items.length / 2;
    $('#adv-chev').innerHTML = I.chevronDown(14); $('#adv-chev').style.display = 'inline-flex';
    btn.onclick = () => { if (menu.hidden) openAdvanced(); else closeAdvanced(true); };
    btn.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); openAdvanced(); } });
    // The arrow keys move through the menu here, not through the video. Every other key waits until it is closed.
    menu.addEventListener('keydown', (e) => {
      const i = items.indexOf(document.activeElement), n = items.length;
      const to = { ArrowDown: (i + 1) % n, ArrowUp: (i + n - 1) % n, ArrowRight: (i + rows) % n, ArrowLeft: (i + rows) % n, Home: 0, End: n - 1 }[e.key];
      if (to != null) { e.preventDefault(); items[to].focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeAdvanced(true); }
      else if (e.key === 'Tab') closeAdvanced(true);
      e.stopPropagation();
    });
    document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && !btn.contains(e.target)) closeAdvanced(); }, true);
  }

  const renderPanel = throttle(() => {
    const p = $('#panel');
    if (!S.project) return;
    menuState();
    if (ANALYSIS.includes(S.tab)) { window.BCS.findings.render(p); return; }
    const scroll = p.scrollTop;
    ({ cameras: panelCameras, transcript: (el) => TX().panel(el), report: (el) => RP().panel(el), notes: (el) => NT().panel(el), find: (el) => VZ().panel(el), sync: panelSync, playback: panelPlayback, files: panelFiles }[S.tab])(p);
    p.scrollTop = scroll;
  }, 120);

  function trackOpts(c) {
    const usable = c.group.tracks.filter((t) => !t.silent);
    return usable.length > 1 ? usable : [];
  }

  const seg = (id, opts, cur) => `<span class="mini-seg" id="${id}">${opts.map(([v, t]) => `<button data-v="${v}" class="${cur === v ? 'on' : ''}" aria-pressed="${cur === v}">${t}</button>`).join('')}</span>`;
  const advHead = (name, act = '') => `<div class="adv-head"><h2>${name}</h2>${act}</div>`;

  function panelCameras(p) {
    let h = `${advHead('Cameras')}<p class="hint" style="padding:14px 0 12px">Click a camera to hear it. Double-click a picture for a single view. Saved documents call the cameras by letter.</p>`;
    S.cams.forEach((c, i) => {
      const active = c.id === S.engine.activeId;
      const f = c.file;
      const sub = [`Camera ${c.letter} in documents`, c.group.officer ? c.group.unit : '', f.height ? `${f.height}p` : '', c.track ? c.track.friendly : 'no audio'].filter(Boolean).join(', ');
      h += `<div class="cam-row ${active ? 'active' : ''}" data-id="${c.id}"><b title="${i < 9 ? `Press ${i + 1} to hear this camera` : ''}">${i + 1}</b>
        <button class="cr-main" data-act="select" title="${esc(f.name)}"><span class="cr-name"><span class="cr-t">${esc(c.shortLabel)}</span>${active ? I.speaker(18) : ''}</span></button>
        <div class="cr-tools">${c.visible ? 'Shown' : 'Hidden'}<button class="icon-btn" data-act="vis" title="${c.visible ? 'Hide this camera' : 'Show this camera'}">${c.visible ? I.eye(19) : I.eyeOff(19)}</button></div>
        <div class="cr-sub">${esc(sub)}</div>`;
      const opts = [];
      if (c.group.files.length > 1) {
        opts.push(`<span>Angle<span class="mini-seg">${c.group.files.map((x) => `<button data-act="angle" data-v="${x.angle}" class="${x.angle === c.angle ? 'on' : ''}" title="${esc(x.name)}${x.derivative ? ' (re-encoded copy)' : ''}, ${x.width} × ${x.height}">${x.angle}${x.derivative ? '*' : ''}</button>`).join('')}</span></span>`);
      }
      const to = trackOpts(c);
      if (to.length) opts.push(`<span>Sound<span class="mini-seg">${to.map((t) => `<button data-act="track" data-v="${t.index}" class="${c.track && t.index === c.track.index ? 'on' : ''}">${esc(t.friendly)}</button>`).join('')}</span></span>`);
      if (opts.length) h += `<div class="cr-opts">${opts.join('')}</div>`;
      h += `</div>`;
    });
    h += `<button class="btn small" id="cams-add" style="margin-top:12px">${I.plus(12)} Add videos…</button><div class="hint" style="margin-top:6px">From any folder. Or drop them on this window.</div>`;
    const key = (k, what) => `<span class="kbd">${k}</span><span>${what}</span>`;
    h += `<div class="section-label group-title">Keyboard</div><div class="keys">
      ${key('Space', 'Play or pause')}${key('← →', 'One frame')}
      ${key(`${window.BCS_KEYS.shift} ← →`, 'One second')}${key('J  L', 'Ten seconds')}
      ${key('1 to 9', 'Camera and sound')}${key('G', 'Grid or single view')}
      ${key('M', 'Mark this moment')}${key('I  O', 'Clip start and end')}
      ${key('C', 'Captions')}${key(`${window.BCS_KEYS.mod}Z`, 'Undo')}
      ${key(`${window.BCS_KEYS.mod}+  −`, 'Larger or smaller text')}${key(`${window.BCS_KEYS.mod}0`, 'Normal text size')}
      ${key('Tab', 'Next button; Space presses it')}</div>
      <p class="hint" style="margin:12px 0 4px">While you correct a transcript line:</p><div class="keys">
      ${key(`${window.BCS_KEYS.mod}J`, 'Hear the line again')}${key(`${window.BCS_KEYS.mod}K`, 'Play or pause')}</div>`;
    p.innerHTML = h;
    $('#cams-add').onclick = () => addVideos();
    $$('.cam-row', p).forEach((row) => {
      const id = row.dataset.id;
      row.addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]'); if (!b) return;
        const act = b.dataset.act;
        if (act === 'select') selectCam(id);
        else if (act === 'vis') toggleVisible(id);
        else if (act === 'angle') changeAngle(id, b.dataset.v);
        else if (act === 'track') changeTrack(id, parseInt(b.dataset.v, 10));
      });
    });
  }

  function showShortcuts() {
    if ($('#app').dataset.view !== 'workspace') { toast('Open a case first. The list of keys is under Advanced, Cameras.', 6000); return; }
    selectTab('cameras');
    setTimeout(() => { const k = $('#panel .keys'); if (k) k.previousElementSibling.scrollIntoView({ block: 'center' }); }, 160);
  }

  function changeAngle(id, angle) {
    const c = S.cams.find((x) => x.id === id); if (!c || c.angle === angle) return;
    S.engine.setAngle(id, angle);
    S.timeline.invalidate(); renderPanel(); savePrefs();
  }
  function changeTrack(id, idx) {
    const c = S.cams.find((x) => x.id === id); if (!c) return;
    S.engine.setTrack(id, idx);
    c.env = c.track.env; c.envHop = c.track.envHop;
    S.timeline.invalidate(); renderPanel(); savePrefs();
  }

  // ---- sync tab ----
  function qualityBadge(g) {
    const q = g.syncQuality || {};
    const [cls, text] = { reference: ['', 'Reference for the others'], strong: ['', 'Matched by sound'], moderate: ['warn', 'Matched, but check it by eye'], weak: ['bad', 'Weak match. Check it by eye'], estimate: ['bad', 'Estimated from the file name'] }[q.level] || ['', ''];
    return `<span class="badge ${cls}">${text}</span>`;
  }

  function nudgeCam(id, secs) {
    const c = S.cams.find((x) => x.id === id); if (!c) return;
    const cur = (S.project.nudges || {})[id] || 0;
    const next = Math.round((cur + secs) * 10000) / 10000;
    S.project.nudges = S.project.nudges || {};
    if (Math.abs(next) < 1e-6) delete S.project.nudges[id]; else S.project.nudges[id] = next;
    c.start = c.group.start + (S.project.nudges[id] || 0);
    S.engine.setStart(id, c.start);
    S.timeline.invalidate();
    bcs.invoke('project:setNudge', S.project.id, id, S.project.nudges[id] || 0);
    renderPanel();
  }

  function panelSync(p) {
    const sync = S.project.sync || { edges: [], residuals: [] };
    const worst = Math.max(0, ...(sync.residuals || []).map((r) => Math.abs(r.ms)));
    let h = `${advHead('Sync', '<button class="btn ghost" id="reanalyze" title="Reads every file again and recomputes the sync">Re-analyze</button>')}
      <div class="say"><p>Cameras are lined up by matching what they hear. Each match is checked at many points across the recording.</p>
      <p>${(sync.residuals || []).length ? `Independent matches agree to within ${worst < 1 ? 'one millisecond' : `${worst.toFixed(0)} milliseconds`}. ` : ''}Re-analyze reads every file again.</p></div>
      <div class="band sync-cols"><span>Camera</span><span>Starts at</span><span>Points matched</span><span>Agreement</span></div>`;
    S.cams.forEach((c) => {
      const g = c.group; const q = g.syncQuality || {};
      const nudge = (S.project.nudges || {})[c.id] || 0;
      const sel = S.syncSel === c.id && g.syncMethod !== 'reference';
      h += `<div class="sync-row" data-id="${c.id}"><div class="sync-cols"><b>${esc(c.shortLabel)}</b><span>${fmtTime(c.start, true)}</span><span>${q.agree != null ? `${q.agree} of ${q.total}` : ''}</span><span>${q.spreadMs != null ? `±${q.spreadMs} ms` : ''}</span></div>
        <div class="row"><span>${qualityBadge(g)}${q.driftPpm != null && Math.abs(q.driftPpm) > 20 ? `<span class="badge">, clock drift ${q.driftPpm} ppm</span>` : ''}</span>${g.syncMethod !== 'reference' ? `<button class="btn ghost" data-act="adj" aria-expanded="${sel}">${sel ? 'Done adjusting' : 'Adjust'}</button>` : ''}</div>`;
      if (sel) {
        h += `<div class="nudge">
          <button data-n="${-FRAME}" title="Move this camera earlier by one frame">−1 frame</button><button data-n="-0.01">−10 ms</button><button data-n="-0.001">−1 ms</button>
          <button data-n="0.001">+1 ms</button><button data-n="0.01">+10 ms</button><button data-n="${FRAME}">+1 frame</button></div>`;
      }
      if (nudge) h += `<div class="row" style="margin-top:8px"><span>Moved <b style="font-size:16px">${signedMs(nudge)}</b> by hand</span><button class="btn ghost" data-act="reset">Reset</button></div>`;
      h += `</div>`;
    });
    p.innerHTML = h;
    $$('.sync-row', p).forEach((row) => {
      const id = row.dataset.id;
      row.addEventListener('click', (e) => {
        const n = e.target.closest('[data-n]');
        if (n) return nudgeCam(id, parseFloat(n.dataset.n));
        const a = e.target.closest('[data-act]');
        if (!a) return;
        if (a.dataset.act === 'adj') { S.syncSel = S.syncSel === id ? null : id; renderPanel(); }
        if (a.dataset.act === 'reset') { const cur = (S.project.nudges || {})[id] || 0; nudgeCam(id, -cur); }
      });
    });
    $('#reanalyze').onclick = () => { S.engine.pause(); openFolder(S.project.selection || S.project.folder, { force: true }); };
  }

  // ---- playback tab ----
  function verdict(ms) { return ms < 250 ? ['', 'fast'] : ms < 800 ? ['warn', 'slowish'] : ['bad', 'slow']; }

  function panelPlayback(p) {
    const built = S.cams.filter((c) => c.file.proxyUrl).length;
    const running = Object.values(S.proxy).some((x) => x.state === 'running' || x.state === 'queued');
    const hasSpk = !!(S.tr && Object.keys(S.tr.spk || {}).length);
    let h = `${advHead('Playback')}<div class="section-label group-title">Captions</div>
      <div class="set-row"><span>Show captions</span>${seg('cc-mode', [['off', 'Off'], ['active', 'Audible camera'], ['all', 'Every camera']], S.captions || 'off')}</div>
      <div class="set-row"><span>Show who is speaking</span><button class="toggle ${S.capSpeakers ? 'on' : ''}" id="cc-spk" aria-label="Show who is speaking" aria-pressed="${!!S.capSpeakers}"></button></div>
      <div class="set-row"><span>Text size</span>${seg('cc-size', [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']], S.capSize || 'm')}</div>
      <p class="hint">${CC().hasTranscript() ? '' : 'This case has no transcript yet. Make one in the Transcript tab and captions will appear. '}Captions are drawn on screen only; nothing is added to the video or to any file. Each camera shows what its own microphone picked up, with your corrections. Timing is good to about a second. ${hasSpk || !S.capSpeakers ? '' : 'Speakers have not been detected for this case yet (Transcript tab), so no names are shown. '}A name appears only after you give a voice to a person. Other voices show as “Speaker N (unconfirmed)”, which is a guess from the sound, not an identification. Underlined words are low-confidence. Always check against the audio.</p>`;
    const allBuilt = built === S.cams.length;
    h += `<div class="section-label group-title" style="padding-top:22px"><span>Speed and local copies</span><span class="acts">${built && !running ? '<button class="btn ghost" id="proxy-clear">Remove copies</button>' : ''}<button class="btn ghost" id="bench" ${S.benchRunning ? 'disabled' : ''}>${S.benchRunning ? 'Measuring…' : S.bench ? 'Test again' : 'Test speed'}</button></span></div>
      <p class="hint" style="padding-bottom:10px">Smaller copies on this computer make jumping around fast when the evidence drive is slow. They are 720p. Turn them off to see the full-resolution originals. Your original files are never changed.</p>
      ${S.proxyPlan && S.proxyPlan.blocked && built < S.cams.filter((c) => c.visible).length ? `<p class="warn" style="padding-bottom:10px">Not built automatically: copies for ${S.proxyPlan.n} cameras would use about ${bytes(S.proxyPlan.est)}, and this computer has ${bytes(S.proxyPlan.free)} free. Hide cameras you don’t need (Advanced, Cameras) and build only for the rest.</p>` : ''}
      <div class="set-row"><span>Use local copies when available</span><button class="toggle ${S.useProxies ? 'on' : ''}" id="proxy-toggle" aria-label="Use local copies" aria-pressed="${!!S.useProxies}"></button></div>
      <div class="set-row"><span>Prepare them automatically</span><button class="toggle ${S.autoProxies ? 'on' : ''}" id="proxy-auto" aria-label="Prepare local copies automatically" aria-pressed="${!!S.autoProxies}"></button></div>
      <div class="band play-cols"><span>Camera</span><span>Local copy</span><span>Time to jump</span></div>`;
    for (const c of S.cams) {
      const st = S.proxy[`${c.id}_${c.angle}`], r = (S.bench || []).find((x) => x.id === c.id), [cls, word] = r ? verdict(r.median) : ['', ''];
      const copy = c.file.proxyUrl ? 'Ready' : st && st.state === 'running' ? Math.round(st.pct * 100) + '%' : st && st.state === 'queued' ? 'Waiting' : st && st.state === 'error' ? 'Failed' : 'None';
      h += `<div class="play-cols"><span>${esc(c.shortLabel)}</span><span>${copy}</span><span class="badge ${cls}">${r ? `${Math.round(r.median)} ms, ${word}` : 'Not measured'}</span></div>`;
    }
    if (proxiesBusy()) h += `<div style="padding-top:12px">${P.html('proxy')}</div>`;
    h += `<div class="row" style="padding-top:14px"><span class="hint">${S.bench ? `Time to jump is the median of several random jumps${S.bench.some((r) => r.proxy) ? ', measured on local copies' : ''}. ` : ''}Using ${bytes(S.project.cacheBytes || 0)} on this computer.</span>${running ? '<button class="btn small" id="proxy-cancel">Cancel</button>' : allBuilt ? '' : `<button class="btn small primary" id="proxy-build">${built ? 'Build missing copies' : 'Build local copies'}</button>`}</div>`;
    p.innerHTML = h;
    $$('#cc-mode button').forEach((b) => { b.onclick = () => setCaptions(b.dataset.v); });
    $('#cc-spk').onclick = () => { S.capSpeakers = !S.capSpeakers; savePrefs(); CC().refresh(); renderPanel(); };
    $$('#cc-size button').forEach((b) => { b.onclick = () => { S.capSize = b.dataset.v; savePrefs(); CC().refresh(); renderPanel(); }; });
    const bench = $('#bench'); if (bench) bench.onclick = runBenchmark;
    $('#proxy-toggle').onclick = () => { S.useProxies = !S.useProxies; S.engine.setProxyMode(S.useProxies); savePrefs(); renderPanel(); };
    $('#proxy-auto').onclick = () => { S.autoProxies = !S.autoProxies; savePrefs(); renderPanel(); };
    const pb = $('#proxy-build'); if (pb) pb.onclick = buildProxies;
    const pc = $('#proxy-cancel'); if (pc) pc.onclick = () => bcs.invoke('proxy:cancel');
    const pr = $('#proxy-clear'); if (pr) pr.onclick = async () => { await bcs.invoke('proxy:remove', S.project.id); await refreshProject(); S.useProxies = false; S.engine.setProxyMode(false); renderPanel(); };
  }

  // Local copies only for the cameras being watched, never all of a large case, and never when
  // they would take a big share of the disk. (A 20-camera case needs tens of gigabytes.)
  async function buildProxies() {
    const { id } = S.project;
    for (const c of S.cams) if (c.visible && !c.file.proxyUrl) await bcs.invoke('proxy:build', id, c.id, c.angle);
  }

  // Tell the reviewer about audio tracks that couldn't be read, so a missing microphone isn't silently overlooked.
  // The Files tab and the title bar keep saying so after the notice is gone.
  const unheardTracks = (project) => (project.groups || []).flatMap((g) => (g.skippedAudio || []).map((a) => ({ g, a, what: [a.codecTag && `format "${a.codecTag}"`, a.handler && `labelled "${a.handler}"`].filter(Boolean).join(', ') })));
  function skippedAudioNote(project) {
    const items = unheardTracks(project).map(({ g, a, what }) => `${g.label.split(', ')[0]}: ${a.friendly}${what ? ` (${what})` : ''}`);
    if (!items.length) return '';
    const shown = items.slice(0, 3).join('; ') + (items.length > 3 ? `; and ${items.length - 3} more` : '');
    return `${items.length} audio track${items.length === 1 ? ' is' : 's are'} in a format this app can’t read and ${items.length === 1 ? 'was' : 'were'} left out: ${shown}. The other tracks work normally. Listed under Advanced, Files.`;
  }

  async function maybeAutoProxies() {
    const project = S.project;
    if (!S.autoProxies || !project) return;
    const missing = S.cams.filter((c) => c.visible && !c.file.proxyUrl);
    if (!missing.length) return;
    const est = missing.reduce((a, c) => a + (c.file.duration || 0) * 5e6 / 8 * 1.15, 0);
    const { free } = await bcs.invoke('disk:free');
    if (S.project !== project) return;
    S.proxyPlan = { est, free, n: missing.length, blocked: est > 8e9 || free - est < 25e9 };
    if (S.proxyPlan.blocked) {
      toast(`Local copies for ${missing.length} cameras would use about ${bytes(est)} (${bytes(free)} free), so they weren’t built automatically. See Advanced, Playback.`, 10000);
      if (S.tab === 'playback') renderPanel();
      return;
    }
    buildProxies();
  }

  // Work goes on for a case that is no longer on screen; its messages are not about this one.
  const isOpen = (m) => !!S.project && m.projectId === S.project.id;

  async function refreshProject() {
    const project = S.project; if (!project) return;
    const fresh = await bcs.invoke('project:get', project.id);
    if (!fresh || S.project !== project) return;
    S.project.cacheBytes = fresh.cacheBytes;
    for (const c of S.cams) {
      const g = fresh.groups.find((x) => x.id === c.id);
      for (const f of g.files) { const mine = c.group.files.find((x) => x.angle === f.angle); if (mine) { mine.proxyUrl = f.proxyUrl; mine.hash = f.hash; } }
    }
  }

  async function runBenchmark(auto = false, count = 6) {
    if (S.benchRunning) return;
    S.benchRunning = true; renderPanel();
    const res = await S.engine.benchmarkSeeks(count);
    S.benchRunning = false; S.bench = res;
    renderPanel();
    return res;
  }
  async function autoBenchmark() {
    if (S.engine.playing || S.autoBenched) return;
    S.autoBenched = true;
    const res = await runBenchmark(true, 3);
    if (!res) return;
    const slow = res.filter((r) => r.median >= 800);
    if (slow.length && !S.useProxies) toast(`Seeking on ${slow.map((r) => (S.cams.find((c) => c.id === r.id) || {}).shortLabel || r.label).join(', ')} is slow. Local copies would help: see Advanced, Playback.`, 7000);
  }

  bcs.on('proxy:progress', async (m) => {
    if (!isOpen(m)) return;
    if (!proxiesBusy()) { // a new batch: earlier copies are not part of it
      for (const k of Object.keys(S.proxy)) if (S.proxy[k].state !== 'error') delete S.proxy[k];
      P.start('proxy');
    }
    S.proxy[`${m.groupId}_${m.angle}`] = m;
    measureProxies();
    if (m.state === 'done') {
      await refreshProject();
      S.engine.setProxyMode(S.useProxies);
    }
    if (m.state === 'error') toast('Could not build a local copy: ' + (m.error || 'unknown error'), 6000);
    updateStatus();
    if (S.tab === 'playback') renderPanel();
  });

  // ---- files tab ----
  function panelFiles(p) {
    const hs = S.hash;
    const all = S.project.groups.reduce((t, g) => t + g.files.reduce((n, f) => n + f.size, 0), 0);
    let h = `${advHead('Files')}<div class="card">${window.BCS.integrity.html(hs.running)}
      ${hs.running ? `<h4 style="margin-top:14px">Fingerprinting ${bytes(all)}…</h4>${P.html('hash')}<div style="margin-top:10px"><button class="btn small" id="hash-cancel">Stop</button></div>` : ''}
      <p class="hint" style="margin-top:14px">Your originals are opened read-only. A fingerprint (SHA-256) of each file lets you show later that nothing changed. Checking reads every file, which can take a while on a network drive.</p></div>`;
    const WHY = {
      unreadable: 'Could not be read. The file may be damaged, incomplete, or still copying.',
      format: 'This app does not open this video format.',
      depth: 'Subfolder too deep to search. Open it separately if it holds video.',
      folder: 'This folder could not be opened, so any video in it is missing here.',
      missing: 'Not found at this location.',
    };
    if ((S.project.skipped || []).length) h += `<div class="rule"></div><div class="section-label group-title">Not opened</div><p style="padding-bottom:10px">These are not part of the view, the sync or the transcript.</p>${S.project.skipped.map((x) => `<div class="file" data-path="${esc(x.path)}"><div class="row"><div class="f-name">${esc(x.name)}</div><button class="btn ghost" data-act="reveal">Show in folder</button></div><div class="f-meta">${WHY[x.reason] || ''}${x.detail ? ' ' + esc(x.detail) : ''}</div></div>`).join('')}`;
    const unheard = unheardTracks(S.project);
    if (unheard.length) h += `<div class="rule"></div><div class="section-label group-title" id="files-unheard">Sound not readable</div><p style="padding-bottom:10px">This app can’t read the format of these sound tracks. What they recorded is not played, not used for the sync and not in the transcript. The picture and the other tracks of the same file work normally.</p>${unheard.map(({ g, a, what }) => {
      const cam = S.cams.find((c) => c.id === g.id), f = g.files.find((x) => x.name === a.file);
      return `<div class="file" data-path="${esc(f ? f.path : '')}"><div class="row"><div class="f-name">${esc(a.friendly)}</div>${f ? `<button class="btn ghost" data-act="reveal">Show in folder</button>` : ''}</div><div class="f-meta">${cam ? `${esc(cam.shortLabel)}, ` : ''}${esc(a.file)}${what ? `, ${esc(what)}` : ''}</div></div>`;
    }).join('')}`;
    h += '<div class="rule"></div>';
    for (const g of S.project.groups) {
      const cam = S.cams.find((c) => c.id === g.id);
      for (const f of g.files) {
        const live = hs.files[f.path];
        const hash = (live && live.sha256) || (f.hash && f.hash.sha256);
        const flags = [];
        if (f.derivative) flags.push('<span class="badge warn" title="This file was re-encoded after it left the camera system">Re-encoded copy</span>');
        if (f.variableFrameRate) flags.push('<span class="badge">Variable frame rate</span>');
        if (f.added) flags.push('<span class="badge" title="Added to this case after the first import">Added</span>');
        if (!f.exists) flags.push('<span class="badge bad">Missing</span>');
        h += `<div class="file" data-path="${esc(f.path)}">
          <div class="row"><div class="f-name">${esc(f.name)}</div><button class="btn ghost" data-act="reveal">Show in folder</button></div>
          <div class="f-meta">${esc(cam.shortLabel)}, ${g.files.length > 1 ? `angle ${f.angle}, ` : ''}${f.width} × ${f.height}, ${esc((f.codec || '').toUpperCase())}, ${bytes(f.size)}, ${fmtTime(f.duration)}</div>
          ${flags.length ? `<div class="acts">${flags.join('')}</div>` : ''}
          ${live && live.state === 'running' ? `<div class="progress"><div style="width:${Math.round((live.pct || 0) * 100)}%"></div></div>` : ''}
          ${hash ? `<div class="f-hash">SHA-256 ${hash}</div>` : ''}
          ${f.added ? '<button class="btn small ghost" data-act="unadd" style="margin-top:8px">Remove from case…</button>' : ''}
        </div>`;
      }
    }
    p.innerHTML = h;
    window.BCS.integrity.bind(p);
    const hsb = $('#hash-start'); if (hsb) hsb.onclick = () => { S.hash = { running: true, overall: 0, files: {} }; P.start('hash'); bcs.invoke('hash:start', S.project.id); renderPanel(); };
    const hcb = $('#hash-cancel'); if (hcb) hcb.onclick = () => bcs.invoke('hash:cancel');
    $$('.file [data-act=unadd]', p).forEach((b) => {
      b.onclick = () => {
        const file = b.closest('.file').dataset.path;
        const box = document.createElement('div'); box.className = 'inline-confirm'; box.style.marginTop = '8px'; box.style.flexWrap = 'wrap';
        box.innerHTML = '<span>Take this video out of the case? The file is not touched, and work on it comes back if you add it again.</span><button class="btn small ghost">Keep</button><button class="btn small primary">Remove</button>';
        const [keep, go] = $$('button', box);
        keep.onclick = () => box.replaceWith(b);
        go.onclick = () => { go.disabled = true; removeAdded(file); };
        b.replaceWith(box); keep.focus();
      };
    });
    $$('.file [data-act=reveal]', p).forEach((b) => { b.onclick = () => bcs.invoke('shell:reveal', b.closest('.file').dataset.path); });
  }

  bcs.on('hash:progress', (m) => {
    if (!isOpen(m)) return;
    const hs = S.hash;
    if (m.path) hs.files[m.path] = Object.assign(hs.files[m.path] || {}, m);
    if (m.overall != null) { hs.overall = m.overall; P.update('hash', m.overall, 1, { skip: m.state === 'cached' }); }
    if (m.state === 'finished' || m.state === 'cancelled') { hs.running = false; refreshProject().then(() => { if (S.tab === 'files') renderPanel(); }); }
    else hs.running = true;
    if (S.tab === 'files') renderPanel();
  });

  // ---------- boot ----------
  // Unless the reviewer has dragged it to a height, the timeline is as tall as its cameras need (up to eight).
  function fitTimeline() {
    let own = null; try { own = localStorage.getItem('bcs.timelineHeight'); } catch (_) { /* ignore */ }
    if (!own && S.timeline) $('.stage-col').style.setProperty('--tl-h', S.timeline.fitHeight() + 'px');
  }
  // Drag the bar above the timeline to make it taller or shorter (double-click: fit every camera).
  function initResizer() {
    const h = $('#tl-resizer'), col = $('.stage-col'), wrap = $('.timeline-wrap');
    if (!h || !col) return;
    const clampH = (v) => Math.max(90, Math.min(v, window.innerHeight - 44 - 260));
    const apply = (v, save) => {
      col.style.setProperty('--tl-h', Math.round(v) + 'px');
      if (save) { try { localStorage.setItem('bcs.timelineHeight', String(Math.round(v))); } catch (_) { /* ignore */ } }
    };
    try { const s = parseInt(localStorage.getItem('bcs.timelineHeight') || '0', 10); if (s) apply(clampH(s), false); } catch (_) { /* ignore */ }
    let startY = 0, startH = 0, active = false;
    h.addEventListener('pointerdown', (e) => { active = true; startY = e.clientY; startH = wrap.getBoundingClientRect().height; h.setPointerCapture(e.pointerId); h.classList.add('drag'); e.preventDefault(); });
    h.addEventListener('pointermove', (e) => { if (active) apply(clampH(startH + (startY - e.clientY)), false); });
    const end = (e) => { if (!active) return; active = false; h.classList.remove('drag'); apply(wrap.getBoundingClientRect().height, true); };
    h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
    h.addEventListener('dblclick', () => { col.style.removeProperty('--tl-h'); try { localStorage.removeItem('bcs.timelineHeight'); } catch (_) { /* ignore */ } fitTimeline(); });
    window.addEventListener('resize', () => { const cur = wrap.getBoundingClientRect().height; if (cur > window.innerHeight * 0.62) apply(clampH(window.innerHeight * 0.6), false); });
  }

  function init() {
    // the timeline is drawn on a canvas, so it must be re-measured once the typefaces have loaded
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (S.timeline && S.cams.length) S.timeline.setCams(S.cams); });
    initWelcome();
    initTransport();
    initResizer();
    $$('#tabs [data-tab]').forEach((b) => { b.onclick = () => selectTab(b.dataset.tab); });
    initAdvanced();
    $('#proc-cancel').onclick = cancelOpening;
    bcs.on('menu:shortcuts', showShortcuts);
    bcs.on('menu:do', menuDo);
    renderTitlebar();
    window.BCS.app = { S, openFolder, addVideos, goHome, setMode, selectTab, selectCam, runBenchmark, hms, toast };
    window.BCS.ctx = { S, hms, toast, debounce, selectCam, selectTab, renderPanel, tm: fmtTime, refreshTime: onTime, savePrefs };
    if (bcs.autotest) window.BCS.autotestReady = true;
  }
  init();
})();
