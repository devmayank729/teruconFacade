// Reading an inspiration photo without a language model: dominant colours, line direction, style and glass share.
import * as cv from './cv.js';
import * as np from './np.js';
import { rgbToLab } from '../colour.js';

const hex2 = (n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).toUpperCase().padStart(2, '0');

/** `img` = { data: RGB uint8, w, h }. Port of the Python heuristic_reference. */
export function heuristicReference(img) {
  const { data, w, h } = img;
  const sw = 160, sh = Math.max(1, Math.trunc((160 * h) / w));
  const small = cv.resize(data, h, w, 3, sw, sh, 'linear');
  const n = sw * sh;
  const px = Float32Array.from(small);
  const { labels, centers } = cv.kmeans(px, n, 3, 4, 3, 20, 1.0);
  const counts = [0, 0, 0, 0];
  for (const l of labels) counts[l]++;
  const order = [0, 1, 2, 3].sort((a, b) => counts[b] - counts[a] || a - b);
  const cent = (i) => [centers[3 * i], centers[3 * i + 1], centers[3 * i + 2]];
  const palette = order.slice(0, 3).map((i) => '#' + cent(i).map((c) => hex2(Math.trunc(c))).join(''));
  const gray = Float32Array.from(cv.cvtColor(small, sh, sw, 'gray'));
  const gxArr = cv.sobelF32(gray, sh, sw, 1, 0), gyArr = cv.sobelF32(gray, sh, sw, 0, 1);
  let gx = 0, gy = 0;
  for (let i = 0; i < gxArr.length; i++) { gx += Math.abs(gxArr[i]); gy += Math.abs(gyArr[i]); }
  const pattern = gx > 1.25 * gy ? 'vertical' : (gy > 1.25 * gx ? 'horizontal' : 'grid');
  const labs = order.slice(0, 3).map((i) => rgbToLab(cent(i)));
  const Ls = labs.map((l) => l[0]);
  const spread = Math.max(...Ls) - Math.min(...Ls);
  const style = spread > 45 ? 'modern' : (spread < 18 ? 'minimalist' : 'contemporary');
  const hsv = cv.cvtColor(small, sh, sw, 'hsv');
  let glassy = 0;
  for (let i = 0; i < n; i++) {
    const H = hsv[3 * i], S = hsv[3 * i + 1], V = hsv[3 * i + 2];
    if (H > 90 && H < 130 && S > 40 && V < 170) glassy++;
  }
  glassy /= n;
  const warm = np.mean(Float64Array.from(labs.map((l) => l[2])));
  const systems = warm > 18 && pattern === 'vertical' ? [{ key: 'wood', sub: null }] : [{ key: 'acp', sub: null }];
  if (glassy > 0.12) systems.push({ key: 'glass', sub: null });
  return { palette, style, systems, finish: 'matte', pattern, has_glass: glassy > 0.12, source: 'heuristic' };
}
