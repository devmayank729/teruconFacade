// POST /warm: the page calls it when it opens, so the Modal GPU reader boots before the visitor picks a door. Fake GPU endpoint only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _resetWarm } from '../src/pipeline/analyze.js';
import { startFakeProviders } from './helpers/fake-providers.js';

let fake, app, base;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const warm = () => fetch(`${base}/warm`, { method: 'POST' });
const pings = () => fake.stats.gpu.warmPings;

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.01 });
  Object.assign(process.env, fake.env(), {
    SIGNING_KEY: 'warm-signing-key-0123456789abcdef', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-warm-')),
    TERUCON_VISION_THREADS: '0', RATE_LIMIT: '0',
  });
  delete process.env.MONGO_URI;
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false }); // settings: false = server/.env is not read
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app.close(); await fake.close(); });

test('POST /warm answers 204 at once, without a session, and pings the GPU once a minute at most', async () => {
  _resetWarm();
  const before = pings();
  const r = await warm();
  assert.equal(r.status, 204);
  assert.equal(await r.text(), '');
  for (let i = 0; i < 100 && pings() === before; i++) await sleep(20);
  assert.equal(pings(), before + 1, 'the GPU endpoint was pinged');
  assert.equal((await warm()).status, 204);
  await sleep(200);
  assert.equal(pings(), before + 1, 'a second visitor within the minute does not ping again');
});

test('only POST wakes the GPU, and nothing is sent without PERCEPTION_URL', async () => {
  _resetWarm();
  const before = pings();
  assert.equal((await fetch(`${base}/warm`)).status, 404, 'a crawler following the address does nothing');
  const url = process.env.PERCEPTION_URL;
  delete process.env.PERCEPTION_URL;
  try {
    assert.equal((await warm()).status, 204);
    await sleep(200);
  } finally { process.env.PERCEPTION_URL = url; }
  assert.equal(pings(), before);
});
