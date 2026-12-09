// Logger with the same line shape as the Python backend ("2026-11-29 18:38:03,460 INFO terucon: ..."), so the
// grep patterns in the README and docs/architecture.md keep working.
import { format } from 'node:util';

const LEVELS = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40, CRITICAL: 50 }; // CRITICAL: only the flow trace is printed
let sink = (line) => process.stderr.write(line + '\n');
let defaultSink = true;

export function setLogSink(fn) { sink = fn; defaultSink = false; }

/** ANSI colour only when the lines go to a terminal (never into a PM2 or file log), unless FLOW_COLOR says otherwise. NO_COLOR wins. */
function colourOn() {
  if (process.env.NO_COLOR) return false;
  if (process.env.FLOW_COLOR === '1') return true;
  if (process.env.FLOW_COLOR === '0') return false;
  return !!process.stderr.isTTY;
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())},${p(d.getMilliseconds(), 3)}`;
}

function emit(level, args) {
  const min = LEVELS[(process.env.LOG_LEVEL || 'INFO').toUpperCase()] ?? 20;
  if (LEVELS[level] < min) return;
  sink(`${stamp()} ${level} terucon: ${format(...args)}`);
}

function stampShort() { return stamp().slice(11); } // HH:MM:SS,mmm

export const log = {
  /** One line of the flow trace (src/flow.js): a time, then `plain` (or `ansi` on a colour terminal). A custom sink (a test's) always
   *  gets the plain text. The caller checks FLOW_LOG. */
  flow: (plain, ansi = plain) => sink(`${stampShort().replace(',', '.')} │ ${defaultSink && colourOn() ? ansi : plain}`),
  debug: (...a) => emit('DEBUG', a),
  info: (...a) => emit('INFO', a),
  warn: (...a) => emit('WARNING', a),
  error: (...a) => emit('ERROR', a),
};

/** Strip anything that looks like a credential from text that is about to be logged or returned. */
export function redact(text) {
  return String(text ?? '')
    .replace(/(key|token|secret|authorization)(["'\s:=]+)[A-Za-z0-9_\-\.]{12,}/gi, '$1$2[redacted]')
    .replace(/(x-key|Bearer)\s+[A-Za-z0-9_\-\.]{12,}/gi, '$1 [redacted]');
}
