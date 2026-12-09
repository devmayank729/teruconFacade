// Scaffold members ("poles") on a building photo: a mask, and a clean-up that uses only the photo's own pixels.
//
// A building under construction is wrapped in bamboo or steel poles. They are not part of the design, and a floor edit that leaves
// them on the floors above and below looks unfinished. Nothing here draws anything: a masked pixel is replaced by what the wall
// beside the pole says on the same row, which is retouching, not invention.
//
// THE MASK needs two witnesses that disagree about everything else:
//   * COLOUR says exactly where a thin, near-vertical bar is (a stripe whose centre differs from both flanks, which are alike;
//     long and straight). Alone it also fires on window mullions, pilasters and steel columns, which are the building.
//   * The perception depth channel V says something thin stands off the facade plane (grayscale top-hat and bottom-hat over the
//     building: thin ridges and troughs of V). It is blurry and patchy, so it can't draw the mask, but a mullion or a pilaster
//     sits on the plane and gives no response.
// A pixel is a pole only if both agree (a colour bar that lies within V_GROW px of a depth ridge, long enough to be a pole, and
// joined across short gaps along its own column). POLE_EXTEND=on also grows those bars along the pole through weaker colour
// hits; it is off because it fattens the mask and leaves more marks than it removes poles.
//
// THE CLEAN-UP (cleanPoles) works row by row on the render canvas. Each masked run is widened to the real pole by growing over
// pixels of the pole's own colour, then covered by a same-width strip of the SAME ROW taken from the wall beside the pole (so a
// brick course, a slab line or the grain of the concrete carries on through the gap), shifted so the strip's two ends match the
// wall on both sides: only the low-frequency difference is ramped, the texture is the source's. A strip that matches one side only
// is another surface and is not used. With no clean strip the row gets a plain ramp between its two sides. If the two sides are
// unlike on most rows of a pole (EDGE_ROWS), an edge, a gap or the end of the wall lies behind it, the photo does not say where it
// runs, and the whole pole stays as photographed (unlike sides on a few rows are texture: slats, brick courses). The result is
// smoothed along the pole so the rows do not show as dashes. Runs wider than MAX_RUN (a cluster of poles) are left as photographed.
//
// WHAT IS LEFT ALONE, by rule:
//   * the building's edge: nothing within EDGE_MARGIN of the silhouette (a pole over the sky or a neighbour would need the
//     background behind it); that band stays as photographed; the same for the neighbourhood of a gap in the facade plane
//     (GAP_MARGIN: sky seen between scaffold frames, which perception labels wall but which has no depth);
//   * windows, doors, railings, columns, signs, people, cars, trees and ground;
//   * a photo where the building is only patches (an open frame: the poles ARE the structure), is seen through (more than
//     MAX_NO_DEPTH of it has no depth: a steel frame) or where the mask would be implausibly large: no clean-up at all, and the
//     reason is returned.
// And whatever the detector misses stays in the photo as it was: ledgers, braces, ties, rope, poles on a wall where depth shows
// nothing, poles in a cluster, the stretches of a pole the mask does not cover. The result is fewer poles, not none, and never
// new picture.
import * as cv from './cv.js';

export const POLE_CLEAN = (process.env.POLE_CLEAN || 'on') !== 'off'; // POLE_CLEAN=off keeps the photo untouched everywhere

const EDGE_MARGIN = 0.012;   // of the work width, kept as photographed along the silhouette
const V_TAU = 0.12;          // V thin-structure level (metres of apparent height) that counts as "stands off the plane"
const V_GROW = 3;            // work px the V evidence is widened by (it is blurrier than the poles)
const BAR_HI = 35;           // bar response: seed
const BAR_LO = 22;           // bar response: extension
const MAX_SHARE = 0.16;      // mask above this share of the building = not a facade with poles on it: do nothing
const EXTEND = (process.env.POLE_EXTEND || 'off') === 'on'; // low-threshold extension of the seeds (measured: it fattens the mask)
const MIN_FILL = 0.5;        // building px must cover at least this share of its bounding box (open frames fail)
const EDGE_ROWS = 0.5;       // a pole whose rows have unlike sides and no clean strip on at least this share is left whole
const GAP_MARGIN = 0.02;     // of the work width, kept clear of a gap in the facade plane (sky between scaffold frames)
const MAX_NO_DEPTH = 0.06;   // share of the building with no depth on the facade plane; above it the frame is seen through (a steel frame)

const WALLISH = new Set([0, 2]); // OTHER, WALL

const oddAtLeast = (x, lo = 3) => Math.max(lo, Math.round(x) | 1);

// ----------------------------------------------------------------------- thin structures in V
function slide(src, h, w, k, isMin, horizontal) {
  const out = new Float32Array(h * w), r = k >> 1;
  const n = horizontal ? w : h, m = horizontal ? h : w;
  for (let line = 0; line < m; line++) {
    for (let t = 0; t < n; t++) {
      let best = NaN;
      for (let d = -r; d <= r; d++) {
        const s = t + d; if (s < 0 || s >= n) continue;
        const v = horizontal ? src[line * w + s] : src[s * w + line];
        if (v !== v) continue;
        if (best !== best || (isMin ? v < best : v > best)) best = v;
      }
      if (horizontal) out[line * w + t] = best; else out[t * w + line] = best;
    }
  }
  return out;
}
const erodeF = (a, h, w, k) => slide(slide(a, h, w, k, true, true), h, w, k, true, false);
const dilateF = (a, h, w, k) => slide(slide(a, h, w, k, false, true), h, w, k, false, false);

/** max(top-hat, bottom-hat) of V over the valid (building) pixels: how far a thin ridge or trough of V stands out. */
export function thinV(V, valid, h, w, k) {
  const a = new Float32Array(h * w);
  for (let i = 0; i < a.length; i++) a[i] = valid[i] && Number.isFinite(V[i]) ? V[i] : NaN;
  const op = dilateF(erodeF(a, h, w, k), h, w, k), cl = erodeF(dilateF(a, h, w, k), h, w, k), t = new Float32Array(h * w);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== a[i]) continue;
    const u = op[i] === op[i] ? a[i] - op[i] : 0, l = cl[i] === cl[i] ? cl[i] - a[i] : 0;
    t[i] = Math.max(0, u, l);
  }
  return t;
}

// ----------------------------------------------------------------------- thin bars in colour
/** Near-vertical bar response (slopes within +-0.3, i.e. 17 degrees) and the width that gave it. `img` is RGB, h x w. */
export function barResponse(img, h, w, { len, fraction = 0.6, strongRow = 25 } = {}) {
  const k = w / 503;
  const widths = [2, 3, 4, 6].map((x) => Math.max(2, Math.round(x * k)));
  const slopes = [-0.30, -0.25, -0.20, -0.15, -0.10, -0.05, 0, 0.05, 0.10, 0.15, 0.20, 0.25, 0.30];
  const Lc = len || Math.max(15, Math.round(0.045 * h));
  const P = [0, 1, 2].map(() => new Int32Array(h * (w + 1)));
  for (let y = 0; y < h; y++) for (let c = 0; c < 3; c++) {
    const p = P[c]; let s = 0; const base = y * (w + 1);
    for (let x = 0; x < w; x++) { s += img[3 * (y * w + x) + c]; p[base + x + 1] = s; }
  }
  const R = new Float32Array(h * w), BW = new Uint8Array(h * w), score = new Float32Array(h * w), cont = new Float32Array(h * w);
  const y0 = h / 2, sh = new Int32Array(h);
  for (const s of slopes) {
    for (let y = 0; y < h; y++) sh[y] = Math.round(s * (y - y0));
    for (const om of widths) {
      const gap = Math.max(1, Math.round(om / 3)), half = om >> 1;
      score.fill(0);
      for (let y = 0; y < h; y++) {
        const base = y * (w + 1);
        for (let xs = 0; xs < w; xs++) {
          const a = xs + sh[y] - half, b = a + om, la = a - gap - om, lb = a - gap, ra = b + gap, rb = ra + om;
          if (la < 0 || rb > w) continue;
          let dl2 = 0, dr2 = 0, dlr2 = 0;
          for (let c = 0; c < 3; c++) {
            const p = P[c];
            const mc = (p[base + b] - p[base + a]) / om, ml = (p[base + lb] - p[base + la]) / om, mr = (p[base + rb] - p[base + ra]) / om;
            dl2 += (mc - ml) * (mc - ml); dr2 += (mc - mr) * (mc - mr); dlr2 += (ml - mr) * (ml - mr);
          }
          const sc = Math.min(Math.sqrt(dl2), Math.sqrt(dr2)) - 0.5 * Math.sqrt(dlr2);
          if (sc > 0) score[y * w + xs] = sc;
        }
      }
      for (let xs = 0; xs < w; xs++) { // running mean along y, only where most rows are strong
        let acc = 0, strong = 0;
        for (let y = 0; y < h + Lc; y++) {
          if (y < h) { const v = score[y * w + xs]; acc += v; if (v > strongRow) strong++; }
          if (y - Lc >= 0) { const v = score[(y - Lc) * w + xs]; acc -= v; if (v > strongRow) strong--; }
          const yc = y - (Lc >> 1);
          if (yc >= 0 && yc < h) cont[yc * w + xs] = strong >= fraction * Lc ? acc / Lc : 0;
        }
      }
      for (let y = 0; y < h; y++) for (let xs = 0; xs < w; xs++) {
        const v = cont[y * w + xs]; if (v <= 0) continue;
        const x = xs + sh[y]; if (x < 0 || x >= w) continue;
        const i = y * w + x; if (v > R[i]) { R[i] = v; BW[i] = om; }
      }
    }
  }
  return { R, BW };
}

/** Bar bodies: the centre box of every local maximum (across x) of the response at or above thr. */
function paintBars(R, BW, h, w, thr) {
  const m = new Uint8Array(h * w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, v = R[i]; if (v < thr) continue;
    const om = BW[i], r = Math.max(1, om >> 1); let top = true;
    for (let d = 1; d <= r && top; d++) { if (x - d >= 0 && R[i - d] > v) top = false; if (x + d < w && R[i + d] >= v) top = false; }
    if (!top) continue;
    for (let d = -r; d <= r; d++) { const xx = x + d; if (xx >= 0 && xx < w) m[y * w + xx] = 1; }
  }
  return m;
}

/** Fill vertical gaps up to `gap` rows between two set pixels of a column (a pole hidden for a moment by a ledger). */
function closeY(m, h, w, gap) {
  const out = Uint8Array.from(m);
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h; y++) {
      if (!m[y * w + x]) continue;
      if (y - last - 1 > 0 && y - last - 1 <= gap) for (let t = last + 1; t < y; t++) out[t * w + x] = 1;
      last = y;
    }
  }
  return out;
}

const longPieces = (m, h, w, lmin) => {
  const cc = cv.components(m, h, w, 8), keep = new Uint8Array(cc.n);
  for (let c = 1; c < cc.n; c++) keep[c] = Math.max(cc.stats[5 * c + 2], cc.stats[5 * c + 3]) >= lmin ? 1 : 0;
  const out = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) out[i] = m[i] && keep[cc.labels[i]] ? 1 : 0;
  return out;
};

const share = (m, of) => { let c = 0, t = 0; for (let i = 0; i < m.length; i++) { if (of[i]) t++; if (m[i]) c++; } return t ? c / t : 0; };

/**
 * The pole mask on the work grid. `ctx` is the vision context ({ w, h, img: { data }, A: { labels, building, v } }).
 * Returns { mask, edge, skipped, stats }: mask = pixels to clean (work grid, 0/1), edge = the building's edge band that stays as
 * photographed, skipped = '' or the reason nothing is cleaned.
 */
export function detectPoles(ctx) {
  const { w, h, A } = ctx, rgb = ctx.img.data, n = w * h;
  const none = (skipped, extra = {}) => ({ mask: new Uint8Array(n), skipped, stats: { building: 0, mask: 0, ...extra } });
  if (!POLE_CLEAN) return none('off');
  const building = Uint8Array.from(A.building);
  let nb = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (building[y * w + x]) { nb++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (nb < 0.05 * n) return none('no building');
  const fill = nb / ((x1 - x0 + 1) * (y1 - y0 + 1));
  if (fill < MIN_FILL) return none('building is only patches (open frame)', { building: nb, fill });
  // A frame that is seen through (the sky shows between its members) has no depth over a good part of what perception calls the
  // building: its columns and beams are the structure, not poles in front of a wall. Measured: 11% on the steel frame, 0.2-2.3% on
  // the scaffolded and finished buildings.
  let noDepth = 0;
  for (let i = 0; i < n; i++) if (building[i] && !Number.isFinite(A.v[i])) noDepth++;
  if (noDepth > MAX_NO_DEPTH * nb) return none(`no depth over ${(100 * noDepth / nb).toFixed(1)}% of the building: a frame seen through, its members are the structure`, { building: nb, fill, noDepth: noDepth / nb });

  const margin = Math.max(2, Math.round(EDGE_MARGIN * w));
  const interior = cv.erodeDisk(building, h, w, margin);
  const prot = new Uint8Array(n);
  for (let i = 0; i < n; i++) prot[i] = building[i] && !WALLISH.has(A.labels[i]) ? 1 : 0;
  const protD = cv.dilateDisk(prot, h, w, 2);
  const allowed = new Uint8Array(n);
  // Only where the facade plane has depth: a pole in front of a gap (sky seen between scaffold frames, a neighbour behind) has no wall
  // beside it to copy from, and what the fill would copy there is sky. Such poles stay as photographed.
  const gapNear = new Uint8Array(n);
  for (let i = 0; i < n; i++) gapNear[i] = building[i] && !Number.isFinite(A.v[i]) ? 1 : 0;
  const nearGap = cv.dilateDisk(gapNear, h, w, Math.max(2, Math.round(GAP_MARGIN * w))); // the wall beside a gap is not wall to copy from
  for (let i = 0; i < n; i++) allowed[i] = interior[i] && !protD[i] && !nearGap[i] ? 1 : 0;

  const t = thinV(A.v, building, h, w, oddAtLeast(0.018 * w, 5));
  const roi = new Uint8Array(n);
  for (let i = 0; i < n; i++) roi[i] = t[i] > V_TAU ? 1 : 0;
  const roiD = cv.dilateDisk(roi, h, w, V_GROW);

  const lmin = Math.max(8, Math.round(0.04 * h));
  const { R, BW } = barResponse(rgb, h, w, {});
  const hi = paintBars(R, BW, h, w, BAR_HI), lo = paintBars(R, BW, h, w, BAR_LO);
  const seed = new Uint8Array(n);
  for (let i = 0; i < n; i++) seed[i] = hi[i] && roiD[i] && allowed[i] ? 1 : 0;
  const seeds = longPieces(seed, h, w, lmin);
  let mask;
  if (EXTEND) {
    // extend along the pole: low-threshold bars (closed over short gaps) that touch a seed, anywhere allowed
    const loA = new Uint8Array(n);
    for (let i = 0; i < n; i++) loA[i] = lo[i] && allowed[i] ? 1 : 0;
    const loC = closeY(loA, h, w, Math.round(0.03 * h));
    const cc = cv.components(loC, h, w, 8), hit = new Uint8Array(cc.n);
    for (let i = 0; i < n; i++) if (seeds[i] && cc.labels[i]) hit[cc.labels[i]] = 1;
    mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = loC[i] && allowed[i] && hit[cc.labels[i]] ? 1 : 0;
  } else {
    // the seeds, joined over short gaps along their own columns (a ledger hid the pole for a moment)
    const closed = closeY(seeds, h, w, Math.round(0.03 * h));
    mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = closed[i] && allowed[i] ? 1 : 0;
  }

  const s = share(mask, building);
  const stats = { building: nb, fill, mask: Math.round(s * nb), share: s, seeds: Math.round(share(seeds, building) * nb), margin };
  if (s > MAX_SHARE) return { ...none(`mask is ${(100 * s).toFixed(1)}% of the building, more than a facade with poles on it`, stats), stats };
  return { mask, skipped: '', stats };
}

// ----------------------------------------------------------------------- the clean-up
const dist3 = (d, a, b) => { const x = d[a] - d[b], y = d[a + 1] - d[b + 1], z = d[a + 2] - d[b + 2]; return Math.sqrt(x * x + y * y + z * z); };

/**
 * Take the masked poles out of an RGB image (H x W) using only pixels that are in it, row by row.
 * `mask` is on the work grid (h x w). In every row each masked run is widened to the real pole by growing over pixels of the pole's
 * own colour. It is then covered by a same-width strip of the SAME ROW taken from the wall beside the pole (so a brick course, a slab
 * line or the grain of the concrete carries on through the gap), shifted so the strip's two ends match the wall on both sides: only
 * the low-frequency difference is ramped, the texture is the source's. The side and the distance are picked by how well the seams
 * match, and the choice is kept from row to row so the fill does not flicker. Where no strip matches both sides the row gets a plain
 * ramp between its two sides; but a pole whose two sides are unlike on most of its rows (an edge, a gap or the end of the wall lies
 * behind it) is left whole, because the photo does not say what is behind it. Runs wider than `maxRun` (a cluster of poles) and rows
 * with no wall on a side are left as photographed.
 * Returns { data, stats }; data is the same array when there is nothing to do.
 */
export function cleanPoles(rgb, H, W, mask, h, w, o = {}) {
  let any = false; for (let i = 0; i < mask.length && !any; i++) if (mask[i]) any = true;
  if (!any) return { data: rgb, stats: { rows: 0, runs: 0, filled: 0, skippedWide: 0, skippedEdge: 0, rampRows: 0 } };
  // lengths are fractions of the canvas width, so a small canvas and a large one are cleaned the same way (the numbers in
  // parentheses are pixels on a 1280 px wide canvas)
  const px = (frac, lo = 1) => Math.max(lo, Math.round(frac * W));
  const grow = px(o.grow ?? 0.0023), anchor = px(o.anchor ?? 0.0023, 2), merge = px(o.merge ?? 0.0047, 2), ext = px(o.maxExtra ?? 0.010, 2);
  const maxW = px(o.maxRun ?? 0.022, 4), tol = o.tol ?? 50, maxSeam = o.maxSeam ?? 46, maxSide = o.maxSide ?? 70, edge = o.edge ?? 60, smooth = o.smooth ?? Math.max(1, Math.round(0.0023 * W));
  const offsets = (o.offsets ?? [0.0047, 0.0094, 0.0156, 0.0234]).map((f) => px(f, 2)); // distance of the source strip from the pole (6, 12, 20, 30)
  const sx = W / w, sy = H / h;
  // pass 1: the runs of every row, widened over the pole's own colour
  const rowRuns = new Array(H), taken = new Uint8Array(H * W);
  for (let y = 0; y < H; y++) {
    const row = Math.min(h - 1, Math.floor(y / sy)) * w, runs = [];
    for (let x = 0; x < W;) {
      if (!mask[row + Math.min(w - 1, Math.floor(x / sx))]) { x++; continue; }
      let xe = x; while (xe < W && mask[row + Math.min(w - 1, Math.floor(xe / sx))]) xe++;
      runs.push([x, xe - 1]); x = xe;
    }
    for (const r of runs) {
      const c = 3 * (y * W + ((r[0] + r[1]) >> 1));
      let a = r[0], b = r[1], g = 0;
      while (g < ext && a > 0 && dist3(rgb, 3 * (y * W + a - 1), c) < tol) { a--; g++; }
      g = 0; while (g < ext && b < W - 1 && dist3(rgb, 3 * (y * W + b + 1), c) < tol) { b++; g++; }
      r[0] = Math.max(0, a - grow); r[1] = Math.min(W - 1, b + grow);
    }
    for (let i = runs.length - 1; i > 0; i--) if (runs[i][0] - runs[i - 1][1] <= merge) { runs[i - 1][1] = Math.max(runs[i - 1][1], runs[i][1]); runs.splice(i, 1); }
    rowRuns[y] = runs;
    for (const [a, b] of runs) for (let x = a; x <= b; x++) taken[y * W + x] = 1;
  }
  // The poles as the detector found them (work grid): the decision to leave a pole alone is made for the whole pole, not per row.
  const cc = cv.components(mask, h, w, 8);
  const poleAt = (y, a, b) => {
    const row = Math.min(h - 1, Math.floor(y / sy)) * w;
    for (let x = a; x <= b; x++) { const l = cc.labels[row + Math.min(w - 1, Math.floor(x / sx))]; if (l) return l; }
    return 0;
  };
  // pass 2: fill, keeping each run's source offset from the row above where it still fits. Poles in `leave` are not touched.
  const fill = (leave) => {
    const out = Uint8Array.from(rgb), done = new Uint8Array(H * W);
    const st = { rows: 0, runs: 0, filled: 0, skippedWide: 0, skippedEdge: 0, rampRows: 0 };
    const per = new Map(); // pole -> { rows, edge }: its rows, and those with no clean strip beside it and unlike sides
    let prev = [];
    for (let y = 0; y < H; y++) {
      const runs = rowRuns[y], cur = [];
      if (runs.length) st.rows++;
      for (const [a, b] of runs) {
        st.runs++;
        const n = b - a + 1;
        if (n > maxW) { st.skippedWide++; continue; }
        const la = a - anchor, rb = b + anchor;
        if (la < 0 || rb >= W) continue;
        const pole = poleAt(y, a, b);
        if (leave && pole && leave.has(pole)) { st.skippedEdge++; continue; }
        const stat = per.get(pole) || { rows: 0, edge: 0 };
        stat.rows++; per.set(pole, stat);
        const base = y * W, L = [0, 0, 0], Rr = [0, 0, 0];
        for (let t = 0; t < anchor; t++) for (let c = 0; c < 3; c++) { L[c] += rgb[3 * (base + la + t) + c]; Rr[c] += rgb[3 * (base + b + 1 + t) + c]; }
        for (let c = 0; c < 3; c++) { L[c] /= anchor; Rr[c] /= anchor; }
        // candidate offsets: a strip of the same row, to the left (d < 0) or right (d > 0), clear of every pole
        let best = null, hold = null;
        const pd = prev.find((q) => q.a <= b && q.b >= a);
        for (const kk of offsets) for (const sgn of [-1, 1]) {
          const d = sgn * (n + kk), sa = a + d, sb = b + d;
          if (sa - 1 < 0 || sb + 1 >= W) continue;
          let clear = true;
          for (let x = sa - 1; x <= sb + 1; x++) if (taken[base + x]) { clear = false; break; }
          if (!clear) continue;
          const A = [0, 0, 0], B = [0, 0, 0];
          for (let t = 0; t < anchor; t++) for (let c = 0; c < 3; c++) { A[c] += rgb[3 * (base + sa + t) + c]; B[c] += rgb[3 * (base + sb - anchor + 1 + t) + c]; }
          let eL = 0, eR = 0;
          for (let c = 0; c < 3; c++) { A[c] /= anchor; B[c] /= anchor; eL += Math.abs(L[c] - A[c]); eR += Math.abs(Rr[c] - B[c]); }
          eL /= 3; eR /= 3; // grey-level mismatch of each seam
          if (Math.max(eL, eR) > maxSide) continue; // a strip that matches one side only is another surface (a wall across a gap)
          const e = (eL + eR) / 2;
          const cand = { d, e, A, B };
          if (!best || e < best.e) best = cand;
          if (pd && d === pd.d) hold = cand;
        }
        const pick = hold && best && hold.e <= best.e + 6 ? hold : best;
        if (!pick || pick.e > maxSeam) {
          // no clean strip of this row's wall beside the pole: a plain ramp between the two sides. When the sides are unlike on most
          // rows of a pole (an edge, a gap or the end of the wall lies behind it) the whole pole is left, see below.
          if (Math.hypot(L[0] - Rr[0], L[1] - Rr[1], L[2] - Rr[2]) > edge) stat.edge++;
          st.rampRows++;
          for (let x = a; x <= b; x++) {
            const t = (x - a + 0.5) / n;
            done[base + x] = 1;
            for (let c = 0; c < 3; c++) out[3 * (base + x) + c] = Math.round(L[c] + (Rr[c] - L[c]) * t);
          }
          st.filled += n;
          continue;
        }
        cur.push({ a, b, d: pick.d });
        const dl = [L[0] - pick.A[0], L[1] - pick.A[1], L[2] - pick.A[2]], dr = [Rr[0] - pick.B[0], Rr[1] - pick.B[1], Rr[2] - pick.B[2]];
        for (let x = a; x <= b; x++) {
          const t = (x - a + 0.5) / n;
          done[base + x] = 1;
          for (let c = 0; c < 3; c++) {
            const v = rgb[3 * (base + x + pick.d) + c] + dl[c] + (dr[c] - dl[c]) * t;
            out[3 * (base + x) + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
          }
        }
        st.filled += n;
      }
      prev = cur;
    }
    smoothAlong(out, done, H, W, smooth);
    return { out, st, per };
  };
  // A persistent edge behind a pole (sides unlike on most of its rows) means the photo does not say where the edge runs: the pole
  // stays whole. Unlike sides on a minority of rows are texture (slats, brick courses), and get the ramp. A first pass finds out.
  let res = fill(null);
  const leave = new Set();
  for (const [pole, s] of res.per) if (pole && s.rows >= 6 && s.edge >= EDGE_ROWS * s.rows) leave.add(pole);
  if (leave.size) res = fill(leave);
  return { data: res.out, stats: res.st };
}

/** Rows are filled one at a time, so a filled strip can show faint horizontal dashes. Blur the filled pixels only, along the
 *  strip (vertically, radius r), so the pole's own direction stays and the picture outside the strip is not touched. */
function smoothAlong(out, done, H, W, r) {
  if (!r) return;
  const col = new Float32Array(3 * (H + 1));
  for (let x = 0; x < W; x++) {
    let y = 0;
    while (y < H) {
      if (!done[y * W + x]) { y++; continue; }
      let ye = y; while (ye < H && done[ye * W + x]) ye++;
      const n = ye - y;
      if (n >= 3) {
        for (let c = 0; c < 3; c++) { col[c] = 0; for (let t = 0; t < n; t++) col[3 * (t + 1) + c] = col[3 * t + c] + out[3 * ((y + t) * W + x) + c]; }
        for (let t = 0; t < n; t++) {
          const a = Math.max(0, t - r), b = Math.min(n - 1, t + r), cnt = b - a + 1;
          for (let c = 0; c < 3; c++) out[3 * ((y + t) * W + x) + c] = Math.round((col[3 * (b + 1) + c] - col[3 * a + c]) / cnt);
        }
      }
      y = ye;
    }
  }
}
