// A thin, leak-proof layer over OpenCV (WASM). Every function takes and returns plain typed arrays, creates the cv.Mat
// objects it needs, and frees them in `finally`: a WASM heap leak would kill a long-running server.
//
// Conventions: images are interleaved RGB Uint8Array (h*w*3); masks are Uint8Array (h*w) with 0/1; floats are Float32Array.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let cv = null;
let loading = null;

export async function initCv() {
  if (cv) return cv;
  if (!loading) {
    loading = (async () => {
      let mod = require('@techstark/opencv-js');
      if (mod instanceof Promise) mod = await mod;
      else if (mod && typeof mod.then === 'function') mod = await mod;
      else if (mod && mod.ready) mod = await mod.ready;
      cv = mod;
      return cv;
    })();
  }
  return loading;
}

export function CV() {
  if (!cv) throw new Error('OpenCV is not initialised: await initCv() first');
  return cv;
}

/** Run `fn(track)` where `track(mat)` registers a Mat for deletion; everything tracked is freed afterwards. */
function scoped(fn) {
  const mats = [];
  const track = (m) => { mats.push(m); return m; };
  try {
    return fn(track);
  } finally {
    for (const m of mats) { try { if (m && !m.isDeleted()) m.delete(); } catch { /* already freed */ } }
  }
}

const u8 = (track, data, h, w, ch = 1) => {
  const m = track(new cv.Mat(h, w, ch === 1 ? cv.CV_8UC1 : ch === 3 ? cv.CV_8UC3 : cv.CV_8UC4));
  m.data.set(data);
  return m;
};
const f32 = (track, data, h, w) => {
  const m = track(new cv.Mat(h, w, cv.CV_32FC1));
  m.data32F.set(data);
  return m;
};
const outU8 = (m) => new Uint8Array(m.data);
const outF32 = (m) => new Float32Array(m.data32F);

export function rect(track, kw, kh = kw) {
  const k = track(new cv.Mat());
  const r = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kw, kh));
  r.copyTo(k);
  r.delete();
  return k;
}

function ellipse(track, kw, kh = kw) {
  const k = track(new cv.Mat());
  const r = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(kw, kh));
  r.copyTo(k);
  r.delete();
  return k;
}

// ---------------------------------------------------------------- colour
export const RGB2GRAY = 'gray', RGB2HSV = 'hsv', RGB2LAB = 'lab', LAB2RGB = 'lab2rgb';

/** RGB uint8 -> gray uint8 (h*w), HSV uint8 (h*w*3, H in 0..179), Lab uint8 (OpenCV 8-bit Lab) or back. */
export function cvtColor(data, h, w, code) {
  return scoped((track) => {
    const map = { gray: cv.COLOR_RGB2GRAY, hsv: cv.COLOR_RGB2HSV, lab: cv.COLOR_RGB2LAB, lab2rgb: cv.COLOR_LAB2RGB };
    const src = u8(track, data, h, w, 3);
    const dst = track(new cv.Mat());
    cv.cvtColor(src, dst, map[code]);
    return outU8(dst);
  });
}

// ---------------------------------------------------------------- filters
/** GaussianBlur on a float32 plane with sigma and ksize (0,0) (as cv2.GaussianBlur(x, (0, 0), sigma)). */
export function gaussF32(data, h, w, sigma) {
  return scoped((track) => {
    const src = f32(track, data, h, w);
    const dst = track(new cv.Mat());
    cv.GaussianBlur(src, dst, new cv.Size(0, 0), sigma, sigma, cv.BORDER_DEFAULT);
    return outF32(dst);
  });
}

/** GaussianBlur on a uint8 plane with an explicit odd kernel and sigma 0 (cv2.GaussianBlur(gray, (5, 5), 0)). */
export function gaussU8(data, h, w, ksize, sigma = 0) {
  return scoped((track) => {
    const src = u8(track, data, h, w, 1);
    const dst = track(new cv.Mat());
    cv.GaussianBlur(src, dst, new cv.Size(ksize, ksize), sigma, sigma, cv.BORDER_DEFAULT);
    return outU8(dst);
  });
}

/** GaussianBlur on an interleaved 3-channel uint8 image. */
export function gaussRGB(data, h, w, sigma) {
  return scoped((track) => {
    const src = u8(track, data, h, w, 3);
    const dst = track(new cv.Mat());
    cv.GaussianBlur(src, dst, new cv.Size(0, 0), sigma, sigma, cv.BORDER_DEFAULT);
    return outU8(dst);
  });
}

export function laplacianF32(data, h, w) {
  return scoped((track) => {
    const src = f32(track, data, h, w);
    const dst = track(new cv.Mat());
    cv.Laplacian(src, dst, cv.CV_32F, 1, 1, 0, cv.BORDER_DEFAULT);
    return outF32(dst);
  });
}

export function sobelF32(data, h, w, dx, dy, ksize = 3) {
  return scoped((track) => {
    const src = f32(track, data, h, w);
    const dst = track(new cv.Mat());
    cv.Sobel(src, dst, cv.CV_32F, dx, dy, ksize, 1, 0, cv.BORDER_DEFAULT);
    return outF32(dst);
  });
}

/** Canny on a gray uint8 plane; returns 0/255. */
export function canny(gray, h, w, lo, hi) {
  return scoped((track) => {
    const src = u8(track, gray, h, w, 1);
    const dst = track(new cv.Mat());
    cv.Canny(src, dst, lo, hi, 3, false);
    return outU8(dst);
  });
}

// ---------------------------------------------------------------- morphology (masks are 0/1 uint8)
export function morph(mask, h, w, op, kw, kh = kw, iterations = 1, shape = 'rect') {
  return scoped((track) => {
    const src = u8(track, mask, h, w, 1);
    const dst = track(new cv.Mat());
    const k = shape === 'ellipse' ? ellipse(track, kw, kh) : rect(track, kw, kh);
    const anchor = new cv.Point(-1, -1);
    const border = cv.morphologyDefaultBorderValue();
    if (op === 'dilate') cv.dilate(src, dst, k, anchor, iterations, cv.BORDER_CONSTANT, border);
    else if (op === 'erode') cv.erode(src, dst, k, anchor, iterations, cv.BORDER_CONSTANT, border);
    else {
      const code = { open: cv.MORPH_OPEN, close: cv.MORPH_CLOSE, gradient: cv.MORPH_GRADIENT }[op];
      cv.morphologyEx(src, dst, code, k, anchor, iterations, cv.BORDER_CONSTANT, border);
    }
    return outU8(dst);
  });
}

// ---------------------------------------------------------------- components
/** Connected components of a 0/1 mask. Returns { n, labels: Int32Array, stats: Int32Array(n*5: x, y, w, h, area) }. */
export function components(mask, h, w, connectivity = 8) {
  return scoped((track) => {
    const src = u8(track, mask, h, w, 1);
    const labels = track(new cv.Mat());
    const stats = track(new cv.Mat());
    const cents = track(new cv.Mat());
    const n = cv.connectedComponentsWithStats(src, labels, stats, cents, connectivity, cv.CV_32S);
    return { n, labels: new Int32Array(labels.data32S), stats: new Int32Array(stats.data32S) };
  });
}

/** Distance transform to the nearest zero pixel with per-pixel source labels (cv2.distanceTransformWithLabels, DIST_L2,
 *  mask 3, DIST_LABEL_PIXEL). */
export function distanceLabels(mask, h, w) {
  return scoped((track) => {
    const src = u8(track, mask, h, w, 1);
    const dist = track(new cv.Mat());
    const labels = track(new cv.Mat());
    cv.distanceTransformWithLabels(src, dist, labels, cv.DIST_L2, 3, cv.DIST_LABEL_PIXEL);
    return { dist: outF32(dist), labels: new Int32Array(labels.data32S) };
  });
}

/** Distance (Euclidean) from every pixel to the nearest ZERO pixel of `src` (0/1 or 0/255). Infinity-like (>= 1e5) when the
 *  image has no zero pixel. */
export function distanceToZero(src, h, w) {
  return scoped((track) => {
    const m = u8(track, src, h, w, 1);
    const dst = track(new cv.Mat());
    cv.distanceTransform(m, dst, cv.DIST_L2, cv.DIST_MASK_PRECISE);
    return outF32(dst);
  });
}

/** Dilation by a disk of radius r. OpenCV.js has no SIMD kernels, and a large elliptical structuring element took ~2 s on a
 *  2 MP mask (native OpenCV: ~0.1 s); "within distance r of the mask" is the same set and costs one distance transform. The
 *  rasterised ellipse is up to a pixel wider than this disk, which is far below the feather the masks are blended with. */
export function dilateDisk(mask, h, w, r) {
  if (r <= 0) return mask;
  const inv = new Uint8Array(mask.length);
  for (let i = 0; i < inv.length; i++) inv[i] = mask[i] ? 0 : 1;
  const d = distanceToZero(inv, h, w);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < out.length; i++) out[i] = mask[i] || d[i] <= r ? 1 : 0;
  return out;
}

/** Erosion by a disk of radius r: pixels farther than r from every background pixel (the border does not erode). */
export function erodeDisk(mask, h, w, r) {
  if (r <= 0) return mask;
  const d = distanceToZero(mask, h, w);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < out.length; i++) out[i] = mask[i] && d[i] > r ? 1 : 0;
  return out;
}

// ---------------------------------------------------------------- geometry
export const INTER = { nearest: 'nearest', linear: 'linear', cubic: 'cubic', area: 'area', lanczos: 'lanczos' };

function interp(name) {
  return { nearest: cv.INTER_NEAREST, linear: cv.INTER_LINEAR, cubic: cv.INTER_CUBIC, area: cv.INTER_AREA, lanczos: cv.INTER_LANCZOS4 }[name];
}

/** Resize a plane (ch=1), RGB (ch=3) or RGBA (ch=4) uint8 image, or a float32 plane (ch=1, type 'f32'). */
export function resize(data, h, w, ch, nw, nh, method = 'linear', type = 'u8') {
  return scoped((track) => {
    const src = type === 'f32' ? f32(track, data, h, w) : u8(track, data, h, w, ch);
    const dst = track(new cv.Mat());
    cv.resize(src, dst, new cv.Size(nw, nh), 0, 0, interp(method));
    return type === 'f32' ? outF32(dst) : outU8(dst);
  });
}

/** cv2.resize used by the Python `resize_to`: nearest for masks, INTER_AREA when shrinking width, else linear. */
export function resizeTo(data, h, w, ch, nw, nh, nearest = false, type = 'u8') {
  if (w === nw && h === nh) return data;
  const method = nearest ? 'nearest' : (w > nw ? 'area' : 'linear');
  return resize(data, h, w, ch, nw, nh, method, type);
}

/** Affine warp (2x3 matrix, row-major) with an optional inverse-map flag; border reflect (cv2.BORDER_REFLECT). */
export function warpAffine(data, h, w, ch, M, outW, outH, { inverse = false, method = 'linear', border = 'reflect' } = {}) {
  return scoped((track) => {
    const src = u8(track, data, h, w, ch);
    const dst = track(new cv.Mat());
    const m = track(cv.matFromArray(2, 3, cv.CV_64F, Array.from(M)));
    const flags = interp(method) | (inverse ? cv.WARP_INVERSE_MAP : 0);
    const b = border === 'reflect' ? cv.BORDER_REFLECT : cv.BORDER_CONSTANT;
    cv.warpAffine(src, dst, m, new cv.Size(outW, outH), flags, b, new cv.Scalar());
    return outU8(dst);
  });
}

/** ECC alignment (affine) of `input` to `template` (float32 gray planes, same size), with an optional 0/1 uint8 mask on
 *  the template. Returns { warp: Float64Array(6), cc }. Throws when ECC does not converge (like cv2.error). */
export function findTransformECC(template, input, h, w, mask, iterations = 60, eps = 1e-5, gaussFilt = 5) {
  return scoped((track) => {
    const t = f32(track, template, h, w);
    const i = f32(track, input, h, w);
    const warp = track(cv.matFromArray(2, 3, cv.CV_32F, [1, 0, 0, 0, 1, 0]));
    const m = mask ? u8(track, mask, h, w, 1) : track(new cv.Mat());
    const crit = new cv.TermCriteria(cv.TermCriteria_COUNT | cv.TermCriteria_EPS, iterations, eps);
    const cc = cv.findTransformECC(t, i, warp, cv.MOTION_AFFINE, crit, m, gaussFilt);
    return { warp: Float64Array.from(warp.data32F), cc };
  });
}

/** k-means on N points of dimension D (Float32Array N*D). Returns { labels: Int32Array, centers: Float32Array(K*D) }. */
export function kmeans(points, n, d, k, attempts = 3, maxIter = 20, eps = 1.0) {
  return scoped((track) => {
    const data = track(new cv.Mat(n, d, cv.CV_32F));
    data.data32F.set(points);
    const labels = track(new cv.Mat());
    const centers = track(new cv.Mat());
    const crit = new cv.TermCriteria(cv.TermCriteria_EPS | cv.TermCriteria_MAX_ITER, maxIter, eps);
    cv.kmeans(data, k, labels, crit, attempts, cv.KMEANS_PP_CENTERS, centers);
    return { labels: new Int32Array(labels.data32S), centers: new Float32Array(centers.data32F) };
  });
}

/** Probabilistic Hough line segments on a 0/non-zero uint8 edge plane. Returns Int32Array [x1, y1, x2, y2, ...].
 *  (OpenCV.js returns the segments as a 1 x N CV_32SC4 Mat, so the count is read from the data length.) */
export function houghLinesP(edges, h, w, { rho = 1, theta = Math.PI / 360, threshold = 15, minLength = 15, maxGap = 3 } = {}) {
  return scoped((track) => {
    const src = u8(track, edges, h, w, 1);
    const lines = track(new cv.Mat());
    cv.HoughLinesP(src, lines, rho, theta, threshold, minLength, maxGap);
    return new Int32Array(lines.data32S);
  });
}

/** Draw `text` (Hershey simplex, anti-aliased) on an interleaved RGBA uint8 image in place; (x, y) is the baseline start.
 *  A dark outline under the fill keeps it legible on any photo. */
export function drawTextRgba(rgba, h, w, text, x, y, scale, rgbaColour, thickness = 1) {
  scoped((track) => {
    const m = u8(track, rgba, h, w, 4);
    const org = new cv.Point(Math.round(x), Math.round(y));
    cv.putText(m, text, org, cv.FONT_HERSHEY_SIMPLEX, scale, new cv.Scalar(20, 20, 20, 230), thickness + 2, cv.LINE_AA);
    cv.putText(m, text, org, cv.FONT_HERSHEY_SIMPLEX, scale, new cv.Scalar(...rgbaColour), thickness, cv.LINE_AA);
    rgba.set(m.data);
  });
}

/** Telea inpainting of an RGB image where mask is non-zero. */
export function inpaint(rgb, mask, h, w, radius = 3) {
  return scoped((track) => {
    const src = u8(track, rgb, h, w, 3);
    const m = u8(track, mask, h, w, 1);
    const dst = track(new cv.Mat());
    cv.inpaint(src, m, dst, radius, cv.INPAINT_TELEA);
    return outU8(dst);
  });
}
