// Photo reading: semantic labels, building region, metric scale, floor bands and facade zones.
//
// This is the CPU-side half of the Python `read_photo`. The deep models (OneFormer, SAM 3, MoGe, Depth Anything 3,
// Marigold) only exist on the Modal GPU endpoint, which returns the same arrays; this module reads those arrays
// (level_heights, main_building_mask, building_levels...) and also reads a photo by itself with classical heuristics
// when the GPU endpoint is down or not configured.
import * as cv from './cv.js';
import * as np from './np.js';
import { pyRound } from '../util.js';

export const WORK_SIDE = 1600;
export const OTHER = 0, SKY = 1, WALL = 2, WINDOW = 3, DOOR = 4, RAILING = 5, COLUMN = 6, TREE = 7, CAR = 8, PERSON = 9, SIGN = 10, GROUND = 11;
export const LABEL_NAMES = ['other', 'sky', 'wall', 'window', 'door', 'railing', 'column', 'tree', 'car', 'person', 'sign', 'ground'];
export const BUILDING_LABELS = [WALL, WINDOW, DOOR, RAILING, COLUMN, SIGN];
export const ZONE_ORDER = ['entrance', 'columns', 'balcony', 'parapet', 'ground', 'upper'];
export const ZONE_COLOURS = {
  upper: [245, 179, 87], ground: [110, 71, 59], parapet: [41, 28, 14],
  balcony: [63, 111, 106], columns: [122, 90, 58], entrance: [201, 164, 92],
};

const f32 = Math.fround;

/** mask of pixels whose label is any of `set`. */
export function isIn(labels, set) {
  const lut = new Uint8Array(256);
  for (const s of set) lut[s] = 1;
  const out = new Uint8Array(labels.length);
  for (let i = 0; i < labels.length; i++) out[i] = lut[labels[i]];
  return out;
}

// ---------------------------------------------------------------- heuristics
/** Classical fallback labelling (the Python heuristic_semantic). img = { data: RGB uint8, w, h }. */
export function heuristicSemantic(img) {
  const { data, w, h } = img;
  const n = w * h;
  const hsv = cv.cvtColor(data, h, w, 'hsv');
  const gray = cv.cvtColor(data, h, w, 'gray');
  const lab = new Uint8Array(n).fill(WALL);

  // sky: blue or very bright grey, low texture, connected to the top edge, not crossing strong edges
  const grayF = Float32Array.from(gray);
  const lap = cv.laplacianF32(grayF, h, w);
  for (let i = 0; i < n; i++) lap[i] = Math.abs(lap[i]);
  const tex = cv.gaussF32(lap, h, w, 3);
  const cn = cv.canny(cv.gaussU8(gray, h, w, 5, 0), h, w, 20, 60);
  const edges = cv.morph(cn.map((x) => (x ? 1 : 0)), h, w, 'dilate', 3);
  const cand = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const H = hsv[3 * i], S = hsv[3 * i + 1], Vv = hsv[3 * i + 2];
    const skyish = (H >= 90 && H <= 130 && S > 25 && Vv > 110) || (S < 22 && Vv > 205);
    cand[i] = skyish && tex[i] < 8 && !edges[i] ? 1 : 0;
  }
  const cc = cv.components(cand, h, w);
  const top = new Uint8Array(cc.n);
  for (let x = 0; x < w; x++) top[cc.labels[x]] = 1;
  top[0] = 0;
  for (let i = 0; i < n; i++) if (top[cc.labels[i]]) lab[i] = SKY;

  // ground: bottom strip, grown upward while rows stay close to the road colour across the full width
  const g0 = Math.trunc(h * 0.94);
  const ref = [0, 1, 2].map((c) => {
    const vals = new Float64Array((h - g0) * w);
    for (let i = g0 * w, j = 0; i < n; i++, j++) vals[j] = data[3 * i + c];
    return f32(np.median(vals));
  });
  let topRow = g0;
  const lim = Math.trunc(h * 0.75);
  for (let y = g0 - 1; y > lim; y--) {
    let close = 0;
    for (let x = 0; x < w; x++) {
      const o = 3 * (y * w + x);
      if (Math.abs(data[o] - ref[0]) + Math.abs(data[o + 1] - ref[1]) + Math.abs(data[o + 2] - ref[2]) < 36) close++;
    }
    if (close / w > 0.9) topRow = y; else break;
  }
  for (let i = topRow * w; i < n; i++) lab[i] = GROUND;

  // windows: dark compact blobs inside the wall
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = hsv[3 * i + 2];
  const local = cv.gaussF32(v, h, w, Math.max(4, w / 60));
  const dark = new Uint8Array(n);
  for (let i = 0; i < n; i++) dark[i] = f32(local[i] - v[i]) > 22 && lab[i] === WALL ? 1 : 0;
  const opened = cv.morph(dark, h, w, 'open', 3);
  const cs = cv.components(opened, h, w);
  for (let i = 1; i < cs.n; i++) {
    const x = cs.stats[5 * i], y = cs.stats[5 * i + 1], bw = cs.stats[5 * i + 2], bh = cs.stats[5 * i + 3], area = cs.stats[5 * i + 4];
    if (area < n * 0.0004 || area > n * 0.08) continue;
    if (area / (bw * bh) < 0.55) continue;
    const cx = Math.min(w - 1, x + (bw >> 1));
    let wallBottom = h;
    for (let r = h - 1; r >= 0; r--) if (lab[r * w + cx] === WALL) { wallBottom = r; break; }
    const label = (y + bh >= wallBottom - 0.035 * h && bh > bw * 1.6) ? DOOR : WINDOW;
    for (let yy = y; yy < y + bh; yy++) {
      for (let xx = x; xx < x + bw; xx++) {
        const p = yy * w + xx;
        if (cs.labels[p] === i) lab[p] = label;
      }
    }
    for (let yy = y; yy < y + bh; yy++) for (let xx = x; xx < x + bw; xx++) { const p = yy * w + xx; if (lab[p] === WALL) lab[p] = label; }
  }
  return lab;
}

/** Low-frequency light on the wall only (normalised convolution), so dark windows do not leave halos. */
export function wallLight(gray, wall, h, w) {
  const n = w * h;
  const sig = Math.max(3.0, w / 40);
  const gm = new Float32Array(n), m = new Float32Array(n);
  for (let i = 0; i < n; i++) { m[i] = wall[i] ? 1 : 0; gm[i] = gray[i] * m[i]; }
  const num = cv.gaussF32(gm, h, w, sig);
  const den = cv.gaussF32(m, h, w, sig);
  const anyWall = np.count(wall) > 0;
  const fill = f32(anyWall ? np.median(gray, wall) : np.median(gray));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = den[i] > 0.05 ? num[i] / Math.max(den[i], 1e-6) : fill;
  return out;
}

/** Connected components of a mask: { cc: Int32Array label map, items: [{ id, area, x, y, w, h }] } with area >= minArea. */
export function componentList(mask, h, w, minArea = 30) {
  const r = cv.components(mask, h, w);
  const items = [];
  for (let i = 1; i < r.n; i++) {
    const area = r.stats[5 * i + 4];
    if (area >= minArea) items.push({ id: i, area, x: r.stats[5 * i], y: r.stats[5 * i + 1], w: r.stats[5 * i + 2], h: r.stats[5 * i + 3] });
  }
  return { cc: r.labels, items };
}

/** The part of the frame that is building: building labels, closed, big pieces kept, holes filled. */
export function buildingRegion(labels, h, w) {
  const n = w * h;
  let m = isIn(labels, BUILDING_LABELS);
  const k = Math.max(3, Math.trunc(Math.min(h, w) * 0.01) | 1);
  m = cv.morph(m, h, w, 'close', k);
  const r = cv.components(m, h, w);
  if (r.n <= 1) return m;
  const total = np.sum(m);
  const keepId = new Uint8Array(r.n);
  for (let i = 1; i < r.n; i++) if (r.stats[5 * i + 4] >= 0.03 * total) keepId[i] = 1;
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) keep[i] = keepId[r.labels[i]];
  // fill holes (windows enclosed by wall): background pieces that do not touch the frame border
  const inv = np.not(keep);
  const r2 = cv.components(inv, h, w);
  const border = new Uint8Array(r2.n);
  for (let x = 0; x < w; x++) { border[r2.labels[x]] = 1; border[r2.labels[(h - 1) * w + x]] = 1; }
  for (let y = 0; y < h; y++) { border[r2.labels[y * w]] = 1; border[r2.labels[y * w + w - 1]] = 1; }
  for (let i = 0; i < n; i++) { const id = r2.labels[i]; if (id > 0 && !border[id]) keep[i] = 1; }
  return keep;
}

// ---------------------------------------------------------------- measurement
/** Square metres covered by each pixel, from the Jacobian of the plane coordinates. */
export function pixelAreaMap(u, v, h, w) {
  const n = h * w;
  const ok = new Uint8Array(n);
  let nOk = 0;
  for (let i = 0; i < n; i++) if (Number.isFinite(u[i]) && Number.isFinite(v[i])) { ok[i] = 1; nOk++; }
  if (nOk < 100) return new Float32Array(n);
  const uf = new Float32Array(n), vf = new Float32Array(n), okf = new Float32Array(n);
  for (let i = 0; i < n; i++) if (ok[i]) { uf[i] = u[i]; vf[i] = v[i]; okf[i] = 1; }
  const wgt = cv.gaussF32(okf, h, w, 1.5);
  const us = cv.gaussF32(uf, h, w, 1.5), vs = cv.gaussF32(vf, h, w, 1.5);
  for (let i = 0; i < n; i++) { const d = wgt[i] + 1e-6; us[i] /= d; vs[i] /= d; }
  const [uy, ux] = np.gradient2d(us, h, w);
  const [vy, vx] = np.gradient2d(vs, h, w);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = ok[i] ? Math.abs(ux[i] * vy[i] - uy[i] * vx[i]) : 0;
  const cap = np.percentile(a, 99, ok) * 3;
  for (let i = 0; i < n; i++) if (a[i] > cap) a[i] = cap;
  return a;
}

export function fallbackUv(building, h, w, metresPerPx) {
  let bottom = h - 1;
  const rows = np.rowsAny(building, h, w);
  if (rows.length) bottom = rows[rows.length - 1];
  const u = new Float32Array(h * w), v = new Float32Array(h * w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) { u[y * w + x] = x * metresPerPx; v[y * w + x] = (bottom - y) * metresPerPx; }
  }
  return { u, v };
}

export function weightedMedian(values, weights) {
  const idx = values.map((_, i) => i).sort((a, b) => values[a] - values[b] || a - b);
  const v = idx.map((i) => values[i]);
  const cum = [];
  let c = 0;
  for (const i of idx) { c += weights[i]; cum.push(c); }
  const half = cum[cum.length - 1] / 2;
  let pos = cum.findIndex((x) => x >= half); // np.searchsorted(c, half) (left)
  if (pos < 0) pos = cum.length - 1;
  return v[pos];
}

export function floorBands(vBottom, vTop, floors, parapet = 0.9) {
  floors = Math.max(1, Math.trunc(floors));
  const usable = Math.max(1.0, (vTop - vBottom) - parapet);
  const fh = usable / (floors - 1 + 1.15);
  const bands = [];
  let cur = vBottom;
  for (let i = 0; i < floors; i++) {
    const hgt = fh * (i === 0 ? 1.15 : 1.0);
    bands.push([cur, cur + hgt]);
    cur += hgt;
  }
  return bands;
}

/** Values of `V` under each component id (finite only), for the components in `items`. */
export function valuesByComponent(cc, V, items) {
  const want = new Map(items.map((it) => [it.id, []]));
  for (let i = 0; i < cc.length; i++) {
    const id = cc[i];
    if (id > 0) { const arr = want.get(id); if (arr && Number.isFinite(V[i])) arr.push(V[i]); }
  }
  return want;
}

export function countFloorsFromWindows(winVals, gap = 1.6) {
  const cents = [];
  for (const vals of winVals.values()) if (vals.length > 10) cents.push(np.median(Float64Array.from(vals)));
  if (cents.length < 2) return null;
  cents.sort((a, b) => a - b);
  let groups = 1;
  for (let i = 1; i < cents.length; i++) if (cents[i] - cents[i - 1] > gap) groups++;
  return groups;
}

/** Metric scale, floors and height bands. Without MoGe geometry (this code never has it) the coordinates come from a
 *  storey-height prior and are then corrected by door height and storey count, as in the Python fallback path. */
export function measure({ labels, building, h, w, doors, windows, factsFloors = null, userWidth = null, userFloors = null }) {
  const n = h * w;
  const rows = np.rowsAny(building, h, w);
  const bhPx = rows.length ? rows[rows.length - 1] - rows[0] : h;
  const fl = userFloors || factsFloors || 3;
  const mpp = (fl * 3.1 + 0.9) / Math.max(bhPx, 1);
  const uv = fallbackUv(building, h, w, mpp);
  const sources = [['storey_prior', 1.0, 0.5]];
  let U = uv.u, V = uv.v;
  let bmask = new Uint8Array(n);
  let nb = 0;
  for (let i = 0; i < n; i++) if (building[i] && Number.isFinite(U[i]) && Number.isFinite(V[i])) { bmask[i] = 1; nb++; }
  if (nb < 50) bmask = building;
  const anyB = np.count(bmask) > 0;
  const [uLo, uHi] = anyB ? np.percentile(U, [2, 98], bmask) : [0, 1];
  const [vLo, vHi] = anyB ? np.percentile(V, [2, 99], bmask) : [0, 1];
  const widthRaw = uHi - uLo, heightRaw = vHi - vLo;

  const doorH = [];
  const doorVals = valuesByComponent(doors.cc, V, doors.items);
  for (const vals of doorVals.values()) {
    if (vals.length > 20) {
      const arr = Float64Array.from(vals);
      const hh = np.percentile(arr, 95) - np.percentile(arr, 5);
      if (hh > 1.0 && hh < 4.5) doorH.push(hh);
    }
  }
  if (doorH.length) sources.push(['door_height', 2.1 / np.median(Float64Array.from(doorH)), 1.0]);
  const winVals = valuesByComponent(windows.cc, V, windows.items);
  const floorsDetected = factsFloors || countFloorsFromWindows(winVals);
  if (floorsDetected && floorsDetected >= 2 && heightRaw > 0) {
    const storey = (heightRaw - 0.9) / (floorsDetected - 1 + 1.15);
    if (storey > 1.5 && storey < 6.0) sources.push(['storey_height', 3.0 / storey, 0.8]);
  }
  if (userWidth && widthRaw > 0) sources.push(['user_width', Number(userWidth) / widthRaw, 5.0]);

  const s = weightedMedian(sources.map((x) => x[1]), sources.map((x) => x[2]));
  const core = sources.filter((x) => x[0] !== 'user_width').map((x) => x[1]);
  const spread = core.length > 1 && s > 0 ? (Math.max(...core) - Math.min(...core)) / s : (userWidth ? 0.0 : 0.3);
  const confident = !!userWidth || (core.length > 1 && spread <= 0.15);
  for (let i = 0; i < n; i++) { U[i] *= s; V[i] *= s; }
  const area = pixelAreaMap(U, V, h, w);
  const widthM = widthRaw * s, heightM = heightRaw * s;
  const floors = Math.trunc(userFloors || floorsDetected || Math.max(1, pyRound((heightM - 0.9) / 3.1)));
  const vBottom = vLo * s, vTop = vHi * s;
  return {
    u: U, v: V, area, scale: s, spread, confident,
    sources: sources.map(([name, v, wgt]) => ({ name, scale: pyRound(v, 3), weight: wgt })),
    width_m: pyRound(widthM, 2), height_m: pyRound(heightM, 2),
    floors, floors_confidence: factsFloors ? 0.8 : (floorsDetected ? 0.6 : 0.3),
    v_bottom: vBottom, v_top: vTop, bands: floorBands(vBottom, vTop, floors), planes: [],
  };
}

// ---------------------------------------------------------------- zones
export function buildZones(labels, building, U, V, bands, h, w) {
  const n = h * w;
  const wall = new Uint8Array(n);
  for (let i = 0; i < n; i++) wall[i] = labels[i] === WALL && building[i] ? 1 : 0;
  const cols = np.colsAny(building, h, w);
  const bw = cols.length ? cols[cols.length - 1] - cols[0] + 1 : w;
  const finiteV = np.finiteMask(V);
  const zones = {};
  for (const z of ZONE_ORDER) zones[z] = new Uint8Array(n);
  const doors = np.eqLabel(labels, DOOR);
  if (np.count(doors)) {
    const k = Math.max(5, Math.trunc(bw * 0.06));
    const near = cv.morph(doors, h, w, 'dilate', k);
    for (let i = 0; i < n; i++) zones.entrance[i] = wall[i] && near[i] ? 1 : 0;
  }
  for (let i = 0; i < n; i++) zones.columns[i] = labels[i] === COLUMN && building[i] ? 1 : 0;
  const rail = np.eqLabel(labels, RAILING);
  if (np.count(rail)) {
    const k = Math.max(3, Math.trunc(bw * 0.02));
    const near = cv.morph(rail, h, w, 'dilate', k);
    for (let i = 0; i < n; i++) zones.balcony[i] = wall[i] && near[i] ? 1 : 0;
  }
  if (np.count(finiteV) && bands.length) {
    // NumPy 2 compares a float32 array with a Python float after converting the scalar to float32.
    const parapetFrom = f32((bands[bands.length - 1][1] + 0.9) - 0.9), groundTo = f32(bands[0][1]);
    for (let i = 0; i < n; i++) {
      zones.parapet[i] = wall[i] && finiteV[i] && V[i] > parapetFrom ? 1 : 0;
      zones.ground[i] = wall[i] && finiteV[i] && V[i] <= groundTo ? 1 : 0;
    }
  } else {
    const rows = np.rowsAny(building, h, w);
    if (rows.length) {
      const r0 = rows[0], r1 = rows[rows.length - 1];
      for (let y = 0; y < h; y++) {
        const par = y < r0 + 0.06 * (r1 - r0), gnd = y > r1 - 0.22 * (r1 - r0);
        for (let x = 0; x < w; x++) { const i = y * w + x; zones.parapet[i] = wall[i] && par ? 1 : 0; zones.ground[i] = wall[i] && gnd ? 1 : 0; }
      }
    }
  }
  zones.upper.set(wall);
  const taken = new Uint8Array(n);
  for (const z of ZONE_ORDER) {
    const m = zones[z];
    for (let i = 0; i < n; i++) { m[i] = m[i] && !taken[i] ? 1 : 0; if (m[i]) taken[i] = 1; }
  }
  return zones;
}

export function floorMasks(building, V, bands) {
  const n = building.length;
  return bands.map(([a, b], i) => {
    const lo = f32(i === 0 ? -1e9 : a), hi = f32(i === bands.length - 1 ? 1e9 : b);
    const m = new Uint8Array(n);
    for (let p = 0; p < n; p++) m[p] = building[p] && Number.isFinite(V[p]) && V[p] >= lo && V[p] < hi ? 1 : 0;
    return m;
  });
}

/** The building the photo is about (see the Python docstring: height read column by column, seeded near the centre). */
export function mainBuildingMask(building, h, w) {
  const cols = np.colSums(building, h, w);
  if (np.maxOf(cols) <= 0) return building.slice();
  const k = Math.max(3, Math.trunc(w * 0.02) | 1);
  const sm = np.boxSame(cols, k);
  const smMax = np.maxOf(sm);
  const score = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const centre = 1.0 - (0.9 * Math.abs(x - (w - 1) / 2.0)) / (w / 2.0);
    score[x] = sm[x] >= 0.3 * smMax ? sm[x] * centre : -1;
  }
  const c = np.argmaxFirst(score);
  const loT = 0.5 * sm[c], hiT = 1.6 * sm[c];
  let lo = c, hi = c;
  while (lo > 0 && loT <= sm[lo - 1] && sm[lo - 1] <= hiT) lo--;
  while (hi < w - 1 && loT <= sm[hi + 1] && sm[hi + 1] <= hiT) hi++;
  const main = new Uint8Array(h * w);
  let kept = 0, total = 0;
  for (let y = 0; y < h; y++) for (let x = lo; x <= hi; x++) { const i = y * w + x; if (building[i]) { main[i] = 1; kept++; } }
  total = np.count(building);
  return kept >= 0.25 * total ? main : building.slice();
}

/** Re-join the height field across wall planes (see the Python docstring). Returns a new Float32Array or V itself. */
export function levelHeights(V, main, h, w, jump = 0.5, k = 3) {
  const n = h * w;
  const fin = new Uint8Array(n);
  let nFin = 0;
  const Vf = new Float32Array(n);
  for (let i = 0; i < n; i++) if (main[i] && Number.isFinite(V[i])) { fin[i] = 1; Vf[i] = V[i]; nFin++; }
  if (nFin < 200) return V;
  const cut = new Uint8Array(n);
  let anyCut = false;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (x + 1 < w && fin[i] && fin[i + 1] && Math.abs(f32(Vf[i + 1] - Vf[i])) > jump) { cut[i] = 1; cut[i + 1] = 1; anyCut = true; }
      if (y + 1 < h && fin[i] && fin[i + w] && Math.abs(f32(Vf[i + w] - Vf[i])) > jump) { cut[i] = 1; cut[i + w] = 1; anyCut = true; }
    }
  }
  if (!anyCut) return V;
  const piece = new Uint8Array(n);
  for (let i = 0; i < n; i++) piece[i] = fin[i] && !cut[i] ? 1 : 0;
  const r = cv.components(piece, h, w, 4);
  const nn = r.n, cc = r.labels;
  if (nn <= 2) return V;
  const sizes = new Float64Array(nn);
  for (let i = 0; i < n; i++) sizes[cc[i]]++;
  sizes[0] = 0;
  const big = new Uint8Array(nn);
  const bigMin = Math.max(50, 0.004 * nFin);
  for (let i = 0; i < nn; i++) big[i] = sizes[i] >= bigMin ? 1 : 0;
  // typical height change per pixel going down a row, inside one piece
  const gys = [];
  for (let y = 0; y + 1 < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (cc[i + w] === cc[i] && cc[i + w] > 0) gys.push(f32(Vf[i + w] - Vf[i]));
  }
  const gy = gys.length ? np.median(Float64Array.from(gys)) : 0.0;
  // pairwise offsets between neighbouring pieces, keyed a*nn+b (diff = V_a - V_b: add it to b to agree with a)
  const acc = new Map();
  const push = (a, b, d) => {
    for (const [p, q, dd] of [[a, b, d], [b, a, -d]]) {
      const key = p * nn + q;
      let arr = acc.get(key);
      if (!arr) acc.set(key, (arr = []));
      arr.push(dd);
    }
  };
  for (let s = 1; s <= k; s++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const a = cc[i];
      if (a <= 0) continue;
      if (x + s < w) { const b = cc[i + s]; if (b > 0 && b !== a) push(a, b, f32(Vf[i] - Vf[i + s])); }
      if (y + s < h) { const b = cc[i + s * w]; if (b > 0 && b !== a) push(a, b, f32(f32(Vf[i] + f32(s * gy)) - Vf[i + s * w])); }
    }
  }
  if (!acc.size) return V;
  const edges = new Map();
  for (const [key, diffs] of acc) {
    const a = Math.floor(key / nn), b = key % nn;
    if (big[a] && big[b] && diffs.length >= 8) {
      if (!edges.has(a)) edges.set(a, []);
      edges.get(a).push([b, np.median(Float64Array.from(diffs)), diffs.length]);
    }
  }
  let root = 0;
  for (let i = 1; i < nn; i++) if (sizes[i] > sizes[root]) root = i;
  const off = new Map([[root, 0.0]]);
  const frontier = [root];
  while (frontier.length) { // widest shared border first
    let best = null;
    for (const a of frontier) {
      for (const [b, d, c] of edges.get(a) || []) {
        if (off.has(b)) continue;
        if (!best || c > best[0] || (c === best[0] && (a > best[1] || (a === best[1] && b > best[2])))) best = [c, a, b, d];
      }
    }
    if (!best) break;
    const [, a, b, d] = best;
    off.set(b, off.get(a) + d);
    frontier.push(b);
  }
  const shift = new Float32Array(nn);
  for (const [id, o] of off) shift[id] = o;
  const known = new Uint8Array(n);
  let anyKnown = false;
  for (let i = 0; i < n; i++) if (off.has(cc[i]) && cc[i] > 0) { known[i] = 1; anyKnown = true; }
  if (!anyKnown) return V;
  // pieces that could not be joined take the shift of the nearest joined piece
  const unknown = new Uint8Array(n);
  for (let i = 0; i < n; i++) unknown[i] = known[i] ? 0 : 1;
  const dl = cv.distanceLabels(unknown, h, w);
  let maxLab = 0;
  for (let i = 0; i < n; i++) if (dl.labels[i] > maxLab) maxLab = dl.labels[i];
  const lut = new Float32Array(maxLab + 1);
  for (let i = 0; i < n; i++) if (known[i]) lut[dl.labels[i]] = shift[cc[i]];
  const out = Float32Array.from(V);
  for (let i = 0; i < n; i++) if (fin[i]) out[i] += lut[dl.labels[i]];
  return out;
}

export function buildingWidth(U, main) {
  const fin = main.map((m, i) => (m && Number.isFinite(U[i]) ? 1 : 0));
  if (np.count(fin) < 200) return null;
  const [lo, hi] = np.percentile(U, [2, 98], fin);
  return hi - lo > 1.0 ? pyRound(hi - lo, 2) : null;
}

/** [v_bottom, v_top] of the main building in metres (see the Python docstring), or null. */
export function buildingLevels(main, V, h, w) {
  const fin = new Uint8Array(h * w);
  for (let i = 0; i < fin.length; i++) fin[i] = main[i] && Number.isFinite(V[i]) ? 1 : 0;
  if (np.count(fin) < 200) return null;
  const lows = [];
  for (let x = 0; x < w; x++) {
    for (let y = h - 1; y >= 0; y--) if (fin[y * w + x]) { lows.push(V[y * w + x]); break; }
  }
  const vb = np.median(Float64Array.from(lows));
  const vmax = np.percentile(V, 99.5, fin);
  if (vmax - vb < 1.5) return null;
  const step = 0.25;
  const nEdges = Math.floor((vmax + step - vb) / step - 1e-9) + 1; // np.arange(vb, vmax + step, step)
  const edges = Array.from({ length: nEdges }, (_, i) => vb + i * step);
  const span = new Float32Array(edges.length);
  const last = new Int32Array(edges.length).fill(-1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      if (!fin[i]) continue;
      const bi = Math.floor((V[i] - vb) / step);
      if (bi >= 0 && bi < edges.length && last[bi] !== x) { last[bi] = x; span[bi]++; }
    }
  }
  const refN = Math.max(1, Math.floor((2 * span.length) / 3));
  const ref = np.median(span.subarray(0, refN));
  let okMax = -1;
  if (ref > 0) for (let i = 0; i < span.length; i++) if (span[i] >= 0.6 * ref) okMax = i;
  const vt = okMax >= 0 ? edges[okMax] + step : vmax;
  return [vb, Math.max(vt, vb + 1.5)];
}

/** Zone / window / door overlay as RGBA (the page draws it over the photo). */
export function outlineRgba(zones, labels, h, w) {
  const n = h * w;
  const rgba = new Uint8Array(n * 4);
  for (const [z, m] of Object.entries(zones)) {
    const col = ZONE_COLOURS[z];
    for (let i = 0; i < n; i++) if (m[i]) { rgba[4 * i] = col[0]; rgba[4 * i + 1] = col[1]; rgba[4 * i + 2] = col[2]; rgba[4 * i + 3] = 70; }
  }
  for (const [lab, col] of [[WINDOW, [245, 179, 87]], [DOOR, [255, 255, 255]]]) {
    const m = np.eqLabel(labels, lab);
    if (!np.count(m)) continue;
    const edge = cv.morph(m, h, w, 'gradient', 3);
    for (let i = 0; i < n; i++) if (edge[i]) { rgba[4 * i] = col[0]; rgba[4 * i + 1] = col[1]; rgba[4 * i + 2] = col[2]; rgba[4 * i + 3] = 230; }
  }
  return rgba;
}

/** Stage 1 on this machine: heuristics only. `facts` are the Gemini scene facts (already computed by the caller). */
export function readPhoto(img, facts = null) {
  const { data, w, h } = img;
  const n = w * h;
  facts = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};
  const used = {};
  const labels = heuristicSemantic(img);
  used.labels = 'heuristic';
  const building = buildingRegion(labels, h, w);
  for (let i = 0; i < n; i++) if (labels[i] === OTHER && building[i]) labels[i] = WALL;
  const winMask = new Uint8Array(n), doorMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) { if (building[i]) { winMask[i] = labels[i] === WINDOW ? 1 : 0; doorMask[i] = labels[i] === DOOR ? 1 : 0; } }
  const windows = componentList(winMask, h, w, Math.trunc(h * w * 0.0002));
  const doors = componentList(doorMask, h, w, Math.trunc(h * w * 0.0005));
  used.geometry = 'fallback';
  used.depth_check = 'none';
  const gray = new Float32Array(n);
  const g8 = cv.cvtColor(data, h, w, 'gray');
  for (let i = 0; i < n; i++) gray[i] = g8[i] / 255;
  const wallMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) wallMask[i] = labels[i] === WALL && building[i] ? 1 : 0;
  let shading = wallLight(gray, wallMask, h, w);
  used.light = 'blur';
  const med = np.count(wallMask) ? np.median(shading, wallMask) : (np.median(shading) || 1.0);
  const md = Math.max(med, 1e-3);
  for (let i = 0; i < n; i++) shading[i] = Math.min(1.8, Math.max(0.25, shading[i] / md));
  used.facts = Object.keys(facts).length ? 'gemini' : 'none';
  const ff = Number(facts.floors);
  const factsFloors = Number.isFinite(ff) && ff >= 1 && ff <= 200 ? Math.trunc(ff) : null;
  const m = measure({ labels, building, h, w, doors, windows, factsFloors });
  const zones = buildZones(labels, building, m.u, m.v, m.bands, h, w);

  const issues = Array.isArray(facts.issues) ? [...facts.issues] : [];
  const bCount = np.count(building);
  if (bCount / n < 0.12) issues.push({ code: 'small_building', text: 'The building fills little of the photo. Step closer or crop for sharper detail.' });
  if (bCount) {
    let trees = 0;
    for (let i = 0; i < n; i++) if (building[i] && labels[i] === TREE) trees++;
    if (trees / bCount > 0.2) issues.push({ code: 'obstructed', text: 'Trees hide part of the front. We design only what is visible.' });
  }
  const zoneArea = {};
  for (const [z, mk] of Object.entries(zones)) zoneArea[z] = pyRound(np.sum(m.area, mk), 1);
  const glazing = new Uint8Array(n);
  for (let i = 0; i < n; i++) glazing[i] = labels[i] === WINDOW && building[i] ? 1 : 0;
  const arrays = { labels, building, u: m.u, v: m.v, area: m.area, shading };
  const summary = {
    size: [w, h], used, facts, windows: windows.items.length, doors: doors.items.length,
    floors: m.floors, floors_confidence: m.floors_confidence, width_m: m.width_m, height_m: m.height_m, scale: m.scale,
    scale_spread: m.spread, scale_confident: m.confident, scale_sources: m.sources,
    v_bottom: m.v_bottom, v_top: m.v_top, bands: m.bands, planes: m.planes,
    zone_area_m2: zoneArea, glazing_area_m2: pyRound(np.sum(m.area, glazing), 1), issues,
    is_exterior: facts.is_building_exterior ?? true, models: {},
  };
  return { arrays, summary, zones };
}
