// The building-name sign (pipeline/sign.js, vision/sign.js, vision/fonts.js): the brief's sign is checked, it never enters
// a design's plan hash, the wall geometry is recovered from noisy metres, a sign is drawn on a plain wall and refused on a
// poorly fitted one, the bundled fonts shape Latin and Devanagari, and Gemini's answer is cleaned.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanSign, signHashFor, signPublic, SIGN_TEXT_MAX } from '../src/pipeline/sign.js';
import { planHashFor } from '../src/pipeline/finals.js';
import { applyH, defaultPlace, drawSign, drawSignAuto, ransacHomography, IMPRECISE_PX } from '../src/vision/sign.js';
import { shapeLine } from '../src/vision/fonts.js';
import { Gemini } from '../src/providers/gemini.js';

const sess = { _id: 'a'.repeat(32), photo: { photo_id: 'ph_000000000001', status: 'ready' } };

test('the brief sign: off or nameless is no sign; every choice is checked; the text is bounded', () => {
  assert.equal(cleanSign({}), null);
  assert.equal(cleanSign({ signage: { on: false, text: 'Arvin' } }), null);
  assert.equal(cleanSign({ signage: { text: '   ' } }), null);
  const s = cleanSign({ signage: { text: '  Arvin\u0007  <b>Residency</b> ', type: 'neon', place: 'roof', finish: 'brand', size: 'huge', lettering: 'comic' } });
  assert.equal(s.text, 'Arvin b Residency /b');
  assert.deepEqual([s.type, s.place, s.size, s.lettering], ['auto', 'auto', 'auto', 'auto']);
  assert.equal(s.finish, 'auto', 'brand without a colour falls back to auto');
  const b = cleanSign({ signage: { text: 'A', finish: 'brand', brand_hex: '1A2B3C' } });
  assert.deepEqual([b.finish, b.brand_hex], ['brand', '#1a2b3c']);
  assert.equal(cleanSign({ signage: { text: 'x'.repeat(90) } }).text.length, SIGN_TEXT_MAX);
});

test('the sign never re-renders a design: it is outside the plan hash, and has its own hash', () => {
  const spec = { slots: { base: 'ACP-1' }, zones: {}, glass: null, layout: null };
  const a = { floors: 4, signage: { text: 'Arvin Residency', finish: 'gold' } };
  const b = { floors: 4, signage: { text: 'Kaveri Heights', finish: 'black', place: 'top' } };
  assert.equal(planHashFor(spec, a, sess), planHashFor(spec, b, sess));
  // "Try the sign again" (signage.retry) re-renders nothing and is not part of the sign either
  const tried = { ...a, signage: { ...a.signage, retry: 5 } };
  assert.equal(planHashFor(spec, tried, sess), planHashFor(spec, a, sess));
  assert.equal(signHashFor(cleanSign(tried), sess, tried), signHashFor(cleanSign(a), sess, a));
  const ha = signHashFor(cleanSign(a), sess, a), hb = signHashFor(cleanSign(b), sess, b);
  assert.ok(ha && hb && ha !== hb);
  assert.equal(signHashFor(null, sess, a), null);
  // an existing sign found later (Gemini) changes where the sign goes, so it redraws it
  const later = { ...sess, photo: { ...sess.photo, sign_gem: { existing: [[100, 100, 200, 400]] } } };
  assert.notEqual(signHashFor(cleanSign(a), later, a), ha);
  // ...but an answer of "none" redraws nothing
  const none = { ...sess, photo: { ...sess.photo, sign_gem: { existing: [], recommended: 'top' } } };
  assert.equal(signHashFor(cleanSign(a), none, a), ha);
});

test('signPublic keeps the choices and says why a sign was not drawn', () => {
  assert.equal(signPublic(null, null), null);
  assert.deepEqual(signPublic('h', { applied: false, reason: 'imprecise_wall', ms: 3 }), { hash: 'h', applied: false, reason: 'imprecise_wall', ms: 3 });
  const p = signPublic('h', { applied: true, ms: 80, chosen: { place: 'front', type: 'letters', finish: 'gold', lettering: 'serif', u: 1 } });
  assert.deepEqual(p, { hash: 'h', applied: true, reason: null, place: 'front', type: 'letters', finish: 'gold', lettering: 'serif', ms: 80 });
});

test('the wall plane is recovered from noisy metres with outliers (RANSAC homography)', () => {
  const H = [52, 6, 300, -3, -47, 420, 0.0009, 0.0004, 1];
  const src = [], dst = [];
  let seed = 3;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < 600; i++) {
    const u = -4 + 8 * rnd(), v = -1 + 6 * rnd();
    const [x, y] = applyH(H, u, v);
    const out = i % 5 === 0; // 20% belong to something else (a balcony, a tree)
    src.push([u, v]);
    dst.push(out ? [x + 40 * (rnd() - 0.5), y + 40 * (rnd() - 0.5)] : [x + 0.6 * (rnd() - 0.5), y + 0.6 * (rnd() - 0.5)]);
  }
  const fit = ransacHomography(src, dst, 1.2);
  assert.ok(fit && fit.ratio > 0.7, `inlier ratio ${fit && fit.ratio}`);
  for (const [u, v] of [[-3, 0], [3, 4], [0, 2]]) {
    const [a, b] = applyH(H, u, v), [c, d] = applyH(fit.H, u, v);
    assert.ok(Math.hypot(a - c, b - d) < 1, `(${u}, ${v}) off by ${Math.hypot(a - c, b - d).toFixed(2)} px`);
  }
});

/** A plain rendered wall, 40 px per metre in the work image, the image itself at twice that size. */
function plainWall() {
  const ww = 400, wh = 300, W = 800, Hh = 600;
  const data = new Uint8Array(W * Hh * 3);
  for (let i = 0; i < W * Hh; i++) { const n = (i * 7919) % 5; data[3 * i] = 176 + n; data[3 * i + 1] = 168 + n; data[3 * i + 2] = 158 + n; }
  const site = {
    kind: 'front', H: [40, 0, 200, 0, -40, 200, 0, 0, 1], resid: 0.3, inliers: 0.9, axisU: 0, uMin: -4.5, uMax: 4.5,
    vMin: -0.4, vMax: 1.2, capH: 0.45, maxW: 7, shade: 1, storey: 3.2,
  };
  const labels = new Uint8Array(ww * wh).fill(2), building = new Uint8Array(ww * wh).fill(1);
  return { img: { data, w: W, h: Hh }, site, opts: { workW: ww, workH: wh, labels, building, removeCars: true } };
}
const SIGN = { on: true, text: 'Arvin Residency', line2: '', type: 'auto', place: 'front', finish: 'auto', size: 'auto', lettering: 'auto', brand_hex: null };

test('a sign is drawn on a plain wall: loose letters, inside the image, in the design\'s finish', async () => {
  const { img, site, opts } = plainWall();
  const before = Buffer.from(img.data);
  const r = await drawSign(img, site, SIGN, 'premium', opts);
  assert.equal(r.applied, true, JSON.stringify(r));
  assert.equal(r.chosen.type, 'letters', 'a clean wall gets loose letters, not a board');
  assert.ok(['gold', 'bronze', 'white'].includes(r.chosen.finish));
  assert.equal(r.chosen.lettering, 'serif');
  let changed = 0;
  for (let i = 0; i < img.data.length; i++) if (img.data[i] !== before[i]) changed++;
  assert.ok(changed > 3000, `only ${changed} channel values changed`);
  // centred on the site's axis (u = 0 is x = 400 in the image)
  const [x0, , x1] = r.bbox;
  assert.ok(Math.abs((x0 + x1) / 2 - 400) < 60, `bbox ${r.bbox}`);
});

test('a poorly fitted wall gets no sign, and the next place is tried', async () => {
  const { img, site, opts } = plainWall();
  const r = await drawSign(img, { ...site, resid: IMPRECISE_PX + 0.5 }, SIGN, 'modern', opts);
  assert.deepEqual([r.applied, r.reason], [false, 'imprecise_wall']);
  const sites = { front: { ...site, resid: 9 }, entrance: { ...site, kind: 'entrance', capH: 0.25, maxW: 3 } };
  const r2 = await drawSignAuto(img, sites, SIGN, 'modern', opts);
  assert.equal(r2.applied, true);
  assert.equal(r2.chosen.place, 'entrance');
});

test('the default place follows the building: shops at the front, tall homes on top, an old sign replaced', () => {
  const all = { front: {}, top: {}, entrance: {} };
  assert.equal(defaultPlace(all, 'retail', 2), 'front');
  assert.equal(defaultPlace(all, 'residential', 5), 'top');
  assert.equal(defaultPlace(all, 'residential', 2), 'entrance');
  assert.equal(defaultPlace({ ...all, replace: {} }, 'residential', 5), 'replace');
  assert.equal(defaultPlace({}, 'residential', 5), null);
});

test('the bundled fonts shape Latin and Devanagari, and fall back for a missing glyph', () => {
  for (const key of ['sans', 'light', 'serif', 'display', 'condensed']) {
    const l = shapeLine('Arvin Residency', key);
    assert.equal(l.missing, 0, key);
    assert.ok(l.parts.length >= 14 && l.widthCaps > 4, `${key}: ${l.parts.length} glyphs`);
  }
  const hi = shapeLine('अरविन रेजीडेंसी', 'serif'); // Marcellus has no Devanagari: Poppins draws it
  assert.equal(hi.missing, 0);
  assert.ok(hi.parts.length > 5);
});

test('Gemini\'s sign answer is cleaned: bad boxes dropped, at most six, the place from the list', () => {
  const g = Gemini.cleanSignSpots({ existing: [[100, 200, 300, 400], [500, 0, 400, 100], [1, 2, 3], ...Array(8).fill([10, 10, 20, 20])], recommended: 'roof' });
  assert.deepEqual(g.existing[0], [100, 200, 300, 400]);
  assert.equal(g.existing.length, 6);
  assert.equal(g.recommended, null);
  assert.deepEqual(Gemini.cleanSignSpots(null), { existing: [], recommended: null });
});
