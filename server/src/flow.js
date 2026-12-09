// The flow trace: what one job is doing right now, one line per step, so a person watching the terminal can follow a photo
// from the upload to the finished design and see exactly where it fell back to another provider and why.
//
//   18:04:05.120 │ final a1b2c3d4 modern  │ ▶ BFL FLUX 3.1 quality │ sending the photo + 2 product samples for "Modern design"
//   18:04:05.980 │ final a1b2c3d4 modern  │ ✗ BFL FLUX 3.1 quality │ bfl_credits_empty: BFL credits are empty (HTTP 402)
//   18:04:05.981 │ final a1b2c3d4 modern  │ ↪ WaveSpeed …          │ falling back to WaveSpeed: BFL did not draw it (bfl_credits_empty)
//   18:04:17.220 │ final a1b2c3d4 modern  │ ✔ WaveSpeed …          │ image received in 11.2 s (2448x1632, 1.9 MB)
//   18:04:17.900 │ final a1b2c3d4 modern  │ ■ result               │ BFL … ✗ bfl_credits_empty → WaveSpeed … ✔ | shown (13.1 s)
//
// Every line carries the job's tag (session, design or idea), because four designs and four ideas render at the same time and
// lines without it would interleave into nonsense. Lines go through `log.flow`, so a test's log sink sees them; ANSI colour is
// used only when the default sink is a terminal (never in a PM2 log file). `FLOW_LOG=0` turns the trace off. The trace never
// carries a key, a token or an image: text is redacted and cut before it is printed.
import { envOn } from './config.js';
import { log, redact } from './log.js';
import { now } from './util.js';

export const ICON = Object.freeze({ send: '▶', wait: '⏳', ok: '✔', fail: '✗', skip: '⊘', fallback: '↪', info: '•', end: '■', start: '┏' });
const COLOUR = { send: '36', wait: '33', ok: '32', fail: '31', skip: '90', fallback: '33', info: '37', end: '1;37', start: '1;36' };
const WHO_W = 26; // "WaveSpeed FLUX 3.1 quality"
const TAG_W = 33; // "idea a1b2c3d4 contemporary 0f3a2c"

/** Text that is about to be printed: credentials removed, long base64 runs and URLs' query strings dropped, one line, cut. */
export function clean(text, max = 180) {
  let s = redact(text)
    .replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[image data]')
    .replace(/[A-Za-z0-9+/=]{100,}/g, '[data]')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > max) s = s.slice(0, max - 1) + '…';
  return s;
}

export const flowEnabled = () => envOn('FLOW_LOG');

function emit(tag, kind, who, text) {
  if (!flowEnabled()) return;
  const tagCol = String(tag || '').padEnd(TAG_W);
  const whoCol = String(who || '').padEnd(WHO_W);
  const msg = clean(text, 400);
  const plain = `${tagCol} │ ${ICON[kind]} ${whoCol} │ ${msg}`;
  const ansi = `\x1b[90m${tagCol}\x1b[0m │ \x1b[${COLOUR[kind]}m${ICON[kind]} ${whoCol}\x1b[0m │ ${msg}`;
  log.flow(plain, ansi);
}

/** A line that belongs to no render job (the Modal warm-up, a server-wide event). */
export const flowLine = (tag, kind, who, text) => emit(tag, kind, who, text);

const secs = (s) => `${s.toFixed(1)} s`;

/** The trace of one job (one design, one idea, one HD download, one photo read). `tag` is what every line starts with. */
export class Trace {
  constructor(tag) {
    this.tag = tag;
    this.t0 = now();
    this.path = []; // [{ who, kind: 'ok' | 'fail' | 'skip', note }] in the order tried, for the closing line
  }

  start(text) { emit(this.tag, 'start', 'job', text); return this; }
  info(who, text) { emit(this.tag, 'info', who, text); return this; }
  send(who, text) { emit(this.tag, 'send', who, text); return this; }
  wait(who, text) { emit(this.tag, 'wait', who, text); return this; }
  ok(who, text) { this.path.push({ who, kind: 'ok' }); emit(this.tag, 'ok', who, text); return this; }
  fail(who, code, text) { this.path.push({ who, kind: 'fail', note: code }); emit(this.tag, 'fail', who, text || code); return this; }
  skip(who, why) { this.path.push({ who, kind: 'skip', note: why }); emit(this.tag, 'skip', who, `skipped: ${why}`); return this; }
  fallback(to, why) { emit(this.tag, 'fallback', to, `falling back to ${to}${why ? `: ${why}` : ''}`); return this; }

  /** One closing line: the road the job took, and how long it took. */
  end(text = '') {
    if (!flowEnabled()) return this;
    const road = this.path.map((p) => (p.kind === 'ok' ? `${p.who} ✔` : p.kind === 'fail' ? `${p.who} ✗ ${p.note}` : `${p.who} ⊘ ${p.note}`)).join('  →  ');
    emit(this.tag, 'end', 'result', `${road || 'no provider was tried'}${text ? `  |  ${text}` : ''}  (${secs(now() - this.t0)})`);
    return this;
  }
}

/** A trace that prints nothing (callers that were given none). */
export const NO_TRACE = Object.freeze(new Proxy({}, { get: (_, k) => (k === 'path' ? [] : () => NO_TRACE) }));
