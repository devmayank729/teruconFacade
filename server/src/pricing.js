// What a render costs, for the per-session spend cap (SESSION_MAX_USD) and the generation log (`usd_est`).
//
// BFL prices (per image, by resolution tier), read from https://bfl.ai/pricing on 2026-12-04:
//   FLUX 3 Image   768: $0.041  1k: $0.048  1.5k: $0.07   2k: $0.10   4k: $0.607
//   FLUX 3 Klein   768: $0.008  1k: $0.009  1.5k: $0.011  2k: $0.014  4k: $0.036
// Tier sizes on that page are rounded ("768 about 0.6 MP, 1k about 1 MP, 1.5k about 2 MP, 2k about 4 MP, 4k about 16 MP"): the
// tiers are the squares 768, 1024, 1536, 2048 and 4096 pixels on a side, so the areas below are those, not the rounded labels.
// A real 2k image is 2048 x 2048 = 4.19 MP, and the app's own 2k canvases (2304 x 1728 = 3.98 MP) must land in 2k, not 4k.
// The price is per image and the same with or without reference images. Failed, rejected and moderated requests are not charged.
// The page does not say how `match_input` is billed. ASSUMPTION (the plan's rule): the smallest tier with at least as many
// pixels as the output, with 2% slack because BFL rounds sizes to multiples of 16. Re-check when BFL answers, and compare with
// the `cost` BFL may return on submit (providers/bfl.js logs and counts it when present).
//
// FLUX 3.1 Image (`/v1/flux-3.1-image`), https://bfl.ai/pricing on 2026-12-06, list prices (the page also shows "50% off until
// 17 Dec" beside every row; the estimate keeps the list price, so caps stay conservative while the promotion runs):
//                1k      1.5k    2k      2.5k    3.5k    4k
//   fast         $0.015  $0.024  $0.04   $0.066  $0.089  $0.11
//   quality      $0.03   $0.042  $0.06   $0.13   $0.203  $0.28
// Tiers are the squares 1024, 1536, 2048, 2560, 3584 and 4096 pixels on a side. A `match_first_image` render is billed, by the
// same ASSUMPTION as `match_input`, at the smallest tier with at least as many pixels as the output (docs/v3/decisions.md D9.1).
//
// Gemini (`GEMINI_IMAGE_MODEL`, first candidate gemini-nano-banana-2.1), https://aistudio.google.com/docs/pricing, 2026-12-04:
//   Standard: $0.0336 per 1K image, $0.0504 per 2K image. GEMINI_IMAGE_USD defaults to the 2K price. Text calls are not priced.
import { env, envNum } from './config.js';

const SLACK = 1.02;
const BFL_TIERS = [
  { tier: '768', mp: (768 * 768) / 1e6 }, { tier: '1k', mp: (1024 * 1024) / 1e6 }, { tier: '1.5k', mp: (1536 * 1536) / 1e6 },
  { tier: '2k', mp: (2048 * 2048) / 1e6 }, { tier: '4k', mp: (4096 * 4096) / 1e6 },
];
const BFL_PRICE = {
  full: { '768': 0.041, '1k': 0.048, '1.5k': 0.07, '2k': 0.10, '4k': 0.607 },
  klein: { '768': 0.008, '1k': 0.009, '1.5k': 0.011, '2k': 0.014, '4k': 0.036 },
};
const BFL_TIERS_31 = [
  { tier: '1k', mp: (1024 * 1024) / 1e6 }, { tier: '1.5k', mp: (1536 * 1536) / 1e6 }, { tier: '2k', mp: (2048 * 2048) / 1e6 },
  { tier: '2.5k', mp: (2560 * 2560) / 1e6 }, { tier: '3.5k', mp: (3584 * 3584) / 1e6 }, { tier: '4k', mp: (4096 * 4096) / 1e6 },
];
const BFL_PRICE_31 = {
  fast: { '1k': 0.015, '1.5k': 0.024, '2k': 0.04, '2.5k': 0.066, '3.5k': 0.089, '4k': 0.11 },
  quality: { '1k': 0.03, '1.5k': 0.042, '2k': 0.06, '2.5k': 0.13, '3.5k': 0.203, '4k': 0.28 },
};

/** Which request schema and price table a BFL path belongs to: 'flux31' (/v1/flux-3.1-image), 'klein' (/v1/flux-3-image-klein),
 *  'flux3' (/v1/flux-3-image), or 'other' (any other path, which is priced like FLUX 3 as before). */
export function bflFamily(path) {
  const p = String(path || '');
  if (p.includes('klein')) return 'klein';
  if (/flux-3\.1-image/.test(p)) return 'flux31';
  return p.includes('flux-3-image') ? 'flux3' : 'other';
}

/** FLUX 3.1's mode: `mode` when it names one, else the BFL_IMAGE_MODE setting. "fast" or "quality"; anything else is "quality",
 *  which is BFL's own default and ours. */
export function bflMode(mode = null) {
  const m = String(mode || env('BFL_IMAGE_MODE') || '').trim().toLowerCase();
  return m === 'fast' ? 'fast' : 'quality';
}

/** The model as the logs, the stats and the generation log name it: the path, and on FLUX 3.1 the mode too
 *  ("/v1/flux-3.1-image:quality"), so Fast and Quality can be told apart in the report. Other paths are named by the path alone. */
export function bflModelId(path, mode = null) {
  return bflFamily(path) === 'flux31' ? `${path}:${bflMode(mode)}` : String(path || '');
}

/** The tier a "match_input" render of `megapixels` is billed at: the smallest with at least that many pixels (4k at most). */
export function matchInputTier(megapixels) {
  if (!Number.isFinite(megapixels) || megapixels <= 0) return '2k'; // size unknown: the app's own final size
  return (BFL_TIERS.find((t) => t.mp * SLACK >= megapixels) || BFL_TIERS[BFL_TIERS.length - 1]).tier;
}

/** The FLUX 3.1 tier a render of `megapixels` is billed at: the smallest with at least that many pixels (4k at most). */
export function tier31(megapixels) {
  if (!Number.isFinite(megapixels) || megapixels <= 0) return '2k'; // size unknown: the app's own final size
  return (BFL_TIERS_31.find((t) => t.mp * SLACK >= megapixels) || BFL_TIERS_31[BFL_TIERS_31.length - 1]).tier;
}

/** US dollars for one BFL image. `resolution` is a tier ("1k", "2k"...) or "match_input" / "match_first_image" (then `megapixels`
 *  is the output size). On FLUX 3.1 the price depends on the mode too: `mode`, else BFL_IMAGE_MODE. */
export function bflPriceUsd(path, resolution, megapixels = null, mode = null) {
  const r = String(resolution || '').toLowerCase();
  if (bflFamily(path) === 'flux31') {
    const table = BFL_PRICE_31[bflMode(mode)];
    if (r in table) return table[r];
    const named = /^(\d+(?:\.\d+)?)mp$/.exec(r); // "2MP"
    if (r === 'match_input' || r === 'match_first_image') return table[tier31(megapixels)];
    if (named) return table[tier31(Number(named[1]))];
    return table[r === '768' || r === '768sq' ? '1k' : '2k'];
  }
  const table = bflFamily(path) === 'klein' ? BFL_PRICE.klein : BFL_PRICE.full;
  const tier = r === 'match_input' ? matchInputTier(megapixels) : (r in table ? r : '2k');
  return table[tier];
}

/** US dollars for one Gemini call. Only image generation is priced; scene facts and checks are a fraction of a cent. */
export function geminiPriceUsd(kind) {
  return kind === 'image' ? envNum('GEMINI_IMAGE_USD', 0.05) : 0;
}
