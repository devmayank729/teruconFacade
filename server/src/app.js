// The HTTP API (Express 5). Same contract as the Python backend: docs/INTEGRATION.md. Differences are the fixes listed in
// docs/MIGRATION_BUGS.md.
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { checkMedia, checkToken, materialize, mediaUrl, sessionToken, signingKey } from './auth.js';
import { mountAdminApi } from './admin/api.js';
import { adminPageRouter } from './admin/router.js';
import { buildClientInfo, visitorIp } from './clientinfo.js';
import { ApiError } from './errors.js';
import { DELIVERY_EVENTS } from './genlog.js';
import { DEFAULT_RATES, SYSTEM_INFO, defaultCatalogue, publicCatalogue } from './catalogue.js';
import { VARIANTS, env, envNum, envOn } from './config.js';
import { reelItems } from './design.js';
import { busyError } from './guard.js';
import { scanUpload } from './uploadscan.js';
import { log } from './log.js';
import { contentTypeFor } from './media.js';
import { warmPerception, perceptionHeaders, remoteStatus } from './pipeline/analyze.js';
import { MAX_PHOTO, MAX_REEL_ITEMS, MAX_SMALL, MIN_PHOTO_SIDE, REEL_BUSY_S, photoKeys } from './pipeline/common.js';
import { queueFinalsLocked } from './pipeline/finals.js';
import { queueSigns } from './pipeline/sign.js';
import { addReelRound, ensureReel, reelPublic, trimReelToFirstRound } from './pipeline/reel.js';
import { siteRouter } from './site.js';
import {
  cleanClientJson, errMessage, getPath, jsonable, newId, now, safeEqual, stableHash, truthy,
} from './util.js';
import { NotAnImage, loadRgb, toJpeg, toPng } from './vision/image.js';

export { ApiError };

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const SID = /^[0-9a-f]{32}$/;
const RID = /^[A-Za-z0-9_-]{1,64}$/;

export function snapshot(sess) {
  const ph = sess.photo || {};
  const photo = Object.keys(ph).length
    ? Object.fromEntries(['photo_id', 'status', 'floors', 'floors_confidence', 'width_m', 'height_m', 'ground_floor_m', 'floor_height_m', 'issues', 'outline_url_mediakey', 'url_mediakey'].map((k) => [k, ph[k] ?? null]))
    : null;
  const reel = {
    items: reelItems(sess).map((i) => ({ ...reelPublic(i), ...Object.fromEntries(['status', 'url_mediakey', 'reaction', 'preview'].map((k) => [k, i[k] ?? null])) })),
  };
  const finals = {};
  for (const v of VARIANTS) {
    const f = (sess.finals || {})[v];
    finals[v] = !f ? { status: 'idle' } : {
      status: f.status, attempt: f.attempt || 0, url_mediakey: f.url_mediakey || '', preview: f.preview || false,
      products: f.products || [], hd_mediakey: f.hd_mediakey || '', ...(f.spec?.title ? { title: f.spec.title, why: f.spec.why } : {}),
      sign: f.sign ?? null,
    };
  }
  return { session_id: sess._id, door: sess.door ?? null, brief: sess.brief ?? null, photo, reel, finals, estimate: sess.estimate ?? null, last_event_id: sess.seq || 0 };
}

/** Everything the catalogue PUT accepts, checked. Python checked only id and hex, so a malformed rate table or an unknown
 *  system key was stored and then broke every estimate or render for every session. */
export function validateCatalogue(cat) {
  const bad = (code, text) => { throw new ApiError(400, code, text); };
  if (!isObj(cat) || !Array.isArray(cat.systems) || !cat.systems.length) bad('bad_catalogue', 'catalogue.systems must be a list of systems with keys.');
  const ids = new Set();
  let nonGlass = 0, total = 0;
  for (const s of cat.systems) {
    if (!isObj(s) || !s.key || typeof s.key !== 'string') bad('bad_catalogue', 'catalogue.systems must be a list of systems with keys.');
    if (!(s.key in SYSTEM_INFO)) bad('bad_catalogue', `Unknown system "${s.key}". Known: ${Object.keys(SYSTEM_INFO).join(', ')}.`);
    if (s.products === undefined) s.products = [];
    if (!Array.isArray(s.products)) bad('bad_catalogue', `${s.key}.products must be a list.`);
    if (s.rates_inr_sqft === undefined) s.rates_inr_sqft = DEFAULT_RATES[s.key];
    const r = s.rates_inr_sqft;
    if (!Array.isArray(r) || !r.length || r.some((x) => !Array.isArray(x) || x.length !== 2 || x.some((n) => typeof n !== 'number' || !Number.isFinite(n) || n < 0) || x[0] > x[1])) {
      bad('bad_catalogue', `${s.key}.rates_inr_sqft must be a list of [low, high] INR-per-sq-ft pairs, one per tier.`);
    }
    if (s.module_m !== undefined && (!Array.isArray(s.module_m) || s.module_m.length !== 2 || s.module_m.some((n) => !(n > 0)))) bad('bad_catalogue', `${s.key}.module_m must be [width, height] in metres.`);
    for (const p of s.products) {
      if (!isObj(p) || typeof p.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(p.id) || !/^#?[0-9a-fA-F]{6}$/.test(String(p.hex ?? ''))) {
        bad('bad_product', `Product needs an id (letters, digits, . _ -) and a #RRGGBB hex: ${isObj(p) ? p.id : p}`);
      }
      if (ids.has(p.id)) bad('bad_product', `Duplicate product id: ${p.id}`);
      ids.add(p.id);
      p.hex = '#' + String(p.hex).replace(/^#/, '').toUpperCase();
      if (typeof p.name !== 'string' || !p.name.trim()) bad('bad_product', `Product ${p.id} needs a non-empty name.`);
      if (p.system !== undefined && p.system !== s.key) bad('bad_product', `Product ${p.id} is listed under ${s.key} but says system ${p.system}.`);
      p.system = s.key;
      if (p.tier === undefined) p.tier = 1;
      if (!Number.isInteger(p.tier) || p.tier < 0 || p.tier > 3) bad('bad_product', `Product ${p.id}: tier must be 0 to 3.`);
      if (typeof p.img_key !== 'string') p.img_key = '';
      total++;
      if (s.key !== 'glass') nonGlass++;
    }
  }
  if (total > 3000) bad('bad_catalogue', 'Too many products (3000 at most).');
  if (!nonGlass) bad('bad_catalogue', 'The catalogue needs at least one cladding product (not glass), or no design can be planned.');
  for (const s of cat.systems) for (const p of s.products) for (const id of ids) {
    if (p.name.toLowerCase().includes(id.toLowerCase())) bad('bad_product', `Product ${p.id}: name must not contain a product id (${id}).`);
  }
  return cat;
}

export function createApp(rt) {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  const tp = env('TRUST_PROXY');
  if (tp) app.set('trust proxy', tp === 'true' ? true : /^\d+$/.test(tp) ? Number(tp) : tp);

  // ------------------------------------------------------------------ helpers
  const baseUrl = (req) => {
    const pub = env('PUBLIC_BASE_URL');
    if (pub) return pub.replace(/\/+$/, '');
    const first = (v) => String(v || '').split(',')[0].trim();
    let host = first(req.get('x-forwarded-host')) || req.get('host') || 'localhost';
    if (!/^[A-Za-z0-9.\-:[\]]+$/.test(host)) host = 'localhost';
    let proto = first(req.get('x-forwarded-proto')) || req.protocol;
    if (!['http', 'https'].includes(proto)) proto = 'http';
    return `${proto}://${host}`;
  };
  const bearer = (req) => {
    const h = req.get('authorization') || '';
    return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
  };
  const adminOk = (req) => { const t = env('ADMIN_TOKEN'); return !!t && safeEqual(bearer(req), t); };

  /** The visitor's address as the admin panel shows it, from src/clientinfo.js: Cloudflare's header first (Render sits behind
   *  Cloudflare, so the proxy chain alone shows Cloudflare's own address for everybody), then the proxy chain. */
  const clientIp = (req) => visitorIp(req, { trustProxy: !!app.get('trust proxy'), pinnedHeader: env('CLIENT_IP_HEADER') }).ip;

  /** What is kept about a visitor when their session starts: the request's network facts, the parsed browser and, when the page
   *  sent one, its own report of the device (whitelisted and length-capped). `device` is a short keyed hash of address +
   *  browser, so sessions from the same device can be recognised without comparing addresses by eye. */
  const clientInfo = (req, report = null) => buildClientInfo(req, { signingKey: signingKey(), trustProxy: !!app.get('trust proxy'), pinnedHeader: env('CLIENT_IP_HEADER'), report });

  const limiter = (name, windowMs, dflt, extra = {}) => {
    if (!envOn('RATE_LIMIT')) return (req, res, next) => next();
    return rateLimit({
      windowMs, limit: envNum(`RATE_LIMIT_${name}`, dflt), standardHeaders: 'draft-7', legacyHeaders: false,
      validate: { trustProxy: false, xForwardedForHeader: false },
      handler: (req, res) => res.status(429).json({ code: 'rate_limited', text: 'Too many requests. Please wait a moment and try again.' }),
      ...extra,
    });
  };
  const rl = {
    sessions: limiter('SESSIONS', 10 * 60_000, 120),
    uploads: limiter('UPLOADS', 10 * 60_000, 60),
    quotes: limiter('QUOTES', 10 * 60_000, 20),
    warm: limiter('WARM', 10 * 60_000, 120),
    adminFails: limiter('ADMIN_FAILS', 15 * 60_000, 20, { skipSuccessfulRequests: true }),
  };

  const jsonBody = (limit = 65536) => [
    express.json({ limit, type: () => true, strict: true }),
    (req, res, next) => {
      if (req.body === undefined || req.body === null) req.body = {};
      if (!isObj(req.body)) return next(new ApiError(400, 'bad_json', 'Request body must be a JSON object.'));
      next();
    },
  ];

  const upload = (limit) => {
    const m = multer({ storage: multer.memoryStorage(), limits: { fileSize: limit, files: 1, fields: 10, parts: 12, fieldSize: 65536 } }).single('file');
    return (req, res, next) => {
      if (!/multipart\/form-data/i.test(req.get('content-type') || '')) return next(new ApiError(400, 'multipart_required', 'Send the file as multipart form data in a field named file.'));
      m(req, res, (err) => {
        if (!err) return req.file ? next() : next(new ApiError(400, 'file_missing', 'No file was sent.'));
        if (err.code === 'LIMIT_FILE_SIZE') return next(new ApiError(413, 'too_large', 'That file is too large.'));
        if (err.code && String(err.code).startsWith('LIMIT_')) return next(new ApiError(400, 'file_missing', 'No file was sent.'));
        return next(new ApiError(400, 'bad_upload', 'The upload could not be read.'));
      });
    };
  };

  /** Session auth: the bearer token; the stream also takes ?token= (EventSource cannot set headers). */
  const auth = (allowQuery = false) => async (req, res, next) => {
    const sid = req.params.sid;
    const tok = bearer(req) || (allowQuery && typeof req.query.token === 'string' ? req.query.token : '');
    if (!SID.test(sid || '') || !checkToken(sid, tok)) throw new ApiError(401, 'unauthorized', 'Your session has expired. Please start again.');
    const sess = await rt.store.getSession(sid);
    if (!sess) throw new ApiError(404, 'session_not_found', 'This session no longer exists. Please start again.');
    req.sess = sess;
    next();
  };

  // ------------------------------------------------------------------ middleware
  let proxyWarned = false;
  app.use((req, res, next) => {
    // Behind nginx / a load balancer every client arrives from the proxy's address. Unless TRUST_PROXY says to read the real
    // one, the rate limits would count the WHOLE SITE as one client. Say so, once, instead of throttling customers silently.
    if (!proxyWarned && req.headers['x-forwarded-for'] && !app.get('trust proxy') && envOn('RATE_LIMIT')) {
      proxyWarned = true;
      log.warn('requests carry X-Forwarded-For but TRUST_PROXY is not set: all clients share the proxy\'s address for rate limiting. Set TRUST_PROXY=1 (one proxy in front) or RATE_LIMIT=0.');
    }
    next();
  });
  app.use((req, res, next) => {
    req.id = crypto.randomBytes(5).toString('hex');
    res.setHeader('X-Request-Id', req.id);
    next();
  });
  app.use(rt.telemetry.accessLog(clientIp)); // one line per write, slow, failed or cut-off request, with memory
  // The page itself (index.html and its scripts and images), so page and API share one address. Mounted before the API's
  // helmet: that CSP is right for JSON and images but would stop the page's scripts from running.
  const site = siteRouter();
  if (site) app.use(site);
  app.use(adminPageRouter()); // /admin and its script and stylesheet, with their own security headers
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  const origins = env('CORS_ORIGINS').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
  app.use(cors({ origin: origins.length === 0 || origins.includes('*') ? '*' : origins, exposedHeaders: ['ETag', 'X-Request-Id'], maxAge: 600 }));

  // ------------------------------------------------------------------ routes
  app.get('/health', async (req, res) => {
    const out = { ok: true, store: rt.storeKind };
    if (!adminOk(req)) return res.json(out); // the detail (project, service-account email, GPU wake-up) is for the admin only
    const remote = !!env('PERCEPTION_URL');
    Object.assign(out, {
      bfl: rt.bfl.enabled, wavespeed: !!rt.wavespeed?.enabled, gemini: rt.gemini.mode, render_chain: env('RENDER_CHAIN'), signing_key: !!env('SIGNING_KEY'),
      perception_mode: remote ? 'modal gpu api' + (Object.keys(perceptionHeaders()).length ? '' : ' (no proxy token set)') : 'local heuristics',
      perception: Object.keys(rt.lastModels).length ? rt.lastModels : 'not used yet',
      vision: rt.vision.stats, black_box: rt.telemetry.snapshot(), photo_archive: { enabled: rt.cloudinary.enabled, waiting: rt.cloudinary.queue.pending }, queues: { jobs: { running: rt.jobs.running, waiting: rt.jobs.pending }, renders: { running: rt.renders.running, waiting: rt.renders.pending } },
    });
    if (req.query.deep === '1' && typeof rt.bfl.snapshot === 'function') out.bfl_stats = rt.bfl.snapshot();
    if (req.query.deep === '1' && typeof rt.wavespeed?.snapshot === 'function' && rt.wavespeed.enabled) out.wavespeed_stats = rt.wavespeed.snapshot();
    out.broker = rt.broker ? rt.broker.stats() : false; // the render broker's lanes: in flight, queued per priority, effective limit, 429s
    if (req.query.deep === '1' && remote) {
      try { out.perception = await remoteStatus(); } catch (e) { out.perception = `unavailable: ${e.name}`; }
    }
    res.json(jsonable(out));
  });

  // The page calls this as soon as it opens, so the GPU boots while the visitor is still on the front page. The browser never talks to
  // Modal itself (the proxy token stays here). POST, so that crawlers, link previews and caches do not wake or swallow it. No session
  // and no auth: warmPerception() pings at most once a minute for everybody, and nothing is sent without PERCEPTION_URL.
  app.post('/warm', rl.warm, (req, res) => {
    warmPerception();
    res.status(204).end();
  });

  app.get('/catalogue', async (req, res) => {
    const cat = await rt.catalogue();
    const etag = `"${stableHash(cat)}"`;
    res.set({ ETag: etag, 'Cache-Control': 'public, max-age=300' });
    const inm = (req.get('if-none-match') || '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (inm.includes(etag)) return res.status(304).end();
    res.json(publicCatalogue(cat, baseUrl(req)));
  });

  app.post('/sessions', rl.sessions, ...jsonBody(8192), async (req, res) => {
    const door = req.body.door;
    if (!['D1', 'D2', 'D3'].includes(door)) throw new ApiError(400, 'bad_door', 'door must be D1, D2 or D3.');
    const client = clientInfo(req, req.body.client);
    const doc = await rt.store.createSession(door, client);
    rt.telemetry.sessionStart(doc._id, door, client);
    warmPerception(); // the user just reached the first question: boot the GPU now, not at photo upload
    res.status(201).json({ session_id: doc._id, token: sessionToken(doc._id) });
  });

  app.get('/sessions/:sid', auth(), async (req, res) => {
    warmPerception(req.sess); // a resumed draft may be about to upload its photo
    res.set('Cache-Control', 'no-store').json(materialize(jsonable(snapshot(req.sess)), baseUrl(req)));
  });

  const patchBrief = async (req, res) => {
    const sess = req.sess, sid = sess._id;
    warmPerception(sess); // every step change: keeps the GPU up until the photo is read
    const brief = cleanClientJson(req.body);
    const v = await rt.store.saveBrief(sid, brief);
    if (v === null) return res.json({ brief_version: sess.brief_version || 0, rerender: [], stale: true });
    // Everything from "is this still the newest brief?" to "queue the finals" runs under the session lock: before, a newer
    // brief could land between the check and the write and be overwritten by this older one.
    const rerender = await rt.lock(sid, async () => {
      const s = await rt.store.getSession(sid);
      if (!s || s.brief_version !== v) return []; // a newer brief arrived while this one was saved
      await rt.store.set(sid, { brief });
      rt.telemetry.briefChange(sid, s.brief, brief); // floors / width / height as typed next to what the server will use
      s.brief = brief;
      if (truthy(brief.start_finals)) {
        await rt.store.set(sid, { 'flags.finals_started': true });
        s.flags = { ...(s.flags || {}), finals_started: true };
      }
      if (getPath(s, 'flags.finals_started')) { // the page sends start_finals on entering the review step
        const changed = await queueFinalsLocked(rt, sid);
        await ensureReel(rt, sid); // normally planned at upload already; this covers a session without one
        queueSigns(rt, sid, await rt.store.getSession(sid)); // a new name or look: redrawn on the finished designs
        return changed;
      }
      return [];
    });
    res.json({ brief_version: v, rerender });
  };
  app.patch('/sessions/:sid/brief', auth(), ...jsonBody(), patchBrief);
  app.post('/sessions/:sid/brief', auth(), ...jsonBody(), patchBrief);

  /** Turn a new upload away, politely, while the server is nearly out of memory and already busy with other photos: an out-of-memory
   *  kill would take every visitor's pictures with it. Checked before the file is even received. Idle servers always accept. */
  const shedWhenFull = (what) => (req, res, next) => {
    if (!rt.guard.shouldShed()) return next();
    if (rt.guard.noteShed(`a ${what} upload`)) {
      rt.telemetry.audit('upload_shed', { sid: req.sess && req.sess._id, what, ...rt.guard.snapshot(), jobs: [...rt.activeJobs.values()].slice(0, 8).map((j) => ({ job: j.job, sid: String(j.sid || '').slice(0, 8) })) });
    }
    return next(busyError());
  };

  /** What every image a visitor sends goes through: wait for a place (only a couple are decoded at once), check what the file
   *  really is (src/uploadscan.js), decode it. Every refusal is written to the activity log with the file's fingerprint.
   *  Returns the scan result, the decoded image and the timings; the caller must call `release()`. */
  const takeImage = async (req, sid, kind, maxSide) => {
    const t0 = performance.now();
    const release = await rt.uploadGate.acquire().catch((e) => {
      if (rt.guard.noteShed(`a ${kind} upload (every decode place is taken)`)) rt.telemetry.audit('upload_shed', { sid, what: kind, reason: 'gate_full', ...rt.guard.snapshot() });
      throw e;
    });
    try {
      const refused = (e, extra = {}) => rt.telemetry.audit('photo_upload', { sid, source: kind, outcome: 'rejected', reason: e.code, ...(e.scan || {}), ...extra, rss_mb: rt.guard.snapshot().rss_mb });
      let scanned;
      try { scanned = await scanUpload(req.file.buffer, { declared: req.file.mimetype, name: req.file.originalname }); } catch (e) { if (e.scan) refused(e); throw e; }
      const t1 = performance.now();
      let img;
      try { img = await loadRgb(req.file.buffer, maxSide); } catch (e) {
        if (e instanceof NotAnImage) {
          const err = new ApiError(415, 'not_an_image', 'That file is not a photo we can read. Please use a JPEG or PNG.');
          refused(err, scanned.info);
          throw err;
        }
        throw e;
      }
      return { ...scanned, img, scan_ms: Math.round(t1 - t0), decode_ms: Math.round(performance.now() - t1), t0, release, refused };
    } catch (e) { release(); throw e; }
  };

  app.post('/sessions/:sid/photo', rl.uploads, auth(), shedWhenFull('photo'), upload(MAX_PHOTO), async (req, res) => {
    const sid = req.sess._id;
    const taken = await takeImage(req, sid, 'photo', 2400);
    try {
      const { img, info, gps } = taken;
      if (Math.min(img.w, img.h) < MIN_PHOTO_SIDE) {
        const err = new ApiError(422, 'too_small', 'The photo is too small to read. Please use a larger one: 800 pixels or more on the short side works best.');
        taken.refused(err, info);
        throw err;
      }
      const pid = newId('ph');
      const k = photoKeys(sid, pid);
      const t2 = performance.now();
      await rt.media.put(k.orig, await toJpeg(img.data, img.w, img.h, 93));
      if (rt.cloudinary.enabled) await rt.media.put(k.src, req.file.buffer); // the visitor's file as sent, until it is archived
      const encode_ms = Math.round(performance.now() - t2);
      const fresh = await rt.store.getSession(sid); // the upload took a while: look again at what the session holds now
      const hadPhoto = !!((fresh || req.sess).photo || {}).photo_id;
      // what was uploaded, kept on the session (no GPS here: that goes only to the private activity record)
      const upload_ = { sha256: info.sha256, bytes: info.bytes, real_format: info.real_format, declared_type: info.declared_type, name: info.name, megapixels: info.megapixels, has_gps: info.has_gps, exif: info.exif, at: now() };
      await rt.store.set(sid, { photo: { photo_id: pid, status: 'reading', w: img.w, h: img.h, upload: upload_ } });
      rt.telemetry.audit('photo_upload', {
        sid, source: 'photo', outcome: 'accepted', photo_id: pid, replaced: hadPhoto, ...info, kept: { w: img.w, h: img.h }, decode_ms: taken.decode_ms, encode_ms,
        total_ms: Math.round(performance.now() - taken.t0), rss_mb: rt.guard.snapshot().rss_mb,
      }, gps ? { gps } : {});
      warmPerception(); // overlaps any remaining GPU boot with the Gemini scene-facts call
      rt.dispatch('photo', sid, pid); // its own queue: the read never waits behind renders, nor they on it
      rt.cloudinary.queuePhoto(rt, sid, pid, { sha256: info.sha256, device: (req.sess.client || {}).device || '' }); // in the background; never delays the answer
      // The first four ideas start now, in parallel with the photo read: they render straight from the upload. A replaced
      // photo redraws the first round on the new photo.
      if (hadPhoto) await trimReelToFirstRound(rt, sid);
      await ensureReel(rt, sid);
      res.status(202).json({ photo_id: pid });
    } finally { taken.release(); }
  });

  app.post('/sessions/:sid/reel/more', auth(), async (req, res) => {
    const sess = req.sess, sid = sess._id;
    const items = reelItems(sess);
    if (!(sess.photo || {}).photo_id && !getPath(sess, 'flags.finals_started')) throw new ApiError(409, 'no_photo', 'Add a photo of your building first.');
    if (items.length >= MAX_REEL_ITEMS) {
      throw new ApiError(429, 'reel_full', 'That is all the ideas we can draw for this building. Pick the ones you like and we will build your designs around them.');
    }
    if (items.some((i) => ['queued', 'waiting'].includes(i.status) && now() - Number(i.planned_at || 0) < REEL_BUSY_S)) {
      throw new ApiError(409, 'reel_busy', 'Your current ideas are still being drawn. More ideas can start as soon as they are ready.');
    }
    const fresh = await addReelRound(rt, sid);
    res.status(202).json({ items: fresh.map(reelPublic) });
  });

  app.post('/sessions/:sid/mask', rl.uploads, auth(), upload(MAX_SMALL), async (req, res) => {
    let m;
    try { m = await loadRgb(req.file.buffer, 4096); } catch (e) {
      if (e instanceof NotAnImage) throw new ApiError(415, 'not_an_image', 'The mask must be a PNG.');
      throw e;
    }
    const mid = newId('mk');
    const bin = new Uint8Array(m.w * m.h);
    for (let i = 0; i < bin.length; i++) bin[i] = (m.data[3 * i] + m.data[3 * i + 1] + m.data[3 * i + 2]) / 3 > 127 ? 255 : 0;
    await rt.media.put(`s/${req.sess._id}/mask/${mid}.png`, await toPng(bin, m.w, m.h, 1));
    await rt.store.set(req.sess._id, { mask: { mask_id: mid } });
    res.json({ mask_id: mid });
  });

  app.post('/sessions/:sid/reference', rl.uploads, auth(), async (req, res, next) => {
    const sid = req.sess._id;
    const rid = newId('rf');
    if (/application\/json/i.test(req.get('content-type') || '')) {
      return express.json({ limit: 4096, type: () => true, strict: true })(req, res, async (err) => {
        try {
          if (err) throw err;
          const gid = String((isObj(req.body) ? req.body.gallery_id : '') || '').slice(0, 64);
          if (!gid) throw new ApiError(400, 'gallery_id_missing', 'Send a file or a gallery_id.');
          await rt.store.set(sid, { reference: { reference_id: rid, status: 'reading', gallery_id: gid } });
          rt.dispatch('reference', sid, rid);
          res.status(202).json({ reference_id: rid });
        } catch (e) { next(e); }
      });
    }
    return shedWhenFull('reference')(req, res, (shed) => {
      if (shed) return next(shed);
      return upload(MAX_PHOTO)(req, res, async (err) => {
        let taken = null;
        try {
          if (err) throw err;
          taken = await takeImage(req, sid, 'reference', 1600);
          const { img, info } = taken;
          const key = `s/${sid}/ref/${rid}.jpg`;
          await rt.media.put(key, await toJpeg(img.data, img.w, img.h, 90));
          await rt.store.set(sid, { reference: { reference_id: rid, status: 'reading', key } });
          rt.telemetry.audit('photo_upload', { sid, source: 'reference', outcome: 'accepted', reference_id: rid, ...info, decode_ms: taken.decode_ms, total_ms: Math.round(performance.now() - taken.t0), rss_mb: rt.guard.snapshot().rss_mb });
          rt.dispatch('reference', sid, rid);
          res.status(202).json({ reference_id: rid });
        } catch (e) { next(e); } finally { if (taken) taken.release(); }
      });
    });
  });

  app.post('/sessions/:sid/reactions', auth(), ...jsonBody(4096), async (req, res) => {
    const { reel_id: rid } = req.body;
    const reaction = req.body.reaction === undefined ? null : req.body.reaction;
    const items = (req.sess.reel || {}).items || {};
    // reel_id is part of a store path ("reel.items.<id>.reaction"): it must be one of this session's own ids, never free text
    if (!['like', 'not', null].includes(reaction) || typeof rid !== 'string' || !RID.test(rid) || !Object.hasOwn(items, rid)) {
      throw new ApiError(400, 'bad_reaction', 'Unknown reel image or reaction.');
    }
    await rt.store.set(req.sess._id, { [`reel.items.${rid}.reaction`]: reaction });
    res.status(204).end();
  });

  app.post('/sessions/:sid/adopt', auth(), ...jsonBody(4096), async (req, res) => {
    const sid = req.sess._id;
    const rid = req.body.reel_id;
    const items = (req.sess.reel || {}).items || {};
    const item = typeof rid === 'string' && RID.test(rid) && Object.hasOwn(items, rid) ? items[rid] : null;
    if (!isObj(item)) throw new ApiError(404, 'reel_not_found', 'That inspiration image is no longer available.');
    const style = VARIANTS.includes(item.style) ? item.style : 'modern';
    const rerender = await rt.lock(sid, async () => {
      await rt.store.set(sid, { [`adopted.${style}`]: rid, [`reel.items.${rid}.reaction`]: 'like', 'flags.finals_started': true });
      const changed = await queueFinalsLocked(rt, sid);
      return changed.directing ? [style] : changed; // waiting for the art director: this design is being reworked
    });
    res.status(202).json({ variant: style, rerender });
  });

  app.post('/sessions/:sid/hd', auth(), ...jsonBody(4096), async (req, res) => {
    const v = req.body.variant;
    if (!VARIANTS.includes(v)) throw new ApiError(400, 'bad_variant', 'Unknown design.');
    if (!['ready', 'preview'].includes(getPath(req.sess, `finals.${v}.status`))) throw new ApiError(409, 'not_ready', 'This design is not ready yet.');
    rt.dispatch('hd', req.sess._id, v);
    res.status(202).json({ variant: v });
  });

  app.post('/sessions/:sid/quote', rl.quotes, auth(), ...jsonBody(32768), async (req, res) => {
    const sess = req.sess;
    const body = cleanClientJson(req.body);
    const v = body.variant;
    if (!VARIANTS.includes(v)) throw new ApiError(400, 'bad_variant', 'Choose a design for the quotation.');
    const contact = body.contact;
    if (!truthy(contact) || (isObj(contact) && !(truthy(contact.phone) || truthy(contact.email)))) {
      throw new ApiError(400, 'contact_missing', 'Add a phone number or email so we can reach you.');
    }
    const record = {
      ...body, door: sess.door ?? null, brief: sess.brief ?? null, spec: getPath(sess, `finals.${v}.spec`) ?? null,
      products: getPath(sess, `finals.${v}.products`) ?? null, estimate: sess.estimate ?? null,
      measure: Object.fromEntries(['width_m', 'height_m', 'floors', 'scale_confident'].map((k) => [k, getPath(sess, `photo.summary.${k}`) ?? null])),
    };
    const qid = await rt.store.addQuote(sess._id, jsonable(record));
    rt.dispatch('crm', qid, jsonable({ quote_id: qid, session_id: sess._id, ...record }));
    res.json({ quote_id: qid });
  });

  // ---- server-sent events
  app.get('/sessions/:sid/events', auth(true), async (req, res) => {
    const sid = req.sess._id;
    let last = Number.parseInt(req.get('last-event-id') || req.query.last_event_id || '0', 10);
    if (!Number.isFinite(last) || last < 0) last = 0;
    const base = baseUrl(req);
    const maxAge = envNum('TERUCON_SSE_MAX_SECONDS', 900) * 1000;
    const GAP_WAIT_MS = 3000;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    req.socket.setNoDelay(true);
    req.socket.setTimeout(0);
    res.write('retry: 3000\n\n');
    let closed = false, running = false, again = false, gapSince = 0;
    const timers = [];
    const finish = () => {
      if (closed) return;
      closed = true;
      rt.store.bus.off(sid, wake);
      timers.forEach(clearTimeout);
      timers.forEach(clearInterval);
      if (!res.writableEnded) res.end();
    };
    const send = async (e) => {
      const data = JSON.stringify(materialize(e.data, base));
      const flushed = res.write(`id: ${e.seq}\nevent: ${e.name}\ndata: ${data}\n\n`);
      if (DELIVERY_EVENTS.has(e.name)) rt.genlog.delivered(e.data && e.data.url_mediakey); // the page's stream got the image: admin log
      if (!flushed) {
        await new Promise((resolve) => { const t = setTimeout(() => { finish(); resolve(); }, 15000); res.once('drain', () => { clearTimeout(t); resolve(); }); });
      }
    };
    // Events are numbered 1, 2, 3... but a writer takes its number before it stores the event, so a reader can see 6 before
    // 5 exists. Only ever advance over the next number; if it is missing for GAP_WAIT_MS, it is lost: skip it.
    const pump = async () => {
      if (closed) return;
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const evs = await rt.store.eventsAfter(sid, last, 200);
          for (const e of evs) {
            if (closed) break;
            if (e.seq <= last) continue;
            if (e.seq > last + 1) {
              if (!gapSince) gapSince = now();
              if ((now() - gapSince) * 1000 < GAP_WAIT_MS) { timers.push(setTimeout(pump, 250)); break; }
            }
            gapSince = 0;
            last = e.seq;
            await send(e);
          }
          if (evs.length === 200) again = true;
        } while (again && !closed);
      } catch (e) { log.warn('events %s: %s', sid.slice(0, 8), errMessage(e)); }
      running = false;
    };
    const wake = () => { pump(); };
    rt.store.bus.on(sid, wake);
    timers.push(setInterval(pump, 2000)); // safety net: the wake-up is in-process
    timers.push(setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 15000));
    timers.push(setTimeout(finish, maxAge)); // the browser reconnects with Last-Event-ID
    res.on('close', finish); // the client went away (req 'close' only means the request body was read)
    res.on('error', finish);
    pump();
  });

  // ---- media
  app.get('/media/*key', async (req, res) => {
    const key = Array.isArray(req.params.key) ? req.params.key.join('/') : String(req.params.key || '');
    if (!checkMedia(key, String(req.query.exp ?? ''), String(req.query.sig ?? ''))) throw new ApiError(403, 'link_expired', 'This image link has expired. Reload the page.');
    let st;
    try { st = await rt.media.stat(key); } catch { st = null; }
    if (!st) throw new ApiError(404, 'not_found', 'Image not found.');
    if (req.method === 'GET') rt.genlog.viewed(key); // the browser asked for the image (a 304 means it showed its copy again): admin log
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    res.set({ 'Content-Type': contentTypeFor(key), 'Cache-Control': 'private, max-age=86400', ETag: etag, 'X-Content-Type-Options': 'nosniff', 'Content-Length': String(st.size) });
    if (req.get('if-none-match') === etag) return res.status(304).end();
    rt.media.stream(key).on('error', () => res.destroy()).pipe(res);
  });

  // ---- admin
  const admin = [rl.adminFails, (req, res, next) => (adminOk(req) ? next() : next(new ApiError(401, 'unauthorized', 'Admin token required.')))];
  const refreshAfterWrite = async () => {
    try { await rt.catalogue(true, { strict: true }); }
    catch (e) {
      log.warn('admin catalogue refresh failed: %s', errMessage(e));
      throw new ApiError(503, 'catalogue_refresh_failed', 'The write was saved, but the catalogue could not be refreshed. Swatches are unavailable until refresh succeeds.');
    }
  };

  app.get('/admin/catalogue', ...admin, async (req, res) => { res.json(jsonable(await rt.catalogue())); });

  app.put('/admin/catalogue', ...admin, ...jsonBody(4 * 1024 * 1024), async (req, res) => {
    const cat = validateCatalogue(req.body);
    if (!cat.version) cat.version = 'admin-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15).replace(/(\d{8})(\d{6})/, '$1-$2');
    await rt.lock('admin:catalogue', async () => {
      rt.invalidateSwatches();
      await rt.store.putCatalogue(cleanClientJson(cat, 0, 12, 100000));
      await refreshAfterWrite();
    });
    res.json({ ok: true, version: cat.version });
  });

  app.post('/admin/swatch/:pid', ...admin, upload(MAX_SMALL), async (req, res) => {
    let img;
    try { img = await loadRgb(req.file.buffer, 1024); } catch (e) {
      if (e instanceof NotAnImage) throw new ApiError(415, 'not_an_image', 'That file is not an image we can read.');
      throw e;
    }
    const pid = req.params.pid;
    const key = await rt.lock('admin:catalogue', async () => {
      const cat = structuredClone(await rt.catalogue(true, { strict: true }));
      let hit = null;
      for (const s of cat.systems || []) for (const p of s.products || []) if (p.id === pid) hit = p;
      if (!hit) return null;
      const k = `catalogue/swatch/${pid.replace(/[^A-Za-z0-9_-]/g, '_')}-${crypto.randomBytes(16).toString('hex')}.jpg`;
      await rt.media.put(k, await toJpeg(img.data, img.w, img.h, 90));
      hit.img_key = k;
      hit.img_w = img.w;
      hit.img_h = img.h;
      rt.invalidateSwatches();
      await rt.store.putCatalogue(cat);
      await refreshAfterWrite();
      return k;
    });
    if (!key) throw new ApiError(404, 'product_not_found', 'No product with that id.');
    res.json({ ok: true, img_key: key });
  });

  // The admin panel's data: generations, visitors and their images (the page itself is mounted above).
  const adminApi = [(req, res, next) => (env('ADMIN_TOKEN') ? next()
    : next(new ApiError(503, 'admin_disabled', 'ADMIN_TOKEN is not set on the server, so the admin panel is switched off. Set it and restart.'))), ...admin];
  mountAdminApi(app, rt, { ApiError, guard: adminApi });

  app.get('/admin/quotes', ...admin, async (req, res) => { res.json(jsonable(await rt.store.listQuotes(200))); });

  // ------------------------------------------------------------------ errors
  app.use((req, res, next) => next(new ApiError(404, 'not_found', 'Not found.')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) { res.destroy(); return; }
    let e = err;
    if (!(e instanceof ApiError)) {
      if (e.type === 'entity.too.large') e = new ApiError(413, 'too_large', 'Request is too large.');
      else if (e.type === 'entity.parse.failed' || e.type === 'encoding.unsupported' || e.type === 'charset.unsupported') e = new ApiError(400, 'bad_json', 'Request body is not valid JSON.');
      else if (e.type === 'request.aborted') return;
      else {
        log.error('%s %s [%s] failed: %s\n%s', req.method, req.path, req.id, errMessage(e), e && e.stack ? e.stack : '');
        e = new ApiError(500, 'server_error', 'Something went wrong on our side. Please try again.');
      }
    }
    if (e.retryAfterS) res.set('Retry-After', String(e.retryAfterS));
    res.status(e.status).json({ code: e.code, text: e.text });
  });

  return app;
}

export { mediaUrl };
