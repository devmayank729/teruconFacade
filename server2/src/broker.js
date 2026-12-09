// The render broker: one fair priority queue in front of every paid provider call (v3 plan, Phase 1).
//
// Why: BFL allows 24 active tasks per account and answers 429 above that. With 64 render jobs calling BFL directly, ten
// visitors at once meant two thirds of the submissions were refused and each task sat in its own sleep-and-retry loop, first
// in first out, with no idea which visitor was waiting for what. The broker lets at most `limit` calls into a provider at once,
// starts the most urgent one first, and when a provider says "busy" anyway it puts the job back in line instead of failing it.
//
// Lanes: "bfl" (FLUX 3 Image and Klein share the account limit) and "gemini". A job is `run(opts, fn)`: `fn` makes the one
// provider call (submit, poll and download for BFL). An outstanding BFL task retains its slot after a foreground failure.
//
// Order inside a lane
//   1. Strictly by priority number. While a job of priority p is waiting, no job with a higher number starts. A job that
//      is waiting out a 429 back-off counts as waiting, so it still holds back the higher numbers.
//      A session already holding `perSessionMax` slots is passed over for priority >= 2 only, and only while another session has
//      work waiting (it does not hold anyone back, and it is never held back by an idle lane).
//   2. Inside one priority: a job that was put back after a 429 first, then the session with the fewest jobs in flight,
//      then the job that has waited longest.
//   3. `reserve` (BFL_P0_RESERVE): priority >= 1 may not take the last `reserve` free slots, so a burst of new visitors
//      finds room for their first idea. Off (0) by default: it trades round-1 speed for first-idea speed.
//
// "Start" means the moment the slot is reserved (event `pick`). Before the provider is called the broker checks `stale()`
// (read-only: the plan or photo changed while the job waited), the session's spend cap, and runs `onStart()` once per job
// (the page's "rendering" status; it may return false to drop the job).
import { EventEmitter } from 'node:events';
import { envNum } from './config.js';
import { BflTaskOutstanding, BrokerReject, LaneBusy, StaleJob } from './errors.js';
import { log } from './log.js';
import { errMessage } from './util.js';

export { LaneBusy };

/** Lower runs first. */
export const PRIORITY = Object.freeze({ FIRST: 0, SOON: 1, FINAL: 2, MORE: 3, HD: 4, BENCH: 9 });

const HOUR_S = 3600;
const MAX_TRACKED_SESSIONS = 2000;
const MAX_SPEND_ENTRIES = 5000;

const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const r4 = (n) => Math.round(n * 1e4) / 1e4; // dollars: $0.009 must not become $0.01

class Lane {
  constructor(name, { limit = 22, min = 8, reserve = 0, defaultRunS = 30 } = {}) {
    this.name = name;
    this.limit = Math.max(1, Math.floor(limit));
    this.min = Math.min(this.limit, Math.max(1, Math.floor(min)));
    this.reserve = Math.max(0, Math.floor(reserve));
    this.defaultRunS = defaultRunS;
    this.warming = false;
    this.adaptiveLimit = this.limit;       // effective limit: lowered for a while after a 429
    this.holdUntil = 0;          // the lowered limit is kept until then
    this.okSince = 0;            // successes since the last raise
    this.lowerSeq = 0;           // bumped each time the limit is lowered
    this.inFlight = new Set();   // jobs holding a slot (picked, checking, or calling the provider)
    this.waiting = [];           // jobs in line, including those waiting out a 429
    this.busyTimes = [];         // when the provider said 429 (last hour)
    this.c = { picks: 0, done: 0, failed: 0, busy: 0, stale: 0, rejected: 0, violations: 0 };
    this.waitAvg = null;
    this.runAvg = new Map();     // kind -> moving average of provider seconds
    this.allRunAvg = null;
  }

  get eff() { return this.warming ? this.min : this.adaptiveLimit; }

  reserveNow() { return Math.min(this.reserve, Math.max(0, this.eff - 1)); }
}

export class RenderBroker extends EventEmitter {
  /**
   * @param {object} o
   * @param {Record<string, {limit?: number, min?: number, reserve?: number, defaultRunS?: number}>} o.lanes
   * @param {number} [o.perSessionMax]   slots one session may hold for priority >= 2
   * @param {number} [o.sessionMaxUsd]   spend cap per session; 0 = none
   * @param {number} [o.maxWaitS]        a job that waited this long is rejected with `lane_timeout`; 0 = never
   * @param {number} [o.holdS]           how long a lowered limit is kept
   * @param {number} [o.recoverEvery]    successes needed to raise a lowered limit by one
   * clock, timers and randomness can be injected for tests.
   */
  constructor({
    lanes = {}, store = null, bflWarmupS = 0, perSessionMax = 4, sessionMaxUsd = 0, maxWaitS = 1200, holdS = 60, recoverEvery = 10,
    now = () => Date.now() / 1000, setTimeout: st = setTimeout, clearTimeout: ct = clearTimeout, random = Math.random,
  } = {}) {
    super();
    this.lanes = new Map(Object.entries(lanes).map(([name, cfg]) => [name, new Lane(name, cfg)]));
    this.perSessionMax = Math.max(1, Math.floor(perSessionMax));
    this.sessionMaxUsd = Math.max(0, Number(sessionMaxUsd) || 0);
    this.maxWaitS = Math.max(0, Number(maxWaitS) || 0);
    this.holdS = holdS;
    this.recoverEvery = Math.max(1, Math.floor(recoverEvery));
    this.now = now;
    this._setTimeout = st;
    this._clearTimeout = ct;
    this.random = random;
    this.closed = false;
    this.seq = 0;
    this.spend = new Map();     // sid -> estimated US dollars charged
    this.sessions = new Map();  // sid -> counters (bounded)
    this.pumpTimers = new Set();
    this.store = store;
    this.slotHolds = new Set();
    const bfl = this.lanes.get('bfl');
    if (bfl && bflWarmupS > 0) {
      bfl.warming = true;
      const timer = st(() => {
        this.pumpTimers.delete(timer);
        bfl.warming = false;
        this._pump(bfl);
      }, bflWarmupS * 1000);
      timer?.unref?.();
      this.pumpTimers.add(timer);
    }
    this.setMaxListeners(50);
  }

  // ----------------------------------------------------------------------------------------------- submitting a job

  /**
   * Run `fn` when a slot is free.
   * @param {object} opts
   * @param {string} opts.lane
   * @param {string} opts.sid
   * @param {number} opts.priority          see PRIORITY
   * @param {string} [opts.kind]            'reel' | 'final' | 'hd' | 'facts' | ... (for ETA and the page)
   * @param {string} [opts.item]            reel id or final variant
   * @param {() => Promise<boolean>|boolean} [opts.stale]    true = the job is no longer wanted. Read-only; may run again after a 429 requeue.
   * @param {() => Promise<boolean|void>|boolean|void} [opts.onStart]   once per job, just before the first provider call; false = drop the job
   * @param {number} [opts.estUsd]          estimated cost of one call
   * @param {object} [opts.meta]            filled with { wait_s, run_s, requeues, usd_est } for the generation log
   * @param {number} [opts.busyPatienceS]   after this long since the provider's first "too many requests" answer to this job, reject it
   *   with `lane_busy` so the caller can hand it to another provider (`opts.takeover`, a name for the log). 0 = stay in line.
   * @param {() => Promise<any>} fn
   */
  run(opts, fn) {
    const lane = this.lanes.get(opts.lane);
    if (!lane) throw new Error(`unknown render lane "${opts.lane}"`);
    return new Promise((resolve, reject) => {
      const t = this.now();
      const job = {
        id: ++this.seq, lane: opts.lane, sid: String(opts.sid ?? ''), priority: Number.isFinite(opts.priority) ? opts.priority : PRIORITY.FINAL,
        kind: opts.kind || 'job', item: opts.item ?? null, stale: opts.stale || null, onStart: opts.onStart || null,
        estUsd: Math.max(0, Number(opts.estUsd) || 0), meta: opts.meta || {}, fn, resolve, reject,
        trace: opts.trace || null, who: String(opts.who || lane.name), // the flow trace of the render and the provider's name (read-only: it only reports)
        busyPatienceS: Math.max(0, Number(opts.busyPatienceS) || 0), takeover: opts.takeover || '', busySince: null, // see _busy
        queuedAt: t, waitFrom: t, waitS: 0, requeues: 0, started: false, charged: 0, notBefore: 0, timer: null, pickSeq: 0, state: 'waiting',
      };
      if (this.closed) {
        this._finishMeta(job, 0);
        reject(new BrokerReject('broker_closed', 'the server is shutting down'));
        return;
      }
      this._enter(lane, job);
      this._emit('queued', job);
      this._pump(lane);
    });
  }

  /** Put a job in the waiting list and arm its maximum-wait timer. */
  _enter(lane, job) {
    job.state = 'waiting';
    job.waitFrom = this.now();
    lane.waiting.push(job);
    let left = this.maxWaitS > 0 ? Math.max(0, this.maxWaitS - job.waitS) : Infinity;
    let code = 'lane_timeout';
    if (job.busySince !== null) { // the provider already refused it once and someone else can take it: do not outlast that patience in line
      const patience = Math.max(0, job.busySince + job.busyPatienceS - this.now());
      if (patience < left) { left = patience; code = 'lane_busy'; }
    }
    if (Number.isFinite(left)) {
      job.timer = this._setTimeout(() => this._timeout(lane, job, code), left * 1000);
      job.timer?.unref?.();
    }
  }

  _leave(lane, job) {
    const i = lane.waiting.indexOf(job);
    if (i >= 0) lane.waiting.splice(i, 1);
    if (job.timer) { this._clearTimeout(job.timer); job.timer = null; }
  }

  _timeout(lane, job, code = 'lane_timeout') {
    job.timer = null;
    if (!lane.waiting.includes(job)) return;
    this._leave(lane, job);
    job.waitS += this.now() - job.waitFrom;
    this._giveUp(lane, job, code);
  }

  /** Reject a job that is neither waiting nor running any more: it waited too long, or the provider stayed busy too long. */
  _giveUp(lane, job, code) {
    lane.c.rejected++;
    this._sess(job.sid).rejected++;
    this._finishMeta(job, 0);
    this._emit('rejected', job, { code });
    const why = code === 'lane_busy'
      ? `${lane.name} is still answering "too many requests" and waiting on would pass the ${job.busyPatienceS}s limit: handing over to ${job.takeover || 'another provider'}`
      : `waited ${Math.round(job.waitS)}s for a free ${lane.name} slot`;
    log.warn('broker %s: job %s (sid %s, prio %d) gave up (%s): %s', lane.name, job.kind, job.sid.slice(0, 8), job.priority, code, why);
    job.reject(new BrokerReject(code, why));
    this._pump(lane); // the job that left may have been holding others back
  }

  // ------------------------------------------------------------------------------------------------ picking a job

  _perSession(lane) {
    const per = new Map();
    for (const j of lane.inFlight) per.set(j.sid, (per.get(j.sid) || 0) + 1);
    return per;
  }

  _capped(job, per) { return job.priority >= 2 && (per.get(job.sid) || 0) >= this.perSessionMax; }

  /** a before b? (same priority) */
  _before(a, b, per) {
    if ((a.requeues > 0) !== (b.requeues > 0)) return a.requeues > 0;
    const pa = per.get(a.sid) || 0, pb = per.get(b.sid) || 0;
    if (pa !== pb) return pa < pb;
    if (a.queuedAt !== b.queuedAt) return a.queuedAt < b.queuedAt;
    return a.id < b.id;
  }

  _next(lane) {
    const free = lane.eff - lane.inFlight.size;
    if (free <= 0 || !lane.waiting.length) return null;
    const per = this._perSession(lane);
    // The per-session cap is a preference, not a wall: a session already holding perSessionMax slots is passed over for priority
    // >= 2 so that it cannot take every slot WHILE OTHERS WAIT. When every waiting job belongs to such a session nobody is being
    // held back, so the cap is lifted (an idle lane must never make a visitor's designs wait behind their own "More ideas").
    let capped = (j) => this._capped(j, per);
    let top = Infinity;
    for (const j of lane.waiting) if (!capped(j) && j.priority < top) top = j.priority;
    if (top === Infinity) {
      capped = () => false;
      for (const j of lane.waiting) if (j.priority < top) top = j.priority;
    }
    if (top === Infinity) return null;
    if (top > 0 && free <= lane.reserveNow()) return null;
    const t = this.now();
    let best = null;
    for (const j of lane.waiting) {
      if (j.priority !== top || j.notBefore > t || capped(j)) continue;
      if (!best || this._before(j, best, per)) best = j;
    }
    return best; // null when every job of the top priority is waiting out a 429: the others wait too
  }

  _pump(lane) {
    if (this.closed) return;
    for (let job = this._next(lane); job; job = this._next(lane)) this._pick(lane, job);
  }

  _pick(lane, job) {
    this._leave(lane, job);
    const per = this._perSession(lane); // before this job takes its slot: who was capped when it was chosen
    const t = this.now();
    job.waitS += t - job.waitFrom;
    job.state = 'picked';
    job.pickSeq = lane.lowerSeq;
    lane.inFlight.add(job);
    lane.c.picks++;
    this._sess(job.sid).picks++;
    // A waiting job of a lower number only counts if its session was not capped: a capped session is passed over on purpose.
    const lower = lane.waiting.filter((j) => j.priority < job.priority && !this._capped(j, per)).length;
    if (lower > 0) {
      lane.c.violations++;
      log.warn('broker %s: PRIORITY VIOLATION: prio %d started for sid %s while %d job(s) of a lower number wait', lane.name, job.priority, job.sid.slice(0, 8), lower);
    }
    const p0 = lane.waiting.filter((j) => j.priority === 0).length;
    log.info('broker %s start prio=%d sid=%s kind=%s item=%s waited=%ss p0_waiting=%d in_flight=%d/%d queued=%d', lane.name, job.priority,
      job.sid.slice(0, 8), job.kind, job.item ?? '-', r1(job.waitS), p0, lane.inFlight.size, lane.eff, lane.waiting.length);
    if (job.trace && job.waitS >= 2) job.trace.wait(job.who, `a ${lane.name} slot is free after ${r1(job.waitS)} s in line (${lane.inFlight.size}/${lane.eff} in flight, ${lane.waiting.length} still waiting): the call goes out now`);
    this._emit('pick', job, { p0_waiting: p0, waited_s: r2(job.waitS) });
    this._execute(lane, job).catch((e) => log.error('broker %s: internal error: %s', lane.name, errMessage(e)));
  }

  // ----------------------------------------------------------------------------------------------- running a job

  async _execute(lane, job) {
    let outcome = null; // { ok, value } | { err }
    let busy = null;
    job.runS = 0;
    try {
      let stale = false;
      if (job.stale) {
        try { stale = !!(await job.stale()); } catch (e) { log.warn('broker %s: stale check failed (%s); running the job', lane.name, errMessage(e)); }
      }
      if (stale) throw new StaleJob();
      // Reserve before the asynchronous start hook so concurrent slots see the charge.
      if (job.estUsd > 0) await this._charge(job, job.estUsd);
      if (!job.started) {
        job.started = true;
        if (job.onStart && (await job.onStart()) === false) throw new StaleJob();
      }
      job.state = 'running';
      this._emit('run', job);
      const t0 = this.now();
      try {
        outcome = { ok: true, value: await job.fn() };
      } finally {
        job.runS = this.now() - t0;
      }
    } catch (e) {
      if ((job.state !== 'running' || e instanceof LaneBusy) && job.charged > 0) {
        try { await this._charge(job, -job.charged); }
        catch (refundError) { e = refundError; } // Fail closed if the reservation could not be refunded.
      }
      if (e instanceof LaneBusy) busy = e; else outcome = { err: e };
    }

    if (busy) {
      this._busy(lane, job, busy);
      return;
    }
    if (outcome.err instanceof BflTaskOutstanding && !this.closed) this._holdBflSlot(lane, job, outcome.err);
    else lane.inFlight.delete(job);
    this._finishMeta(job, job.runS ?? 0);
    if (outcome.ok) {
      lane.c.done++;
      lane.waitAvg = lane.waitAvg === null ? job.waitS : 0.8 * lane.waitAvg + 0.2 * job.waitS;
      this._learnRun(lane, job.kind, job.runS ?? 0);
      this._recover(lane);
      this._emit('done', job, { ok: true, run_s: r2(job.runS ?? 0) });
      job.resolve(outcome.value);
    } else {
      const e = outcome.err;
      if (e instanceof StaleJob) { lane.c.stale++; this._emit('stale', job); } else if (e instanceof BrokerReject) {
        lane.c.rejected++; this._sess(job.sid).rejected++;
        this._emit('rejected', job, { code: e.code });
        log.warn('broker %s: job %s (sid %s) rejected: %s', lane.name, job.kind, job.sid.slice(0, 8), e.code);
      } else { lane.c.failed++; this._emit('done', job, { ok: false, code: e?.code || 'error', run_s: r2(job.runS ?? 0) }); }
      job.reject(e);
    }
    this._pump(lane);
  }

  // The foreground call fails immediately. Its outstanding task still occupies this session's slot.
  _holdBflSlot(lane, job, error) {
    const controller = new AbortController();
    let retry;
    const release = () => {
      if (!this.slotHolds.delete(release)) return;
      controller.abort();
      this._clearTimeout(deadline);
      if (retry) this._clearTimeout(retry);
      lane.inFlight.delete(job);
      this._pump(lane);
    };
    const check = async () => {
      try { if (await error.isFinished(controller.signal)) return release(); }
      catch { /* A lost poll does not tell us the task finished. */ }
      if (!controller.signal.aborted) {
        retry = this._setTimeout(check, 5000);
        retry?.unref?.();
      }
    };
    const deadline = this._setTimeout(release, 15 * 60 * 1000);
    deadline?.unref?.();
    this.slotHolds.add(release);
    if (error.isFinished) void check();
  }

  /** The provider said "too many requests": back into line (at the head of its priority), lower the limit for a while. */
  _busy(lane, job, e) {
    const t = this.now();
    lane.c.busy++;
    lane.busyTimes = lane.busyTimes.filter((x) => t - x <= HOUR_S);
    lane.busyTimes.push(t);
    this._sess(job.sid).busy_429++;
    // Something else is using the account (a second process, a script, the BFL playground): fit under what it left us.
    // Only a job sent under the current limit counts; the 429s of a burst sent together lower it once.
    if (job.pickSeq === lane.lowerSeq) {
      const target = Math.max(lane.min, lane.inFlight.size - 1);
      if (target < lane.adaptiveLimit) {
        log.warn('broker %s: provider busy with %d of our calls in flight: limit %d -> %d for %ss', lane.name, lane.inFlight.size, lane.adaptiveLimit, target, this.holdS);
        lane.adaptiveLimit = target;
        lane.lowerSeq++;
      }
      lane.holdUntil = t + this.holdS;
      lane.okSince = 0;
    }
    lane.inFlight.delete(job);
    if (this.closed) {
      this._finishMeta(job, job.runS ?? 0);
      job.reject(new BrokerReject('broker_closed', 'the server is shutting down'));
      return;
    }
    job.requeues++;
    const delay = Math.max(1, e.retryAfterS || 0, Math.min(10, 1.5 * 2 ** (job.requeues - 1)) * (0.85 + this.random() * 0.4));
    job.notBefore = t + delay;
    if (job.busyPatienceS > 0) {
      job.busySince ??= t;
      if (t + delay - job.busySince > job.busyPatienceS) { // the next try would be past the patience: do not make the visitor wait for it
        this._giveUp(lane, job, 'lane_busy');
        return;
      }
    }
    this._emit('busy', job, { retry_in_s: r2(delay) });
    log.info('broker %s: busy answer for %s sid=%s; back in line, retry in %ss (requeue %d)', lane.name, job.kind, job.sid.slice(0, 8), r1(delay), job.requeues);
    job.trace?.wait(job.who, `${lane.name} answered "too many requests" (HTTP 429): back in line, trying again in ${r1(delay)} s (busy answer ${job.requeues}; `
      + (job.busyPatienceS > 0 ? `${job.takeover} takes over after ${job.busyPatienceS} s of this)` : 'no other provider is tried while the job is in this line)'));
    this._enter(lane, job);
    this._later(lane, delay);
    this._pump(lane);
  }

  _later(lane, delayS) {
    const timer = this._setTimeout(() => { this.pumpTimers.delete(timer); this._pump(lane); }, Math.ceil(delayS * 1000) + 5);
    timer?.unref?.();
    this.pumpTimers.add(timer);
  }

  _recover(lane) {
    if (lane.adaptiveLimit >= lane.limit || this.now() < lane.holdUntil) return;
    if (++lane.okSince >= this.recoverEvery) {
      lane.adaptiveLimit++;
      lane.okSince = 0;
      log.info('broker %s: limit back up to %d of %d', lane.name, lane.adaptiveLimit, lane.limit);
    }
  }

  _learnRun(lane, kind, s) {
    const a = lane.runAvg.get(kind);
    lane.runAvg.set(kind, a === undefined ? s : 0.8 * a + 0.2 * s);
    lane.allRunAvg = lane.allRunAvg === null ? s : 0.8 * lane.allRunAvg + 0.2 * s;
  }

  _finishMeta(job, runS) {
    Object.assign(job.meta, { wait_s: r2(job.waitS), run_s: r2(runS), requeues: job.requeues, usd_est: r4(job.charged) });
  }

  // ----------------------------------------------------------------------------------------------------- spending

  spent(sid) { return this.spend.get(sid) || 0; }

  async _charge(job, usd) {
    let total;
    if (this.store) {
      try {
        total = await this.store.adjustSpend(job.sid, usd, this.sessionMaxUsd);
        if (total === null) {
          const session = await this.store.getSession(job.sid);
          this._rememberSpend(job.sid, session?.spent_usd ?? 0);
        }
      } catch (e) { throw new BrokerReject('budget_store', errMessage(e)); }
    } else {
      total = Math.max(0, this.spent(job.sid) + usd);
      if (usd > 0 && this.sessionMaxUsd > 0 && total > this.sessionMaxUsd + 1e-9) total = null;
    }
    if (total === null) throw new BrokerReject('session_budget', `this session has used its $${this.sessionMaxUsd.toFixed(2)} render allowance`);
    job.charged += usd;
    this._rememberSpend(job.sid, total);
  }

  _rememberSpend(sid, total) {
    this.spend.delete(sid);
    this.spend.set(sid, total);
    if (this.spend.size > MAX_SPEND_ENTRIES) this.spend.delete(this.spend.keys().next().value);
  }

  // ------------------------------------------------------------------------------------------------- introspection

  _sess(sid) {
    let s = this.sessions.get(sid);
    if (s) this.sessions.delete(sid); else s = { busy_429: 0, picks: 0, rejected: 0 };
    this.sessions.set(sid, s);
    if (this.sessions.size > MAX_TRACKED_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    return s;
  }

  /** 429s answered to each session's calls (bounded to the most recent sessions). */
  sessionStats() { return Object.fromEntries([...this.sessions].map(([sid, s]) => [sid, { ...s, spent_usd: r4(this.spent(sid)) }])); }

  _avgRun(lane, kind) { return lane.runAvg.get(kind) ?? lane.allRunAvg ?? lane.defaultRunS; }

  _order(lane) {
    const per = this._perSession(lane);
    return lane.waiting.slice().sort((a, b) => (a.priority - b.priority) || (this._before(a, b, per) ? -1 : 1));
  }

  /** The waiting jobs of one session: how many jobs are ahead of each in its lane, and about how long until it starts. */
  position(sid) {
    const out = [];
    for (const lane of this.lanes.values()) {
      if (!lane.waiting.some((j) => j.sid === sid)) continue;
      const order = this._order(lane);
      order.forEach((j, ahead) => {
        if (j.sid !== sid) return;
        out.push({ lane: lane.name, kind: j.kind, item: j.item, priority: j.priority, ahead, eta_s: this.etaS(lane.name, j.kind, ahead) });
      });
    }
    return out;
  }

  /** Sessions that have at least one job waiting in a lane. */
  waitingSids() {
    const out = new Set();
    for (const lane of this.lanes.values()) for (const j of lane.waiting) out.add(j.sid);
    return out;
  }

  /** etaS = ceil((ahead + 1) / effectiveLimit) x average provider time of that kind. */
  etaS(laneName, kind, ahead) {
    const lane = this.lanes.get(laneName);
    return Math.ceil(Math.ceil((ahead + 1) / Math.max(1, lane.eff)) * this._avgRun(lane, kind));
  }

  stats() {
    const t = this.now();
    const lanes = {};
    let violations = 0;
    for (const lane of this.lanes.values()) {
      lane.busyTimes = lane.busyTimes.filter((x) => t - x <= HOUR_S);
      const queued = {};
      for (const j of lane.waiting) queued[j.priority] = (queued[j.priority] || 0) + 1;
      const inFlight = {};
      for (const j of lane.inFlight) inFlight[j.priority] = (inFlight[j.priority] || 0) + 1;
      violations += lane.c.violations;
      lanes[lane.name] = {
        limit: lane.limit, min: lane.min, reserve: lane.reserve, effective_limit: lane.eff, hold_s_left: Math.max(0, r1(lane.holdUntil - t)),
        in_flight: lane.inFlight.size, in_flight_by_priority: inFlight, queued_total: lane.waiting.length, queued_by_priority: queued,
        busy_429_last_hour: lane.busyTimes.length, ...lane.c,
        avg_wait_s: lane.waitAvg === null ? null : r1(lane.waitAvg), avg_run_s: lane.allRunAvg === null ? null : r1(lane.allRunAvg),
      };
    }
    return { lanes, priority_violations: violations, sessions_tracked: this.sessions.size };
  }

  // ----------------------------------------------------------------------------------------------------- the rest

  _emit(name, job, extra = {}) {
    try {
      this.emit(name, { event: name, lane: job.lane, id: job.id, sid: job.sid, priority: job.priority, kind: job.kind, item: job.item, t: this.now(), ...extra });
    } catch (e) { log.warn('broker listener for %s failed: %s', name, errMessage(e)); }
  }

  /** Reject everything still in line (shutdown). Jobs already calling a provider finish on their own. */
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const release of this.slotHolds) release();
    for (const lane of this.lanes.values()) {
      for (const job of lane.waiting.splice(0)) {
        if (job.timer) { this._clearTimeout(job.timer); job.timer = null; }
        job.waitS += this.now() - job.waitFrom;
        this._finishMeta(job, 0);
        job.reject(new BrokerReject('broker_closed', 'the server is shutting down'));
      }
    }
    for (const t of this.pumpTimers) this._clearTimeout(t);
    this.pumpTimers.clear();
  }
}

/** The broker the settings describe (BROKER_* and *_CONCURRENT in config.js). */
export function brokerFromEnv(extra = {}) {
  return new RenderBroker({
    bflWarmupS: 600,
    lanes: {
      bfl: { limit: envNum('BFL_MAX_CONCURRENT', 22), min: envNum('BFL_MIN_CONCURRENT', 8), reserve: envNum('BFL_P0_RESERVE', 0), defaultRunS: 30 },
      gemini: { limit: envNum('GEMINI_MAX_CONCURRENT', 16), min: 4, defaultRunS: 8 },
      wavespeed: { limit: envNum('WAVESPEED_MAX_CONCURRENT', 10), min: 2, defaultRunS: 30 },
    },
    perSessionMax: envNum('BROKER_SESSION_MAX_INFLIGHT', 4), sessionMaxUsd: envNum('SESSION_MAX_USD', 3), maxWaitS: envNum('BROKER_MAX_WAIT_S', 1200),
    ...extra,
  });
}

/** An independent check of the ordering rule, built only from the broker's events (not from its own bookkeeping): no job of
 *  priority 1 or more may start (event `pick`) while a priority 0 job of the same lane is waiting. A job is waiting from
 *  `queued` (and again from `busy`, when it is put back in line) until it is picked, dropped or rejected.
 *  Returns { violations: [...], p0Waiting(lane) }. Used by the load test and the tests. */
export function watchPriorityOrder(broker) {
  const waiting = new Map(); // lane -> Map(id -> priority)
  const violations = [];
  const of = (lane) => { let m = waiting.get(lane); if (!m) waiting.set(lane, m = new Map()); return m; };
  const p0 = (lane) => [...of(lane).values()].filter((p) => p === 0).length;
  broker.on('queued', (e) => of(e.lane).set(e.id, e.priority));
  broker.on('busy', (e) => of(e.lane).set(e.id, e.priority));
  broker.on('pick', (e) => {
    of(e.lane).delete(e.id);
    if (e.priority > 0 && p0(e.lane) > 0) violations.push({ lane: e.lane, id: e.id, sid: e.sid, priority: e.priority, kind: e.kind, p0_waiting: p0(e.lane), t: e.t });
  });
  for (const name of ['stale', 'rejected', 'done']) broker.on(name, (e) => of(e.lane).delete(e.id));
  return { violations, p0Waiting: p0 };
}
