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
}
