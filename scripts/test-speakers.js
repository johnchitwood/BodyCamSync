'use strict';
// Speaker detection must never wait forever: whatever happens to its process, the app gets a result or an error.
// Uses stand-ins for the engine, so it needs no models.
//   node scripts/test-speakers.js   (part of npm test)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const store = require('../src/main/store');
const speakers = require('../src/main/speakers');
const { group, timeline, FRAMES, LOCAL, WINDOW, SHIFT } = require('../src/main/diarize');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-speakers-'));
store.init(path.join(tmp, 'data'));
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
let n = 0;
const DONE = 'process.send({ done: true, segments: [], clusters: [], wav: job.wav })';
// body: what the stand-in does with its job
async function run(body, { signal = new AbortController().signal, ...opts } = {}) {
  const file = path.join(tmp, `w${n++}.js`), seen = [];
  fs.writeFileSync(file, `process.on('message', (job) => { ${body} });`);
  const late = new Promise((_, rej) => setTimeout(() => rej(new Error('still waiting after 20 s')), 20000).unref());
  const r = await Promise.race([speakers.identify('x.wav', (p) => seen.push(p), signal, { file, stallSec: 1.5, tickMs: 100, ...opts }), late]);
  return { ...r, seen };
}

(async () => {
  await test('a normal run gives its result and progress', async () => {
    const r = await run(`process.send({ progress: 0.5 }); ${DONE}`);
    assert.strictEqual(r.wav, 'x.wav'); assert.deepStrictEqual(r.seen, [0.5]);
  });
  await test('an engine that is killed is reported', () => assert.rejects(run("process.kill(process.pid, 'SIGKILL')"), /The speaker engine stopped unexpectedly/));
  await test('an engine that quits without a result is reported', () => assert.rejects(run('process.exit(0)'), /stopped unexpectedly \(code 0\)/));
  await test('the last words of a crash are passed on', () => assert.rejects(run("console.error('bad model'); process.exitCode = 3; process.disconnect()"), /code 3\): bad model/));
  await test('a stuck engine is stopped and reported', () => assert.rejects(run('for (;;);', { stallSec: 0.6 }), /no progress/));
  await test('a slow engine that keeps reporting is left alone', async () => {
    const r = await run(`let i = 0; setInterval(() => { process.send({ progress: ++i / 10 }); if (i === 10) ${DONE}; }, 300)`);
    assert.strictEqual(r.seen.length, 10);
  });
  await test('an ordinary error is passed on', () => assert.rejects(run("process.send({ error: 'no data chunk' })"), /^Error: no data chunk$/));
  await test('Stop works while the engine is stuck', async () => {
    const ac = new AbortController(); setTimeout(() => ac.abort(), 300);
    await assert.rejects(run('for (;;);', { signal: ac.signal, stallSec: 60 }), /^Error: cancelled$/);
  });

  let seed = 1; const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  await test('voices are grouped as the textbook method does', () => {
    for (let round = 0; round < 20; round++) {
      const centres = Array.from({ length: 5 }, () => Array.from({ length: 6 }, () => rand() - 0.5));
      const prints = Array.from({ length: 40 }, () => centres[Math.floor(rand() * 5)].map((x) => x + (rand() - 0.5) * 0.5));
      const len = (a) => Math.hypot(...a), dist = (a, b) => 1 - a.reduce((t, x, i) => t + x * b[i], 0) / len(a) / len(b);
      let sets = prints.map((_, i) => [i]);
      for (;;) { // join the two closest groups, measured by their least alike members, until none are close enough
        let best = [0.4];
        for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) { const x = Math.max(...sets[i].flatMap((a) => sets[j].map((b) => dist(prints[a], prints[b])))); if (x < best[0]) best = [x, i, j]; }
        if (best.length === 1) break;
        sets[best[1]].push(...sets[best[2]]); sets.splice(best[2], 1);
      }
      const show = (l) => l.map((s) => [...s].sort((a, b) => a - b).join()).sort(), got = group(prints, 0.4), mine = [];
      got.forEach((g, i) => (mine[g] = mine[g] || []).push(i));
      assert.deepStrictEqual(show(mine), show(sets));
    }
  });
  await test('two people taking turns come out at the right times', () => {
    // A speaks for 20 s, then B for 20 s; each window only knows "person 0"
    const N = 31, labels = [], id = (w, k) => (w + (k * 270) / 16000 < 20 ? 'A' : 'B'), who = [];
    for (let w = 0; w < N; w++) {
      const m = new Uint8Array(LOCAL * FRAMES), here = [...new Set([id(w, 0), id(w, FRAMES - 1)])];
      for (let k = 0; k < FRAMES; k++) m[here.indexOf(id(w, k)) * FRAMES + k] = 1;
      labels.push(m); who.push(here.map((x) => (x === 'A' ? 0 : 1)));
    }
    const r = timeline(labels, (w, s) => who[w][s], WINDOW + (N - 1) * SHIFT);
    assert.deepStrictEqual(r.map((x) => x.speaker), [0, 1]);
    assert.ok(Math.abs(r[0].end - 20) < 0.05 && Math.abs(r[1].start - 20) < 0.05 && Math.abs(r[1].end - 40) < 0.1, JSON.stringify(r));
  });
  await test('70 minutes with thousands of separate voices needs little memory', () => {
    const N = 4200, m = new Uint8Array(LOCAL * FRAMES).fill(1, 0, FRAMES), labels = Array(N).fill(m);
    const before = process.memoryUsage().rss, r = timeline(labels, (w) => w, WINDOW + (N - 1) * SHIFT);
    assert.ok(r.length > 100); assert.ok(process.memoryUsage().rss - before < 500e6);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
