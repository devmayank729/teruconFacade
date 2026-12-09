// Image decode/encode on sharp (libvips). Raw images are { data: Uint8Array (interleaved), w, h, c }.
import sharp from 'sharp';
import { pyRound } from '../util.js';

sharp.cache(false);
sharp.concurrency(Math.max(1, Math.min(4, Number(process.env.SHARP_THREADS) || 2)));

const MAX_INPUT_PIXELS = 100_000_000; // refuse decompression bombs (a 15 MB file can hold 400 MP)
const ALLOWED = new Set(['jpeg', 'png', 'webp', 'tiff', 'gif', 'heif', 'avif']);

export class NotAnImage extends Error {}

/** Decode any common photo format to 8-bit sRGB with EXIF rotation applied, long side capped at `maxSide` (Lanczos).
 *  Mirrors the Python load_rgb: alpha is dropped, sizes are rounded half-to-even. Throws NotAnImage. */
export async function loadRgb(buf, maxSide = 2400) {
  try {
    const opts = { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', sequentialRead: false };
    const meta = await sharp(buf, opts).metadata();
    if (!ALLOWED.has(meta.format)) throw new NotAnImage(`unsupported format ${meta.format}`);
    let w = meta.width, h = meta.height;
    if (!w || !h) throw new NotAnImage('no size');
    if ((meta.orientation || 1) >= 5) [w, h] = [h, w];
    const s = Math.min(1, maxSide / Math.max(w, h));
    let p = sharp(buf, opts).rotate();
    let nw = w, nh = h;
    if (s < 1) {
      nw = Math.max(1, pyRound(w * s));
      nh = Math.max(1, pyRound(h * s));
      p = p.resize(nw, nh, { fit: 'fill', kernel: 'lanczos3' });
    }
    const { data, info } = await p.toColourspace('srgb').removeAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
    return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), w: info.width, h: info.height, c: 3 };
  } catch (e) {
    if (e instanceof NotAnImage) throw e;
    throw new NotAnImage(e.message);
  }
}

const rawIn = (data, w, h, c) => ({ raw: { width: w, height: h, channels: c } });
const asBuf = (d) => Buffer.from(d.buffer, d.byteOffset, d.byteLength);

export async function toJpeg(rgb, w, h, quality = 90) {
  return sharp(asBuf(rgb), rawIn(rgb, w, h, 3)).jpeg({ quality, mozjpeg: false }).toBuffer();
}

/** PNG from 1 (gray), 3 (RGB) or 4 (RGBA) channel raw data. */
export async function toPng(data, w, h, c = 1) {
  return sharp(asBuf(data), rawIn(data, w, h, c)).png({ compressionLevel: 6 }).toBuffer();
}

/** Lanczos resize of interleaved uint8 data (PIL's Image.LANCZOS). */
export async function lanczosResize(data, w, h, c, nw, nh) {
  if (w === nw && h === nh) return data;
  const out = await sharp(asBuf(data), rawIn(data, w, h, c)).resize(nw, nh, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer();
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Decode to raw without any resize (already-validated internal images such as work.jpg or provider output). */
export async function decodeRaw(buf, channels = 3) {
  const p = sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).rotate().toColourspace('srgb');
  const { data, info } = await (channels === 3 ? p.removeAlpha() : p.ensureAlpha()).raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), w: info.width, h: info.height, c: info.channels };
}
