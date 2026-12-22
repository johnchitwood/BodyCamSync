'use strict';
// Checks the report-to-video code: reading reports, page cites, statement splitting, suggestions, saving, Word export.
// Every name, report and transcript line here is made up.
//   node scripts/test-report.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { unzipSync, zipSync, strFromU8, strToU8 } = require('fflate');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-report-'));
const store = require('../src/main/store'); store.init(tmp);
const report = require('../src/main/report');
const { createIndex } = require('../src/renderer/reportMatch');
const split = (t) => report.sentences(t).map(([a, b]) => t.slice(a, b));

let failed = 0;
async function check(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 12).join('\n      ')}`); } }

// A small PDF written by hand: one array of lines per page.
function pdf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (const lines of pages) {
    let y = 740; let s = 'BT /F1 11 Tf\n';
    for (const l of lines) { if (l) s += `1 0 0 1 72 ${y} Tm (${l.replace(/([()\\])/g, '\\$1')}) Tj\n`; y -= 14; }
    s += 'ET';
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objs.length} 0 R >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n'; const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
const put = (name, data) => { const f = path.join(tmp, name); fs.writeFileSync(f, data); return f; };

(async () => {
  await check('sentences survive titles, streets, initials and times', () => {
    assert.deepStrictEqual(split('I spoke with Ofc. Smith and Sgt. J. Doe near Main St. in the lot. The driver denied it. At 11:14 p.m. Officer Smith arrived.'),
      ['I spoke with Ofc. Smith and Sgt. J. Doe near Main St. in the lot.', 'The driver denied it.', 'At 11:14 p.m. Officer Smith arrived.']);
    assert.deepStrictEqual(split('I parked on the shoulder of Oak Ave. I then walked up.'), ['I parked on the shoulder of Oak Ave.', 'I then walked up.']);
  });
  await check('an opening date and time stays with its sentence', () => {
    assert.strictEqual(split('On 12/01/2026 at approximately 11:14 p.m. I was on patrol. I saw a truck.').length, 2);
  });
  await check('a quotation is not cut in half', () => {
    assert.deepStrictEqual(split('He said, "I had two beers. That is all." I asked him to step out.'), ['He said, "I had two beers. That is all."', 'I asked him to step out.']);
  });

  const head = 'Example Police Department   Case 26-000123';
  const full = 'The vehicle came to a stop and I walked up to the driver side window and';
  const file = put('report.pdf', pdf([
    [head, '', 'Officer: Sample', 'Date: 12/01/2026', '', 'I was on patrol when I saw a truck fail to signal a turn at the light on Main', 'St. in Example City. I conducted a traffic stop.', '', full, 'Page 1 of 3'],
    [head, '', 'spoke with the driver about the reason for the stop at some length there.', 'He admitted to drinking two beers earlier in the evening at a friend house.', 'Page 2 of 3'],
    [head, 'Page 3 of 3'],
  ]));
  let r;
  await check('a PDF becomes statements with page cites', async () => {
    r = await report.importFile(file);
    const s = r.statements.filter((x) => x.kind === 'statement');
    assert.deepStrictEqual(s.map((x) => [x.page, x.text.slice(0, 24)]), [[1, 'I was on patrol when I s'], [1, 'I conducted a traffic st'], [1, 'The vehicle came to a st'], [2, 'He admitted to drinking ']]);
    assert.match(s[2].text, /window and spoke with the driver/); // continues over the page break
    assert.deepStrictEqual(r.statements.filter((x) => x.kind === 'entry').map((x) => x.text), ['Officer: Sample', 'Date: 12/01/2026']);
  });
  await check('left-out headers and pages without text are reported', () => {
    assert.deepStrictEqual(r.dropped.map((d) => d.count), [3, 3]);
    assert.deepStrictEqual(r.thinPages, [3]);
    assert.strictEqual(r.pageCount, 3);
  });
  await check('a scanned PDF is refused with a useful message', () => assert.rejects(report.importFile(put('scan.pdf', pdf([[], []]))), /probably a scan/));
  await check('Markdown keeps page numbers and recognized-text flags', async () => {
    const m = await report.importFile(put('r.md', '# report.pdf\n\n## Page 1\n\nThe driver was calm. I asked for his license.\n\n## Page 2 [OCR]\n\nHe gave me his **license** and an insurance card.\n'));
    const s = m.statements.filter((x) => x.kind === 'statement');
    assert.deepStrictEqual(s.map((x) => [x.page, !!x.ocr]), [[1, false], [1, false], [2, true]]);
    assert.deepStrictEqual(m.ocrPages, [2]);
    assert.strictEqual(s[2].text, 'He gave me his license and an insurance card.');
  });
  await check('Word files are read, without inventing page numbers', async () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>The driver said &#8220;no&#8221; &amp; walked </w:t></w:r><w:r><w:t xml:space="preserve">away. I waited.</w:t></w:r></w:p></w:body></w:document>';
    const w = await report.importFile(put('r.docx', Buffer.from(zipSync({ 'word/document.xml': strToU8(xml) }))));
    assert.deepStrictEqual(w.statements.map((s) => [s.page, s.text]), [[null, 'The driver said “no” & walked away.'], [null, 'I waited.']]);
    assert.strictEqual(w.pageCount, null);
  });

  const talk = [
    [5, 'Dispatch, I will be out with a gray pickup at Main and Third.'], [20, 'Hey, how are you doing tonight?'], [24, 'The reason I stopped you is you did not signal back there.'],
    [31, 'Do you have your license and insurance with you?'], [48, 'Where are you coming from tonight?'], [52, 'My buddy had a barbecue, I had like two beers.'], [90, 'Go ahead and step out of the truck for me.'],
    [130, 'I want you to follow the tip of my pen with just your eyes.'], [200, 'Nine steps heel to toe, then turn around.'], [260, 'The Vikings game was on, that was a rough one.'],
    [300, 'You have the right to remain silent.'], [304, 'Anything you say can be used against you in court.'], [400, 'I am not going to answer that without my lawyer here.'],
  ].map(([t, text]) => ({ t, text }));
  const ix = createIndex(talk);
  const first = (s) => { const x = ix.suggest(s)[0]; return x ? x.line.t : null; };
  await check('suggestions find the matching talk', () => {
    assert.strictEqual(first('He admitted to consuming two beers earlier in the evening.'), 52);
    assert.strictEqual(first('I read the defendant his Miranda rights.'), 300);
    assert.strictEqual(first('I administered the horizontal gaze nystagmus test.'), 130);
    assert.strictEqual(first('He then performed the walk-and-turn test.'), 200);
    assert.strictEqual(first('I explained the reason for the stop.'), 24);
  });
  await check('a quotation is matched and a changed quotation is called close, not the same', () => {
    assert.strictEqual(ix.suggest('He told me, "I am not going to answer that without my lawyer here."')[0].quote, 'same');
    const c = ix.suggest('He told me, "I am not going to answer that without my dad here."')[0];
    assert.deepStrictEqual([c.line.t, c.quote], [400, 'close']);
  });
  await check('nothing is suggested when nothing fits', () => {
    assert.deepStrictEqual(ix.suggest('His eyes were bloodshot and watery.'), []);
    assert.deepStrictEqual(createIndex([]).suggest('I read him his Miranda rights.'), []);
  });

  const id = 'abcdef123456';
  await check('marks are saved, and a damaged save falls back to the one before', () => {
    const d = { version: 1, active: r.id, reports: [r], marks: { [r.id]: { s1: { status: 'supported', moments: [] } } } };
    report.save(id, d);
    report.save(id, { ...d, marks: { [r.id]: { s1: { status: 'contradicted', moments: [] } } } });
    assert.strictEqual(report.load(id).data.marks[r.id].s1.status, 'contradicted');
    fs.writeFileSync(path.join(store.dir(id), 'reports.json'), '{"versi');
    const back = report.load(id);
    assert.strictEqual(back.data.marks[r.id].s1.status, 'supported');
    assert.match(back.problem, /previous save/);
    assert.ok(fs.readdirSync(store.dir(id)).some((f) => f.includes('.damaged-')));
  });
  await check('Word export holds the statement, mark, cite and note', async () => {
    const buf = await require('../src/main/reportDoc').build({
      caseName: 'Example', report: 'report.pdf', reportHash: 'ab12', filter: 'all statements', counts: { supported: 0, contradicted: 1, notshown: 0, unmarked: 0 }, cameras: ['A = Sample'], notes: [],
      rows: [{ n: 4, page: 2, text: 'He admitted to drinking.', status: 'contradicted', note: 'Never says this', moments: [{ time: '00:00:52', cam: 'Camera A', file: 'a.mp4', fileTime: '00:00:40', quote: 'None tonight' }] }],
    });
    const xml = strFromU8(unzipSync(new Uint8Array(buf))['word/document.xml']);
    for (const t of ['He admitted to drinking.', 'Contradicted', 'Report p. 2', '00:00:52', 'a.mp4 at 00:00:40', 'None tonight', 'Never says this']) assert.ok(xml.includes(t), 'missing: ' + t);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} report check(s) failed` : '\nAll report checks passed');
  process.exit(failed ? 1 : 0);
})();
