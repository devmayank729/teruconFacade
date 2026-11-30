// The server side: store, media, provider clients, job queues and per-session locks.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { env, envNum } from './config.js';
import { GenLog } from './genlog.js';
import { defaultCatalogue } from './catalogue.js';
import { log } from './log.js';
import { Media } from './media.js';
import { createStore } from './store/index.js';
import { Gemini } from './providers/gemini.js';
import { BFL } from './providers/bfl.js';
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

export class Runtime {
  constructor({ store = null, media = null, gemini = null, bfl = null, vision = null } = {}) {
    this.store = store || createStore();
    this.media = media || new Media(dataDir());
    this.gemini = gemini || new Gemini();
    this.bfl = bfl || new BFL();
    this.vision = vision || new VisionPool();
    this.jobs = new JobQueue(envNum('TERUCON_WORKERS', 16), 'jobs');
    // Image renders have their own queue. Each holds a slot for its whole provider call (30-100 s), so on a shared queue a
    // few busy sessions would hold up each other's photo reads.
    this.renders = new JobQueue(envNum('TERUCON_RENDER_WORKERS', 64), 'renders');
    this.locks = new KeyedMutex();
    this.genlog = new GenLog(this); // one record per render job, for the admin panel
    this._cat = null;
    this._catT = 0;
    this.lastModels = {};
    this.stopping = false;
    this.handlers = {};
  }

  get storeKind() { return this.store.kind; }

  async init() {
    await this.store.init();
    return this;
  }

  /** Serialise work on one session (a PATCH racing a photo read, two finals queued at once...). Not re-entrant. */
  lock(sid, fn) { return this.locks.run(sid, fn); }

  async catalogue(fresh = false) {
    if (fresh || !this._cat || now() - this._catT > 30) {
      let cat = null;
      try { cat = await this.store.getCatalogue(); } catch (e) { log.warn('catalogue read failed: %s', errMessage(e)); }
      this._cat = cat || defaultCatalogue();
      this._catT = now();
    }
    return this._cat;
  }

  async emit(sid, name, data) {
    try { await this.store.addEvent(sid, name, jsonable(data)); } catch (e) { log.error('event %s failed: %s', name, errMessage(e)); }
  }

  static RENDER_JOBS = new Set(['reel', 'final', 'hd']);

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
    try {
      await h.run(this, ...args);
    } catch (e) {
      log.error('job %s(%s) failed: %s\n%s', job, args.slice(0, 2).join(', '), errMessage(e), e && e.stack ? e.stack : '');
      if (h.fail) {
        try { await h.fail(this, e, ...args); } catch (e2) { log.error('job %s cleanup failed: %s', job, errMessage(e2)); }
      }
      const sid = h.session && !h.quiet ? h.session(...args) : null;
      if (sid) await this.emit(sid, 'server_error', { code: `${job}_failed`, text: 'Something went wrong on our side. Please try again.', retryable: true });
    }
  }

  async close() {
    this.stopping = true;
    await Promise.race([Promise.all([this.jobs.onIdle(), this.renders.onIdle()]), new Promise((r) => setTimeout(r, 8000))]);
    await this.vision.close().catch(() => {});
    await this.store.close().catch(() => {});
  }
}
