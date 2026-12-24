'use strict';
// Checks the places where features meet: every tab's saved work travels with a moved case and a backup, the first
// fingerprint survives automatic fingerprinting, unreadable sound tracks and one-read importing work together, and the
// test version copies the installed app's cases without touching them.
//   node scripts/test-combined.js   (part of npm test)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const media = require('../src/main/media');
const store = require('../src/main/store');
const review = require('../src/main/review');
const casework = require('../src/main/casework');
const findings = require('../src/main/findings');
const report = require('../src/main/report');
const verify = require('../src/main/verify');
const relink = require('../src/main/relink');
const backup = require('../src/main/backup');
const testBuild = require('../src/main/testBuild');
const { analyze } = require('../src/main/analyze');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-combined-'));
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
const ff = (args) => execFileSync(media.FFMPEG, ['-v', 'error', '-y', ...args], { stdio: 'pipe' });
const describe = (d) => relink.describe(media.listVideos(d));
const tree = (d) => fs.readdirSync(d, { recursive: true }).map(String).sort().map((n) => { const s = fs.statSync(path.join(d, n)); return s.isDirectory() ? n : `${n}:${s.size}:${s.mtimeMs}:${s.nlink}`; }).join('\n');

(async () => {
  const data = path.join(tmp, 'José', 'BodyCamSync'); store.init(data);
  const A = path.join(tmp, 'nas', 'Client one'); fs.mkdirSync(A, { recursive: true });
  const src = path.join(tmp, 'src.wav');
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=100:c=pink:r=16000:a=0.3:seed=7', '-ac', '1', src]);
  const cam = (out, ss, extra = []) => ff(['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=15:d=80', '-ss', String(ss), '-t', '80', '-i', src, '-map', '0:v', '-map', '1:a', ...extra, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', out]);
  cam(path.join(A, 'cam a.mp4'), 0);
  // the second camera has an extra sound track in a format nothing can decode
  const b = path.join(A, 'cam b.mp4'); cam(b, 6, ['-map', '1:a']);
  { const buf = fs.readFileSync(b); const at = buf.lastIndexOf('mp4a'); buf.write('zzzz', at, 'latin1'); buf.write('zzzz', buf.indexOf('esds', at), 'latin1'); fs.writeFileSync(b, buf); }

  const progress = [];
  let p = await analyze(A, { emit: (m) => progress.push(m) });
  const id = p.id, first = p.groups[0].files[0].path;
  await test('a case with an unreadable sound track opens, syncs and names the track', () => {
    const g = p.groups.find((x) => x.files[0].path === b);
    assert.strictEqual(g.skippedAudio.length, 1); assert.strictEqual(g.tracks.length, 1);
    assert.ok(Math.abs(Math.abs(p.groups[0].start - p.groups[1].start) - 6) < 0.02);
    assert.ok(progress.some((m) => m.phase === 'sync' && m.part > 0 && m.part < 1) && progress.every((m) => m.part >= 0 && m.part <= 1));
  });
  await test('importing alone does not count as reviewer work', () => assert.strictEqual(relink.hasReviewWork(id), false));
  if (Object.keys(p.hashes).length) await test('fingerprints taken while importing are right', async () => {
    for (const [f, h] of Object.entries(p.hashes)) assert.strictEqual(h.sha256, await verify.sha256(f));
  }); else console.log('INFO  no room to stage files here, so importing took no fingerprints');

  // work from every tab
  const g0 = p.groups[0].id;
  review.save(id, { version: 1, people: [{ id: 'p1', name: 'Officer Reed' }], clusters: {}, lines: {}, log: [{ kind: 'face' }], faces: { yes: { [`${g0}_A:1:1`]: 'p1' }, no: {}, refs: { [`${g0}_A:1:1`]: { slot: `${g0}_A`, t: 1, b: [1, 1, 5, 5] } }, level: 'strict' } });
  casework.setPart(id, 'bookmarks', [{ id: 'b1', title: 'Stop' }]);
  findings.save(id, { ...findings.load(id), events: [{ id: 'e1', cam: g0, t: 3 }] });
  const rep = report.importText('Report', 'Officer Reed stopped the car. The driver was asked to step out of the car.');
  report.save(id, { version: 1, active: rep.id, reports: [rep], marks: { [rep.id]: { x: { status: 'contradicted', moments: [] } } } });
  const all = (i) => ({ face: review.load(i).faces, marks: casework.load(i).bookmarks, events: findings.load(i).events, report: report.load(i).data.marks });
  const want = JSON.stringify(all(id));

  await test('a backup carries the work of every tab to another computer', async () => {
    const file = path.join(tmp, 'b.json'); backup.write(id, file, 'x');
    store.init(path.join(tmp, 'other pc')); const q = await analyze(A, { emit() {} });
    backup.restore(q.id, backup.read(file));
    assert.strictEqual(JSON.stringify(all(q.id)), want);
    store.init(data);
  });

  await test('the first fingerprint is kept when a changed file is imported again', async () => {
    const old = { sha256: '0'.repeat(64), size: 1, mtimeMs: 1, at: 1 };
    casework.update(id, (d) => { d.fingerprints = {}; });
    store.update(id, (x) => { x.hashes[first] = old; for (const g of x.groups) g.extractVersion = 0; });
    p = await analyze(A, { emit() {} });
    await verify.check(id, () => {});
    assert.strictEqual(casework.load(id).fingerprints[first].sha256, old.sha256);
  });

  await test('a renamed folder keeps the work of every tab and the first fingerprints', async () => {
    casework.update(id, (d) => { d.fingerprints = {}; });
    const real = await verify.sha256(first);
    store.update(id, (x) => { x.hashes = { [first]: { sha256: real, size: fs.statSync(first).size, mtimeMs: 1, at: 1 } }; });
    const B = path.join(tmp, 'nas', 'Closed file'); fs.renameSync(A, B);
    const found = relink.findEarlierCase(store.idFor(B), describe(B)); assert.strictEqual(found.id, id);
    relink.adopt(id, { newId: store.idFor(B), folder: B, files: describe(B) });
    const q = await analyze(B, { emit() {} });
    assert.strictEqual(JSON.stringify(all(q.id)), want);
    const r = (await verify.check(q.id, () => {})).results.find((x) => x.name === path.basename(first));
    assert.strictEqual(r.status, 'match'); assert.strictEqual(r.firstAt, 1);
  });

  await test('the test version copies saved cases and leaves the installed app alone', async () => {
    fs.mkdirSync(path.join(data, 'models'), { recursive: true }); fs.writeFileSync(path.join(data, 'models', 'm.bin'), 'model');
    const to = path.join(tmp, 'José', 'BodyCamSync Test'), before = tree(data);
    const r = await testBuild.copyCases(data, to);
    assert.deepStrictEqual(r.failed, []); assert.ok(r.copied >= 1); assert.strictEqual(tree(data), before);
    assert.strictEqual(fs.readFileSync(path.join(to, 'models', 'm.bin'), 'utf8'), 'model');
    const cid = store.idFor(path.join(tmp, 'nas', 'Closed file'));
    store.init(to);
    assert.strictEqual(JSON.stringify(all(cid)), want);
    assert.ok(store.load(cid).groups.every((g) => g.tracks.every((t) => t.wav.startsWith(to))), 'audio paths still point at the installed app');
    const q = await analyze(path.join(tmp, 'nas', 'Closed file'), { emit() {} });
    assert.strictEqual(q.id, cid); assert.ok(q.groups.every((g) => g.tracks.every((t) => fs.existsSync(t.wav))));
    casework.setPart(cid, 'bookmarks', []);
    assert.strictEqual((await testBuild.copyCases(data, to)).copied, 0);
    assert.strictEqual(casework.load(cid).bookmarks.length, 0, 'a case already here was replaced');
    assert.strictEqual(tree(data), before);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log(failed ? `\n${failed} test(s) failed` : '\nAll combined checks passed');
  process.exit(failed ? 1 : 0);
})();
