#!/usr/bin/env node
// Fingerprints of the ORIGINAL backend's source and configuration, to show later what changed in it.
//   node experiment/manifest.mjs snapshot    write experiment/baseline-manifest.json
//   node experiment/manifest.mjs compare     list files of the original that differ from that snapshot
// It only reads the original. Setting VALUES are never stored or printed: only names and whether each is blank.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER2 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SERVER2, '..');
const OUT = path.join(SERVER2, 'experiment', 'baseline-manifest.json');
const TREES = ['server', 'backend', 'deploy', 'img'];
const FILES = ['index.html', 'support.js', 'three.module.js', 'facade3d-v4.js', 'facade3d.js', 'studio-images.json', '.gitignore', '.dockerignore'];
const SKIP_DIRS = new Set(['node_modules', 'terucon_data', '.selftest', '__pycache__', '.venv', '.git']);
const SKIP_FILE = /(\.log|\.pyc)$|^\.DS_Store$/;

function walk(rel, out) {
  const abs = path.join(REPO, rel);
  if (!fs.existsSync(abs)) return;
  const st = fs.lstatSync(abs);
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) if (!SKIP_DIRS.has(name)) walk(path.join(rel, name), out);
  } else if (!SKIP_FILE.test(path.basename(rel))) {
    const bytes = st.isSymbolicLink() ? Buffer.from(`link:${fs.readlinkSync(abs)}`) : fs.readFileSync(abs);
    out[rel] = { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), mtime: st.mtime.toISOString() };
  }
}

function fingerprints() {
  const out = {};
  for (const rel of [...TREES, ...FILES]) walk(rel, out);
  return out;
}

/** Setting names of an env file, with only "is it blank". Same line rules as src/config.js loadEnvFile. */
function settingNames(rel) {
  const abs = path.join(REPO, rel);
  if (!fs.existsSync(abs)) return null;
  const names = {};
  for (let line of fs.readFileSync(abs, 'utf8').split(/\r?\n/)) {
    line = line.trim().replace(/^export\s+/, '');
    const i = line.indexOf('=');
    if (i < 1 || line.startsWith('#')) continue;
    const key = line.slice(0, i).trim();
    if (/^[A-Z_][A-Z0-9_]{1,60}$/.test(key)) names[key] = line.slice(i + 1).trim() ? 'set' : 'blank';
  }
  return names;
}

const git = (...a) => { try { return execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8' }).replace(/\n+$/, ''); } catch { return null; } };

const cmd = process.argv[2];
if (cmd === 'snapshot') {
  const manifest = {
    taken_at: new Date().toISOString(),
    git: { branch: git('rev-parse', '--abbrev-ref', 'HEAD'), head: git('rev-parse', 'HEAD'), status: (git('status', '--porcelain') || '').split('\n').filter(Boolean) },
    runtime: {
      start: 'cd server && npm start  (node src/cli.js serve; default 127.0.0.1:8000)',
      env_file: 'server/.env',
      data_dir: 'DATA_DIR, default server/terucon_data',
      site_dir: 'SITE_DIR, default the repository root',
      database: 'MongoDB when MONGO_URI is set, else in memory',
      modal: 'backend/terucon_backend.py, reached through PERCEPTION_URL',
      tests: 'cd server && npm test',
    },
    setting_names: { 'server/.env': settingNames('server/.env') },
    files: fingerprints(),
  };
  fs.writeFileSync(OUT, `${JSON.stringify(manifest, null, 1)}\n`);
  console.log(`${Object.keys(manifest.files).length} files of the original, HEAD ${manifest.git.head?.slice(0, 7)} -> ${path.relative(REPO, OUT)}`);
} else if (cmd === 'compare') {
  const then = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const now = fingerprints();
  const changed = Object.keys(then.files).filter((f) => now[f] && now[f].sha256 !== then.files[f].sha256);
  const removed = Object.keys(then.files).filter((f) => !now[f]);
  const added = Object.keys(now).filter((f) => !then.files[f]);
  console.log(`snapshot ${then.taken_at} (HEAD ${then.git.head?.slice(0, 7)}); now HEAD ${git('rev-parse', 'HEAD')?.slice(0, 7)}`);
  console.log(`${Object.keys(then.files).length} files then: ${changed.length} changed, ${removed.length} removed, ${added.length} added`);
  for (const f of changed) console.log(`  changed ${f}  (modified ${now[f].mtime})`);
  for (const f of removed) console.log(`  removed ${f}`);
  for (const f of added) console.log(`  added   ${f}  (modified ${now[f].mtime})`);
  process.exitCode = changed.length || removed.length || added.length ? 1 : 0;
} else {
  console.log('usage: node experiment/manifest.mjs snapshot|compare');
  process.exitCode = 1;
}
