'use strict';
// Advanced, Files: re-check the originals against the first fingerprint recorded for each, and save a report in Word.
(function () {
  const bcs = window.bcs;
  const C = () => window.BCS.ctx;
  const NT = () => window.BCS.notes;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const when = (t) => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const RESULT = {
    match: 'Match', changed: 'DOES NOT MATCH', missing: 'File not found', unreadable: 'Could not be read',
    new: 'First fingerprint recorded in this check', notincase: 'No longer part of this case (not checked)',
  };
  let run = null, err = '';

  const last = () => { const c = NT().N.checks; return c && c.length ? c[c.length - 1] : null; };
  const count = (r, s) => r.results.filter((x) => x.status === s).length;

  function html(hashing) {
    if (run && run.id === C().S.project.id) return `<h4>Re-checking…</h4><div class="progress"><div style="width:${Math.round(run.overall * 100)}%"></div></div><div class="row" style="margin-top:10px"><span class="hint">${Math.round(run.overall * 100)}%, ${esc(run.name || '')}</span><button class="btn small" id="vf-stop">Stop</button></div>`;
    const r = last();
    let h = '';
    if (r) {
      const bad = r.results.filter((x) => ['changed', 'missing', 'unreadable'].includes(x.status)), ok = count(r, 'match'), nu = count(r, 'new');
      h += bad.length ? `<div class="verdict bad" style="font-size:26px;line-height:32px">${bad.length} file${bad.length === 1 ? '' : 's'} did not pass</div>${bad.map((x) => `<p>${esc(x.name)}: ${RESULT[x.status].toLowerCase()}</p>`).join('')}`
        : ok ? `<div class="verdict">${nu || r.results.length > ok ? `${ok} file${ok === 1 ? '' : 's'} matched` : ok === 1 ? 'The file matched' : `All ${ok} files matched`}</div>` : `<div class="verdict">${nu} fingerprint${nu === 1 ? '' : 's'} recorded</div>`;
      if (nu) h += `<p>${nu} file${nu === 1 ? '' : 's'} had no earlier fingerprint, so one was recorded.</p>`;
      h += `<p>Checked ${when(r.finishedAt)}</p>`;
    } else h += '<p>A re-check reads every file again and compares it with the first fingerprint recorded for it.</p>';
    if (err) h += `<p class="bad">${esc(err)}</p>`;
    return h + `<div class="acts" style="margin-top:14px"><button class="btn primary" id="vf-go" ${hashing || run ? 'disabled' : ''}>${r ? 'Re-check again' : 'Re-check originals'}</button>${r ? '<button class="btn ghost" id="vf-doc" style="font-weight:700;color:var(--text)">Report to Word…</button>' : ''}<button class="btn ghost" id="hash-start" style="font-weight:700;color:var(--text)" ${hashing || run ? 'disabled' : ''}>Fingerprint originals</button></div>`;
  }
  function bind(p) {
    const on = (s, fn) => { const e = p.querySelector(s); if (e) e.onclick = fn; };
    on('#vf-go', start); on('#vf-stop', () => bcs.invoke('verify:cancel')); on('#vf-doc', report);
  }
  async function start() {
    const S = C().S, id = S.project.id;
    run = { overall: 0, id }; err = ''; C().renderPanel();
    await bcs.invoke('verify:start', id);
    run = null;
    if (S.project && S.project.id === id) { await NT().load(); C().renderPanel(); }
  }
  function report() {
    const S = C().S, r = last(); if (!r) return;
    return NT().saveDoc(`Fingerprint report - ${S.project.name}.docx`, { title: 'File fingerprint report', footer: 'File fingerprint report', blocks: [
      { h: 'File fingerprint report' }, { p: `Case folder: ${S.project.name}` }, { p: `Location: ${S.project.folder}` },
      { p: `Checked: ${when(r.startedAt)} to ${when(r.finishedAt)}` },
      { p: 'A fingerprint (SHA-256) is a number calculated from everything in a file. If any part of the file changes, the fingerprint changes. Each file was read in full and compared with the first fingerprint this program recorded for it.' },
      { p: 'A match shows the file is the same as when it was first fingerprinted here. It does not show whether the file was changed before then.' },
      { p: `Result: ${Object.keys(RESULT).filter((k) => count(r, k)).map((k) => `${RESULT[k]}: ${count(r, k)}`).join('; ')}`, bold: true },
      ...r.results.flatMap((x) => [{ sub: x.name }, { table: { size: 18, cols: [{ label: 'Item', w: 24 }, { label: 'Detail', w: 76 }], rows: [
        ['Result', { t: RESULT[x.status], b: true }], ['Location', x.path], ...(x.movedFrom ? [['Earlier location', x.movedFrom]] : []), ...(x.size != null ? [['Size', `${x.size.toLocaleString()} bytes`]] : []),
        ...(x.first ? [['First fingerprint', { t: x.first, mono: true }], ['Recorded', when(x.firstAt)]] : []), ...(x.now ? [['Fingerprint now', { t: x.now, mono: true }], ['Read', when(x.at)]] : []),
      ] } }]),
    ] });
  }
  bcs.on('verify:progress', (m) => { if (!run) return; if (m.overall != null) run.overall = m.overall; if (m.name) run.name = m.name; if (m.state === 'error') err = 'The check stopped: ' + m.error; if (m.state === 'cancelled') err = 'The check was stopped, so no result was recorded.'; if (C().S.tab === 'files') C().renderPanel(); });

  window.BCS.integrity = { html, bind, report, start, running: () => !!run };
})();
