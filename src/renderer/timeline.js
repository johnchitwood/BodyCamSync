'use strict';
// Multi-lane timeline: one lane per camera showing when it has footage and how loud it is.
(function () {
  let GUTTER = 150;
  // Above the lanes: a row for marked moments when there are any, then the times.
  const MARKS_H = 28, TIMES_H = 24, NO = 22;
  let RULER = TIMES_H;
  const FACE = 'Archivo, system-ui, sans-serif';
  const STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function fmt(t, showMs = false) {
    t = Math.max(0, t) + 1e-6; // sync leaves times like 11.9999999, which are 12
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
    const base = h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
    return showMs ? base + '.' + String(Math.floor((t % 1) * 1000)).padStart(3, '0') : base;
  }

  class Timeline {
    constructor(canvas, engine, { onSelect } = {}) {
      this.c = canvas; this.ctx = canvas.getContext('2d');
      this.engine = engine; this.onSelect = onSelect || (() => {});
      this.cams = [];
      this.v0 = 0; this.v1 = 1;
      this.hover = null;
      this.dragging = false;
      this.scrollY = 0;
      this.dirty = true;
      this._dpr = window.devicePixelRatio || 1;

      new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
      canvas.addEventListener('pointerdown', (e) => this._down(e));
      canvas.addEventListener('pointermove', (e) => this._move(e));
      canvas.addEventListener('pointerleave', () => { if (!this.dragging) { this.hover = null; this.dirty = true; } });
      canvas.addEventListener('pointerup', (e) => this._up(e));
      canvas.addEventListener('wheel', (e) => this._wheel(e), { passive: false });
      canvas.addEventListener('dblclick', (e) => { if (e.offsetX > GUTTER) this.fit(); });
      engine.on('time', () => { this.dirty = true; this._follow(); });
      engine.on('active', () => { this.ensureVisible(); this.dirty = true; });
      engine.on('coverage', () => { this.dirty = true; });
      canvas.addEventListener('keydown', (e) => {
        const to = { PageUp: engine.T - 10, PageDown: engine.T + 10, End: engine.duration }[e.key];
        if (to != null) { e.preventDefault(); e.stopPropagation(); engine.seek(to, { precise: true }); }
      });
      canvas.addEventListener('focus', () => this.describe());
      let told = 0;
      engine.on('time', () => { if (engine.playing) return; clearTimeout(told); told = setTimeout(() => this.describe(), 250); });
      const loop = () => { if (this.dirty) { this.dirty = false; this.draw(); } requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    }

    setCams(cams) {
      this.cams = cams;
      // the label column is as wide as the longest camera name (within limits)
      const ctx = this.ctx; ctx.save();
      ctx.font = `700 14px ${FACE}`;
      let w = 0; for (const c of cams) w = Math.max(w, ctx.measureText(c.shortLabel || c.label || '').width);
      ctx.restore();
      GUTTER = clamp(Math.ceil(w) + 30, 120, 260);
      this.fit();
    }
    setMarks(times) { this.marks = times || []; this.dirty = true; }
    setNotes(list) { this.notes = list || []; this.dirty = true; }          // marked moments: [{ t, title, n }] in time order
    setRange(a, b) { this.range = a == null && b == null ? null : [a, b]; this.dirty = true; } // clip start and end
    setClock(fn) { this.clock = fn; this.dirty = true; }                   // (T) => time of day, or null
    setSpans(spans) { this.spans = spans || []; this.dirty = true; } // when the person or thing picked in the Find tab is seen
    fit() { this.v0 = 0; this.v1 = Math.max(1, this.engine.duration); this.dirty = true; }
    // For screen readers: where the timeline stands, as a slider. Left alone while playing, so it isn't read out constantly.
    describe() {
      const at = window.BCS.fmtTime(this.engine.T), end = window.BCS.fmtTime(this.engine.duration), tod = this.clock && this.clock(this.engine.T);
      this.c.setAttribute('aria-valuemax', String(Math.round(this.engine.duration)));
      this.c.setAttribute('aria-valuenow', String(Math.round(this.engine.T)));
      this.c.setAttribute('aria-valuetext', `${tod ? tod + ', ' : ''}${at} of ${end}`);
    }
    invalidate() { this.dirty = true; }
    // Advanced menu: functions, so flags and silences follow sync changes. flags: [{ t, n }], silences(cam): [{ s, e }]
    setAnalysis({ flags, silences }) { this.flags = flags; this.silences = silences; this.dirty = true; }

    resize() {
      const r = this.c.parentElement.getBoundingClientRect();
      this._dpr = window.devicePixelRatio || 1;
      this.w = Math.max(1, Math.floor(r.width)); this.h = Math.max(1, Math.floor(r.height));
      this.c.width = Math.floor(this.w * this._dpr); this.c.height = Math.floor(this.h * this._dpr);
      this.dirty = true;
    }

    t2x(t) { return GUTTER + ((t - this.v0) / (this.v1 - this.v0)) * (this.w - GUTTER - 12); }
    x2t(x) { return this.v0 + ((x - GUTTER) / (this.w - GUTTER - 12)) * (this.v1 - this.v0); }

    // Lanes get as tall as fit (20-60px). With many cameras they stop shrinking and the list scrolls.
    laneGeom() {
      RULER = TIMES_H + (this.notes && this.notes.length ? MARKS_H : 0);
      const n = Math.max(1, this.cams.length);
      const viewH = Math.max(10, this.h - RULER - 6);
      const gap = 3;
      const lh = clamp(Math.floor((viewH - 4 - gap * (n - 1)) / n), 20, 60);
      const content = 4 + n * lh + (n - 1) * gap;
      const maxScroll = Math.max(0, content - viewH);
      this.scrollY = clamp(this.scrollY || 0, 0, maxScroll);
      return { lh, gap, top: RULER + 4, content, viewH, maxScroll };
    }

    ensureVisible() {
      const i = this.cams.findIndex((c) => c.id === this.engine.activeId);
      if (i < 0 || !this.h) return;
      const { lh, gap, viewH, maxScroll } = this.laneGeom();
      const y0 = 4 + i * (lh + gap), y1 = y0 + lh;
      if (y0 < this.scrollY) this.scrollY = y0 - 4;
      else if (y1 > this.scrollY + viewH) this.scrollY = y1 - viewH + 6;
      this.scrollY = clamp(this.scrollY, 0, maxScroll);
      this.dirty = true;
    }

    // height that shows every camera lane without scrolling
    fitHeight() {
      const n = Math.max(1, this.cams.length);
      return MARKS_H + TIMES_H + 6 + 4 + Math.min(n, 8) * 27 + 8;
    }

    _follow() {
      if (this.dragging || !this.engine.playing) return;
      const T = this.engine.T;
      const span = this.v1 - this.v0;
      if (span >= this.engine.duration - 0.01) return;
      if (T > this.v1 - span * 0.06 || T < this.v0) {
        this.v0 = clamp(T - span * 0.12, 0, Math.max(0, this.engine.duration - span));
        this.v1 = this.v0 + span;
      }
    }

    // ---- interaction ----
    _timeAt(e) { return clamp(this.x2t(e.offsetX), 0, this.engine.duration); }
    _laneAt(y) {
      const { lh, gap, top } = this.laneGeom();
      if (y < RULER) return -1;
      const i = Math.floor((y + this.scrollY - top) / (lh + gap));
      return i >= 0 && i < this.cams.length ? i : -1;
    }
    _down(e) {
      this.c.setPointerCapture(e.pointerId);
      if (e.offsetX < GUTTER) {
        const i = this._laneAt(e.offsetY);
        if (i >= 0) this.onSelect(this.cams[i].id);
        return;
      }
      this.dragging = true;
      this._wasPlaying = this.engine.playing;
      if (this._wasPlaying) this.engine.pause();
      this.engine.scrub(this._timeAt(e));
    }
    _move(e) {
      this.hover = e.offsetX >= GUTTER ? { x: e.offsetX, t: this._timeAt(e) } : null;
      this.dirty = true;
      if (this.dragging) this.engine.scrub(this._timeAt(e));
    }
    _up(e) {
      if (!this.dragging) return;
      this.dragging = false;
      this.engine.seek(this._timeAt(e), { precise: true });
      if (this._wasPlaying) this.engine.play();
    }
    _wheel(e) {
      e.preventDefault();
      const dur = Math.max(1, this.engine.duration);
      if (e.ctrlKey || e.metaKey) {
        const f = Math.exp(e.deltaY * 0.01);
        const tc = this.x2t(e.offsetX);
        let span = clamp((this.v1 - this.v0) * f, 4, dur);
        const rel = (tc - this.v0) / (this.v1 - this.v0);
        this.v0 = clamp(tc - rel * span, 0, dur - span); this.v1 = this.v0 + span;
      } else {
        const { maxScroll } = this.laneGeom();
        const horizontal = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
        if (!horizontal && maxScroll > 0) {
          // many cameras: the wheel scrolls the lanes up and down
          this.scrollY = clamp(this.scrollY + e.deltaY, 0, maxScroll);
        } else {
          const span = this.v1 - this.v0;
          const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          this.v0 = clamp(this.v0 + d * (span / (this.w - GUTTER)), 0, Math.max(0, dur - span)); this.v1 = this.v0 + span;
        }
      }
      this.dirty = true;
    }

    // ---- drawing ----
    draw() {
      const ctx = this.ctx;
      const W = this.w, H = this.h;
      if (!W) return;
      ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const BLACK = '#000', GRAY = '#4a4a4a', YELLOW = '#ffd21f';
      const geom = this.laneGeom(), { lh, gap, top } = geom;
      const left = GUTTER, right = W - 14, text = (t, x, y, w = 400, size = 14) => { ctx.font = `${w} ${size}px ${FACE}`; ctx.fillText(t, x, y); };
      const activeId = this.engine.activeId;
      ctx.textBaseline = 'middle'; ctx.textAlign = 'left';

      // times
      const pxPerSec = (right - left) / (this.v1 - this.v0), timesY = RULER - TIMES_H / 2;
      const step = STEPS.find((s) => s * pxPerSec >= 100) || STEPS[STEPS.length - 1];
      ctx.fillStyle = GRAY;
      for (let t = Math.ceil(this.v0 / step) * step; t <= this.v1 + 1e-6; t += step) {
        const x = this.t2x(t);
        if (x > right - 34) continue;
        text(fmt(t, step < 1), x + 6, timesY + 1); ctx.fillRect(Math.round(x), RULER - 17, 1, 13);
      }

      // lanes
      ctx.save(); ctx.beginPath(); ctx.rect(0, RULER, W, H - RULER); ctx.clip();
      this.cams.forEach((c, i) => {
        const y = top + i * (lh + gap) - this.scrollY;
        if (y + lh < RULER || y > H) return;
        const active = c.id === activeId, mid = y + lh / 2;
        ctx.save(); ctx.beginPath(); ctx.rect(0, y, GUTTER - 8, lh); ctx.clip();
        ctx.fillStyle = active ? BLACK : GRAY; text(c.shortLabel || c.label, 15, mid + 1, active ? 700 : 400);
        ctx.restore();

        // coverage
        const xs = clamp(this.t2x(c.start), left, right), xe = clamp(this.t2x(c.start + c.duration), left, right);
        if (xe <= xs) return;
        ctx.fillStyle = active ? '#fff' : '#f7f7f7'; ctx.fillRect(xs, y, xe - xs, lh);
        // stretches where this camera's sound track is silent have a dotted line, and say so where there is room
        const hush = (this.silences ? this.silences(c) : []).filter((q) => q.e > this.v0 && q.s < this.v1).map((q) => [clamp(this.t2x(q.s), xs, xe), clamp(this.t2x(q.e), xs, xe)]).map(([a, b]) => [a, Math.max(b, a + 2)]);
        // waveform
        const env = c.env || [], hop = c.envHop || 0.5;
        ctx.fillStyle = active ? BLACK : '#7d7d7d';
        for (let x = Math.ceil(xs); x < xe; x++) {
          if (hush.some(([a, b]) => x >= a && x < b)) { if (x % 6 < 2) ctx.fillRect(x, mid - 0.5, 1, 1); continue; }
          const i0 = Math.max(0, Math.floor((this.x2t(x) - c.start) / hop)), i1 = Math.min(env.length - 1, Math.floor((this.x2t(x + 1) - c.start) / hop));
          let m = 0;
          for (let k = i0; k <= i1; k++) if (env[k] > m) m = env[k];
          const half = Math.max(0.5, clamp((m / 255 - 0.22) / 0.72, 0, 1) * (lh / 2 - 2));
          ctx.fillRect(x, mid - half, 1, half * 2);
        }
        for (const [a, b] of hush) {
          ctx.font = `400 14px ${FACE}`; const w = ctx.measureText('No sound').width;
          if (b - a < w + 14) continue;
          const x = (a + b - w) / 2;
          ctx.fillStyle = active ? '#fff' : '#f7f7f7'; ctx.fillRect(x - 5, y, w + 10, lh);
          ctx.fillStyle = GRAY; text('No sound', x, mid + 1);
        }
        // when the person or thing picked in Find is in view on this camera; gray while the match is unconfirmed
        for (const s of this.spans || []) {
          if (s.cam !== c.id || s.t1 < this.v0 || s.t0 > this.v1) continue;
          const a = clamp(this.t2x(s.t0), left, right), b = Math.max(a + 3, clamp(this.t2x(s.t1), left, right));
          ctx.fillStyle = '#fff'; ctx.fillRect(a - 1, y + lh - 7, b - a + 2, 7);
          ctx.fillStyle = s.faint ? '#8a8a8a' : BLACK; ctx.fillRect(a, y + lh - 6, b - a, 6);
        }
      });
      ctx.restore();
      if (geom.maxScroll > 0) {
        const th = Math.max(24, (geom.viewH * geom.viewH) / geom.content);
        ctx.fillStyle = '#8a8a8a'; ctx.fillRect(W - 8, RULER + 3 + (geom.viewH - th) * (this.scrollY / geom.maxScroll), 5, th);
      }

      // clip range
      if (this.range) {
        const [a, b] = this.range;
        const xa = clamp(this.t2x(a == null ? b : a), left, right), xb = clamp(this.t2x(b == null ? a : b), left, right);
        if (a != null && b != null && xb > xa) { ctx.fillStyle = 'rgba(0, 0, 0, .13)'; ctx.fillRect(xa, RULER, xb - xa, H - RULER); }
        ctx.fillStyle = BLACK;
        for (const [t, dir] of [[a, 1], [b, -1]]) {
          if (t == null || t < this.v0 || t > this.v1) continue;
          const x = Math.round(this.t2x(t));
          ctx.fillRect(x - 1, RULER, 2, H - RULER); ctx.fillRect(dir > 0 ? x : x - 8, RULER, 8, 3); ctx.fillRect(dir > 0 ? x : x - 8, H - 3, 8, 3);
        }
      }

      // search matches
      ctx.fillStyle = BLACK;
      for (const t of this.marks || []) if (t >= this.v0 && t <= this.v1) ctx.fillRect(Math.round(this.t2x(t)) - 1, RULER - 5, 2, 8);

      // timer events, numbered as in the Timer's list: outlined, since they are not the yellow marks
      for (const f of this.flags ? this.flags() : []) {
        if (f.t < this.v0 || f.t > this.v1) continue;
        const x = Math.round(this.t2x(f.t)), w = Math.max(18, String(f.n).length * 8 + 8);
        ctx.fillStyle = BLACK; for (let y = RULER; y < H; y += 6) ctx.fillRect(x, y, 1, 3);
        ctx.fillRect(x - w / 2, RULER, w, 18); ctx.fillStyle = '#fff'; ctx.fillRect(x - w / 2 + 2, RULER + 2, w - 4, 14);
        ctx.fillStyle = BLACK; ctx.textAlign = 'center'; text(String(f.n), x, RULER + 10, 700, 12); ctx.textAlign = 'left';
      }

      // playhead
      const px = this.t2x(this.engine.T);
      if (px >= left - 1 && px <= right + 1) { ctx.fillStyle = BLACK; ctx.fillRect(Math.round(px) - 1, 0, 2, H); }

      // marked moments: the number at its time, and the name where there is room before the next one
      const seen = (this.notes || []).filter((n) => n.t >= this.v0 && n.t <= this.v1).map((n) => ({ ...n, w: Math.max(NO, String(n.n).length * 9 + 10) })).map((n) => ({ ...n, x: Math.round(this.t2x(n.t)) }));
      seen.forEach((n, i) => {
        const at = Math.min(n.x, W - n.w), next = seen[i + 1] ? seen[i + 1].x - 8 : W - 4, room = next - (at + n.w + 7);
        ctx.fillStyle = YELLOW; ctx.fillRect(at, 1, n.w, NO);
        ctx.fillStyle = BLACK; ctx.textAlign = 'center'; text(String(n.n), at + n.w / 2, 13, 700); ctx.textAlign = 'left';
        ctx.font = `400 14px ${FACE}`; let t = n.title || '';
        if (ctx.measureText(t).width > room) { if (room < 60) return; while (t && ctx.measureText(t + '…').width > room) t = t.slice(0, -1); t = t.trim() + '…'; }
        ctx.fillStyle = '#e6e6e6'; ctx.fillRect(at + n.w, 0, ctx.measureText(t).width + 12, NO + 2);
        ctx.fillStyle = BLACK; text(t, at + n.w + 7, 13);
      });

      // the time under the pointer
      if (this.hover && !this.dragging) {
        const hx = Math.round(this.hover.x);
        ctx.fillStyle = '#7d7d7d'; ctx.fillRect(hx, RULER, 1, H - RULER);
        const label = fmt(this.hover.t, true) + (this.clock ? ', ' + this.clock(this.hover.t) : '');
        ctx.font = `700 14px ${FACE}`; const tw = ctx.measureText(label).width + 14, bx = clamp(hx - tw / 2, left, W - tw - 4);
        ctx.fillStyle = BLACK; ctx.fillRect(bx, RULER - 22, tw, 21);
        ctx.fillStyle = '#fff'; text(label, bx + 7, RULER - 11, 700);
      }
    }
  }

  window.BCS = window.BCS || {};
  window.BCS.Timeline = Timeline;
  window.BCS.fmtTime = fmt;
})();
