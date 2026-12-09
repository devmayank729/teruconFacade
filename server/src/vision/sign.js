// Signage: the building's name drawn as a real 3D object onto a finished design, after the image model and its checks.
//
// Nothing here asks an image model for letters. The photo reader on Modal measures every facade pixel in metres on its
// wall plane (`u` across, `v` up, the floor bands and the wall light); from those this module fits the wall's exact
// perspective (a homography from metres to pixels) around the chosen spot, places a sign of a real size (letter height
// from the storey height, not a guess in pixels), and renders it as geometry: built-up letters or a fascia board with a
// depth, side returns lit from above, a cast shadow and contact shadow on the wall, the photo's exposure, white balance
// and grain. A design's own surface decides the details: letters go on a board when the wall behind them is busy (glass,
// fins), and the finish is the one of that design's set that reads best against its wall.
//
// Everything is plain data in, plain data out (it runs in the vision worker). Work-size arrays come from the photo's
// npz; the image is any size with the photo's aspect (a design's display copy or its full canvas).
import sharp from 'sharp';
import { canny, houghLinesP, initCv } from './cv.js';
import { LETTERING, lineSvg, shapeLine } from './fonts.js';
import { BUILDING_LABELS, CAR, DOOR, PERSON, SIGN, TREE, WINDOW } from './perception.js';

export const SITE_VERSION = 1;
export const PLACES = ['front', 'top', 'entrance', 'replace'];

// Finishes, as linear-light albedo (no pure white or black: real paint and acrylic never are).
export const FINISHES = {
  white: { label: 'White', face: [0.80, 0.79, 0.76], metal: 0 },
  black: { label: 'Black', face: [0.032, 0.031, 0.030], metal: 0 },
  steel: { label: 'Brushed steel', face: [0.50, 0.51, 0.52], metal: 1, brushed: true },
  gold: { label: 'Gold', face: [0.60, 0.41, 0.15], metal: 1 },
  bronze: { label: 'Bronze', face: [0.17, 0.10, 0.055], metal: 0.6 },
  brand: { label: 'My brand colour', face: null, metal: 0 },
};
/** Per design: finishes in order of preference (the first that reads well on that design's wall wins), and lettering. */
export const DESIGN_SIGN = {
  modern: { finishes: ['black', 'white', 'steel'], lettering: 'sans' },
  contemporary: { finishes: ['bronze', 'white', 'black'], lettering: 'display' },
  minimalist: { finishes: ['white', 'black', 'steel'], lettering: 'light' },
  premium: { finishes: ['gold', 'bronze', 'white'], lettering: 'serif' },
};
const SIZE_SCALE = { subtle: 0.78, medium: 1, bold: 1.28 };
const BOARD_LIGHT = [0.70, 0.68, 0.64], BOARD_DARK = [0.036, 0.034, 0.032];

// ---------------------------------------------------------------- small linear algebra
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function solveLinear(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

export const applyH = (H, x, y) => { const w = H[6] * x + H[7] * y + H[8]; return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w]; };
const mul3 = (A, B) => { const o = new Array(9); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[3 * i + j] = A[3 * i] * B[j] + A[3 * i + 1] * B[3 + j] + A[3 * i + 2] * B[6 + j]; return o; };
export function invH(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!det) return null;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

function normaliser(P) {
  let mx = 0, my = 0;
  for (const p of P) { mx += p[0]; my += p[1]; }
  mx /= P.length; my /= P.length;
  let d = 0;
  for (const p of P) d += Math.hypot(p[0] - mx, p[1] - my);
  const s = Math.SQRT2 / Math.max(1e-9, d / P.length);
  return [s, 0, -s * mx, 0, s, -s * my, 0, 0, 1];
}

/** Least-squares homography src -> dst (Hartley-normalised DLT with h33 = 1). */
export function fitHomography(src, dst, wts = null) {
  if (src.length < 4) return null;
  const Ts = normaliser(src), Td = normaliser(dst);
  const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0)), Atb = new Array(8).fill(0);
  const add = (row, y, wt) => { for (let i = 0; i < 8; i++) { if (!row[i]) continue; Atb[i] += wt * row[i] * y; for (let j = 0; j < 8; j++) AtA[i][j] += wt * row[i] * row[j]; } };
  for (let k = 0; k < src.length; k++) {
    const wt = wts ? wts[k] : 1;
    if (!(wt > 0)) continue;
    const [u, v] = applyH(Ts, src[k][0], src[k][1]), [x, y] = applyH(Td, dst[k][0], dst[k][1]);
    add([u, v, 1, 0, 0, 0, -x * u, -x * v], x, wt);
    add([0, 0, 0, u, v, 1, -y * u, -y * v], y, wt);
  }
  const h = solveLinear(AtA, Atb);
  if (!h) return null;
  const Tdi = invH(Td);
  if (!Tdi) return null;
  const H = mul3(mul3(Tdi, [...h, 1]), Ts);
  return H.map((x) => x / H[8]);
}

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }

/** RANSAC homography over (u, v) -> (x, y) samples: robust to the other wall of a corner, balconies and depth noise. */
export function ransacHomography(src, dst, thr, iters = 260, seed = 7) {
  const n = src.length;
  if (n < 12) return null;
  const R = rng(seed);
  let best = null, bestIn = -1;
  for (let it = 0; it < iters; it++) {
    const idx = new Set();
    while (idx.size < 4) idx.add(Math.floor(R() * n));
    const ii = [...idx];
    const H = fitHomography(ii.map((i) => src[i]), ii.map((i) => dst[i]));
    if (!H) continue;
    let inl = 0;
    for (let k = 0; k < n; k++) {
      const [x, y] = applyH(H, src[k][0], src[k][1]);
      if (Math.hypot(x - dst[k][0], y - dst[k][1]) < thr) inl++;
    }
    if (inl > bestIn) { bestIn = inl; best = H; }
  }
  if (!best) return null;
  const keep = [];
  for (let k = 0; k < n; k++) { const [x, y] = applyH(best, src[k][0], src[k][1]); if (Math.hypot(x - dst[k][0], y - dst[k][1]) < thr) keep.push(k); }
  const H = keep.length >= 8 ? fitHomography(keep.map((k) => src[k]), keep.map((k) => dst[k])) || best : best;
  const errs = keep.map((k) => { const [x, y] = applyH(H, src[k][0], src[k][1]); return Math.hypot(x - dst[k][0], y - dst[k][1]); }).sort((a, b) => a - b);
  return { H, inliers: keep, ratio: keep.length / n, resid: errs.length ? errs[Math.floor(errs.length / 2)] : Infinity };
}

// ---------------------------------------------------------------- the sites (where a sign can go), per photo
const pct = (arr, q) => { if (!arr.length) return NaN; const s = Float64Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))]; };

function storeyOf(summary) {
  const b = Array.isArray(summary.bands) ? summary.bands : [];
  const hs = b.slice(1).map((x) => x[1] - x[0]).filter((x) => x > 2 && x < 6);
  const fh = Number(summary.floor_height_m);
  return Number.isFinite(fh) && fh > 2 && fh < 6 ? fh : hs.length ? pct(hs, 0.5) : 3.2;
}

/** Work-size pixel box [x0, y0, x1, y1] from a Gemini box_2d [ymin, xmin, ymax, xmax] on 0..1000. */
export const boxPx = (b, w, h) => (Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1]
  ? [b[1] / 1000 * w, b[0] / 1000 * h, b[3] / 1000 * w, b[2] / 1000 * h] : null);

function components(mask, w, h, minArea) {
  const lab = new Int32Array(w * h), out = [];
  let n = 0;
  const q = new Int32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || lab[i]) continue;
    n++; let qs = 0, qe = 0; q[qe++] = i; lab[i] = n;
    let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
    while (qs < qe) {
      const j = q[qs++], x = j % w, y = (j - x) / w; area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const k of [j - 1, j + 1, j - w, j + w]) {
        if (k < 0 || k >= w * h || lab[k] || !mask[k]) continue;
        if ((k === j - 1 && x === 0) || (k === j + 1 && x === w - 1)) continue;
        lab[k] = n; q[qe++] = k;
      }
    }
    if (area >= minArea) out.push({ box: [x0, y0, x1 + 1, y1 + 1], area });
  }
  return out.sort((a, b) => b.area - a.area);
}

/** Fit the wall's homography (metres -> work pixels) in a window around (cx, cy). */
function localPlane(A, cx, cy, hw, hh) {
  const { w, h, U, V, labels, building } = A;
  const src = [], dst = [];
  const x0 = Math.max(0, Math.floor(cx - hw)), x1 = Math.min(w - 1, Math.ceil(cx + hw));
  const y0 = Math.max(0, Math.floor(cy - hh)), y1 = Math.min(h - 1, Math.ceil(cy + hh));
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 2600)));
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      const i = y * w + x;
      if (!building[i] || !BUILDING_LABELS.includes(labels[i])) continue;
      const u = U[i], v = V[i];
      if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
      src.push([u, v]); dst.push([x + 0.5, y + 0.5]);
    }
  }
  if (src.length < 40) return null;
  // the depth model is noisier on some photos (scaffolding, a far building): widen the tolerance to find the wall's
  // consensus, then average the noise out (Tukey-weighted least squares over that consensus) instead of trusting a few points
  const base = Math.max(1.2, Math.max(w, h) / 700);
  for (const [thr, need] of [[base, 0.3], [2 * base, 0.3], [3.5 * base, 0.3], [7 * base, 0.35]]) {
    const fit = ransacHomography(src, dst, thr);
    if (!fit || fit.ratio < need) continue;
    if (thr > base) {
      let H = fit.H;
      for (let it = 0; it < 5; it++) {
        const r = src.map((p, k) => { const [x, y] = applyH(H, p[0], p[1]); return Math.hypot(x - dst[k][0], y - dst[k][1]); });
        const c = 2.5 * thr;
        const wts = r.map((e) => (e < c ? (1 - (e / c) ** 2) ** 2 : 0));
        const H2 = fitHomography(src, dst, wts);
        if (!H2) break;
        H = H2;
      }
      const errs = fit.inliers.map((k) => { const [x, y] = applyH(H, src[k][0], src[k][1]); return Math.hypot(x - dst[k][0], y - dst[k][1]); }).sort((a, b) => a - b);
      return { ...fit, H, resid: errs[Math.floor(errs.length / 2)], src, dst, thr };
    }
    return { ...fit, src, dst, thr };
  }
  return null;
}

/** Where on this photo a sign can go: up to four sites (along the ground floor, on top, above the entrance, over an
 *  existing signboard), each with its wall homography, the free span in metres and a default letter height.
 *  `gem` is the optional Gemini read of the same photo ({ existing: [box_2d], recommended }): only the existing signs are
 *  used. Without it the sites come from the Modal arrays alone. */
export function signSites({ labels, building, U, V, shading, w, h }, summary = {}, gem = null) {
  const A = { labels, building, U, V, shading, w, h };
  const storey = storeyOf(summary);
  const bands = Array.isArray(summary.bands) && summary.bands.length ? summary.bands : null;
  const vb = Number.isFinite(summary.v_bottom) ? summary.v_bottom : (bands ? bands[0][0] : 0);
  const groundTop = bands ? bands[0][1] : vb + 1.15 * storey;
  const vt = Number.isFinite(summary.v_top) ? summary.v_top : (bands ? bands[bands.length - 1][1] + 0.9 : vb + storey * 4);
  const g = gem && typeof gem === 'object' ? gem : {};

  // building columns: the horizontal centre of the building is the axis a sign aligns to
  let bx0 = w, bx1 = -1;
  const colCount = new Int32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (building[y * w + x]) colCount[x]++;
  const maxCol = Math.max(1, ...colCount);
  for (let x = 0; x < w; x++) if (colCount[x] > 0.25 * maxCol) { if (x < bx0) bx0 = x; bx1 = x; }
  if (bx1 < 0) return { version: SITE_VERSION, w, h, sites: {}, recommended: null, storey };
  const midX = (bx0 + bx1) / 2;

  // the pixel nearest to height vTarget in the columns around x (V is NaN off the wall)
  const pixelAt = (x, vTarget) => {
    let best = null, bd = Infinity;
    const span = Math.max(3, Math.round(w * 0.04));
    for (let dx = -span; dx <= span; dx += 1) {
      const xx = Math.round(x + dx);
      if (xx < 0 || xx >= w) continue;
      for (let y = 0; y < h; y++) {
        const i = y * w + xx;
        if (!building[i]) continue;
        const v = V[i];
        if (!Number.isFinite(v)) continue;
        const d = Math.abs(v - vTarget) + Math.abs(dx) * 1e-3;
        if (d < bd) { bd = d; best = [xx, y]; }
      }
    }
    return best && bd < 1.5 ? best : null;
  };

  const doorBox = (() => {
    const m = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) m[i] = labels[i] === DOOR && building[i] ? 1 : 0;
    const c = components(m, w, h, Math.max(20, w * h * 0.0005))[0];
    return c ? c.box : null;
  })();
  const existingBox = (() => {
    const list = Array.isArray(g.existing) ? g.existing.map((b) => boxPx(b, w, h)).filter(Boolean) : [];
    if (list.length) return list.sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))[0];
    const m = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) m[i] = labels[i] === SIGN && building[i] ? 1 : 0;
    const c = components(m, w, h, Math.max(40, w * h * 0.002))[0];
    return c ? c.box : null;
  })();

  const make = (kind, x, vWin, capH, maxWFrac, maxWAbs) => {
    const vMid = (vWin[0] + vWin[1]) / 2;
    // a corner view has two walls: try the axis and either side and keep the wall that offers the widest well-fitted
    // span (the face turned most toward the camera)
    const xs = kind === 'entrance' ? [x] : [x, x - 0.22 * (bx1 - bx0), x + 0.22 * (bx1 - bx0)];
    let pick = null;
    for (const xx of xs) {
      const p = pixelAt(xx, vMid);
      if (!p) continue;
      const fit = localPlane(A, p[0], p[1], Math.max(w * 0.2, 24), Math.max(h * 0.13, 24));
      if (!fit) continue;
      const us = [];
      for (const k of fit.inliers) { const [u, v] = fit.src[k]; if (v >= vWin[0] - 0.6 && v <= vWin[1] + 0.6) us.push(u); }
      if (us.length < 10) continue;
      const span = pct(us, 0.97) - pct(us, 0.03), score = span * fit.ratio / (1 + fit.resid / 3);
      if (!pick || score > pick.score) pick = { p, fit, us, score };
    }
    if (!pick) return null;
    const { p, fit, us } = pick;
    const Hinv = invH(fit.H);
    let uMin = pct(us, 0.03), uMax = pct(us, 0.97);
    const toU = (px, py) => applyH(Hinv, px, py)[0];
    let axisU = (uMin + uMax) / 2;
    let maxW = Math.min(maxWAbs, maxWFrac * (uMax - uMin));
    if (kind === 'entrance' && doorBox) {
      const du = toU((doorBox[0] + doorBox[2]) / 2, doorBox[1]);
      if (Number.isFinite(du)) axisU = clamp(du, uMin, uMax);
    }
    maxW = Math.min(maxW, 2 * Math.min(axisU - uMin, uMax - axisU) * 0.96);
    if (!(maxW > capH * 1.5)) return null;
    const si = p[1] * w + p[0];
    const shade = shading && Number.isFinite(shading[si]) ? clamp(shading[si], 0.55, 1.25) : 1;
    return {
      kind, H: fit.H, resid: +fit.resid.toFixed(2), inliers: +fit.ratio.toFixed(2), axisU: +axisU.toFixed(3),
      uMin: +uMin.toFixed(3), uMax: +uMax.toFixed(3), vMin: +vWin[0].toFixed(3), vMax: +vWin[1].toFixed(3),
      capH: +capH.toFixed(3), maxW: +maxW.toFixed(3), shade: +shade.toFixed(3), storey: +storey.toFixed(2),
    };
  };

  const sites = {};
  // along the ground floor: the band under the first-floor slab, letters about 1/7 of a storey
  {
    const gH = Math.max(1, groundTop - vb);
    const win = [groundTop - Math.min(1.5, 0.45 * gH), groundTop + 0.12];
    sites.front = make('front', midX, win, clamp(0.14 * storey, 0.28, 0.6), 0.72, 40);
  }
  // on top: the crown of the building, letters about 1/5 of a storey
  {
    const win = [vt - Math.min(2.3, 0.7 * storey), vt - 0.12];
    sites.top = make('top', midX, win, clamp(0.2 * storey, 0.45, 1.15), 0.7, 60);
  }
  // above the entrance: compact letters over the door
  {
    const x = doorBox ? (doorBox[0] + doorBox[2]) / 2 : midX;
    let win = [vb + 2.3, Math.min(groundTop - 0.05, vb + 3.6)];
    if (win[1] - win[0] < 0.45) win = [vb + 2.3, vb + 3.0];
    sites.entrance = make('entrance', x, win, clamp(0.09 * storey, 0.18, 0.34), 0.4, 3.6);
  }
  // over an existing signboard: a new board covers the old one, so two signs never show
  if (existingBox) {
    const cx = (existingBox[0] + existingBox[2]) / 2, cy = (existingBox[1] + existingBox[3]) / 2;
    const fit = localPlane(A, cx, cy, Math.max(w * 0.18, (existingBox[2] - existingBox[0])), Math.max(h * 0.12, (existingBox[3] - existingBox[1]) * 2));
    const Hinv = fit && invH(fit.H);
    if (Hinv) {
      const c = [[existingBox[0], existingBox[1]], [existingBox[2], existingBox[1]], [existingBox[2], existingBox[3]], [existingBox[0], existingBox[3]]].map(([x, y]) => applyH(Hinv, x, y));
      const u0 = Math.min(...c.map((p) => p[0])), u1 = Math.max(...c.map((p) => p[0]));
      const v0 = Math.min(...c.map((p) => p[1])), v1 = Math.max(...c.map((p) => p[1]));
      if ([u0, u1, v0, v1].every(Number.isFinite) && u1 - u0 > 0.4 && v1 - v0 > 0.15 && u1 - u0 < 60) {
        const padU = (u1 - u0) * 0.04, padV = (v1 - v0) * 0.08;
        sites.replace = {
          kind: 'replace', H: fit.H, resid: +fit.resid.toFixed(2), inliers: +fit.ratio.toFixed(2), axisU: +((u0 + u1) / 2).toFixed(3),
          uMin: +(u0 - padU).toFixed(3), uMax: +(u1 + padU).toFixed(3), vMin: +(v0 - padV).toFixed(3), vMax: +(v1 + padV).toFixed(3),
          capH: +clamp((v1 - v0) * 0.46, 0.15, 1.2).toFixed(3), maxW: +((u1 - u0) * 0.86).toFixed(3), shade: 1, storey: +storey.toFixed(2),
          cover: [+(u0 - padU).toFixed(3), +(v0 - padV).toFixed(3), +(u1 + padU).toFixed(3), +(v1 + padV).toFixed(3)],
        };
      }
    }
  }
  for (const k of Object.keys(sites)) if (!sites[k]) delete sites[k];
  // Gemini's `recommended` is not used: it said "top" for every test photo, so it does not tell them apart
  const rec = sites.replace ? 'replace' : null;
  return { version: SITE_VERSION, w, h, sites, recommended: rec, storey: +storey.toFixed(2), source: gem ? 'modal+gemini' : 'modal' };
}

/** The place for a building type when nothing else decides it. */
export function defaultPlace(sites, btype, floors) {
  const order = sites.replace ? ['replace'] : [];
  if (['retail', 'hospitality', 'commercial'].includes(btype)) order.push('front', 'entrance', 'top');
  else if (btype === 'residential') order.push(floors >= 3 ? 'top' : 'entrance', 'entrance', 'front', 'top');
  else order.push('top', 'front', 'entrance');
  return order.find((k) => sites[k]) || null;
}

// ---------------------------------------------------------------- colour
const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const LIN = Float32Array.from({ length: 256 }, (_, i) => toLin(i));
const toSrgb = (l) => { l = l <= 0 ? 0 : l >= 1 ? 1 : l; return 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055); };
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
export const hexLin = (hex) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '')); if (!m) return null; const n = parseInt(m[1], 16); return [LIN[n >> 16], LIN[(n >> 8) & 255], LIN[n & 255]]; };

// ---------------------------------------------------------------- rasters (in the sign's own plane, metres * ppm)
function boxBlur(src, w, h, r) {
  if (r < 1) return Float32Array.from(src);
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), k = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let acc = 0; const o = y * w;
    for (let x = -r; x <= r; x++) acc += src[o + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) { tmp[o + x] = acc / k; acc += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)]; }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) { out[y * w + x] = acc / k; acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; }
  }
  return out;
}
const gauss = (src, w, h, sigma) => { const r = Math.max(0, Math.round(sigma * 0.95)); let a = src; for (let i = 0; i < 3; i++) a = boxBlur(a, w, h, r); return a; };
function shift(src, w, h, dx, dy) {
  const out = new Float32Array(w * h), ix = Math.round(dx), iy = Math.round(dy);
  for (let y = 0; y < h; y++) { const sy = y - iy; if (sy < 0 || sy >= h) continue; for (let x = 0; x < w; x++) { const sx = x - ix; if (sx >= 0 && sx < w) out[y * w + x] = src[sy * w + sx]; } }
  return out;
}
const sample = (a, w, h, x, y) => {
  if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return 0;
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), fx = x - x0, fy = y - y0;
  return (a[y0 * w + x0] * (1 - fx) + a[y0 * w + x1] * fx) * (1 - fy) + (a[y1 * w + x0] * (1 - fx) + a[y1 * w + x1] * fx) * fy;
};

async function svgAlpha(svgBody, W, H) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><g fill="#fff">${svgBody}</g></svg>`;
  const { data } = await sharp(Buffer.from(svg)).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const out = new Float32Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = data[i] / 255;
  return out;
}

// ---------------------------------------------------------------- camera from the wall homography
/** Depth-aware homographies: the wall's H (metres -> image pixels) split into a camera so a point `z` metres in front
 *  of the wall projects exactly. The focal length comes from the homography when the view is oblique enough to fix it,
 *  else a phone's typical 26 mm. A sign's depth is a few centimetres, so the focal only shapes the returns. */
export function depthHomographies(Himg, W, Hh) {
  const cx = W / 2, cy = Hh / 2;
  const C = [1, 0, -cx, 0, 1, -cy, 0, 0, 1], Ci = [1, 0, cx, 0, 1, cy, 0, 0, 1];
  const Hc = mul3(C, Himg);
  const [h11, h12, h13, h21, h22, h23, h31, h32, h33] = Hc;
  const side = Math.max(W, Hh);
  let f = 0.8 * side;
  const cands = [];
  const b1 = h31 * h32; if (Math.abs(b1) > 1e-12) cands.push([-(h11 * h12 + h21 * h22) / b1, Math.abs(b1)]);
  const b2 = h31 * h31 - h32 * h32; if (Math.abs(b2) > 1e-12) cands.push([(h12 * h12 + h22 * h22 - h11 * h11 - h21 * h21) / b2, Math.abs(b2)]);
  cands.sort((a, b) => b[1] - a[1]);
  for (const [f2] of cands) { if (f2 > 0) { const ff = Math.sqrt(f2); if (ff > 0.35 * side && ff < 3.5 * side) { f = ff; break; } } }
  const m1 = [h11 / f, h21 / f, h31], m2 = [h12 / f, h22 / f, h32], m3 = [h13 / f, h23 / f, h33];
  const n1 = Math.hypot(...m1), n2 = Math.hypot(...m2);
  let lam = 2 / (n1 + n2);
  if (lam * m3[2] < 0) lam = -lam;
  const r1 = m1.map((x) => x * lam), r2 = m2.map((x) => x * lam), t = m3.map((x) => x * lam);
  let r3 = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  const nr = Math.hypot(...r3) || 1; r3 = r3.map((x) => x / nr);
  if (r3[0] * t[0] + r3[1] * t[1] + r3[2] * t[2] > 0) r3 = r3.map((x) => -x); // toward the camera
  const Kr3 = [f * r3[0] / lam, f * r3[1] / lam, r3[2] / lam];
  const at = (z) => { const M = Hc.slice(); M[2] += z * Kr3[0]; M[5] += z * Kr3[1]; M[8] += z * Kr3[2]; return mul3(Ci, M); };
  return { at, f, normal: r3 };
}

// ---------------------------------------------------------------- check the wall's directions against the design's own lines
function sym3Smallest(M) {
  // smallest eigenvector of a symmetric 3x3 (Jacobi rotations)
  const a = [[M[0], M[1], M[2]], [M[1], M[4], M[5]], [M[2], M[5], M[8]]], V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (let p = 0; p < 2; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] * a[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < 2; p++) for (let q = p + 1; q < 3; q++) {
      if (Math.abs(a[p][q]) < 1e-30) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), sn = t * c;
      for (let k = 0; k < 3; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - sn * akq; a[k][q] = sn * akp + c * akq; }
      for (let k = 0; k < 3; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - sn * aqk; a[q][k] = sn * apk + c * aqk; }
      for (let k = 0; k < 3; k++) { const vkp = V[k][p], vkq = V[k][q]; V[k][p] = c * vkp - sn * vkq; V[k][q] = sn * vkp + c * vkq; }
    }
  }
  const i = [0, 1, 2].sort((x, y) => a[x][x] - a[y][y])[0];
  return [V[0][i], V[1][i], V[2][i]];
}

/** Vanishing point of a family of segments: RANSAC on pairs, then the least-squares point of the consensus. */
function vanishing(segs, iters = 300) {
  if (segs.length < 3) return null;
  const R = rng(11);
  const dirTo = (s, vp) => {
    if (Math.abs(vp[2]) < 1e-9 * Math.hypot(vp[0], vp[1])) return [vp[0], vp[1]];
    return [vp[0] / vp[2] - s.mx, vp[1] / vp[2] - s.my];
  };
  const agrees = (s, vp) => { const d = dirTo(s, vp), n = Math.hypot(...d); if (!n) return false; return Math.abs((d[0] * s.dx + d[1] * s.dy) / n) > Math.cos(1.2 * Math.PI / 180); };
  let best = null, bestLen = 0;
  for (let it = 0; it < iters; it++) {
    const i = Math.floor(R() * segs.length), j = Math.floor(R() * segs.length);
    if (i === j) continue;
    const a = segs[i].l, b = segs[j].l;
    const vp = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    if (!vp.some((x) => Math.abs(x) > 1e-12)) continue;
    let len = 0;
    for (const s of segs) if (agrees(s, vp)) len += s.len;
    if (len > bestLen) { bestLen = len; best = vp; }
  }
  if (!best) return null;
  const inl = segs.filter((s) => agrees(s, best));
  if (inl.length < 3) return null;
  const M = new Array(9).fill(0);
  for (const s of inl) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) M[3 * r + c] += s.len * s.l[r] * s.l[c];
  return { vp: sym3Smallest(M), n: inl.length, len: inl.reduce((t, s) => t + s.len, 0) };
}

/** Compare the wall's directions (from the Modal fit) with the straight lines of the design around the sign: floor slabs and
 *  band edges for "across", jambs and columns for "up". When the photo's depth was poor (scaffolding, a far building) the
 *  two disagree; then the directions come from the design's vanishing points, and the position and metric size at the sign
 *  stay Modal's. Returns { H, corrected, errU, errV, confident }. */
function segmentsIn(img, x0, y0, x1, y1) {
  const { data, w } = img;
  const ds = Math.max(1, Math.max(x1 - x0, y1 - y0) / 640);
  const RW = Math.floor((x1 - x0) / ds), RH = Math.floor((y1 - y0) / ds);
  const g = new Uint8Array(RW * RH);
  for (let y = 0; y < RH; y++) for (let x = 0; x < RW; x++) {
    const o = 3 * (Math.floor(y0 + y * ds) * w + Math.floor(x0 + x * ds));
    g[y * RW + x] = (data[o] * 77 + data[o + 1] * 150 + data[o + 2] * 29) >> 8;
  }
  const edges = canny(g, RH, RW, 40, 110);
  const L = houghLinesP(edges, RH, RW, { threshold: 25, minLength: Math.max(18, Math.round(0.04 * Math.max(RW, RH))), maxGap: 3 });
  const out = [];
  for (let i = 0; i + 3 < L.length; i += 4) {
    const ax = x0 + L[i] * ds, ay = y0 + L[i + 1] * ds, bx = x0 + L[i + 2] * ds, by = y0 + L[i + 3] * ds;
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 8) continue;
    const l = [ay - by, bx - ax, ax * by - bx * ay], ln = Math.hypot(l[0], l[1]);
    out.push({ mx: (ax + bx) / 2, my: (ay + by) / 2, dx: (bx - ax) / len, dy: (by - ay) / len, len, l: l.map((x) => x / ln) });
  }
  return out;
}

/** A homography whose directions are the vanishing points vpU, vpV (homogeneous, image), which maps (uc, vc) to (xc, yc)
 *  with ppmU / ppmV pixels per metre there; +u reads to the right and +v goes up. */
function fromVanishing(vpU, vpV, xc, yc, ppmU, ppmV, uc, vc) {
  const col = (vp, scale, want) => {
    const D = [vp[0] - vp[2] * xc, vp[1] - vp[2] * yc];
    const sgn = want(D) ? 1 : -1;
    return vp.map((x) => x * sgn * scale / Math.hypot(...D));
  };
  const cU = col(vpU, ppmU, (D) => D[0] >= 0), cV = col(vpV, ppmV, (D) => D[1] <= 0);
  const H = mul3([cU[0], cV[0], xc, cU[1], cV[1], yc, cU[2], cV[2], 1], [1, 0, -uc, 0, 1, -vc, 0, 0, 1]);
  return H.map((x) => x / H[8]);
}

/** Compare the wall's directions (from the Modal fit) with the straight lines of the design around the sign: floor slabs and
 *  band edges for "across", jambs and columns for "up".
 *  - A precise Modal fit only gets its last few degrees from the lines (the design's own verticals are the truth for the
 *    image); a bigger disagreement there is a misread family of lines (diagonal fins, a stair rail) and is ignored.
 *  - A poor fit (above IMPRECISE_PX) is left alone and no sign is drawn on it.
 *  Returns { H, corrected, mode, errU, errV, confident }. */
export async function lineCheck(img, Himg, site, uc, vc) {
  await initCv();
  const { w, h } = img;
  const [xc, yc] = applyH(Himg, uc, vc);
  const colDir = (c) => [c[0] - c[2] * xc, c[1] - c[2] * yc];
  const ang = (a, b) => { const c = Math.abs(a[0] * b[0] + a[1] * b[1]) / (Math.hypot(...a) * Math.hypot(...b)); return Math.acos(Math.min(1, c)) * 180 / Math.PI; };
  const hu = [Himg[0], Himg[3], Himg[6]], hv = [Himg[1], Himg[4], Himg[7]];
  const ppmAt = (du, dv) => { const a = applyH(Himg, uc, vc), b = applyH(Himg, uc + du, vc + dv); return Math.hypot(b[0] - a[0], b[1] - a[1]) / Math.hypot(du, dv); };

  // a fit this poor (a corner where the depth mixes two faces: fe56f23f was 12-19 deg off on the photo itself) is not
  // rebuilt from lines: tried, and the rebuilt direction swung with the line detector's settings. No sign is drawn there.
  if (site.resid > IMPRECISE_PX) return { H: Himg, corrected: false, mode: 'none', confident: false };
  const pts = [[site.uMin, site.vMin - 1.2], [site.uMax, site.vMin - 1.2], [site.uMax, site.vMax + 1.2], [site.uMin, site.vMax + 1.2]].map(([u, v]) => applyH(Himg, u, v));
  const x0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p[0])))), x1 = Math.min(w - 1, Math.ceil(Math.max(...pts.map((p) => p[0]))));
  const y0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p[1])))), y1 = Math.min(h - 1, Math.ceil(Math.max(...pts.map((p) => p[1]))));
  if (x1 - x0 < 40 || y1 - y0 < 20) return { H: Himg, corrected: false, confident: false };
  const Hinv = invH(Himg);
  const dirAt = (x, y, du, dv) => { const [u, v] = applyH(Hinv, x, y), a = applyH(Himg, u, v), b = applyH(Himg, u + du, v + dv), n = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[0] - a[0]) / n, (b[1] - a[1]) / n]; };
  const U = [], V = [];
  for (const sg of segmentsIn(img, x0, y0, x1, y1)) {
    const du = dirAt(sg.mx, sg.my, 0.2, 0), dv = dirAt(sg.mx, sg.my, 0, 0.2);
    if (Math.abs(sg.dx * du[0] + sg.dy * du[1]) > Math.cos(22 * Math.PI / 180)) U.push(sg);
    else if (Math.abs(sg.dx * dv[0] + sg.dy * dv[1]) > Math.cos(14 * Math.PI / 180)) V.push(sg);
  }
  const span = Math.max(x1 - x0, y1 - y0), maxFix = site.resid <= 1 ? 4 : 8;
  const fu = vanishing(U), fv = vanishing(V);
  const okU = !!fu && fu.len > 0.6 * span, okV = !!fv && fv.len > 0.6 * span;
  const errU = okU ? ang(colDir(hu), colDir(fu.vp)) : null, errV = okV ? ang(colDir(hv), colDir(fv.vp)) : null;
  const needU = okU && errU > 0.8 && errU <= maxFix, needV = okV && errV > 0.8 && errV <= maxFix;
  const confident = (okU && errU <= maxFix) || (okV && errV <= maxFix);
  if (!needU && !needV) return { H: Himg, corrected: false, mode: 'modal', errU, errV, confident };
  const H = fromVanishing(needU ? fu.vp : hu, needV ? fv.vp : hv, xc, yc, ppmAt(0.01, 0), ppmAt(0, 0.01), uc, vc);
  return { H, corrected: true, mode: 'modal+lines', errU, errV, confident: true };
}

// ---------------------------------------------------------------- what the design's wall looks like at the sign
/** Linear luminance, colour and busyness of the image inside a rectangle of the wall (metres). */
export function surfaceStats(img, Himg, u0, v0, u1, v1, nu = 48, nv = 14) {
  const { data, w, h } = img;
  const L = new Float32Array(nu * nv), cols = [];
  let ok = 0;
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const u = u0 + (i + 0.5) / nu * (u1 - u0), v = v1 - (j + 0.5) / nv * (v1 - v0);
    const [x, y] = applyH(Himg, u, v);
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= w || yi >= h) { L[j * nu + i] = NaN; continue; }
    const o = 3 * (yi * w + xi), r = LIN[data[o]], g = LIN[data[o + 1]], b = LIN[data[o + 2]];
    L[j * nu + i] = lum(r, g, b); cols.push([r, g, b]); ok++;
  }
  if (ok < nu * nv * 0.6) return null;
  let grad = 0, gn = 0;
  const Ls = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = L[j * nu + i]; if (!Number.isFinite(a)) continue; Ls.push(a);
    const r = i + 1 < nu ? L[j * nu + i + 1] : NaN, d = j + 1 < nv ? L[(j + 1) * nu + i] : NaN;
    if (Number.isFinite(r)) { grad += Math.abs(Math.sqrt(r) - Math.sqrt(a)); gn++; }
    if (Number.isFinite(d)) { grad += Math.abs(Math.sqrt(d) - Math.sqrt(a)); gn++; }
  }
  const med = pct(Ls, 0.5), spread = pct(Ls, 0.9) - pct(Ls, 0.1);
  cols.sort((a, b) => lum(...a) - lum(...b));
  const c = cols[Math.floor(cols.length / 2)];
  return { lum: med, colour: c, busy: gn ? grad / gn : 0, spread };
}

const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

// Above this mean edge strength (Sobel on square-root luminance, per grid cell) a wall is too busy for loose letters.
export const BUSY_LETTERS = 0.06;
// Above this colour spread the wall behind loose letters is not one material.
export const STD_LETTERS = 0.09;
// Above this fit residual (work pixels) the wall's directions are not trusted and no sign is drawn.
export const IMPRECISE_PX = 2.5;

/** The design's wall over a site, resampled on a metric grid: edge strength (frames, joints, slats), cells off the
 *  building, and the photo's windows and doors (Modal labels) grown by 10 cm. Integral images make any rectangle's
 *  mean an O(1) lookup, so thousands of candidate positions cost a few milliseconds. */
function clutterGrid(img, Himg, site, opts, pxm) {
  const u0 = site.uMin, u1 = site.uMax, v0 = site.vMin - 0.25, v1 = site.vMax + 0.25;
  // one cell per image pixel (slats and joints finer than a cell would alias into a "clean" wall)
  const res = clamp(pxm, 15, 140);
  const nu = clamp(Math.round((u1 - u0) * res), 8, 1000), nv = clamp(Math.round((v1 - v0) * res), 4, 320);
  const du = (u1 - u0) / nu, dv = (v1 - v0) / nv;
  const { data, w, h } = img, lab = opts.labels, bld = opts.building, ww = opts.workW, wh = opts.workH;
  const C = [new Float32Array(nu * nv), new Float32Array(nu * nv), new Float32Array(nu * nv)];
  const out = new Float32Array(nu * nv), open = new Float32Array(nu * nv);
  for (let j = 0; j < nv; j++) {
    const v = v1 - (j + 0.5) * dv;
    for (let i = 0; i < nu; i++) {
      const u = u0 + (i + 0.5) * du, k = j * nu + i;
      const [x, y] = applyH(Himg, u, v), xi = Math.round(x), yi = Math.round(y);
      if (xi < 0 || yi < 0 || xi >= w || yi >= h) { out[k] = 1; continue; }
      const o = 3 * (yi * w + xi);
      for (let c = 0; c < 3; c++) C[c][k] = Math.sqrt(LIN[data[o + c]]);
      // sky in the design itself: a design can drop scaffolding or a parapet the photo had, so the photo's building
      // outline alone would let a board hang into open sky
      const R = data[o], Gc = data[o + 1], Bc = data[o + 2], mx = Math.max(R, Gc, Bc), mn = Math.min(R, Gc, Bc);
      if (Bc > R + 14 && Bc >= Gc && mx > 130 && (mx - mn) / mx > 0.12) { out[k] = 1; continue; }
      const [wx, wy] = applyH(site.H, u, v), wxi = Math.round(wx), wyi = Math.round(wy);
      if (wxi < 0 || wyi < 0 || wxi >= ww || wyi >= wh) { out[k] = 1; continue; }
      const wi = wyi * ww + wxi;
      if (!bld[wi]) out[k] = 1;
      if (lab[wi] === WINDOW || lab[wi] === DOOR) open[k] = 1;
    }
  }
  // edge strength in colour, so a joint between two materials of similar brightness (wood against grey) still counts
  // vertical edges are counted apart: a window frame, a door jamb or the joint between two materials runs up the wall,
  // while the horizontal joints of cladding or a band line are fine behind built-up letters
  const E = new Float32Array(nu * nv), EV = new Float32Array(nu * nv), Es = [], EVs = [];
  for (let j = 1; j < nv - 1; j++) for (let i = 1; i < nu - 1; i++) {
    const k = j * nu + i;
    let m = 0, mv = 0;
    for (const A of C) {
      const a = (di, dj) => A[k + dj * nu + di];
      const gx = (a(1, -1) + 2 * a(1, 0) + a(1, 1)) - (a(-1, -1) + 2 * a(-1, 0) + a(-1, 1));
      const gy = (a(-1, 1) + 2 * a(0, 1) + a(1, 1)) - (a(-1, -1) + 2 * a(0, -1) + a(1, -1));
      m = Math.max(m, Math.hypot(gx, gy) / 4);
      mv = Math.max(mv, Math.abs(gx) / 4);
    }
    E[k] = m; EV[k] = mv;
    if (!out[k]) { Es.push(m); EVs.push(mv); }
  }
  const E50 = Es.length ? pct(Es, 0.5) : 0, E90 = Es.length ? pct(Es, 0.9) || 1e-3 : 1e-3;
  const Ts = Math.max(0.09, 2.5 * (EVs.length ? pct(EVs, 0.5) : 0));
  const strong = EV.map((x) => (x > Ts ? 1 : 0));
  const grow = (m, metres) => { const r = Math.max(1, Math.round(metres / du)); return boxBlur(m, nu, nv, r).map((x) => (x > 0.01 ? 1 : 0)); };
  const integ = (a) => {
    const I = new Float64Array((nu + 1) * (nv + 1));
    for (let j = 0; j < nv; j++) { let row = 0; for (let i = 0; i < nu; i++) { row += a[j * nu + i]; I[(j + 1) * (nu + 1) + i + 1] = I[j * (nu + 1) + i + 1] + row; } }
    return I;
  };
  // off the building, with 15 cm to spare so nothing overhangs a corner or the roof line
  const sq = (a) => a.map((x) => x * x);
  return {
    nu, nv, du, dv, u0, v1, IE: integ(E), IS: integ(strong), IO: integ(grow(out, 0.15)), IP: integ(grow(open, 0.1)), E50, E90, Ts,
    IC: C.map(integ), IC2: C.map((c) => integ(sq(c))),
  };
}

const rectMean = (G, I, i0, j0, i1, j1) => {
  const W = G.nu + 1;
  return (I[j1 * W + i1] - I[j0 * W + i1] - I[j1 * W + i0] + I[j0 * W + i0]) / ((i1 - i0) * (j1 - j0));
};

/** Colour spread (std of square-root linear RGB, mean over channels) inside a rectangle: one material is low; glass with
 *  reflections, slats or two materials side by side are high. */
const rectStd = (G, i0, j0, i1, j1) => {
  let s = 0;
  for (let c = 0; c < 3; c++) { const m = rectMean(G, G.IC[c], i0, j0, i1, j1), m2 = rectMean(G, G.IC2[c], i0, j0, i1, j1); s += Math.sqrt(Math.max(0, m2 - m * m)); }
  return s / 3;
};

/** The best spot for the sign block on the grid, near the site's axis and preferred height, as large as possible (three
 *  sizes are tried). Loose letters need a clean wall: edges and material joints under them cost a lot. A board covers
 *  texture, so it only has to stay off windows, doors and the building's edge. */
function searchSpot(G, site, bm, cap0, pref, mode) {
  let best = null;
  const span = Math.max(0.5, (site.uMax - site.uMin) / 2), winH = Math.max(0.2, site.vMax - site.vMin);
  const vPref = site.vMin + winH * pref;
  const board = mode === 'board';
  for (const s of [1, 0.86, 0.74]) {
    const cap = cap0 * s;
    const bw = (bm.width + 1.1) * cap, bh = (bm.top - bm.bottom + 0.84) * cap;
    const rw = Math.max(2, Math.round(bw / G.du)), rh = Math.max(2, Math.round(bh / G.dv));
    if (rw > G.nu || rh > G.nv) continue;
    const si = Math.max(1, Math.round(0.05 / G.du)), sj = Math.max(1, Math.round(0.025 / G.dv));
    for (let j0 = 0; j0 + rh <= G.nv; j0 += sj) {
      const vc = G.v1 - (j0 + rh / 2) * G.dv;
      if (vc < site.vMin || vc > site.vMax) continue;
      for (let i0 = 0; i0 + rw <= G.nu; i0 += si) {
        if (rectMean(G, G.IO, i0, j0, i0 + rw, j0 + rh) > 0.005) continue;
        const e = rectMean(G, G.IE, i0, j0, i0 + rw, j0 + rh), st = rectMean(G, G.IS, i0, j0, i0 + rw, j0 + rh);
        const op = rectMean(G, G.IP, i0, j0, i0 + rw, j0 + rh);
        const uc = G.u0 + (i0 + rw / 2) * G.du;
        const sd = rectStd(G, i0, j0, i0 + rw, j0 + rh);
        const look = board ? 0.3 * e / G.E90 + 0.6 * st : e / G.E90 + 6 * st + 8 * Math.max(0, sd - STD_LETTERS * 0.7);
        const score = look + 3 * op + 0.35 * Math.abs(uc - site.axisU) / span + 0.15 * Math.abs(vc - vPref) / winH + 0.3 * (1 - s);
        if (!best || score < best.score) best = { score, uc, vc, cap, busy: e, strong: st, open: op, std: sd, s };
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------- layout
function layoutLines(sign, lettering) {
  const l1 = shapeLine(sign.text, lettering);
  const l2 = sign.line2 ? shapeLine(sign.line2, lettering === 'condensed' ? 'sans' : lettering === 'serif' ? 'serif' : 'light') : null;
  return { l1, l2, missing: l1.missing + (l2 ? l2.missing : 0) };
}

/** Block geometry in cap-height units of line 1: width, and the top and bottom of the ink relative to the line-1 baseline. */
function blockMetrics(L) {
  const r2 = 0.4, gap = 0.5;
  const w1 = L.l1.widthCaps, w2 = L.l2 ? L.l2.widthCaps * r2 : 0;
  const top = Math.max(1, L.l1.topCaps);
  const b1 = Math.min(0, L.l1.bottomCaps);
  const base2 = L.l2 ? -(gap + Math.max(0, -b1) + r2) : 0;
  const bottom = L.l2 ? base2 + Math.min(0, L.l2.bottomCaps) * r2 : b1;
  return { width: Math.max(w1, w2), w1, w2, top, bottom, base2, r2 };
}

// ---------------------------------------------------------------- render
/** Resolve the auto choices of a sign for one design against its own image, place it and draw it in place.
 *  `img` = { data: RGB uint8, w, h } (any size with the photo's aspect), `site` from signSites (work-size H),
 *  `sign` = normalised brief sign, `variant` = design name. Returns { applied, chosen, bbox, ms } and modifies img. */
export async function drawSign(img, site, sign, variant, opts = {}) {
  const t0 = performance.now();
  if (!site || !sign || !sign.text) return { applied: false, reason: 'no_site_or_text' };
  const sx = img.w / opts.workW, sy = img.h / opts.workH;
  let Himg = mul3([sx, 0, 0, 0, sy, 0, 0, 0, 1], site.H);
  // a poor fit is not drawn (a crooked sign is worse than none); a good one has its directions checked against the
  // design's own straight lines
  if (site.resid > IMPRECISE_PX) return { applied: false, reason: 'imprecise_wall' };
  let lines = null;
  try { lines = await lineCheck(img, Himg, site, site.axisU, (site.vMin + site.vMax) / 2); } catch { lines = null; }
  if (lines && lines.corrected) Himg = lines.H;
  const ds = DESIGN_SIGN[variant] || DESIGN_SIGN.modern;
  const lettering = sign.lettering !== 'auto' && LETTERING[sign.lettering] ? sign.lettering : ds.lettering;
  const L = layoutLines(sign, lettering);
  if (L.l1.missing) return { applied: false, reason: 'missing_glyphs' };
  const bm = blockMetrics(L);

  // size: the site's default letter height, the visitor's size choice, then shrunk to fit the free span
  let cap = site.capH * (SIZE_SCALE[sign.size] || 1);
  if (bm.width * cap > site.maxW) cap = site.maxW / bm.width;
  const blockH = (bm.top - bm.bottom) * cap;
  const winH = site.vMax - site.vMin;
  if (site.kind !== 'replace' && blockH > winH * 1.25) cap *= (winH * 1.25) / blockH;
  // legibility: at least ~13 px letters in a 1600 px image when the span allows it
  const ppmAt = (u, v) => { const p0 = applyH(Himg, u, v), p1 = applyH(Himg, u, v + 0.01); return Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / 0.01; };
  const ppm0 = ppmAt(site.axisU, (site.vMin + site.vMax) / 2);
  const minPx = 13 * Math.max(img.w, img.h) / 1600;
  if (cap * ppm0 < minPx) cap = Math.min(minPx / ppm0, site.maxW / bm.width, cap * 1.6);

  // position and size: the cleanest stretch of this design's own wall inside the site (no windows, doors or frames
  // under the sign, fully on the building), near the site's axis, as large as the site's letter height allows
  const pref = site.kind === 'front' ? 0.62 : site.kind === 'entrance' ? 0.35 : 0.5;
  let uc = site.axisU, vc = (site.vMin + site.vMax) / 2, busyRaw = 0, openFrac = 0, strongFrac = 0, gridE90 = 0, stdRaw = 0;
  let type = site.kind === 'replace' ? 'board' : sign.type === 'auto' ? null : sign.type;
  if (site.kind !== 'replace' && opts.labels && opts.building) {
    const G = clutterGrid(img, Himg, site, opts, ppm0);
    gridE90 = G.E90;
    let best = null;
    if (type !== 'board') {
      best = searchSpot(G, site, bm, cap, pref, 'letters');
      // loose letters only on a genuinely clean wall; otherwise a board, placed by its own rules
      if (!type) type = best && best.busy <= BUSY_LETTERS && best.strong <= 0.03 && best.open <= 0.01 && best.std <= STD_LETTERS ? 'letters' : 'board';
    }
    if (type === 'board') best = searchSpot(G, site, bm, cap, pref, 'board');
    // nowhere on this design's wall fits the sign (all sky, glass or off the building): say so, and the caller tries
    // the next place, rather than drawing it somewhere unchecked
    if (!best) return { applied: false, reason: 'no_clean_spot' };
    uc = best.uc; vc = best.vc; cap = best.cap; busyRaw = best.busy; openFrac = best.open; strongFrac = best.strong; stdRaw = best.std;
  }
  if (!type) type = 'board';
  const bw = bm.width * cap, bTop = bm.top * cap, bBot = bm.bottom * cap; // baseline-relative, metres
  const padX = 0.55 * cap, padY = 0.42 * cap;
  const hb = bTop - bBot;
  const stats = surfaceStats(img, Himg, uc - bw / 2 - padX, vc - hb / 2 - padY, uc + bw / 2 + padX, vc + hb / 2 + padY);
  if (!stats) return { applied: false, reason: 'off_image' };
  const baseV = vc + hb / 2 - bTop; // line-1 baseline


  // exposure, white balance and grain from the design itself
  const ex = exposure(img, Himg, uc, baseV, hb);
  const k = clamp(ex.white / 0.85, 0.75, 1.2) * clamp(site.shade, 0.75, 1.12);

  // finish: the first of this design's set that stands out from what is behind it (the wall, or the board)
  const boardBehind = (faceLum) => (faceLum > 0.25 ? BOARD_DARK : BOARD_LIGHT);
  let finishKey = sign.finish;
  let face = null;
  if (finishKey === 'brand') face = hexLin(sign.brand_hex) || FINISHES.bronze.face;
  if (finishKey === 'auto' || !FINISHES[finishKey]) {
    const bg = (f) => (type === 'board' ? lum(...boardBehind(lum(...f))) * k : stats.lum);
    let pick = null, pickC = 0;
    // on a board the letters are light and the board dark: the look of a real fascia sign, never a paper label
    const cands = type === 'board' ? ds.finishes.filter((fk) => lum(...FINISHES[fk].face) > 0.2) : ds.finishes;
    for (const fk of (cands.length ? cands : ['white'])) {
      const c = contrast(lum(...FINISHES[fk].face) * k, bg(FINISHES[fk].face));
      if (c >= 2.6) { pick = fk; break; }
      if (c > pickC) { pickC = c; pick = fk; }
    }
    finishKey = pick;
  }
  const fin = FINISHES[finishKey] || FINISHES.white;
  face = face || fin.face;
  let board = null;
  if (type === 'board') {
    board = sign.board_hex ? hexLin(sign.board_hex) || boardBehind(lum(...face)) : boardBehind(lum(...face));
    if (site.kind !== 'replace' && contrast(lum(...board) * k, stats.lum) < 1.25) board = board === BOARD_DARK ? [0.09, 0.085, 0.08] : [0.55, 0.53, 0.5];
  }

  // geometry (metres): letters 3-12 cm deep, a few centimetres off the wall; a board 5 cm deep with letters 2.5 cm on it
  const lDepth = clamp(0.12 * cap, 0.03, 0.12);
  let bRect = null;
  let zL0, zL1;
  if (type === 'board') {
    const cov = site.cover;
    bRect = cov ? [Math.min(cov[0], uc - bw / 2 - padX), Math.min(cov[1], vc - hb / 2 - padY), Math.max(cov[2], uc + bw / 2 + padX), Math.max(cov[3], vc + hb / 2 + padY)]
      : [uc - bw / 2 - padX, vc - hb / 2 - padY, uc + bw / 2 + padX, vc + hb / 2 + padY];
    zL0 = 0.05; zL1 = 0.05 + Math.min(0.03, lDepth * 0.5);
  } else { zL0 = 0.018; zL1 = 0.018 + lDepth; }
  const zB0 = 0, zB1 = 0.05;

  // light: from above and slightly to one side; the photo's own wall light (Modal shading) scales it
  const Lr = [-0.32, 0.78, 0.54], ln = Math.hypot(...Lr), Lv = Lr.map((x) => x / ln);
  const amb = 0.42, dif = 0.72, litFace = amb + dif * Lv[2];

  // the raster: the block (and board) plus room for the shadow, at about 2.5x the image's own pixel density
  const margin = 0.25 * cap + 3 * zL1;
  const ru0 = (bRect ? bRect[0] : uc - bw / 2) - margin, ru1 = (bRect ? bRect[2] : uc + bw / 2) + margin;
  const rv0 = (bRect ? bRect[1] : baseV + bBot) - margin - 2.2 * zL1, rv1 = (bRect ? bRect[3] : baseV + bTop) + margin;
  const pxm = Math.max(ppmAt(uc, vc), (() => { const p0 = applyH(Himg, uc, vc), p1 = applyH(Himg, uc + 0.01, vc); return Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / 0.01; })());
  let ppm = clamp(2.5 * pxm, 60, 5000);
  ppm = Math.min(ppm, 3600 / (ru1 - ru0), 1600 / (rv1 - rv0));
  const RW = Math.max(8, Math.ceil((ru1 - ru0) * ppm)), RH = Math.max(8, Math.ceil((rv1 - rv0) * ppm));
  const toR = (u, v) => [(u - ru0) * ppm, (rv1 - v) * ppm];

  // letters
  const capUnits1 = L.l1.cap, sc1 = cap * ppm / capUnits1;
  const x1 = toR(uc - bm.w1 * cap / 2, baseV);
  let body = lineSvg(L.l1, sc1, x1[0], x1[1]);
  if (L.l2) {
    const cap2 = bm.r2 * cap, sc2 = cap2 * ppm / L.l2.cap;
    const x2 = toR(uc - L.l2.widthCaps * cap2 / 2, baseV + bm.base2 * cap);
    body += lineSvg(L.l2, sc2, x2[0], x2[1]);
  }
  const letters = await svgAlpha(body, RW, RH);
  let boardM = null;
  if (bRect) {
    const a = toR(bRect[0], bRect[3]), b = toR(bRect[2], bRect[1]), rad = Math.min(0.012 * ppm, (b[1] - a[1]) * 0.08);
    boardM = await svgAlpha(`<rect x="${a[0].toFixed(2)}" y="${a[1].toFixed(2)}" width="${(b[0] - a[0]).toFixed(2)}" height="${(b[1] - a[1]).toFixed(2)}" rx="${rad.toFixed(2)}"/>`, RW, RH);
  }

  // edge normals of the letters (for the returns and the face chamfer), from a slightly blurred mask
  const nrm = (m, sigma) => {
    const s = gauss(m, RW, RH, sigma), nx = new Float32Array(RW * RH), ny = new Float32Array(RW * RH), e = new Float32Array(RW * RH);
    for (let y = 1; y < RH - 1; y++) for (let x = 1; x < RW - 1; x++) {
      const i = y * RW + x, gx = (s[i + 1] - s[i - 1]) / 2, gy = (s[i + RW] - s[i - RW]) / 2, g = Math.hypot(gx, gy);
      if (g > 1e-4) { nx[i] = -gx / g; ny[i] = gy / g; } // outward, with +y = up (v)
      e[i] = Math.min(1, g * sigma * 2.4);
    }
    return { nx, ny, e };
  };
  const bevelPx = Math.max(1, 0.004 * ppm);
  const LN = nrm(letters, bevelPx);
  const BN = boardM ? nrm(boardM, Math.max(1, 0.006 * ppm)) : null;

  // shadows: cast (offset away from the light by the depth, softer the further) and contact (ambient occlusion)
  const castOff = (z) => [-z * Lv[0] / Lv[2] * ppm, z * Lv[1] / Lv[2] * ppm]; // raster px (y down)
  let wallShadow = new Float32Array(RW * RH), ao = new Float32Array(RW * RH);
  const caster = type === 'board' ? boardM : letters, zTop = type === 'board' ? zB1 : zL1;
  {
    const [dx, dy] = castOff(zTop);
    wallShadow = gauss(shift(caster, RW, RH, dx, dy), RW, RH, Math.max(1, 0.35 * zTop * ppm));
    ao = gauss(caster, RW, RH, Math.max(1, 0.5 * zTop * ppm));
  }
  let boardShadow = null;
  if (type === 'board') {
    const [dx, dy] = castOff(zL1 - zL0);
    boardShadow = gauss(shift(letters, RW, RH, dx, dy), RW, RH, Math.max(1, 0.5 * (zL1 - zL0) * ppm));
  }

  // layers: depth slices of the letters (and the board) from front to back
  const D = depthHomographies(Himg, img.w, img.h);
  const extrPx = (z0, z1) => { const a = applyH(D.at(z0), uc, vc), b = applyH(D.at(z1), uc, vc); return Math.hypot(a[0] - b[0], a[1] - b[1]); };
  const nL = clamp(Math.ceil(extrPx(zL0, zL1) * 2.5) + 2, 2, 28);
  const layers = [];
  for (let i = nL - 1; i >= 0; i--) layers.push({ what: 'L', z: zL0 + (zL1 - zL0) * i / (nL - 1), face: i === nL - 1 });
  if (type === 'board') {
    const nB = clamp(Math.ceil(extrPx(zB0, zB1) * 2.5) + 2, 2, 28);
    for (let i = nB - 1; i >= 0; i--) layers.push({ what: 'B', z: zB0 + (zB1 - zB0) * i / (nB - 1), face: i === nB - 1 });
  }
  for (const l of layers) l.inv = invH(D.at(l.z));
  const inv0 = invH(D.at(0));

  // output box: the raster's corners at the wall and at the front
  let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
  for (const z of [0, zL1, zB1]) for (const [u, v] of [[ru0, rv0], [ru1, rv0], [ru1, rv1], [ru0, rv1]]) {
    const [x, y] = applyH(D.at(z), u, v); X0 = Math.min(X0, x); Y0 = Math.min(Y0, y); X1 = Math.max(X1, x); Y1 = Math.max(Y1, y);
  }
  X0 = Math.max(0, Math.floor(X0)); Y0 = Math.max(0, Math.floor(Y0)); X1 = Math.min(img.w - 1, Math.ceil(X1)); Y1 = Math.min(img.h - 1, Math.ceil(Y1));
  if (X1 <= X0 || Y1 <= Y0) return { applied: false, reason: 'off_image' };

  // occluders kept from the photo (trees, people; parked cars unless the brief removes them) hide the sign
  const occ = opts.labels ? occluderTest(opts.labels, opts.workW, opts.workH, img.w, img.h, opts.removeCars) : null;

  const tint = ex.tint, grain = ex.grain;
  const metal = fin.metal || 0, sky = ex.sky;
  const shadeCol = (base, f) => [base[0] * f * k * tint[0], base[1] * f * k * tint[1], base[2] * f * k * tint[2]];
  const SS = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
  const { data } = img;
  let touched = 0;
  const signTop = baseV + bTop, signBot = baseV + bBot;
  for (let y = Y0; y <= Y1; y++) {
    for (let x = X0; x <= X1; x++) {
      const o = 3 * (y * img.w + x);
      if (occ && occ(x, y)) continue;
      const bgR = LIN[data[o]], bgG = LIN[data[o + 1]], bgB = LIN[data[o + 2]];
      let r = 0, g = 0, b = 0, cover = 0, changed = false;
      for (const [ox, oy] of SS) {
        const px = x + ox, py = y + oy;
        let col = null;
        for (const l of layers) {
          const [u, v] = applyH(l.inv, px, py);
          const [rx, ry] = toR(u, v);
          const m = l.what === 'L' ? letters : boardM;
          if (sample(m, RW, RH, rx, ry) < 0.5) continue;
          const ii = (Math.round(ry) * RW + Math.round(rx));
          if (l.what === 'L') {
            if (l.face) {
              const e = LN.e[ii] || 0, nd = (LN.nx[ii] || 0) * Lv[0] + (LN.ny[ii] || 0) * Lv[1];
              let f = 1 + 0.32 * e * nd;
              let c = face;
              const t = clamp((signTop - v) / Math.max(1e-3, signTop - signBot), 0, 1);
              if (!metal) f *= 1.035 - 0.07 * t;
              if (metal) {
                f *= 0.8 + 0.34 * (1 - t);
                if (fin.brushed) f *= 1 + 0.045 * Math.sin(v * 2900 + Math.sin(v * 517) * 3);
                c = [c[0] * (1 - 0.12 * metal) + sky[0] * 0.12 * metal, c[1] * (1 - 0.12 * metal) + sky[1] * 0.12 * metal, c[2] * (1 - 0.12 * metal) + sky[2] * 0.12 * metal];
              }
              col = shadeCol(c, f);
            } else {
              const nd = (LN.nx[ii] || 0) * Lv[0] + (LN.ny[ii] || 0) * Lv[1];
              const f = (amb + dif * Math.max(0, nd)) / litFace * (metal ? 0.82 : 0.9);
              col = shadeCol(face, f);
            }
          } else if (l.face) {
            const sh = boardShadow ? sample(boardShadow, RW, RH, rx, ry) : 0;
            col = shadeCol(board, (1 - 0.45 * sh) * (1 - 0.18 * sample(letters, RW, RH, rx, ry) * 0));
          } else {
            const nd = (BN.nx[ii] || 0) * Lv[0] + (BN.ny[ii] || 0) * Lv[1];
            col = shadeCol(board, (amb + dif * Math.max(0, nd)) / litFace * 0.88);
          }
          break;
        }
        if (col) { r += col[0]; g += col[1]; b += col[2]; cover++; changed = true; continue; }
        // the wall: cast and contact shadow
        const [u, v] = applyH(inv0, px, py);
        const [rx, ry] = toR(u, v);
        const s = sample(wallShadow, RW, RH, rx, ry), a = sample(ao, RW, RH, rx, ry);
        const f = (1 - 0.4 * s) * (1 - 0.22 * a);
        if (f < 0.999) changed = true;
        r += bgR * f; g += bgG * f; b += bgB * f;
      }
      if (!changed) continue;
      r /= SS.length; g /= SS.length; b /= SS.length;
      if (cover) {
        const n = grain * (hashNoise(x, y) - 0.5) * 2 * (cover / SS.length);
        r = r * (1 + n) ; g = g * (1 + n); b = b * (1 + n);
      }
      data[o] = Math.round(toSrgb(r)); data[o + 1] = Math.round(toSrgb(g)); data[o + 2] = Math.round(toSrgb(b));
      touched++;
    }
  }
  // the image's own softness: a light blur across the sign's edges, so it is never crisper than the photo around it
  soften(img, X0, Y0, X1, Y1, ex.soft);
  return {
    applied: true, ms: Math.round(performance.now() - t0), bbox: [X0, Y0, X1 + 1, Y1 + 1], pixels: touched,
    chosen: { place: site.kind, type, busy: +busyRaw.toFixed(3), strong: +strongFrac.toFixed(3), std: +stdRaw.toFixed(3), e90: +gridE90.toFixed(3), open: +openFrac.toFixed(3), u: +uc.toFixed(2), v: +vc.toFixed(2), finish: finishKey, lettering: L.l1.lettering, cap_m: +cap.toFixed(3), width_m: +bw.toFixed(2), height_m: +hb.toFixed(2), focal: Math.round(D.f), lines: lines ? { mode: lines.mode, corrected: lines.corrected, errU: lines.errU == null ? null : +lines.errU.toFixed(2), errV: lines.errV == null ? null : +lines.errV.toFixed(2) } : null },
  };
}

/** Draw the sign at its place, or at the next place that has a clean spot on this design. */
export async function drawSignAuto(img, sites, sign, variant, opts = {}) {
  const order = [sign.place, ...FALLBACK_ORDER[sign.place] || []].filter((k, i, a) => sites[k] && a.indexOf(k) === i);
  let last = { applied: false, reason: 'no_site' };
  for (const k of order) {
    last = await drawSign(img, sites[k], sign, variant, opts);
    if (last.applied || !['no_clean_spot', 'imprecise_wall'].includes(last.reason)) return last;
  }
  return last;
}
const FALLBACK_ORDER = { replace: ['front', 'entrance', 'top'], front: ['entrance', 'top'], top: ['front', 'entrance'], entrance: ['front', 'top'] };

function hashNoise(x, y) { let h = Math.imul(x, 374761393) + Math.imul(y, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }

/** White level, colour cast, sky colour and grain of the design around the sign. */
function exposure(img, Himg, uc, baseV, hb) {
  const { data, w, h } = img;
  const [cx, cy] = applyH(Himg, uc, baseV + hb / 2);
  const R = Math.max(40, Math.min(w, h) * 0.22);
  const x0 = Math.max(0, Math.floor(cx - 2.2 * R)), x1 = Math.min(w - 1, Math.ceil(cx + 2.2 * R));
  const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(h - 1, Math.ceil(cy + R));
  const Ls = [], bright = [], noise = [];
  const step = Math.max(1, Math.floor((x1 - x0) / 220));
  for (let y = y0 + 1; y < y1; y += step) for (let x = x0 + 1; x < x1; x += step) {
    const o = 3 * (y * w + x), l = lum(LIN[data[o]], LIN[data[o + 1]], LIN[data[o + 2]]);
    Ls.push(l); bright.push([l, LIN[data[o]], LIN[data[o + 1]], LIN[data[o + 2]]]);
    const g = (k) => 0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2];
    const c = g(o), nb = (g(o - 3) + g(o + 3) + g(o - 3 * w) + g(o + 3 * w)) / 4;
    noise.push(Math.abs(c - nb));
  }
  const white = clamp(pct(Ls, 0.995), 0.35, 1);
  bright.sort((a, b) => b[0] - a[0]);
  const top = bright.slice(0, Math.max(5, Math.floor(bright.length * 0.08)));
  let tr = 0, tg = 0, tb = 0;
  for (const [, r, g, b] of top) { tr += r; tg += g; tb += b; }
  const tl = lum(tr, tg, tb) || 1;
  const tint = [tr / tl, tg / tl, tb / tl].map((x) => clamp(x, 0.8, 1.2) ** 0.55);
  // sky: the top rows of the image
  let sr = 0, sg = 0, sb = 0, sn = 0;
  for (let y = 0; y < Math.max(2, Math.floor(h * 0.06)); y += 2) for (let x = 0; x < w; x += 8) { const o = 3 * (y * w + x); sr += LIN[data[o]]; sg += LIN[data[o + 1]]; sb += LIN[data[o + 2]]; sn++; }
  const sky = sn ? [sr / sn, sg / sn, sb / sn] : [0.6, 0.7, 0.85];
  const nmed = pct(noise, 0.5) || 0;
  return { white, tint, sky, grain: clamp(nmed / 255 * 0.9, 0.004, 0.035), soft: clamp(0.18 + Math.max(w, h) / 6400, 0.2, 0.45) };
}

function soften(img, X0, Y0, X1, Y1, amt) {
  const { data, w } = img;
  const x0 = Math.max(1, X0), y0 = Math.max(1, Y0), x1 = Math.min(img.w - 2, X1), y1 = Math.min(img.h - 2, Y1);
  if (x1 <= x0 || y1 <= y0) return;
  const W = x1 - x0 + 1, Hh = y1 - y0 + 1, copy = new Uint8Array(3 * W * Hh);
  for (let y = 0; y < Hh; y++) copy.set(data.subarray(3 * ((y + y0) * w + x0), 3 * ((y + y0) * w + x1 + 1)), 3 * y * W);
  for (let y = 1; y < Hh - 1; y++) for (let x = 1; x < W - 1; x++) for (let c = 0; c < 3; c++) {
    const i = 3 * (y * W + x) + c;
    const blur = (4 * copy[i] + 2 * (copy[i - 3] + copy[i + 3] + copy[i - 3 * W] + copy[i + 3 * W]) + copy[i - 3 - 3 * W] + copy[i + 3 - 3 * W] + copy[i - 3 + 3 * W] + copy[i + 3 + 3 * W]) / 16;
    data[3 * ((y + y0) * w + x + x0) + c] = Math.round(copy[i] * (1 - amt) + blur * amt);
  }
}

function occluderTest(labels, ww, wh, W, H, removeCars) {
  const set = new Set([TREE, PERSON]);
  if (!removeCars) set.add(CAR);
  return (x, y) => { const lx = Math.min(ww - 1, Math.floor(x * ww / W)), ly = Math.min(wh - 1, Math.floor(y * wh / H)); return set.has(labels[ly * ww + lx]); };
}
