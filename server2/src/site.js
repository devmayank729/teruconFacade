// The page (index.html) and its own static files, served by this server, so the page and the API live at ONE address
// (http://localhost:8000 locally, your domain in production): no second web server, no CORS, no API address to set.
//
// Only an explicit allowlist is served. The page's folder also holds backend/ (the Modal deploy, its .env and stored
// media) and server/ (this code and its .env), and none of that may ever be reachable over HTTP.
//
// When this server sends index.html it sets <meta name="terucon-api-base"> to "same-origin": the page then calls the API
// at its own address. The file on disk keeps content="" (mock mode), so opening it on its own still works as a demo.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { env } from './config.js';
import { log } from './log.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Files next to index.html that the page loads (scripts, the 3D viewer, the prompt list). Nothing else at the top level. */
export const SITE_FILES = ['support.js', 'three.module.js', 'facade3d-v4.js', 'facade3d.js', 'studio-images.json'];
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.svg', '.ico']);
const API_META = /<meta\s+name=["']terucon-api-base["']\s+content=["'][^"']*["']\s*\/?>/i;
const SAME_ORIGIN_META = '<meta name="terucon-api-base" content="same-origin">';

/** Folder that holds index.html: SITE_DIR, or server2's own copy of the page (server2/site). */
export function siteDir() {
  const raw = env('SITE_DIR');
  if (!raw) return path.resolve(SERVER_DIR, 'site');
  return path.isAbsolute(raw) ? raw : path.resolve(SERVER_DIR, raw);
}

/** SERVE_SITE=0 turns the page off (the page is hosted elsewhere and only the API runs here). On by default. */
export function siteEnabled() {
  return !['0', 'false', 'no', 'off'].includes(env('SERVE_SITE', '1').trim().toLowerCase())
    && fs.existsSync(path.join(siteDir(), 'index.html'));
}

/** index.html with the API address pointed at this server. Cached until the file changes. */
export function injectApiBase(html) {
  if (API_META.test(html)) return html.replace(API_META, SAME_ORIGIN_META);
  return html.replace(/<head(\s[^>]*)?>/i, (m) => `${m}\n${SAME_ORIGIN_META}`);
}

let cached = { key: '', html: '' };
async function pageHtml(file) {
  const st = await fsp.stat(file);
  const key = `${file}:${st.size}:${st.mtimeMs}`;
  if (cached.key !== key) cached = { key, html: injectApiBase(await fsp.readFile(file, 'utf8')) };
  return cached.html;
}

/** Router for the page, or null when it is switched off. Mount it before the API's own helmet (its CSP is for JSON and
 *  would block the page: React and Babel load from unpkg, support.js compiles the template with `new Function`). */
export function siteRouter() {
  if (!siteEnabled()) return null;
  const dir = siteDir();
  const r = express.Router({ caseSensitive: true, strict: false });
  // Security headers for the page's own routes only (API requests fall through untouched to the API's helmet).
  const h = helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false });

  const sendPage = async (req, res, next) => {
    try {
      const html = await pageHtml(path.join(dir, 'index.html'));
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.send(html);
    } catch (e) { next(e); }
  };
  r.get('/', h, sendPage);
  r.get('/index.html', h, sendPage);

  for (const f of SITE_FILES) {
    if (!fs.existsSync(path.join(dir, f))) continue;
    // no-cache = always revalidate (a cheap 304 via ETag), so an edited script is picked up on the next reload
    r.get(`/${f}`, h, (req, res, next) => res.sendFile(f, { root: dir, dotfiles: 'deny', headers: { 'Cache-Control': 'no-cache' } }, (e) => e && next(e.status === 404 ? undefined : e)));
  }

  r.get('/img/*rest', h, (req, res, next) => {
    const parts = Array.isArray(req.params.rest) ? req.params.rest : String(req.params.rest || '').split('/');
    const rel = parts.join('/');
    if (!rel || parts.some((p) => !p || p.startsWith('.') || p.includes('\\') || p.includes('\0')) || !IMAGE_EXT.has(path.extname(rel).toLowerCase())) return next();
    res.sendFile(rel, { root: path.join(dir, 'img'), dotfiles: 'deny', maxAge: '1h' }, (e) => e && next(e.status === 404 ? undefined : e));
  });

  log.info('serving the page from %s', dir);
  return r;
}
