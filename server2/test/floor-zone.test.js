// The render zone of a floors scope: the floor is the strip of the building between its slab lines, poles included (floorzone.js),
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { initCv } from '../src/vision/cv.js';
import { floorsZone, medianSeries } from '../src/vision/floorzone.js';

before(async () => { await initCv(); });

// A 200 x 120 wall, rows 10..109, columns 10..189. Height V = (109 - y) / 10 metres. Floors 0..3 at V < 3, 3..5, 5..7, 7+ (rows
// 80..109, 60..79, 40..59, 10..39). A pole 4 columns wide stands in front of the wall: its own height reads 3 m too high.
const w = 200, h = 120;
const main = new Uint8Array(w * h), V = new Float32Array(w * h).fill(NaN);
for (let y = 10; y < 110; y++) for (let x = 10; x < 190; x++) { main[y * w + x] = 1; V[y * w + x] = (109 - y) / 10; }
const POLE = [100, 101, 102, 103];
for (let y = 10; y < 110; y++) for (const x of POLE) V[y * w + x] += 3;
// a stray patch far above the floor whose height happens to fall in the floor's band
for (let y = 12; y < 16; y++) for (let x = 150; x < 154; x++) V[y * w + x] = 4;
const bands = [[-1e9, 3], [3, 5], [5, 7], [7, 1e9]];
const at = (m, x, y) => m[y * w + x];

test('a floor is the strip between its slab lines: the pole in front of it is inside it, and nothing outside the strip is', () => {
  const z = floorsZone(main, V, bands, [1], h, w);
  for (const x of [20, 99, 104, 180]) for (let y = 62; y < 78; y++) assert.equal(at(z, x, y), 1, `wall ${x},${y}`);
  for (const x of POLE) for (let y = 62; y < 78; y++) assert.equal(at(z, x, y), 1, `pole ${x},${y}`);
  for (const x of [20, 101, 180]) for (const y of [20, 45, 58, 81, 95, 108]) assert.equal(at(z, x, y), 0, `outside the floor ${x},${y}`);
  assert.equal(at(z, 152, 14), 0, 'the stray patch is not part of the floor');
  assert.equal(at(z, 5, 70), 0, 'left of the building');
});

test('the old cut had holes where the pole is and teeth where it crosses the slab lines; the new zone has neither', () => {
  const old = new Uint8Array(w * h);
  for (let p = 0; p < old.length; p++) if (main[p] && V[p] >= 3 && V[p] < 5) old[p] = 1;
  assert.equal(POLE.filter((x) => !at(old, x, 70)).length, POLE.length, 'the per-pixel cut loses the pole');
  let below = 0;
  for (const x of POLE) for (let y = 81; y < 110; y++) below += at(old, x, y);
  assert.ok(below > 0, 'and puts pole pixels in the floor below its strip');
  const z = floorsZone(main, V, bands, [1], h, w);
  for (const x of POLE) for (let y = 81; y < 110; y++) assert.equal(at(z, x, y), 0, 'no tooth below');
});

test('floors that are next to each other are one strip; separate floors are two', () => {
  const z = floorsZone(main, V, bands, [1, 2], h, w);
  for (const y of [45, 60, 75]) assert.equal(at(z, 120, y), 1);
  assert.equal(at(z, 120, 95), 0);
  const two = floorsZone(main, V, bands, [0, 2], h, w);
  assert.equal(at(two, 120, 95), 1);
  assert.equal(at(two, 120, 50), 1);
  assert.equal(at(two, 120, 70), 0, 'the floor between them is left alone');
});

test('too little of the band to read: the zone is the band as it was', () => {
  const m2 = new Uint8Array(w * h), v2 = new Float32Array(w * h).fill(NaN);
  for (let x = 10; x < 14; x++) for (let y = 60; y < 80; y++) { m2[y * w + x] = 1; v2[y * w + x] = 4; }
  const z = floorsZone(m2, v2, bands, [1], h, w);
  assert.equal(z.reduce((s, x) => s + x, 0), 80);
});

test('medianSeries drops a narrow outlier and keeps a step', () => {
  const a = Float64Array.from({ length: 40 }, (_, i) => (i < 20 ? 10 : 30));
  a[8] = 500; a[9] = 500; a[27] = -50;
  const m = medianSeries(a, 7);
  assert.equal(m[8], 10); assert.equal(m[27], 30); assert.equal(m[5], 10); assert.equal(m[34], 30);
});

// ---- the edge clamp: a corner column at another depth must not drag the floor down into the next one
const wall = (shift) => { // the plain wall again, with `shift(x, y)` added to each pixel's height
  const v = new Float32Array(w * h).fill(NaN);
  for (let y = 10; y < 110; y++) for (let x = 10; x < 190; x++) v[y * w + x] = (109 - y) / 10 + shift(x, y);
  return v;
};

test('a narrow tongue of band below the floor (a column at another depth) is cut back to a quarter of a floor; the floor above stays', () => {
  // columns 120..133: rows 80..99 (floor 0 on the plain wall) read 2 m too high, so the band's run there is twice as tall
  const tongue = wall((x, y) => (x >= 120 && x <= 133 && y >= 80 && y <= 99 ? 2 : 0));
  const z = floorsZone(main, tongue, bands, [1], h, w);
  for (const x of [119, 126, 134]) for (let y = 62; y < 78; y++) assert.equal(at(z, x, y), 1, `floor ${x},${y}`);
  for (const x of [126, 130]) for (const y of [90, 95, 99]) assert.equal(at(z, x, y), 0, `the tongue is not floor ${x},${y}`);
  for (const x of [20, 126, 180]) for (const y of [20, 45, 58]) assert.equal(at(z, x, y), 0, `the floor above ${x},${y}`);
});

test('a facade that really steps (half the width, a slab line 8 rows lower) keeps its step', () => {
  const step = wall((x) => (x >= 100 ? 0.8 : 0)); // the right half's band is rows 68..87, the left half's rows 60..79
  const z = floorsZone(main, step, bands, [1], h, w);
  for (const y of [62, 65]) { assert.equal(at(z, 40, y), 1, `left ${y}`); assert.equal(at(z, 160, y), 0, `right ${y}`); }
  for (const y of [82, 85]) { assert.equal(at(z, 40, y), 0, `left ${y}`); assert.equal(at(z, 160, y), 1, `right ${y}`); }
});

test('the clamp only ever shrinks the strip: with it, the zone is a subset of the zone without it, on every fixture', () => {
  const fixtures = {
    pole: V,
    tongue: wall((x, y) => (x >= 120 && x <= 133 && y >= 80 && y <= 99 ? 2 : 0)),
    // the opposite: a narrow part of the band that is much thinner than its neighbours (rows 60..69 of the band read a floor too low)
    notch: wall((x, y) => (x >= 120 && x <= 133 && y >= 60 && y <= 69 ? -2 : 0)),
    step: wall((x) => (x >= 100 ? 0.8 : 0)),
  };
  for (const [name, v] of Object.entries(fixtures)) for (const floors of [[1], [2], [1, 2]]) {
    const on = floorsZone(main, v, bands, floors, h, w), off = floorsZone(main, v, bands, floors, h, w, { clamp: false });
    let grown = 0, shrunk = 0;
    for (let i = 0; i < on.length; i++) { if (on[i] && !off[i]) grown++; if (!on[i] && off[i]) shrunk++; }
    assert.equal(grown, 0, `${name} ${floors}: the clamp added ${grown} px`);
    if (name === 'tongue' && floors.length === 1 && floors[0] === 1) assert.ok(shrunk > 100, `the tongue was cut (${shrunk} px)`);
  }
});
