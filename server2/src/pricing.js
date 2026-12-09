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
// The columns are named by about their megapixels: 1, 1.5, 2, 2.5, 3.5 and 4 MP. EVIDENCE (docs/v3/decisions.md D9.2): our 2448 x 1632
// (3.98 MP) edits, sent with `match_first_image`, were reported by BFL at 5.5 credits in Fast and 14 credits in Quality, which is exactly
// the "4K" column at the 50% promotion ($0.11 and $0.28 at list). My first reading (the columns are the squares 1024...4096 pixels on a
// side, so 3.98 MP would be the 2K column) was wrong and put the estimate at less than half the bill. The price of a render is the
// smallest column with at least as many pixels as the output (2% slack); above 4 MP the 4K price grows with the megapixels (unmeasured,
// the cautious side). The size is the output's; input images are not billed on top. Only the 4 MP point is measured: the staging run's
// reported costs check the others (1 MP ideas, the 2k HD copy).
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
  { tier: '1k', mp: 1 }, { tier: '1.5k', mp: 1.5 }, { tier: '2k', mp: 2 }, { tier: '2.5k', mp: 2.5 }, { tier: '3.5k', mp: 3.5 }, { tier: '4k', mp: 4 },
];
// What the size names of the API come to in pixels (the API's 1k / 2k / 4k are the squares 1024, 2048 and 4096; FLUX 3's 1.5k and
// 768sq have no 3.1 name and are sent as 2MP and 1MP).
const MP_OF_LABEL_31 = { '1k': (1024 * 1024) / 1e6, '2k': (2048 * 2048) / 1e6, '4k': (4096 * 4096) / 1e6, '1.5k': 2, '768sq': 1, '768': 1 };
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

/** The FLUX 3.1 column a render of `megapixels` is billed in: the smallest with at least that many pixels, "4k" at most (above 4 MP
 *  bflPriceUsd scales the 4k price by the megapixels). Size unknown: "4k", the app's own final size (3.98 MP) and the cautious side. */
export function tier31(megapixels) {
  if (!Number.isFinite(megapixels) || megapixels <= 0) return '4k';
  return (BFL_TIERS_31.find((t) => t.mp * SLACK >= megapixels) || BFL_TIERS_31[BFL_TIERS_31.length - 1]).tier;
}

/** US dollars for one BFL image. `resolution` is a size name ("1k", "2k", "2MP"...) or "match_input" / "match_first_image" (then
 *  `megapixels` is the output size). On FLUX 3.1 the price depends on the mode too: `mode`, else BFL_IMAGE_MODE. */
export function bflPriceUsd(path, resolution, megapixels = null, mode = null) {
  const r = String(resolution || '').toLowerCase();
  if (bflFamily(path) === 'flux31') {
    const table = BFL_PRICE_31[bflMode(mode)];
    const named = /^(\d+(?:\.\d+)?)mp$/.exec(r); // "2MP"
    let mp = /^match_(input|first_image)$/.test(r) ? megapixels : (named ? Number(named[1]) : (MP_OF_LABEL_31[r] ?? null));
    if (!Number.isFinite(mp) || mp <= 0) mp = null; // unknown: the biggest column
    return mp !== null && mp * 1 > BFL_TIERS_31.at(-1).mp * SLACK ? table['4k'] * (mp / 4) : table[tier31(mp)];
  }
  const table = bflFamily(path) === 'klein' ? BFL_PRICE.klein : BFL_PRICE.full;
  const tier = r === 'match_input' ? matchInputTier(megapixels) : (r in table ? r : '2k');
  return table[tier];
}

// WaveSpeed (https://wavespeed.ai/models/black-forest-labs/flux-3.1-image/edit, read 2026-12-07), FLUX 3.1 Image, list prices per image:
// 1k $0.03 quality / $0.015 fast, 2k $0.06 / $0.04, 4k $0.28 / $0.11. These are BFL's own FLUX 3.1 figures for 1, 2 and 4 MP. Their page
// says the documented prices are for reference and the task's final charge prevails: not yet checked against a real bill.
const WAVESPEED_PRICE = { fast: { '1k': 0.015, '2k': 0.04, '4k': 0.11 }, quality: { '1k': 0.03, '2k': 0.06, '4k': 0.28 } };

/** US dollars for one WaveSpeed image. `tier` is WaveSpeed's own ("1k", "2k", "4k": providers/wavespeed.js wavespeedResolution). */
export function wavespeedPriceUsd(tier, mode = null) {
  const table = WAVESPEED_PRICE[bflMode(mode)];
  return table[String(tier).toLowerCase()] ?? table['4k'];
}

/** US dollars for one Gemini call. Only image generation is priced; scene facts and checks are a fraction of a cent. */
export function geminiPriceUsd(kind) {
  return kind === 'image' ? envNum('GEMINI_IMAGE_USD', 0.05) : 0;
}
