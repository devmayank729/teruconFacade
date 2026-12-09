// Parity with the Python perception code. The goldens (test/golden/perception_*.npz, gen_perception.py) hold the input
// pixels and Python's outputs for three synthetic facades, so any difference below is a porting difference.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNpz } from '../src/npz.js';
import { initCv } from '../src/vision/cv.js';
import * as P from '../src/vision/perception.js';
import * as np from '../src/vision/np.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden');
const META = JSON.parse(fs.readFileSync(path.join(dir, 'perception_meta.json'), 'utf8'));
before(async () => { await initCv(); });

const load = (k) => loadNpz(fs.readFileSync(path.join(dir, `perception_${k}.npz`)));
const diffCount = (a, b) => { let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; };
const maxAbs = (a, b, pick = null) => { let m = 0; for (let i = 0; i < a.length; i++) { if (pick && !pick[i]) continue; const d = Math.abs(a[i] - b[i]); if (d > m || Number.isNaN(d)) m = Number.isNaN(d) ? Infinity : d; } return m; };

for (const k of Object.keys(META)) {
  const g = load(k);
  const [h, w] = g.img.shape;
  const img = { data: g.img.data, w, h, c: 3 };
  const facts = META[k].facts;

  test(`case ${k}: heuristic labels and building region equal Python`, () => {
    const labels = P.heuristicSemantic(img);
    const bad = diffCount(labels, g.labels.data);
    assert.ok(bad <= labels.length * 0.0005, `${bad} of ${labels.length} label pixels differ`);
    const building = P.buildingRegion(g.labels.data.slice(), h, w);
    assert.ok(diffCount(building, g.building.data) <= building.length * 0.0005, 'building mask');
  });

  test(`case ${k}: read_photo summary, arrays, zones and outline equal Python`, () => {
    const { arrays, summary, zones } = P.readPhoto(img, facts);
    const S = META[k].summary;
    assert.equal(summary.floors, S.floors);
    assert.equal(summary.windows, S.windows, 'window count');
    assert.equal(summary.doors, S.doors, 'door count');
    assert.ok(Math.abs(summary.width_m - S.width_m) < 0.05, `width ${summary.width_m} vs ${S.width_m}`);
    assert.ok(Math.abs(summary.height_m - S.height_m) < 0.05, `height ${summary.height_m} vs ${S.height_m}`);
    assert.ok(Math.abs(summary.scale - S.scale) < 1e-3 * Math.max(1, S.scale), 'scale');
    assert.equal(summary.scale_confident, S.scale_confident);
    assert.deepEqual(summary.scale_sources.map((s) => s.name), S.scale_sources.map((s) => s.name));
    summary.bands.forEach((b, i) => b.forEach((v, j) => assert.ok(Math.abs(v - S.bands[i][j]) < 0.05, `band ${i}`)));
    assert.deepEqual(summary.issues.map((i) => i.code), S.issues.map((i) => i.code));
    for (const z of Object.keys(S.zone_area_m2)) assert.ok(Math.abs(summary.zone_area_m2[z] - S.zone_area_m2[z]) <= Math.max(1.0, 0.03 * S.zone_area_m2[z]), `zone area ${z}: ${summary.zone_area_m2[z]} vs ${S.zone_area_m2[z]}`);
    assert.ok(Math.abs(summary.glazing_area_m2 - S.glazing_area_m2) <= Math.max(1.0, 0.03 * S.glazing_area_m2), 'glazing area');
    assert.ok(maxAbs(arrays.v, g.v.data) < 0.05, 'V');
    assert.ok(maxAbs(arrays.u, g.u.data) < 0.05, 'U');
    assert.ok(maxAbs(arrays.area, g.area.data) < 1e-4, 'area map');
    assert.ok(maxAbs(arrays.shading, g.shading.data) < 0.02, 'shading');
    for (const z of Object.keys(zones)) assert.ok(diffCount(zones[z], g['zone_' + z].data) <= zones[z].length * 0.001, `zone ${z}`);
    const rgba = P.outlineRgba(zones, arrays.labels, h, w);
    assert.ok(diffCount(rgba, g.outline.data) <= rgba.length * 0.002, 'outline overlay');
  });

  test(`case ${k}: main building, floor masks, width, levels and level_heights equal Python`, () => {
    const main = P.mainBuildingMask(g.building.data, h, w);
    assert.equal(diffCount(main, g.main.data), 0, 'main building mask');
    const bands = META[k].summary.bands;
    const fm = P.floorMasks(g.building.data, g.v.data, bands);
    fm.forEach((m, i) => assert.ok(diffCount(m, g[`floor_${i}`].data) <= m.length * 0.0005, `floor mask ${i}`));
    const bw = P.buildingWidth(g.u.data, main);
    if (META[k].width === null) assert.equal(bw, null);
    else assert.ok(Math.abs(bw - META[k].width) < 0.05, `width ${bw} vs ${META[k].width}`);
    const bl = P.buildingLevels(main, g.v.data, h, w);
    if (META[k].levels === null) assert.equal(bl, null);
    else bl.forEach((v, i) => assert.ok(Math.abs(v - META[k].levels[i]) < 0.1, `levels ${bl} vs ${META[k].levels}`));
    const lv = P.levelHeights(g.V2.data, main, h, w);
    const fin = main.map((m, i) => (m && Number.isFinite(g.LV.data[i]) ? 1 : 0));
    const err = maxAbs(lv, g.LV.data, fin);
    assert.ok(err < 0.05, `level_heights differs from Python by up to ${err} m`);
    // and it really repaired the 2 m plane-switch artifact
    assert.ok(maxAbs(lv, g.v.data, fin) < 0.25, 'artifact repaired');
  });
}

test('percentile / median follow NumPy', () => {
  assert.equal(np.median(Float64Array.from([1, 2, 3, 4])), 2.5);
  assert.equal(np.percentile(Float64Array.from([0, 10, 20, 30, 40]), 25), 10);
  assert.equal(np.percentile(Float64Array.from([1, 2, NaN, 4]), 50), 2);
  const [gy, gx] = np.gradient2d(Float32Array.from([1, 2, 4, 8, 9, 7]), 2, 3);
  assert.deepEqual(Array.from(gx), [1, 1.5, 2, 1, -0.5, -2]);
  assert.deepEqual(Array.from(gy), [7, 7, 3, 7, 7, 3]);
});
