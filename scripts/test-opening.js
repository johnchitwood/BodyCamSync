'use strict';
// Checks that opening a case can be stopped at any point: it stops promptly, nothing half-made is left behind or later
// taken for whole, and a case that was already saved keeps everything.
//   node scripts/test-opening.js   (part of npm test)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const media = require('../src/main/media');
const store = require('../src/main/store');
const { analyze, discard } = require('../src/main/analyze');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-opening-'));
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
const ff = (args) => execFileSync(media.FFMPEG, ['-v', 'error', '-y', ...args], { stdio: 'pipe' });

// Opens the folder and cancels as soon as a progress message satisfies `when`.
async function cancelAt(folder, when, opts = {}) {
  const ac = new AbortController();
  let at = 0;
  const emit = (channel, m) => { if (!at && when(m || channel)) { at = Date.now(); ac.abort(); } };
  await assert.rejects(analyze(folder, { emit, signal: ac.signal, ...opts }), /cancelled/);
  assert.ok(at, 'the opening never reached the point where it should be cancelled');
  assert.ok(Date.now() - at < 5000, `took ${Date.now() - at} ms to stop`);
}
const stage = (name) => (m) => JSON.stringify(m).includes(`"${name}"`);
const wavs = (id) => { const d = path.join(store.casePath(id), 'audio'); return fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).filter((n) => /\.(wav|flac|m4a)$/.test(n)) : []; };

(async () => {
  store.init(path.join(tmp, 'userdata'));
  const folder = path.join(tmp, 'Client one'); fs.mkdirSync(folder);
  const src = path.join(tmp, 'src.wav');
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=400:c=pink:r=16000:a=0.3:seed=7', '-ac', '1', src]);
  for (const [n, ss] of [['cam a', 0], ['cam b', 6], ['cam c', 11]]) {
    ff(['-f', 'lavfi', '-i', 'color=c=gray:s=160x90:r=5:d=380', '-ss', String(ss), '-t', '380', '-i', src, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', path.join(folder, `${n}.mp4`)]);
  }
  const id = store.idFor(folder);

  await test('cancelled before it begins', async () => {
    const ac = new AbortController(); ac.abort();
    await assert.rejects(analyze(folder, { emit() {}, signal: ac.signal }), /cancelled/);
    assert.ok(!store.load(id));
  });
  for (const at of ['audio', 'sync']) {
    await test(`a first opening cancelled at "${at}" leaves no case and no sound files`, async () => {
      await cancelAt(folder, stage(at));
      assert.ok(!store.load(id), 'a case was saved');
      discard(folder);
      assert.deepStrictEqual(wavs(id), []);
    });
  }

  let whole;
  await test('the same folder opens whole afterwards', async () => {
    whole = await analyze(folder, { emit() {} });
    assert.strictEqual(whole.groups.length, 3);
    const starts = whole.groups.map((g) => g.start), first = Math.min(...starts);
    [0, 6, 11].forEach((want, i) => assert.ok(Math.abs(starts[i] - first - want) < 0.05, `camera ${i} starts at ${starts[i] - first}`));
  });

  for (const at of ['audio', 'sync']) await test(`"Re-analyze" cancelled at "${at}" keeps the saved case and its sound`, async () => {
    store.update(id, (p) => { p.nudges = { [whole.groups[1].id]: 0.05 }; });
    const before = fs.readFileSync(path.join(store.casePath(id), 'project.json'), 'utf8'), sound = wavs(id).sort();
    await cancelAt(folder, stage(at), { force: true });
    discard(folder);
    assert.strictEqual(fs.readFileSync(path.join(store.casePath(id), 'project.json'), 'utf8'), before);
    assert.deepStrictEqual(wavs(id).sort(), sound);
    const again = await analyze(folder, { emit() {} });
    assert.strictEqual(again.nudges[whole.groups[1].id], 0.05);
    assert.strictEqual(again.groups.length, 3);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed) { console.log(`${failed} failed`); process.exit(1); }
  console.log('all passed');
})().catch((e) => { console.error(e); process.exit(1); });
