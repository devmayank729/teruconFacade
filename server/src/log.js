// Logger with the same line shape as the Python backend ("2026-11-29 18:38:03,460 INFO terucon: ..."), so the
// grep patterns in the README and docs/architecture.md keep working.
import { format } from 'node:util';

const LEVELS = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };
let sink = (line) => process.stderr.write(line + '\n');

export function setLogSink(fn) { sink = fn; }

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

export const log = {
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
