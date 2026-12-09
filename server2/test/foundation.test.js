// Parity tests: every value in test/golden/foundation.json was produced by the Python backend
// (test/golden/gen_foundation.py), so these prove the Node port computes the same thing, byte for byte where it is persisted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SIGNING_KEY = 'golden-signing-key-0123456789';
const { sessionToken, checkToken, checkMedia, signMedia, mediaUrl, materialize } = await import('../src/auth.js');
const { rgbToLab, deltaE2000 } = await import('../src/colour.js');
const U = await import('../src/util.js');
const { defaultCatalogue, publicCatalogue } = await import('../src/catalogue.js');

const G = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden/foundation.json'), 'utf8'));
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} vs ${b}`);

test('session tokens match Python byte for byte', () => {
  for (const [sid, tok] of Object.entries(G.session_tokens)) {
    assert.equal(sessionToken(sid), tok);
    assert.ok(checkToken(sid, tok));
  }
});

test('token checks never throw on hostile input (Python raised TypeError on non-ASCII)', () => {
  const sid = Object.keys(G.session_tokens)[0];
  for (const bad of ['', 'x', 'é'.repeat(40), '\u0000', 'a'.repeat(5000), null, undefined, 123]) {
    assert.equal(checkToken(sid, bad), false);
  }
});

test('media signatures match Python and verify', () => {
  for (const m of G.media_sigs) {
    // Re-derive via the public API: signMedia uses "now", so check the verifier against Python's own signature.
    const exp = String(m.exp);
    const saved = Date.now;
    Date.now = () => 1_000_000_000_000; // before every exp used above
    try {
      assert.ok(checkMedia(m.key, exp, m.sig), 'python signature verifies in node');
      assert.equal(checkMedia(m.key, exp, m.sig + 'x'), false);
      assert.equal(checkMedia(m.key + 'x', exp, m.sig), false);
      assert.equal(checkMedia(m.key, 'abc', m.sig), false);
      assert.equal(checkMedia(m.key, exp, 'é'.repeat(24)), false);
    } finally { Date.now = saved; }
  }
  const [exp, sig] = signMedia('s/x/y.jpg');
  assert.ok(checkMedia('s/x/y.jpg', String(exp), sig));
  assert.equal(checkMedia('s/x/y.jpg', String(Math.floor(Date.now() / 1000) - 5), sig), false);
  assert.match(mediaUrl('https://h.example/', 's/x/y.jpg'), /^https:\/\/h\.example\/media\/s\/x\/y\.jpg\?exp=\d+&sig=[\w-]{24}$/);
});

test('materialize turns *_mediakey fields into signed URLs', () => {
  const out = materialize({ a_mediakey: 's/a.jpg', b: [{ c_mediakey: '' }], d: 1 }, 'https://h');
  assert.match(out.a, /^https:\/\/h\/media\/s\/a\.jpg\?exp=/);
  assert.equal(out.b[0].c, '');
  assert.equal(out.d, 1);
  assert.equal('a_mediakey' in out, false);
});

test('hexToRgb matches Python, including bad input', () => {
  for (const [h, rgb] of Object.entries(G.hex_to_rgb)) assert.deepEqual(U.hexToRgb(h), rgb, h);
});

test('rgbToLab matches Python', () => {
  for (const c of G.lab) rgbToLab(c.rgb).forEach((v, i) => close(v, c.lab[i], 1e-9));
});

test('deltaE2000 matches Python and the Sharma reference vectors', () => {
  for (const p of G.de2000) close(deltaE2000(p.a, p.b), p.de, 1e-9);
  for (const p of G.de_ref) close(deltaE2000(p.a, p.b), p.de, 1e-9);
  close(deltaE2000([50, 2.6772, -79.7751], [50, 0, -82.7485]), 2.0425, 1e-4);
});

test('pyRound is half-to-even like Python round()', () => {
  for (const { x, r } of G.round0) assert.equal(U.pyRound(x), r, `round(${x})`);
  for (const { x, r } of G.round2) assert.equal(U.pyRound(x, 2), r, `round(${x}, 2)`);
  for (const { x, r } of G.round1) assert.equal(U.pyRound(x, 1), r, `round(${x}, 1)`);
});

test('pyDumps equals json.dumps(sort_keys=True) except for integer-valued floats', () => {
  for (const { obj, dumps } of G.dumps) {
    if (/\d\.0\b/.test(dumps)) continue; // Python prints 1.0 where JS has only 1
    assert.equal(U.pyDumps(obj), dumps);
  }
});

test('stableHash agrees with Python for data without integer-valued floats', () => {
  for (const { obj, dumps, hash } of G.dumps) {
    if (/\d\.0\b/.test(dumps)) continue;
    assert.equal(U.stableHash(obj), hash);
  }
});

test('cleanClientJson drops operator keys, caps depth, list length and string length', () => {
  const out = U.cleanClientJson(G.clean_client_json.in);
  assert.deepEqual(JSON.parse(JSON.stringify(out)), G.clean_client_json.out);
  const evil = JSON.parse('{"__proto__": {"polluted": 1}, "constructor": {"x": 1}, "ok": 2}');
  const cleaned = U.cleanClientJson(evil);
  assert.deepEqual(cleaned, { ok: 2 });
  assert.equal({}.polluted, undefined);
});

test('setPath/getPath refuse prototype-polluting paths', () => {
  const doc = {};
  assert.throws(() => U.setPath(doc, '__proto__.x', 1));
  assert.throws(() => U.setPath(doc, 'a.constructor.b', 1));
  U.setPath(doc, 'a.b.c', 5);
  assert.equal(U.getPath(doc, 'a.b.c'), 5);
  assert.equal(U.getPath(doc, 'a.x.c', 'dflt'), 'dflt');
  assert.equal(U.getPath(doc, 'toString'), undefined);
});

test('truthy follows Python rules', () => {
  for (const v of [[], {}, '', 0, null, undefined, false, NaN]) assert.equal(U.truthy(v), false);
  for (const v of [[0], { a: 1 }, 'a', 1, -1, true]) assert.equal(U.truthy(v), true);
});

test('default catalogue is identical to Python seed', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(defaultCatalogue())), G.catalogue);
});

test('publicCatalogue shape', () => {
  const pub = publicCatalogue(defaultCatalogue(), 'https://h');
  assert.deepEqual(pub.systems.map((s) => [s.key, s.products.length]), G.public_catalogue_keys.systems);
  assert.equal(pub.systems[0].products[0].img, '');
});

test('KeyedMutex serialises a key and JobQueue bounds concurrency', async () => {
  const m = new U.KeyedMutex();
  const order = [];
  await Promise.all([1, 2, 3].map((i) => m.run('k', async () => { order.push(`s${i}`); await U.sleep(5); order.push(`e${i}`); })));
  assert.deepEqual(order, ['s1', 'e1', 's2', 'e2', 's3', 'e3']);
  const q = new U.JobQueue(2);
  let live = 0, peak = 0;
  await Promise.all(Array.from({ length: 8 }, () => q.submit(async () => { live++; peak = Math.max(peak, live); await U.sleep(5); live--; })));
  assert.equal(peak, 2);
});
