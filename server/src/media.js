// Media storage: a directory of files addressed by key ("s/<session>/photo/<id>/orig.jpg", ...).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadNpz, dumpNpz } from './npz.js';
import { log } from './log.js';

export class BadMediaKey extends Error {}

export class Media {
  constructor(root) {
    this.root = path.resolve(root);
    this.base = path.join(this.root, 'media');
    fs.mkdirSync(this.base, { recursive: true });
  }

  /** Absolute path for a key. Rejects traversal, absolute paths, backslashes and NUL bytes. */
  resolve(key) {
    if (typeof key !== 'string' || !key || key.includes('..') || key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
      throw new BadMediaKey('bad media key');
    }
    const p = path.resolve(this.base, key);
    if (!p.startsWith(this.base + path.sep)) throw new BadMediaKey('bad media key');
    return p;
  }

  /** Write atomically. Every write gets its own temp file: two renders saving the same key at once (a duplicated
   *  job, a retry racing the original) can no longer interleave bytes in one shared ".tmp". */
  async put(key, data) {
    const p = this.resolve(key);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, p);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    return key;
  }

  async get(key) {
    try {
      return await fsp.readFile(this.resolve(key));
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'EISDIR') return null;
      throw e;
    }
  }

  /** Delete one file; a file that is not there is not an error. */
  async remove(key) {
    await fsp.rm(this.resolve(key), { force: true });
  }

  async stat(key) {
    try {
      const s = await fsp.stat(this.resolve(key));
      return s.isFile() ? s : null;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  stream(key) { return fs.createReadStream(this.resolve(key)); }

  async putNpz(key, arrays) { return this.put(key, dumpNpz(arrays)); }

  async getNpz(key) {
    const data = await this.get(key);
    return data ? loadNpz(data) : null;
  }

  /** Delete session folders (media/s/<sid>) that have not been written to for `days` days. Sessions expire from the
   *  store after the same time, so these files can no longer be reached. Never touches catalogue swatches. */
  async sweep(days) {
    if (!(days > 0)) return 0;
    const cutoff = Date.now() - days * 86400 * 1000;
    const dir = path.join(this.base, 's');
    let removed = 0;
    let names = [];
    try { names = await fsp.readdir(dir); } catch { return 0; }
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        if ((await newestMtime(p)) < cutoff) {
          await fsp.rm(p, { recursive: true, force: true });
          removed++;
        }
      } catch (e) {
        log.warn('media sweep skipped %s: %s', n, e.message);
      }
    }
    if (removed) log.info('media sweep removed %d session folder(s) older than %d days', removed, days);
    return removed;
  }
}

async function newestMtime(p) {
  const st = await fsp.stat(p);
  let newest = st.mtimeMs;
  if (st.isDirectory()) {
    for (const n of await fsp.readdir(p)) newest = Math.max(newest, await newestMtime(path.join(p, n)));
  }
  return newest;
}

export function contentTypeFor(key) {
  const k = key.toLowerCase();
  if (k.endsWith('.png')) return 'image/png';
  if (k.endsWith('.jpg') || k.endsWith('.jpeg')) return 'image/jpeg';
  if (k.endsWith('.webp')) return 'image/webp';
  if (k.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}
