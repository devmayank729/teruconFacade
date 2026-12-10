// Render geometry: the photo context (arrays + user corrections), the zone a render may replace, canvas sizing, ECC
// alignment and the blend. Port of load_photo_ctx, fix_building_geometry, render_zone, ecc_align, soft_alpha, blend.
import * as cv from './cv.js';
import * as np from './np.js';
import { loadNpz } from '../npz.js';
import { loadRgb, lanczosResize } from './image.js';
import {
  WORK_SIDE, SKY, WALL, OTHER, WINDOW, DOOR, RAILING, COLUMN, TREE, SIGN, GROUND,
  buildingLevels, buildingWidth, buildZones, componentList, floorBands, floorMasks, levelHeights,
  mainBuildingMask,
} from './perception.js';
import { editRegion, floorIndices, maskBbox1000 } from './compose.js';
import { levelsToBands, refitLevels } from './floors.js';
import { floorsZone } from './floorzone.js';
import { clamp, pyRound } from '../util.js';
import { MAX_USER_FLOORS, MIN_WIDTH_M, MAX_WIDTH_M } from '../effective.js';

const f32 = Math.fround;
export const MAX_FLOORS = 60; // what a photo can show (detection bound)
export { MAX_USER_FLOORS, MIN_WIDTH_M, MAX_WIDTH_M }; // effective.js: what the studio accepts from the user (the page's MAX_FLOORS must match)

/** Narrow the arrays to the building the photo is about and cut its floors (in place). The floor lines measured when the
 *  photo was read (summary.floor_levels, floors.js) are kept when the floor count is the one they were measured for; when
 *  the user entered another count they are re-fitted to that count on this photo's own slab lines (`img` given). Even
 *  splits of the height remain only for photos read before floors were measured, or when no split fits. */
export function fixBuildingGeometry(A, summary, h, w, img = null) {
  const full = A.building;
  A.building_all = full;
  const main = mainBuildingMask(full, h, w);
  A.building = main;
  let lv = null;
  try {
    A.v = levelHeights(A.v, main, h, w);
    lv = buildingLevels(main, A.v, h, w);
  } catch { lv = null; } // geometry is best effort: keep the photo read's own bands
  let floors = Math.trunc(Number(summary.floors) || 0) || null;
  if (lv) {
    const [vb, vt] = lv;
    summary.v_bottom = vb; summary.v_top = vt;
    summary.height_m = pyRound(vt - vb, 2);
    if (!floors) floors = Math.max(1, pyRound((vt - vb - 0.9) / 3.1));
  }
  const measured = Array.isArray(summary.floor_levels) && summary.floor_levels.length >= 2 ? summary.floor_levels.map(Number) : null;
  if (floors && measured && measured.every(Number.isFinite)) {
    let levels = measured.length - 1 === floors ? measured : null;
    if (!levels && img && lv) {
      try {
        levels = refitLevels({
          gray8: cv.cvtColor(img.data, h, w, 'gray'), labels: A.labels, main, V: A.v, vb: lv[0], vt: lv[1],
          facts: summary.facts || {}, floors, metric: (summary.used || {}).geometry === 'moge', h, w,
        });
      } catch { levels = null; }
    }
    if (levels && levels.length - 1 === floors) {
      summary.floors = floors;
      summary.floor_levels = levels;
      summary.bands = levelsToBands(levels, Number(summary.floor_parapet) || 0);
      return;
    }
  }
  if (floors && summary.v_top !== undefined && summary.v_top !== null && summary.v_bottom !== undefined && summary.v_bottom !== null) {
    summary.floors = floors;
    summary.bands = floorBands(Number(summary.v_bottom), Number(summary.v_top), floors);
  }
}

/** The photo context from stored bytes. `workJpeg` = work.jpg, `npz` = arrays.npz, `summary` = the stored photo summary,
 *  `brief` = the current brief, `maskPng` = the user's painted scope mask (or null). */
export async function buildCtx({ workJpeg, npz, summary: stored, brief, maskPng = null }) {
  const arrays = loadNpz(npz);
  const [h, w] = arrays.labels.shape;
  const A = {
    labels: arrays.labels.data, building: Uint8Array.from(arrays.building.data, (x) => (x ? 1 : 0)),
    u: Float32Array.from(arrays.u.data), v: Float32Array.from(arrays.v.data), area: Float32Array.from(arrays.area.data),
    shading: Float32Array.from(arrays.shading.data),
  };
  let img = await loadRgb(workJpeg, WORK_SIDE);
  if (img.h !== h || img.w !== w) img = { data: cv.resizeTo(img.data, img.h, img.w, 3, w, h), w, h, c: 3 };
  const summary = structuredClone(stored || {});
  // The width is the main building's, so a width the user enters rescales the same building the estimate sums.
  const mw = buildingWidth(A.u, mainBuildingMask(A.building, h, w));
  if (mw) summary.width_m = mw;
  // user corrections: width rescales every metric array; confirmed floors re-cut the bands.
  // Python trusted both numbers blindly: a width of 1e9 rescaled the arrays to nonsense and floors.value = 100000 made it
  // allocate one full-frame mask per floor (hundreds of GB). Both are bounded now.
  const uw = Number(brief.width_m) || 0;
  if (uw >= MIN_WIDTH_M && uw <= MAX_WIDTH_M && summary.width_m) {
    const k = uw / Number(summary.width_m);
    if (Math.abs(k - 1) > 0.02) {
      for (let i = 0; i < A.u.length; i++) { A.u[i] *= k; A.v[i] *= k; A.area[i] *= k * k; }
      for (const key of ['height_m', 'v_bottom', 'v_top']) if (summary[key] !== undefined && summary[key] !== null) summary[key] = Number(summary[key]) * k;
      summary.bands = (summary.bands || []).map(([a, b]) => [a * k, b * k]);
      if (Array.isArray(summary.floor_levels)) summary.floor_levels = summary.floor_levels.map((x) => Number(x) * k);
      if (summary.floor_parapet) summary.floor_parapet = Number(summary.floor_parapet) * k;
      summary.width_m = uw;
    }
    summary.scale_confident = true;
    summary.scale_spread = 0.0;
  }
  const fl = brief.floors;
  const fv = Math.trunc(Number(fl !== null && typeof fl === 'object' ? fl.value : fl)) || 0;
  if (fv >= 1) summary.floors = clamp(fv, 1, MAX_USER_FLOORS);
  else if (summary.floors) summary.floors = clamp(Math.trunc(Number(summary.floors)) || 1, 1, MAX_FLOORS);
  fixBuildingGeometry(A, summary, h, w, img);
  const zones = buildZones(A.labels, A.building, A.u, A.v, summary.bands || [], h, w);
  let userMask = null;
  if (maskPng) {
    const m = await loadRgb(maskPng, 4096);
    const bin = new Uint8Array(m.w * m.h);
    for (let i = 0; i < bin.length; i++) bin[i] = (m.data[3 * i] + m.data[3 * i + 1] + m.data[3 * i + 2]) / 3 > 127 ? 1 : 0;
    userMask = cv.resizeTo(bin, m.h, m.w, 1, w, h, true);
  }
  return { img, A, summary, zones, userMask, h, w };
}

export function regionFor(ctx, brief) {
  const { A, h, w } = ctx;
  const pos = [];
  for (let i = 0; i < A.area.length; i++) if (A.building[i] && A.area[i] > 0) pos.push(A.area[i]);
  const mpp = pos.length ? Math.sqrt(np.median(Float32Array.from(pos))) : 0.01;
  return editRegion(brief, A.labels, A.building, ctx.zones, A.v, ctx.summary.bands || [], ctx.userMask, mpp, h, w);
}

// ---------------------------------------------------------------- canvas
export const CANVAS_PIXELS = { '768sq': 589_000, '1k': 1_000_000, '1.5k': 2_000_000, '2k': 4_000_000, '4k': 4_150_000 };

/** Output size for a photo of w x h at a resolution tier: the photo's own aspect, about the tier's pixel count, sides a
 *  multiple of 16. Small uploads are enlarged to it, large ones reduced. A size may also be given in megapixels ("1.5MP"): the
 *  providers' size names do not mean the same pixel counts as the tiers here ("1.5k" here is 2 MP, BFL's FLUX 3.1 "1.5K" is 1.5 MP). */
export function canvasSize(w, h, resolution) {
  const mp = /^(\d+(?:\.\d+)?)mp$/i.exec(String(resolution));
  const budget = mp && Number(mp[1]) > 0 ? Number(mp[1]) * 1e6 : (CANVAS_PIXELS[String(resolution)] ?? CANVAS_PIXELS['2k']);
  const s = Math.sqrt(budget / Math.max(1, w * h));
  return [Math.max(256, Math.trunc(Math.trunc(w * s) / 16) * 16), Math.max(256, Math.trunc(Math.trunc(h * s) / 16) * 16)];
}

export async function fitCanvas(img, W, H) {
  if (img.w === W && img.h === H) return img;
  return { data: await lanczosResize(img.data, img.w, img.h, 3, W, H), w: W, h: H, c: 3 };
}

// ---------------------------------------------------------------- render zone
// Small radii keep OpenCV's own rasterised ellipse; large ones (the zone margins are ~1-2% of the image diagonal) use the
// distance-transform disk, which is ~20x faster in OpenCV.js.
const BIG = 6;
function morph(mask, h, w, op, r) {
  if (r <= 0) return mask;
  if (r <= BIG) return cv.morph(mask, h, w, op, 2 * r + 1, 2 * r + 1, 1, 'ellipse');
  if (op === 'dilate') return cv.dilateDisk(mask, h, w, r);
  if (op === 'close') return cv.erodeDisk(cv.dilateDisk(mask, h, w, r), h, w, r);
  return cv.morph(mask, h, w, op, 2 * r + 1, 2 * r + 1, 1, 'ellipse');
}
const notMask = (m) => np.not(m);
const andMask = np.and;
const orMask = np.or;

// FLOOR_ZONE=bands brings back the old cut (each pixel's own height); the default reads the floor as a strip between slab lines
// (floorzone.js), poles and props standing in front of the wall included.
function floorsMask(main, V, bands, floors, h, w) {
  if (process.env.FLOOR_ZONE === 'bands') {
    const fm = floorMasks(main, V, bands);
    const out = new Uint8Array(main.length);
    for (const i of floorIndices(floors, fm.length)) for (let p = 0; p < out.length; p++) if (fm[i][p]) out[p] = 1;
    return out;
  }
  return floorsZone(main, V, bands, floorIndices(floors, bands.length), h, w);
}

// A floor edit changes the facade between its slab lines and nothing else. The perception's "building" also takes in the tree beside
// it, and the strip runs over the tree and over a neighbour across a gap: the model then draws on them, which is new picture the
// photo never had. So for a floor scope the strip keeps to wall, window, door, railing, column and sign pixels (not the sky, the
// ground, people, cars or trees the mask took in), stays a rim clear of foliage (its mask edge is soft), and drops pieces cut off
// from the main strip (the neighbour). A plain silhouette against the sky is the building's own edge and is not touched.
// FLOOR_EDGE=off turns it off; a strip that would shrink to under 40% of itself is left alone (an odd photo, not a rule to force).
const FACADE_LABELS = new Set([OTHER, WALL, WINDOW, DOOR, RAILING, COLUMN, SIGN]);
const EDGE_RIM = 0.012; // of the work width, around foliage
export function facadeOnly(sel, A, h, w) {
  if (process.env.FLOOR_EDGE === 'off') return sel;
  const n = h * w, facade = new Uint8Array(n), tree = new Uint8Array(n);
  for (let i = 0; i < n; i++) { facade[i] = A.building[i] && FACADE_LABELS.has(A.labels[i]) ? 1 : 0; tree[i] = A.labels[i] === TREE ? 1 : 0; }
  const foliage = cv.dilateDisk(tree, h, w, Math.max(2, Math.round(EDGE_RIM * w)));
  const cut = andMask(andMask(sel, facade), notMask(foliage));
  const was = np.count(sel), now = np.count(cut);
  if (!was || now < 0.4 * was) return sel;
  // pieces joined to the strip only by something thin (a pole across the gap) are separate: open first, judge the pieces, then give
  // back what the opening took off the pieces that stay
  const r = Math.max(2, Math.round(0.01 * w));
  const opened = morph(cut, h, w, 'open', r);
  const { cc, items } = componentList(opened, h, w, 1);
  if (!items.length) return sel;
  const biggest = items.reduce((a, b) => (b.area > a.area ? b : a));
  const keep = new Uint8Array(Math.max(...items.map((it) => it.id)) + 1);
  for (const it of items) if (it.area >= 0.25 * biggest.area) keep[it.id] = 1;
  const kept = new Uint8Array(n);
  for (let i = 0; i < n; i++) kept[i] = opened[i] && cc[i] > 0 && keep[cc[i]] ? 1 : 0;
  const strip = andMask(cut, morph(kept, h, w, 'dilate', r + 1));
  return trimTails(strip, A, h, w);
}

/** Where the strip thins out at its ends AND something that is not the facade takes a good part of those columns (sky, foliage,
 *  ground, or no depth on the facade plane: scaffold frames over open sky), the strip is not the facade any more (a tree in front,
 *  a gap, a neighbour behind). Those columns, from the first one that stays that way for a stretch, are given back to the photo.
 *  A strip that merely gets thinner (a facade seen at an angle) keeps its far end: only the photo's own labels can cut it. */
function trimTails(strip, A, h, w) {
  let y0 = h, y1 = -1;
  const cols = new Float32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (strip[y * w + x]) { cols[x]++; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (y1 < y0) return strip;
  const rows = y1 - y0 + 1, k = Math.max(3, Math.round(0.02 * w) | 1), sm = new Float32Array(w), away = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    let a = 0, c = 0; for (let d = -(k >> 1); d <= k >> 1; d++) { const xx = x + d; if (xx >= 0 && xx < w) { a += cols[xx]; c++; } } sm[x] = a / c;
    let o = 0;
    for (let y = y0; y <= y1; y++) {
      const i = y * w + x, l = A.labels[i];
      if (l === SKY || l === TREE || l === GROUND || !A.building[i] || !Number.isFinite(A.v[i])) o++; // no depth = not on the facade plane
    }
    away[x] = o / rows;
  }
  const pos = Array.from(sm).filter((v) => v > 0).sort((a, b) => a - b);
  if (pos.length < 10) return strip;
  const typical = pos[pos.length >> 1];
  let c = 0; for (let x = 1; x < w; x++) if (sm[x] > sm[c]) c = x;
  const bad = (x) => sm[x] < 0.8 * typical && away[x] >= 0.25;
  const run = Math.max(2, Math.round(0.01 * w));
  const edgeOf = (dir) => { // first column outward from the centre that stays bad for `run` columns; the strip ends just before it
    for (let x = c; x >= 0 && x < w; x += dir) {
      let ok = true; for (let t = 0; t < run; t++) { const xx = x + dir * t; if (xx < 0 || xx >= w || !bad(xx)) { ok = false; break; } }
      if (ok) return x - dir;
    }
    return dir > 0 ? w - 1 : 0;
  };
  const lo = edgeOf(-1), hi = edgeOf(1);
  const out = new Uint8Array(strip.length);
  for (let y = 0; y < h; y++) for (let x = lo; x <= hi; x++) out[y * w + x] = strip[y * w + x];
  return np.count(out) >= 0.6 * np.count(strip) ? out : strip; // a trim that takes most of the strip is not a tail
}

/** Where the render replaces the photo, on the work-size grid, plus what the prompt needs to describe it. */
export function renderZone(ctx, brief) {
  const { A, h, w } = ctx;
  const n = h * w;
  const main = A.building;
  const full = A.building_all || main;
  const diag = Math.hypot(h, w);
  const scope = brief.scope && typeof brief.scope === 'object' ? brief.scope : {};
  const mode = scope.mode || 'all';
  const region = regionFor(ctx, brief);
  const others = new Uint8Array(n);
  for (let i = 0; i < n; i++) others[i] = full[i] && !main[i] ? 1 : 0;
  const bands = ctx.summary.bands || [];
  const total = Math.trunc(Number(ctx.summary.floors) || bands.length || 0);
  const info = { mode, total };
  let sel = null, floorEdit = false;
  if (ctx.userMask) {
    info.mode = 'mask';
    sel = andMask(ctx.userMask, main);
    if (mode === 'floors' && scope.floors && scope.floors.length) sel = andMask(sel, floorsMask(main, A.v, bands, scope.floors, h, w));
  } else if (mode === 'floors' && Array.isArray(scope.floors) && scope.floors.length) {
    sel = facadeOnly(floorsMask(main, A.v, bands, scope.floors, h, w), A, h, w);
    floorEdit = process.env.FLOOR_EDGE !== 'off';
    info.floors = floorIndices(scope.floors, bands.length);
  } else if (mode === 'zones' && Array.isArray(scope.zones) && scope.zones.length) {
    sel = new Uint8Array(n);
    for (const z of scope.zones) if (ctx.zones[z]) for (let i = 0; i < n; i++) if (ctx.zones[z][i]) sel[i] = 1;
    info.zones = scope.zones.filter((z) => ctx.zones[z]);
    sel = andMask(morph(sel, h, w, 'close', Math.trunc(0.02 * diag)), main);
  }
  let zone, align, box;
  if (sel === null || np.count(sel) < 0.002 * n) {
    info.mode = 'all';
    zone = notMask(morph(others, h, w, 'dilate', Math.max(1, Math.trunc(0.003 * diag))));
    align = andMask(notMask(morph(main, h, w, 'dilate', Math.trunc(0.02 * diag))), notMask(others));
    box = maskBbox1000(main, h, w);
  } else {
    const openAir = notMask(full);
    // a floor edit has no margin of open air: nothing is drawn where the photo shows sky or a neighbour
    zone = floorEdit ? sel : orMask(sel, andMask(morph(sel, h, w, 'dilate', Math.trunc(0.012 * diag)), openAir));
    zone = orMask(zone, morph(region.cleanup, h, w, 'dilate', Math.trunc(0.004 * diag)));
    align = notMask(morph(zone, h, w, 'dilate', Math.trunc(0.01 * diag)));
    // Judge camera drift on the surroundings: floors that were not chosen are the photo's own pixels anyway
    const around = andMask(align, notMask(morph(main, h, w, 'dilate', Math.trunc(0.01 * diag))));
    if (np.count(around) >= 0.05 * n) align = around;
    box = maskBbox1000(sel, h, w);
  }
  if (np.count(align) < 0.02 * n) align = new Uint8Array(n).fill(1); // little is kept: align on everything
  info.box = box;
  const comps = componentList(others, h, w, Math.trunc(0.01 * n));
  const keepBoxes = [];
  for (const it of comps.items) {
    const m = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (comps.cc[i] === it.id) m[i] = 1;
    const b = maskBbox1000(m, h, w);
    if (b) keepBoxes.push(b);
  }
  info.keep_boxes = keepBoxes.slice(0, 3);
  return { zone, align, scope: info, region };
}

/** A work-grid mask as a smooth 0..1 blend weight at canvas size (bilinear upsampling, then a Gaussian edge). The plain
 *  Gaussian edge spreads half outside the mask. With `inward` (ALPHA_INWARD) the edge lies wholly inside it: the weight is
 *  exactly 0 outside, so no generated pixel passes the scope. The zone is shrunk by 2 x feather before the blur, which leaves
 *  a step of about 2% where the weight is cut (shrinking by 1 x feather would leave about 16%). The image border does not
 *  shrink the zone. Parts of a zone thinner than about 4 x feather keep the photo. */
export function softAlpha(mask, h, w, W, H, feather, inward = false) {
  const f = Float32Array.from(mask);
  let a = cv.resize(f, h, w, 1, W, H, 'linear', 'f32');
  let zone = null;
  if (inward) {
    zone = new Uint8Array(a.length); // the zone as the canvas sees it: more than half covered
    for (let i = 0; i < a.length; i++) zone[i] = a[i] > 0.5 ? 1 : 0;
    a = Float32Array.from(feather > 0 ? cv.erodeDisk(zone, H, W, Math.ceil(2 * feather)) : zone);
  }
  if (feather > 0) a = cv.gaussF32(a, H, W, feather);
  for (let i = 0; i < a.length; i++) a[i] = zone && !zone[i] ? 0 : Math.min(1, Math.max(0, a[i]));
  return a;
}

export function blend(gen, photo, alpha) {
  const out = new Uint8Array(gen.length);
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i];
    for (let c = 0; c < 3; c++) {
      const v = f32(gen[3 * i + c] * a + photo[3 * i + c] * f32(1.0 - a)) + 0.5;
      out[3 * i + c] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  return out;
}

// ---------------------------------------------------------------- composite (v3 Phase 5: no halo against the sky)
// An image model repaints a loose, blocky patch around the building it edits, and its sky there is paler (or deeper) than the
// photo's. So a render may supply building pixels only, and the sky outside the building is always the photo's.

/** The sky outside the building: sky-labelled areas that reach beyond the building mask. Sky seen only through the building (the
 *  open bays of an unfinished frame) is part of the building, which a design may close. */
export function outerSky(labels, building, h, w) {
  const sky = np.eqLabel(labels, SKY);
  const { labels: part } = cv.components(sky, h, w, 4);
  const reaches = new Set();
  for (let i = 0; i < sky.length; i++) if (sky[i] && !building[i]) reaches.add(part[i]);
  const out = new Uint8Array(sky.length);
  for (let i = 0; i < sky.length; i++) out[i] = sky[i] && reaches.has(part[i]) ? 1 : 0;
  return out;
}

/** What a render may supply: the main building's own pixels inside the render zone, plus the vehicles and people the brief asked
 *  to remove; never the outer sky. Nothing is dilated past the building's outline. A removal patch that touches the sky (a mobile
 *  crane with its boom against it) is left alone: it could only go with the render's sky, and half removed it looks broken.
 *  Work grid: { zone, sky, free } (`free` = tightNeighbours). */
export function compositeZone(ctx, rz) {
  const { A, h, w } = ctx;
  const sky = outerSky(A.labels, A.building, h, w);
  const gone = np.and(morph(rz.region.cleanup, h, w, 'dilate', Math.max(1, Math.trunc(0.004 * Math.hypot(h, w)))), np.not(sky));
  const bySky = morph(sky, h, w, 'dilate', 1), { labels: patch } = cv.components(gone, h, w, 8), against = new Set();
  for (let i = 0; i < gone.length; i++) if (gone[i] && bySky[i]) against.add(patch[i]);
  const zone = new Uint8Array(h * w);
  for (let i = 0; i < zone.length; i++) zone[i] = rz.zone[i] && !sky[i] && (A.building[i] || (gone[i] && !against.has(patch[i]))) ? 1 : 0;
  return { zone, sky, free: tightNeighbours(ctx, zone, sky) };
}

// A removal patch keeps the wide edge (the render's repair has to fade into the photo) for about this many work pixels around it:
// the wide edge reaches 4 x feather canvas pixels in, about 9 work pixels.
const PATCH_SOFT = 12;

/** What the building meets that is not building, where the composite edge is tight: the outer sky, and everything outside the zone
 *  that is not the main building's own wall (ground, objects in front of it, trees, other buildings with the margin renderZone
 *  keeps around them). Not what the zone meets inside the building (a floors or painted scope: the new wall fades into the old
 *  one) and not around a removal patch. Work grid. */
export function tightNeighbours(ctx, zone, sky) {
  const { A, h, w } = ctx, n = h * w;
  const full = A.building_all || A.building, others = new Uint8Array(n), patches = new Uint8Array(n);
  for (let i = 0; i < n; i++) { others[i] = full[i] && !A.building[i] ? 1 : 0; patches[i] = zone[i] && !A.building[i] ? 1 : 0; }
  const margin = np.count(others) ? morph(others, h, w, 'dilate', Math.max(1, Math.trunc(0.003 * Math.hypot(h, w))) + 1) : others;
  const soft = np.count(patches) ? morph(patches, h, w, 'dilate', PATCH_SOFT) : patches;
  const free = new Uint8Array(n);
  for (let i = 0; i < n; i++) free[i] = sky[i] || (!zone[i] && (!A.building[i] || margin[i]) && !soft[i]) ? 1 : 0;
  return free;
}

/** The blend weight of a composite at canvas size: the usual soft edge (see softAlpha), and against `free` (the sky, and with
 *  `inward` everything tightNeighbours finds) a tight one, about a pixel of anti-aliasing, so that the wide edge does not leave
 *  a rim of the old building along the outline. Exactly 0 on `free` and, with `inward`, wherever the nearest work pixel is
 *  outside the zone. Pass the outer sky as `free` for the earlier edge, which was tight against the sky only. */
export function compositeAlpha(zone, free, h, w, W, H, feather, inward) {
  const a = inward ? softAlpha(np.or(zone, free), h, w, W, H, feather, true) : softAlpha(zone, h, w, W, H, feather);
  const at = (mask) => cv.resizeTo(mask, h, w, 1, W, H, true);
  const clear = softAlpha(np.not(free), h, w, W, H, 0.6), freeAt = at(free), zoneAt = inward ? at(zone) : null;
  for (let i = 0; i < a.length; i++) a[i] = freeAt[i] || (zoneAt && !zoneAt[i]) ? 0 : Math.min(a[i], clear[i]);
  return a;
}

// At the sky edge: a channel difference between photo and render above SKY_SAME is not "the same sky", and one of SKY_KEPT or
// less means the model left that sky as it was (it repaints only a patch, in more than one shade). The render's sky is followed
// into the outline while neighbouring pixels differ by at most SKY_STEP and stay within SKY_NEAR (per channel, roughly) of the
// repainted sky around; within SKY_SOFT a pixel in the thin edge band is partly corrected.
const SKY_SAME = 90, SKY_KEPT = 6, SKY_STEP = 6, SKY_NEAR = 32, SKY_SOFT = 24;

/** Exposure and colour at the sky edge, all at canvas size, measured on sky just outside the zone, where photo and render should
 *  show the same sky. Inside the outline: (1) the render's own sky left there (the new building is narrower than an old crane or
 *  scaffold), followed from the edge, takes the photo's sky colour nearby; (2) in a thin band along the edge, pixels that partly
 *  look like it move toward it by the photo - render difference. New cladding is not pulled toward the colours around it.
 *  Returns a corrected copy. */
export function matchSkyEdge(gen, photo, zone, sky, W, H) {
  const diag = Math.hypot(W, H), reach = Math.max(4, Math.round(0.008 * diag)), depth = Math.max(reach, Math.round(0.04 * diag));
  const toZone = cv.distanceToZero(np.not(zone), H, W), toSky = cv.distanceToZero(np.not(sky), H, W);
  const k = Math.max(1, Math.round(reach / 4)), gw = Math.ceil(W / k), gh = Math.ceil(H / k); // measured on a k times smaller grid
  const repainted = (i) => {
    const apart = Math.max(...[0, 1, 2].map((c) => Math.abs(photo[3 * i + c] - gen[3 * i + c])));
    return apart > SKY_KEPT && apart <= SKY_SAME;
  };
  // [0] count and [1..3] the photo's sky over all the sky near the zone; over the repainted part of it, [4] count,
  // [5..7] photo - render and [8..10] the render
  const sums = Array.from({ length: 11 }, () => new Float32Array(gw * gh));
  for (let y = 0, i = 0; y < H; y++) {
    for (let x = 0; x < W; x++, i++) {
      if (!sky[i] || toZone[i] > reach) continue;
      const g = Math.floor(y / k) * gw + Math.floor(x / k), paint = repainted(i);
      sums[0][g] += 1;
      if (paint) sums[4][g] += 1;
      for (let c = 0; c < 3; c++) {
        sums[1 + c][g] += photo[3 * i + c];
        if (paint) { sums[5 + c][g] += photo[3 * i + c] - gen[3 * i + c]; sums[8 + c][g] += gen[3 * i + c]; }
      }
    }
  }
  const smooth = sums.map((s) => cv.gaussF32(s, gh, gw, Math.max(1, (2 * reach) / k)));
  const at = (plane, fx, fy) => { // bilinear sample of a small-grid plane
    const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1), tx = fx - x0, ty = fy - y0;
    return (plane[y0 * gw + x0] * (1 - tx) + plane[y0 * gw + x1] * tx) * (1 - ty) + (plane[y1 * gw + x0] * (1 - tx) + plane[y1 * gw + x1] * tx) * ty;
  };
  // the sky near pixel i: { fx, fy, n (all sky), m (repainted), far = mean squared channel distance from the repainted sky }
  const local = (i) => {
    const x = i % W, y = (i - x) / W;
    const fx = clamp((x + 0.5) / k - 0.5, 0, gw - 1), fy = clamp((y + 0.5) / k - 0.5, 0, gh - 1);
    const n = at(smooth[0], fx, fy), m = at(smooth[4], fx, fy);
    if (n < 1e-3 || m < 1e-3) return null; // no repainted sky measured nearby
    let far = 0;
    for (let c = 0; c < 3; c++) far += (gen[3 * i + c] - at(smooth[8 + c], fx, fy) / m) ** 2;
    return { fx, fy, n, m, far: far / 3 };
  };
  // follow the render's sky from the sky edge into the outline, one small step at a time
  const same = new Uint8Array(W * H), queue = [];
  const step = (j, from) => {
    if (sky[j] || same[j] || toSky[j] > depth) return;
    if ([0, 1, 2].some((c) => Math.abs(gen[3 * j + c] - gen[3 * from + c]) > SKY_STEP)) return;
    const l = local(j);
    if (l && l.far <= SKY_NEAR ** 2) { same[j] = 1; queue.push(j); }
  };
  const around = (i) => {
    const x = i % W;
    if (x > 0) step(i - 1, i);
    if (x < W - 1) step(i + 1, i);
    if (i >= W) step(i - W, i);
    if (i < W * (H - 1)) step(i + W, i);
  };
  for (let i = 0; i < W * H; i++) if (sky[i] && repainted(i)) around(i);
  while (queue.length) around(queue.pop());
  const out = Uint8Array.from(gen);
  for (let i = 0; i < W * H; i++) {
    if (sky[i] || !(same[i] || toSky[i] <= reach)) continue;
    const l = local(i);
    if (!l) continue;
    if (same[i]) {
      for (let c = 0; c < 3; c++) out[3 * i + c] = clamp(Math.round(at(smooth[1 + c], l.fx, l.fy) / l.n), 0, 255);
      continue;
    }
    const t = Math.min(1, 2 * (1 - toSky[i] / reach)) * Math.exp(-l.far / (2 * SKY_SOFT ** 2)); // full, then fading inward
    for (let c = 0; c < 3; c++) out[3 * i + c] = clamp(Math.round(gen[3 * i + c] + (t * at(smooth[5 + c], l.fx, l.fy)) / l.m), 0, 255);
  }
  return out;
}

/** One render onto the photo, both at canvas size: aligned, matched at the sky edge, blended inside compositeZone.
 *  `rz` = renderZone(). Returns { out, alpha, ncc }. */
export function compositeRender(ctx, rz, photo, gen, inward) {
  const { w: W, h: H } = photo;
  const keep = cv.resizeTo(rz.align, ctx.h, ctx.w, 1, W, H, true);
  const { img: aligned, ncc } = eccAlign(gen, photo.data, keep, W, H);
  const { zone, sky, free } = compositeZone(ctx, rz);
  const alpha = compositeAlpha(zone, inward ? free : sky, ctx.h, ctx.w, W, H, Math.max(1.5, 0.0012 * Math.hypot(W, H)), inward);
  const up = (mask) => cv.resizeTo(mask, ctx.h, ctx.w, 1, W, H, true);
  const matched = matchSkyEdge(aligned, photo.data, up(zone), up(sky), W, H);
  return { out: blend(matched, photo.data, alpha), alpha, ncc };
}

// ---------------------------------------------------------------- alignment
const EYE = [1, 0, 0, 0, 1, 0];
const isEye = (w) => w.every((x, i) => Math.abs(x - EYE[i]) <= 1e-8 + 1e-5 * Math.abs(EYE[i]));

/** ECC-align `gen` to `ref` (both W x H RGB). Matching uses the eroded keep mask; a warp that fits the photo worse than
 *  no warp is never accepted. Returns { img, ncc }. */
export function eccAlign(gen, ref, keep, W, H) {
  const s = Math.min(1.0, 800.0 / Math.max(H, W));
  const sw = Math.max(8, Math.trunc(W * s)), sh = Math.max(8, Math.trunc(H * s));
  const small = (img) => cv.cvtColor(cv.resize(img, H, W, 3, sw, sh, 'linear'), sh, sw, 'gray');
  const g1u = small(ref), g2u = small(gen);
  const g1 = Float32Array.from(g1u, (x) => f32(x / 255)), g2 = Float32Array.from(g2u, (x) => f32(x / 255));
  let km = cv.resize(keep, H, W, 1, sw, sh, 'nearest');
  const ke = cv.morph(km, sh, sw, 'erode', 9);
  if (np.count(ke) > 100) km = ke;
  const useMask = np.count(km) > 100;
  const m = useMask ? km : new Uint8Array(sw * sh).fill(1);

  const nccOf = (imgRgb) => {
    const a = small(imgRgb);
    let ma = 0, mb = 0, c = 0;
    const b = new Float32Array(g1.length);
    for (let i = 0; i < b.length; i++) b[i] = f32(g1[i] * 255);
    for (let i = 0; i < a.length; i++) if (m[i]) { ma += a[i]; mb += b[i]; c++; }
    ma /= c; mb /= c;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < a.length; i++) if (m[i]) { const x = a[i] - ma, y = b[i] - mb; sxy += x * y; sxx += x * x; syy += y * y; }
    return sxy / (Math.sqrt(sxx * syy) + 1e-6);
  };

  let warp = EYE;
  try {
    const r = cv.findTransformECC(g1, g2, sh, sw, useMask ? km : null, 60, 1e-5, 5);
    warp = Array.from(r.warp);
    const linOff = Math.max(Math.abs(warp[0] - 1), Math.abs(warp[1]), Math.abs(warp[3]), Math.abs(warp[4] - 1));
    if (linOff > 0.06 || Math.max(Math.abs(warp[2]), Math.abs(warp[5])) > 0.06 * Math.max(sw, sh)) warp = EYE;
  } catch { warp = EYE; } // cv2.error: ECC did not converge
  if (isEye(warp)) return { img: gen, ncc: nccOf(gen) };
  const full = [warp[0], warp[1], warp[2] / s, warp[3], warp[4], warp[5] / s];
  const aligned = cv.warpAffine(gen, H, W, 3, full, W, H, { inverse: true, method: 'cubic', border: 'reflect' });
  const ncc = nccOf(aligned);
  const nccId = nccOf(gen);
  if (nccId >= ncc) return { img: gen, ncc: nccId }; // never accept a warp that matches the photo worse than no warp
  return { img: aligned, ncc };
}

/** cv2 INTER_AREA shrink to a long side of `side` (the Python small_copy), as a raw image; returns the input if smaller. */
export function smallCopy(img, side = 1024) {
  const { data, w, h } = img;
  const s = side / Math.max(h, w);
  if (s >= 1) return img;
  const nw = Math.max(1, pyRound(w * s)), nh = Math.max(1, pyRound(h * s));
  return { data: cv.resizeTo(data, h, w, 3, nw, nh), w: nw, h: nh, c: 3 };
}
