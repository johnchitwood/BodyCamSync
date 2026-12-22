'use strict';
// Checks that nobody's work or evidence disappears silently: moved, renamed and copied case folders, adjustments
// made while fingerprints run, damaged files, backups, unreadable videos, and transcript lines that look like noise.
//   npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const media = require('../src/main/media');
const store = require('../src/main/store');
const review = require('../src/main/review');
const relink = require('../src/main/relink');
const backup = require('../src/main/backup');
const jobs = require('../src/main/jobs');
const transcribe = require('../src/main/transcribe');
const { analyze } = require('../src/main/analyze');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-safety-'));
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
const emit = () => {};
const ff = (args) => execFileSync(media.FFMPEG, ['-v', 'error', '-y', ...args], { stdio: 'pipe' });
const list = (folder) => relink.describe(media.listVideos(folder));
const sha = (d) => fs.readdirSync(d).sort().map((n) => `${n}:${fs.statSync(path.join(d, n)).size}:${fs.statSync(path.join(d, n)).mtimeMs}`).join();

(async () => {
  store.init(path.join(tmp, 'userdata'));
  const A = path.join(tmp, 'nas', 'Client one'); fs.mkdirSync(A, { recursive: true });
  const src = path.join(tmp, 'src.wav');
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=100:c=pink:r=16000:a=0.3:seed=7', '-ac', '1', src]);
  const cam = (out, ss) => ff(['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=15:d=80', '-ss', String(ss), '-t', '80', '-i', src, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', out]);
  cam(path.join(A, 'cam a.mp4'), 0); cam(path.join(A, 'cam b.mp4'), 6);

  let p = await analyze(A, { emit });
  const [g0, g1] = p.groups;
  const work = { version: 1, people: [{ id: 'p1', name: 'Officer Reed' }], clusters: {}, lines: { [`${g0.id}_0_0`]: { text: 'corrected' } }, log: [{ kind: 'text' }] };
  const seed = (id) => {
    review.save(id, work);
    store.update(id, (x) => { x.nudges = { [g1.id]: 0.05 }; });
    fs.mkdirSync(path.join(store.casePath(id), 'transcripts'), { recursive: true });
    fs.writeFileSync(path.join(store.casePath(id), 'transcripts', `${g0.id}_0.json`), JSON.stringify({ key: 'k', segments: [] }));
    fs.writeFileSync(path.join(store.casePath(id), 'casework.json'), '{"marks":[1]}');
  };
  const intact = (id) => {
    assert.strictEqual(review.load(id).people[0].name, 'Officer Reed');
    assert.strictEqual(store.load(id).nudges[g1.id], 0.05);
    assert.ok(fs.existsSync(path.join(store.casePath(id), 'transcripts', `${g0.id}_0.json`)));
    assert.ok(fs.existsSync(path.join(store.casePath(id), 'casework.json')));
  };
  seed(p.id);

  await test('an adjustment made while fingerprints run is kept', async () => {
    const run = jobs.hashFiles(p.id, emit);
    store.update(p.id, (x) => { x.nudges[g1.id] = 0.123; });
    await run;
    const x = store.load(p.id);
    assert.strictEqual(x.nudges[g1.id], 0.123);
    assert.strictEqual(Object.keys(x.hashes).length, 2);
    store.update(p.id, (y) => { y.nudges[g1.id] = 0.05; });
  });

  await test('Re-analyze keeps adjustments, settings and fingerprints', async () => {
    store.update(p.id, (x) => { x.prefs = { mode: 'focus' }; });
    const r = await analyze(A, { emit, force: true });
    assert.deepStrictEqual(r.droppedNudges, []);
    assert.strictEqual(r.nudges[g1.id], 0.05); assert.strictEqual(r.prefs.mode, 'focus');
    assert.strictEqual(Object.keys(r.hashes).length, 2);
  });
  await test('Re-analyze reports an adjustment that no longer fits', async () => {
    const keep = store.load(p.id);
    store.update(p.id, (x) => { x.groups.find((g) => g.id === g1.id).start += 1; });
    const r = await analyze(A, { emit, force: true });
    assert.deepStrictEqual(r.droppedNudges, [{ id: g1.id, seconds: 0.05 }]);
    store.save(p.id, keep);
  });

  let B = path.join(tmp, 'nas', 'Reed, 82-CR-26 é');
  await test('a renamed folder gets its work back, even after it was opened blank', async () => {
    fs.renameSync(A, B);
    const id = store.idFor(B);
    await analyze(B, { emit });                    // opened without its work, as the old version did
    const before = sha(B);
    const f = relink.findEarlierCase(id, list(B));
    assert.ok(f && f.id === p.id && f.matched === 2 && f.folderGone);
    assert.strictEqual(relink.adopt(f.id, { newId: id, folder: B, files: list(B) }).moved, true);
    intact(id);
    assert.ok(!fs.existsSync(store.casePath(p.id)));
    const wav = store.load(id).groups[0].tracks[0].wav; const made = fs.statSync(wav).mtimeMs;
    const r = await analyze(B, { emit });
    intact(id);
    assert.strictEqual(fs.statSync(r.groups[0].tracks[0].wav).mtimeMs, made, 'audio should be reused');
    assert.ok(r.groups[0].tracks[0].wav.startsWith(store.casePath(id)));
    assert.strictEqual(Object.keys(r.hashes).length, 0, 'an old fingerprint must not be shown for the file in the new place');
    assert.strictEqual(r.earlierHashes.length, 2);
    assert.strictEqual(sha(B), before, 'evidence folder untouched');
  });

  await test('a copied folder gets a copy and the first case keeps its own', async () => {
    const C = path.join(tmp, 'local copy'); fs.cpSync(B, C, { recursive: true });
    const id = store.idFor(C), old = store.idFor(B);
    const f = relink.findEarlierCase(id, list(C));
    assert.ok(f && !f.folderGone);
    assert.strictEqual(relink.adopt(f.id, { newId: id, folder: C, files: list(C) }).moved, false);
    intact(id); intact(old);
    review.save(id, { ...work, people: [{ id: 'p1', name: 'Changed' }] });
    assert.strictEqual(review.load(old).people[0].name, 'Officer Reed');
  });

  await test('work already in the new place is never replaced', () => {
    const id = store.idFor(path.join(tmp, 'local copy'));
    assert.strictEqual(relink.findEarlierCase(id, list(path.join(tmp, 'local copy'))), null);
    assert.throws(() => relink.adopt(store.idFor(B), { newId: id, folder: path.join(tmp, 'local copy'), files: list(B) }), /already has/);
    assert.strictEqual(review.load(id).people[0].name, 'Changed');
  });

  await test('"Start fresh" is remembered; other videos and hand-picked subsets are not offered', async () => {
    const D = path.join(tmp, 'second copy'); fs.cpSync(B, D, { recursive: true });
    const id = store.idFor(D);
    const notFrom = store.ids().filter((x) => x !== id);
    await analyze(D, { emit, notFrom });
    assert.strictEqual(relink.findEarlierCase(id, list(D)), null);
    assert.strictEqual(relink.findEarlierCase('ffffffffffff', [{ path: '/x/cam a.mp4', name: 'cam a.mp4', size: 1 }]), null);
    const one = [path.join(B, 'cam a.mp4')];
    assert.strictEqual(relink.findEarlierCase(store.idForFiles(one), relink.describe(one)) && 1, null);
  });

  await test('backup and restore on another computer', async () => {
    const file = path.join(tmp, 'case.json');
    backup.write(store.idFor(B), file, 'test');
    store.init(path.join(tmp, 'other-pc'));
    const r = await analyze(B, { emit });
    backup.restore(r.id, backup.read(file));
    intact(r.id);
    fs.writeFileSync(file, '{"a":1}');
    assert.throws(() => backup.read(file), /not a BodyCamSync backup/);
    store.init(path.join(tmp, 'userdata'));
  });

  await test('damaged corrections fall back to the last good copy, and the damaged file is kept', () => {
    const id = store.idFor(B);
    review.save(id, work); review.save(id, { ...work, people: [...work.people, { id: 'p2', name: 'Second' }] });
    const f = path.join(store.casePath(id), 'review.json');
    fs.writeFileSync(f, '{"people":[');
    const r = review.load(id);
    assert.strictEqual(r.recovered, 'copy'); assert.strictEqual(r.people[0].name, 'Officer Reed');
    assert.ok(fs.readdirSync(store.casePath(id)).some((n) => n.startsWith('review.damaged-')));
    assert.strictEqual(review.load(id).recovered, undefined);
  });

  await test('unreadable videos, other formats and deep folders are reported', async () => {
    fs.writeFileSync(path.join(B, 'broken.mp4'), 'not a video');
    fs.writeFileSync(path.join(B, 'export.g64x'), 'x');
    fs.mkdirSync(path.join(B, '1', '2', '3', '4'), { recursive: true });
    const r = await analyze(B, { emit });
    assert.strictEqual(r.groups.length, 2);
    assert.deepStrictEqual(r.skipped.map((x) => `${x.name}:${x.reason}`).sort(), ['4:depth', 'broken.mp4:unreadable', 'export.g64x:format']);
    const bad = path.join(tmp, 'bad'); fs.mkdirSync(bad); fs.writeFileSync(path.join(bad, 'x.mp4'), 'no');
    await assert.rejects(analyze(bad, { emit }), /None of the 1 video file could be read/);
  });

  await test('repeated and short lines are kept and marked, in every script', () => {
    const say = (...t) => t.map((text, i) => ({ s: i, e: i + 1, text, conf: 1, w: [] }));
    const c = transcribe.clean(say('Stop.', 'Stop.', "I can't breathe.", "I can't breathe.", "I can't breathe.", "I can't breathe.", 'Thank you.', '[BLANK_AUDIO]', 'Next.'));
    assert.deepStrictEqual(c.segments.map((x) => x.text), ['Stop.', 'Stop.', "I can't breathe.", "I can't breathe.", 'Next.']);
    assert.deepStrictEqual(c.omitted.map((x) => `${x.s}:${x.reason}`), ['4:repeat', '5:repeat', '6:phrase']);
    assert.strictEqual(c.dropped, 1);
    assert.strictEqual(transcribe.clean(say('Стой', 'Помогите', 'Не стреляйте', 'توقف')).omitted.length, 0);
  });

  await test('transcribing again keeps corrections only when every line is the same', () => {
    const t = { wav: path.join(tmp, 'src.wav') };
    const segs = [{ s: 0, e: 1, text: 'a' }, { s: 1, e: 2, text: 'b' }];
    const key = transcribe.newKey(null, segs, t);
    assert.strictEqual(transcribe.newKey({ key, segments: segs }, segs, t), key);
    assert.notStrictEqual(transcribe.newKey({ key, segments: segs }, segs.slice(1), t), key);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `\n${failed} test(s) failed` : '\nAll tests passed');
  process.exit(failed ? 1 : 0);
})();
