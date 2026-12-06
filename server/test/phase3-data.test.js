import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultCatalogue, publicCatalogue } from '../src/catalogue.js';

test('optional swatch metadata survives public catalogue conversion', () => {
  const cat = defaultCatalogue();
  const p = cat.systems[0].products[0];
  Object.assign(p, { img_key: 'catalogue/x.jpg', img_w: 1024, img_h: 400, installed_img_key: 'catalogue/installed.jpg', module_mm: [1200, 600], repeat_mm: 400, gloss: 'matte', grain: 'vertical' });
  const out = publicCatalogue(cat, 'http://localhost').systems[0].products[0];
  for (const key of ['img_key', 'img_w', 'img_h', 'installed_img_key', 'module_mm', 'repeat_mm', 'gloss', 'grain']) assert.deepEqual(out[key], p[key]);
});
