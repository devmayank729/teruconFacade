// Floor reading: how many storeys the main building has and where each one starts, measured from the slab lines in the
// photo and fused with Gemini's storey-by-storey read (summary.facts.storeys).
//
// It runs after either photo read (the Modal GPU endpoint or this server's heuristic reader), on the stored arrays, so the
// GPU endpoint needs no change and readPhoto / measure, which mirror the Python code, stay as they are. Before this, the
// floor count was Gemini's single number taken as is (or a window-gap count that merged floors), and the floor bands were
// an even split of the height; neither looked at where the slabs actually are.
//
// Counting rule: every storey with a slab above it counts, finished or not, so an open concrete frame counts; an open
// stilt level is the ground floor "G"; rebar stubs, scaffolding, a stair room (mumty), water tanks, parapets, a plinth and
// a basement never count.
import * as cv from './cv.js';
import * as np from './np.js';
import {
  DOOR, RAILING, WINDOW, buildingLevels, buildingWidth, levelHeights, mainBuildingMask, pixelAreaMap,
} from './perception.js';
import { clamp, pyRound } from '../util.js';

/** Typical storey height (m) for the scale vote when the photo has no metric geometry (the same prior as `measure`). */
export const STOREY_M = 3.1;
export const MAX_FLOORS = 60;
const OPENING = new Set([WINDOW, DOOR, RAILING]);

// ---------------------------------------------------------------- line segments and the height field
/** Near-horizontal and near-vertical line segments on and around the building (Canny + probabilistic Hough). */
export function lineSegments(gray8, mask, h, w) {
  const edges = cv.canny(cv.gaussU8(gray8, h, w, 5, 0), h, w, 30, 90);
  const near = cv.morph(mask, h, w, 'dilate', Math.max(3, Math.round(0.006 * Math.max(h, w)) | 1));
  for (let i = 0; i < edges.length; i++) if (!near[i]) edges[i] = 0;
  const minLength = Math.max(12, Math.round(0.03 * Math.min(w, h)));
  const raw = cv.houghLinesP(edges, h, w, {
    threshold: Math.max(12, Math.round(minLength * 0.6)), minLength, maxGap: Math.max(2, Math.round(minLength * 0.15)),
  });
  const hor = [], ver = [];
  for (let i = 0; i + 3 < raw.length; i += 4) {
    const x1 = raw[i], y1 = raw[i + 1], x2 = raw[i + 2], y2 = raw[i + 3];
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
    if (dx !== 0 && Math.abs(dy) <= 0.7 * Math.abs(dx)) {
      const [ax, ay, bx, by] = x1 <= x2 ? [x1, y1, x2, y2] : [x2, y2, x1, y1];
      hor.push({ ax, ay, bx, by, len, m: (by - ay) / (bx - ax) });
    } else if (dy !== 0 && Math.abs(dx) <= 0.27 * Math.abs(dy)) {
      ver.push({ xm: (x1 + x2) / 2, ym: (y1 + y2) / 2, len, s: dx / dy });
    }
  }
  return { hor, ver };
}

/** Weighted least squares of m = c0 + c1 * y with Tukey reweighting. Returns { c0, c1, wsum, spread } or null. */
function robustSlopeFit(pts, fixedC1 = null) {
  if (pts.length < 3) return null;
  let wt = pts.map((p) => p.wt);
  let c0 = 0, c1 = fixedC1 ?? 0;
  for (let it = 0; it < 10; it++) {
    let S0 = 0, Sy = 0, Syy = 0, Sm = 0, Sym = 0;
    pts.forEach((p, i) => { S0 += wt[i]; Sy += wt[i] * p.y; Syy += wt[i] * p.y * p.y; Sm += wt[i] * p.m; Sym += wt[i] * p.y * p.m; });
    if (S0 <= 0) return null;
    const det = S0 * Syy - Sy * Sy;
    if (fixedC1 === null && det > 1e-9 * S0 * S0) { c1 = (S0 * Sym - Sy * Sm) / det; c0 = (Sm - c1 * Sy) / S0; } else c0 = (Sm - c1 * Sy) / S0;
    const res = pts.map((p) => Math.abs(p.m - (c0 + c1 * p.y)));
    const sc = Math.max(0.015, 1.4826 * np.median(Float64Array.from(res)));
    wt = pts.map((p, i) => { const r = res[i] / (3.5 * sc); return r < 1 ? p.wt * (1 - r * r) ** 2 : 0; });
  }
  let S0 = 0, Sy = 0, Syy = 0;
  pts.forEach((p, i) => { S0 += wt[i]; Sy += wt[i] * p.y; Syy += wt[i] * p.y * p.y; });
  const spread = S0 > 0 ? Math.sqrt(Math.max(0, Syy / S0 - (Sy / S0) ** 2)) : 0;
  return { c0, c1, wsum: S0, spread };
}

/** The slope of world-horizontal lines at every column: m(x, y) = a[x] + b[x] * (y - h / 2). Under perspective the
 *  slope at a fixed column is exactly linear in y (lines through a vanishing point), so each vertical strip of the
 *  building gets a robust line fit; strips without enough segments are interpolated from their neighbours. */
export function slopeField(hor, x0, x1, h, w) {
  const yc = h / 2;
  const K = Math.max(4, Math.min(24, Math.round((x1 - x0 + 1) / Math.max(20, 0.05 * w))));
  const sw = (x1 - x0 + 1) / K;
  const strips = [];
  for (let k = 0; k < K; k++) {
    const a = x0 + k * sw, b = a + sw;
    const pts = [];
    for (const s of hor) {
      const lo = Math.max(a, s.ax), hi = Math.min(b, s.bx);
      if (hi - lo >= 2) pts.push({ y: s.ay + s.m * ((lo + hi) / 2 - s.ax) - yc, m: s.m, wt: hi - lo });
    }
    strips.push({ k, cx: a + sw / 2, pts, fit: null });
  }
  const rows = h;
  // pass 1: strips whose segments spread over the height fit both terms; pass 2: the rest share the median c1
  for (const st of strips) {
    const f = robustSlopeFit(st.pts);
    if (f && f.wsum >= 1.2 * sw && f.spread >= 0.12 * rows && Math.abs(f.c1) < 0.004) st.fit = f;
  }
  const c1s = strips.filter((s) => s.fit).map((s) => s.fit.c1);
  const c1med = c1s.length ? np.median(Float64Array.from(c1s)) : 0;
  for (const st of strips) {
    if (st.fit) continue;
    const f = robustSlopeFit(st.pts, c1med);
    if (f && f.wsum >= 1.2 * sw) st.fit = f;
  }
  const good = strips.filter((s) => s.fit);
  const a = new Float64Array(w), b = new Float64Array(w);
  if (!good.length) return { a, b, strips: 0, supported: 0 };
  for (let x = 0; x < w; x++) {
    let lo = null, hi = null;
    for (const s of good) { if (s.cx <= x) lo = s; if (s.cx >= x && !hi) hi = s; }
    if (!lo) lo = hi;
    if (!hi) hi = lo;
    const t = hi.cx > lo.cx ? (x - lo.cx) / (hi.cx - lo.cx) : 0;
    a[x] = clamp(lo.fit.c0 + t * (hi.fit.c0 - lo.fit.c0), -0.7, 0.7);
    b[x] = clamp(lo.fit.c1 + t * (hi.fit.c1 - lo.fit.c1), -0.004, 0.004);
  }
  return { a, b, strips: K, supported: good.length };
}

/** Per-column affine map y -> y_r = A[x] * y + B[x] that carries a point along its world-horizontal line to column xr. */
export function transport(field, xr, h, w) {
  const yc = h / 2;
  const A = new Float64Array(w), B = new Float64Array(w);
  A[xr] = 1; B[xr] = 0;
  const step = (x) => { // y at column x -> y at column x + 1, with the slope halfway between them
    const xa = Math.min(w - 1, x + 1);
    const c0 = (field.a[x] + field.a[xa]) / 2, c1 = (field.b[x] + field.b[xa]) / 2;
    return [1 + c1, c0 - c1 * yc];
  };
  for (let x = xr - 1; x >= 0; x--) { const [p, q] = step(x); A[x] = A[x + 1] * p; B[x] = A[x + 1] * q + B[x + 1]; }
  for (let x = xr + 1; x < w; x++) { const [p, q] = step(x - 1); A[x] = A[x - 1] / p; B[x] = B[x - 1] - (A[x - 1] * q) / p; }
  return { A, B };
}

/** Row of the vertical vanishing point (camera tilt) from near-vertical segments, or null when the verticals do not
 *  clearly converge. Through a vanishing point (xv, yv) a vertical at (x, y) leans by dx/dy = (x - xv) / (y - yv), so its
 *  lean grows linearly across the image; a weighted robust line fit of lean against x gives 1 / (y - yv). Only a slope
 *  that stands well clear of the noise (t > 5; Hough segments' angles are coarse) is used: a wrong tilt correction
 *  stretches or squeezes every storey, which is worse than none. */
export function verticalVanishingRow(ver, h, w) {
  const pts = ver.filter((v) => v.len >= Math.max(20, 0.05 * h));
  if (pts.length < 10) return null;
  const xc = w / 2;
  let wt = pts.map((v) => v.len);
  let a = 0, b = 0, se = Infinity;
  for (let it = 0; it < 8; it++) {
    let S0 = 0, Sx = 0, Sxx = 0, Ss = 0, Sxs = 0;
    pts.forEach((v, i) => { const x = v.xm - xc; S0 += wt[i]; Sx += wt[i] * x; Sxx += wt[i] * x * x; Ss += wt[i] * v.s; Sxs += wt[i] * x * v.s; });
    const det = S0 * Sxx - Sx * Sx;
    if (!(S0 > 0) || det <= 1e-9 * S0 * S0 * w * w) return null;
    b = (S0 * Sxs - Sx * Ss) / det; a = (Ss - b * Sx) / S0;
    const res = pts.map((v) => v.s - (a + b * (v.xm - xc)));
    const sc = Math.max(0.004, 1.4826 * np.median(Float64Array.from(res.map(Math.abs))));
    wt = pts.map((v, i) => { const r = Math.abs(res[i]) / (3.5 * sc); return r < 1 ? v.len * (1 - r * r) ** 2 : 0; });
    // standard error of the slope from the weighted residuals (effective count = number of segments kept)
    const kept = wt.filter((x) => x > 0).length;
    let rss = 0, W = 0;
    pts.forEach((v, i) => { rss += wt[i] * res[i] ** 2; W += wt[i]; });
    const varX = Sxx / S0 - (Sx / S0) ** 2;
    se = kept > 3 && varX > 0 ? Math.sqrt(rss / W / Math.max(1, kept - 2) / varX) : Infinity;
  }
  if (!(Math.abs(b) > 5 * se) || b === 0) return null;
  const ym = np.median(Float64Array.from(pts.map((v) => v.ym)));
  const yv = ym - 1 / b;
  return Number.isFinite(yv) && Math.abs(yv) < 40 * h ? yv : null;
}

/** Height field for a photo read without metric geometry (V there is just the pixel row): world-horizontal lines get one
 *  height across the whole width, so floor masks follow sloped slabs on a corner view, and the camera's upward tilt is
 *  undone so upper storeys are not measured short. Returns { V, info } or null (too few lines: keep V). */
export function rectifyHeights({ gray8, main, V, h, w }) {
  const cols = np.colsAny(main, h, w), rows = np.rowsAny(main, h, w);
  if (cols.length < 20 || rows.length < 20) return null;
  const x0 = cols[0], x1 = cols[cols.length - 1];
  const { hor, ver } = lineSegments(gray8, main, h, w);
  if (hor.length < 6) return null;
  const field = slopeField(hor, x0, x1, h, w);
  if (field.supported < 2) return null;
  // reference column: the middle of the main building
  const cs = np.colSums(main, h, w);
  let tot = 0, acc = 0, xr = Math.round((x0 + x1) / 2);
  for (let x = 0; x < w; x++) tot += cs[x];
  for (let x = 0; x < w; x++) { acc += cs[x]; if (acc >= tot / 2) { xr = x; break; } }
  const { A, B } = transport(field, xr, h, w);
  // ground row at the reference column: the median of each column's lowest building pixel carried over to it
  const lows = [];
  for (let x = x0; x <= x1; x++) {
    for (let y = h - 1; y >= 0; y--) if (main[y * w + x]) { lows.push(A[x] * y + B[x]); break; }
  }
  const yb = np.median(Float64Array.from(lows));
  // the topmost carried row of the building, to keep the tilt correction away from its singularity
  let yTop = Infinity;
  for (let x = x0; x <= x1; x++) for (let y = 0; y < h; y++) if (main[y * w + x]) { yTop = Math.min(yTop, A[x] * y + B[x]); break; }
  let yv = verticalVanishingRow(ver, h, w);
  if (yv !== null) {
    const span = Math.max(1, yb - yTop);
    const above = yv < yTop - 0.6 * span, below = yv > yb + 0.6 * span;
    const ratio = ((yb - yv) / (yTop - yv)) ** 2; // dZ/dy at the top relative to the bottom
    if (!(above || below) || !(ratio > 0.45 && ratio < 2.4)) yv = null;
  }
  // metres per pixel of the incoming field, and its value at the ground row. Only a field that is linear in the row (the
  // fallback geometry) is rebuilt: a metric field from the GPU read must never be.
  const mpp = (V[xr] - V[(h - 1) * w + xr]) / Math.max(1, h - 1);
  if (!(mpp > 0)) return null;
  for (const x of [x0, xr, x1]) {
    for (const y of [0, h >> 2, h >> 1, (3 * h) >> 2, h - 1]) {
      if (!(Math.abs(V[y * w + x] - (V[x] - y * mpp)) <= 1e-3 * Math.max(1, Math.abs(V[x])) + 1e-4)) return null;
    }
  }
  const vBase = V[Math.round(clamp(yb, 0, h - 1)) * w + xr];
  const out = new Float32Array(h * w);
  const zOf = yv === null ? (yr) => yb - yr : (yr) => ((yb - yr) * (yb - yv)) / (yr - yv);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) out[y * w + x] = vBase + zOf(A[x] * y + B[x]) * mpp;
  }
  return { V: out, info: { strips: field.strips, supported: field.supported, horizontal: hor.length, vertical: ver.length, tilt: yv === null ? null : pyRound(yv) } };
}

/** Normalised Gaussian smoothing of a field over a mask (values outside the mask do not leak in). */
function smoothField(V, valid, h, w, sigma) {
  const n = h * w;
  const num = new Float32Array(n), den = new Float32Array(n);
  for (let i = 0; i < n; i++) if (valid[i]) { num[i] = V[i]; den[i] = 1; }
  const a = cv.gaussF32(num, h, w, sigma), b = cv.gaussF32(den, h, w, sigma);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = b[i] > 1e-3 ? a[i] / b[i] : NaN;
  return out;
}

// ---------------------------------------------------------------- evidence
/** A profile over height of what marks a floor: the share of the building's columns with an image edge running along
 *  the height contours (slab edges, floor bands, balcony fronts span the facade; scaffold poles, a stair room or a tank
 *  do not), and the share of columns that are openings at that height (a floor line never cuts through a window). */
export function slabEvidence({ gray8, labels, main, V, vb, vt, h, w }) {
  const n = h * w;
  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) valid[i] = main[i] && Number.isFinite(V[i]) ? 1 : 0;
  const rows = np.rowsAny(valid, h, w);
  const hpx = rows.length ? rows[rows.length - 1] - rows[0] + 1 : h;
  const H = Math.max(1e-6, vt - vb);
  const lo = vb - 0.05 * H, hi = vt + 0.05 * H;
  const nb = Math.max(150, Math.min(1600, Math.round(hpx * 1.1)));
  const step = (hi - lo) / nb;
  const Vs = smoothField(V, valid, h, w, 1.5);
  const [vy, vx] = np.gradient2d(Vs, h, w);
  const g = cv.gaussF32(Float32Array.from(gray8), h, w, 1.0);
  const gx = cv.sobelF32(g, h, w, 1, 0), gy = cv.sobelF32(g, h, w, 0, 1);
  const en = new Float32Array(n), et = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    const L = Math.hypot(vx[i], vy[i]);
    if (!(L > 0)) continue;
    const nx = vx[i] / L, ny = vy[i] / L;
    en[i] = Math.abs(gx[i] * nx + gy[i] * ny);
    et[i] = Math.abs(gy[i] * nx - gx[i] * ny);
  }
  const T = Math.max(12, np.percentile(en, 80, valid));
  const E = new Float32Array(nb), M = new Float32Array(nb), C = new Float32Array(nb);
  const lastE = new Int32Array(nb).fill(-1), lastM = new Int32Array(nb).fill(-1), lastC = new Int32Array(nb).fill(-1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      if (!valid[i]) continue;
      const b = Math.floor((V[i] - lo) / step);
      if (b < 0 || b >= nb) continue;
      if (lastM[b] !== x) { lastM[b] = x; M[b]++; }
      if (en[i] > T && en[i] > 1.5 * et[i] && lastE[b] !== x) { lastE[b] = x; E[b]++; }
      if (OPENING.has(labels[i]) && lastC[b] !== x) { lastC[b] = x; C[b]++; }
    }
  }
  const inside = new Uint8Array(nb);
  const bOf = (v) => (v - lo) / step;
  for (let b = 0; b < nb; b++) inside[b] = b >= bOf(vb) && b <= bOf(vt) ? 1 : 0;
  const mRef = Math.max(1, np.percentile(M, 75, inside));
  const S = new Float32Array(nb), Cn = new Float32Array(nb);
  for (let b = 0; b < nb; b++) { const d = Math.max(M[b], 0.5 * mRef); S[b] = E[b] / d; Cn[b] = C[b] / d; }
  const sig = Math.max(1, nb / 700);
  const Ss = cv.gaussF32(S, nb, 1, sig), Cs = cv.gaussF32(Cn, nb, 1, sig);
  const q = new Float32Array(nb);
  for (let b = 0; b < nb; b++) q[b] = Ss[b] - 0.8 * Cs[b];
  const tau = np.median(q, inside) + 0.02;
  const R = Math.max(2, Math.round(nb * 0.008));
  const cands = [];
  for (let b = 1; b < nb - 1; b++) {
    if (q[b] <= tau) continue;
    let best = true;
    for (let d = -R; d <= R && best; d++) if (d && b + d >= 0 && b + d < nb && (q[b + d] > q[b] || (q[b + d] === q[b] && d < 0))) best = false;
    if (best) cands.push({ v: lo + (b + 0.5) * step, q: q[b], b });
  }
  return { lo, step, nb, S: Ss, C: Cs, q, tau, cands, vb, vt, hpx, vPerPx: H / Math.max(1, hpx), edgeThreshold: T, maxQ: np.maxOf(q) };
}

// ---------------------------------------------------------------- storey segmentation
/** Rows of openings between two heights: how many separate rows (a storey holds one row of windows; two rows mean a
 *  missed floor line) and the share of the height the tallest row fills (a window row never fills a whole storey: the
 *  slab and the wall above and below it take some; a split that leaves a "storey" filled by one window row has taken a
 *  window's sill and head for slabs). */
function openingRows(ev, a, b, gapBins) {
  const ia = Math.max(0, Math.ceil((a - ev.lo) / ev.step)), ib = Math.min(ev.nb - 1, Math.floor((b - ev.lo) / ev.step));
  let runs = 0, inRun = false, gap = gapBins, len = 0, longest = 0;
  for (let i = ia; i <= ib; i++) {
    if (ev.C[i] > 0.22) {
      if (!inRun && gap >= gapBins) { runs++; len = 0; }
      inRun = true; gap = 0; len++;
      longest = Math.max(longest, len);
    } else { inRun = false; gap++; if (gap < gapBins) len++; }
  }
  return { runs, fill: ib >= ia ? longest / (ib - ia + 1) : 0 };
}

/** Penalty for a ratio outside [lo, hi] (log scale, so 2x and 0.5x cost the same), plus a mild pull towards `pull`. */
function ratioPenalty(r, lo, hi, pull = 0) {
  if (!(r > 0)) return -Infinity;
  const d = r < lo ? Math.log(lo / r) : r > hi ? Math.log(r / hi) : 0;
  return -((d / 0.1) ** 2) - pull * Math.log(r) ** 2;
}
const GROUND = [0.65, 1.9]; // ground storey / first upper storey: a stilt or shop level is taller; a hidden base reads short
const MID = [0.8, 1.25]; // consecutive upper storeys (camera tilt shrinks each one a little)
const TOP = [0.75, 1.3], TOP_OPEN = [0.4, 1.3]; // top storey / the one below; a frame-cut top shows only part of a storey

/** Split [vb, vt] into storeys by dynamic programming over the candidate slab lines, for every storey count at once.
 *  A split scores: for each chosen line, its strength relative to the strongest line in the photo (weak lines such as
 *  cladding joints and window sills score below zero) plus agreement with Gemini's boundaries; for each storey, how well
 *  its height matches its neighbour's (storeys repeat; the ground storey may be taller and a frame-cut top shorter); minus
 *  storeys holding two separate rows of openings. Comparing neighbours instead of one target height lets perspective shrink
 *  the upper storeys without a vanishing point. Returns [{ N, score, levels: [vb, ..., top] }] for N = 1.. (or forceN). */
export function segmentStoreys(ev, { vb, vt, topOpen = false, minStorey, maxStorey = Infinity, maxN = MAX_FLOORS, forceN = null, prior = null }) {
  const H = vt - vb;
  const minS = Math.max(minStorey, 1e-6);
  let cands = ev.cands.filter((c) => c.v > vb + 0.5 * minS && c.v < vt - 0.25 * minS);
  if (cands.length > 70) cands = [...cands].sort((a, b) => b.q - a.q).slice(0, 70);
  cands = [...cands].sort((x, y) => x.v - y.v);
  const K = cands.length;
  const qMax = Math.max(ev.tau + 0.05, ...cands.map((c) => c.q));
  const theta = ev.tau + 0.35 * (qMax - ev.tau);
  const priorLevels = prior && Array.isArray(prior.levels) ? prior.levels : [];
  const P = [vb, ...cands.map((c) => c.v)]; // index 0 = the ground line
  const r = new Float64Array(K + 1);
  for (let k = 1; k <= K; k++) {
    const c = cands[k - 1];
    r[k] = (c.q - theta) / (qMax - ev.tau) - 0.05;
    if (priorLevels.length) {
      let near = Infinity;
      for (const v of priorLevels) near = Math.min(near, Math.abs(c.v - v));
      r[k] += 0.3 * Math.exp(-((near / (0.12 * Math.max(minS, H / Math.max(2, priorLevels.length + 1)))) ** 2));
    }
  }
  const gapBins = Math.max(3, Math.round((0.3 * minS) / ev.step));
  // an all-glass front (openings over most of the height) has no window rows to read
  const ib0 = Math.max(0, Math.floor((vb - ev.lo) / ev.step)), ib1 = Math.min(ev.nb - 1, Math.floor((vt - ev.lo) / ev.step));
  const glassy = ib1 > ib0 && np.median(ev.C.subarray(ib0, ib1 + 1)) > 0.45;
  const rowsMemo = new Map();
  const rowPen = (a, b, va, vbb) => {
    const key = a * 1000 + b;
    if (!rowsMemo.has(key)) {
      const o = openingRows(ev, va, vbb, gapBins);
      const fillPen = !glassy && o.fill > 0.85 ? -(((o.fill - 0.85) / 0.08) ** 2) : 0;
      rowsMemo.set(key, -0.3 * Math.max(0, o.runs - 1) + fillPen);
    }
    return rowsMemo.get(key);
  };
  const okH = (x) => x >= minS && x <= maxStorey;
  // the top line: the building's top (a frame-cut top or a roof without parapet), or a strong line under a parapet
  // the top line: the building's top (a frame-cut top or a roof without parapet), or a strong line under a parapet, a
  // stair room, rebar or scaffolding (`parapet` is what is left above it; it may not be more than half a storey)
  const tops = [{ v: vt, r: 0, k: K + 1, parapet: 0 }];
  for (let k = 1; k <= K; k++) if (vt - P[k] < 0.35 * H && r[k] > 0) tops.push({ v: P[k], r: r[k] - 0.1, k, parapet: vt - P[k] });
  const parapetPen = (t, u) => (t.parapet > 0.5 * u ? -(((t.parapet / u - 0.5) / 0.1) ** 2) : 0);
  const maxCount = Math.max(1, Math.min(maxN, MAX_FLOORS, Math.floor(H / minS) + 1));
  const want = forceN ? clamp(Math.trunc(forceN), 1, maxCount) : null;
  const results = new Map();
  const keep = (N, score, levels) => { const b = results.get(N); if (Number.isFinite(score) && (!b || score > b.score)) results.set(N, { N, score, levels }); };
  // N = 1: one storey from the ground line to the top
  for (const t of tops) if (okH(t.v - vb) || t.v - vb > maxStorey) keep(1, t.r - 0.5 * Math.max(0, Math.log((t.v - vb) / Math.min(maxStorey, 3 * minS))), [vb, t.v]);
  if (K === 0) return [...results.values()];
  // N = 2: ground storey + one storey to the top
  for (let k = 1; k <= K; k++) {
    const g = P[k] - vb;
    if (!okH(g)) continue;
    for (const t of tops) {
      const u = t.v - P[k];
      if (t.k <= k || !(u >= (topOpen ? 0.4 * minS : minS))) continue;
      const open = topOpen && t.parapet === 0;
      const pen = open ? ratioPenalty(g / u, GROUND[0], GROUND[1] / TOP_OPEN[0]) : ratioPenalty(g / u, GROUND[0], GROUND[1]);
      keep(2, r[k] + t.r + pen + parapetPen(t, u) + rowPen(0, k, vb, P[k]) + rowPen(k, t.k, P[k], t.v), [vb, P[k], t.v]);
    }
  }
  // N >= 3: state (previous line i, current line k); dp over the number of lines
  // cur[i * (K + 1) + k] = best score with the last two lines at i < k
  const idx = (i, k) => i * (K + 1) + k;
  let cur = new Float64Array((K + 1) * (K + 1)).fill(-Infinity);
  const backs = [];
  for (let i = 1; i <= K; i++) {
    const g = P[i] - vb;
    if (!okH(g)) continue;
    for (let k = i + 1; k <= K; k++) {
      const u = P[k] - P[i];
      if (!okH(u)) continue;
      cur[idx(i, k)] = r[i] + r[k] + ratioPenalty(g / u, GROUND[0], GROUND[1]) + rowPen(0, i, vb, P[i]) + rowPen(i, k, P[i], P[k]);
    }
  }
  backs.push(null);
  for (let lines = 2; lines <= maxCount - 1; lines++) {
    // close: N = lines + 1 storeys
    const N = lines + 1;
    if (!want || want === N) {
      for (let i = 1; i <= K; i++) {
        for (let k = i + 1; k <= K; k++) {
          const s0 = cur[idx(i, k)];
          if (s0 === -Infinity) continue;
          const prevH = P[k] - P[i];
          for (const t of tops) {
            if (t.k <= k) continue;
            const u = t.v - P[k];
            if (!(u >= (topOpen ? 0.4 * minS : minS)) || u > maxStorey) continue;
            const [lo, hi] = topOpen && t.parapet === 0 ? TOP_OPEN : TOP;
            const s = s0 + t.r + ratioPenalty(u / prevH, lo, hi) + parapetPen(t, u) + rowPen(k, t.k, P[k], t.v);
            if (Number.isFinite(s) && (!results.has(N) || s > results.get(N).score)) {
              // backs[j] holds, for a state at j + 2 lines, the line before it
              const chain = [k, i];
              let a = i, b = k;
              for (let j = backs.length - 1; j >= 1; j--) { const pa = backs[j][idx(a, b)]; chain.push(pa); b = a; a = pa; }
              results.set(N, { N, score: s, levels: [vb, ...chain.reverse().map((x) => P[x]), t.v] });
            }
          }
        }
      }
    }
    if (lines === maxCount - 1 || (want && want <= N)) break;
    // extend by one line: (i, k) -> (k, m)
    const nxt = new Float64Array((K + 1) * (K + 1)).fill(-Infinity);
    const bk = new Int16Array((K + 1) * (K + 1)).fill(-1);
    let any = false;
    const pre = backs[backs.length - 1]; // the line before i in each state's best chain (null: i follows the ground)
    for (let i = 1; i <= K; i++) {
      for (let k = i + 1; k <= K; k++) {
        const s0 = cur[idx(i, k)];
        if (s0 === -Infinity) continue;
        const prevH = P[k] - P[i];
        // storey heights change smoothly (perspective shrinks them steadily); heights that alternate short-tall-short
        // are window heads and sills taken for slabs. Penalise the change of the height ratio from one storey to the
        // next (the ground storey, which may be taller, is not part of it).
        const pa = pre ? pre[idx(i, k)] : -1;
        const lastRatio = pa > 0 ? prevH / (P[i] - P[pa]) : null;
        for (let m = k + 1; m <= K; m++) {
          const u = P[m] - P[k];
          if (!okH(u)) continue;
          if (u > 1.6 * prevH) break;
          const ratio = u / prevH;
          const curve = lastRatio ? -(((Math.log(ratio) - Math.log(lastRatio)) / 0.15) ** 2) : 0;
          const s = s0 + r[m] + ratioPenalty(ratio, MID[0], MID[1], 0.5) + curve + rowPen(k, m, P[k], P[m]);
          if (s > nxt[idx(k, m)]) { nxt[idx(k, m)] = s; bk[idx(k, m)] = i; any = true; }
        }
      }
    }
    if (!any) break;
    backs.push(bk);
    cur = nxt;
  }
  const out = [...results.values()];
  if (prior && prior.N) for (const x of out) if (x.N === prior.N) x.score += 0.3;
  return out.sort((a, b) => a.N - b.N).filter((x) => !want || x.N === want);
}

/** Move each inner floor line that rests on the edge of a row of openings (a window sill or head; a facade without a
 *  visible slab gives nothing else) into the wall band between the two rows of windows: onto a strong line in the band's
 *  middle half (the slab edge, a floor band) if there is one, else to the band's middle, where the floor is. */
export function centreInWall(ev, levels) {
  const out = [...levels];
  const bin = (v) => clamp(Math.floor((v - ev.lo) / ev.step), 0, ev.nb - 1);
  const vOf = (b) => ev.lo + (b + 0.5) * ev.step;
  const qMax = ev.maxQ;
  for (let j = 1; j < out.length - 1; j++) {
    const below = out[j] - out[j - 1], above = out[j + 1] - out[j];
    // start from the clear wall bin nearest to the line (smoothing spreads a window's edge over a few bins)
    const b0 = bin(out[j]), near = Math.max(2, Math.round(0.01 * ev.nb));
    let b = -1;
    for (let d = 0; d <= near && b < 0; d++) for (const x of [b0 - d, b0 + d]) if (b < 0 && x >= 0 && x < ev.nb && ev.C[x] < 0.12) b = x;
    if (b < 0) continue;
    const reach = Math.max(2, Math.round((0.6 * Math.min(below, above)) / ev.step));
    let a = b, c = b, boundedA = false, boundedC = false;
    while (a > 0 && b - a < reach) { if (ev.C[a - 1] >= 0.12) { boundedA = true; break; } a--; }
    while (c < ev.nb - 1 && c - b < reach) { if (ev.C[c + 1] >= 0.12) { boundedC = true; break; } c++; }
    if (!boundedA || !boundedC) continue;
    const band = (c - a + 1) * ev.step;
    if (band < 0.12 * Math.min(below, above)) continue;
    const m0 = a + Math.round(0.25 * (c - a)), m1 = c - Math.round(0.25 * (c - a));
    let best = -1;
    for (let k = m0; k <= m1; k++) if (best < 0 || ev.q[k] > ev.q[best]) best = k;
    const strong = best >= 0 && ev.q[best] >= ev.tau + 0.5 * (qMax - ev.tau);
    const target = strong ? vOf(best) : vOf((a + c) / 2);
    if (b0 < m0 || b0 > m1 || strong) out[j] = target;
  }
  return out;
}

// ---------------------------------------------------------------- Gemini's storeys as height levels
/** The boundaries between Gemini's counted storeys (box_2d on a 0-1000 grid), as levels of V on the main building. */
export function geminiBoundaries(facts, V, main, h, w) {
  const st = (facts && Array.isArray(facts.storeys) ? facts.storeys : []).filter((s) => s && s.counted && Array.isArray(s.box_2d));
  if (st.length < 2) return [];
  const sample = (xn, yn) => {
    const x = clamp(Math.round((xn / 1000) * (w - 1)), 0, w - 1), y0 = clamp(Math.round((yn / 1000) * (h - 1)), 0, h - 1);
    for (let d = 0; d < Math.round(0.08 * h); d++) {
      for (const y of [y0 + d, y0 - d]) if (y >= 0 && y < h && main[y * w + x] && Number.isFinite(V[y * w + x])) return V[y * w + x];
    }
    return null;
  };
  // bottom-up order by the box centre (the model lists them bottom-up, but do not rely on it)
  const boxes = st.map((s) => s.box_2d).sort((a, b) => (b[0] + b[2]) - (a[0] + a[2]));
  const out = [];
  for (let k = 0; k + 1 < boxes.length; k++) {
    const lower = boxes[k], upper = boxes[k + 1];
    const yn = (lower[0] + upper[2]) / 2;
    const xn = (Math.max(lower[1], upper[1]) + Math.min(lower[3], upper[3])) / 2;
    const v = sample(xn, yn);
    if (v !== null) out.push(v);
  }
  return out;
}

// ---------------------------------------------------------------- the reader
/** The shortest and tallest storey to consider, in units of the height field: at least 1/40 of the building's height in
 *  pixels (about 35 storeys at most from the geometry; taller towers rely on Gemini's count), and 1.6-9 m with metres.
 *  The metric limits are loose on purpose: a monocular metric scale can be 30% off, and a hard 2.2 m floor would then
 *  rule out the true count (3.1 m storeys measured at 2.2 m) and overrule a correct Gemini count. */
function storeyLimits(ev, metric) {
  const minStorey = Math.max(Math.max(12, ev.hpx / 40) * ev.vPerPx, metric ? 1.6 : 0);
  return { minStorey, maxStorey: metric ? 9.0 : Infinity };
}

const touchesTop = (main, h, w) => {
  const cols = np.colsAny(main, h, w);
  if (!cols.length) return false;
  let top = 0;
  for (let x = 0; x < w; x++) if (main[x] || (h > 1 && main[w + x]) || (h > 2 && main[2 * w + x])) top++;
  return top >= 0.25 * cols.length;
};

/** Count the main building's storeys and find each storey's band. `v` is the stored height field, `facts` Gemini's scene
 *  facts. Returns null when the photo gives no usable height range (the caller keeps the read's own floors), else
 *  { floors, floors_confidence, floors_source, levels, bands, v_bottom, v_top, height_m, storey_heights_m,
 *    ground_floor_m, floor_height_m, issues, gemini, geometry, V (only when the field was rebuilt), scale (1 = unchanged) }. */
export function readFloors({ gray8, labels, building, u, v, summary, facts, h, w }) {
  const used = (summary && summary.used) || {};
  const metric = used.geometry === 'moge';
  facts = facts && typeof facts === 'object' ? facts : {};
  const main = mainBuildingMask(building, h, w);
  let V = v, rect = null;
  if (!metric) {
    try { rect = rectifyHeights({ gray8, main, V: v, h, w }); } catch { rect = null; }
    if (rect) V = rect.V;
  }
  const Vj = levelHeights(V, main, h, w);
  const lv = buildingLevels(main, Vj, h, w);
  if (!lv) return null;
  const [vb, vt] = lv;
  const ev = slabEvidence({ gray8, labels, main, V: Vj, vb, vt, h, w });
  const { minStorey, maxStorey } = storeyLimits(ev, metric);
  // a frame-cut top: Gemini's answer when it gave one (sky read as wall can make the building touch the frame)
  const topOpen = typeof facts.top_cut_off === 'boolean' ? facts.top_cut_off : touchesTop(main, h, w);
  const gRaw = Math.trunc(Number(facts.floors));
  const gN = Number.isFinite(gRaw) && gRaw >= 1 ? clamp(gRaw, 1, MAX_FLOORS) : null;
  const gConf = Number.isFinite(Number(facts.floors_confidence)) ? clamp(Number(facts.floors_confidence), 0, 1) : 0.7;

  const geo = segmentStoreys(ev, { vb, vt, topOpen, minStorey, maxStorey });
  const scoreOf = (N) => (geo.find((r) => r.N === N) || { score: -Infinity }).score;
  let nGeo = null, margin = 0;
  if (geo.length) {
    const top = geo.reduce((a, b) => (b.score > a.score ? b : a));
    nGeo = top.N;
    const others = geo.filter((r) => Math.abs(r.N - top.N) === 1).map((r) => r.score);
    margin = others.length ? top.score - Math.max(...others) : top.score;
  }
  // weak geometry: no slab line stands out (an all-glass front, trees in front, a flat render)
  const weak = nGeo === null || (nGeo === 1 && scoreOf(1) >= Math.max(...geo.map((r) => r.score)) - 1e-9) || ev.maxQ - ev.tau < 0.08;
  let floors, conf, source;
  if (gN !== null) {
    if (weak) { floors = gN; conf = Math.min(0.75, gConf); source = 'gemini'; }
    else if (nGeo === gN) { floors = gN; conf = clamp(0.85 + 0.1 * Math.min(1, margin / 0.5), 0.85, 0.95); source = 'gemini+geometry'; }
    else {
      // They disagree. Gemini's storey-by-storey count stays unless the slab lines clearly support another count; one
      // storey against two is never overruled (a sill or parapet line passes for a slab when the scale is unknown).
      const d = scoreOf(nGeo) - scoreOf(gN);
      // (no split for Gemini's count is evidence only without metric geometry: with metres it can be a scale error)
      const infeasible = scoreOf(gN) === -Infinity && !metric;
      if (Math.min(nGeo, gN) >= 2 && (d >= 0.5 || infeasible)) { floors = nGeo; source = 'geometry'; } else { floors = gN; source = 'gemini'; }
      conf = 0.45;
    }
  } else if (weak) {
    floors = Math.max(1, pyRound((vt - vb - 0.9) / STOREY_M)); conf = 0.3; source = 'height';
  } else {
    floors = nGeo; conf = clamp(0.5 + 0.25 * Math.min(1, margin / 0.6), 0.5, 0.75); source = 'geometry';
    if (nGeo <= 2 && !metric) conf = Math.min(conf, 0.55); // one line and no metric scale: a sill or parapet can pass for a slab
  }
  if (topOpen) conf = Math.max(0.2, conf - 0.1);
  floors = clamp(Math.trunc(floors), 1, MAX_FLOORS);
  const prior = { levels: geminiBoundaries(facts, Vj, main, h, w), N: gN };
  const fit = segmentStoreys(ev, { vb, vt, topOpen, minStorey, maxStorey, forceN: floors, prior })[0];
  let levels = fit ? centreInWall(ev, fit.levels) : null;
  if (!levels) { // no consistent split for that count: even split of the measured height
    levels = Array.from({ length: floors + 1 }, (_, i) => vb + ((vt - vb) * i) / floors);
  }

  // scale: without metric geometry the metres came from an assumed storey count; the measured storey replaces it
  let scale = 1;
  const heights = levels.slice(1).map((x, i) => x - levels[i]);
  // the typical storey: the storeys between the ground storey and the top one (the top storey can hold a parapet, or be
  // cut by the frame); with fewer storeys, whatever upper storey there is
  const inner = heights.filter((_, i) => i > 0 && i < heights.length - 1);
  const upper = inner.length ? inner : heights.filter((_, i) => i > 0 && !(topOpen && i === heights.length - 1));
  if (!metric && conf >= 0.5) { // not when Gemini and the slab lines disagree, nor from a guess
    const typ = upper.length ? np.median(Float64Array.from(upper)) : heights.length ? heights[0] / 1.2 : 0;
    if (typ > 0) scale = clamp(STOREY_M / typ, 0.4, 2.5);
  }
  const sc = (x) => x * scale;
  const L = levels.map(sc);
  const hs = heights.map(sc);
  // A finished roof whose parapet showed no line of its own: keep the parapet strip the even split always left
  // (0.9 m, at most a third of the top storey), so the "parapet and roof edge" zone does not vanish. Not for a
  // frame-cut top or an unfinished top, nor when the top line is a slab found under the parapet.
  const parapet = !topOpen && levels[levels.length - 1] >= vt - 1e-9 && hs.length ? Math.min(0.9, hs[hs.length - 1] / 3) : 0;
  const issues = [];
  if (conf < 0.6) {
    const name = floors === 1 ? 'only the ground floor (G)' : `G+${floors - 1} (${floors} floors)`;
    issues.push({ code: 'floors_unsure', text: `We counted ${name} in your photo but could not confirm it. Please check the floor count.` });
  }
  if (topOpen && !(Array.isArray(facts.issues) && facts.issues.some((i) => i && i.code === 'partial'))) {
    issues.push({ code: 'partial', text: 'The top of the building is cut off in the photo, so the top floor may be missed. A photo with the roof line in view is best.' });
  }
  return {
    floors, floors_confidence: pyRound(conf, 2), floors_source: source,
    levels: L, bands: levelsToBands(L, parapet), parapet,
    v_bottom: sc(vb), v_top: sc(vt), height_m: pyRound(sc(vt - vb), 2),
    storey_heights_m: hs.map((x) => pyRound(x, 2)), ground_floor_m: hs.length ? pyRound(hs[0], 2) : null,
    floor_height_m: upper.length ? pyRound(sc(np.median(Float64Array.from(upper))), 2) : null,
    issues, gemini: gN, geometry: weak ? null : nGeo, top_open: topOpen, scores: geo.map((x) => [x.N, pyRound(x.score, 2)]),
    V: rect ? V : null, rectify: rect ? rect.info : null, scale, main,
  };
}

/** Floor bands from the floor lines [ground, ..., top]: storey i spans lines i to i + 1; the top storey stops `parapet`
 *  below the top line (what is above it is the parapet zone). */
export function levelsToBands(levels, parapet = 0) {
  const n = levels.length - 1;
  return levels.slice(0, -1).map((a, i) => [a, i === n - 1 ? Math.max(a + 0.5 * (levels[n] - a), levels[n] - (parapet || 0)) : levels[i + 1]]);
}

/** Apply a floor read to the stored arrays and summary (in place). Rescales u / v / area when the scale changed. */
export function applyFloorRead(A, summary, fr, h, w) {
  if (fr.V) A.v = fr.V;
  if (fr.scale !== 1) {
    const k = fr.scale;
    const u = new Float32Array(A.u.length), v = new Float32Array(A.v.length);
    for (let i = 0; i < u.length; i++) { u[i] = A.u[i] * k; v[i] = A.v[i] * k; }
    A.u = u; A.v = v;
    summary.scale = Number(summary.scale || 1) * k;
    summary.scale_sources = [...(summary.scale_sources || []), { name: 'storey_measured', scale: pyRound(k, 3), weight: 1.0 }];
  }
  if (fr.V || fr.scale !== 1) {
    A.area = pixelAreaMap(A.u, A.v, h, w);
    const wd = buildingWidth(A.u, fr.main);
    if (wd) summary.width_m = wd;
  }
  Object.assign(summary, {
    floors: fr.floors, floors_confidence: fr.floors_confidence, floors_source: fr.floors_source,
    floor_levels: fr.levels, floor_parapet: fr.parapet, bands: fr.bands, v_bottom: fr.v_bottom, v_top: fr.v_top, height_m: fr.height_m,
    storey_heights_m: fr.storey_heights_m, ground_floor_m: fr.ground_floor_m, floor_height_m: fr.floor_height_m,
    floors_read: { gemini: fr.gemini, geometry: fr.geometry, source: fr.floors_source, top_open: fr.top_open, rectify: fr.rectify },
  });
}

/** The measured floors for a count the user entered that differs from the read: the best split into exactly `floors`
 *  storeys on this photo's own evidence (null when none fits). `V` is the levelled height field of the main building. */
export function refitLevels({ gray8, labels, main, V, vb, vt, facts, floors, metric, h, w }) {
  const ev = slabEvidence({ gray8, labels, main, V, vb, vt, h, w });
  const lim = storeyLimits(ev, metric);
  const topOpen = facts && typeof facts.top_cut_off === 'boolean' ? facts.top_cut_off : touchesTop(main, h, w);
  const prior = { levels: geminiBoundaries(facts || {}, V, main, h, w), N: null };
  const minStorey = Math.min(lim.minStorey, ((vt - vb) / Math.max(1, floors)) * 0.6);
  const fit = segmentStoreys(ev, { vb, vt, topOpen, minStorey, maxStorey: Infinity, forceN: floors, prior })[0];
  return fit ? centreInWall(ev, fit.levels) : null;
}

// ---------------------------------------------------------------- outline
/** Thin floor lines along the height contours of the main building, and a G / 1 / 2 ... label in each storey, drawn
 *  into the outline RGBA in place, so the user sees where every floor was found. */
export function drawFloorLines(rgba, main, V, levels, h, w) {
  if (!levels || levels.length < 2) return;
  const n = h * w;
  const line = new Uint8Array(n);
  const inner = levels.slice(1);
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      if (!main[i]) continue;
      const a = V[i];
      if (!Number.isFinite(a)) continue;
      for (const j of [i + w, i + 1]) {
        const b = V[j];
        if (!main[j] || !Number.isFinite(b)) continue;
        const lo = Math.min(a, b), hi = Math.max(a, b);
        for (const L of inner) if (lo < L && L <= hi) { line[a < b ? i : j] = 1; break; }
      }
    }
  }
  const k = Math.max(3, Math.round(Math.max(h, w) / 500) | 1);
  const thick = cv.morph(line, h, w, 'dilate', k);
  for (let i = 0; i < n; i++) if (thick[i] && main[i]) { rgba[4 * i] = 64; rgba[4 * i + 1] = 224; rgba[4 * i + 2] = 208; rgba[4 * i + 3] = 235; }
  // labels near the left edge of the building, in the middle of each storey
  const cols = np.colsAny(main, h, w);
  if (!cols.length) return;
  const scale = Math.max(0.45, Math.min(2.2, h / 900));
  const xl = cols[0] + Math.round(0.03 * (cols[cols.length - 1] - cols[0]));
  for (let s = 0; s + 1 < levels.length; s++) {
    const mid = (levels[s] + levels[s + 1]) / 2;
    let yy = null, best = Infinity;
    for (let dx = 0; dx < Math.max(1, 0.25 * (cols[cols.length - 1] - cols[0])) && yy === null; dx += 4) {
      const x = Math.min(w - 1, xl + dx);
      for (let y = 0; y < h; y++) {
        const i = y * w + x;
        if (main[i] && Number.isFinite(V[i]) && Math.abs(V[i] - mid) < best) { best = Math.abs(V[i] - mid); yy = y; }
      }
      if (yy !== null) cv.drawTextRgba(rgba, h, w, s === 0 ? 'G' : String(s), x + 4 * scale, yy + 10 * scale, scale, [64, 224, 208, 255], Math.max(1, Math.round(scale)));
    }
  }
}
