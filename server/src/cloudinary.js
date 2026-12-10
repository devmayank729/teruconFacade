// Keeps a copy of every uploaded photo on Cloudinary, so what a visitor uploaded can still be looked at after the server's own
// disk is gone (Render's disk is wiped by every restart and deploy), and a problem photo can be reproduced.
//
// Two files per photo: the cleaned copy the server actually works from (what a problem would be reproduced with, no metadata),
// and the visitor's original file (it may carry GPS), stored as an "authenticated" asset that is not publicly deliverable.
//
// It runs in the background, after the visitor already has their answer: a Cloudinary outage, a slow upload or missing
// credentials can never delay or fail an upload. No SDK: a signed upload is one multipart POST. The settings are
// CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET (all three, or the archive is simply off).
import crypto from 'node:crypto';
import { env, envNum } from './config.js';
import { log, redact } from './log.js';
import { photoKeys } from './pipeline/common.js';
import { JobQueue, errMessage, now, retry } from './util.js';

class CloudinaryHttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const transient = (e) => (e instanceof CloudinaryHttpError ? [408, 420, 429, 500, 502, 503, 504].includes(e.status)
  : ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(e?.cause?.code || e?.code) || e?.name === 'TimeoutError');

/** The values a public_id, tag or context field may hold: nothing that could break the signed string or the context syntax. */
const safe = (v) => String(v ?? '').replace(/[^A-Za-z0-9_\-.:]/g, '').slice(0, 80);

export class Cloudinary {
  constructor() {
    this.queue = new JobQueue(Math.max(1, Math.trunc(envNum('CLOUDINARY_CONCURRENCY', 2))), 'archive');
  }

  get enabled() { return !!(env('CLOUDINARY_CLOUD_NAME') && env('CLOUDINARY_API_KEY') && env('CLOUDINARY_API_SECRET')); }

  /** SHA-1 of the signed parameters, sorted by name, joined as name=value&..., with the API secret appended. */
  sign(params) {
    const text = Object.keys(params).filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '').sort()
      .map((k) => `${k}=${Array.isArray(params[k]) ? params[k].join(',') : params[k]}`).join('&');
    return crypto.createHash('sha1').update(text + env('CLOUDINARY_API_SECRET')).digest('hex');
  }

  /** One signed upload. `params` are the signed fields (public_id, type, tags, context...). Returns Cloudinary's JSON answer. */
  async upload(data, filename, params) {
    const signed = { ...params, timestamp: Math.floor(Date.now() / 1000) };
    const form = new FormData();
    form.set('file', new Blob([data], { type: 'application/octet-stream' }), filename);
    form.set('api_key', env('CLOUDINARY_API_KEY'));
    form.set('signature', this.sign(signed));
    for (const [k, v] of Object.entries(signed)) if (v !== undefined && v !== null && v !== '') form.set(k, Array.isArray(v) ? v.join(',') : String(v));
    const url = `${env('CLOUDINARY_BASE').replace(/\/+$/, '')}/v1_1/${encodeURIComponent(env('CLOUDINARY_CLOUD_NAME'))}/image/upload`;
    const res = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(envNum('CLOUDINARY_TIMEOUT_S', 90) * 1000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new CloudinaryHttpError(res.status, redact((body.error && body.error.message) || `HTTP ${res.status}`));
    return body;
  }

  /** Queue the archive of one accepted photo. Never throws and never waits for Cloudinary. Returns true when it was queued. */
  queuePhoto(rt, sid, pid, { sha256 = '', device = '' } = {}) {
    if (!this.enabled) return false;
    if (this.queue.pending >= envNum('CLOUDINARY_MAX_QUEUE', 200)) {
      rt.telemetry.audit('photo_archive', { sid, pid, status: 'skipped', reason: 'queue_full' });
      return false;
    }
    this.queue.submit(() => this.archivePhoto(rt, sid, pid, { sha256, device })).catch((e) => log.warn('photo archive %s crashed: %s', String(sid).slice(0, 8), errMessage(e)));
    return true;
  }

  async archivePhoto(rt, sid, pid, { sha256, device }) {
    const t0 = performance.now();
    const k = photoKeys(sid, pid);
    const folder = safe(env('CLOUDINARY_FOLDER') || 'terucon') || 'terucon';
    const base = `${folder}/${safe(sid)}/${safe(pid)}`;
    const common = (kind) => ({
      tags: ['terucon', 'photo', kind, `sid_${safe(sid).slice(0, 8)}`], overwrite: 'true',
      context: `sid=${safe(sid)}|pid=${safe(pid)}|kind=${kind}|sha256=${safe(sha256)}|device=${safe(device)}`,
    });
    const pub = { sid, pid }, priv = {};
    let failed = null;
    for (const [kind, key, type, id] of [['clean', k.orig, 'upload', 'photo'], ['original', k.src, 'authenticated', 'original']]) {
      let data = null;
      try { data = await rt.media.get(key); } catch { data = null; }
      if (!data) { pub[kind] = { status: 'missing' }; continue; }
      try {
        const r = await retry(() => this.upload(data, `${id}.jpg`, { ...common(kind), public_id: `${base}/${id}`, type }), {
          tries: envNum('CLOUDINARY_TRIES', 4), baseMs: 1500, shouldRetry: transient,
        });
        pub[kind] = { status: 'ok', public_id: r.public_id, bytes: r.bytes, w: r.width, h: r.height, type };
        priv[kind] = { url: r.secure_url, asset_id: r.asset_id, version: r.version };
        if (kind === 'original') await rt.media.remove(key).catch(() => {}); // the copy on this disk is no longer needed
      } catch (e) {
        failed = errMessage(e);
        pub[kind] = { status: 'failed', error: failed };
      }
    }
    pub.status = failed ? 'failed' : 'ok';
    pub.ms = Math.round(performance.now() - t0);
    rt.telemetry.audit('photo_archive', pub, priv);
    // The session keeps the answer too, unless a newer photo replaced this one meanwhile.
    try {
      const sess = await rt.store.getSession(sid);
      if (sess && (sess.photo || {}).photo_id === pid) await rt.store.set(sid, { 'photo.cloud': { ...pub, ...priv, at: now() } });
    } catch (e) { log.warn('photo archive %s: could not save the result: %s', String(sid).slice(0, 8), errMessage(e)); }
  }
}
