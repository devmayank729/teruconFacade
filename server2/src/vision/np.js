// The few NumPy behaviours the pipeline relies on, with NumPy's exact conventions (linear-interpolated percentiles,
// median of an even count = mean of the middle two, central differences in np.gradient, zero-padded 'same' convolution).

/** Copy of the finite values selected by `pick` (or all finite values), sorted. */
function sortedFinite(a, pick = null) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if ((!pick || pick[i]) && Number.isFinite(a[i])) n++;
  const out = new Float64Array(n);
  let j = 0;
  for (let i = 0; i < a.length; i++) if ((!pick || pick[i]) && Number.isFinite(a[i])) out[j++] = a[i];
  out.sort();
  return out;
}

/** np.percentile(values, q) with linear interpolation, over finite values (np.nanpercentile) selected by `pick`. */
export function percentile(a, qs, pick = null) {
  const s = sortedFinite(a, pick);
  const one = (q) => {
    if (!s.length) return NaN;
    const pos = (q / 100) * (s.length - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  };
  return Array.isArray(qs) ? qs.map(one) : one(qs);
}

export const median = (a, pick = null) => percentile(a, 50, pick);

export function sum(a, pick = null) {
  let s = 0;
  for (let i = 0; i < a.length; i++) if (!pick || pick[i]) s += a[i];
  return s;
}

export function count(mask) {
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) n++;
  return n;
}

export function mean(a, pick = null) {
  let s = 0, n = 0;
  for (let i = 0; i < a.length; i++) if (!pick || pick[i]) { s += a[i]; n++; }
  return n ? s / n : NaN;
}

/** Row indices (0..h-1) that contain a non-zero value / column indices likewise. */
export function rowsAny(mask, h, w) {
  const out = [];
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) if (mask[o + x]) { out.push(y); break; }
  }
  return out;
}

export function colsAny(mask, h, w) {
  const seen = new Uint8Array(w);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) if (mask[o + x]) seen[x] = 1;
  }
  const out = [];
  for (let x = 0; x < w; x++) if (seen[x]) out.push(x);
  return out;
}

/** np.gradient of a 2-D float array: [d/dy, d/dx] with central differences inside and one-sided at the borders. */
export function gradient2d(a, h, w) {
  const gy = new Float32Array(h * w), gx = new Float32Array(h * w);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const i = o + x;
      gx[i] = w < 2 ? 0 : x === 0 ? a[i + 1] - a[i] : x === w - 1 ? a[i] - a[i - 1] : (a[i + 1] - a[i - 1]) / 2;
      gy[i] = h < 2 ? 0 : y === 0 ? a[i + w] - a[i] : y === h - 1 ? a[i] - a[i - w] : (a[i + w] - a[i - w]) / 2;
    }
  }
  return [gy, gx];
}

/** np.convolve(a, ones(k)/k, 'same') for odd k (zero padded). */
export function boxSame(a, k) {
  const n = a.length, r = (k - 1) >> 1;
  const out = new Float32Array(n);
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + a[i];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - r), hi = Math.min(n, i + r + 1);
    out[i] = (pre[hi] - pre[lo]) / k;
  }
  return out;
}

/** Per-column count of non-zero mask pixels (mask.sum(0)). */
export function colSums(mask, h, w) {
  const out = new Float32Array(w);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) if (mask[o + x]) out[x]++;
  }
  return out;
}

export const argmaxFirst = (a) => {
  let best = 0;
  for (let i = 1; i < a.length; i++) if (a[i] > a[best]) best = i;
  return best;
};

export const maxOf = (a) => {
  let m = -Infinity;
  for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i];
  return m;
};

/** Boolean ops on 0/1 masks (new arrays). */
export const and = (a, b) => { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] & b[i] ? 1 : 0; return o; };
export const or = (a, b) => { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] | b[i] ? 1 : 0; return o; };
export const not = (a) => { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] ? 0 : 1; return o; };
export const eqLabel = (labels, v) => { const o = new Uint8Array(labels.length); for (let i = 0; i < labels.length; i++) o[i] = labels[i] === v ? 1 : 0; return o; };
export const finiteMask = (a) => { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = Number.isFinite(a[i]) ? 1 : 0; return o; };

/** IEEE half -> float32 (npz arrays u, v and shading are stored as float16). */
export function halfToFloat(h16) {
  const out = new Float32Array(h16.length);
  for (let i = 0; i < h16.length; i++) {
    const h = h16[i];
    const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
    out[i] = e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024);
  }
  return out;
}
