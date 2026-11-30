// Rate limits count clients by address. Behind a proxy that only works with TRUST_PROXY; without it the server must say so.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setLogSink } from '../src/log.js';

async function boot(extra) {
  const keep = { ...process.env };
  Object.assign(process.env, {
    SIGNING_KEY: 'rl-signing-key-0123456789abcdef', ADMIN_TOKEN: 'rl-admin-token-0123456789', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-rl-')),
    TERUCON_VISION_THREADS: '0', RATE_LIMIT: '1', RATE_LIMIT_SESSIONS: '3', ...extra,
  });
  if (!('TRUST_PROXY' in extra)) delete process.env.TRUST_PROXY;
  const { start } = await import('../src/server.js');
  const app = await start({ port: 0, settings: false, background: false });
  return { app, url: `http://127.0.0.1:${app.port}`, restore: () => { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); } };
}
const mk = (url, xff) => fetch(url + '/sessions', { method: 'POST', headers: { 'content-type': 'application/json', ...(xff ? { 'x-forwarded-for': xff } : {}) }, body: '{"door":"D1"}' });

test('TRUST_PROXY=1: each real client (X-Forwarded-For) has its own allowance, and the limit answers 429 JSON', async () => {
  const { app, url, restore } = await boot({ TRUST_PROXY: '1' });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await mk(url, '203.0.113.7')).status, 201);
    const blocked = await mk(url, '203.0.113.7');
    assert.equal(blocked.status, 429);
    assert.deepEqual(Object.keys(await blocked.json()).sort(), ['code', 'text']);
    assert.equal((await mk(url, '198.51.100.9')).status, 201, 'a different customer behind the same proxy is not affected');
  } finally { await app.close(); restore(); }
});

test('no TRUST_PROXY behind a proxy: the whole site shares one allowance, and the server warns once', async () => {
  const lines = [];
  setLogSink((l) => lines.push(l));
  const { app, url, restore } = await boot({});
  try {
    for (let i = 0; i < 3; i++) assert.equal((await mk(url, `192.0.2.${i + 1}`)).status, 201);
    assert.equal((await mk(url, '192.0.2.99')).status, 429, 'a new address is still counted as the proxy');
    await mk(url, '192.0.2.50');
    const warns = lines.filter((l) => /TRUST_PROXY is not set/.test(l));
    assert.equal(warns.length, 1, 'warned exactly once');
  } finally { setLogSink((l) => process.stderr.write(l + '\n')); await app.close(); restore(); }
});

test('RATE_LIMIT=0 switches the limits off', async () => {
  const { app, url, restore } = await boot({ RATE_LIMIT: '0' });
  try { for (let i = 0; i < 8; i++) assert.equal((await mk(url)).status, 201); } finally { await app.close(); restore(); }
});
