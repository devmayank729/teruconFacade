// The admin page itself: /admin (HTML) and /admin/assets/* (its script and stylesheet). The page holds no data and no secret: it
// asks for the ADMIN_TOKEN, keeps it for the tab only (sessionStorage) and sends it as a Bearer header to /admin/api/*.
// It gets its own security headers: the API's helmet blocks images from blob: URLs, which the panel uses for the photos.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FILES = {
  '/admin': ['index.html', 'text/html; charset=utf-8'],
  '/admin/assets/admin.css': ['admin.css', 'text/css; charset=utf-8'],
  '/admin/assets/admin.js': ['admin.js', 'text/javascript; charset=utf-8'],
};

export function adminPageRouter() {
  const r = express.Router({ caseSensitive: true, strict: false });
  const h = helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'none'"], 'script-src': ["'self'"], 'style-src': ["'self'"], 'img-src': ["'self'", 'data:', 'blob:'],
        'connect-src': ["'self'"], 'base-uri': ["'none'"], 'form-action': ["'none'"], 'frame-ancestors': ["'none'"],
      },
    },
    referrerPolicy: { policy: 'no-referrer' }, crossOriginEmbedderPolicy: false,
  });
  for (const [route, [file, type]] of Object.entries(FILES)) {
    r.get(route, h, async (req, res, next) => {
      try {
        const body = await fs.readFile(path.join(DIR, file));
        res.set({ 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex, nofollow' }).send(body);
      } catch (e) { next(e); }
    });
  }
  return r;
}
