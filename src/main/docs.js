'use strict';
// Word documents (.docx) from a short list of blocks sent by the window:
//   { h: text } heading · { sub: text } small heading · { p: text, small, italic } · { pageBreak: true }
//   { table: { cols: [{ label, w }], rows: [[cell, …]] } }   cell = text or { t, b, i, mono }
const D = require('docx');

const FONT = 'Times New Roman';
const PAGE = 9360; // usable width of a letter page with one-inch margins, in twentieths of a point
const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const run = (c, size) => { const o = c && typeof c === 'object' ? c : { t: c }; return new D.TextRun({ text: clean(o.t), bold: !!o.b, italics: !!o.i, size, font: o.mono ? 'Consolas' : FONT }); };
const line = { style: D.BorderStyle.SINGLE, size: 4, color: 'BBBBBB' };
const none = { style: D.BorderStyle.NONE, size: 0, color: 'FFFFFF' };

function table(t) {
  const sum = t.cols.reduce((a, c) => a + c.w, 0);
  const widths = t.cols.map((c) => Math.round((c.w / sum) * PAGE));
  const cell = (c, i, head) => new D.TableCell({
    width: { size: widths[i], type: D.WidthType.DXA }, margins: { top: 30, bottom: 30, left: 60, right: 60 },
    borders: { top: none, left: none, right: none, bottom: head ? { ...line, color: '444444' } : line },
    children: String(c && typeof c === 'object' ? c.t : c == null ? '' : c).split('\n').map((s) => new D.Paragraph({ children: [run(c && typeof c === 'object' ? { ...c, t: s } : s, t.size || 20)] })),
  });
  return new D.Table({
    width: { size: PAGE, type: D.WidthType.DXA }, columnWidths: widths, layout: D.TableLayoutType.FIXED,
    rows: [new D.TableRow({ tableHeader: true, cantSplit: true, children: t.cols.map((c, i) => cell({ t: c.label, b: true }, i, true)) }),
      ...t.rows.map((r) => new D.TableRow({ cantSplit: true, children: r.map((c, i) => cell(c, i, false)) }))],
  });
}

function build({ title, blocks, footer, numberPages = true }) {
  const children = [];
  let breakNext = false;
  for (const b of blocks) {
    const pageBreakBefore = breakNext;
    if (b.pageBreak) { breakNext = true; continue; }
    if (b.h) children.push(new D.Paragraph({ pageBreakBefore, spacing: { after: 160 }, heading: D.HeadingLevel.HEADING_1, children: [new D.TextRun({ text: clean(b.h), bold: true, size: 28, font: FONT, color: '000000' })] }));
    else if (b.sub) children.push(new D.Paragraph({ pageBreakBefore, keepNext: true, spacing: { before: 200, after: 80 }, heading: D.HeadingLevel.HEADING_2, children: [new D.TextRun({ text: clean(b.sub), bold: true, size: 22, font: FONT, color: '000000' })] }));
    else if (b.p) children.push(new D.Paragraph({ pageBreakBefore, spacing: { after: 100 }, children: [run({ t: b.p, i: b.italic, b: b.bold }, b.small ? 18 : 22)] }));
    else if (b.table) {
      if (pageBreakBefore) children.push(new D.Paragraph({ pageBreakBefore: true, children: [] }));
      children.push(table(b.table), new D.Paragraph({ children: [] }));
    }
    breakNext = false;
  }
  const foot = [];
  if (footer) foot.push(new D.TextRun({ text: clean(footer) + (numberPages ? '    ' : ''), size: 16, font: FONT }));
  if (numberPages) foot.push(new D.TextRun({ children: ['Page ', D.PageNumber.CURRENT, ' of ', D.PageNumber.TOTAL_PAGES], size: 16, font: FONT }));
  const doc = new D.Document({
    title: clean(title), creator: 'BodyCamSync', styles: { default: { document: { run: { font: FONT, size: 22 } } } },
    sections: [{
      properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, bottom: 1080, left: 1440, right: 1440 } } },
      footers: { default: new D.Footer({ children: [new D.Paragraph({ alignment: D.AlignmentType.CENTER, children: foot })] }) },
      children,
    }],
  });
  return D.Packer.toBuffer(doc);
}

module.exports = { build };
