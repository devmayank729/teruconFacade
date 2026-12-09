// The admin page: GET /admin answers ONE self-contained HTML document (the stylesheet and script are inlined from admin.css and
// admin.js with a per-request nonce), so there is no second request that a proxy, a cache or a deploy could leave stale or missing.
// The page holds no data and no secret: it asks for the ADMIN_TOKEN, keeps it for the tab only (sessionStorage) and sends it as a
// Bearer header to /admin/api/*. It has its own security headers: the API's helmet blocks images from blob: URLs, which the
// panel uses for the photos.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const nonce = (req, res) => `'nonce-${res.locals.adminNonce}'`;

export function adminPageRouter() {
  const r = express.Router({ caseSensitive: true, strict: false });
  const headers = helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'none'"], 'script-src': [nonce], 'style-src': [nonce], 'img-src': ["'self'", 'data:', 'blob:'],
        'connect-src': ["'self'"], 'base-uri': ["'none'"], 'form-action': ["'none'"], 'frame-ancestors': ["'none'"],
      },
    },
    referrerPolicy: { policy: 'no-referrer' }, crossOriginEmbedderPolicy: false,
  });
  r.get('/admin', (req, res, next) => { res.locals.adminNonce = crypto.randomBytes(16).toString('base64'); next(); }, headers, async (req, res, next) => {
    try {
      const [html, css, js] = await Promise.all(['index.html', 'admin.css', 'admin.js'].map((f) => fs.readFile(path.join(DIR, f), 'utf8')));
      const n = res.locals.adminNonce;
      // function replacers: the CSS and JS text must not be read as replacement patterns ($&, $1...)
      const page = html.replace('<!--STYLE-->', () => `<style nonce="${n}">\n${css}\n</style>`).replace('<!--SCRIPT-->', () => `<script type="module" nonce="${n}">\n${js}\n</script>`);
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }).send(page);
    } catch (e) { next(e); }
  });
  return r;
}
