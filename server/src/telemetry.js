// The server's black box recorder: what happened, to whom, and what it was doing when it died.
//
// An out-of-memory kill is SIGKILL: the process gets no chance to write a line, so the only way to learn what killed it is to
// leave breadcrumbs while it is alive. Three things are kept:
//   * AUDIT lines. One greppable line in the log for each thing that matters (a session started, a photo was uploaded or
//     refused, a photo was read, the server booted or found its predecessor dead), also saved to the `activity` collection with
//     the visitor's session id so the admin panel can show a visitor's whole story. A second, private part of each record
//     (GPS, full headers) goes to the database only, never to the log.
//   * A heartbeat. Every 2 s while heavy work runs (10 s when idle), and at once at every step of a photo read, the current
//     process writes one small record: memory, what it is doing, which sessions' jobs are in flight. Marked clean when the
//     server shuts down on purpose (a deploy sends SIGTERM).
//   * A boot check. The next process reads the last record of the previous one. If it was not marked clean it says so in the
//     log and in `activity`, with the last memory figures and what was running, and a guess at the cause.
// Everything here is fire-and-forget: a failure to record must never slow down or fail a visitor's request.
import { effectiveFloors, effectiveWidth } from './effective.js';
import { env, envNum, envOn } from './config.js';
import { log } from './log.js';
import { errMessage, newId, now } from './util.js';

const short = (sid) => (sid ? String(sid).slice(0, 8) : null);
const round = (n, d = 1) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

export class Telemetry {
  /** `rt` is the Runtime (its store, vision pool and job registry are read, never changed). */
  constructor(rt, guard) {
    this.rt = rt;
    this.guard = guard;
    this.bootId = newId('boot');
    this.startedAt = now();
    this.timer = null;
    this.stageNow = null;
    this.peak = { rss_mb: 0, at: null, stage: null };
    this.lastFlush = 0;
    this.flushing = null;
    this.dirty = false;
    this.exit = null; // { reason, error } set by crash()
    this.signal = null; // SIGTERM / SIGINT, set by the shutdown handler
    this.lastPressureAudit = 0;
    this.failures = 0;
  }

  get enabled() { return envOn('TELEMETRY'); }

  // ------------------------------------------------------------------ audit lines and records
  /** One audit line (and one `activity` record). `pub` goes to the log and the database; `priv` only to the database.
   *  `pub.sid` ties the record to a visitor. Never throws. */
  audit(kind, pub = {}, priv = {}) {
    if (!this.enabled) return;
    try {
      const { sid, ...rest } = pub;
      const line = { kind, ...(sid ? { sid: short(sid) } : {}), ...rest };
      log.info('AUDIT %s', JSON.stringify(line));
      const doc = { _id: newId('a'), ts: now(), ts_date: new Date(), kind, sid: sid ? String(sid) : null, boot: this.bootId, data: rest, ...(Object.keys(priv).length ? { private: priv } : {}) };
      this.safely('activity', () => this.rt.store.addActivity(doc));
    } catch (e) { log.warn('audit %s failed: %s', kind, errMessage(e)); }
  }

  safely(what, fn) {
    Promise.resolve().then(fn).catch((e) => {
      this.failures++;
      if (this.failures <= 3 || this.failures % 50 === 0) log.warn('telemetry: could not save %s (%d failures so far): %s', what, this.failures, errMessage(e));
    });
  }

  /** A session started: the visitor's "login". Everything known goes in the private part; the log line gets the short form. */
  sessionStart(sid, door, client) {
    const c = client || {};
    this.audit('session_start', {
      sid, door, ip: c.ip || null, ip_source: c.ip_source || null, country: c.country || null, device: c.device || null,
      browser: c.browser ? `${c.browser} ${c.browser_version || ''}`.trim() : null, os: c.os || null, device_type: c.device_type || null, bot: !!c.bot,
      webdriver: c.page && c.page.webdriver === true ? true : undefined,
    }, { client: c });
  }

  /** Floors / width / height changed in the brief: the raw numbers the visitor sent next to what the server will really use. */
  briefChange(sid, before, after) {
    const raw = (b) => ({
      floors: b && b.floors && typeof b.floors === 'object' ? b.floors.value ?? null : (b && b.floors) ?? null,
      width_m: (b && b.width_m) ?? null, height_m: (b && b.height_m) ?? null,
    });
    const a = raw(before), b = raw(after);
    if (a.floors === b.floors && a.width_m === b.width_m && a.height_m === b.height_m) return;
    this.audit('brief_change', {
      sid, floors: b.floors, floors_used: effectiveFloors(after), width_m: b.width_m, width_used_m: effectiveWidth(after), height_m: b.height_m,
      was: { floors: a.floors, width_m: a.width_m, height_m: a.height_m },
    });
  }

  // ------------------------------------------------------------------ the heartbeat
  /** The run record: what this process is doing right now. */
  runDoc() {
    const rt = this.rt;
    const mem = this.guard.snapshot();
    if (mem.rss_mb > this.peak.rss_mb) this.peak = { rss_mb: mem.rss_mb, at: now(), stage: this.stageNow ? this.stageNow.name : null };
    const jobs = [...(rt.activeJobs ? rt.activeJobs.values() : [])].slice(0, 20).map((j) => ({ job: j.job, sid: short(j.sid), for_s: round(now() - j.since) }));
    const v = rt.vision ? rt.vision.stats : { workers: 0, busy: 0, queued: 0 };
    return {
      started: this.startedAt, started_date: new Date(this.startedAt * 1000), last_beat: now(), pid: process.pid, node: process.version,
      commit: (env('RENDER_GIT_COMMIT') || '').slice(0, 8) || null, instance: env('RENDER_INSTANCE_ID') || null,
      mem, peak_rss_mb: this.peak.rss_mb, peak_at: this.peak.at, peak_stage: this.peak.stage, stage: this.stageNow,
      vision: { workers: v.workers, busy: v.busy, queued: v.queued, running: rt.vision && rt.vision.running ? rt.vision.running() : [] },
      jobs, uploads_active: rt.uploadGate ? rt.uploadGate.active : 0, shed_total: this.guard.shedTotal,
      queues: { jobs: rt.jobs ? { running: rt.jobs.running, waiting: rt.jobs.pending } : null, renders: rt.renders ? { running: rt.renders.running, waiting: rt.renders.pending } : null },
      ...(this.exit ? { exit_reason: this.exit.reason, error: this.exit.error } : {}),
    };
  }

  /** Write the run record, at most once in flight; a request that arrives meanwhile is written right after. */
  flush() {
    if (!this.enabled) return Promise.resolve();
    if (this.flushing) { this.dirty = true; return this.flushing; }
    this.lastFlush = Date.now();
    this.flushing = Promise.resolve().then(() => this.rt.store.saveRun(this.bootId, { ...this.runDoc(), clean_exit: false }))
      .catch((e) => { this.failures++; if (this.failures <= 3) log.warn('telemetry: heartbeat not saved: %s', errMessage(e)); })
      .finally(() => { this.flushing = null; if (this.dirty) { this.dirty = false; this.flush(); } });
    return this.flushing;
  }

  /** A step of a photo read (or another heavy job) starts or ends: remember where we are, with memory, and save it at once.
   *  Returns the memory figures so the caller can put them in its own log line. */
  stage(sid, name, extra = {}) {
    const mem = this.guard.snapshot();
    this.stageNow = { sid: short(sid), name, at: now(), rss_mb: mem.rss_mb, ...extra };
    if (mem.rss_mb > this.peak.rss_mb) this.peak = { rss_mb: mem.rss_mb, at: now(), stage: name };
    if (this.enabled) this.flush();
    return mem;
  }

  /** A job started or finished: refresh the breadcrumb, but not more than once a second. */
  touch() {
    if (this.enabled && Date.now() - this.lastFlush >= 1000) this.flush();
  }

  /** The visitor-facing numbers of heavy work in flight, for a log line. */
  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref?.();
  }

  tick() {
    const busy = this.rt.heavyBusy ? this.rt.heavyBusy() : false;
    if (Date.now() - this.lastFlush >= (busy ? envNum('HEARTBEAT_BUSY_S', 2) : envNum('HEARTBEAT_IDLE_S', 10)) * 1000) this.flush();
    if (this.guard.enabled && this.guard.pressure() >= envNum('MEMORY_SHED_AT', 0.85) && Date.now() - this.lastPressureAudit > 60_000) {
      this.lastPressureAudit = Date.now();
      this.audit('memory_pressure', { ...this.guard.snapshot(), busy, jobs: [...this.rt.activeJobs.values()].slice(0, 10).map((j) => ({ job: j.job, sid: short(j.sid) })) });
    }
  }

  // ------------------------------------------------------------------ boot check and shutdown
  /** Called once at start. Reads the previous process's last record; if it did not end cleanly, reports it. Returns the report or null. */
  async boot() {
    if (!this.enabled) return null;
    let prev = null;
    try { prev = await this.rt.store.lastRun(this.bootId); } catch (e) { log.warn('telemetry: could not read the previous run: %s', errMessage(e)); }
    let report = null;
    if (prev && prev.clean_exit !== true) {
      report = diagnose(prev, this.startedAt);
      const m = prev.mem || {};
      log.warn('previous process (%s) died unexpectedly: last heartbeat %ds before this start, memory %s of %s MB (peak %s MB), %s; suspected cause: %s',
        String(prev._id).slice(-6), report.silent_s, m.rss_mb ?? '?', m.limit_mb ?? '?', prev.peak_rss_mb ?? '?',
        prev.stage ? `last step "${prev.stage.name}" for ${prev.stage.sid || 'no session'}` : 'no step recorded', report.suspected);
      this.audit('unclean_exit', report);
    }
    this.audit('server_boot', {
      boot_id: this.bootId, node: process.version, pid: process.pid, mem: this.guard.snapshot(), commit: (env('RENDER_GIT_COMMIT') || '').slice(0, 8) || null,
      previous: prev ? { boot_id: prev._id, clean: prev.clean_exit === true } : null,
    });
    await this.flush();
    return report;
  }

  /** The process is leaving on purpose (SIGTERM from a deploy, SIGINT): say so, so the next boot does not report a crash. */
  async stop(reason = 'shutdown') {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (!this.enabled) return;
    try {
      await this.flushing;
      await this.rt.store.saveRun(this.bootId, { ...this.runDoc(), clean_exit: true, exit_reason: this.signal || reason, ended: now() });
    } catch (e) { log.warn('telemetry: could not mark the clean exit: %s', errMessage(e)); }
  }

  /** The process is about to exit because of an uncaught error: keep the reason (the exit is not clean). Waits briefly for the write. */
  async crash(reason, err) {
    this.exit = { reason, error: String(err && err.stack ? err.stack : err).slice(0, 600) };
    if (!this.enabled) return;
    await Promise.race([this.flush(), new Promise((r) => setTimeout(r, 1500))]);
  }

  /** What /health?deep=1 shows. */
  snapshot() {
    const d = this.runDoc();
    return { boot_id: this.bootId, uptime_s: round(now() - this.startedAt, 0), mem: d.mem, peak_rss_mb: d.peak_rss_mb, stage: d.stage, jobs: d.jobs, uploads_active: d.uploads_active, shed_total: d.shed_total, enabled: this.enabled };
  }

  // ------------------------------------------------------------------ request log
  /** Express middleware: one line for each request that changed something, took long, failed, or was cut off. */
  accessLog(ipOf = () => '') {
    const quiet = /^\/(health|media|admin\/media|favicon)/;
    return (req, res, next) => {
      if (!this.enabled || quiet.test(req.path) || /\/events$/.test(req.path)) return next();
      const t0 = process.hrtime.bigint();
      res.on('close', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        const aborted = !res.writableFinished;
        const writes = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
        if (!(writes || ms >= 1500 || res.statusCode >= 500 || aborted)) return;
        const route = req.route ? `${req.baseUrl || ''}${req.route.path}` : req.path.replace(/[0-9a-f]{32}/g, ':sid');
        const sid = short((req.sess && req.sess._id) || (req.params && req.params.sid));
        const level = res.statusCode >= 500 || aborted ? 'warn' : 'info';
        log[level]('request %s %s -> %s in %dms%s [%s] sid=%s ip=%s rss=%dMB', req.method, route, aborted ? 'ABORTED' : res.statusCode, Math.round(ms),
          req.get('content-length') ? ` (${Math.round(Number(req.get('content-length')) / 1024)} KB sent)` : '', req.id || '-', sid || '-', ipOf(req) || '-', Math.round(process.memoryUsage.rss() / 1048576));
      });
      next();
    };
  }
}

/** A guess at why a process did not end cleanly, from its last record. The memory rule: close to the limit, or heavy work
 *  running on more than 70% of it, is what an out-of-memory kill looks like from the inside (the last record is up to 2-10 s old,
 *  so the figure at the kill itself was usually higher than the last one seen). */
export function diagnose(prev, bootAt = now()) {
  const m = prev.mem || {};
  const limit = m.limit_mb || 0, rss = Math.max(m.rss_mb || 0, 0), peak = prev.peak_rss_mb || rss;
  const heavy = !!((prev.vision && (prev.vision.busy > 0 || prev.vision.queued > 0)) || (prev.stage && /^photo|^render|^final/.test(prev.stage.name || '')));
  let suspected = 'killed_or_crashed';
  if (prev.exit_reason) suspected = prev.exit_reason;
  else if (limit && (peak / limit >= 0.85 || (heavy && peak / limit >= 0.7))) suspected = 'out_of_memory';
  return {
    boot_id: prev._id, started: prev.started, last_beat: prev.last_beat, up_s: round((prev.last_beat || 0) - (prev.started || 0), 0), silent_s: Math.max(0, round(bootAt - (prev.last_beat || bootAt), 0)),
    suspected, mem: m, peak_rss_mb: peak, peak_stage: prev.peak_stage || null, stage: prev.stage || null, vision: prev.vision || null, jobs: prev.jobs || [], commit: prev.commit || null,
    ...(prev.error ? { error: prev.error } : {}),
  };
}
