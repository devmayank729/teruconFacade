// Stateless session tokens and signed media URLs. Byte-compatible with the Python backend: the same SIGNING_KEY
// produces the same tokens and media signatures, so tokens in browsers' localStorage and image links already sent keep
// working across the switch.
import crypto from 'node:crypto';
import { env } from './config.js';
import { log } from './log.js';
import { now, safeEqual } from './util.js';

let devKey = null;

export function signingKey() {
  const k = env('SIGNING_KEY');
  if (k) return Buffer.from(k, 'utf8');
  if (!devKey) {
    // Python used one fixed, public development key. A random per-process key means an unconfigured server cannot
    // be talked into accepting forged tokens; sessions simply end when it restarts (the store is in memory anyway).
    log.warn('SIGNING_KEY is not set; using a random key for this process (sessions end on restart)');
    devKey = crypto.randomBytes(32);
  }
  return devKey;
}

const sig = (msg, n = 32) => crypto.createHmac('sha256', signingKey()).update(msg).digest('base64url').slice(0, n);

export const sessionToken = (sid) => sig('session:' + sid);
export const checkToken = (sid, token) => !!token && safeEqual(sessionToken(sid), token);

export function signMedia(key, ttl = 48 * 3600) {
  const exp = Math.floor(now()) + ttl;
  return [exp, sig(`media:${key}:${exp}`, 24)];
}

export function checkMedia(key, exp, signature) {
  if (!/^\d{1,12}$/.test(String(exp ?? ''))) return false;
  if (Number(exp) < now()) return false;
  return !!signature && safeEqual(sig(`media:${key}:${exp}`, 24), signature);
}

export function mediaUrl(base, key) {
  const [exp, s] = signMedia(key);
  return `${base.replace(/\/+$/, '')}/media/${key}?exp=${exp}&sig=${s}`;
}

/** Turn every 'xxx_mediakey' field into a signed 'xxx' URL for the browser. */
export function materialize(obj, base) {
  if (Array.isArray(obj)) return obj.map((x) => materialize(x, base));
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.endsWith('_mediakey')) out[k.slice(0, -'_mediakey'.length)] = v ? mediaUrl(base, v) : '';
      else out[k] = materialize(v, base);
    }
    return out;
  }
  return obj;
}
