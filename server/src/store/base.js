import { EventEmitter } from 'node:events';

/** Interface shared by MemoryStore and MongoStore. Every method is async. `bus` emits the session id whenever an event
 *  is appended, so the SSE stream can wake at once; polling stays as the safety net. */
export class Store {
  constructor() {
    this.bus = new EventEmitter();
    this.bus.setMaxListeners(0);
    this.kind = 'unknown';
  }

  /** `client_rev` as a safe non-negative integer: a client sending "abc", a list or 1e99 must not become a 500. */
  static rev(brief) {
    const n = Number(brief && brief.client_rev);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), Number.MAX_SAFE_INTEGER) : 0;
  }

  async init() {}
  async close() {}
  async ping() { return true; }

  // createSession(door) -> doc          getSession(sid) -> doc | null     set(sid, {dotted.path: value})
  // claim(sid, path) -> bool            addEvent(sid, name, data) -> seq  eventsAfter(sid, after, limit)
  // saveBrief(sid, brief) -> version | null (stale)                       latestBrief(sid)
  // addQuote(sid, body) -> id           listQuotes(limit)                 getCatalogue()   putCatalogue(cat)
  //
  // The generation log (admin panel): addGeneration(doc)   updateGeneration(id, set)   getGeneration(id)
  //   markGeneration(media_key, field, ts) -> bool  sets `field` (delivered_at / viewed_at) on the newest record of that image
  //     that does not have it yet; later calls change nothing (the first delivery and the first view are what count)
  //   listGenerations({sid, sids, kind, status, since, until, before, limit, slim}) -> newest first (by started_at)
  //   interruptGenerations(before, ts) -> n   records still "running" that started before `before`: the process that ran them is gone
  //   (listGenerations also takes `fields`: only those keys come back, for the overview's totals)
  //   listSessions({before, since, limit}) -> newest first      countSessions(since) -> n      quotesForSessions(sids) -> quote rows
  //
  // The black box (src/telemetry.js): addActivity(doc)  listActivity({sid, kind, since, before, limit}) -> newest first
  //   saveRun(bootId, doc)  one record per process, rewritten by its heartbeat      lastRun(excludeBootId) -> the newest other run | null
  //   listRuns(limit) -> newest first (the admin's "server restarts" card)
}

/** The filter of listGenerations as a MongoDB query. MemoryStore matches the same fields with genMatches. */
export function genQuery(f = {}) {
  const q = {};
  if (f.sid) q.sid = f.sid;
  else if (Array.isArray(f.sids)) q.sid = { $in: f.sids };
  if (f.kind) q.kind = f.kind;
  if (f.status) q.status = Array.isArray(f.status) ? { $in: f.status } : f.status;
  const t = {};
  if (f.since != null) t.$gte = Number(f.since);
  const hi = [f.until, f.before].filter((x) => x != null).map(Number);
  if (hi.length) t.$lt = Math.min(...hi);
  if (Object.keys(t).length) q.started_at = t;
  return q;
}

export function genMatches(g, f = {}) {
  if (f.sid && g.sid !== f.sid) return false;
  if (!f.sid && Array.isArray(f.sids) && !f.sids.includes(g.sid)) return false;
  if (f.kind && g.kind !== f.kind) return false;
  if (f.status && !(Array.isArray(f.status) ? f.status : [f.status]).includes(g.status)) return false;
  if (f.since != null && !(g.started_at >= Number(f.since))) return false;
  const hi = [f.until, f.before].filter((x) => x != null).map(Number);
  if (hi.length && !(g.started_at < Math.min(...hi))) return false;
  return true;
}
