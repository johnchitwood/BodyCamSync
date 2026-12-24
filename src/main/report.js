'use strict';
// Police reports for the report-to-video check. Reads a PDF, Word, Markdown or text report on this computer,
// splits it into single statements that keep their page number, and stores them with the reviewer's marks.
// The report file itself is only read; the text, marks and notes live in reports.json in the app's own case folder.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const MAX_BYTES = 200e6;
const empty = () => ({ version: 1, active: null, reports: [], marks: {} });
const file = (id) => path.join(store.dir(id), 'reports.json');

// ---------- saving ----------
function read(p) {
  const d = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!d || !Array.isArray(d.reports) || !d.marks || typeof d.marks !== 'object') throw new Error('not a report file');
  return Object.assign(empty(), d);
}
function load(id) {
  const f = file(id);
  if (!fs.existsSync(f) && !fs.existsSync(f + '.bak')) return { data: empty() };
  try { return { data: read(f) }; } catch (_) { /* damaged or missing: use the previous save */ }
  // Set the damaged file aside instead of letting the next save replace it.
  if (fs.existsSync(f)) { try { fs.renameSync(f, `${f}.damaged-${Date.now()}`); } catch (_) { /* ignore */ } }
  try { return { data: read(f + '.bak'), problem: 'The saved report marks could not be read, so the previous save was opened. The last change may be missing.' }; }
  catch (_) { return { data: empty(), problem: 'The saved report marks for this case could not be read. The damaged file was kept in the app’s case folder.' }; }
}
function save(id, data) {
  if (!data || !Array.isArray(data.reports) || !data.marks) throw new Error('Nothing was saved: the report data is incomplete.');
  const f = file(id), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  if (fs.existsSync(f)) fs.copyFileSync(f, f + '.bak'); // the save before this one
  fs.renameSync(tmp, f);
  return true;
}

// ---------- reading files into pages of lines ----------
// Every reader returns { source, pages: [{ n, ocr, lines: [{ text, gap }] }] }. `n` is null where the format has no
// fixed pages (Word, plain text), so no page is ever cited that the original does not have.
// `gap` means extra space above the line, i.e. a new paragraph.
async function readPdf(buf) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 });
  let doc;
  try { doc = await task.promise; } catch (e) {
    if (e && e.name === 'PasswordException') throw new Error('This PDF is password-protected. Save a copy without the password, then add that copy.');
    throw new Error('This PDF could not be read: ' + (e && e.message || e));
  }
  try {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      pages.push({ n, ocr: false, lines: pdfLines(items) });
      page.cleanup();
    }
    return { source: 'pdf', pages };
  } finally { await task.destroy(); }
}

function pdfLines(items) {
  const rows = [];
  let cur = null;
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    const x = it.transform[4], y = it.transform[5], h = Math.abs(it.height || it.transform[3]) || 10;
    if (it.str.trim()) {
      if (!cur || Math.abs(y - cur.y) > h * 0.5) { cur = { y, h, text: '', end: x }; rows.push(cur); }
      if (cur.text && x - cur.end > h * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(it.str)) cur.text += ' ';
      cur.text += it.str; cur.end = x + (it.width || 0);
    } else if (cur && it.str && !it.hasEOL && !/\s$/.test(cur.text)) cur.text += ' ';
    if (it.hasEOL) cur = null;
  }
  // an end-of-line marker can fall in the middle of a visual line; put those halves back together
  const lines = [];
  for (const r of rows) {
    const p = lines[lines.length - 1];
    if (p && Math.abs(p.y - r.y) < r.h * 0.3) { p.text += ' ' + r.text; continue; }
    lines.push(r);
  }
  const steps = lines.slice(1).map((l, i) => lines[i].y - l.y).filter((d) => d > 0).sort((a, b) => a - b);
  const usual = steps.length ? steps[Math.floor(steps.length / 2)] : 0;
  return lines.map((l, i) => ({ text: l.text, gap: i > 0 && usual > 0 && (lines[i - 1].y - l.y > usual * 1.35 || lines[i - 1].y - l.y < 0) }));
}

const XML = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return XML[e] || m;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
});
function readDocx(buf) {
  const { unzipSync, strFromU8 } = require('fflate');
  let xml;
  try {
    const f = unzipSync(new Uint8Array(buf), { filter: (e) => e.name === 'word/document.xml' && e.originalSize < MAX_BYTES })['word/document.xml'];
    xml = strFromU8(f);
  } catch (_) { throw new Error('This Word file could not be read.'); }
  const lines = [];
  // a paragraph ends at </w:p>; tabs and line breaks inside it are kept as spaces and new lines
  for (const p of xml.split('</w:p>')) {
    let t = '';
    for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|cr)(?:\s[^>]*)?\/>/g)) t += m[1] != null ? unxml(m[1]) : m[2] === 'tab' ? ' ' : '\n';
    t.split('\n').forEach((s) => { if (s.trim()) lines.push({ text: s, gap: true }); });
  }
  return { source: 'docx', pages: [{ n: null, ocr: false, lines }] };
}

// Plain text or Markdown. Page headings ("## Page 3 [OCR]", "<!-- page 3 -->", "--- Page 3 of 9 ---") set the page number.
const PAGE_MARK = /^(?:#{1,6}\s*|<!--\s*|[-=*_]{2,}\s*|\*\*\s*)page\s+(\d+)\b(.*)$/i;
function readText(text, source = 'text') {
  const pages = [];
  let page = { n: null, ocr: false, lines: [] }, gap = false;
  const push = () => { if (page.lines.length || page.n != null) pages.push(page); };
  const addPage = (n, ocr) => { push(); page = { n, ocr, lines: [] }; gap = false; };
  const hasMarks = text.split(/\r?\n/).some((l) => PAGE_MARK.test(l.trim()));
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = PAGE_MARK.exec(raw.trim());
    if (m) { addPage(Number(m[1]), /\bOCR\b/i.test(m[2])); continue; }
    let s = raw.replace(/\f/g, '');
    if (raw.includes('\f') && !hasMarks) gap = true;
    if (/^\s*\[OCR\]\s*$/i.test(s)) { page.ocr = true; continue; }
    if (source === 'markdown') {
      if (/^\s*(```|\|?[\s:|-]{5,}$)/.test(s)) { gap = true; continue; }
      const heading = /^\s*(#{1,6}|[-*+]|>)\s+/.test(s);
      s = s.replace(/^\s*(#{1,6}|[-*+]|>)\s+/, '').replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/\\([.*_#[\]()-])/g, '$1');
      if (heading) gap = true;
    }
    if (!s.trim()) { gap = true; continue; }
    page.lines.push({ text: s, gap });
    gap = false;
  }
  push();
  return { source, pages };
}

// ---------- lines into statements ----------
const squash = (s) => s.replace(/\s+/g, ' ').trim();
const letters = (s) => s.replace(/[^\p{L}\p{N}]/gu, '').length;

// Agency headers, footers and page numbers repeat on every page. They are left out of the statements,
// and what was left out is reported so the reviewer can see it.
function dropRepeats(pages) {
  const EDGE = 5;
  const norm = (s) => squash(s).toLowerCase().replace(/\d+/g, '#');
  const isEdge = (p, i) => i < EDGE || i >= p.lines.length - EDGE;
  const seen = new Map();
  for (const p of pages) new Set(p.lines.filter((_, i) => isEdge(p, i)).map((l) => norm(l.text))).forEach((k) => seen.set(k, (seen.get(k) || 0) + 1));
  const need = Math.max(2, Math.ceil(pages.length * 0.6));
  const dropped = new Map();
  for (const p of pages) {
    p.lines = p.lines.filter((l, i) => {
      const k = norm(l.text);
      const pageNo = /^(page )?#( (of|\/) #|\/#)?$/.test(k);
      if (!isEdge(p, i) || !((pages.length > 1 && seen.get(k) >= need) || (p.n != null && pageNo))) return true;
      const d = dropped.get(k) || { text: squash(l.text), count: 0 };
      d.count++; dropped.set(k, d);
      return false;
    });
  }
  return [...dropped.values()];
}

const ENDS = /[.!?]["”’')\]]*$/;
const FIELD = /^[A-Z][\w/#.&() -]{0,32}:(\s|$)/;

function paragraphs(pages) {
  const out = [];
  for (const p of pages) {
    const lens = p.lines.map((l) => squash(l.text).length).sort((a, b) => a - b);
    const full = lens.length ? lens[Math.floor((lens.length - 1) * 0.9)] : 0;
    let cur = null;
    p.lines.forEach((l, i) => {
      const text = squash(l.text);
      if (!text) return;
      const prev = i > 0 ? squash(p.lines[i - 1].text) : '';
      const prevShort = prev.length < full * 0.62; // a line that stops early ends its paragraph
      const last = out[out.length - 1];
      // a sentence that runs over the page break continues the paragraph from the page before
      const carries = !cur && last && last.pageN != null && last.pageN !== p.n && !last.lastShort && !ENDS.test(last.text) && !FIELD.test(text);
      if (carries) { last.breaks.push({ at: last.text.length + 1, page: p.n, ocr: p.ocr }); last.pageN = p.n; join(last, text); cur = last; } else if (!cur || l.gap || prevShort || FIELD.test(text)) {
        cur = { text, breaks: [{ at: 0, page: p.n, ocr: p.ocr }], pageN: p.n }; out.push(cur);
      } else join(cur, text);
      cur.lastShort = text.length < full * 0.62;
    });
  }
  return out;
}
function join(p, text) { p.text += /\p{L}-$/u.test(p.text) && /^\p{Ll}/u.test(text) ? text : ' ' + text; }

const TITLES = new Set('mr mrs ms dr ofc off officer sgt det dep lt cpl cpt capt cmdr supt inv spec tpr agt atty hon rev fr mt ft nos fig ref tel ext lic reg veh subj susp vict wit approx est dept div apt ste bldg vs v'.split(' '));
const MAYBE = new Set('st ave blvd rd ln ct cir pkwy hwy jr sr inc co corp ltd etc am pm us dob oz lb lbs ft in min hr hrs mph'.split(' '));
const STARTERS = new Set('i he she they we it the a an this that upon while as once when after before officer officers sgt sergeant deputy trooper there then at on in his her their my also during due based both'.split(' '));

function sentences(text) {
  const out = [];
  let start = 0, open = false;
  const straight = (text.match(/"/g) || []).length % 2 === 0; // unbalanced quotes can't be followed
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '“') open = true;
    else if (c === '”') open = false;
    else if (c === '"' && straight) open = !open;
    if (!'.!?'.includes(c)) continue;
    let j = i + 1;
    let closes = false;
    while (j < text.length && /["”’')\]]/.test(text[j])) { if (text[j] === '”' || (text[j] === '"' && straight)) closes = true; j++; }
    if (j >= text.length || text[j] !== ' ') continue;
    if (open && !closes) continue; // inside a quotation
    const next = text.slice(j + 1);
    if (!/^["“‘'([]?[\p{Lu}\d]/u.test(next)) continue;
    if (c === '.') {
      const word = (/([\p{L}.]+)$/u.exec(text.slice(start, i)) || ['', ''])[1].toLowerCase().replace(/\./g, '');
      const nextWord = (/^["“‘'([]?([\p{L}\d]+)/u.exec(next) || ['', ''])[1];
      if (!closes) {
        if (TITLES.has(word)) continue;
        if (word === 'no' && /^\d/.test(nextWord)) continue;
        if (/^\p{L}$/u.test(word) && /(^|[\s.(])\p{Lu}$/u.test(text.slice(start, i)) && !(word === 'i')) continue; // initials
        // "On 12/01/2026 at 11:14 p.m. I was on patrol" is one sentence
        if ((word === 'am' || word === 'pm') && i - start < 60 && /^(on|at|around|about|approximately|by|shortly)\b/i.test(text.slice(start))) continue;
        if (MAYBE.has(word) && !(STARTERS.has(nextWord.toLowerCase()) && i - start > 30)) continue;
        if (/^\d{1,3}$/.test(text.slice(start, i).trim())) continue; // "1. " list numbers
      }
    }
    out.push([start, j]);
    start = j + 1; i = j;
    if (closes) open = false;
  }
  if (start < text.length) out.push([start, text.length]);
  return out;
}

function toStatements(pages) {
  const out = [];
  for (const p of paragraphs(pages)) {
    for (const [a, b] of sentences(p.text)) {
      const text = p.text.slice(a, b).trim();
      if (letters(text) < 2) continue;
      const at = p.breaks.filter((x) => x.at <= a).pop();
      // Form boxes and headings ("Case #: 26-001") are kept, but listed apart from the narrative.
      const words = text.split(' ').length;
      const entry = FIELD.test(text) ? !ENDS.test(text) || (text.match(/:\s/g) || []).length > 1 : !ENDS.test(text) && words < 8;
      out.push({ id: 's' + (out.length + 1), page: at.page, ocr: at.ocr || undefined, kind: entry ? 'entry' : 'statement', text });
    }
  }
  let n = 0;
  for (const s of out) if (s.kind === 'statement') s.n = ++n;
  return out;
}

function build(name, doc) {
  const total = doc.pages.length;
  const dropped = dropRepeats(doc.pages);
  // Checked after the repeated lines are gone: a scanned page often still carries a typed header or stamp.
  const thin = doc.pages.filter((p) => p.n != null && letters(p.lines.map((l) => l.text).join('')) < 25).map((p) => p.n);
  const statements = toStatements(doc.pages);
  if (!statements.length) {
    throw new Error(doc.source === 'pdf'
      ? 'No text was found in this PDF, so it is probably a scan. Run text recognition (OCR) on it first and add that copy, or paste the text.'
      : 'No text was found in this report.');
  }
  return {
    id: 'r' + crypto.randomBytes(5).toString('hex'), name, source: doc.source, importedAt: Date.now(),
    pageCount: doc.pages.some((p) => p.n != null) ? total : null, thinPages: thin, ocrPages: doc.pages.filter((p) => p.ocr && p.n != null).map((p) => p.n), dropped, statements,
  };
}

async function importFile(p) {
  const { size } = await fs.promises.stat(p);
  if (size > MAX_BYTES) throw new Error('This file is too large to be a report.');
  const buf = await fs.promises.readFile(p);
  const ext = path.extname(p).toLowerCase();
  let doc;
  if (ext === '.pdf') doc = await readPdf(buf);
  else if (ext === '.docx') doc = readDocx(buf);
  else if (ext === '.md' || ext === '.markdown') doc = readText(buf.toString('utf8'), 'markdown');
  else if (ext === '.txt') doc = readText(buf.toString('utf8'));
  else throw new Error('Choose a PDF, Word (.docx), Markdown or text file.');
  const r = build(path.basename(p), doc);
  r.path = p; r.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return r;
}
function importText(name, text) { return build(squash(String(name || '')) || 'Pasted report', readText(String(text || ''))); }

module.exports = { load, save, importFile, importText, sentences, toStatements, readText };
