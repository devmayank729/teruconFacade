// Phase 5, the halo: a render supplies building pixels only; the sky outside the building is the photo's, and the render's
// own sky left just inside the outline is matched to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { initCv } from '../src/vision/cv.js';
import { compositeAlpha, compositeRender, compositeZone, matchSkyEdge, outerSky } from '../src/vision/render.js';
import { CAR, GROUND, SKY, WALL, WINDOW } from '../src/vision/perception.js';

await initCv();

// A work grid of 60 x 40: sky above, ground below, a building block with a see-through bay (sky-labelled, enclosed) and one
// sky-labelled pixel on its left edge that joins the sky outside.
const h = 40, w = 60;
const BLOCK = { top: 10, bottom: 32, left: 20, right: 40 }, BAY = { top: 14, bottom: 18, left: 26, right: 32 }, EDGE = { x: 20, y: 20 };
const within = (r, x, y) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;
const labels = new Uint8Array(w * h), building = new Uint8Array(w * h), car = new Uint8Array(w * h);
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const i = y * w + x;
    labels[i] = y >= 32 ? GROUND : SKY;
    if (within(BLOCK, x, y)) { building[i] = 1; labels[i] = within(BAY, x, y) || (x === EDGE.x && y === EDGE.y) ? SKY : (x % 4 ? WALL : WINDOW); }
    if (y >= 35 && y < 38 && x >= 6 && x < 12) { labels[i] = CAR; car[i] = 1; } // on the ground
    if (y >= 20 && y < 32 && x >= 50 && x < 53) { labels[i] = CAR; car[i] = 1; } // a crane standing up into the sky
  }
}
const all = new Uint8Array(w * h).fill(1);
const ctx = { A: { labels, building }, h, w };
const rz = { zone: all, align: all, region: { cleanup: car } };

test('the outer sky is the sky that reaches past the building; sky seen only through it belongs to the building', () => {
  const sky = outerSky(labels, building, h, w);
  assert.equal(sky[0], 1);
  assert.equal(sky[EDGE.y * w + EDGE.x], 1, 'a sky pixel on the outline joined to the sky outside');
  assert.equal(sky[15 * w + 28], 0, 'sky seen through a bay');
  assert.equal(sky[12 * w + 30], 0, 'a wall');
});

test('the composite zone: the building and the removed vehicle, never the outer sky, nothing grown past the outline', () => {
  const { zone } = compositeZone(ctx, rz);
  assert.equal(zone[15 * w + 28], 1, 'the see-through bay');
  assert.equal(zone[12 * w + 30], 1, 'a wall');
  assert.equal(zone[36 * w + 8], 1, 'the vehicle the brief removes');
  assert.equal(zone[25 * w + 51], 0, 'one against the sky stays: it could only go with the render\'s sky');
  assert.equal(zone[9 * w + 30], 0, 'sky just above the roof');
  assert.equal(zone[EDGE.y * w + EDGE.x], 0);
  assert.equal(zone[20 * w + 19], 0, 'sky just beside the wall');
  assert.equal(zone[35 * w + 50], 0, 'the ground');
  // a scoped render zone that was dilated into open air (renderZone's floors mode) stays inside the building
  const sel = new Uint8Array(w * h);
  for (let y = 8; y < 22; y++) for (let x = 18; x < 42; x++) sel[y * w + x] = 1;
  const scoped = compositeZone(ctx, { zone: sel, align: all, region: { cleanup: new Uint8Array(w * h) } }).zone;
  for (let i = 0; i < scoped.length; i++) assert.ok(!scoped[i] || (building[i] && sel[i]), `pixel ${i}`);
});

const K = 4, H = h * K, W = w * K;
const canvasSky = (x, y) => y < 32 * K && !(x >= BLOCK.left * K && x < BLOCK.right * K && y >= BLOCK.top * K);

for (const inward of [true, false]) {
  test(`blend weight (${inward ? 'inward' : 'plain'} edge): nothing of the render in the outer sky, all of it inside the building`, () => {
    const { zone, sky } = compositeZone(ctx, rz);
    const a = compositeAlpha(zone, sky, h, w, W, H, 3.5, inward);
    let leaked = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) leaked += canvasSky(x, y) && a[y * W + x] > 0 ? 1 : 0;
    assert.equal(leaked, 0);
    assert.equal(a[(26 * K) * W + 30 * K], 1, 'inside the building');
    if (inward) assert.ok(a[(11 * K) * W + 30 * K] > 0.9, 'just under the roof line the wide edge does not trim the building against the sky');
  });
}

// Pictures at canvas size: the photo's sky, a paler sky the model painted, the old wall and the new cladding.
const PHOTO_SKY = [96, 128, 160], PALE_SKY = [150, 180, 210], OLD = [120, 110, 100], NEW = [150, 60, 40];
const paint = (colourAt) => {
  const img = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) img.set(colourAt(x, y), (y * W + x) * 3);
  return img;
};
const px = (img, x, y) => Array.from(img.slice((y * W + x) * 3, (y * W + x) * 3 + 3));
const inBlock = (x, y) => x >= BLOCK.left * K && x < BLOCK.right * K && y >= BLOCK.top * K && y < BLOCK.bottom * K;
const photo = paint((x, y) => (inBlock(x, y) ? OLD : PHOTO_SKY));
// the model drew the building two canvas pixels lower, leaving a strip of its pale sky inside the outline at the roof
const SLIVER = BLOCK.top * K + 1, CLADDING = BLOCK.top * K + 2;
const gen = paint((x, y) => (!inBlock(x, y) || y < CLADDING ? PALE_SKY : NEW));

test('colour match: the render\'s own sky left inside the outline takes the photo\'s colour; new cladding keeps its colour', () => {
  const sky = new Uint8Array(W * H), zone = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { sky[y * W + x] = inBlock(x, y) ? 0 : 1; zone[y * W + x] = inBlock(x, y) ? 1 : 0; }
  const out = matchSkyEdge(gen, photo, zone, sky, W, H);
  const x = 30 * K;
  const before = px(gen, x, SLIVER), after = px(out, x, SLIVER);
  const gap = (a) => a.reduce((s, v, c) => s + Math.abs(v - PHOTO_SKY[c]), 0);
  assert.ok(gap(after) < 0.1 * gap(before), `${before} -> ${after}`);
  assert.deepEqual(px(out, x, CLADDING), NEW, 'cladding in the same band is not tinted');
  assert.deepEqual(px(out, x, 26 * K), NEW, 'deep inside nothing changes');
  assert.deepEqual(px(out, x, 4 * K), PALE_SKY, 'outside the outline is left to the blend, which keeps the photo');
  // a wide strip of the render's sky where the old building reached further than the new one (a crane block, scaffolding):
  // all of it is corrected, however far past the thin band; a patch of the same colour walled off by cladding is not
  const wide = Uint8Array.from(gen);
  for (let y = BLOCK.top * K; y < BLOCK.top * K + 10; y++) for (let x2 = 34 * K; x2 < 38 * K; x2++) wide.set(PALE_SKY, (y * W + x2) * 3);
  for (let y = BLOCK.top * K + 14; y < BLOCK.top * K + 18; y++) for (let x2 = 34 * K; x2 < 38 * K; x2++) wide.set(PALE_SKY, (y * W + x2) * 3);
  // the model's sky is not one shade: it brightens a little further in, in small steps
  for (let y = BLOCK.top * K; y < BLOCK.top * K + 10; y++) {
    for (let x2 = 34 * K; x2 < 38 * K; x2++) wide.set(PALE_SKY.map((v) => v + 3 * (y - BLOCK.top * K)), (y * W + x2) * 3);
  }
  const both = matchSkyEdge(wide, photo, zone, sky, W, H);
  assert.ok(gap(px(both, 36 * K, BLOCK.top * K + 9)) < 0.1 * gap(before), `ten pixels in: ${px(both, 36 * K, BLOCK.top * K + 9)}`);
  assert.deepEqual(px(both, 36 * K, BLOCK.top * K + 16), PALE_SKY, 'sky-coloured but not joined to the sky: left alone');
});

test('a whole composite: every outer-sky pixel is byte for byte the photo\'s, the building is the render\'s', () => {
  const { out, alpha, ncc } = compositeRender(ctx, rz, { data: photo, w: W, h: H }, gen, true);
  let changed = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (canvasSky(x, y) && px(out, x, y).join() !== px(photo, x, y).join()) changed++;
  assert.equal(changed, 0);
  assert.deepEqual(px(out, 30 * K, 26 * K), NEW);
  assert.equal(alpha.length, W * H);
  assert.ok(Number.isFinite(ncc));
});

// ------------------------------------------------------------------ the rim: a tight edge wherever the building meets something that is not building
const FEATHER = 3.5;

test('tight edge against the ground: full weight right up to the outline, where the earlier edge faded over a dozen pixels', () => {
  const { zone, sky, free } = compositeZone(ctx, rz);
  assert.equal(free[34 * w + 30], 1, 'the ground below the block');
  assert.equal(free[26 * w + 30], 0, 'inside the block');
  const tight = compositeAlpha(zone, free, h, w, W, H, FEATHER, true), before = compositeAlpha(zone, sky, h, w, W, H, FEATHER, true);
  const x = 30 * K, y = BLOCK.bottom * K - 3; // three canvas pixels inside the foot of the wall
  assert.ok(tight[y * W + x] > 0.9, `tight: ${tight[y * W + x]}`);
  assert.ok(before[y * W + x] < 0.3, `earlier: ${before[y * W + x]}`);
  for (let yy = BLOCK.bottom * K; yy < H; yy++) assert.equal(tight[yy * W + x], 0, 'nothing of the render below the outline');
});

test('inside the building (a floors scope) the wide edge stays, so new wall fades into old; against the sky the same zone is tight', () => {
  const sel = new Uint8Array(w * h);
  for (let y = 8; y < 22; y++) for (let x = 18; x < 42; x++) sel[y * w + x] = 1;
  const { zone, free } = compositeZone(ctx, { zone: sel, align: all, region: { cleanup: new Uint8Array(w * h) } });
  assert.equal(free[24 * w + 30], 0, 'wall below the scope is building: not a free neighbour');
  const a = compositeAlpha(zone, free, h, w, W, H, FEATHER, true), x = 30 * K;
  assert.ok(a[(22 * K - 3) * W + x] < 0.3, `three pixels above the scope's lower edge: ${a[(22 * K - 3) * W + x]}`);
  assert.ok(a[(BLOCK.top * K + 3) * W + x] > 0.9, `three pixels under the roof line: ${a[(BLOCK.top * K + 3) * W + x]}`);
});

test('a removal patch keeps the wide edge: nothing near it is made tight', () => {
  const { zone, sky, free } = compositeZone(ctx, rz);
  assert.equal(free[36 * w + 3], 0, 'ground beside the vehicle the brief removes');
  assert.equal(free[36 * w + 52], 1, 'ground far from it');
  const tight = compositeAlpha(zone, free, h, w, W, H, FEATHER, true), before = compositeAlpha(zone, sky, h, w, W, H, FEATHER, true);
  for (let y = 33 * K; y < H; y++) for (let x = 2 * K; x < 14 * K; x++) assert.ok(Math.abs(tight[y * W + x] - before[y * W + x]) < 1e-6, `${x},${y}`);
});

test('other buildings, and the margin kept around them, are free neighbours too', () => {
  const labels2 = Uint8Array.from(labels), full = Uint8Array.from(building), zoneIn = new Uint8Array(w * h).fill(1);
  for (let y = 12; y < 30; y++) { for (let x = 40; x < 52; x++) { labels2[y * w + x] = WALL; full[y * w + x] = 1; } zoneIn[y * w + 39] = 0; } // a neighbour touching the block
  const ctx2 = { A: { labels: labels2, building, building_all: full }, h, w };
  const { zone, free } = compositeZone(ctx2, { zone: zoneIn, align: all, region: { cleanup: new Uint8Array(w * h) } });
  assert.equal(free[20 * w + 45], 1, 'the neighbour');
  assert.equal(free[20 * w + 39], 1, 'the margin renderZone keeps around it');
  assert.equal(free[20 * w + 35], 0, 'our own wall');
  const a = compositeAlpha(zone, free, h, w, W, H, FEATHER, true);
  assert.ok(a[(20 * K) * W + 39 * K - 3] > 0.9, `three pixels from the margin: ${a[(20 * K) * W + 39 * K - 3]}`);
});

test('a whole composite with the tight edge: the foot of the wall is the render\'s, the ground below is byte for byte the photo\'s', () => {
  const groundPhoto = paint((x, y) => (y >= 32 * K ? [90, 85, 80] : inBlock(x, y) ? OLD : PHOTO_SKY));
  const { out } = compositeRender(ctx, rz, { data: groundPhoto, w: W, h: H }, gen, true);
  const x = 30 * K;
  for (const c of [0, 1, 2]) assert.ok(Math.abs(px(out, x, BLOCK.bottom * K - 3)[c] - NEW[c]) <= 3, 'three pixels above the outline: the render, within the anti-aliasing');
  assert.deepEqual(px(out, x, BLOCK.bottom * K - 6), NEW, 'six pixels above it: all render');
  for (let y = BLOCK.bottom * K; y < H; y++) assert.deepEqual(px(out, x, y), [90, 85, 80], `row ${y}`);
});
