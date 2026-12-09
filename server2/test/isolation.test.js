// server2 must never write where the original backend writes, and must not run code from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, isolationProblems } from '../src/isolation.js';
import { SERVER_DIR, dataDir } from '../src/runtime.js';
import { siteDir } from '../src/site.js';
import { start } from '../src/server.js';

const REPO = path.resolve(SERVER_DIR, '..');
const KEYS = ['DATA_DIR', 'SITE_DIR', 'MONGO_URI', 'MONGO_DB', 'CRM_WEBHOOK_URL'];

function withEnv(values, fn) {
  const keep = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
  const restore = () => { for (const k of KEYS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
  try { return fn(); } finally { restore(); }
}
const problems = (values, port = DEFAULT_PORT) => withEnv(values, () => isolationProblems({ port }));

test('with no settings server2 uses its own port, data folder and page copy', () => {
  assert.notEqual(DEFAULT_PORT, 8000);
  withEnv({}, () => {
    assert.deepEqual(isolationProblems({ port: DEFAULT_PORT }), []);
    assert.equal(dataDir(), path.join(SERVER_DIR, 'terucon_data'));
    assert.equal(siteDir(), path.join(SERVER_DIR, 'site'));
  });
  assert.ok(fs.existsSync(path.join(SERVER_DIR, 'site', 'index.html')));
});

test('a setting that points at the original backend, its database or the real CRM is refused', () => {
  assert.equal(problems({}, 8000).length, 1);
  for (const dir of [path.join(REPO, 'server', 'terucon_data'), '../server/terucon_data', path.join(REPO, 'backend', 'terucon_data'), REPO]) {
    assert.equal(problems({ DATA_DIR: dir }).length, 1, `DATA_DIR=${dir}`);
  }
  assert.equal(problems({ SITE_DIR: REPO }).length, 1);
  assert.equal(problems({ MONGO_URI: 'mongodb://db.invalid:27017' }).length, 1);
  assert.equal(problems({ MONGO_URI: 'mongodb://db.invalid:27017', MONGO_DB: 'terucon' }).length, 1);
  assert.deepEqual(problems({ MONGO_URI: 'mongodb://db.invalid:27017', MONGO_DB: 'terucon_server2' }), []);
  assert.equal(problems({ CRM_WEBHOOK_URL: 'https://crm.example.com/hook' }).length, 1);
  assert.deepEqual(problems({ CRM_WEBHOOK_URL: 'http://127.0.0.1:9/crm' }), []);
});

test('a link that leads to the original backend is followed and refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-iso-'));
  const link = path.join(dir, 'data');
  fs.symlinkSync(path.join(REPO, 'server'), link);
  try {
    assert.equal(problems({ DATA_DIR: path.join(link, 'terucon_data') }).length, 1);
  } finally {
    fs.unlinkSync(link); // the link only: never a recursive delete near it
    fs.rmdirSync(dir);
  }
});

test('start() refuses before anything is created', async () => {
  await assert.rejects(start({ port: 8000, settings: false, background: false }), (e) => e.problems?.some((p) => /belongs to the original/.test(p)));
});

test('no module of server2 is imported from outside server2', () => {
  const files = [];
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory()) walk(path.join(dir, d.name));
      else if (/\.(js|mjs)$/.test(d.name)) files.push(path.join(dir, d.name));
    }
  };
  for (const d of ['src', 'test', 'scripts', 'experiment']) walk(path.join(SERVER_DIR, d));
  assert.ok(files.length > 50, 'the walk found the sources');
  const outside = [];
  for (const file of files) {
    if (file === fileURLToPath(import.meta.url)) continue;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (path.relative(SERVER_DIR, target).startsWith('..')) outside.push(`${path.relative(SERVER_DIR, file)} -> ${m[1]}`);
    }
  }
  assert.deepEqual(outside, []);
});
