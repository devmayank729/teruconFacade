// A synthetic facade photo with ground truth, for the offline self-test and as the last-resort backdrop of a reel idea
// when there is neither a photo nor an image model. (NumPy's RNG is replaced by a small seeded generator, so the noise
// differs from the Python one; the geometry is the same.)
import * as cv from './cv.js';
import * as np from './np.js';
import {
  BUILDING_LABELS, DOOR, WALL, WINDOW, buildZones, buildingRegion, componentList, floorBands, heuristicSemantic,
  wallLight,
} from './perception.js';

function rng(seed) {
  let a = (seed + 0x9e3779b9) >>> 0;
  const next = () => { a += 0x6d2b79f5; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, normal: (sd) => sd * Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next()) };
}

export function syntheticFacade(floors = 4, widthM = 14.0, w = 1600, h = 1200, seed = 0, neighbour = false) {
  const r = rng(seed);
  const img = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const yy = y / (h - 1);
    for (let x = 0; x < w; x++) {
      const i = 3 * (y * w + x);
      img[i] = 150 * (1 - yy * 0.4) + 220 * yy * 0.4; img[i + 1] = 185 * (1 - yy * 0.4) + 225 * yy * 0.4; img[i + 2] = 225 * (1 - yy * 0.4) + 230 * yy * 0.4;
    }
  }
  const storey = 3.1;
  const heightM = floors * storey + 0.9;
  const mpp = Math.max(widthM / (w * 0.7), heightM / (h * 0.78));
  const bw = Math.trunc(widthM / mpp), bh = Math.trunc(heightM / mpp);
  const x0 = Math.trunc((w - bw) / 2);
  const y1 = Math.trunc(h * 0.92);
  const y0 = y1 - bh;
  const fill = (ya, yb, xa, xb, rgb, noise = 0) => {
    for (let y = Math.max(0, ya); y < Math.min(h, yb); y++) for (let x = Math.max(0, xa); x < Math.min(w, xb); x++) {
      const i = 3 * (y * w + x), nz = noise ? r.normal(noise) : 0;
      img[i] = rgb[0] + nz; img[i + 1] = rgb[1] + nz; img[i + 2] = rgb[2] + nz;
    }
  };
  fill(y1, h, 0, w, [120, 118, 112], 4);
  fill(y0, y1, x0, x0 + bw, [214, 200, 176], 3);
  for (let f = 0; f < floors; f++) {
    const fy1 = y1 - Math.trunc((f * storey) / mpp);
    const sill = fy1 - Math.trunc(0.9 / mpp), head = fy1 - Math.trunc(2.2 / mpp);
    const n = Math.max(2, Math.trunc(widthM / 3.2));
    for (let i = 0; i < n; i++) {
      const cx = x0 + Math.trunc(((i + 0.5) * bw) / n);
      const ww = Math.trunc(1.3 / mpp);
      if (f === 0 && i === Math.trunc(n / 2)) { fill(fy1 - Math.trunc(2.1 / mpp), fy1, cx - Math.trunc(0.6 / mpp), cx + Math.trunc(0.6 / mpp), [92, 62, 40]); continue; }
      fill(head, sill, cx - (ww >> 1), cx + (ww >> 1), [58, 70, 80]);
      fill(head, sill, cx - 2, cx + 2, [200, 200, 200]);
    }
  }
  fill(y0, y0 + Math.trunc(0.12 / mpp), x0, x0 + bw, [180, 168, 150]);
  for (let y = Math.max(0, y0); y < y1; y++) for (let x = x0; x < Math.min(w, x0 + bw); x++) {
    const s = 1 - 0.18 * (x / (w - 1)); const i = 3 * (y * w + x);
    img[i] *= s; img[i + 1] *= s; img[i + 2] *= s;
  }
  if (neighbour) { // a lower concrete neighbour on the left, joined to the main building by a 1.8 m boundary wall
    const nx1 = Math.max(8, x0 - Math.trunc(1.5 / mpp));
    const ny0 = y1 - Math.trunc(0.42 * bh);
    fill(ny0, y1, 0, nx1, [168, 166, 160], 3);
    for (let i = 0; i < 2; i++) {
      const wy = ny0 + Math.trunc((0.25 + 0.4 * i) * (y1 - ny0));
      fill(wy, wy + Math.trunc(1.1 / mpp), Math.trunc(nx1 / 3), Math.trunc(nx1 / 3) + Math.trunc(1.0 / mpp), [60, 66, 72]);
    }
    fill(y1 - Math.trunc(1.8 / mpp), y1, nx1, x0, [190, 186, 178]);
    fill(y1 - Math.trunc(1.8 / mpp), y1, x0 + bw, w, [190, 186, 178]);
  }
  const out = new Uint8Array(w * h * 3);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(255, Math.max(0, img[i]));
  return { data: out, w, h, c: 3 };
}

/** An elevation with ground-truth-ish arrays (heuristic labels, exact metric coordinates). No models needed. */
export function syntheticContext(floors = 4, widthM = 14.0, w = 1600, h = 1200) {
  const img = syntheticFacade(floors, widthM, w, h);
  const n = w * h;
  const labels = heuristicSemantic(img);
  const building = buildingRegion(labels, h, w);
  for (let i = 0; i < n; i++) if (labels[i] === 0 && building[i]) labels[i] = WALL;
  const storey = 3.1;
  const heightM = floors * storey + 0.9;
  const mpp = Math.max(widthM / (w * 0.7), heightM / (h * 0.78));
  const y1 = Math.trunc(h * 0.92);
  const U = new Float32Array(n), V = new Float32Array(n), area = new Float32Array(n);
  const ox = Math.trunc((w - Math.trunc(widthM / mpp)) / 2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; U[i] = (x - ox) * mpp; V[i] = (y1 - y) * mpp; area[i] = building[i] ? mpp * mpp : 0; }
  const gray = new Float32Array(n);
  const g8 = cv.cvtColor(img.data, h, w, 'gray');
  for (let i = 0; i < n; i++) gray[i] = g8[i] / 255;
  const wall = new Uint8Array(n);
  for (let i = 0; i < n; i++) wall[i] = labels[i] === WALL && building[i] ? 1 : 0;
  const sh = wallLight(gray, wall, h, w);
  const med = np.count(wall) ? np.median(sh, wall) : 1.0;
  const shading = new Float32Array(n);
  for (let i = 0; i < n; i++) shading[i] = Math.min(1.8, Math.max(0.25, sh[i] / Math.max(med, 1e-3)));
  const bands = floorBands(0.0, heightM, floors);
  const zones = buildZones(labels, building, U, V, bands, h, w);
  const wm = new Uint8Array(n), dm = new Uint8Array(n);
  for (let i = 0; i < n; i++) { wm[i] = labels[i] === WINDOW ? 1 : 0; dm[i] = labels[i] === DOOR ? 1 : 0; }
  const A = { labels, building, u: U, v: V, area, shading };
  const summary = {
    size: [w, h], floors, floors_confidence: 1.0, width_m: widthM, height_m: heightM, bands, scale_confident: true, scale_spread: 0.0,
    v_bottom: 0.0, v_top: heightM, windows: componentList(wm, h, w, 30).items.length, doors: componentList(dm, h, w, 30).items.length,
  };
  return { img, A, summary, zones, userMask: null, h, w };
}

export { BUILDING_LABELS };
