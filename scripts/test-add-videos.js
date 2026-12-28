'use strict';
// Checks adding videos to a case that already has work in it: the case, its camera letters, angles, positions and
// saved work stay as they were, and the new videos are lined up with them.
//   node scripts/test-add-videos.js   (part of npm test)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const media = require('../src/main/media');
const store = require('../src/main/store');
const casework = require('../src/main/casework');
const relink = require('../src/main/relink');
const { analyze, discard, soundGuard } = require('../src/main/analyze');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-add-'));
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
const ff = (args) => execFileSync(media.FFMPEG, ['-v', 'error', '-y', ...args], { stdio: 'pipe' });
const emit = () => {};
const near = (a, b, ms = 5) => assert.ok(Math.abs(a - b) * 1000 <= ms, `${a} is not within ${ms} ms of ${b}`);

(async () => {
  store.init(path.join(tmp, 'userdata'));
  const A = path.join(tmp, 'nas', 'Client one'), X = path.join(tmp, 'nas', 'Later disc');
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(X, { recursive: true });
  const src = path.join(tmp, 'src.wav'), other = path.join(tmp, 'other.wav');
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=80:c=pink:r=16000:a=0.3:seed=7', '-ac', '1', src]);
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=80:c=pink:r=16000:a=0.3:seed=99', '-ac', '1', other]);
  const cam = (out, ss, size = '320x180', wav = src) => { ff(['-f', 'lavfi', '-i', `color=c=gray:s=${size}:r=15:d=45`, '-ss', String(ss), '-t', '45', '-i', wav, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', out]); return out; };
  // officer names sort late, so an added camera would go in front of them if letters were handed out afresh
  const m1 = cam(path.join(A, 'PatNorth_202505262200_BWC2-1.mp4'), 10);
  const m2 = cam(path.join(A, 'SamWest_202505262200_BWC3-1.mp4'), 16);
  const v1 = cam(path.join(A, 'Video 1.mp4'), 20);

  let p = await analyze(A, { emit });
  const id = p.id, ids = p.groups.map((g) => g.id);
  const gid = (q, file) => q.groups.find((g) => g.files.some((f) => f.path === file)).id;
  const start = (q, file) => q.groups.find((g) => g.files.some((f) => f.path === file)).start;
  const gap = start(p, m2) - start(p, m1);
  casework.setPart(id, 'bookmarks', [{ id: 'b1', title: 'Stop', camId: gid(p, m1), local: 5 }]);
  store.update(id, (x) => { x.nudges = { [gid(p, m2)]: 0.05 }; x.prefs = { mode: 'focus' }; });
  const made = new Map(p.groups.map((g) => [g.id, fs.statSync(g.tracks[0].wav).mtimeMs]));

  const early = cam(path.join(X, 'AnnEast_202505262159_BWC1-1.mp4'), 3); // sorts first, and starts earlier than the rest
  for (const at of ['audio', 'sync']) await test(`adding cancelled at "${at}" leaves the case and its sound as they were`, async () => {
    const file = path.join(store.casePath(id), 'project.json'), before = fs.readFileSync(file, 'utf8');
    const undo = soundGuard(id), ac = new AbortController();
    await assert.rejects(analyze(A, { emit: (m) => { if (m.phase === at) ac.abort(); }, add: [early], signal: ac.signal }), /cancelled/);
    discard(A); undo();
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.deepStrictEqual(fs.readdirSync(path.join(store.casePath(id), 'audio')).sort(), [...ids].sort());
  });

  await test('an added video joins the same case, lined up, and nothing else moves', async () => {
    const steps = [];
    store.update(id, (x) => { x.autoSpeech = { transcript: false, speakers: false }; }); // the first run is over
    p = await analyze(A, { emit: (m) => steps.push(m), add: [early] });
    assert.strictEqual(p.id, id);
    assert.deepStrictEqual(p.groups.map((g) => g.id), [...ids, gid(p, early)], 'camera letters changed');
    assert.ok(steps.some((m) => /of 3 camera pairs/.test(m.detail || '')), 'only pairs with the new camera should be compared');
    assert.strictEqual(start(p, early), 0);
    assert.deepStrictEqual(p.autoSpeech, { transcript: true, speakers: true }, 'the new camera should be transcribed by itself');
    near(start(p, m1), 7); near(start(p, m2) - start(p, m1), gap, 0.001); near(p.addResult.moved, 7);
    assert.deepStrictEqual(p.addResult.cameras, [gid(p, early)]);
    assert.deepStrictEqual(p.droppedNudges, []); assert.strictEqual(p.nudges[gid(p, m2)], 0.05);
    assert.strictEqual(p.prefs.mode, 'focus'); assert.strictEqual(casework.load(id).bookmarks.length, 1);
    for (const g of p.groups) if (made.has(g.id)) assert.strictEqual(fs.statSync(g.tracks[0].wav).mtimeMs, made.get(g.id), 'audio was prepared again');
    assert.strictEqual(fs.readdirSync(A).length, 3); assert.strictEqual(fs.readdirSync(X).length, 1);
  });

  await test('opening the folder again, or re-analyzing it, keeps the added video and the order', async () => {
    for (const force of [false, true]) {
      const q = await analyze(A, { emit, force });
      assert.deepStrictEqual(q.groups.map((g) => g.id), p.groups.map((g) => g.id));
      assert.deepStrictEqual(q.added, [early]); near(start(q, m1), 7); assert.strictEqual(q.nudges[gid(q, m2)], 0.05);
      assert.strictEqual(q.addResult, undefined);
    }
  });

  await test('a different video with the same plain name is its own camera', async () => {
    const same = cam(path.join(X, 'Video 1.mp4'), 30, '640x360');
    p = await analyze(A, { emit, add: [same] });
    assert.notStrictEqual(gid(p, same), gid(p, v1)); assert.strictEqual(p.groups.length, 5);
    near(start(p, same) - start(p, v1), 10);
  });

  await test('a new angle of a camera does not take over the letter or sound of the first', async () => {
    const angle = cam(path.join(X, 'PatNorth_202505262200_BWC2-2.mp4'), 10, '640x360');
    const before = p.groups.find((g) => g.files[0].path === m1).sourceKey;
    p = await analyze(A, { emit, add: [angle] });
    const g = p.groups.find((x) => x.id === gid(p, m1));
    assert.deepStrictEqual(g.files.map((f) => [f.angle, f.path]), [['A', m1], ['B', angle]]);
    assert.strictEqual(g.sourceKey, before);
  });

  await test('a video that does not match by sound is added and marked', async () => {
    const odd = cam(path.join(X, 'Lobby.mp4'), 0, '320x180', other);
    p = await analyze(A, { emit, add: [odd] });
    const g = p.groups.find((x) => x.id === gid(p, odd));
    assert.ok(['estimate', 'weak'].includes(g.syncQuality.level), g.syncQuality.level);
    near(start(p, m2) - start(p, m1), gap, 0.001);
  });

  await test('a damaged video is reported and does not become part of the case', async () => {
    const bad = path.join(X, 'broken.mp4'); fs.writeFileSync(bad, 'not a video');
    const n = p.groups.length;
    p = await analyze(A, { emit, add: [bad] });
    assert.strictEqual(p.groups.length, n); assert.strictEqual(p.addResult.files, 0);
    assert.deepStrictEqual(p.addResult.notAdded.map((x) => x.name), ['broken.mp4']);
    assert.ok(!p.added.includes(bad)); assert.deepStrictEqual(p.skipped, []);
  });

  await test('an added video that goes missing is reported, and returns to its place', async () => {
    const order = p.groups.map((g) => g.id);
    fs.renameSync(early, early + '.away');
    let q = await analyze(A, { emit });
    assert.deepStrictEqual(q.skipped.map((x) => `${x.name}:${x.reason}`), [`${path.basename(early)}:missing`]);
    near(start(q, m2) - start(q, m1), gap, 0.001);
    fs.renameSync(early + '.away', early);
    q = await analyze(A, { emit });
    assert.deepStrictEqual(q.groups.map((g) => g.id), order); near(start(q, m1) - start(q, early), 7);
  });

  await test('taking an added video out leaves the rest alone', async () => {
    const lobby = path.join(X, 'Lobby.mp4');
    store.update(id, (x) => { x.added = x.added.filter((f) => f !== lobby); });
    p = await analyze(A, { emit });
    assert.ok(!p.groups.some((g) => g.files[0].path === lobby)); near(start(p, m1), 7);
    assert.strictEqual(p.nudges[gid(p, m2)], 0.05);
  });

  await test('hand-picked cases keep their identity when videos are added', async () => {
    const files = [m1, m2], q = await analyze(A, { emit, files });
    const r = await analyze(A, { emit, files, add: [early] });
    assert.strictEqual(r.id, q.id); assert.strictEqual(store.idForFiles(r.selection), q.id); assert.strictEqual(r.groups.length, 3);
    fs.rmSync(store.casePath(q.id), { recursive: true, force: true });
  });

  await test('a renamed case folder is recognised, and videos added from elsewhere stay with it', async () => {
    const B = path.join(tmp, 'nas', 'Closed file'); fs.renameSync(A, B);
    const list = relink.describe(media.listVideos(B)), newId = store.idFor(B);
    const f = relink.findEarlierCase(newId, list);
    assert.ok(f && f.id === id); assert.strictEqual(f.matched, 3); assert.strictEqual(f.total, 3);
    relink.adopt(id, { newId, folder: B, files: list });
    const q = await analyze(B, { emit });
    assert.deepStrictEqual(q.groups.map((g) => g.id), p.groups.map((g) => g.id)); assert.deepStrictEqual(q.added, p.added);
    assert.strictEqual(casework.load(newId).bookmarks.length, 1);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log(failed ? `\n${failed} test(s) failed` : '\nAll add-video checks passed');
  process.exit(failed ? 1 : 0);
})();
