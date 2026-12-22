'use strict';
// Search every case on this computer at once. Opens over any screen (File, Search All Cases).
(function () {
  const bcs = window.bcs;
  const C = () => window.BCS.ctx;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const KIND = { camera: 'Camera', person: 'Speaker', bookmark: 'Bookmark' };
  let el = null, last = null, seq = 0;

  const mark = (text, q) => { const i = text.toLowerCase().indexOf(q.toLowerCase()); return i < 0 ? esc(text) : esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length)); };

  function close() { if (el) { el.remove(); el = null; } }
  function open() {
    if (el) { el.querySelector('input').focus(); return; }
    el = document.createElement('div'); el.className = 'sa-back';
    el.innerHTML = `<div class="sa" role="dialog" aria-label="Search all cases"><div class="sa-top"><input class="search" type="search" placeholder="Words, a speaker, an officer or a file name" spellcheck="false"><button class="btn small ghost" data-x>Close</button></div><div class="sa-list"></div></div>`;
    document.body.append(el);
    const inp = el.querySelector('input'), box = el.querySelector('.sa-list');
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); e.stopPropagation(); });
    el.addEventListener('mousedown', (e) => { if (e.target === el) close(); });
    el.querySelector('[data-x]').onclick = close;
    inp.oninput = C().debounce(() => run(inp.value, box), 300);
    box.onclick = (e) => { const b = e.target.closest('[data-c]'); if (b) go(last.cases[+b.dataset.c], b.dataset.h == null ? null : last.cases[+b.dataset.c].hits[+b.dataset.h]); };
    if (last) inp.value = last.query;
    render(box); inp.focus(); inp.select();
  }
  async function run(q, box) {
    const n = ++seq;
    if (q.trim().length < 2) { last = null; return render(box); }
    box.innerHTML = '<p class="hint">Searching…</p>';
    const r = await bcs.invoke('search:all', q.trim());
    if (n !== seq || !el) return;
    last = r; render(box);
  }
  function render(box) {
    if (!last) { box.innerHTML = '<p class="hint">Searches transcripts (with your corrections), speaker names, officers, file names and bookmarks in every case prepared on this computer. Nothing leaves this computer.</p>'; return; }
    const n = last.cases.length, hms = C().hms;
    let h = `<p class="hint">${n ? `Found in ${n} of ${last.searched} case${last.searched === 1 ? '' : 's'}.` : `Not found in ${last.searched} case${last.searched === 1 ? '' : 's'}.`}${last.incomplete.length ? ` ${last.incomplete.length} ${last.incomplete.length === 1 ? 'case is' : 'cases are'} not fully transcribed, so spoken words there may be missed: ${esc(last.incomplete.slice(0, 6).join('; '))}${last.incomplete.length > 6 ? '; and others' : ''}.` : ''}${last.failed.length ? ` ${last.failed.length} could not be read.` : ''}</p>`;
    last.cases.forEach((c, i) => {
      h += `<div class="sa-case"><button class="sa-name" data-c="${i}" ${c.reachable ? '' : 'disabled'}>${esc(c.name)}</button><span class="hint">${c.total} result${c.total === 1 ? '' : 's'}${c.reachable ? '' : ' · folder not found, so it can’t be opened'}</span>
        ${c.hits.map((x, j) => `<button class="sa-hit" data-c="${i}" data-h="${j}" ${c.reachable ? '' : 'disabled'}><span class="mono">${x.t != null && x.kind !== 'camera' ? hms(x.t) : ''}</span><span>${KIND[x.kind] ? `<em>${KIND[x.kind]}</em> ` : ''}${x.who ? `<b>${esc(x.who)}:</b> ` : ''}${mark(x.text, last.query)}${x.flag ? " <i>check audio</i>" : ""}${x.cam ? ` <i>${esc(x.cam)}</i>` : ''}</span></button>`).join('')}
        ${c.total > c.hits.length ? `<div class="hint">${c.total - c.hits.length} more in this case. Open it to see them all.</div>` : ''}</div>`;
    });
    box.innerHTML = h;
  }
  async function go(c, hit) {
    const q = last.query;
    close();
    const { S, openFolder, selectCam, selectTab } = window.BCS.app;
    if (!S.project || S.project.id !== c.id || document.querySelector('#app').dataset.view !== 'workspace') await openFolder(c.selection || c.folder);
    if (!S.project || S.project.id !== c.id) return;
    const cam = hit && S.cams.find((x) => x.id === hit.camId);
    if (cam) { selectCam(cam.id); S.engine.seek(Math.max(0, hit.kind === 'line' ? cam.start + hit.local - 1 : hit.t), { precise: true }); }
    if (hit && hit.kind === 'bookmark') selectTab('notes');
    else if (!hit || hit.kind !== 'camera') { window.BCS.transcript.TR.q = q; selectTab('transcript'); }
  }
  bcs.on('menu:searchAll', open);
  window.BCS.searchAll = { open, close, go, get last() { return last; } };
})();
