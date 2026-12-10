// Process bootstrap: settings, runtime, HTTP server, background chores and a graceful shutdown.
import http from 'node:http';
import path from 'node:path';
import { createApp } from './app.js';
import { env, envNum, loadEnvFile, placeholderSettings } from './config.js';
import { log } from './log.js';
import { recoverInterrupted, registerJobs } from './pipeline/index.js';
import { Runtime, SERVER_DIR, dataDir } from './runtime.js';
import { siteEnabled } from './site.js';
import { errMessage } from './util.js';

/** Refuse to start with example placeholders, or (in production) without the secrets that keep sessions safe. */
export function checkSettings() {
  const problems = [];
  const bad = placeholderSettings();
  if (bad.length) problems.push(`These settings still hold the example placeholder: ${bad.join(', ')}. Fill them in or delete them.`);
  const production = process.env.NODE_ENV === 'production' || !!env('MONGO_URI');
  if (production && !env('SIGNING_KEY')) {
    problems.push('SIGNING_KEY is not set. Without it anyone could forge a session token. Generate one with: openssl rand -hex 32');
  }
  if (production && env('SIGNING_KEY') && env('SIGNING_KEY').length < 16) problems.push('SIGNING_KEY is too short (use at least 32 random characters).');
  if (!env('ADMIN_TOKEN')) log.warn('ADMIN_TOKEN is not set: the admin endpoints (/admin/*, detailed /health) are switched off');
  else if (env('ADMIN_TOKEN').length < 16) problems.push('ADMIN_TOKEN is too short (use at least 32 random characters).');
  return problems;
}

/** Start the API. `settings: false` skips .env loading and the production checks (tests). */
export async function start({ host = '127.0.0.1', port = 8000, envFile = path.join(SERVER_DIR, '.env'), settings = true, runtime = null, background = true } = {}) {
  if (settings) {
    const n = loadEnvFile(envFile);
    log.info('loaded %d settings from %s', n, n ? envFile : 'the environment only');
    const problems = checkSettings();
    if (problems.length) { for (const p of problems) console.error(p); const e = new Error('invalid settings'); e.problems = problems; throw e; }
  }
  const rt = registerJobs(runtime || new Runtime());
  if (envNum('TERUCON_INSTANCES', 1) > 1) {
    log.error('TERUCON_INSTANCES=%d: the render limit is per process: run one API process, or move the lane counters to Redis. '
      + 'Until then each process lets %d BFL calls through at once, so %d processes can exceed BFL\'s 24-task account limit.',
    envNum('TERUCON_INSTANCES', 1), envNum('BFL_MAX_CONCURRENT', 22), envNum('TERUCON_INSTANCES', 1));
  }
  await rt.init();
  const app = createApp(rt);
  const server = http.createServer(app);
  server.requestTimeout = 10 * 60_000; // a 15 MB photo over a slow mobile link
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 65_000;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (e) {
    await rt.close().catch(() => {});
    if (e.code === 'EADDRINUSE') {
      const msg = `Port ${port} is already in use: another server is running there (a second "npm start", or the old `
        + `Python "terucon_backend.py serve"). Run only one: stop the other one (see: lsof -nP -iTCP:${port} -sTCP:LISTEN), `
        + `or start this one on another port with --port.`;
      console.error(msg);
      const err = new Error(msg); err.problems = [msg]; throw err;
    }
    throw e;
  }
  const addr = server.address();
  log.info('Terucon Facade Studio API listening on http://%s:%d (store: %s, media: %s, vision threads: %d)', host, addr.port, rt.storeKind, dataDir(), rt.vision.size);
  if (siteEnabled()) {
    const shown = ['127.0.0.1', '0.0.0.0', '::', '::1', 'localhost'].includes(host) ? 'localhost' : host.includes(':') ? `[${host}]` : host;
    log.info('open http://%s:%d in your browser (the page and the API share this one address)', shown, addr.port);
  }
  if (background) {
    await rt.telemetry.boot(); // finds out whether the last process died on its own, and says what it was doing (before recovery marks its work)
    await recoverInterrupted(rt);
    rt.telemetry.start(); // the heartbeat
  }
  const timers = [];
  if (background) {
    const days = envNum('MEDIA_RETENTION_DAYS', envNum('SESSION_TTL_DAYS', 30));
    const sweep = () => rt.media.sweep(days).catch((e) => log.warn('media sweep failed: %s', errMessage(e)));
    timers.push(setTimeout(sweep, 60_000), setInterval(sweep, 6 * 3600_000));
    timers.forEach((t) => t.unref());
  }
  let closing = null;
  const close = () => closing || (closing = (async () => {
    timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    server.close();
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 2000).unref(); // SSE streams: the browsers reconnect
    await rt.close();
  })());
  return { server, rt, app, port: addr.port, close };
}

/** `serve`: run until a signal arrives. */
export async function serve(opts) {
  let handle;
  try { handle = await start(opts); } catch (e) {
    if (!e.problems) console.error('could not start:', errMessage(e));
    return 1;
  }
  const stop = (sig) => {
    log.info('%s received: shutting down', sig);
    handle.rt.telemetry.signal = sig;
    const t = setTimeout(() => process.exit(1), 15_000).unref();
    handle.close().then(() => { clearTimeout(t); process.exit(0); });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', (e) => log.error('unhandled rejection: %s', e && e.stack ? e.stack : e));
  process.on('uncaughtException', (e) => {
    log.error('uncaught exception: %s', e && e.stack ? e.stack : e);
    // keep the reason in the run record (not a clean exit), waiting a moment for the write, then leave as before
    handle.rt.telemetry.crash('uncaught_exception', e).finally(() => process.exit(1));
  });
  return new Promise(() => {}); // runs until a signal
}
