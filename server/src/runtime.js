// The server side: store, media, provider clients, job queues and per-session locks.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { brokerFromEnv } from './broker.js';
import { env, envNum, envOn } from './config.js';
import { StaleJob } from './errors.js';
import { Cloudinary } from './cloudinary.js';
import { GenLog } from './genlog.js';
import { MemoryGuard, uploadGate } from './guard.js';
import { Telemetry } from './telemetry.js';
import sharp from 'sharp';
import { catalogueProducts, defaultCatalogue } from './catalogue.js';
import { log } from './log.js';
import { Media } from './media.js';
import { createStore } from './store/index.js';
import { Gemini } from './providers/gemini.js';
import { BFL } from './providers/bfl.js';
import { WaveSpeed } from './providers/wavespeed.js';
import { VisionPool } from './vision/pool.js';
import { JobQueue, KeyedMutex, errMessage, jsonable, now } from './util.js';

export const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** DATA_DIR: relative paths are anchored to the server folder (not the working directory), as the Python anchored them to
 *  its script. Existing media from the Python backend lives in backend/terucon_data: point DATA_DIR at it to keep it. */
export function dataDir() {
  const raw = env('DATA_DIR') || 'terucon_data';
  const expanded = raw.startsWith('~') ? os.homedir() + raw.slice(1) : raw;
  return path.isAbsolute(expanded) ? expanded : path.join(SERVER_DIR, expanded);
}

/** What `fn` of rt.viaBroker receives when the call goes through the broker: it passes it on to the provider adapter. */
const BROKERED = Object.freeze({ busyMode: 'throw' });

/** The most often a session is told where its waiting renders stand, in seconds. */
const QUEUE_EVENT_EVERY_S = 3;
const QUEUE_KINDS = new Set(['reel', 'final', 'hd']);

export class Runtime {
  constructor({ store = null, media = null, gemini = null, bfl = null, wavespeed = null, vision = null, broker = undefined } = {}) {
    this.store = store || createStore();
    this.media = media || new Media(dataDir());
    this.gemini = gemini || new Gemini();
    this.bfl = bfl || new BFL();
    this.wavespeed = wavespeed || new WaveSpeed(); // the second image provider (the fallback chain, src/chain.js); a blank WAVESPEED_API_KEY leaves it off
    this.vision = vision || new VisionPool();
    this.jobs = new JobQueue(envNum('TERUCON_WORKERS', 16), 'jobs');
    // Image renders have their own queue. Each holds a slot for its whole provider call (30-100 s), so on a shared queue a
    // few busy sessions would hold up each other's photo reads.
    // With the broker on (BROKER=1) the broker orders the renders and each job waits inside it, so this queue only has to be big enough.
    this.broker = broker !== undefined ? broker : (envOn('BROKER') ? brokerFromEnv({ store: this.store }) : null);
    this.renders = new JobQueue(envNum('TERUCON_RENDER_WORKERS', this.broker ? 512 : 64), 'renders');
    this.queueWatch = new Map(); // sid -> what the page was last told about its waiting renders
    if (this.broker) this._watchQueue();
    this.locks = new KeyedMutex();
    this.genlog = new GenLog(this); // one record per render job, for the admin panel
    // The black box and the safeguards (src/telemetry.js, src/guard.js): what is running now, how full memory is, and what to
    // do about it. `activeJobs` is the registry the heartbeat reads: job, session and start time of everything in flight.
    this.activeJobs = new Map();
    this._jobSeq = 0;
    this.guard = new MemoryGuard({ busy: () => this.heavyBusy() });
    this.telemetry = new Telemetry(this, this.guard);
    this.uploadGate = uploadGate();
    this.cloudinary = new Cloudinary(); // archive of every uploaded photo (needs the CLOUDINARY_* settings)
    this._cat = null;
    this._swatches = new Map();
    this._swatchesInvalid = false;
    this._swatchGeneration = 0;
    this._catRefresh = Promise.resolve();
    this._catTimer = null;
    this.lastModels = {};
    this.stopping = false;
    this.handlers = {};
  }

  get storeKind() { return this.store.kind; }

  /** Is memory-hungry work running right now (a photo being decoded or read, anything in the vision pool)? Waiting on an
   *  image provider over the network is not: it holds no pixel layers. */
  heavyBusy() {
    const v = this.vision ? this.vision.stats : null;
    if (v && (v.busy > 0 || v.queued > 0)) return true;
    if (this.uploadGate && this.uploadGate.active > 0) return true;
    for (const j of this.activeJobs.values()) if (j.job === 'photo' || j.job === 'reference') return true;
    return false;
  }

  async init() {
    await this.store.init();
    await this.catalogue(true);
    this._catTimer = setInterval(() => this.catalogue(true).catch((e) => log.warn('catalogue refresh failed: %s', errMessage(e))), 300000);
    this._catTimer.unref?.();
    return this;
  }

  /** Serialise work on one session (a PATCH racing a photo read, two finals queued at once...). Not re-entrant. */
  lock(sid, fn) { return this.locks.run(sid, fn); }

  /** Refresh in the background or after an admin write; renders read only the warmed snapshot. */
  async catalogue(fresh = false, { strict = false } = {}) {
    if (fresh || !this._cat) {
      this._catRefresh = this._catRefresh.catch(() => {}).then(async () => {
        const generation = this._swatchGeneration;
        let cat;
        try { cat = (await this.store.getCatalogue()) || defaultCatalogue(); }
        catch (e) {
          log.warn('catalogue read failed: %s', errMessage(e));
          if (strict) throw e;
          if (this._cat) return this._cat;
          cat = defaultCatalogue();
        }
        const swatches = new Map();
        const limit = Math.max(0, Math.trunc(envNum('SWATCH_CACHE_SIZE', 64)));
        for (const p of catalogueProducts(cat)) {
          if (!p.img_key || swatches.size >= limit) continue;
          try {
            const data = await this.media.get(p.img_key);
            if (!data && strict) throw new Error(`swatch ${p.id} is missing`);
            if (data) swatches.set(p.id, await this._swatchJpeg(data));
          } catch (e) {
            log.warn('swatch %s could not be warmed: %s', p.id, errMessage(e));
            if (strict) throw e;
          }
        }
        if (generation !== this._swatchGeneration) throw new Error('catalogue refresh superseded by an admin write');
        this._swatches = swatches;
        this._cat = cat;
        this._swatchesInvalid = false;
        this._swatchGeneration++;
        return cat;
      });
      return this._catRefresh;
    }
    return this._cat;
  }

  /** Normalise a reference and strip metadata. */
  _swatchJpeg(data) {
    return sharp(data).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).toColourspace('srgb').jpeg({ quality: 90 }).toBuffer();
  }

  /** A committed admin write makes the old catalogue's reference keys unsafe until refresh succeeds. */
  invalidateSwatches() {
    this._swatches.clear();
    this._swatchesInvalid = true;
    this._swatchGeneration++;
  }

  /** Return a normalized reference from memory, or read and normalize it on a cache miss. */
  async swatch(pid) {
    if (this._swatchesInvalid) return null;
    let data = this._swatches.get(pid);
    if (data) { this._swatches.delete(pid); this._swatches.set(pid, data); return data; }
    const cat = this._cat;
    const generation = this._swatchGeneration;
    const key = catalogueProducts(cat).find((p) => p.id === pid)?.img_key;
    if (!key) return null;
    try {
      const source = await this.media.get(key);
      if (!source) return null;
      data = await this._swatchJpeg(source);
    } catch (e) { log.warn('swatch %s could not be read: %s', pid, errMessage(e)); return null; }
    const limit = Math.max(0, Math.trunc(envNum('SWATCH_CACHE_SIZE', 64)));
    if (limit && this._cat === cat && generation === this._swatchGeneration && !this._swatchesInvalid) {
      this._swatches.delete(pid);
      this._swatches.set(pid, data);
      while (this._swatches.size > limit) this._swatches.delete(this._swatches.keys().next().value);
    }
    return data;
  }

  async emit(sid, name, data) {
    try { await this.store.addEvent(sid, name, jsonable(data)); } catch (e) { log.error('event %s failed: %s', name, errMessage(e)); }
  }

  /** One provider call. With the broker on it waits for a slot in `opts.lane` ('bfl' or 'gemini'), in `opts.priority` order,
   *  and a "too many requests" answer puts it back in line instead of failing it. With the broker off it just runs `fn`
   *  (after `opts.onStart`, the page's "rendering" status, exactly as before). `fn(m)` gets `{ busyMode: 'throw' }` through
   *  the broker and `undefined` without it: pass it as the last argument of the adapter call.
   *  Other opts: sid, kind ('reel' | 'final' | 'hd' | ...), item, stale (read-only: the plan or photo changed), estUsd, meta
   *  (filled with wait_s, run_s, requeues, usd_est), g (the generation record: it learns when the job got its slot).
   *  Rejects with StaleJob (drop the job) or BrokerReject (code session_budget / lane_timeout / lane_busy; see chain.stops). */
  async viaBroker(opts, fn) {
    const { g, ...rest } = opts;
    if (!this.broker) {
      if (rest.onStart && (await rest.onStart()) === false) throw new StaleJob();
      return fn(undefined);
    }
    return this.broker.run({ ...rest, onStart: async () => { g?.ran(); return rest.onStart ? rest.onStart() : true; } }, () => fn(BROKERED));
  }

  /** Tell each session where its waiting renders stand ("In line, about N s"): a `render_queue` event when it changed, at most
   *  once every QUEUE_EVENT_EVERY_S per session, and an empty one when its renders have all started. Events are stored, so
   *  this is throttled and skips anything that did not change. */
  _watchQueue() {
    const broker = this.broker;
    const send = (sid) => {
      const st = this.queueWatch.get(sid);
      if (!st) return;
      st.timer = null;
      const items = broker.position(sid).filter((p) => QUEUE_KINDS.has(p.kind))
        .map((p) => ({ kind: p.kind, item: p.item, ahead: p.ahead, eta_s: Math.max(5, Math.round(p.eta_s / 5) * 5) }));
      const text = JSON.stringify(items);
      if (text !== st.sent) {
        st.sent = text;
        st.at = now();
        this.emit(sid, 'render_queue', { items }).catch(() => {});
      }
      if (!items.length) {
        const remaining = st.at + QUEUE_EVENT_EVERY_S - now();
        if (remaining > 0) {
          st.cleanup = true;
          st.timer = setTimeout(() => this.queueWatch.delete(sid), remaining * 1000);
          st.timer.unref?.();
        } else this.queueWatch.delete(sid);
      }
    };
    const touch = (sid) => {
      let st = this.queueWatch.get(sid);
      if (!st) this.queueWatch.set(sid, st = { sent: '[]', at: 0, timer: null });
      if (st.timer && !st.cleanup) return;
      if (st.timer) { clearTimeout(st.timer); st.timer = null; st.cleanup = false; }
      const wait = Math.max(0.05, st.at + QUEUE_EVENT_EVERY_S - now());
      st.timer = setTimeout(() => send(sid), wait * 1000);
      st.timer.unref?.();
    };
    // Any change in a lane can move every waiting session; the one whose job just left needs to hear that it is clear.
    const changed = (e) => {
      if (this.stopping) return;
      if (QUEUE_KINDS.has(e.kind) && e.sid) touch(e.sid);
      for (const sid of broker.waitingSids()) touch(sid);
    };
    for (const name of ['queued', 'pick', 'busy', 'stale', 'rejected']) broker.on(name, changed);
  }

  // 'sign' waits on the image model for about half a minute (SIGN_MODE=ai): it must not hold one of the TERUCON_WORKERS slots
  static RENDER_JOBS = new Set(['reel', 'final', 'hd', 'sign']);

  /** Queue a job by name. It never throws: a failure is logged, the job's own state is marked failed (when the job has a
   *  `fail` handler) and the page gets a server_error. */
  dispatch(job, ...args) {
    if (this.stopping) return;
    const q = Runtime.RENDER_JOBS.has(job) ? this.renders : this.jobs;
    q.submit(() => this.runJob(job, args)).catch(() => {});
  }

  async runJob(job, args) {
    const h = this.handlers[job];
    if (!h) { log.error('no handler for job %s', job); return; }
    const id = ++this._jobSeq;
    let who = null;
    try { who = h.session ? h.session(...args) : null; } catch { who = null; }
    this.activeJobs.set(id, { job, sid: who, since: now() });
    this.telemetry.touch();
    try {
      await h.run(this, ...args);
    } catch (e) {
      log.error('job %s(%s) failed: %s\n%s', job, args.slice(0, 2).join(', '), errMessage(e), e && e.stack ? e.stack : '');
      this.telemetry.audit('job_failed', { sid: who, job, error: errMessage(e).slice(0, 300), mem: this.guard.snapshot() });
      if (h.fail) {
        try { await h.fail(this, e, ...args); } catch (e2) { log.error('job %s cleanup failed: %s', job, errMessage(e2)); }
      }
      const sid = h.session && !h.quiet ? h.session(...args) : null;
      if (sid) await this.emit(sid, 'server_error', { code: `${job}_failed`, text: 'Something went wrong on our side. Please try again.', retryable: true });
    } finally {
      this.activeJobs.delete(id);
      this.telemetry.touch();
    }
  }

  async close() {
    this.stopping = true;
    if (this._catTimer) clearInterval(this._catTimer);
    for (const st of this.queueWatch.values()) if (st.timer) clearTimeout(st.timer);
    this.queueWatch.clear();
    // (the photo archive is waited for too: the server's disk is wiped by the restart that is probably why we are closing)
    await Promise.race([Promise.all([this.jobs.onIdle(), this.renders.onIdle(), this.cloudinary.queue.onIdle()]), new Promise((r) => setTimeout(r, 8000))]);
    this.broker?.close(); // what is still waiting for a slot after the grace period is rejected
    await this.vision.close().catch(() => {});
    await this.telemetry.stop('shutdown'); // marks this run as ended on purpose, so the next start does not report a crash
    await this.store.close().catch(() => {});
  }
}
