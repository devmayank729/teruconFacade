// Compositor: paints the planned materials onto the photo at true scale (the labelled layout draft, and the
// per-element areas the estimate sums). Port of the Python compose / material_field / glass_field / edit_region.
import * as cv from './cv.js';
import * as np from './np.js';
import { catalogueProducts, catalogueSystem, SYSTEM_INFO } from '../catalogue.js';
import { rgbToLab } from '../colour.js';
import { hexToRgb, pyMod, pyRound, stableHash } from '../util.js';
import { CAR, COLUMN, DOOR, PERSON, RAILING, SIGN, SKY, WALL, WINDOW, floorMasks } from './perception.js';
import { SLOT_ZONES } from '../design.js';

const f32 = Math.fround;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** 1 where a is true for *any* of the label values. */
const anyLabel = (labels, set) => {
  const out = new Uint8Array(labels.length);
  for (let i = 0; i < labels.length; i++) if (set.includes(labels[i])) out[i] = 1;
  return out;
};

export function maskBbox1000(mask, h, w) {
  let y0 = h, y1 = -1, x0 = w, x1 = -1;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[o + x]) { if (y < y0) y0 = y; if (y > y1) y1 = y; if (x < x0) x0 = x; if (x > x1) x1 = x; }
    }
  }
  if (x1 < 0) return null;
  return [Math.trunc(y0 * 1000 / h), Math.trunc(x0 * 1000 / w), Math.trunc((y1 + 1) * 1000 / h), Math.trunc((x1 + 1) * 1000 / w)];
}

// ---------------------------------------------------------------- procedural materials
function hash2(i, j, seed = 0) {
  const x = Math.sin(i * 12.9898 + j * 78.233 + seed * 37.719) * 43758.5453;
  return x - Math.floor(x);
}

/** Anti-aliased coverage (0..1) of lines of `width` metres every `period` metres. */
function lines(x, period, width, mpp) {
  const d = Math.abs(pyMod(x + period / 2, period) - period / 2);
  const edge = Math.max(mpp * 0.5, 1e-4);
  let cov = Math.min(1, Math.max(0, (width / 2 + edge - d) / (2 * edge)));
  if (width < mpp) cov *= width / mpp;
  return cov;
}

export function moduleOf(prod, sysd, layout) {
  let [mw, mh] = (sysd.module_m || [1.2, 2.4]).map(Number);
  const kind = prod.kind || (SYSTEM_INFO[prod.system] || SYSTEM_INFO.acp)[4];
  if (['solid', 'wood', 'stone', 'grc'].includes(kind)) {
    const lo = Math.min(mw, mh), hi = Math.max(mw, mh);
    [mw, mh] = layout.direction === 'horizontal' ? [hi, lo] : [lo, hi];
  }
  return [mw, mh, kind];
}

/** Colour (RGB float, n*3) of a catalogue product laid at true scale on plane coordinates u, v (metres). */
export function materialField(prod, sysd, u, v, layout, mpp, seed = 0) {
  const n = u.length;
  const base = hexToRgb(prod.hex);
  const [mw, mh, kind] = moduleOf(prod, sysd, layout);
  const joint = Math.max(Number(layout.joint_mm || sysd.joint_mm || 8), 2.0) / 1000.0;
  const fin = prod.finish ?? 'solid';
  const vertical = layout.direction === 'vertical';
  const out = new Float32Array(n * 3);
  const jcol = 0.42;
  for (let k = 0; k < n; k++) {
    const uu = u[k], vv = v[k];
    let f = 1.0;
    if (['solid', 'wood', 'grc'].includes(kind)) {
      const iu = Math.floor(uu / mw), iv = Math.floor(vv / mh);
      f *= 1 + (hash2(iu, iv, seed) - 0.5) * 0.03;
      if (kind === 'wood') {
        const along = vertical ? vv : uu, across = vertical ? uu : vv;
        f *= 1 + 0.06 * Math.sin(across * 2 * Math.PI * 9 + 2.5 * Math.sin(along * 1.7 + iu)) * (0.6 + 0.4 * hash2(iu, iv, seed + 1));
      }
      if (fin === 'metallic') f *= 1 + 0.05 * Math.sin(vv * 0.8 + uu * 0.25);
      if (fin === 'textured') f *= 1 + (hash2(Math.floor(uu / 0.004), Math.floor(vv / 0.004), seed) - 0.5) * 0.06;
      if (kind === 'grc' && fin === 'jaali') {
        const pu = pyMod(uu, 0.3) / 0.3 - 0.5, pv = pyMod(vv, 0.3) / 0.3 - 0.5;
        if (Math.abs(pu) + Math.abs(pv) < 0.22) f = 0.35;
      }
      const line = Math.max(lines(uu, mw, joint, mpp), lines(vv, mh, joint, mpp));
      f = f * (1 - line) + jcol * line;
    } else if (kind === 'stone') {
      const iv = Math.floor(vv / mh);
      const us = uu + 0.5 * mw * pyMod(iv, 2);
      const iu = Math.floor(us / mw);
      f *= 1 + (hash2(iu, iv, seed) - 0.5) * 0.14;
      f *= 1 + (hash2(Math.floor(uu / 0.01), Math.floor(vv / 0.01), seed + 3) - 0.5) * 0.08;
      if (fin === 'stacked') f *= 1 + 0.12 * (hash2(Math.floor(uu / 0.3), Math.floor(vv / 0.08), seed + 5) - 0.5);
      const line = Math.max(lines(us, mw, joint, mpp), lines(vv, mh, joint, mpp));
      f = f * (1 - line) + 0.75 * line;
    } else if (['fins', 'battens', 'baguette'].includes(kind)) {
      const period = { fins: 0.30, battens: 0.15, baguette: 0.12 }[kind];
      const face = { fins: 0.35, battens: 0.75, baguette: 0.6 }[kind];
      const x = vertical ? uu : vv;
      const t = pyMod(x, period) / period;
      if (period / Math.max(mpp, 1e-4) < 3) f *= face + (1 - face) * 0.45;
      else f = t < face ? 0.88 + 0.12 * Math.sin(Math.PI * Math.min(1, Math.max(0, t / face))) : 0.45;
      if (kind === 'battens' || prod.finish === 'wood') {
        const along = vertical ? vv : uu;
        f *= 1 + 0.05 * Math.sin(along * 2 * Math.PI * 3 + 3 * hash2(Math.floor(x / period), 0, seed));
      }
    } else if (kind === 'perforated') {
      const sp = 0.04;
      if (sp / Math.max(mpp, 1e-4) < 3) f *= 1 - 0.28 * 0.6;
      else {
        const du = pyMod(uu, sp) - sp / 2, dv = pyMod(vv, sp) - sp / 2;
        f = du * du + dv * dv < 0.012 ** 2 ? 0.35 : 1.0;
      }
      const line = Math.max(lines(uu, mw, 0.006, mpp), lines(vv, mh, 0.006, mpp));
      f = f * (1 - line) + jcol * line;
    }
    out[3 * k] = base[0] * f; out[3 * k + 1] = base[1] * f; out[3 * k + 2] = base[2] * f;
  }
  return out;
}

export const GLASS_GRID = {
  curtain: [1.2, 3.0, 0.065, 0.065], 'semi-structural': [1.2, 3.0, 0.05, 0.02],
  structural: [1.5, 3.0, 0.02, 0.02], spider: [1.5, 2.0, 0.015, 0.015],
};

/** Glass colour per pixel (n*3 floats) and a boolean per pixel for "on a glazing bar". */
export function glassField(gprod, appearance, system, u, v, yn, mpp) {
  const n = u.length;
  const base = hexToRgb(gprod.hex);
  const interior = [40, 46, 52], sky = [205, 218, 228];
  const [mw, mh, vm, hm] = GLASS_GRID[system] || GLASS_GRID['semi-structural'];
  const frame = system !== 'structural' ? [58, 61, 64] : [25, 25, 27];
  const col = new Float32Array(n * 3);
  const gridMask = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const refl = 1 - 0.6 * Math.min(1, Math.max(0, yn[k]));
    const c = [0, 0, 0];
    for (let ch = 0; ch < 3; ch++) {
      if (appearance === 'reflective') c[ch] = 0.35 * base[ch] + 0.65 * sky[ch] * (0.55 + 0.45 * refl);
      else if (appearance === 'frosted') c[ch] = 0.6 * [232, 236, 238][ch] + 0.4 * base[ch];
      else if (appearance === 'clear') c[ch] = 0.45 * base[ch] + 0.55 * interior[ch] + 0.22 * sky[ch] * refl;
      else c[ch] = 0.7 * base[ch] + 0.3 * interior[ch] + 0.16 * sky[ch] * refl;
    }
    let grid = Math.max(lines(u[k], mw, vm, mpp), lines(v[k], mh, hm, mpp));
    let rgb = c.map((x, ch) => x * (1 - grid) + frame[ch] * grid);
    if (system === 'spider' && mpp < 0.03) {
      const du = Math.abs(pyMod(u[k] + mw / 2, mw) - mw / 2), dv = Math.abs(pyMod(v[k] + mh / 2, mh) - mh / 2);
      if (du * du + dv * dv < 0.045 ** 2) { rgb = [170, 172, 175]; grid = Math.max(grid, 1); }
    }
    col[3 * k] = rgb[0]; col[3 * k + 1] = rgb[1]; col[3 * k + 2] = rgb[2];
    gridMask[k] = grid > 0.35 ? 1 : 0;
  }
  return [col, gridMask];
}

// ---------------------------------------------------------------- regions
export const ACCENT_MIN_SHARE = 0.18;

/** Where a "Subtle accent upgrade" goes (see the Python docstring). */
export function accentMask(labels, building, zones, V, bands, h, w) {
  const n = h * w;
  const wall = new Uint8Array(n);
  for (let i = 0; i < n; i++) wall[i] = labels[i] === WALL && building[i] ? 1 : 0;
  const acc = new Uint8Array(n);
  for (const z of ['parapet', 'entrance', 'columns', 'balcony']) {
    const m = zones[z];
    if (m) for (let i = 0; i < n; i++) if (m[i]) acc[i] = 1;
  }
  const total = np.count(wall);
  let accWall = 0;
  for (let i = 0; i < n; i++) if (acc[i] && wall[i]) accWall++;
  if (!total || accWall >= ACCENT_MIN_SHARE * total) return acc;
  // extents of the main facade from where its wall pixels actually are
  const ys = [], xs = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (wall[y * w + x]) { ys.push(y); xs.push(x); }
  const [r0, r1] = np.percentile(Float64Array.from(ys), [6, 99.5]);
  const [c0, c1] = np.percentile(Float64Array.from(xs), [2, 98]);
  const bh = Math.max(1.0, r1 - r0), bw = Math.max(1.0, c1 - c0);
  const ln = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) if (y < r0 + 0.07 * bh || x < c0 + 0.05 * bw || x > c1 - 0.05 * bw) ln[y * w + x] = 1;
  }
  let finWall = 0;
  for (let i = 0; i < n; i++) if (Number.isFinite(V[i]) && wall[i]) finWall++;
  if (bands.length > 1 && finWall / n > 0.5 * (total / n)) {
    for (const [a] of bands.slice(1)) {
      const lo = f32(a);
      for (let i = 0; i < n; i++) if (Number.isFinite(V[i]) && Math.abs(f32(V[i] - lo)) < 0.25) ln[i] = 1;
    }
  } else {
    const k = Math.max(2, bands.length || 4);
    for (let i = 1; i < k; i++) {
      const yc = r1 - (i * bh) / k;
      for (let y = 0; y < h; y++) if (Math.abs(y - yc) < 0.018 * bh) for (let x = 0; x < w; x++) ln[y * w + x] = 1;
    }
  }
  for (let i = 0; i < n; i++) if (wall[i] && ln[i]) acc[i] = 1;
  return acc;
}

function floorIndex(fl, n) {
  // the frontend numbers floors from 0 (0 = ground, shown as "G")
  if (typeof fl === 'number' || /^\d+$/.test(String(fl))) return Math.trunc(Number(fl));
  return ['ground', 'g'].includes(String(fl).toLowerCase()) ? 0 : n - 1;
}

export function floorIndices(floors, n) {
  const out = [];
  for (const fl of floors) {
    const i = floorIndex(fl, n);
    if (Number.isFinite(i) && i >= 0 && i < n && !out.includes(i)) out.push(i);
  }
  return out.sort((a, b) => a - b);
}

export function editRegion(brief, labels, building, zones, V, bands, userMask, mpp, h, w) {
  const n = h * w;
  const scope = isObj(brief.scope) ? brief.scope : {};
  const mode = scope.mode || 'all';
  const wall = new Uint8Array(n);
  for (let i = 0; i < n; i++) wall[i] = labels[i] === WALL && building[i] ? 1 : 0;
  let region = new Uint8Array(n);
  if (mode === 'floors' && Array.isArray(scope.floors) && scope.floors.length) {
    const fm = floorMasks(building, V, bands);
    for (const i of floorIndices(scope.floors, fm.length)) for (let p = 0; p < n; p++) if (fm[i][p]) region[p] = 1;
  } else if (mode === 'zones' && Array.isArray(scope.zones) && scope.zones.length) {
    for (const z of scope.zones) if (zones[z]) for (let p = 0; p < n; p++) if (zones[z][p]) region[p] = 1;
  } else region = Uint8Array.from(building);
  if (userMask) {
    const um = userMask; // already at (h, w)
    if (mode !== 'all') { for (let i = 0; i < n; i++) region[i] = region[i] && um[i] ? 1 : 0; } else region = Uint8Array.from(um);
    for (let i = 0; i < n; i++) region[i] = region[i] && building[i] ? 1 : 0;
  }
  if ((brief.makeover || 'replace') === 'accent') {
    const am = accentMask(labels, building, zones, V, bands, h, w);
    for (let i = 0; i < n; i++) region[i] = region[i] && am[i] ? 1 : 0;
  }
  const ew = brief.existing_windows || 'keep';
  const protect = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    protect[i] = (l === DOOR || l === RAILING || l === SIGN || l === WINDOW) ? 1 : 0;
    if (ew === 'replace' && l === WINDOW) protect[i] = 0;
  }
  const edit = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    edit[i] = region[i] && (wall[i] || (l === WINDOW && ew === 'replace') || l === COLUMN) && !protect[i] ? 1 : 0;
  }
  let frames = new Uint8Array(n);
  if (ew === 'frame') {
    const k = Math.max(2, pyRound(0.08 / Math.max(mpp, 1e-3)));
    const win = np.eqLabel(labels, WINDOW);
    const dil = cv.morph(win, h, w, 'dilate', 2 * k + 1);
    for (let i = 0; i < n; i++) frames[i] = dil[i] && !win[i] && region[i] && building[i] ? 1 : 0;
    for (let i = 0; i < n; i++) if (frames[i]) edit[i] = 1;
  }
  let cleanup = new Uint8Array(n);
  const rem = (Array.isArray(brief.remove) ? brief.remove : []).map((x) => String(x).toLowerCase());
  if (rem.some((r) => r.includes('vehicle') || r.includes('car'))) for (let i = 0; i < n; i++) if (labels[i] === CAR) cleanup[i] = 1;
  if (rem.some((r) => r.includes('people') || r.includes('person'))) for (let i = 0; i < n; i++) if (labels[i] === PERSON) cleanup[i] = 1;
  if (rem.some((r) => r.includes('wire'))) {
    let minY = h, minX = w, maxX = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (building[y * w + x]) { if (y < minY) minY = y; if (x < minX) minX = x; if (x > maxX) maxX = x; }
    if (maxX >= 0) {
      const x0 = Math.max(0, minX - Math.trunc(w / 20)), x1 = Math.min(w, maxX + Math.trunc(w / 20));
      const y0 = Math.max(0, minY - Math.trunc(h / 12));
      for (let y = y0; y < Math.min(h, minY + 2); y++) for (let x = x0; x < x1; x++) if (labels[y * w + x] === SKY) cleanup[y * w + x] = 1;
    }
  }
  if (np.count(cleanup)) {
    const dil = cv.morph(cleanup, h, w, 'dilate', 7);
    for (let i = 0; i < n; i++) cleanup[i] = dil[i] && !edit[i] && !protect[i] ? 1 : 0;
  }
  const prot = new Uint8Array(n);
  for (let i = 0; i < n; i++) prot[i] = protect[i] && building[i] ? 1 : 0;
  return { edit, frames, cleanup, protect: prot };
}

function histogram(values, bins) {
  let lo = Infinity, hi = -Infinity;
  for (const x of values) { if (x < lo) lo = x; if (x > hi) hi = x; }
  if (lo === hi) { lo -= 0.5; hi += 0.5; }
  const edges = Array.from({ length: bins + 1 }, (_, i) => lo + ((hi - lo) * i) / bins);
  edges[bins] = hi;
  const hist = new Array(bins).fill(0);
  const norm = bins / (hi - lo);
  for (const x of values) {
    let i = Math.trunc((x - lo) * norm);
    if (i === bins) i--;
    if (x < edges[i]) i--;
    else if (x >= edges[i + 1] && i !== bins - 1) i++;
    hist[i]++;
  }
  return [hist, edges];
}

/** Where the glazing goes for a spec's glass pattern. */
export function glassRegions(spec, zones, labels, building, U, V, bands, edit, h, w) {
  const n = h * w;
  const g = spec.glass;
  const out = new Uint8Array(n);
  if (spec.existing_windows === 'replace') for (let i = 0; i < n; i++) if (labels[i] === WINDOW && edit[i]) out[i] = 1;
  const pat = g.pattern, share = g.share;
  const finite = new Uint8Array(n);
  let nf = 0;
  for (let i = 0; i < n; i++) if (Number.isFinite(U[i]) && Number.isFinite(V[i]) && building[i]) { finite[i] = 1; nf++; }
  if (pat === 'none' || !nf || !bands.length) return out;
  const [uLo, uHi] = np.percentile(U, [3, 97], finite);
  const width = Math.max(uHi - uLo, 1.0);
  const upper = new Uint8Array(n), ground = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    upper[i] = zones.upper && zones.upper[i] && edit[i] ? 1 : 0;
    ground[i] = ((zones.ground && zones.ground[i]) || (zones.entrance && zones.entrance[i])) && edit[i] ? 1 : 0;
  }
  const big = share === 'max';
  if (pat === 'ribbon') {
    for (const [a, b] of bands.slice(1)) {
      const [lo, hi] = big ? [a + 0.6, b - 0.25] : [a + 0.9, a + 2.3];
      const top = Math.min(hi, b - 0.15);
      const ul = uLo + 0.06 * width, uh = uHi - 0.06 * width;
      for (let i = 0; i < n; i++) if (upper[i] && V[i] >= lo && V[i] <= top && U[i] >= ul && U[i] <= uh) out[i] = 1;
    }
  } else if (pat === 'bays') {
    let cols = [];
    const uu = [];
    for (let i = 0; i < n; i++) if (labels[i] === WINDOW && finite[i]) uu.push(U[i]);
    if (uu.length) {
      const [hist, edges] = histogram(uu, Math.max(4, Math.trunc(width / 0.6)));
      const hmax = Math.max(...hist);
      for (let i = 0; i < hist.length; i++) {
        if (hist[i] > 0.3 * hmax && (i === 0 || hist[i] >= hist[i - 1]) && (i === hist.length - 1 || hist[i] >= hist[i + 1])) cols.push(0.5 * (edges[i] + edges[i + 1]));
      }
      cols = cols.slice(0, 6);
    }
    if (!cols.length) cols = [uLo + width / 3, uLo + (2 * width) / 3];
    const half = big ? 0.9 : 0.6;
    for (const c of cols) for (let i = 0; i < n; i++) if (upper[i] && Math.abs(U[i] - c) <= half) out[i] = 1;
  } else if (pat === 'panel') {
    const frac = big ? 0.45 : 0.3;
    const c = (uLo + uHi) / 2;
    for (let i = 0; i < n; i++) if (upper[i] && Math.abs(U[i] - c) <= (frac * width) / 2) out[i] = 1;
  } else if (pat === 'portal') {
    const du = [];
    for (let i = 0; i < n; i++) if (labels[i] === DOOR && Number.isFinite(U[i])) du.push(U[i]);
    const c = du.length ? np.median(Float64Array.from(du)) : (uLo + uHi) / 2;
    const top = bands[0][1] + (bands.length > 1 && big ? bands[1][1] - bands[1][0] : 0);
    const reach = big ? 2.2 : 1.5;
    for (let i = 0; i < n; i++) if ((ground[i] || upper[i]) && Math.abs(U[i] - c) <= reach && V[i] <= top) out[i] = 1;
  }
  for (let i = 0; i < n; i++) if (labels[i] === DOOR) out[i] = 0;
  return out;
}

export function layoutFor(spec, prod) {
  const lay = { ...(spec.layout || {}) };
  const g = (lay.grooves || {})[prod.system];
  if (g) lay.joint_mm = g;
  return lay;
}

const WHERE = { base: 'upper floors', ground: 'ground floor', accent: 'accents (parapet, entrance, columns)' };
export const GLASS_WHERE = {
  ribbon: 'ribbon window bands', bays: 'vertical glazed bays', panel: 'one glazed panel',
  portal: 'double-height glazed entrance', none: 'replaced windows',
};

/** Paint the planned materials onto the photo at true scale. `A` = { labels, building, u, v, area, shading }, all at
 *  (h, w). Returns the draft (RGB uint8), the element table (areas, boxes, target colours) and the edit alpha. */
export function compose(img, A, zones, region, spec, cat, summary) {
  const { data, w, h } = img;
  const n = w * h;
  const { labels, building, area, shading } = A;
  let U = A.u, V = A.v;
  const edit = region.edit;
  const finite = new Uint8Array(n);
  for (let i = 0; i < n; i++) finite[i] = Number.isFinite(U[i]) && Number.isFinite(V[i]) ? 1 : 0;
  const pos = [];
  for (let i = 0; i < n; i++) if (edit[i] && area[i] > 0) pos.push(area[i]);
  const mpp = pos.length ? Math.sqrt(np.median(Float32Array.from(pos))) : 0.01;
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const draft = new Float32Array(n * 3);
  for (let i = 0; i < n * 3; i++) draft[i] = data[i];
  const elements = [];
  const gl = glassRegions(spec, zones, labels, building, U, V, summary.bands || [], edit, h, w);
  // Only glass was picked (spec.keep_walls): no wall is painted, so none is drawn in the draft or counted in the estimate.
  const matEdit = new Uint8Array(n);
  if (!spec.keep_walls) for (let i = 0; i < n; i++) matEdit[i] = edit[i] && !gl[i] && !region.frames[i] ? 1 : 0;
  // non-finite plane coordinates (rare): fill from image coordinates so textures stay continuous
  let needFill = false;
  for (let i = 0; i < n; i++) if (matEdit[i] && !finite[i]) { needFill = true; break; }
  if (needFill) {
    U = Float32Array.from(U); V = Float32Array.from(V);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (!finite[i]) { U[i] = x * mpp; V[i] = (h - y) * mpp; } }
  }
  const slotMasks = { base: new Uint8Array(n), ground: new Uint8Array(n), accent: new Uint8Array(n) };
  for (const z of SLOT_ZONES) {
    const zm = zones[z];
    if (!zm) continue;
    let slot = spec.zones[z];
    if (!spec.slots[slot]) slot = 'base';
    for (let i = 0; i < n; i++) if (zm[i] && matEdit[i]) slotMasks[slot][i] = 1;
  }
  const colSlot = spec.slots[spec.zones.columns] ? spec.zones.columns : 'base';
  for (let i = 0; i < n; i++) {
    if (labels[i] === COLUMN && matEdit[i] && !slotMasks.base[i] && !slotMasks.ground[i] && !slotMasks.accent[i]) slotMasks[colSlot][i] = 1;
  }
  const seed = parseInt(stableHash(spec.slots).slice(0, 6), 16) % 997;
  for (const [slot, m] of Object.entries(slotMasks)) {
    if (!np.count(m)) continue;
    const prod = byid.get(spec.slots[slot]);
    const sysd = catalogueSystem(cat, prod.system);
    const idx = [];
    for (let i = 0; i < n; i++) if (m[i]) idx.push(i);
    const uu = Float32Array.from(idx, (i) => U[i]), vv = Float32Array.from(idx, (i) => V[i]);
    const col = materialField(prod, sysd, uu, vv, layoutFor(spec, prod), mpp, seed);
    idx.forEach((i, k) => {
      const s = shading[i];
      draft[3 * i] = col[3 * k] * s; draft[3 * i + 1] = col[3 * k + 1] * s; draft[3 * i + 2] = col[3 * k + 2] * s;
    });
    elements.push({ id: `${slot}_cladding`, slot, product: prod, system: prod.system, mask: m, kind: 'material', where: WHERE[slot] });
  }
  let grid = new Uint8Array(n);
  if (np.count(gl)) {
    const gp = byid.get(spec.glass.product) || { id: 'GL-GREY', name: 'Grey glass', hex: '#525a5f', system: 'glass' };
    const idx = [];
    for (let i = 0; i < n; i++) if (gl[i]) idx.push(i);
    const yn = Float32Array.from(idx, (i) => Math.floor(i / w) / h);
    const [col, gr] = glassField(gp, spec.glass.appearance, spec.glass.system, Float32Array.from(idx, (i) => U[i]), Float32Array.from(idx, (i) => V[i]), yn, mpp);
    idx.forEach((i, k) => {
      const s = Math.min(1.3, Math.max(0.7, shading[i]));
      draft[3 * i] = col[3 * k] * s; draft[3 * i + 1] = col[3 * k + 1] * s; draft[3 * i + 2] = col[3 * k + 2] * s;
      grid[i] = gr[k];
    });
    elements.push({ id: 'glazing', slot: 'glass', product: gp, system: 'glass', mask: gl, kind: 'glass', where: GLASS_WHERE[spec.glass.pattern] });
  }
  if (np.count(region.frames)) {
    const fp = byid.get(spec.slots.accent || '') || byid.get('ACP-GRAPHITE') || byid.get(spec.slots.base);
    const rgb = hexToRgb(fp.hex);
    for (let i = 0; i < n; i++) if (region.frames[i]) { const s = shading[i]; draft[3 * i] = rgb[0] * s; draft[3 * i + 1] = rgb[1] * s; draft[3 * i + 2] = rgb[2] * s; }
    elements.push({ id: 'window_frames', slot: 'frame', product: fp, system: fp.system, mask: region.frames, kind: 'frame', where: '80 mm frames around existing windows' });
  }
  if (np.count(region.cleanup)) {
    const d8 = new Uint8Array(n * 3);
    for (let i = 0; i < n * 3; i++) d8[i] = Math.min(255, Math.max(0, draft[i]));
    const cm = region.cleanup.map((x) => (x ? 255 : 0));
    const filled = cv.inpaint(d8, cm, h, w, 9);
    for (let i = 0; i < n; i++) if (region.cleanup[i]) { draft[3 * i] = filled[3 * i]; draft[3 * i + 1] = filled[3 * i + 1]; draft[3 * i + 2] = filled[3 * i + 2]; }
    elements.push({ id: 'cleanup', slot: 'cleanup', product: null, system: null, mask: region.cleanup, kind: 'cleanup', where: 'remove clutter' });
  }
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n * 3; i++) out[i] = Math.min(255, Math.max(0, Math.trunc(draft[i])));
  for (const e of elements) {
    e.bbox = maskBbox1000(e.mask, h, w);
    let sel = e.mask;
    if ((e.kind === 'material' || e.kind === 'frame') && np.count(sel) > 50) {
      const er = cv.morph(sel, h, w, 'erode', 5);
      if (np.count(er) > 50) sel = er;
      let r = 0, g = 0, b = 0, c = 0;
      for (let i = 0; i < n; i++) if (sel[i]) { r += out[3 * i]; g += out[3 * i + 1]; b += out[3 * i + 2]; c++; }
      e.target_lab = rgbToLab([r / c, g / c, b / c]);
    }
    e.area_m2 = np.sum(area, e.mask);
  }
  const alpha = new Uint8Array(n);
  const painted = spec.keep_walls ? (i) => gl[i] || region.frames[i] : (i) => edit[i];
  for (let i = 0; i < n; i++) alpha[i] = painted(i) || region.cleanup[i] ? 1 : 0;
  return { draft: out, elements, grid, glass: gl, alpha, mpp };
}
