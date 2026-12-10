// What keeps one visitor (or one bad photo) from taking the whole server down.
//
// The server holds a photo as many pixel-sized layers while it works, so memory, not CPU, is what runs out first. Two
// safeguards, both cheap and both off-switchable:
//   * MemoryGuard  reads the container's memory limit and the process's resident memory. When the process is close to the
//                  limit AND heavy work is already running, new photo uploads are turned away with a friendly 503 instead of
//                  piling more work on top (an out-of-memory kill takes every visitor's pictures with it).
//   * Gate         lets only a couple of uploads be decoded at the same time; the rest wait a few seconds, then get the 503.
//
// Memory that is only held back from the operating system (a finished render leaves the process large) must not lock the
// site out: with nothing running, an upload is always accepted. The guard only protects against pile-ups.
import fs from 'node:fs';
import os from 'node:os';
import { envNum, envOn } from './config.js';
import { ApiError } from './errors.js';
import { log } from './log.js';

const MB = 1048576;

/** The memory limit of this container in MB: MEMORY_LIMIT_MB, else the cgroup limit (v2, then v1), else the machine's memory. */
export function containerLimitMb() {
  const forced = envNum('MEMORY_LIMIT_MB', 0);
  if (forced > 0) return Math.round(forced);
  const machine = os.totalmem();
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (/^\d+$/.test(text)) {
        const bytes = Number(text);
        if (bytes > 0) return Math.round(Math.min(bytes, machine) / MB); // "no limit" shows up as a huge number
      }
    } catch { /* not in a container, or not that cgroup version */ }
  }
  return Math.round(machine / MB);
}

export class MemoryGuard {
  /** `busy()` says whether heavy work (a photo read, a render) is running right now. */
  constructor({ busy = () => false } = {}) {
    this.limitMb = containerLimitMb();
    this.busy = busy;
    this.lastShedLog = 0;
    this.shedTotal = 0;
  }

  get enabled() { return envOn('MEMORY_GUARD'); }

  /** Memory figures in MB (rounded), for the log, the heartbeat and /health. */
  snapshot() {
    const m = process.memoryUsage();
    const rss = m.rss / MB;
    return {
      rss_mb: Math.round(rss), heap_mb: Math.round(m.heapUsed / MB), external_mb: Math.round(m.external / MB),
      array_buffers_mb: Math.round(m.arrayBuffers / MB), limit_mb: this.limitMb, pressure: Math.round((rss / this.limitMb) * 100) / 100,
    };
  }

  pressure() { return process.memoryUsage.rss() / MB / this.limitMb; }

  /** True when a new heavy job should be turned away: the process is above MEMORY_SHED_AT of its limit and already busy. */
  shouldShed() {
    if (!this.enabled) return false;
    if (this.pressure() < envNum('MEMORY_SHED_AT', 0.85)) return false;
    return !!this.busy();
  }

  /** Count a refusal and say so in the log, at most once every 30 s. Returns true when this call logged. */
  noteShed(what) {
    this.shedTotal++;
    const t = Date.now();
    if (t - this.lastShedLog < 30_000) return false;
    this.lastShedLog = t;
    log.warn('memory guard: turning away %s (rss %d MB of %d MB, %d refused so far)', what, Math.round(process.memoryUsage.rss() / MB), this.limitMb, this.shedTotal);
    return true;
  }
}

/** At most `max` holders at once. `acquire()` waits up to `maxWaitMs` for a place, then rejects with a 503. */
export class Gate {
  constructor(max, maxWaitMs = 10_000) {
    this.max = Math.max(1, max);
    this.maxWaitMs = maxWaitMs;
    this.active = 0;
    this.waiting = [];
  }

  get pending() { return this.waiting.length; }

  acquire() {
    if (this.active < this.max) { this.active++; return Promise.resolve(this._releaser()); }
    return new Promise((resolve, reject) => {
      const waiter = { resolve: () => { clearTimeout(waiter.timer); this.active++; resolve(this._releaser()); } };
      waiter.timer = setTimeout(() => {
        const i = this.waiting.indexOf(waiter);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(busyError());
      }, this.maxWaitMs);
      waiter.timer.unref?.();
      this.waiting.push(waiter);
    });
  }

  _releaser() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      const next = this.waiting.shift();
      if (next) next.resolve();
    };
  }
}

/** What a visitor is told when the server is too busy: a 503 with Retry-After, and a code the page can recognise. */
export function busyError(retryAfterS = 20) {
  return new ApiError(503, 'server_busy', 'We are busy with other photos right now. Please try again in a moment.', retryAfterS);
}

/** How many photos may be decoded at once (UPLOAD_CONCURRENCY, default 2) and how long one waits (UPLOAD_WAIT_S, default 10). */
export function uploadGate() {
  return new Gate(Math.max(1, Math.trunc(envNum('UPLOAD_CONCURRENCY', 2))), Math.max(0, envNum('UPLOAD_WAIT_S', 10)) * 1000);
}

