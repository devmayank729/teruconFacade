// The BFL counters (v3 plan, Phase 0): what the account saw, shown read-only in /health?deep=1 for the admin.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
let fake, app, base;

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.02, bflLimit: 1 });
  Object.assign(process.env, {
    ...fake.env(), SIGNING_KEY: 'stats-signing-key-0123456789abcdef', ADMIN_TOKEN: 'stats-admin-token-0123456789',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-bflstats-')), TERUCON_VISION_THREADS: '1', RATE_LIMIT: '0',
  });
  delete process.env.MONGO_URI; delete process.env.PERCEPTION_URL;
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app.close(); await fake.close(); });

const occupy = () => fetch(`${fake.base}/v1/flux-3-image`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x', images: [photo.toString('base64')], resolution: '1k' }) });

test('a busy answer then success: submissions, 429s, accepted time and the queued/render split are counted', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  const bfl = new BFL();
  assert.equal(bfl.snapshot().submissions, 0);
  assert.equal(bfl.snapshot().rate_429, null);
  assert.equal((await occupy()).status, 200, 'the one account slot is taken');
  const out = await bfl.generate('/v1/flux-3-image', 'Image 1 is a photograph', [photo], '1k', 'auto', 60, 'stats test');
  assert.ok(out.length > 1000);
  const s = bfl.snapshot();
  assert.equal(s.http429, 1);
  assert.ok(s.submissions >= 2 && s.accepted === 1 && s.ok === 1);
  assert.equal(s.rate_429, Math.round((s.http429 / s.submissions) * 100) / 100);
  assert.equal(s.by_path['/v1/flux-3-image'].http429, 1);
  assert.equal(s.by_path['/v1/flux-3-image'].ok, 1);
  assert.equal(s.accepted_s.n, 1);
  assert.ok(s.accepted_s.avg >= 1, `the busy wait counts toward "accepted in": ${s.accepted_s.avg}`);
  assert.equal(s.queued_s.n + s.unsplit_s.n, 1, 'one task, booked once');
  assert.equal(s.download_s.n, 1);
  assert.deepEqual(s.failed, {});
});

test('giving up on a busy account counts as bfl_busy; other failures are counted by code', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  const prev = process.env.BFL_BUSY_WAIT_S;
  process.env.BFL_BUSY_WAIT_S = '1';
  try {
    const bfl = new BFL();
    assert.equal((await occupy()).status, 200);
    await assert.rejects(() => bfl.generate('/v1/flux-3-image', 'p', [photo], '1k', 'auto', 60), (e) => e.code === 'bfl_busy');
    const s = bfl.snapshot();
    assert.equal(s.busy_giveups, 1);
    assert.equal(s.failed.bfl_busy, 1);
    assert.equal(s.ok, 0);
    assert.equal(s.accepted, 0);
    await new Promise((r) => setTimeout(r, 400)); // the occupying task finishes
    const missing = new BFL();
    missing.base = 'http://127.0.0.1:1'; // nothing listens there
    await assert.rejects(() => missing.generate('/v1/flux-3-image', 'p', [photo], '1k', 'auto', 5), (e) => e.code === 'bfl_unreachable');
    assert.equal(missing.snapshot().failed.bfl_unreachable, 1);
    assert.ok(missing.snapshot().net_errors >= 1);
  } finally { if (prev === undefined) delete process.env.BFL_BUSY_WAIT_S; else process.env.BFL_BUSY_WAIT_S = prev; }
});

test('/health?deep=1 shows the counters to the admin only, with or without a GPU endpoint configured', async () => {
  const anon = await (await fetch(`${base}/health?deep=1`)).json();
  assert.equal(anon.bfl_stats, undefined);
  const admin = await (await fetch(`${base}/health?deep=1`, { headers: { authorization: 'Bearer ' + process.env.ADMIN_TOKEN } })).json();
  assert.equal(typeof admin.bfl_stats.submissions, 'number');
  assert.equal(admin.bfl_stats.rate_429, null);
  const plain = await (await fetch(`${base}/health`, { headers: { authorization: 'Bearer ' + process.env.ADMIN_TOKEN } })).json();
  assert.equal(plain.bfl_stats, undefined, 'only the deep view carries them');
});
