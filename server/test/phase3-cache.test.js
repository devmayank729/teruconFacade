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
