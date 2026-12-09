// Scaffold poles (src/vision/poles.js) and the floor-edit rules built on them: a pole mask that needs colour AND depth to agree,
// a clean-up that uses only the photo's own pixels, the building's edge left as photographed, and the render's promise that
// everything outside the edited floor is the photo, cleaned of poles and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import * as cv from '../src/vision/cv.js';
import { detectPoles, cleanPoles } from '../src/vision/poles.js';
import { buildCtx, renderZone, canvasSize, fitCanvas } from '../src/vision/render.js';
import { tasks } from '../src/vision/tasks.js';
import { loadRgb } from '../src/vision/image.js';
import { dumpNpz } from '../src/npz.js';

await cv.initCv();

const SKY = 1, WALL = 2, WINDOW = 3, TREE = 7;
const W = 240, H = 300, X0 = 20, X1 = 219, Y0 = 10, Y1 = 289;
const POLES = [70, 130, 180];          // bamboo uprights, 3 px wide, standing off the wall (a depth ridge well under the 0.5 m a wall plane step would be)
const MULLION = 100;                    // a dark thin bar ON the wall (no depth ridge): the building, not a pole
const EDGE = 20;                        // a pole in the outermost pixels of the silhouette: stays as photographed
const BAMBOO = [214, 190, 120];

let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };

/** A brick-ish wall with poles. `withPoles = false` gives the same wall without them (what the clean-up should approach). */
function scene({ withPoles = true, tree = false } = {}) {
  seed = 12345;
  const img = new Uint8Array(W * H * 3), labels = new Uint8Array(W * H), building = new Uint8Array(W * H), V = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, inside = x >= X0 && x <= X1 && y >= Y0 && y <= Y1;
    let c;
    if (!inside) { c = [130, 170, 220]; labels[i] = SKY; V[i] = 0; } else {
      const course = y % 9 < 2 ? -26 : 0, n = (rnd() - 0.5) * 10;
      c = [150 + course + n, 105 + course + n, 90 + course + n];
      labels[i] = WALL; building[i] = 1; V[i] = ((Y1 - y) * 9) / (Y1 - Y0);
    }
    for (let k = 0; k < 3; k++) img[3 * i + k] = Math.round(c[k]);
  }
  const paint = (x0, x1, y0, y1, col, ridge) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = y * W + x; for (let k = 0; k < 3; k++) img[3 * i + k] = col[k]; V[i] += ridge; }
  };
  if (withPoles) {
    for (const x of POLES) paint(x, x + 2, Y0 + 5, Y1 - 5, BAMBOO, 0.35);
    paint(EDGE, EDGE + 2, Y0 + 5, Y1 - 5, BAMBOO, 0.35);
  }
  paint(MULLION, MULLION + 3, 100, 200, [50, 50, 56], 0); // present with and without poles
  if (tree) { // a tree in front of the right end of the strip: perception calls it building, the label says tree
    for (let y = 100; y < 200; y++) for (let x = 196; x <= X1; x++) { const i = y * W + x; labels[i] = TREE; for (let k = 0; k < 3; k++) img[3 * i + k] = [40, 110, 40][k]; }
  }
  return { img, labels, building, V };
}
const ctxOf = (s) => ({ w: W, h: H, img: { data: s.img }, A: { labels: s.labels, building: s.building, v: s.V } });
const colsOf = (x0, x1, y0, y1) => { const o = []; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) o.push(y * W + x); return o; };
const covered = (mask, idx) => idx.filter((i) => mask[i]).length / idx.length;

test('the pole mask needs colour and depth to agree: uprights found, a mullion and the edge pole left alone', () => {
  const s = scene();
  const det = detectPoles(ctxOf(s));
  assert.equal(det.skipped, '', `skipped: ${det.skipped}`);
  for (const x of POLES) assert.ok(covered(det.mask, colsOf(x, x + 2, 40, 260)) >= 0.8, `pole at x=${x} covered ${covered(det.mask, colsOf(x, x + 2, 40, 260))}`);
  assert.equal(covered(det.mask, colsOf(MULLION, MULLION + 3, 100, 200)), 0, 'a dark bar on the wall (no depth ridge) is the building');
  assert.equal(covered(det.mask, colsOf(EDGE, EDGE + 2, 15, 285)), 0, 'a pole in the silhouette rim stays as photographed');
  let outside = 0, total = 0; for (let i = 0; i < det.mask.length; i++) if (det.mask[i]) { total++; if (!s.building[i]) outside++; }
  assert.equal(outside, 0, 'nothing outside the building is masked');
  assert.ok(total <= 2.6 * POLES.length * 3 * (Y1 - Y0), `the mask is poles, not blobs (${total} px)`);
});

test('a photo with no poles gives an empty mask (the control)', () => {
  const det = detectPoles(ctxOf(scene({ withPoles: false })));
  let n = 0; for (const m of det.mask) if (m) n++;
  assert.equal(n, 0, `${n} px masked on a clean wall with a mullion`);
});

test('an open frame (building only in patches) is not cleaned: its poles are the structure', () => {
  const s = scene();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if ((((x / 12) | 0) % 3) || (((y / 12) | 0) % 3)) s.building[y * W + x] = 0; // one cell in nine: patches
  const det = detectPoles(ctxOf(s));
  assert.ok(det.skipped, 'skipped');
  assert.ok(!det.mask.some(Boolean));
});

test('a frame seen through (no depth over a tenth of the building) is not cleaned either, but a few holes are fine', () => {
  const holes = scene();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x >= 100 && x < 108) holes.V[y * W + x] = NaN; // 3% of the width: a gap, not a frame
  assert.equal(detectPoles(ctxOf(holes)).skipped, '', 'a narrow gap of no depth is still a facade');
  const seen = scene();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (((x / 20) | 0) % 5 === 2) seen.V[y * W + x] = NaN; // a fifth of the width: the frame is seen through
  const det = detectPoles(ctxOf(seen));
  assert.match(det.skipped, /no depth/);
  assert.ok(!det.mask.some(Boolean), 'nothing is marked on it');
});

test('the clean-up changes only the poles and uses nothing but the photo: the rest is byte-identical', async () => {
  const S = 4, CW = W * S, CH = H * S; // the canvas is several times the work grid
  const s = scene(), clean = scene({ withPoles: false });
  const up = async (img) => new Uint8Array(await sharp(Buffer.from(img), { raw: { width: W, height: H, channels: 3 } }).resize(CW, CH, { kernel: 'nearest' }).raw().toBuffer());
  const photo = await up(s.img), want = await up(clean.img);
  const det = detectPoles(ctxOf(s));
  const { data: out, stats } = cleanPoles(photo, CH, CW, det.mask, H, W);
  assert.ok(stats.filled > 0, JSON.stringify(stats));
  const maskBig = cv.resizeTo(det.mask, H, W, 1, CW, CH, true);
  // 1. nothing changes farther than the halo and the widening from a masked pixel
  const near = cv.dilateDisk(maskBig, CH, CW, 9 * S);
  let changedFar = 0;
  for (let i = 0; i < CW * CH; i++) if (!near[i] && (out[3 * i] !== photo[3 * i] || out[3 * i + 1] !== photo[3 * i + 1] || out[3 * i + 2] !== photo[3 * i + 2])) changedFar++;
  assert.equal(changedFar, 0, `${changedFar} px changed away from any pole`);
  // 2. the poles are mostly gone: closer to the same wall without poles
  const at = (x0, x1, y0, y1) => { const o = []; for (let y = y0 * S; y < (y1 + 1) * S; y++) for (let x = x0 * S; x < (x1 + 1) * S; x++) o.push(y * CW + x); return o; };
  const err = (a, idx) => idx.reduce((t, i) => t + Math.abs(a[3 * i] - want[3 * i]) + Math.abs(a[3 * i + 1] - want[3 * i + 1]) + Math.abs(a[3 * i + 2] - want[3 * i + 2]), 0) / idx.length;
  const idx = POLES.flatMap((x) => at(x, x + 2, 40, 260));
  assert.ok(err(out, idx) < 0.35 * err(photo, idx), `pole px: ${err(out, idx).toFixed(1)} vs ${err(photo, idx).toFixed(1)} before`);
  // 3. no invented colour: a filled pixel lies within the range of the real wall pixels of its own row
  let invented = 0;
  for (const x of POLES) for (let y = 40; y <= 260; y++) {
    const cy = y * S + 1, row = [];
    for (let xx = 30 * S; xx < CW; xx++) { const i = cy * CW + xx; if (!maskBig[i] && Math.abs(xx - x * S) > 10 * S) row.push([photo[3 * i], photo[3 * i + 1], photo[3 * i + 2]]); }
    for (let k = 0; k < 3; k++) {
      const lo = Math.min(...row.map((p) => p[k])) - 15, hi = Math.max(...row.map((p) => p[k])) + 15;
      for (let xx = x * S; xx < (x + 3) * S; xx++) { const v = out[3 * (cy * CW + xx) + k]; if (v < lo || v > hi) invented++; }
    }
  }
  assert.equal(invented, 0, `${invented} channel values outside what the same row's wall shows`);
  // 4. the edge pole and the mullion are the photograph's
  for (const i of [...at(EDGE, EDGE + 2, 15, 285), ...at(MULLION, MULLION + 3, 100, 200)]) assert.deepEqual([out[3 * i], out[3 * i + 1], out[3 * i + 2]], [photo[3 * i], photo[3 * i + 1], photo[3 * i + 2]]);
});

test('a pole on an edge between two surfaces stays: the photo does not say where the edge runs behind it', () => {
  const Wc = 400, Hc = 300, rgb = new Uint8Array(Wc * Hc * 3), mask = new Uint8Array(Wc * Hc);
  for (let y = 0; y < Hc; y++) for (let x = 0; x < Wc; x++) {
    const c = x < 199 ? [150, 80, 60] : x > 201 ? [230, 220, 190] : [200, 170, 110]; // brick | pole | cream wall
    rgb.set(c, 3 * (y * Wc + x));
    if (x >= 199 && x <= 201) mask[y * Wc + x] = 1;
  }
  const { data, stats } = cleanPoles(rgb, Hc, Wc, mask, Hc, Wc);
  assert.deepEqual(Array.from(data), Array.from(rgb), 'every pixel as photographed');
  assert.equal(stats.filled, 0); assert.ok(stats.skippedEdge > 0, 'and it says why');
  // the same pole in front of one surface is taken out
  for (let y = 0; y < Hc; y++) for (let x = 0; x < Wc; x++) if (x >= 199) rgb.set(x > 201 ? [150, 80, 60] : [200, 170, 110], 3 * (y * Wc + x));
  const same = cleanPoles(rgb, Hc, Wc, mask, Hc, Wc);
  assert.ok(same.stats.filled > 0);
  for (let y = 0; y < Hc; y += 37) for (let x = 199; x <= 201; x++) assert.ok(Math.abs(same.data[3 * (y * Wc + x)] - 150) < 12, 'wall colour where the pole was');
});

test('unlike sides on a few rows of a pole are texture and get a ramp; on most rows they are an edge and the whole pole stays', () => {
  const Wc = 400, Hc = 300;
  const build = (unlikeRows) => {
    const rgb = new Uint8Array(Wc * Hc * 3), mask = new Uint8Array(Wc * Hc);
    for (let y = 0; y < Hc; y++) for (let x = 0; x < Wc; x++) {
      const unlike = (y % 10) < unlikeRows; // left of the pole dark, right of it light, on these rows; alike on the others
      const grey = x < 199 ? 60 : x > 201 ? (unlike ? 200 : 60) : 255;
      rgb.set([grey, grey, grey], 3 * (y * Wc + x));
      if (x >= 199 && x <= 201) mask[y * Wc + x] = 1;
    }
    return { rgb, mask };
  };
  const few = build(3), fewRes = cleanPoles(few.rgb, Hc, Wc, few.mask, Hc, Wc);
  let left = 0; for (let y = 0; y < Hc; y++) for (let x = 199; x <= 201; x++) if (fewRes.data[3 * (y * Wc + x)] > 235) left++;
  assert.equal(left, 0, 'no pole pixel is left over: no white remnants among the filled rows');
  assert.ok(fewRes.stats.filled > 0 && fewRes.stats.skippedEdge === 0);
  const most = build(8), mostRes = cleanPoles(most.rgb, Hc, Wc, most.mask, Hc, Wc);
  assert.deepEqual(Array.from(mostRes.data), Array.from(most.rgb), 'an edge on most rows: every pixel as photographed');
  assert.ok(mostRes.stats.skippedEdge > 0);
});

test('a floor edit leaves the tree and the sky to the photo, keeps clear of foliage, and still reaches the building\'s own edge', async () => {
  const s = scene({ tree: true });
  const brief = { floors: 3, scope: { mode: 'floors', floors: [1] }, remove: [] };
  const ctx = await buildCtx({ workJpeg: await sharp(Buffer.from(s.img), { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 95 }).toBuffer(),
    npz: Buffer.from(dumpNpz({ labels: { data: s.labels, shape: [H, W] }, building: { data: s.building, shape: [H, W] }, u: { data: new Float32Array(W * H), shape: [H, W] }, v: { data: s.V, shape: [H, W] }, area: { data: new Float32Array(W * H).fill(1), shape: [H, W] }, shading: { data: new Float32Array(W * H).fill(1), shape: [H, W] } })),
    summary: { floors: 3, floor_levels: [0, 3, 6, 9] }, brief });
  const { zone } = renderZone(ctx, brief);
  const foliage = cv.dilateDisk(Uint8Array.from(s.labels, (l) => (l === TREE ? 1 : 0)), H, W, Math.max(2, Math.round(0.012 * W)) - 1);
  let n = 0, sky = 0, tree = 0, nearTree = 0, leftmost = W, rightmostPlain = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (zone[y * W + x]) {
    n++; if (s.labels[y * W + x] === SKY) sky++; if (s.labels[y * W + x] === TREE) tree++; if (foliage[y * W + x]) nearTree++;
    if (x < leftmost) leftmost = x;
    if (y < 100 && x > rightmostPlain) rightmostPlain = x; // rows above the tree: a plain silhouette against the sky
  }
  assert.ok(n > 2000, `the floor strip exists (${n} px)`);
  assert.equal(sky, 0, 'no sky in the zone'); assert.equal(tree, 0, 'no tree in the zone'); assert.equal(nearTree, 0, 'a rim of the photo around the foliage');
  assert.ok(leftmost <= X0 + 1, `a plain silhouette is the building's own edge and the strip reaches it (starts at ${leftmost}, edge ${X0})`);
});

test('outside the edited floor the render is the photo, cleaned of poles and nothing else; inside it is the model', async () => {
  const s = scene();
  const workJpeg = await sharp(Buffer.from(s.img), { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 98 }).toBuffer();
  const npz = Buffer.from(dumpNpz({ labels: { data: s.labels, shape: [H, W] }, building: { data: s.building, shape: [H, W] }, u: { data: new Float32Array(W * H), shape: [H, W] }, v: { data: s.V, shape: [H, W] }, area: { data: new Float32Array(W * H).fill(1), shape: [H, W] }, shading: { data: new Float32Array(W * H).fill(1), shape: [H, W] } }));
  const brief = { floors: 3, scope: { mode: 'floors', floors: [1] }, remove: [] };
  const base = { workJpeg, npz, summary: { floors: 3, floor_levels: [0, 3, 6, 9] }, brief, zoneBrief: brief, origJpeg: workJpeg, resolution: '768sq', cacheKey: 'poles-test' };
  const prep = await tasks.prepareRender(base);
  assert.equal(prep.poles.cleaned, true, JSON.stringify(prep.poles));
  const canvas = await loadRgb(Buffer.from(prep.canvasJpeg), 4096);
  const plain = await fitCanvas(await loadRgb(workJpeg, 4096), prep.W, prep.H);
  // the model is shown the cleaned photo: it differs from the plain one only at the poles
  const ctx = await buildCtx(base);
  const det = detectPoles(ctx);
  const grownWork = cv.dilateDisk(det.mask, H, W, 6);
  const grown = cv.resizeTo(grownWork, H, W, 1, prep.W, prep.H, true);
  let bigDiffOff = 0, bigDiffOn = 0;
  for (let i = 0; i < prep.W * prep.H; i++) {
    const d = Math.max(Math.abs(canvas.data[3 * i] - plain.data[3 * i]), Math.abs(canvas.data[3 * i + 1] - plain.data[3 * i + 1]), Math.abs(canvas.data[3 * i + 2] - plain.data[3 * i + 2]));
    if (d > 30) { if (grown[i]) bigDiffOn++; else bigDiffOff++; }
  }
  assert.ok(bigDiffOn > 200, 'the poles were taken out');
  assert.equal(bigDiffOff, 0, `${bigDiffOff} px changed by more than 30 levels away from a pole`);
  // the model's picture: flat green everywhere. The result is green only inside the zone; elsewhere it is the cleaned photo
  const gen = await sharp(Buffer.alloc(prep.W * prep.H * 3, 0).map((_, k) => (k % 3 === 1 ? 200 : 0)), { raw: { width: prep.W, height: prep.H, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  const fin = await tasks.finishRender({ ...base, gen, wantSmall: false, alphaInward: true });
  const out = await loadRgb(Buffer.from(fin.full), 4096);
  const rz = renderZone(ctx, brief);
  const zoneBig = cv.resizeTo(rz.zone, H, W, 1, prep.W, prep.H, true);
  const zoneIn = cv.erodeDisk(zoneBig, prep.H, prep.W, 8), zoneOut = cv.erodeDisk(Uint8Array.from(zoneBig, (v) => 1 - v), prep.H, prep.W, 8);
  let greenOutside = 0, notGreenInside = 0, notPhotoOutside = 0, nIn = 0, nOut = 0;
  for (let i = 0; i < prep.W * prep.H; i++) {
    const g = out.data[3 * i + 1] > 150 && out.data[3 * i] < 60;
    if (zoneIn[i]) { nIn++; if (!g) notGreenInside++; }
    if (zoneOut[i]) {
      nOut++; if (g) greenOutside++;
      const d = Math.max(Math.abs(out.data[3 * i] - canvas.data[3 * i]), Math.abs(out.data[3 * i + 1] - canvas.data[3 * i + 1]), Math.abs(out.data[3 * i + 2] - canvas.data[3 * i + 2]));
      if (d > 24) notPhotoOutside++; // two JPEG generations of the same picture
    }
  }
  assert.ok(nIn > 1000 && nOut > 1000, 'both sides exist');
  assert.equal(greenOutside, 0, 'nothing the model drew outside the zone');
  assert.equal(notPhotoOutside, 0, `${notPhotoOutside} px outside the zone differ from the (cleaned) photo`);
  assert.ok(notGreenInside / nIn < 0.02, `inside the zone it is the model's picture (${notGreenInside} of ${nIn} px are not)`);
});

test('with the whole building in scope the photo is left exactly as it was', async () => {
  const s = scene();
  const workJpeg = await sharp(Buffer.from(s.img), { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 98 }).toBuffer();
  const npz = Buffer.from(dumpNpz({ labels: { data: s.labels, shape: [H, W] }, building: { data: s.building, shape: [H, W] }, u: { data: new Float32Array(W * H), shape: [H, W] }, v: { data: s.V, shape: [H, W] }, area: { data: new Float32Array(W * H).fill(1), shape: [H, W] }, shading: { data: new Float32Array(W * H).fill(1), shape: [H, W] } }));
  const brief = { floors: 3, scope: { mode: 'all' }, remove: [] };
  const prep = await tasks.prepareRender({ workJpeg, npz, summary: { floors: 3, floor_levels: [0, 3, 6, 9] }, brief, zoneBrief: brief, origJpeg: workJpeg, resolution: '768sq', cacheKey: 'poles-test-all' });
  assert.equal(prep.poles.cleaned, false);
  const [Wc, Hc] = canvasSize(W, H, '768sq');
  assert.equal(prep.W, Wc); assert.equal(prep.H, Hc);
});
