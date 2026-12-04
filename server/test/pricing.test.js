// Prices used for the per-session spend cap (v3 plan, Phase 1). The numbers are BFL's published list, read 2026-12-04.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bflPriceUsd, geminiPriceUsd, matchInputTier } from '../src/pricing.js';

const FULL = '/v1/flux-3-image', KLEIN = '/v1/flux-3-image-klein';

test('BFL price per image by endpoint and tier', () => {
  assert.equal(bflPriceUsd(FULL, '1k'), 0.048);
  assert.equal(bflPriceUsd(FULL, '1.5k'), 0.07);
  assert.equal(bflPriceUsd(FULL, '2k'), 0.10);
  assert.equal(bflPriceUsd(KLEIN, '1k'), 0.009);
  assert.equal(bflPriceUsd(KLEIN, '1.5k'), 0.011);
  assert.equal(bflPriceUsd(KLEIN, '2k'), 0.014);
});

test('match_input is billed at the smallest tier with at least as many pixels, using the tiers\' real areas', () => {
  assert.equal(matchInputTier(0.5), '768');
  assert.equal(matchInputTier(0.9), '1k');
  assert.equal(matchInputTier(1024 * 1024 / 1e6), '1k', 'a real 1k image (1024 x 1024 = 1.05 MP) is 1k, not 1.5k');
  assert.equal(matchInputTier(1.92), '1.5k', '1600 x 1200');
  assert.equal(matchInputTier(2.3), '1.5k');
  assert.equal(matchInputTier(2.5), '2k');
  assert.equal(matchInputTier(3.9), '2k');
  assert.equal(matchInputTier((2304 * 1728) / 1e6), '2k', 'the app\'s own final canvas (2304 x 1728 = 3.98 MP)');
  assert.equal(matchInputTier((2048 * 2048) / 1e6), '2k', 'a real 2k image (4.19 MP) is 2k, not 4k');
  assert.equal(matchInputTier(4.27), '2k', 'BFL rounds sizes to multiples of 16: a little slack');
  assert.equal(matchInputTier(4.5), '4k');
  assert.equal(matchInputTier(100), '4k', 'capped at the biggest tier');
  assert.equal(matchInputTier(null), '2k', 'size unknown: the app\'s own final size');
  assert.equal(bflPriceUsd(FULL, 'match_input', 1.92), 0.07);
  assert.equal(bflPriceUsd(FULL, 'match_input', 3.98), 0.10);
  assert.equal(bflPriceUsd(KLEIN, 'match_input', 3.98), 0.014);
});

test('an unknown tier is priced as 2k, the cautious side', () => {
  assert.equal(bflPriceUsd(FULL, 'weird'), 0.10);
});

test('Gemini: only image generation has a price, and GEMINI_IMAGE_USD overrides it', () => {
  assert.equal(geminiPriceUsd('facts'), 0);
  assert.equal(geminiPriceUsd('image'), 0.05);
  process.env.GEMINI_IMAGE_USD = '0.2';
  try { assert.equal(geminiPriceUsd('image'), 0.2); } finally { delete process.env.GEMINI_IMAGE_USD; }
});
