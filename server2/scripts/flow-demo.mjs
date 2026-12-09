#!/usr/bin/env node
// Watch the flow trace without keys and without spending anything: the real server, one simulated visitor, and FAKE providers
// (BFL, WaveSpeed, Gemini, the Modal GPU reader) with failures switched on. Nothing leaves this machine.
//
//   npm run demo:flow                     BFL out of credits: every render falls back to WaveSpeed
//   npm run demo:flow -- every-step       BFL fails, WaveSpeed fails, Klein fails, Gemini draws it
//   npm run demo:flow -- busy             BFL keeps answering "too many requests": WaveSpeed takes over
//   npm run demo:flow -- no-wavespeed     the same as the default with no WaveSpeed key: the step is skipped
//   npm run demo:flow -- healthy          nothing fails
// The failure scenarios show a BFL-first chain (RENDER_CHAIN=bfl,wavespeed,klein,gemini); `healthy` runs the default order, WaveSpeed
// first. The times are the fakes' (shortened), not the real providers'.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from '../test/helpers/fake-providers.js';
import { startFakeWaveSpeed } from '../test/helpers/fake-wavespeed.js';
import { runSession } from './loadtest.mjs';

const BFL_FIRST = { RENDER_CHAIN: 'bfl,wavespeed,klein,gemini' };
const SCENARIOS = {
  'bfl-down': { about: 'BFL is out of credits (HTTP 402)', bfl: { bflCredits: false }, env: BFL_FIRST },
  'every-step': { about: 'BFL refuses, WaveSpeed fails, Klein refuses, Gemini draws', bfl: { bflRefuse: () => true }, ws: { failCode: 1403, failError: 'Task execution failed' }, env: BFL_FIRST },
  busy: { about: 'BFL allows no active task: every submit is HTTP 429', bfl: { bflLimit: 0 }, env: { ...BFL_FIRST, BFL_BUSY_FALLBACK_S: '3' } },
  'no-wavespeed': { about: 'BFL is out of credits and no WaveSpeed key is set', bfl: { bflCredits: false }, noWaveSpeed: true, env: BFL_FIRST },
  healthy: { about: 'every provider works (the default order: WaveSpeed first)', bfl: {} },
};

const name = process.argv[2] || 'bfl-down';
const scenario = SCENARIOS[name];
if (!scenario) {
  console.error(`unknown scenario "${name}". One of: ${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const photo = fs.readFileSync(path.join(here, '..', 'test', 'fixtures', 'facade4_14m.jpg'));

const fake = await startFakeProviders({ timeScale: 0.1, latency: { gpu: { cold: 80, warm: 20 } }, ...scenario.bfl });
const ws = await startFakeWaveSpeed({ latencyS: 1.5, ...(scenario.ws || {}) });
// Only fakes: whatever the shell or server/.env holds is removed or replaced (this script does not load .env).
for (const k of ['MONGO_URI', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON',
  'RENDER_CHAIN', 'BFL_FINAL_PATH', 'BFL_REEL_PATH', 'BFL_REEL_FALLBACK_PATH', 'WAVESPEED_MODEL', 'KLEIN_FALLBACK', 'REEL_KLEIN_FALLBACK']) delete process.env[k];
Object.assign(process.env, fake.env(), scenario.noWaveSpeed ? {} : ws.env(), {
  SIGNING_KEY: 'flow-demo-signing-key-0123456789ab', ADMIN_TOKEN: 'flow-demo-admin-token-0123456789', RATE_LIMIT: '0', SESSION_MAX_USD: '0',
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-flow-demo-')), FLOW_LOG: '1', LOG_LEVEL: process.env.LOG_LEVEL || 'CRITICAL',
}, scenario.env || {});

console.log(`Flow demo "${name}": ${scenario.about}. Fake providers only, nothing is paid for or sent anywhere.\n`);
const { start } = await import('../src/server.js');
const app = await start({ port: 0, settings: false, background: false });
const clock = () => performance.now() / 1000;
const T0 = clock();
const rec = await runSession(0, { base: `http://127.0.0.1:${app.port}`, T0, startAt: 0, photo, args: { thinkS: 3, more: false }, deadline: T0 + 180 });
await app.rt.renders.onIdle();
console.log(`\nVisitor finished: ${rec.counts?.ideas_ready ?? 0}/4 ideas, ${rec.complete ? 'all designs delivered' : `not complete (${rec.notes.join('; ') || 'see the lines above'})`}.`);
await app.close();
await ws.close();
await fake.close();
process.exit(0);
