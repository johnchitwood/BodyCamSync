'use strict';
// Checks the logic behind the analysis screens (Advanced menu) with made-up data (no videos, no window).
//   node scripts/check-analysis.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const km = require('../src/shared/keymoments');
const gaps = require('../src/shared/gaps');
const findings = require('../src/main/findings');
const { Denoiser } = require('../src/main/denoise');

let failed = 0;
const ok = (name, cond, extra) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? '  ' + JSON.stringify(extra) : ''}`); if (!cond) failed++; };
const line = (text, t = 10, o = {}) => ({ gk: 'a_0', camId: 'a', t, local: t, len: 3, text, ...o });
const cats = (text) => km.find([line(text)]).map((m) => m.cat);

// ---------- key moments ----------
for (const [text, cat] of [
  ['You have the right to remain silent.', 'miranda'],
  ['Anything you say can and will be used against you in a court of law.', 'miranda'],
  ['If you can’t afford an attorney, one will be appointed for you.', 'miranda'],
  ['Do you understand these rights?', 'miranda'],
  ['I want to talk to my lawyer.', 'rights'],
  ['Can I call my lawyer?', 'rights'],
  ["I'm not answering any questions.", 'rights'],
  ["No, I don't consent to any searches.", 'rights'],
  ['Do you mind if I take a quick look in the car?', 'consent'],
  ['Would it be okay if we just search the vehicle real quick?', 'consent'],
  ['Can I search your bag?', 'consent'],
  ['Do I have your permission to look inside?', 'consent'],
  ['Mind if we come in and talk?', 'consent'],
  ["You're under arrest for DWI.", 'custody'],
  ['Am I being detained?', 'custody'],
  ['Am I free to go?', 'custody'],
  ['Go ahead and step out of the vehicle for me.', 'command'],
  ['Hop out of the truck.', 'command'],
  ['Put your hands behind your back.', 'command'],
  ['Stop! Stop! Stop!', 'command'],
  ['Get on the ground!', 'command'],
  ['Follow the tip of my pen with your eyes only.', 'sobriety'],
  ['Take nine heel-to-toe steps down the line.', 'sobriety'],
  ['Raise one foot about six inches off the ground.', 'sobriety'],
  ['Take a deep breath and blow into the tube.', 'sobriety'],
  ['Have you had anything to drink tonight?', 'sobriety'],
]) ok(`finds ${cat}: ${text}`, cats(text).includes(cat), cats(text));
for (const text of ['Where are you headed tonight?', 'License and insurance, please.', 'The light was red when you went through.', 'I put my jacket on the back seat.', 'Can I go get my phone?', 'We stopped at the gas station.', 'She works for an attorney downtown.', 'Dispatch, can you check that plate?']) ok(`ignores: ${text}`, !cats(text).length, cats(text));

let m = km.find([line('You have the right to', 10, { len: 1.5 }), line('remain silent.', 11.6, { len: 1 })]);
ok('phrase split across two lines', m.length === 1 && m[0].cat === 'miranda' && /right to remain silent/.test(m[0].quote), m);
m = km.find([line('You have the right to', 10, { len: 1 }), line('remain silent.', 40)]);
ok('a long pause is not bridged', !m.some((x) => x.cat === 'miranda'), m);
m = km.find([line('You have the right to remain silent.', 10), line('You have the right to an attorney.', 25), line('You have the right to remain silent.', 10.4, { gk: 'b_0', camId: 'b', local: 3 })]);
ok('one reading on two cameras is one moment', m.length === 1 && m[0].cams.length === 2 && m[0].labels.length === 2, m);
ok('a decision survives a small timing change', km.matches({ cat: 'miranda', camId: 'b', local: 4.5 }, m[0]) && !km.matches({ cat: 'miranda', camId: 'b', local: 30 }, m[0]));

// ---------- gaps ----------
const cam = (id, start, duration, group = {}) => ({ id, start, duration, group: { officer: id, kind: 'bwc', ...group } });
const row = (groupId, spans = [], o = {}) => ({ groupId, track: 0, name: 'Mic', silent: false, seconds: 1e6, spans, ...o });
let cams = [cam('a', 0, 600), cam('b', 90, 300), cam('c', 2, 597)];
let g = gaps.find(cams, [row('a'), row('b', [{ s: 60, e: 100, kind: 'none' }]), row('c')]);
ok('late start', g.some((x) => x.type === 'late' && x.camId === 'b' && x.s === 0 && x.e === 90 && x.others.length === 2), g);
ok('early stop', g.some((x) => x.type === 'early' && x.camId === 'b' && x.s === 390 && x.e === 600), g);
ok('a 2 s difference is not listed', !g.some((x) => x.camId === 'c'), g);
ok('mute is on the shared timeline, others heard', g.some((x) => x.type === 'sound' && x.s === 150 && x.e === 190 && x.heard.length === 2 && !x.atStart), g);
cams = [cam('a', 0, 600), cam('b1', 0, 100, { officer: 'b' }), cam('b2', 250, 350, { officer: 'b' })];
g = gaps.find(cams, null);
ok('stop and restart by one officer is a single gap', g.length === 1 && g[0].type === 'between' && g[0].s === 100 && g[0].e === 250, g);
g = gaps.find([cam('a', 0, 600), cam('b', 0, 600)], [row('a', [], { silent: true }), row('b', [], { seconds: 500 })]);
ok('a silent track and a short track are reported', g.some((x) => x.camId === 'a' && x.whole) && g.some((x) => x.camId === 'b' && x.short && x.s === 500), g);

const lv = (parts) => { const p = [], r = []; for (const [secs, peak, rms] of parts) for (let i = 0; i < secs * 10; i++) { p.push(peak); r.push(rms); } return findings.spansOf(p, r); };
let sp = lv([[30, 9000, 1500], [10, 0, 0], [0.3, 9000, 900], [5, 1, 0.5], [30, 9000, 1500]]);
ok('a click inside a mute does not split it', sp.length === 1 && Math.abs(sp[0].s - 30) < 0.01 && Math.abs(sp[0].e - 45.3) < 0.01 && sp[0].kind === 'none', sp);
ok('a quiet room is not a mute', lv([[30, 9000, 1500], [20, 300, 60], [30, 9000, 1500]]).length === 0);
ok('a one-second pause is not a mute', lv([[30, 9000, 1500], [1, 0, 0], [30, 9000, 1500]]).length === 0);

// ---------- clearer listening copy ----------
(async () => {
  const rate = 24000, n = rate * 12 + 137, x = new Int16Array(n);
  let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  const tone = (i) => (i > rate * 5 && i < rate * 9 ? 6000 * Math.sin((2 * Math.PI * 900 * i) / rate) * Math.max(0, Math.sin((2 * Math.PI * 3 * i) / rate)) : 0);
  for (let i = 0; i < n; i++) x[i] = Math.round(tone(i) + 1600 * rnd());
  const d = new Denoiser(rate), parts = [];
  for (let i = 0; i < n; i += 7777) parts.push(d.push(x.subarray(i, i + 7777)));
  parts.push(d.flush());
  const y = Int16Array.from(parts.flatMap((p) => Array.from(p)));
  const rms = (a, s, e) => { let q = 0; for (let i = s; i < e; i++) q += a[i] * a[i]; return Math.sqrt(q / (e - s)); };
  ok('filtered sound has exactly the same length', y.length === n, [y.length, n]);
  let best = -1, lag = 0;
  for (let l = -12; l <= 12; l++) { let q = 0; for (let i = rate * 5; i < rate * 9; i++) q += y[i + l] * tone(i); if (q > best) { best = q; lag = l; } }
  ok('filtered sound is not shifted in time', Math.abs(lag) <= 1, lag);
  ok('steady noise drops by 12 dB or more', rms(y, rate * 3, rate * 4) < rms(x, rate * 3, rate * 4) / 4);
  ok('the wanted sound keeps its level', rms(y, rate * 6, rate * 8) > rms(x, rate * 6, rate * 8) * 0.8);

  // ---------- saving ----------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-findings-'));
  try {
    const store = require('../src/main/store'); store.init(tmp);
    const id = 'abcdef123456', f = path.join(store.dir(id), 'findings.json');
    findings.load(id);
    ok('opening a case does not create findings.json', !fs.existsSync(f));
    findings.save(id, { ...findings.load(id), events: [{ id: 'e1', label: 'Stop' }] });
    ok('saved work is read back', findings.load(id).events[0].label === 'Stop');
    fs.writeFileSync(f, '{broken');
    let threw = false; try { findings.load(id); } catch (_) { threw = true; }
    ok('a damaged file is reported, not treated as empty', threw);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})();
