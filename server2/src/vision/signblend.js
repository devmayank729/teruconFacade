// The building-name sign drawn by the image model (SIGN_MODE=ai), blended into the finished design.
//
// The model hands back the whole picture with the sign added, but smaller than the design, sometimes nudged by a few pixels,
// and with small changes elsewhere (tone, texture, now and then a window it moved to make room). Only the sign's own region is
// taken from it: inside a padded box around the sign (the box the checker read the letters in), the pixels the model changed.
// Every pixel outside that box stays exactly as it was in the design. Before that, the model's picture is aligned to the
// design on a ring around the box (normalised cross-correlation over small shifts) and colour-matched on the same ring, so no
// seam shows. A picture that does not line up (cropped, reframed) is refused, and the caller tries again or leaves the sign off.

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export const BLEND = Object.freeze({
  MIN_NCC: 0.72,          // the ring around the sign must match the design at least this well after alignment
  MAX_SHIFT: 0.012,       // largest misalignment searched, as a share of the long side
  MAX_BOX: 0.4,           // a "sign" box larger than this share of the picture is not a sign
  MIN_BOX: 0.0004,        // nor one smaller than this
  MIN_CHANGED: 0.01,      // inside the box at least this share must differ from the design, or nothing was drawn there
  MAX_ASPECT: 0.03,       // the model's picture must keep the design's shape to within 3%
});

/** box_2d [ymin, xmin, ymax, xmax] on 0..1000 (Gemini's convention) as a pixel box [x0, y0, x1, y1] on a W×H picture, or null
 *  when it is not a usable sign box. */
export function boxFrom1000(b, W, H) {
  if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite)) return null;
  const [ymin, xmin, ymax, xmax] = b.map((v) => clamp(v, 0, 1000) / 1000);
  if (!(xmax > xmin && ymax > ymin)) return null;
  const area = (xmax - xmin) * (ymax - ymin);
  if (area < BLEND.MIN_BOX || area > BLEND.MAX_BOX) return null;
  return [xmin * W, ymin * H, xmax * W, ymax * H];
}

/** corners [x_tl, y_tl, x_tr, y_tr, x_br, y_br, x_bl, y_bl] on 0..1000 (the slanted outline around the letters) as pixel
 *  points, or null when they are not a convex quadrilateral near `box` (then the box alone is used). */
export function quadFrom1000(c, W, H, box) {
  if (!Array.isArray(c) || c.length !== 8 || !c.every(Number.isFinite) || !box) return null;
  const P = [0, 1, 2, 3].map((i) => [clamp(c[2 * i], 0, 1000) / 1000 * W, clamp(c[2 * i + 1], 0, 1000) / 1000 * H]);
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const [a, b, d] = [P[i], P[(i + 1) % 4], P[(i + 2) % 4]];
    const z = (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]);
    if (Math.abs(z) < 1e-6) return null;
    if (sign && Math.sign(z) !== sign) return null;
    sign = Math.sign(z);
  }
  const [x0, y0, x1, y1] = box, mx = (x1 - x0) * 0.15 + 4, my = (y1 - y0) * 0.15 + 4;
  if (!P.every(([x, y]) => x >= x0 - mx && x <= x1 + mx && y >= y0 - my && y <= y1 + my)) return null;
  return P;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
/** Distance from (x, y) to the convex polygon P (0 inside). */
function polyDist(P, x, y) {
  let inside = true, best = Infinity, s0 = 0;
  for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length], ex = b[0] - a[0], ey = b[1] - a[1];
    const z = ex * (y - a[1]) - ey * (x - a[0]);
    if (z !== 0) { const sg = Math.sign(z); if (s0 && sg !== s0) inside = false; s0 = s0 || sg; }
    const t = clamp(((x - a[0]) * ex + (y - a[1]) * ey) / (ex * ex + ey * ey), 0, 1);
    best = Math.min(best, Math.hypot(x - a[0] - t * ex, y - a[1] - t * ey));
  }
  return inside ? 0 : best;
}

/** The model's picture keeps the design's framing closely enough to be blended (same shape to within MAX_ASPECT). */
export const sameFrame = (w, h, W, H) => Math.abs(w / h - W / H) / (W / H) <= BLEND.MAX_ASPECT;

function grayDown(rgb, W, H, f) {
  const w = Math.max(1, Math.floor(W / f)), h = Math.max(1, Math.floor(H / f)), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) {
      const k = ((y * f + j) * W + (x * f + i)) * 3;
      s += 0.299 * rgb[k] + 0.587 * rgb[k + 1] + 0.114 * rgb[k + 2];
    }
    out[y * w + x] = s / (f * f);
  }
  return { g: out, w, h };
}

/** Normalised cross-correlation of A (unshifted) with B shifted by (dx, dy), over the ring pixels `idx` of a w×h grid
 *  (every `step`-th one). */
function nccShift(A, B, w, h, idx, dx, dy, step = 1) {
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let q = 0; q < idx.length; q += step) {
    const p = idx[q], x = p % w, y = (p - x) / w, xb = x + dx, yb = y + dy;
    if (xb < 0 || yb < 0 || xb >= w || yb >= h) continue;
    const a = A[p], b = B[yb * w + xb];
    n++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
  }
  if (n < 50) return -1;
  const va = saa - sa * sa / n, vb = sbb - sb * sb / n;
  if (va <= 1e-6 || vb <= 1e-6) return -1;
  return (sab - sa * sb / n) / Math.sqrt(va * vb);
}

function ringIdx(w, h, inner, outer) {
  const out = [];
  for (let y = outer.y0; y < outer.y1; y++) for (let x = outer.x0; x < outer.x1; x++) {
    if (x >= inner.x0 && x < inner.x1 && y >= inner.y0 && y < inner.y1) continue;
    out.push(y * w + x);
  }
  return Int32Array.from(out);
}

/** Separable box blur of a w×h float field (edges clamped). */
function boxBlur(src, w, h, r) {
  if (r < 1) return src;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let i = -r; i <= r; i++) s += src[y * w + clamp(i, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = s / n;
      s += src[y * w + clamp(x + r + 1, 0, w - 1)] - src[y * w + clamp(x - r, 0, w - 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let i = -r; i <= r; i++) s += tmp[clamp(i, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s / n;
      s += tmp[clamp(y + r + 1, 0, h - 1) * w + x] - tmp[clamp(y - r, 0, h - 1) * w + x];
    }
  }
  return out;
}

const smooth = (lo, hi, v) => { const t = clamp((v - lo) / (hi - lo), 0, 1); return t * t * (3 - 2 * t); };

/**
 * Blend the sign from `edit` into `plate`. Both are interleaved RGB Uint8Arrays of the same W×H (resize the model's picture
 * first). `box` is the sign's pixel box [x0, y0, x1, y1]; `quad` (optional, from quadFrom1000) the slanted outline around the
 * letters: on a sign seen at an angle the box also holds sky or wall the model may have redrawn (on one test design, crane rods
 * in the sky came out as ghosts), so only a band around the outline is taken. Returns { data, region, shift, ncc, gain, changed }
 * or { reject: 'ai_misaligned' | 'ai_no_sign' | 'ai_box' }. Pixels outside `region` are the plate's own, byte for byte.
 */
export function blendSign(plate, edit, W, H, box, quad = null) {
  if (!box) return { reject: 'ai_box' };
  const [bx0, by0, bx1, by1] = box, bw = bx1 - bx0, bh = by1 - by0, m = Math.min(W, H);
  // letters' standoff shadows fall below and beside the box the checker drew
  const px = Math.max(bw * 0.06, W * 0.012), pyT = Math.max(bh * 0.25, H * 0.01), pyB = Math.max(bh * 0.5, H * 0.015);
  const R = { x0: clamp(Math.floor(bx0 - px), 0, W), y0: clamp(Math.floor(by0 - pyT), 0, H), x1: clamp(Math.ceil(bx1 + px), 0, W), y1: clamp(Math.ceil(by1 + pyB), 0, H) };
  if (R.x1 - R.x0 < 4 || R.y1 - R.y0 < 4) return { reject: 'ai_box' };
  const rw = Math.max(16, Math.round(m * 0.06));
  const O = { x0: Math.max(0, R.x0 - rw), y0: Math.max(0, R.y0 - rw), x1: Math.min(W, R.x1 + rw), y1: Math.min(H, R.y1 + rw) };

  // 1. alignment: coarse (long side ~512 px), then refined at full size
  const f = Math.max(1, Math.round(Math.max(W, H) / 512));
  const A = grayDown(plate, W, H, f), Bd = grayDown(edit, W, H, f);
  const sc = (r) => ({ x0: Math.floor(r.x0 / f), y0: Math.floor(r.y0 / f), x1: Math.min(A.w, Math.ceil(r.x1 / f)), y1: Math.min(A.h, Math.ceil(r.y1 / f)) });
  const ringC = ringIdx(A.w, A.h, sc(R), sc(O));
  if (ringC.length < 200) return { reject: 'ai_box' };
  const S = Math.max(1, Math.ceil(BLEND.MAX_SHIFT * Math.max(W, H) / f));
  let best = { ncc: -2, dx: 0, dy: 0 };
  for (let dy = -S; dy <= S; dy++) for (let dx = -S; dx <= S; dx++) {
    const c = nccShift(A.g, Bd.g, A.w, A.h, ringC, dx, dy, 2);
    if (c > best.ncc) best = { ncc: c, dx, dy };
  }
  const Af = grayDown(plate, W, H, 1), Bf = grayDown(edit, W, H, 1);
  const ringF = ringIdx(W, H, R, O), stepF = Math.max(1, Math.round(ringF.length / 60000));
  let fine = { ncc: -2, dx: best.dx * f, dy: best.dy * f };
  for (let dy = best.dy * f - f; dy <= best.dy * f + f; dy++) for (let dx = best.dx * f - f; dx <= best.dx * f + f; dx++) {
    const c = nccShift(Af.g, Bf.g, W, H, ringF, dx, dy, stepF);
    if (c > fine.ncc) fine = { ncc: c, dx, dy };
  }
  if (!(fine.ncc >= BLEND.MIN_NCC)) return { reject: 'ai_misaligned', ncc: +fine.ncc.toFixed(3) };
  const { dx, dy } = fine;
  const at = (x, y) => ((clamp(y + dy, 0, H - 1) * W) + clamp(x + dx, 0, W - 1)) * 3; // the edit's pixel matching design (x, y)

  // 2. colour match on the same ring (the model shifts exposure and white balance a little)
  const gain = [1, 1, 1], off = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0;
    for (let q = 0; q < ringF.length; q += stepF) {
      const p = ringF[q], x = p % W, y = (p - x) / W, a = plate[p * 3 + c], b = edit[at(x, y) + c];
      n++; sa += a; sb += b; saa += a * a; sbb += b * b;
    }
    const ma = sa / n, mb = sb / n, sda = Math.sqrt(Math.max(1e-6, saa / n - ma * ma)), sdb = Math.sqrt(Math.max(1e-6, sbb / n - mb * mb));
    gain[c] = clamp(sda / sdb, 0.85, 1.18);
    off[c] = clamp(ma - gain[c] * mb, -40, 40);
  }

  // 3. the mask: where the (aligned, matched) model picture differs from the design, softened and grown a little to take the
  //    letters' anti-aliasing and shadows, then feathered towards the edge of the region so no box edge can show
  const rw0 = R.x1 - R.x0, rh0 = R.y1 - R.y0, E = new Float32Array(rw0 * rh0 * 3), D = new Float32Array(rw0 * rh0);
  for (let y = 0; y < rh0; y++) for (let x = 0; x < rw0; x++) {
    const X = R.x0 + x, Y = R.y0 + y, k = (Y * W + X) * 3, e = at(X, Y), i = y * rw0 + x;
    let d = 0;
    for (let c = 0; c < 3; c++) {
      const v = clamp(gain[c] * edit[e + c] + off[c], 0, 255);
      E[i * 3 + c] = v;
      d = Math.max(d, Math.abs(v - plate[k + c]));
    }
    D[i] = d;
  }
  const rb = Math.max(1, Math.round(m * 0.002)), rd = Math.max(2, Math.round(m * 0.004));
  const Db = boxBlur(D, rw0, rh0, rb), M0 = new Float32Array(rw0 * rh0);
  let changed = 0;
  for (let i = 0; i < M0.length; i++) { M0[i] = smooth(14, 40, Db[i]); changed += M0[i]; }
  changed /= M0.length;
  if (changed < BLEND.MIN_CHANGED) return { reject: 'ai_no_sign', changed: +changed.toFixed(4) };
  const G = boxBlur(M0, rw0, rh0, rd), fw = Math.max(4, Math.min(px, pyT) * 0.6);
  // the band around the outline: as wide as about half the letters' height (their shadows and standoffs), fading out
  const qh = quad ? (dist(quad[0], quad[3]) + dist(quad[1], quad[2])) / 2 : 0, qm = Math.max(6, qh * 0.5, m * 0.006);
  const out = new Uint8Array(plate);
  for (let y = 0; y < rh0; y++) for (let x = 0; x < rw0; x++) {
    const i = y * rw0 + x, edge = Math.min(x, y, rw0 - 1 - x, rh0 - 1 - y);
    const q = quad ? 1 - smooth(qm * 0.55, qm, polyDist(quad, R.x0 + x + 0.5, R.y0 + y + 0.5)) : 1;
    const a = clamp(Math.min(1, G[i] * 2.5), 0, 1) * clamp(edge / fw, 0, 1) * q;
    if (a <= 0) continue;
    const k = ((R.y0 + y) * W + (R.x0 + x)) * 3;
    for (let c = 0; c < 3; c++) out[k + c] = Math.round(plate[k + c] * (1 - a) + E[i * 3 + c] * a);
  }
  return { data: out, region: [R.x0, R.y0, R.x1, R.y1], shift: [dx, dy], ncc: +fine.ncc.toFixed(3), gain: gain.map((g) => +g.toFixed(3)), changed: +changed.toFixed(3) };
}
