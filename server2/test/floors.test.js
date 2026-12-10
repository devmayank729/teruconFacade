// Floor reading (src/vision/floors.js): the count and the floor lines measured from the photo, fused with Gemini's storeys.
// Cases: synthetic facades on the heuristic path (no metric geometry), the same facade seen obliquely with the camera
// tilted up (homography), metric geometry as the GPU endpoint returns it, and two photos of an unfinished building
// (stilt / brick ground floor, two clad floors, an open concrete frame on top: G+3, 4 floors) with hand-marked slabs.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initCv, cvtColor } from '../src/vision/cv.js';
import { loadRgb, toJpeg } from '../src/vision/image.js';
import * as P from '../src/vision/perception.js';
import * as F from '../src/vision/floors.js';
import { syntheticFacade } from '../src/vision/synthetic.js';
import { tasks } from '../src/vision/tasks.js';
import { buildCtx, MAX_FLOORS, MAX_USER_FLOORS } from '../src/vision/render.js';
import { loadNpz } from '../src/npz.js';
import { Gemini } from '../src/providers/gemini.js';

const fx = (n) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n);
before(async () => { await initCv(); });

/** Heuristic read + floor read of an RGB image. */
function read(img, facts = {}, metricV = null) {
  const { w, h } = img;
  const { arrays: A, summary } = P.readPhoto(img, facts);
  if (metricV) summary.used = { ...summary.used, geometry: 'moge' };
  const gray8 = cvtColor(img.data, h, w, 'gray');
  const fr = F.readFloors({ gray8, labels: A.labels, building: A.building, u: A.u, v: metricV || A.v, summary, facts, h, w });
  return { fr, V: fr.V || metricV || A.v, A, summary };
}

/** Row at column x where the height field is closest to `level` (inside the main building). */
function rowAt(V, main, w, h, x, level) {
  let best = -1, bd = Infinity;
  for (let y = 0; y < h; y++) { const i = y * w + x; if (!main[i]) continue; const d = Math.abs(V[i] - level); if (d < bd) { bd = d; best = y; } }
  return best;
}

/** The synthetic facade's geometry (see synthetic.js): metres per pixel, ground row, storey in pixels, x range. */
function synthGeometry(floors, widthM, w, h) {
  const heightM = floors * 3.1 + 0.9;
  const mpp = Math.max(widthM / (w * 0.7), heightM / (h * 0.78));
  const bw = Math.trunc(widthM / mpp);
  return { mpp, y1: Math.trunc(h * 0.92), storeyPx: 3.1 / mpp, x0: Math.trunc((w - bw) / 2), bw };
}

test('synthetic facades, no Gemini, no metric geometry: exact count and floor lines on the floors (2-8 storeys)', () => {
  const w = 1200, h = 900;
  for (const floors of [2, 3, 4, 5, 6, 8]) {
    const widthM = 4.0 + 3.2 * Math.max(2, Math.min(floors, 5));
    const { fr, V } = read(syntheticFacade(floors, widthM, w, h, floors, floors % 2 === 0));
    assert.equal(fr.floors, floors, `synthetic ${floors}: counted ${fr.floors}`);
    const g = synthGeometry(floors, widthM, w, h);
    const levels = fr.levels.map((l) => l / fr.scale);
    const xc = g.x0 + (g.bw >> 1);
    for (let f = 1; f < floors; f++) {
      const truth = g.y1 - Math.trunc((f * 3.1) / g.mpp);
      const got = rowAt(V, fr.main, w, h, xc, levels[f]);
      assert.ok(Math.abs(got - truth) <= 0.15 * g.storeyPx, `synthetic ${floors}, floor line ${f}: row ${got}, truth ${truth}`);
    }
    if (floors >= 3) { // the metres come from the measured storey (3.1 m prior), not from an assumed count
      assert.ok(Math.abs(fr.floor_height_m - 3.1) < 0.25, `synthetic ${floors}: typical storey ${fr.floor_height_m} m`);
    }
  }
});

// ---- an oblique view with the camera looking up: floor lines must follow the sloped slabs
function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  return [...solve(A, b), 1];
}
const applyH = (H, x, y) => { const d = H[6] * x + H[7] * y + H[8]; return [(H[0] * x + H[1] * y + H[2]) / d, (H[3] * x + H[4] * y + H[5]) / d]; };
function warp(img, Hinv, w, h) {
  const out = new Uint8Array(w * h * 3);
  const g = (xx, yy, c) => img.data[3 * (Math.min(img.h - 1, Math.max(0, yy)) * img.w + Math.min(img.w - 1, Math.max(0, xx))) + c];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [sx, sy] = applyH(Hinv, x, y);
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      for (let c = 0; c < 3; c++) {
        out[3 * (y * w + x) + c] = (g(x0, y0, c) * (1 - fx) + g(x0 + 1, y0, c) * fx) * (1 - fy) + (g(x0, y0 + 1, c) * (1 - fx) + g(x0 + 1, y0 + 1, c) * fx) * fy;
      }
    }
  }
  return { data: out, w, h, c: 3 };
}

test('oblique view, camera tilted up: exact count and floor lines that follow the sloped slabs across the facade', () => {
  const w = 1200, h = 900;
  const rect = [[0, 0], [w, 0], [w, h], [0, h]], quad = [[30, -10], [w - 120, 90], [w - 60, h - 40], [10, h + 5]];
  const Hm = homography(rect, quad), Hinv = homography(quad, rect);
  for (const floors of [4, 6]) {
    const img = warp(syntheticFacade(floors, 14.0, w, h, 1, false), Hinv, w, h);
    const { fr, V } = read(img);
    assert.equal(fr.floors, floors, `oblique ${floors}: counted ${fr.floors}`);
    assert.ok(fr.rectify, 'the height field was rebuilt along the slab lines');
    const g = synthGeometry(floors, 14.0, w, h);
    const levels = fr.levels.map((l) => l / fr.scale);
    for (let f = 1; f < floors; f++) {
      const sy = g.y1 - Math.trunc((f * 3.1) / g.mpp);
      const rows = [0.15, 0.5, 0.85].map((t) => {
        const [tx, ty] = applyH(Hm, g.x0 + t * g.bw, sy);
        return { truth: ty, got: rowAt(V, fr.main, w, h, Math.round(tx), levels[f]) };
      });
      for (const r of rows) assert.ok(Math.abs(r.got - r.truth) <= 0.12 * g.storeyPx, `oblique ${floors}, line ${f}: row ${r.got}, truth ${r.truth.toFixed(0)}`);
      // the slope itself: the line's rise from the left of the facade to the right matches the slab's
      const rise = rows[2].got - rows[0].got, trueRise = rows[2].truth - rows[0].truth;
      assert.ok(Math.abs(rise - trueRise) <= 0.08 * g.storeyPx, `oblique ${floors}, line ${f}: rise ${rise}, true ${trueRise.toFixed(0)}`);
    }
  }
});

test('metric geometry (as from the GPU endpoint): count, floor levels in metres, and Gemini checked against the slabs', () => {
  const w = 1200, h = 900;
  for (const floors of [3, 4, 6, 8]) {
    const widthM = 4.0 + 3.2 * Math.max(2, Math.min(floors, 5));
    const img = syntheticFacade(floors, widthM, w, h, floors, false);
    const g = synthGeometry(floors, widthM, w, h);
    const V = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) V[y * w + x] = (g.y1 - y) * g.mpp;
    const alone = read(img, {}, V).fr;
    assert.equal(alone.floors, floors);
    assert.equal(alone.scale, 1, 'metric geometry keeps its own scale');
    for (let f = 1; f < floors; f++) assert.ok(Math.abs(alone.levels[f] - 3.1 * f) < 0.2, `metric ${floors}: level ${f} at ${alone.levels[f].toFixed(2)} m`);
    const agree = read(img, { floors, floors_confidence: 0.9 }, V).fr;
    assert.equal(agree.floors, floors);
    assert.ok(agree.floors_confidence >= 0.85 && agree.floors_source === 'gemini+geometry', JSON.stringify(agree.floors_source));
    assert.ok(!agree.issues.some((i) => i.code === 'floors_unsure'));
    const wrong = read(img, { floors: floors + 1, floors_confidence: 0.9 }, V).fr; // one storey too many: the slabs say otherwise
    assert.equal(wrong.floors, floors);
    assert.ok(wrong.issues.some((i) => i.code === 'floors_unsure'), 'a disagreement is flagged for the user to check');
    // a metric scale 30% off either way (monocular depth can be) must not change the count or overrule a right Gemini
    for (const k of [0.7, 1.3]) {
      const Vk = Float32Array.from(V, (x) => x * k);
      const fr = read(img, { floors, floors_confidence: 0.9 }, Vk).fr;
      assert.equal(fr.floors, floors, `metric ${floors}, scale x${k}: ${fr.floors} (${fr.floors_source})`);
      assert.equal(fr.floors_source, 'gemini+geometry');
    }
  }
});

// Hand-marked slab bands at the main building's centre column (rows of the fixture): ground / 1st, 1st / 2nd, 2nd / 3rd.
const SITE = {
  'site_corner_g3.jpg': [[380, 422], [222, 268], [75, 128]],
  'site_front_g3.jpg': [[458, 495], [300, 342], [160, 205]],
};

test('photos of an unfinished building (G+3 with an open frame on top): 4 floors, lines on the slabs', async () => {
  for (const [name, bands] of Object.entries(SITE)) {
    const img = await loadRgb(fs.readFileSync(fx(name)), 1600);
    const { w, h } = img;
    const alone = read(img);
    assert.equal(alone.fr.floors, 4, `${name}: counted ${alone.fr.floors} without Gemini`);
    const levels = alone.fr.levels.map((l) => l / alone.fr.scale);
    const cols = P.mainBuildingMask(alone.A.building, h, w);
    const xs = [];
    for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) if (cols[y * w + x]) { xs.push(x); break; }
    const xc = xs[xs.length >> 1];
    bands.forEach(([lo, hi], i) => {
      const row = rowAt(alone.V, alone.fr.main, w, h, xc, levels[i + 1]);
      assert.ok(row >= lo && row <= hi, `${name}: floor line ${i + 1} at row ${row}, slab at ${lo}-${hi}`);
    });
    const agree = read(img, { floors: 4, floors_confidence: 0.8 }).fr;
    assert.equal(agree.floors, 4);
    assert.ok(agree.floors_confidence >= 0.75 && agree.floors_source === 'gemini+geometry', `${name}: ${agree.floors_confidence} ${agree.floors_source}`);
    const tooMany = read(img, { floors: 5, floors_confidence: 0.8 }).fr;
    assert.ok(tooMany.floors_confidence < 0.6 && tooMany.issues.some((i) => i.code === 'floors_unsure'), `${name}: 5 against 4 slabs must be flagged`);
  }
  // Gemini one short on the corner view: the slab lines clearly show a fourth storey
  const corner = read(await loadRgb(fs.readFileSync(fx('site_corner_g3.jpg')), 1600), { floors: 3, floors_confidence: 0.8 }).fr;
  assert.equal(corner.floors, 4);
  assert.equal(corner.floors_source, 'geometry');
});

test('Gemini storey boxes become floor boundaries on the height field, and pull the lines towards them', () => {
  const w = 1200, h = 900, floors = 4, widthM = 14.0;
  const img = syntheticFacade(floors, widthM, w, h, 2, false);
  const g = synthGeometry(floors, widthM, w, h);
  const V = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) V[y * w + x] = (g.y1 - y) * g.mpp;
  const main = new Uint8Array(w * h).fill(1);
  const yn = (f) => Math.round(((g.y1 - (f * 3.1) / g.mpp) / h) * 1000);
  const xa = Math.round((g.x0 / w) * 1000), xb = Math.round(((g.x0 + g.bw) / w) * 1000);
  const storeys = [0, 1, 2, 3].map((f) => ({ kind: f ? 'floor' : 'ground', counted: true, box_2d: [yn(f + 1), xa, yn(f), xb] }));
  const b = F.geminiBoundaries({ storeys }, V, main, h, w);
  assert.equal(b.length, 3);
  b.forEach((v, i) => assert.ok(Math.abs(v - 3.1 * (i + 1)) < 0.1, `boundary ${i + 1} at ${v.toFixed(2)} m`));
});

test('the floor-read task rewrites the arrays of a heuristic read, redraws the outline, and renders keep its bands', async () => {
  const w = 1200, h = 900, floors = 5;
  const img = syntheticFacade(floors, 16.0, w, h, 4, true);
  const workJpeg = await toJpeg(img.data, w, h, 95);
  const r = await tasks.readPhoto({ workJpeg, facts: {} });
  const st = await tasks.readFloors({ workJpeg, npz: Buffer.from(r.npz), summary: r.summary });
  assert.equal(st.error, null);
  assert.ok(st.share > 0.1 && st.width > 5);
  assert.equal(st.summary.floors, floors);
  assert.equal(st.summary.floor_levels.length, floors + 1);
  assert.equal(st.summary.bands.length, floors);
  assert.ok(st.npz && st.outline, 'a heuristic read gets a rebuilt height field and an outline with floor lines');
  const a = loadNpz(Buffer.from(st.npz));
  assert.deepEqual(a.v.shape, [h, w]);
  // a render context keeps the measured bands for the same count ...
  const base = { workJpeg, npz: Buffer.from(st.npz), summary: st.summary, maskPng: null };
  const ctx = await buildCtx({ ...base, brief: { floors: { value: floors, confirmed: true } } });
  assert.deepEqual(ctx.summary.bands.map((b) => b.map((x) => +x.toFixed(4))), st.summary.bands.map((b) => b.map((x) => +x.toFixed(4))));
  // ... and re-fits a count the user entered to this photo's own lines (not an even split of the height)
  const ctx4 = await buildCtx({ ...base, brief: { floors: { value: 4, confirmed: true } } });
  assert.equal(ctx4.summary.bands.length, 4);
  assert.equal(ctx4.summary.floor_levels.length, 5);
  // a width the user entered rescales the measured lines with the arrays
  const ctxW = await buildCtx({ ...base, brief: { floors: { value: floors, confirmed: true }, width_m: st.summary.width_m * 2 } });
  assert.ok(Math.abs(ctxW.summary.floor_levels[2] / st.summary.floor_levels[2] - 2) < 0.02);
});

test('the floor count a user confirms is capped at 13 (the studio\'s limit); the photo reader\'s own bound stays 60', async () => {
  const w = 1200, h = 900;
  const workJpeg = await toJpeg(syntheticFacade(5, 16.0, w, h, 4, true).data, w, h, 95);
  const r = await tasks.readPhoto({ workJpeg, facts: {} });
  const st = await tasks.readFloors({ workJpeg, npz: Buffer.from(r.npz), summary: r.summary });
  const base = { workJpeg, npz: Buffer.from(st.npz), summary: st.summary, maskPng: null };
  const floorsFor = async (value) => (await buildCtx({ ...base, brief: { floors: { value, confirmed: true } } })).summary.floors;
  assert.equal(await floorsFor(5), 5, 'a normal count is kept');
  assert.equal(await floorsFor(13), 13);
  assert.equal(await floorsFor(14), 13);
  assert.equal(await floorsFor(40), 13);
  assert.equal(await floorsFor(100000), 13);
  assert.equal(MAX_USER_FLOORS, 13);
  assert.equal(MAX_FLOORS, 60, 'what a photo can show is not the studio limit');
});

test('Gemini scene facts: storeys checked, counted by the rule, floors taken from the list', () => {
  const out = Gemini.cleanSceneFacts({
    is_building_exterior: true, floors: 6, floors_confidence: 1.7, top_cut_off: 'yes',
    storeys: [
      { kind: 'plinth', counted: true, box_2d: [930, 100, 980, 900] },
      { kind: 'stilt', counted: false, box_2d: [760, 100, 930, 900] },
      { kind: 'floor', counted: true, box_2d: [560, 100, 760, 900] },
      { kind: 'floor', counted: true, box_2d: [380, 100, 560, -40] },
      { kind: 'open_frame', counted: true, box_2d: [200, 100, 380, 1200] },
      { kind: 'rooftop_structure', counted: true, box_2d: [120, 400, 200, 600] },
      { kind: 'rebar', counted: true, box_2d: 'x' },
      null,
    ],
  });
  assert.deepEqual(out.storeys.map((s) => [s.kind, s.counted]), [
    ['plinth', false], ['stilt', true], ['floor', true], ['floor', true], ['open_frame', true], ['rooftop_structure', false], ['floor', true],
  ]);
  assert.equal(out.storeys[3].box_2d, null, 'an inverted box is dropped');
  assert.deepEqual(out.storeys[4].box_2d, [200, 100, 380, 1000], 'boxes are clamped to the 0-1000 grid');
  assert.equal(out.floors, 5, 'floors = the counted storeys');
  assert.equal(out.floors_confidence, 1);
  assert.equal('top_cut_off' in out, false);
  assert.deepEqual(out.issues, []);
  assert.equal(Gemini.cleanSceneFacts({ floors: 99 }).floors, 60);
});
