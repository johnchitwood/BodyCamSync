'use strict';
// Steady-noise reduction for the "clearer listening copy" (see listening.js).
//
// Short-time spectral filtering: for each frequency band the background level is followed through the recording
// (the quietest moments of the last ~1.5 s), and bands that are not above that background are turned down. Nothing is
// ever turned down by more than FLOOR, so faint sounds stay audible instead of being erased.
// Output has exactly as many samples as the input and is not shifted in time, so it stays lined up with the video.
const N = 1024, HOP = 512;
const FLOOR = 0.13;            // about -18 dB: the most any sound is reduced
const SUB = 9, SUBS = 8;       // background = minimum over SUBS blocks of SUB frames (~1.5 s at 24 kHz)
const BIAS = 3.5;              // a minimum sits below the average background level; this corrects for it

const cosT = new Float64Array(N / 2), sinT = new Float64Array(N / 2), rev = new Uint16Array(N), win = new Float64Array(N);
for (let i = 0; i < N / 2; i++) { cosT[i] = Math.cos((2 * Math.PI * i) / N); sinT[i] = Math.sin((2 * Math.PI * i) / N); }
for (let i = 0, bits = Math.log2(N); i < N; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r; }
for (let i = 0; i < N; i++) win[i] = Math.sin((Math.PI * (i + 0.5)) / N); // its square sums to 1 at half overlap

function fft(re, im, inverse) {
  for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let s = 0; s < N; s += size) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const wr = cosT[t], wi = inverse ? sinT[t] : -sinT[t];
        const a = s + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
}

class Denoiser {
  constructor(sampleRate, lowCut = 130) {
    const bins = N / 2 + 1;
    this.inBuf = new Float64Array(N);      // the last N input samples; starts with HOP zeros before the recording
    this.fill = HOP;
    this.tail = new Float64Array(HOP);     // second half of the previous frame, waiting to be overlapped
    this.skip = HOP;                       // output that belongs to the zeros in front
    this.count = 0; this.written = 0;
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.smooth = null; this.noise = new Float64Array(bins); this.prev = new Float64Array(bins);
    this.cur = new Float64Array(bins).fill(Infinity);
    this.blocks = []; this.frame = 0;
    this.gain = new Float64Array(bins);
    // wind and handling rumble sit below speech: fade out everything under lowCut
    this.low = new Float64Array(bins);
    for (let k = 0; k < bins; k++) { const f = (k * sampleRate) / N; this.low[k] = f >= lowCut ? 1 : Math.pow(f / lowCut, 3); }
  }

  _frame(out) {
    const { re, im, gain, low } = this, bins = N / 2 + 1;
    for (let i = 0; i < N; i++) { re[i] = this.inBuf[i] * win[i]; im[i] = 0; }
    fft(re, im, false);
    const first = !this.smooth;
    if (first) this.smooth = new Float64Array(bins);
    for (let k = 0; k < bins; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const s = this.smooth[k] = first ? p : 0.5 * this.smooth[k] + 0.5 * p;
      if (s < this.cur[k]) this.cur[k] = s;
      let m = this.cur[k];
      for (let b = 0; b < this.blocks.length; b++) if (this.blocks[b][k] < m) m = this.blocks[b][k];
      const noise = this.noise[k] = m * BIAS + 1e-9;
      const post = p / noise;
      const prio = 0.96 * this.prev[k] / noise + 0.04 * Math.max(0, post - 1);
      const g = Math.max(FLOOR, prio / (1 + prio));
      this.prev[k] = g * g * p;
      gain[k] = g * low[k];
    }
    if (++this.frame % SUB === 0) {
      this.blocks.push(this.cur); if (this.blocks.length > SUBS - 1) this.blocks.shift();
      this.cur = new Float64Array(bins).fill(Infinity);
    }
    for (let k = 0; k < bins; k++) {
      re[k] *= gain[k]; im[k] *= gain[k];
      if (k > 0 && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    }
    fft(re, im, true);
    for (let i = 0; i < HOP; i++) { out.push((re[i] * win[i]) / N + this.tail[i]); this.tail[i] = (re[i + HOP] * win[i + HOP]) / N; }
    this.inBuf.copyWithin(0, HOP); this.fill = HOP;
  }

  _emit(out, limit) {
    const from = Math.min(this.skip, out.length); this.skip -= from;
    const n = Math.max(0, Math.min(out.length - from, limit - this.written));
    const pcm = new Int16Array(n);
    for (let i = 0; i < n; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(out[from + i])));
    this.written += n;
    return pcm;
  }

  // Feed 16-bit samples; returns the finished ones (a little behind the input until flush()).
  push(samples) {
    const out = [];
    for (let i = 0; i < samples.length; i++) { this.inBuf[this.fill++] = samples[i]; if (this.fill === N) this._frame(out); }
    this.count += samples.length;
    return this._emit(out, Infinity);
  }
  flush() {
    const out = [];
    while (this.written + Math.max(0, out.length - this.skip) < this.count) { this.inBuf.fill(0, this.fill); this._frame(out); }
    return this._emit(out, this.count);
  }
}

module.exports = { Denoiser };
