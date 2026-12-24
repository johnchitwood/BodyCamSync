'use strict';
// The arithmetic behind "Find people and objects": getting frames into the shape each model expects, reading the
// models' answers, and joining detections from frame to frame into sightings. No model, file or window is touched
// here, so all of it can be checked by scripts/smoke.js.
const zlib = require('zlib');

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---------- what the object model can name ----------
// The model knows 80 everyday things. Only the ones that could matter in police video are kept. It has no class for
// firearms, holsters, Tasers, badges, drugs or paper, and the app says so.
const CLASSES = {
  0: 'person', 1: 'bicycle', 2: 'car', 3: 'motorcycle', 5: 'bus', 7: 'truck', 15: 'cat', 16: 'dog',
  24: 'backpack', 25: 'umbrella', 26: 'handbag', 28: 'suitcase', 34: 'baseball bat', 39: 'bottle', 40: 'wine glass',
  41: 'cup', 43: 'knife', 63: 'laptop', 67: 'cell phone', 76: 'scissors',
};
const VEHICLE = new Set([2, 5, 7]);           // car, bus and truck are easily confused, so one track may switch between them
const family = (cls) => (VEHICLE.has(cls) ? 2 : cls);

// ---------- frames ----------
// Picture k must be the one on screen at k / fps seconds, or boxes trail behind when the camera swings. "round=up" does
// that; ffmpeg's default would hand over a picture from up to half a step later.
const sampling = (fps, w, h) => `fps=${fps}:start_time=0:round=up,scale=${w}:${h}:flags=bilinear`;

// Shrink an RGB frame to fit size x size (top left, grey padding) as planar BGR floats, the way YOLOX was trained.
function yoloxInput(rgb, W, H, size, out) {
  const r = Math.min(size / W, size / H);
  const w = Math.round(W * r), h = Math.round(H * r), n = size * size;
  out.fill(114);
  const x0 = new Int32Array(w), x1 = new Int32Array(w), fx = new Float32Array(w);
  for (let x = 0; x < w; x++) { const s = clamp((x + 0.5) / r - 0.5, 0, W - 1); x0[x] = Math.floor(s); x1[x] = Math.min(W - 1, x0[x] + 1); fx[x] = s - x0[x]; x0[x] *= 3; x1[x] *= 3; }
  for (let y = 0; y < h; y++) {
    const s = clamp((y + 0.5) / r - 0.5, 0, H - 1);
    const ya = Math.floor(s), fy = s - ya, a = ya * W * 3, b = Math.min(H - 1, ya + 1) * W * 3;
    for (let x = 0; x < w; x++) {
      const i = y * size + x, f = fx[x], p = x0[x], q = x1[x];
      for (let c = 0; c < 3; c++) {
        const top = rgb[a + p + c] * (1 - f) + rgb[a + q + c] * f, bot = rgb[b + p + c] * (1 - f) + rgb[b + q + c] * f;
        out[(2 - c) * n + i] = top * (1 - fy) + bot * fy;
      }
    }
  }
  return r;
}

// Full-size frame as planar BGR floats, padded on the right and bottom to pw x ph.
function yunetInput(rgb, W, H, pw, ph, out) {
  const n = pw * ph;
  if (pw !== W || ph !== H) out.fill(0);
  for (let y = 0; y < H; y++) {
    let p = y * W * 3, i = y * pw;
    for (let x = 0; x < W; x++, p += 3, i++) { out[2 * n + i] = rgb[p]; out[n + i] = rgb[p + 1]; out[i] = rgb[p + 2]; }
  }
}

function iou(a, b) {
  const x = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (x <= 0 || y <= 0) return 0;
  const i = x * y;
  return i / (a.w * a.h + b.w * b.h - i);
}
function nms(dets, thr) {
  dets.sort((a, b) => b.s - a.s);
  const keep = [];
  for (const d of dets) if (!keep.some((k) => family(k.cls) === family(d.cls) && iou(k, d) > thr)) keep.push(d);
  return keep;
}

// Boxes come back in pixels of the frame that went in.
function yoloxOutput(data, size, r, W, H, minScore) {
  const dets = [], stride5 = 85, ids = Object.keys(CLASSES).map(Number);
  let k = 0;
  for (const st of [8, 16, 32]) {
    const g = size / st;
    for (let gy = 0; gy < g; gy++) for (let gx = 0; gx < g; gx++, k += stride5) {
      const obj = data[k + 4];
      if (obj < minScore) continue;
      let best = 0, cls = -1;
      for (let c = 0; c < 80; c++) if (data[k + 5 + c] > best) { best = data[k + 5 + c]; cls = c; }
      const s = obj * best;
      if (s < minScore || !ids.includes(cls)) continue;
      const w = Math.exp(data[k + 2]) * st / r, h = Math.exp(data[k + 3]) * st / r;
      const x = (data[k] + gx) * st / r - w / 2, y = (data[k + 1] + gy) * st / r - h / 2;
      const X = clamp(x, 0, W), Y = clamp(y, 0, H);
      dets.push({ x: X, y: Y, w: clamp(x + w, 0, W) - X, h: clamp(y + h, 0, H) - Y, s, cls });
    }
  }
  return nms(dets.filter((d) => d.w > 2 && d.h > 2), 0.5);
}

function yunetOutput(out, pw, ph, W, H, minScore) {
  const dets = [];
  for (const st of [8, 16, 32]) {
    const cols = pw / st, rows = ph / st;
    const cls = out[`cls_${st}`].data, obj = out[`obj_${st}`].data, bb = out[`bbox_${st}`].data, kp = out[`kps_${st}`].data;
    for (let r = 0, i = 0; r < rows; r++) for (let c = 0; c < cols; c++, i++) {
      const s = Math.sqrt(clamp(cls[i], 0, 1) * clamp(obj[i], 0, 1));
      if (s < minScore) continue;
      const w = Math.exp(bb[i * 4 + 2]) * st, h = Math.exp(bb[i * 4 + 3]) * st;
      const x = (c + bb[i * 4]) * st - w / 2, y = (r + bb[i * 4 + 1]) * st - h / 2;
      if (x + w / 2 > W || y + h / 2 > H) continue;
      const pts = [];
      for (let j = 0; j < 5; j++) pts.push((kp[i * 10 + j * 2] + c) * st, (kp[i * 10 + j * 2 + 1] + r) * st);
      dets.push({ x, y, w, h, s, cls: 0, pts });
    }
  }
  return nms(dets, 0.3);
}

// ---------- faces ----------
// Where the eyes, nose and mouth corners must land in the 112 x 112 picture the face model compares.
const TEMPLATE = [38.2946, 51.6963, 73.5318, 51.5014, 56.0252, 71.7366, 41.5493, 92.3655, 70.7299, 92.2041];

// Least-squares turn + scale + shift that carries the five points onto the template. Returns the inverse map.
function alignTransform(pts) {
  let mx = 0, my = 0, tx = 0, ty = 0;
  for (let i = 0; i < 5; i++) { mx += pts[i * 2] / 5; my += pts[i * 2 + 1] / 5; tx += TEMPLATE[i * 2] / 5; ty += TEMPLATE[i * 2 + 1] / 5; }
  let a = 0, b = 0, d = 0;
  for (let i = 0; i < 5; i++) {
    const x = pts[i * 2] - mx, y = pts[i * 2 + 1] - my, u = TEMPLATE[i * 2] - tx, v = TEMPLATE[i * 2 + 1] - ty;
    a += x * u + y * v; b += x * v - y * u; d += x * x + y * y;
  }
  a /= d || 1; b /= d || 1;
  const q = a * a + b * b || 1;
  // template -> frame
  return (u, v) => { const X = u - tx, Y = v - ty; return [(a * X + b * Y) / q + mx, (-b * X + a * Y) / q + my]; };
}
function sample(rgb, W, H, x, y, out, o) {
  x = clamp(x, 0, W - 1.001); y = clamp(y, 0, H - 1.001);
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, p = (yi * W + xi) * 3, q = p + W * 3;
  for (let c = 0; c < 3; c++) out[o + c] = (rgb[p + c] * (1 - fx) + rgb[p + 3 + c] * fx) * (1 - fy) + (rgb[q + c] * (1 - fx) + rgb[q + 3 + c] * fx) * fy;
}
function alignFace(rgb, W, H, pts) {
  const inv = alignTransform(pts), out = new Uint8Array(112 * 112 * 3);
  for (let v = 0, o = 0; v < 112; v++) for (let u = 0; u < 112; u++, o += 3) { const [x, y] = inv(u, v); sample(rgb, W, H, x, y, out, o); }
  return out;
}
function sfaceInput(crop, out) {
  const n = 112 * 112;
  for (let i = 0; i < n; i++) { out[i] = crop[i * 3]; out[n + i] = crop[i * 3 + 1]; out[2 * n + i] = crop[i * 3 + 2]; }
}

// 0..1: how useful this look at a face is for comparing. Small, turned-away and blurred faces score low.
function faceQuality(d, crop) {
  const [ex, ey, fx, fy, nx, ny] = d.pts;
  const dx = fx - ex, dy = fy - ey, eye = Math.hypot(dx, dy) || 1;
  const off = Math.abs((nx - (ex + fx) / 2) * dx + (ny - (ey + fy) / 2) * dy) / (eye * eye); // nose off-centre, in eye widths
  const wide = clamp(eye / d.w / 0.36, 0, 1);                                                 // eyes close together: turned away
  let lap = 0, n = 0;
  const g = (x, y) => crop[(y * 112 + x) * 3 + 1];
  for (let y = 20; y < 100; y += 2) for (let x = 20; x < 92; x += 2) { const v = 4 * g(x, y) - g(x - 1, y) - g(x + 1, y) - g(x, y - 1) - g(x, y + 1); lap += v * v; n++; }
  const sharp = clamp(Math.sqrt(lap / n) / 8, 0.3, 1);
  return clamp(Math.min(d.w, d.h) / 90, 0, 1) * d.s * clamp(1 - off, 0.1, 1) * wide * sharp;
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
function unit(v) { const n = Math.sqrt(dot(v, v)) || 1; return Array.from(v, (x) => x / n); }
function meanUnit(list) { const m = new Array(list[0].length).fill(0); for (const v of list) for (let i = 0; i < m.length; i++) m[i] += v[i]; return unit(m); }

// ---------- camera movement ----------
// Body cameras swing constantly. Comparing tiny grey copies of two frames gives the shift of the whole picture, which
// is added to every tracked box so a person is not lost just because the officer turned.
const GW = 80, GH = 45;
function tiny(rgb, W, H) {
  const out = new Float32Array(GW * GH);
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
    let s = 0;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
      const p = (Math.floor(((y + (j + 0.5) / 4) / GH) * H) * W + Math.floor(((x + (i + 0.5) / 4) / GW) * W)) * 3;
      s += rgb[p] + 2 * rgb[p + 1] + rgb[p + 2];
    }
    out[y * GW + x] = s / 64;
  }
  return out;
}
function shiftBetween(a, b) { // how far the picture moved from a to b, as a fraction of its width and height
  const cost = (dx, dy, step) => {
    const x0 = Math.max(0, dx), x1 = Math.min(GW, GW + dx), y0 = Math.max(0, dy), y1 = Math.min(GH, GH + dy);
    let s = 0, n = 0;
    for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) { s += Math.abs(b[y * GW + x] - a[(y - dy) * GW + x - dx]); n++; }
    return s / n;
  };
  const still = cost(0, 0, 1);
  let best = cost(0, 0, 2), bx = 0, by = 0;
  for (let dy = -14; dy <= 14; dy += 2) for (let dx = -28; dx <= 28; dx += 2) { const c = cost(dx, dy, 2); if (c < best) { best = c; bx = dx; by = dy; } }
  let fine = cost(bx, by, 1), fx = bx, fy = by;
  for (let dy = by - 1; dy <= by + 1; dy++) for (let dx = bx - 1; dx <= bx + 1; dx++) { const c = cost(dx, dy, 1); if (c < fine) { fine = c; fx = dx; fy = dy; } }
  // Only believed when it explains the change much better than "the camera did not move".
  return fine < still * 0.75 ? { dx: fx / GW, dy: fy / GH } : { dx: 0, dy: 0 };
}

// ---------- tracking ----------
// Joins detections in neighbouring frames into tracks. Strong detections are matched first, then weak ones may keep an
// existing track alive (never start one). A track that is lost for longer than `keep` seconds ends; if the same person
// comes back later that is a new sighting, joined to the first only by comparing faces.
class Tracker {
  constructor({ fps, start, low, minHits, keep = 1.2, grow = 0.3, onEnd }) {
    Object.assign(this, { fps, start, low, minHits, grow, onEnd });
    this.lost = Math.max(1, Math.round(keep * fps)); this.live = []; this.seq = 0;
  }

  step(k, dets, shift = { dx: 0, dy: 0 }) { // shift in pixels
    for (const t of this.live) { t.p.x += t.vx + shift.dx; t.p.y += t.vy + shift.dy; }
    const free = new Set(this.live), claimed = new Set();
    const match = (list, thr) => {
      const pairs = [];
      for (const d of list) for (const t of free) {
        if (family(d.cls) !== family(t.cls)) continue;
        const ratio = (d.w * d.h) / (t.p.w * t.p.h);
        if (ratio > 4 || ratio < 0.25) continue;
        const v = iou(this._wide(d), this._wide(t.p));
        if (v >= thr) pairs.push([v, d, t]);
      }
      pairs.sort((a, b) => b[0] - a[0]);
      for (const [, d, t] of pairs) { if (claimed.has(d) || !free.has(t)) continue; claimed.add(d); free.delete(t); this._add(t, k, d); }
    };
    match(dets.filter((d) => d.s >= this.start), 0.15);
    match(dets.filter((d) => d.s < this.start && d.s >= this.low), 0.35);
    for (const d of dets) if (d.s >= this.start && !claimed.has(d)) {
      const t = { id: ++this.seq, cls: d.cls, votes: {}, vx: 0, vy: 0, hits: 0, best: 0, b: [], last: k, p: null };
      this.live.push(t); this._add(t, k, d);
    }
    this.live = this.live.filter((t) => { if (k - t.last < this.lost) return true; this._end(t); return false; });
    return dets;
  }

  _wide(b) { const g = this.grow; return { x: b.x - b.w * g, y: b.y - b.h * g, w: b.w * (1 + 2 * g), h: b.h * (1 + 2 * g) }; }
  _add(t, k, d) {
    if (t.p) { // movement beyond the camera's own, smoothed
      const n = Math.max(1, k - t.last);
      const ex = (d.x + d.w / 2 - t.p.x - t.p.w / 2) / n, ey = (d.y + d.h / 2 - t.p.y - t.p.h / 2) / n;
      t.vx = clamp((t.vx + ex * 0.5) * 0.8, -d.w / 2, d.w / 2); t.vy = clamp((t.vy + ey * 0.5) * 0.8, -d.h / 2, d.h / 2);
    }
    t.p = { x: d.x, y: d.y, w: d.w, h: d.h };
    t.votes[d.cls] = (t.votes[d.cls] || 0) + d.s;
    t.cls = Number(Object.keys(t.votes).sort((a, b) => t.votes[b] - t.votes[a])[0]);
    t.last = k; t.hits++; t.best = Math.max(t.best, d.s);
    t.b.push([k, d.x, d.y, d.w, d.h, d.s]);
    d.track = t;
  }
  _end(t) { if (t.hits >= this.minHits) this.onEnd(t); }
  finish() { for (const t of this.live) this._end(t); this.live = []; }
}

// Which tracked body does a face belong to? The one whose upper part holds the face in most of the frames they share.
// If two bodies fit about equally well there is no answer.
function linkBodies(faces, people) {
  const byFrame = new Map();
  for (const p of people) for (const b of p.b) { if (!byFrame.has(b[0])) byFrame.set(b[0], []); byFrame.get(b[0]).push([p, b]); }
  for (const f of faces) {
    const n = new Map();
    for (const [k, x, y, w, h] of f.b) for (const [p, b] of byFrame.get(k) || []) {
      const cx = x + w / 2, cy = y + h / 2;
      if (cx > b[1] && cx < b[1] + b[3] && cy > b[2] - h && cy < b[2] + b[4] * 0.45) n.set(p, (n.get(p) || 0) + 1);
    }
    const top = [...n.entries()].sort((a, b) => b[1] - a[1]);
    f.body = top.length && top[0][1] >= Math.max(2, f.b.length * 0.5) && !(top[1] && top[1][1] > top[0][1] * 0.6) ? top[0][0].id : null;
  }
}

// ---------- small pictures for the lists ----------
function cropRgb(rgb, W, H, box, tw, th, zoom) {
  // the box plus some surroundings, in the shape of the thumbnail
  let w = box.w * zoom, h = box.h * zoom;
  if (w / h > tw / th) h = (w * th) / tw; else w = (h * tw) / th;
  const x = box.x + box.w / 2 - w / 2, y = box.y + box.h / 2 - h / 2, out = new Uint8Array(tw * th * 3);
  const n = clamp(Math.ceil(w / tw), 1, 4), tmp = new Float32Array(3);
  for (let v = 0, o = 0; v < th; v++) for (let u = 0; u < tw; u++, o += 3) {
    let r = 0, g = 0, b = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { sample(rgb, W, H, x + ((u + (i + 0.5) / n) / tw) * w - 0.5, y + ((v + (j + 0.5) / n) / th) * h - 0.5, tmp, 0); r += tmp[0]; g += tmp[1]; b += tmp[2]; }
    out[o] = r / (n * n); out[o + 1] = g / (n * n); out[o + 2] = b / (n * n);
  }
  return out;
}
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function png(rgb, w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { // "sub" filter: small files without trying every filter
    const o = y * (w * 3 + 1); raw[o] = 1;
    for (let x = 0; x < w * 3; x++) raw[o + 1 + x] = (rgb[y * w * 3 + x] - (x >= 3 ? rgb[y * w * 3 + x - 3] : 0)) & 255;
  }
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8);
    let c = 0xffffffff; for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
    b.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length); return b;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { CLASSES, sampling, yoloxInput, yoloxOutput, yunetInput, yunetOutput, alignFace, sfaceInput, faceQuality, iou, nms, dot, unit, meanUnit, tiny, shiftBetween, Tracker, linkBodies, cropRgb, png };
