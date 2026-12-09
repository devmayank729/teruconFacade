// The server also serves the page, so page and API share one address. Only the page's own files may be reachable:
// the same folder holds backend/ (the Modal deploy, its .env, stored media) and server/ (this code, its .env).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { injectApiBase } from '../src/site.js';

async function boot(extra = {}) {
  const keep = { ...process.env };
  Object.assign(process.env, {
    SIGNING_KEY: 'site-signing-key-0123456789abcdef', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-site-')),
    TERUCON_VISION_THREADS: '0', RATE_LIMIT: '0', ...extra,
  });
  const { start } = await import('../src/server.js');
  const app = await start({ port: 0, settings: false, background: false });
  return { app, url: `http://127.0.0.1:${app.port}`, restore: () => { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); } };
}

/** GET with the path sent exactly as written (fetch would normalise "%2e%2e" and "/../"). */
const raw = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
  }).on('error', reject);
});

test('injectApiBase points the page at its own address, and adds the tag if the page has none', () => {
  assert.match(injectApiBase('<head>\n<meta name="terucon-api-base" content="">\n</head>'), /<meta name="terucon-api-base" content="same-origin">/);
  assert.match(injectApiBase('<head><meta name="terucon-api-base" content="https://elsewhere.example"></head>'), /content="same-origin"/);
  assert.match(injectApiBase('<html><head><title>x</title></head></html>'), /<head>\n<meta name="terucon-api-base" content="same-origin">/);
});

test('GET / serves the page wired to this server, without the API CSP; its scripts and images load', async () => {
  const { app, url, restore } = await boot();
  try {
    for (const p of ['/', '/index.html']) {
      const r = await fetch(url + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), /^text\/html/);
      assert.equal(r.headers.get('content-security-policy'), null, 'the API CSP would block React from unpkg and support.js');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      const html = await r.text();
      assert.match(html, /<meta name="terucon-api-base" content="same-origin">/);
      assert.doesNotMatch(html, /<meta name="terucon-api-base" content="">/);
    }
    for (const [p, type] of [['/support.js', /javascript/], ['/three.module.js', /javascript/], ['/facade3d-v4.js?v=4b', /javascript/], ['/studio-images.json', /json/]]) {
      const r = await fetch(url + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), type, p);
      await r.arrayBuffer();
    }
    const img = fs.readdirSync(path.resolve('site', 'img', 'studio')).find((n) => n.endsWith('.jpg'));
    const r = await fetch(`${url}/img/studio/${img}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/jpeg');
    await r.arrayBuffer();
    // the API keeps its own headers
    const h = await fetch(url + '/health');
    assert.ok(h.headers.get('content-security-policy'), 'API responses keep their CSP');
    assert.deepEqual(await h.json(), { ok: true, store: 'memory' });
  } finally { await app.close(); restore(); }
});

test('nothing outside the page allowlist is reachable: .env files, the Python backend, server code, stored media', async () => {
  const { app, restore } = await boot();
  try {
    const paths = [
      '/.env', '/server/.env', '/backend/.env', '/backend/terucon_backend.py', '/backend/deploy.sh', '/server/src/app.js',
      '/server/package.json', '/src/app.js', '/package.json', '/IMAGE-PROMPTS.md', '/docs/INTEGRATION.md', '/.git/config',
      '/img/.DS_Store', '/.DS_Store', '/img/../backend/.env', '/img/%2e%2e/backend/.env', '/img/..%2fbackend%2f.env',
      '/img/studio/../../server/.env', '/img/%2e%2e/%2e%2e/server/.env', '/backend/terucon_data/media/x.jpg', '/server/terucon_data/media/x.jpg',
      '/img/studio', '/img/', '/support.js/..%2f..%2fserver%2f.env', '/index.html/../server/.env',
    ];
    for (const p of paths) {
      const r = await raw(app.port, p);
      assert.ok([400, 403, 404].includes(r.status), `${p} answered ${r.status}`);
      assert.doesNotMatch(r.body, /SIGNING_KEY|MONGO_URI|BFL_API_KEY|PRIVATE KEY|import express/, p);
    }
  } finally { await app.close(); restore(); }
});

test('SERVE_SITE=0 leaves only the API (the page is hosted elsewhere)', async () => {
  const { app, url, restore } = await boot({ SERVE_SITE: '0' });
  try {
    const r = await fetch(url + '/');
    assert.equal(r.status, 404);
    assert.equal((await r.json()).code, 'not_found');
    assert.equal((await fetch(url + '/support.js')).status, 404);
  } finally { await app.close(); restore(); }
});

test('a second server on a port that is taken stops with a plain message instead of a stack trace', async () => {
  const { app, restore } = await boot();
  try {
    const { start } = await import('../src/server.js');
    await assert.rejects(start({ port: app.port, settings: false, background: false }), (e) => e.problems && /already in use/.test(e.message));
  } finally { await app.close(); restore(); }
});
