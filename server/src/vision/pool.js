// A pool of worker threads for CPU-heavy image work, so a render, a photo read or an estimate never stalls the event loop
// (and with it every SSE stream and request). TERUCON_VISION_THREADS=0 runs tasks inline (tests, debugging).
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { env } from '../config.js';
import { log } from '../log.js';
import { containerLimitMb } from '../guard.js';

const WORKER_FILE = fileURLToPath(new URL('./worker.js', import.meta.url));
const TASK_TIMEOUT_MS = 180_000;

/** The most heap one vision worker may use. A runaway worker then fails its own job (the pool starts a new worker and the
 *  job is marked failed, the visitor can retry) instead of growing until the host kills the whole server. Default: 40% of the
 *  container's memory, at least 512 MB; VISION_WORKER_HEAP_MB overrides it. Image data lives outside this heap (typed arrays,
 *  WebAssembly), so this is a backstop for runaway object graphs, not a budget for the pixel layers. */
export function workerHeapMb() {
  const forced = Number(env('VISION_WORKER_HEAP_MB'));
  if (Number.isFinite(forced) && forced >= 128) return Math.round(forced);
  return Math.max(512, Math.round(containerLimitMb() * 0.4));
}

export class VisionPool {
  constructor(size = null) {
    const fromEnv = env('TERUCON_VISION_THREADS');
    const n = size ?? (fromEnv !== '' ? Number(fromEnv) : Math.min(2, Math.max(1, os.availableParallelism() - 1)));
    this.size = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 2;
    this.workers = [];
    this.queue = [];
    this.closed = false;
    this.inline = null;
    this._seq = 0;
    this._taskStats = new Map();
    for (let i = 0; i < this.size; i++) this.workers.push(this._spawn());
  }

  _record(task, waitMs, runMs, ok) {
    const wMs = Math.max(0, waitMs);
    const rMs = Math.max(0, runMs);
    let s = this._taskStats.get(task);
    if (!s) this._taskStats.set(task, s = { count: 0, failed: 0, waitMs: 0, runMs: 0, maxWaitMs: 0, maxRunMs: 0 });
    s.count += 1;
    if (!ok) s.failed += 1;
    s.waitMs += wMs;
    s.runMs += rMs;
    if (wMs > s.maxWaitMs) s.maxWaitMs = wMs;
    if (rMs > s.maxRunMs) s.maxRunMs = rMs;
    const busy = this.workers.filter((slot) => slot.busy).length;
    log.info('vision %s: wait=%ss run=%ss%s (queued=%d, busy=%d/%d)', task, (wMs / 1000).toFixed(3), (rMs / 1000).toFixed(3), ok ? '' : ' [failed]', this.queue.length, busy, this.size);
  }

  _spawn() {
    const slot = { worker: null, busy: null, ready: false };
    const w = new Worker(WORKER_FILE, { resourceLimits: { maxOldGenerationSizeMb: workerHeapMb() } });
    slot.worker = w;
    w.on('message', (m) => {
      if (m.ready) { slot.ready = true; this._pump(); return; }
      const job = slot.busy;
      if (!job || job.id !== m.id) return;
      clearTimeout(job.timer);
      slot.busy = null;
      const nowMs = performance.now();
      this._record(job.task, job.startedAt - job.enqueuedAt, nowMs - job.startedAt, m.ok);
      if (m.ok) job.resolve(m.result); else job.reject(Object.assign(new Error(m.error.message), { remoteStack: m.error.stack }));
      this._pump();
    });
    const died = (why) => {
      const job = slot.busy;
      slot.busy = null;
      slot.ready = false;
      if (job) {
        clearTimeout(job.timer);
        const nowMs = performance.now();
        this._record(job.task, job.startedAt - job.enqueuedAt, nowMs - job.startedAt, false);
        job.reject(new Error(`vision worker ${why}`));
      }
      if (!this.closed) {
        log.warn('vision worker %s; starting a new one', why);
        const i = this.workers.indexOf(slot);
        if (i >= 0) this.workers[i] = this._spawn();
        this._pump();
      }
    };
    w.on('error', (e) => died(`crashed (${e.message})`));
    w.on('exit', (code) => { if (!this.closed && slot.worker === w && code !== 0) died(`exited with code ${code}`); });
    return slot;
  }

  /** Run a named task. `payload` is plain data (Buffers/Uint8Arrays are copied). */
  run(task, payload) {
    if (this.closed) return Promise.reject(new Error('vision pool is closed'));
    if (this.size === 0) return this._inline(task, payload);
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this._seq, task, payload, resolve, reject, enqueuedAt: performance.now(), startedAt: 0 });
      this._pump();
    });
  }

  async _inline(task, payload) {
    if (!this.inline) {
      this.inline = (async () => { const cv = await import('./cv.js'); await cv.initCv(); return (await import('./tasks.js')).tasks; })();
    }
    const tasks = await this.inline;
    const fn = tasks[task];
    const t0 = performance.now();
    try {
      if (!fn) throw new Error(`unknown vision task ${task}`);
      const res = await fn(payload);
      this._record(task, 0, performance.now() - t0, true);
      return res;
    } catch (e) {
      this._record(task, 0, performance.now() - t0, false);
      throw e;
    }
  }

  _pump() {
    for (const slot of this.workers) {
      if (!this.queue.length) return;
      if (slot.busy || !slot.ready) continue;
      const job = this.queue.shift();
      job.startedAt = performance.now();
      slot.busy = job;
      job.timer = setTimeout(() => {
        log.error('vision task %s timed out after %ds; restarting its worker', job.task, TASK_TIMEOUT_MS / 1000);
        slot.worker.terminate();
      }, TASK_TIMEOUT_MS);
      slot.worker.postMessage({ id: job.id, task: job.task, payload: job.payload });
    }
  }

  /** What the workers are running right now (task names), for the black box. */
  running() { return this.workers.filter((slot) => slot.busy).map((slot) => slot.busy.task); }

  get stats() {
    const round3 = (n) => Math.round(n) / 1000;
    const tasks = {};
    for (const [name, s] of this._taskStats) {
      tasks[name] = {
        count: s.count,
        failed: s.failed,
        wait_avg_s: round3(s.waitMs / s.count),
        wait_max_s: round3(s.maxWaitMs),
        run_avg_s: round3(s.runMs / s.count),
        run_max_s: round3(s.maxRunMs),
      };
    }
    return { workers: this.size, busy: this.workers.filter((s) => s.busy).length, queued: this.queue.length, tasks };
  }

  async close() {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(new Error('vision pool is closed'));
    await Promise.all(this.workers.map((s) => s.worker.terminate()));
  }
}
