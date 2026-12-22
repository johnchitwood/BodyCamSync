'use strict';
// Runs one clearer listening copy off the main thread: ffmpeg decodes -> Denoiser -> ffmpeg writes FLAC.
const { parentPort, workerData } = require('worker_threads');
const { spawn } = require('child_process');
const { Denoiser } = require('./denoise');

const RATE = 24000;
const { ffmpeg, input, output, duration } = workerData;

function run(args, stdio) {
  const p = spawn(ffmpeg, ['-hide_banner', '-v', 'error', '-y', ...args], { stdio });
  p.log = ''; p.stderr.on('data', (d) => { p.log = (p.log + d).slice(-2000); });
  p.done = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(p.log.trim() || `ffmpeg exited ${code}`))));
  });
  p.done.catch(() => {}); // awaited below; this only avoids an early "unhandled" report
  return p;
}

(async () => {
  const dec = run(['-nostdin', '-i', input, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], ['ignore', 'pipe', 'pipe']);
  const enc = run(['-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', 'pipe:0', '-c:a', 'flac', '-sample_fmt', 's16', '-f', 'flac', output], ['pipe', 'ignore', 'pipe']);
  parentPort.on('message', () => { dec.kill('SIGKILL'); enc.kill('SIGKILL'); });
  enc.stdin.on('error', () => {}); // a failed encoder is reported through enc.done
  const dn = new Denoiser(RATE);
  const write = async (pcm) => {
    if (!pcm.length || enc.exitCode != null) return;
    if (!enc.stdin.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength))) await Promise.race([new Promise((r) => enc.stdin.once('drain', r)), enc.done.catch(() => {})]);
  };
  let left = Buffer.alloc(0), last = 0;
  for await (const chunk of dec.stdout) {
    const buf = left.length ? Buffer.concat([left, chunk]) : chunk;
    const n = buf.length >> 1;
    const pcm = new Int16Array(n);
    for (let i = 0; i < n; i++) pcm[i] = buf.readInt16LE(i * 2);
    left = buf.subarray(n * 2);
    await write(dn.push(pcm));
    const now = Date.now();
    if (duration && now - last > 250) { last = now; parentPort.postMessage({ pct: Math.min(1, dn.count / RATE / duration) }); }
  }
  await dec.done;
  await write(dn.flush());
  enc.stdin.end();
  await enc.done;
  parentPort.postMessage({ done: true, samples: dn.count, seconds: dn.count / RATE });
})().catch((e) => parentPort.postMessage({ error: String((e && e.message) || e) }));
