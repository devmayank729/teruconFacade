// The render zone of a "which floors" scope (server2).
//
// A floor used to be cut from the building mask by each pixel's own measured height (perception.floorMasks). Anything that is not
// on the wall plane has a height of its own: a scaffold pole or prop standing in front of the wall, a ledger, a person, the dark
// inside of an open bay. Those pixels fall into another floor's band, so the zone had pole-shaped holes (the photo's poles were
// pasted back in front of the new floor) and thin teeth where a pole crosses a slab line (torn slab edges and soffits).
// On the stored 503 x 609 photo, 32% of the second floor's outline was holes, and 90% of the pixels cut out of it were building
// pixels whose own height lay in another band.
//
// Here the floor keeps what a floor is: the strip of the building between two slab lines. The strip's top and bottom edge are read
// from where the band really is, column by column; a median across neighbouring columns removes poles and teeth, and a second,
// shrink-only clamp cuts off a narrow part of the band that runs far past its neighbours (a corner column or pier at another depth).
// Everything between the two edges and on the building is the floor, poles included, so the render replaces them. Above the top edge
// and below the bottom edge nothing changes: the zone is exactly empty there. The clamp only ever moves an edge inward.
import { floorMasks } from './perception.js';

const odd = (v, lo) => { const k = Math.max(lo, Math.round(v)); return k % 2 ? k : k + 1; };
const WIDE = 0.15; // the wide window of the edge clamp, as a share of the width
const TOL = 0.25; // how far an edge may stray from the wide median, as a share of a floor's height

/** Sliding median over x, ignoring NaN. Returns NaN where the window holds no value. */
export function medianSeries(a, k) {
  const n = a.length, r = (k - 1) >> 1, out = new Float64Array(n).fill(NaN), win = [];
  for (let i = 0; i < n; i++) {
    win.length = 0;
    for (let j = Math.max(0, i - r); j <= Math.min(n - 1, i + r); j++) if (Number.isFinite(a[j])) win.push(a[j]);
    if (win.length) { win.sort((p, q) => p - q); out[i] = win[win.length >> 1]; }
  }
  return out;
}

/** Fill NaN gaps of at most maxGap columns by linear interpolation between the finite neighbours. */
function bridge(a, maxGap) {
  const out = Float64Array.from(a);
  let i = 0;
  while (i < out.length) {
    if (Number.isFinite(out[i])) { i++; continue; }
    let j = i;
    while (j < out.length && !Number.isFinite(out[j])) j++;
    if (i > 0 && j < out.length && j - i <= maxGap) for (let t = i; t < j; t++) out[t] = out[i - 1] + ((out[j] - out[i - 1]) * (t - i + 1)) / (j - i + 1);
    i = j;
  }
  return out;
}

/** The main run of band pixels down one column: runs separated by at most `gap` rows are one run (a pole or an opening cuts a
 *  floor into pieces; a stray patch far from the floor, such as the tree at the top of a photo, is not part of it). Returns
 *  { y0, y1, n } of the run with most band pixels, or null. */
function mainRun(raw, x, h, w, gap) {
  let best = null, cur = null;
  for (let y = 0; y < h; y++) {
    if (!raw[y * w + x]) continue;
    if (cur && y - cur.y1 - 1 <= gap) { cur.y1 = y; cur.n++; } else { if (cur && (!best || cur.n > best.n)) best = cur; cur = { y0: y, y1: y, n: 1 }; }
  }
  if (cur && (!best || cur.n > best.n)) best = cur;
  return best;
}

/** Top and bottom edge of a run of floors, per column: the main run of band pixels (mainRun), median-smoothed across columns so
 *  that a column a pole cut away, or one where a pole made a tooth, follows its neighbours. Returns { top, bot } (Float64Array(w),
 *  NaN where the floor has no extent), or null when the band covers too few columns to say anything. */
export function runEdges(raw, h, w, { clamp = true } = {}) {
  const counts = [];
  for (let x = 0; x < w; x++) { let n = 0; for (let y = 0; y < h; y++) if (raw[y * w + x]) n++; counts.push(n); }
  const minRows = Math.max(3, Math.round(0.01 * h));
  const filled = counts.filter((n) => n >= minRows).sort((a, b) => a - b);
  if (filled.length < Math.max(8, 0.1 * w)) return null;
  const typical = filled[filled.length >> 1];
  const gap = Math.max(3, Math.round(0.4 * typical)); // a hole up to about half a floor's height does not split the floor
  const top = new Float64Array(w).fill(NaN), bot = new Float64Array(w).fill(NaN);
  for (let x = 0; x < w; x++) {
    if (counts[x] < minRows) continue;
    const r = mainRun(raw, x, h, w, gap);
    if (r && r.n >= minRows) { top[x] = r.y0; bot[x] = r.y1; }
  }
  const k = odd(0.05 * w, 7); // a pole, or a bundle of poles, is 1-2% of the width: well under half this window
  const kw = odd(WIDE * w, 21), tol = TOL * typical;
  // A part of the band that runs far past its neighbours over a few columns is not slab line: a corner column or a pier at another
  // depth, whose measured height lands in the band. On a corner view of a scaffolded building it left a tongue 100 px long, a fifth
  // of the picture, hanging below the floor. A facade's slab edge is straight or steps wide, so an edge may not run past the median
  // of a wider window by more than a quarter of a floor. Only ever inward: the top edge may not rise above it, the bottom edge may
  // not sink below it; an edge that sits inside is left where it is.
  const edge = (a, isTop) => {
    const near = medianSeries(a, k), wide = medianSeries(near, kw);
    if (clamp) for (let i = 0; i < near.length; i++) {
      if (!Number.isFinite(near[i]) || !Number.isFinite(wide[i])) continue;
      near[i] = isTop ? Math.max(near[i], wide[i] - tol) : Math.min(near[i], wide[i] + tol);
    }
    return bridge(near, Math.round(0.06 * w));
  };
  return { top: edge(top, true), bot: edge(bot, false) };
}

/** The zone of a run of consecutive floors, on the work grid. `main` = the building. */
function runZone(raw, main, h, w, opts) {
  const e = runEdges(raw, h, w, opts);
  if (!e) return raw; // too little of the band to read: the old behaviour
  const out = new Uint8Array(h * w);
  for (let x = 0; x < w; x++) {
    if (!Number.isFinite(e.top[x]) || !Number.isFinite(e.bot[x])) continue;
    const y0 = Math.max(0, Math.ceil(e.top[x])), y1 = Math.min(h - 1, Math.floor(e.bot[x]));
    for (let y = y0; y <= y1; y++) if (main[y * w + x]) out[y * w + x] = 1;
  }
  return out;
}

/** The pixels of the building that the floors `floors` (indices into bands) cover, poles and other things standing off the wall
 *  plane included. Same shape as the old floorsMask: a 0/1 mask on the work grid. */
export function floorsZone(main, V, bands, floors, h, w, opts = {}) {
  const fm = floorMasks(main, V, bands);
  const idx = [...new Set(floors)].filter((i) => Number.isInteger(i) && i >= 0 && i < fm.length).sort((a, b) => a - b);
  const runs = [];
  for (const i of idx) { const r = runs[runs.length - 1]; if (r && r[1] === i - 1) r[1] = i; else runs.push([i, i]); }
  const out = new Uint8Array(h * w);
  for (const [a, b] of runs) {
    const raw = new Uint8Array(h * w);
    for (let i = a; i <= b; i++) for (let p = 0; p < raw.length; p++) if (fm[i][p]) raw[p] = 1;
    const z = runZone(raw, main, h, w, opts);
    for (let p = 0; p < out.length; p++) if (z[p]) out[p] = 1;
  }
  return out;
}
