// A pool of worker threads for CPU-heavy image work, so a render, a photo read or an estimate never stalls the event loop
// (and with it every SSE stream and request). TERUCON_VISION_THREADS=0 runs tasks inline (tests, debugging).
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { env } from '../config.js';
import { log } from '../log.js';

const WORKER_FILE = fileURLToPath(new URL('./worker.js', import.meta.url));
const TASK_TIMEOUT_MS = 180_000;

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
    for (let i = 0; i < this.size; i++) this.workers.push(this._spawn());
  }

  _spawn() {
    const slot = { worker: null, busy: null, ready: false };
    const w = new Worker(WORKER_FILE, { resourceLimits: { maxOldGenerationSizeMb: 2048 } });
    slot.worker = w;
    w.on('message', (m) => {
      if (m.ready) { slot.ready = true; this._pump(); return; }
      const job = slot.busy;
      if (!job || job.id !== m.id) return;
      clearTimeout(job.timer);
      slot.busy = null;
      if (m.ok) job.resolve(m.result); else job.reject(Object.assign(new Error(m.error.message), { remoteStack: m.error.stack }));
      this._pump();
    });
    const died = (why) => {
      const job = slot.busy;
      slot.busy = null;
      slot.ready = false;
      if (job) { clearTimeout(job.timer); job.reject(new Error(`vision worker ${why}`)); }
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
      this.queue.push({ id: ++this._seq, task, payload, resolve, reject });
      this._pump();
    });
  }

  async _inline(task, payload) {
    if (!this.inline) {
      this.inline = (async () => { const cv = await import('./cv.js'); await cv.initCv(); return (await import('./tasks.js')).tasks; })();
    }
    const tasks = await this.inline;
    return tasks[task](payload);
  }

  _pump() {
    for (const slot of this.workers) {
      if (!this.queue.length) return;
      if (slot.busy || !slot.ready) continue;
      const job = this.queue.shift();
      slot.busy = job;
      job.timer = setTimeout(() => {
        log.error('vision task %s timed out after %ds; restarting its worker', job.task, TASK_TIMEOUT_MS / 1000);
        slot.worker.terminate();
      }, TASK_TIMEOUT_MS);
      slot.worker.postMessage({ id: job.id, task: job.task, payload: job.payload });
    }
  }

  get stats() { return { workers: this.size, busy: this.workers.filter((s) => s.busy).length, queued: this.queue.length }; }

  async close() {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(new Error('vision pool is closed'));
    await Promise.all(this.workers.map((s) => s.worker.terminate()));
  }
}
