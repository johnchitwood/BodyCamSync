'use strict';
// Progress with percent complete, elapsed time and estimated time left, shared by every long job in the app.
//
// Meter         - one job measured in any unit of work (seconds of footage, bytes, or a 0..1 fraction).
// AnalysisMeter - opening a folder: three steps that run at unrelated speeds, so each step is timed on its own.
// The time left is always an estimate from the speed seen so far, and nothing is shown until there is enough to go on.
(function () {
  const MIN_SECONDS = 4;      // measure at least this long, and
  const MIN_SHARE = 0.02;     // at least this much of the job, before estimating
  const WINDOW_SECONDS = 45;  // then go by recent speed: at least this long,
  const WINDOW_SHARE = 0.08;  // and at least this much of the job
  const clockNow = () => Date.now() / 1000;

  class Meter {
    constructor(now = clockNow()) { this.t0 = now; this.done = 0; this.total = 0; this.samples = [{ t: now, done: 0 }]; }

    // `skip`: this work was already finished earlier (cached), so it says nothing about speed.
    update(done, total, { skip = false, now = clockNow() } = {}) {
      const jump = done - this.done;
      this.total = total;
      if (jump < -1e-9) this.samples = [{ t: now, done }]; // started over, e.g. the graphics card failed and the processor took over
      else if (skip) { for (const s of this.samples) s.done += jump; }
      else if (jump > 0) this.samples.push({ t: now, done });
      this.done = done;
      // Drop samples older than the window needs.
      while (this.samples.length > 2 && now - this.samples[1].t >= WINDOW_SECONDS && done - this.samples[1].done >= WINDOW_SHARE * total) this.samples.shift();
    }

    fraction() { return this.total > 0 ? Math.max(0, Math.min(1, this.done / this.total)) : 0; }

    // Seconds left, or null when there isn't enough to go on.
    eta(now = clockNow()) {
      const left = this.total - this.done;
      if (this.total <= 0) return null;
      if (left <= 1e-9) return 0;
      const first = this.samples[0], last = this.samples[this.samples.length - 1];
      const work = last.done - first.done;
      const span = last.t - first.t;
      if (work < MIN_SHARE * this.total || span < MIN_SECONDS) return null;
      const since = now - last.t;
      const usualGap = span / (this.samples.length - 1);
      // Count down between reports. If reports stop coming (a stalled drive), let the estimate grow instead.
      if (since <= 2 * usualGap + 2) return Math.max(0, left * (span / work) - since);
      return left * ((span + since) / work);
    }

    snapshot(now = clockNow()) { return { fraction: this.fraction(), elapsed: Math.max(0, now - this.t0), eta: this.eta(now) }; }
  }

  // ---------- opening a folder ----------
  // Seconds per unit of work, used to weigh the steps against each other. Replaced by what this computer and drive
  // actually managed as soon as one folder has been opened. audio: per byte read; sync: per second of audio per pair.
  const DEFAULT_RATES = { audio: 1 / 60e6, sync: 0.004 };
  const SCAN_SHARE = 0.03;
  const PHASES = ['audio', 'sync'];

  class AnalysisMeter {
    constructor({ rates = {}, onLearn = null, now = clockNow() } = {}) {
      this.t0 = now; this.learned = rates; this.latest = { ...rates }; this.onLearn = onLearn;
      this.phase = 'scan'; this.part = 0; this.phaseStart = now; this.meter = new Meter(now);
      this.work = null; this.took = {}; this.finished = false;
    }

    expected(p) { return ((this.work && this.work[p]) || 0) * (this.learned[p] || DEFAULT_RATES[p]); }

    // m: an 'analysis:progress' message: { phase, part (0..1 of this step), work: { audio: bytes, sync: seconds } }
    update(m, now = clockNow()) {
      if (m.work && !this.work) this.work = m.work;
      if (m.phase !== this.phase) {
        this.took[this.phase] = now - this.phaseStart;
        this.learn(this.phase);
        this.phase = m.phase; this.phaseStart = now; this.meter = new Meter(now); this.part = 0;
      }
      if (m.phase === 'done') { this.finished = true; return; }
      this.part = Math.max(this.part, m.part || 0);
      this.meter.update(this.part, 1, { now });
    }

    learn(p) {
      const work = this.work && this.work[p], sec = this.took[p];
      if (!PHASES.includes(p) || !work || sec < 2 || !this.onLearn) return;
      const rate = sec / work, old = this.learned[p];
      // Kept apart from `learned`, so the weight of each step doesn't shift in the middle of a run.
      this.latest[p] = old ? (old + rate) / 2 : rate;
      this.onLearn({ ...this.latest });
    }

    fraction() {
      if (this.finished) return 1;
      if (this.phase === 'scan') return SCAN_SHARE * this.part;
      const total = PHASES.reduce((a, p) => a + this.expected(p), 0);
      if (!total) return SCAN_SHARE;
      const at = PHASES.indexOf(this.phase);
      const done = PHASES.reduce((a, p, i) => a + this.expected(p) * (i < at ? 1 : i === at ? this.part : 0), 0);
      return SCAN_SHARE + (1 - SCAN_SHARE) * (done / total);
    }

    eta(now = clockNow()) {
      if (this.finished) return 0;
      if (this.phase === 'scan') return null;
      let here = this.meter.eta(now);
      // Nothing measured yet in this step: go by earlier folders, if there were any and that time hasn't run out.
      if (here === null && this.learned[this.phase]) {
        const left = this.expected(this.phase) - (now - this.phaseStart);
        if (left > 0) here = left;
      }
      if (here === null) return null;
      return PHASES.slice(PHASES.indexOf(this.phase) + 1).reduce((a, p) => a + this.expected(p), here);
    }

    snapshot(now = clockNow()) { return { fraction: this.fraction(), elapsed: Math.max(0, now - this.t0), eta: this.eta(now) }; }
  }

  // ---------- words ----------
  // 75 -> "1:15", 3675 -> "1:01:15"
  function clock(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
  }

  // Rounded to what an estimate can support: 5 s under a minute, 10 s under ten minutes, then whole minutes.
  function about(sec) {
    if (sec < 57.5) return `about ${Math.max(5, Math.round(sec / 5) * 5)} sec`;
    if (sec < 595) {
      const s = Math.round(sec / 10) * 10, r = s % 60;
      return `about ${Math.floor(s / 60)} min${r ? ` ${r} sec` : ''}`;
    }
    const m = Math.round(sec / 60);
    if (m < 60) return `about ${m} min`;
    return `about ${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`;
  }

  // Never says 100% while something is still running.
  function describe(snap) {
    const pct = Math.min(snap.fraction >= 1 && snap.eta === 0 ? 100 : 99, Math.floor(snap.fraction * 100 + 1e-6));
    const remaining = snap.eta === null ? null : snap.eta < 2.5 ? 'almost done' : about(snap.eta);
    return { pct, elapsed: clock(snap.elapsed), remaining };
  }

  const api = { Meter, AnalysisMeter, clock, about, describe };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; } // used by scripts/smoke.js

  // ---------- on screen ----------
  // Meters by name. Any element with data-prog="<name>" is kept up to date once a second, so elapsed time and the
  // countdown keep moving between reports.
  const meters = new Map();
  const start = (key, meter = new Meter()) => { meters.set(key, meter); return meter; };
  const stop = (key) => meters.delete(key);
  const update = (key, done, total, opts) => { (meters.get(key) || start(key)).update(done, total, opts); refresh(key); };

  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  function words(key) {
    const m = meters.get(key);
    const d = m ? describe(m.snapshot()) : { pct: 0, elapsed: '0:00', remaining: null };
    const r = d.remaining;
    return { ...d, remaining: r || 'estimating…', left: !r ? 'estimating time left' : r === 'almost done' ? r : `${r} left` };
  }

  function paint(el) {
    const w = words(el.dataset.prog);
    const set = (sel, text) => { const n = el.querySelector(sel); if (n && n.textContent !== text) n.textContent = text; };
    set('.prog-pct', `${w.pct}%`);
    set('.prog-elapsed', w.elapsed);
    set('.prog-left', cap(w.left));
    set('.prog-remaining', cap(w.remaining)); // where a heading already says "Time left"
    const bar = el.querySelector('[role=progressbar]');
    if (bar) { bar.setAttribute('aria-valuenow', w.pct); bar.setAttribute('aria-valuetext', `${w.pct}%, ${w.left}`); bar.firstElementChild.style.width = `${w.pct}%`; }
  }
  const refresh = (key) => document.querySelectorAll(`[data-prog="${key}"]`).forEach(paint);

  // Bar with the three figures under it, for the cards in the side panel and on the front screen.
  function html(key) {
    const w = words(key);
    return `<div class="prog" data-prog="${key}">
      <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${w.pct}" aria-valuetext="${w.pct}%, ${w.left}"><div style="width:${w.pct}%"></div></div>
      <div class="prog-figs"><b class="prog-pct">${w.pct}%</b><span><span class="prog-elapsed">${w.elapsed}</span> elapsed</span><span class="prog-left">${cap(w.left)}</span></div></div>`;
  }

  setInterval(() => document.querySelectorAll('[data-prog]').forEach(paint), 1000);

  window.BCS = window.BCS || {};
  window.BCS.progress = { ...api, start, stop, update, refresh, html };
})();
