'use strict';
// Transcripts and speaker identification as background jobs: one case at a time, several recordings at once.
// Uses a stand-in for the speaker engine, so it needs no models.
//   node scripts/test-speech-jobs.js   (part of npm test)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const store = require('../src/main/store');
const speakers = require('../src/main/speakers');
const { caseQueue } = require('../src/main/caseQueue');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-jobs-'));
store.init(path.join(tmp, 'data'));
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let n = 0;
function makeCase(durations) {
  const id = (++n).toString(16).padStart(12, 'a'), groups = durations.map((duration, i) => {
    const wav = path.join(store.dir(id), `s${i}.wav`); fs.writeFileSync(wav, 'x'.repeat(100 + i));
    return { id: `cam${i}`, files: [{ duration }], tracks: [{ index: 0, wav, silent: false }] };
  });
  store.save(id, { id, groups });
  return id;
}
const RESULT = { segments: [{ s: 0, e: 30, c: 0 }], clusters: [{ c: 0, sec: 30, n: 1, rms: 1 }] };
const cam = (wav) => Number(path.basename(wav).match(/\d+/)[0]);
function engine({ fail = () => false, ms = 30 } = {}) {
  const f = async (wav, onProgress, signal, { threads }) => {
    f.calls.push([cam(wav), threads]); f.now++; f.most = Math.max(f.most, f.now);
    try {
      onProgress(0.5);
      await new Promise((res, rej) => { const t = setTimeout(res, ms); signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('cancelled')); }); });
      if (fail(cam(wav), f.now, f.calls)) throw new Error('engine died');
      return RESULT;
    } finally { f.now--; }
  };
  return Object.assign(f, { calls: [], now: 0, most: 0 });
}
async function identify(id, identifyWith, plan = { atOnce: 3, threads: 2 }) {
  const seen = []; await speakers.diarizeProject(id, (m) => seen.push(m), { identify: identifyWith, plan }); return seen;
}

(async () => {
  await test('several recordings are identified at once, the longest first', async () => {
    const id = makeCase([100, 400, 300, 200]), e = engine(), seen = await identify(id, e);
    assert.strictEqual(e.most, 3); assert.deepStrictEqual(e.calls, [[1, 2], [2, 2], [3, 2], [0, 2]]);
    assert.strictEqual(Object.keys(speakers.getSpeakers(id)).length, 4);
    const overall = seen.map((m) => m.overall).filter((x) => x != null);
    assert.ok(overall.every((x, i) => !i || x >= overall[i - 1] - 1e-9), 'progress went backwards'); assert.strictEqual(seen.at(-1).state, 'finished');
    assert.ok(seen.every((m) => m.projectId === id));
    const again = engine(); await identify(id, again); assert.strictEqual(again.calls.length, 0); // kept from the first time
  });
  await test('a recording that fails beside others is tried again alone', async () => {
    const id = makeCase([300, 200, 100]), e = engine({ fail: (c, _now, calls) => c === 1 && calls.filter((x) => x[0] === 1).length === 1 }), seen = await identify(id, e);
    assert.strictEqual(Object.keys(speakers.getSpeakers(id)).length, 3); assert.deepStrictEqual(e.calls.at(-1), [1, 4]);
    assert.ok(!seen.some((m) => m.state === 'error'));
  });
  await test('one bad recording is reported and does not stop the others', async () => {
    const id = makeCase([300, 200, 100]), seen = await identify(id, engine({ fail: (c) => c === 0 }));
    assert.deepStrictEqual(Object.keys(speakers.getSpeakers(id)).sort(), ['cam1_0', 'cam2_0']);
    assert.deepStrictEqual(seen.slice(-2).map((m) => m.state), ['error', 'finished']); assert.strictEqual(seen.at(-2).error, 'engine died');
  });
  await test('Stop ends all of them and starts nothing new', async () => {
    const id = makeCase([400, 300, 200, 100]), e = engine({ ms: 5000 }), run = identify(id, e);
    await wait(50); await speakers.cancel(id); const seen = await run;
    assert.strictEqual(e.calls.length, 3); assert.strictEqual(e.now, 0); assert.strictEqual(seen.at(-1).state, 'cancelled');
    assert.ok(!seen.some((m) => m.state === 'error' || m.state === 'finished')); assert.strictEqual(speakers.busy(id), false);
  });
  await test('the number at once follows the processor, memory and length', () => {
    const half = Array(5).fill(1800);
    assert.deepStrictEqual(speakers.plan(half, 4, 16e9), { atOnce: 1, threads: 4 });
    assert.deepStrictEqual(speakers.plan(half, 8, 32e9), { atOnce: 3, threads: 2 });
    assert.deepStrictEqual(speakers.plan(half, 16, 24e9), { atOnce: 5, threads: 2 });
    assert.strictEqual(speakers.plan(half, 16, 8e9).atOnce, 2);
    assert.strictEqual(speakers.plan(Array(5).fill(4 * 3600), 16, 24e9).atOnce, 1);
    assert.deepStrictEqual(speakers.plan([1800], 24, 64e9), { atOnce: 1, threads: 4 });
  });

  await test('a second case waits for the first, and each can be stopped by itself', async () => {
    const log = [], q = caseQueue((id, _emit, _o, signal) => new Promise((r) => { log.push('run ' + id); const t = setTimeout(r, 80); signal.addEventListener('abort', () => { clearTimeout(t); r(); }); }));
    const emit = (m) => log.push(`${m.projectId} ${m.state}`);
    const a = q.start('a', emit), b = q.start('b', emit), c = q.start('c', emit);
    assert.ok(q.busy('a') && q.busy('b') && !q.busy('d'));
    q.start('a', emit); // already running: nothing is added
    q.cancel('b'); assert.ok(!q.busy('b') && q.busy('a')); // b hadn't started, a is untouched
    await Promise.all([a, b, c]);
    assert.deepStrictEqual(log, ['run a', 'b queued', 'c queued', 'b cancelled', 'a finished', 'run c', 'c finished']);
  });
  await test('a camera added while its case is being worked on is included', async () => {
    const id = makeCase([200, 100]), e = engine({ ms: 80 }), run = identify(id, e);
    await wait(20);
    const wav = path.join(store.dir(id), 's2.wav'); fs.writeFileSync(wav, 'x'.repeat(200));
    store.update(id, (p) => { p.groups.push({ id: 'cam2', files: [{ duration: 50 }], tracks: [{ index: 0, wav, silent: false }] }); });
    speakers.again(id);
    const seen = await run;
    assert.deepStrictEqual(e.calls.map((c) => c[0]), [0, 1, 2]); assert.strictEqual(Object.keys(speakers.getSpeakers(id)).length, 3);
    assert.strictEqual(seen.filter((m) => m.state === 'finished').length, 1);
    speakers.again(id); assert.strictEqual(speakers.busy(id), false); // nothing running: nothing to do
  });
  await test('starting again right after Stop works', async () => {
    let runs = 0; const seen = [], q = caseQueue((_id, _emit, _o, signal) => { runs++; return new Promise((r) => { if (runs === 2) r(); else signal.addEventListener('abort', () => setTimeout(r, 30)); }); });
    q.start('a', (m) => seen.push(m.state)); q.cancel('a'); await q.start('a', (m) => seen.push(m.state));
    assert.strictEqual(runs, 2); assert.deepStrictEqual(seen, ['queued', 'cancelled', 'finished']);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
