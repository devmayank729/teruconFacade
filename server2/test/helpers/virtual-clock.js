// A clock and timers a test can move by hand, so the broker's waits, back-offs and timeouts run in microseconds.
// `settle()` lets every pending promise continuation run (a macrotask boundary) before time moves again.
export class VirtualClock {
  constructor() { this.t = 1000; this.timers = []; this.n = 0; }

  now = () => this.t;

  setTimeout = (fn, ms) => { const h = { at: this.t + ms / 1000, fn, id: ++this.n }; this.timers.push(h); return h; };

  clearTimeout = (h) => { const i = this.timers.indexOf(h); if (i >= 0) this.timers.splice(i, 1); };

  /** Resolves `s` virtual seconds from now (a stand-in for a provider call taking that long). */
  sleep(s) { return new Promise((resolve) => this.setTimeout(resolve, s * 1000)); }

  settle() { return new Promise((r) => setImmediate(r)); }

  /** Move time forward `s` seconds, firing the timers that fall due in order. */
  async advance(s) {
    const end = this.t + s;
    await this.settle();
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
      await this.settle();
    }
    this.t = end;
    await this.settle();
  }

  /** Run until no timer is left (or `maxS` virtual seconds have passed). */
  async runUntilIdle(maxS = 100000) {
    const end = this.t + maxS;
    await this.settle();
    while (this.timers.length && this.t < end) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
      await this.settle();
    }
  }
}
