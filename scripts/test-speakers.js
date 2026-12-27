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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-speakers-'));
store.init(path.join(tmp, 'data'));
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
let n = 0;
const DONE = 'process.send({ done: true, segments: [], clusters: [], threads: job.threads })';
// body: what the stand-in does with its job
async function run(body, { signal = new AbortController().signal, ...opts } = {}) {
  const file = path.join(tmp, `w${n++}.js`), seen = [];
  fs.writeFileSync(file, `process.on('message', (job) => { ${body} });`);
  const late = new Promise((_, rej) => setTimeout(() => rej(new Error('still waiting after 20 s')), 20000).unref());
  const r = await Promise.race([speakers.identify('x.wav', 60, (p) => seen.push(p), signal, { file, stallSec: 1.5, tickMs: 100, ...opts }), late]);
  return { ...r, seen };
}

(async () => {
  await test('a normal run gives its result and progress', async () => {
    const r = await run(`process.send({ progress: 0.5 }); ${DONE}`);
    assert.strictEqual(r.threads, 4); assert.deepStrictEqual(r.seen, [0.5]);
  });
  await test('an engine that is killed is reported', () => assert.rejects(run("process.kill(process.pid, 'SIGKILL')"), /Tried twice: the speaker engine stopped unexpectedly/));
  await test('an engine that quits without a result is reported', () => assert.rejects(run('process.exit(0)'), /stopped unexpectedly \(code 0\)/));
  await test('the last words of a crash are passed on', () => assert.rejects(run("console.error('bad model'); process.exitCode = 3; process.disconnect()"), /code 3\): bad model/));
  await test('a stuck engine is stopped and reported', () => assert.rejects(run('for (;;);', { stallSec: 0.6 }), /no progress/));
  await test('a slow engine that keeps reporting is left alone', async () => {
    const r = await run(`let i = 0; setInterval(() => { process.send({ progress: ++i / 10 }); if (i === 10) ${DONE}; }, 300)`);
    assert.strictEqual(r.threads, 4); assert.strictEqual(r.seen.length, 10);
  });
  await test('a crash with four threads is tried again with one', async () => {
    const r = await run(`if (job.threads > 1) process.kill(process.pid, 'SIGKILL'); else ${DONE}`);
    assert.strictEqual(r.threads, 1);
  });
  await test('an ordinary error is passed on without a second try', () => assert.rejects(run("process.send({ error: 'no data chunk' })"), /^Error: no data chunk$/));
  await test('the Mac app runs the engine in its own copy of Node, and others in Electron', () => {
    const res = path.join(tmp, 'Resources'); fs.mkdirSync(path.join(res, 'bin'), { recursive: true });
    assert.strictEqual(speakers.runtime('darwin', res), process.execPath); // copy missing
    fs.writeFileSync(path.join(res, 'bin', 'node'), '');
    assert.strictEqual(speakers.runtime('darwin', res), path.join(res, 'bin', 'node'));
    assert.strictEqual(speakers.runtime('win32', res), process.execPath);
  });
  await test('Stop works while the engine is stuck', async () => {
    const ac = new AbortController(); setTimeout(() => ac.abort(), 300);
    await assert.rejects(run('for (;;);', { signal: ac.signal, stallSec: 60 }), /^Error: cancelled$/);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
