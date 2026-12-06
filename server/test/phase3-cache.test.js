import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { Runtime } from '../src/runtime.js';
import { defaultCatalogue } from '../src/catalogue.js';

// Catalogue and swatch reads happen on refresh, never on the render-facing lookups.
test('catalogue and swatch lookups use warmed data', async () => {
  const cat = defaultCatalogue();
  const p = cat.systems[0].products[0]; p.img_key = 'sample';
  const image = await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#abc' } }).png().toBuffer();
  let reads = 0, mediaReads = 0;
  const store = { init: async () => {}, close: async () => {}, getCatalogue: async () => { reads++; return cat; } };
  const media = { get: async () => { mediaReads++; return image; } };
  const rt = new Runtime({ store, media, vision: { close: async () => {} }, broker: null });
  try {
    await rt.init();
    for (let i = 0; i < 10; i++) { assert.equal(await rt.catalogue(), cat); assert.ok(await rt.swatch(p.id)); }
    assert.equal(reads, 1); assert.equal(mediaReads, 1);
    const meta = await sharp(await rt.swatch(p.id)).metadata();
    assert.equal(meta.width, 1024); assert.equal(meta.height, 512); assert.equal(meta.format, 'jpeg');
    await rt.catalogue(true); assert.equal(reads, 2); assert.equal(mediaReads, 2);
  } finally { await rt.close(); }
});

test('cache misses read storage once and keep only normalized references', async () => {
  const previous = process.env.SWATCH_CACHE_SIZE;
  process.env.SWATCH_CACHE_SIZE = '1';
  const cat = defaultCatalogue();
  const [a, b] = cat.systems[0].products;
  a.img_key = 'a'; b.img_key = 'b';
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#abc' } }).jpeg().toBuffer();
  let reads = 0;
  const store = { init: async () => {}, close: async () => {}, getCatalogue: async () => cat };
  const media = { get: async () => { reads++; return image; } };
  const rt = new Runtime({ store, media, vision: { close: async () => {} }, broker: null });
  try {
    await rt.init();
    assert.equal(reads, 1);
    assert.ok(await rt.swatch(b.id)); assert.equal(reads, 2);
    assert.ok(await rt.swatch(b.id)); assert.equal(reads, 2);
    assert.ok(await rt.swatch(a.id)); assert.equal(reads, 3);
    assert.equal(rt._swatches.size, 1);
    assert.equal('_swatchSources' in rt, false);
  } finally {
    await rt.close();
    if (previous === undefined) delete process.env.SWATCH_CACHE_SIZE; else process.env.SWATCH_CACHE_SIZE = previous;
  }
});

test('a failed initial catalogue read keeps a cached default until refresh', async () => {
  let reads = 0;
  const store = { init: async () => {}, close: async () => {}, getCatalogue: async () => { reads++; throw Error('offline'); } };
  const rt = new Runtime({ store, media: { get: async () => null }, vision: { close: async () => {} }, broker: null });
  try {
    await rt.init();
    assert.ok((await rt.catalogue()).systems.length);
    await rt.catalogue();
    assert.equal(reads, 1);
  } finally { await rt.close(); }
});

test('a failed strict swatch refresh keeps invalidated references unavailable until recovery', async () => {
  const cat = defaultCatalogue(), product = cat.systems[0].products[0];
  product.img_key = 'sample';
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#abc' } }).png().toBuffer();
  let fail = false;
  const store = { init: async () => {}, close: async () => {}, getCatalogue: async () => cat };
  const rt = new Runtime({ store, media: { get: async () => { if (fail) throw Error('unavailable'); return image; } }, vision: { close: async () => {} }, broker: null });
  try {
    await rt.init();
    assert.ok(await rt.swatch(product.id));
    rt.invalidateSwatches();
    fail = true;
    await assert.rejects(rt.catalogue(true, { strict: true }), /unavailable/);
    assert.equal(await rt.swatch(product.id), null);
    fail = false;
    await rt.catalogue(true, { strict: true });
    assert.ok(await rt.swatch(product.id));
  } finally { await rt.close(); }
});
