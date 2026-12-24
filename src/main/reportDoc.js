'use strict';
// Word export of the report-to-video check: a table with the report's words, the reviewer's mark, and video cites.
const D = require('docx');

const MARK = { supported: 'Supported', contradicted: 'Contradicted', notshown: 'Not shown' };
const COLOR = { supported: '2C7A5A', contradicted: 'A83A30', notshown: '8F6410' };
const FONT = 'Calibri';

// d: { caseName, report, reportHash, filter, counts: {supported, contradicted, notshown, unmarked}, cameras: [], rows: [{ n, page, ocr, text, status, note, moments: [{ time, cam, file, fileTime, quote, next }] }], notes: [] }
async function build(d) {
  const run = (text, o = {}) => new D.TextRun({ text: String(text), font: FONT, size: 20, ...o });
  const para = (runs, o = {}) => new D.Paragraph({ children: Array.isArray(runs) ? runs : [run(runs)], spacing: { after: 80 }, ...o });
  const widths = [600, 5000, 1500, 4600, 2700];
  const cell = (children, i, o = {}) => new D.TableCell({ children, width: { size: widths[i], type: D.WidthType.DXA }, margins: { top: 60, bottom: 60, left: 90, right: 90 }, ...o });
  const head = new D.TableRow({ tableHeader: true, cantSplit: true, children: ['#', 'Report says', 'Mark', 'Video', 'Notes'].map((t, i) => cell([para([run(t, { bold: true })])], i, { shading: { fill: 'E2E5E1', type: D.ShadingType.CLEAR, color: 'auto' } })) });
  const rows = d.rows.map((r) => new D.TableRow({ cantSplit: true, children: [
    cell([para(r.n != null ? String(r.n) : '–')], 0),
    cell([para(r.text), para([run([r.page != null ? `Report p. ${r.page}` : '', r.ocr ? 'text recognized from a scan' : ''].filter(Boolean).join(', '), { size: 17, color: '66717D' })])], 1),
    cell([para([run(MARK[r.status] || 'Not marked', { bold: !!r.status, color: COLOR[r.status] || '66717D' })])], 2),
    cell(r.moments.length ? r.moments.flatMap((m) => [
      para([run(`${m.time}  ${m.cam}`, { bold: true })], { spacing: { after: 0 } }),
      para([run(`${m.file} at ${m.fileTime}`, { size: 17, color: '66717D' })], { spacing: { after: m.quote ? 0 : 100 } }),
      ...(m.quote ? [para([run('Machine transcript: ', { size: 18, color: '66717D' }), run(`“${m.quote}”${m.next ? ` Then: “${m.next}”` : ''}`, { size: 18 })], { spacing: { after: 100 } })] : []),
    ]) : [para([run('No video time attached', { color: '66717D' })])], 3),
    cell((r.note || '').split('\n').map((t) => para(t)), 4),
  ] }));
  const c = d.counts;
  const doc = new D.Document({
    creator: 'BodyCamSync', title: 'Report-to-video check',
    sections: [{
      properties: { page: { size: { width: 12240, height: 15840, orientation: D.PageOrientation.LANDSCAPE }, margin: { top: 720, bottom: 720, left: 720, right: 720 } } },
      footers: { default: new D.Footer({ children: [new D.Paragraph({ alignment: D.AlignmentType.CENTER, children: [new D.TextRun({ font: FONT, size: 16, color: '66717D', children: ['Attorney work product. Page ', D.PageNumber.CURRENT, ' of ', D.PageNumber.TOTAL_PAGES] })] })] }) },
      children: [
        para([run('Report-to-video check', { bold: true, size: 32 })]),
        para([run('Attorney work product', { bold: true })]),
        para(`Case folder: ${d.caseName}`),
        para(`Report: ${d.report}${d.reportHash ? `  (SHA-256 ${d.reportHash})` : ''}`),
        para(`Marks: ${c.supported} supported, ${c.contradicted} contradicted, ${c.notshown} not shown, ${c.unmarked} not marked. This document lists: ${d.filter}.`),
        para('Times are hours:minutes:seconds from the start of the earliest camera, followed by the time in that camera’s own file.'),
        para('Marks and notes were made by the reviewer. Quoted video words are a machine transcript, good to about a second. Check each one against the recording before relying on it.'),
        ...d.notes.map((t) => para(t)),
        para(`Cameras: ${d.cameras.join('; ')}`, { spacing: { after: 200 } }),
        new D.Table({ rows: [head, ...rows], width: { size: 14400, type: D.WidthType.DXA }, columnWidths: widths, layout: D.TableLayoutType.FIXED }),
      ],
    }],
  });
  return D.Packer.toBuffer(doc);
}

module.exports = { build };
