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
// Gemini (`GEMINI_IMAGE_MODEL`, first candidate gemini-nano-banana-2.1), https://aistudio.google.com/docs/pricing, 2026-12-04:
//   Standard: $0.0336 per 1K image, $0.0504 per 2K image. GEMINI_IMAGE_USD defaults to the 2K price. Text calls are not priced.
import { envNum } from './config.js';

const SLACK = 1.02;
const BFL_TIERS = [
  { tier: '768', mp: (768 * 768) / 1e6 }, { tier: '1k', mp: (1024 * 1024) / 1e6 }, { tier: '1.5k', mp: (1536 * 1536) / 1e6 },
  { tier: '2k', mp: (2048 * 2048) / 1e6 }, { tier: '4k', mp: (4096 * 4096) / 1e6 },
];
const BFL_PRICE = {
  full: { '768': 0.041, '1k': 0.048, '1.5k': 0.07, '2k': 0.10, '4k': 0.607 },
  klein: { '768': 0.008, '1k': 0.009, '1.5k': 0.011, '2k': 0.014, '4k': 0.036 },
};

/** The tier a "match_input" render of `megapixels` is billed at: the smallest with at least that many pixels (4k at most). */
export function matchInputTier(megapixels) {
  if (!Number.isFinite(megapixels) || megapixels <= 0) return '2k'; // size unknown: the app's own final size
  return (BFL_TIERS.find((t) => t.mp * SLACK >= megapixels) || BFL_TIERS[BFL_TIERS.length - 1]).tier;
}

/** US dollars for one BFL image. `resolution` is a tier ("1k", "2k"...) or "match_input" (then `megapixels` is the output size). */
export function bflPriceUsd(path, resolution, megapixels = null) {
  const table = String(path || '').includes('klein') ? BFL_PRICE.klein : BFL_PRICE.full;
  const r = String(resolution || '').toLowerCase();
  const tier = r === 'match_input' ? matchInputTier(megapixels) : (r in table ? r : '2k');
  return table[tier];
}

/** US dollars for one Gemini call. Only image generation is priced; scene facts and checks are a fraction of a cent. */
export function geminiPriceUsd(kind) {
  return kind === 'image' ? envNum('GEMINI_IMAGE_USD', 0.05) : 0;
}
