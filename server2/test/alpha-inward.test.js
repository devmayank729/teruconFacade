// Phase 5: the inward-only blend edge (ALPHA_INWARD). Nothing outside the zone may differ from the photo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { initCv } from '../src/vision/cv.js';
import { blend, softAlpha } from '../src/vision/render.js';

await initCv();

// A work grid of 60 x 40 and a canvas 4 times that. Two zones: a rectangle inside the picture, and one touching the left border.
const h = 40, w = 60, K = 4, H = h * K, W = w * K, FEATHER = 3.5;
const RECTS = [{ top: 8, bottom: 30, left: 20, right: 44 }, { top: 10, bottom: 24, left: 0, right: 8 }];
const mask = new Uint8Array(w * h);
for (const r of RECTS) for (let y = r.top; y < r.bottom; y++) for (let x = r.left; x < r.right; x++) mask[y * w + x] = 1;
// "Outside" is worked out here from the rectangles, not by the code under test.
const inside = (x, y) => RECTS.some((r) => x >= r.left * K && x < r.right * K && y >= r.top * K && y < r.bottom * K);
const photo = Uint8Array.from({ length: W * H * 3 }, (_, i) => (i * 7) % 251);
const gen = Uint8Array.from(photo, (v) => 255 - v); // differs from the photo everywhere

const changedOutside = (out) => {
  let n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (inside(x, y)) continue;
    const i = (y * W + x) * 3;
    if (out[i] !== photo[i] || out[i + 1] !== photo[i + 1] || out[i + 2] !== photo[i + 2]) n++;
  }
  return n;
};

test('today\'s edge spreads outside the zone (so the test below can see a leak)', () => {
  const out = blend(gen, photo, softAlpha(mask, h, w, W, H, FEATHER));
  assert.ok(changedOutside(out) > 100, 'the plain Gaussian edge changes pixels outside the zone');
});

test('inward edge: every pixel outside the zone is byte-identical to the photo', () => {
  const alpha = softAlpha(mask, h, w, W, H, FEATHER, true);
  assert.equal(changedOutside(blend(gen, photo, alpha)), 0);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!inside(x, y)) assert.equal(alpha[y * W + x], 0, `alpha at ${x},${y}`);
});

test('inward edge: full weight well inside, a small step at the zone edge, and the picture border does not shrink the zone', () => {
  const alpha = softAlpha(mask, h, w, W, H, FEATHER, true);
  const at = (x, y) => alpha[y * W + x];
  assert.ok(at(32 * K, 19 * K) > 0.999, 'the middle of the zone is the render');
  assert.ok(at(20 * K, 19 * K) > 0 && at(20 * K, 19 * K) < 0.06, `the first pixel inside the edge is nearly the photo, got ${at(20 * K, 19 * K)}`);
  assert.ok(at(0, 17 * K) > 0.999, 'a zone that reaches the left border keeps full weight there');
});

test('inward edge with no feather is the hard zone', () => {
  const alpha = softAlpha(mask, h, w, W, H, 0, true);
  assert.ok(alpha.every((a) => a === 0 || a === 1));
  assert.equal(changedOutside(blend(gen, photo, alpha)), 0);
});
