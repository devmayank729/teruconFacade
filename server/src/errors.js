// Errors shared by the provider adapters, the render broker and the pipeline.
// They live here so that providers/bfl.js, providers/gemini.js and broker.js can all use them without importing each other.

/** A render that ended for a reason the pipeline reacts to (a code such as bfl_rejected, geometry_drift, gemini_empty). */
export class RenderError extends Error {
  constructor(code, text = '') {
    super(`${code}: ${text}`);
    this.code = code;
    this.text = text;
  }
}

/** The submit may still occupy a BFL slot. A lost acknowledgement can leave no polling handle. */
export class BflTaskOutstanding extends RenderError {
  constructor(code, text, isFinished = null) {
    super(code, text);
    this.isFinished = isFinished;
  }
}

/** Thrown by a provider adapter, in `busyMode: 'throw'`, when the provider answered "too many requests". The broker puts
 *  the job back in line instead of failing it. Never a failed attempt. */
export class LaneBusy extends Error {
  constructor(retryAfterS = 1) {
    super('lane busy');
    this.retryAfterS = Number.isFinite(retryAfterS) && retryAfterS > 0 ? retryAfterS : 0;
  }
}

/** The broker did not run the job and the provider was not called. `code`:
 *    session_budget  this session already used up SESSION_MAX_USD
 *    lane_timeout    the job waited longer than BROKER_MAX_WAIT_S for a slot
 *    lane_busy       the provider kept answering "too many requests" past the job's patience and another provider can take it
 *    broker_closed   the server is shutting down
 *  A RenderError, so every `catch` that records `e.code` as the outcome of a call handles it without changes. */
export class BrokerReject extends RenderError {}

/** The plan or the photo changed while the job waited: the job was dropped and the provider was not called. */
export class StaleJob extends Error {
  constructor() {
    super('stale');
    this.stale = true;
  }
}

/** "no provider" outcomes: the render must not move on to another model, because that model would be the same lane or a
 *  different look chosen only because we were busy. The idea is parked, or the labelled layout draft is shown. */
export const isNoProvider = (e) => e instanceof BrokerReject;

/** An error the HTTP layer turns into a JSON answer: a status, a code the page can recognise and a sentence a visitor can read.
 *  `retryAfterS` (503s) becomes a Retry-After header. Defined here so modules below the HTTP layer can throw it. */
export class ApiError extends Error {
  constructor(status, code, text, retryAfterS = 0) {
    super(text);
    this.status = status;
    this.code = code;
    this.text = text;
    if (retryAfterS > 0) this.retryAfterS = retryAfterS;
  }
}
