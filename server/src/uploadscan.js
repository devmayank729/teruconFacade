// The check every uploaded photo goes through before the server does anything else with it.
//
// "Scan" here means validating the file for what it really is and cleaning it, not hunting for virus signatures: the server
// never executes an upload, it decodes it with libvips and keeps only a fresh JPEG made from the decoded pixels (the route
// re-encodes, which drops every metadata block and anything appended to the file). What this adds is the part that decides
// whether the file may be decoded at all, and the record of what it was:
//   * the real format from the file's own bytes (not the name or the type the browser claimed), against an allow-list;
//   * no animated or multi-page files, and a pixel cap per format (a PNG of 100 MP needs about 400 MB just to decode, a JPEG
//     is decoded at reduced size and needs far less, so they get different caps);
//   * a sha256 of the original bytes, so the exact file behind a problem can be recognised, even when it is uploaded again;
//   * the EXIF fields worth knowing, and whether the photo carries GPS (the coordinates themselves go only to the private record).
import crypto from 'node:crypto';
import sharp from 'sharp';
import exifReader from 'exif-reader';
import { envNum } from './config.js';
import { ApiError } from './errors.js';

const ALLOWED = new Set(['jpeg', 'png', 'webp', 'tiff', 'heif', 'avif', 'gif']);
const FORMAT_LABEL = { jpeg: 'JPEG', png: 'PNG', webp: 'WebP', tiff: 'TIFF', heif: 'HEIC', avif: 'AVIF', gif: 'GIF' };

/** Pixel cap for a format in megapixels. JPEG shrinks while decoding, the others cannot. */
export const maxMegapixels = (format) => (format === 'jpeg' ? envNum('UPLOAD_MAX_MP_JPEG', 100) : envNum('UPLOAD_MAX_MP_OTHER', 40));

const text = (v, n = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').trim().slice(0, n) || undefined : undefined);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const iso = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined);

/** A GPS coordinate: exif-reader gives degrees as [d, m, s] or already as one number, with a hemisphere letter. */
function coordinate(value, ref) {
  let deg;
  if (Array.isArray(value) && value.length >= 2 && value.every((x) => typeof x === 'number')) deg = value[0] + value[1] / 60 + (value[2] || 0) / 3600;
  else if (typeof value === 'number') deg = value;
  if (deg === undefined || !Number.isFinite(deg)) return undefined;
  const sign = /^[SW]/i.test(String(ref || '')) ? -1 : 1;
  return Math.round(sign * deg * 1e6) / 1e6;
}

/** The EXIF of a photo, split in what may be logged anywhere (`exif`, `has_gps`) and what stays in the private record (`gps`). */
export function readExif(buffer) {
  const out = { exif: {}, has_gps: false, gps: null };
  if (!buffer || !buffer.length) return out;
  let t;
  try { t = exifReader(buffer); } catch { return out; }
  const im = t.Image || {}, ph = t.Photo || {};
  const exif = {
    make: text(im.Make), model: text(im.Model), software: text(im.Software), lens: text(ph.LensModel),
    taken: iso(ph.DateTimeOriginal) || iso(im.DateTime), orientation: num(im.Orientation),
    iso: num(Array.isArray(ph.ISOSpeedRatings) ? ph.ISOSpeedRatings[0] : ph.ISOSpeedRatings), f_number: num(ph.FNumber),
    exposure_s: num(ph.ExposureTime), focal_mm: num(ph.FocalLength),
  };
  for (const k of Object.keys(exif)) if (exif[k] === undefined) delete exif[k];
  out.exif = exif;
  const g = t.GPSInfo || t.GPS || null;
  if (g) {
    const lat = coordinate(g.GPSLatitude, g.GPSLatitudeRef), lon = coordinate(g.GPSLongitude, g.GPSLongitudeRef);
    if (lat !== undefined && lon !== undefined) { out.has_gps = true; out.gps = { lat, lon }; const alt = num(g.GPSAltitude); if (alt !== undefined) out.gps.alt = alt; }
  }
  return out;
}

/** Validate an uploaded file. Returns what it is (see the fields below); throws an ApiError, carrying `.scan` (what is known
 *  about the file so far), when the file must be refused. `declared` is the type the browser claimed, `name` the file's name. */
export async function scanUpload(buffer, { declared = '', name = '' } = {}) {
  const t0 = performance.now();
  const info = {
    bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    declared_type: text(declared, 60) || null, name: text(String(name).split(/[\\/]/).pop(), 120) || null,
  };
  const refuse = (status, code, message, extra = {}) => {
    const e = new ApiError(status, code, message);
    e.scan = { ...info, ...extra, scan_ms: Math.round(performance.now() - t0), reason: code };
    return e;
  };
  if (!buffer.length) throw refuse(400, 'file_missing', 'No file was sent.');
  let meta;
  try { meta = await sharp(buffer, { limitInputPixels: false, failOn: 'error' }).metadata(); } catch {
    throw refuse(415, 'not_an_image', 'That file is not a photo we can read. Please use a JPEG or PNG.', { real_format: null });
  }
  const fmt = meta.format;
  info.real_format = fmt || null;
  if (!ALLOWED.has(fmt)) throw refuse(415, 'not_an_image', 'That file is not a photo we can read. Please use a JPEG or PNG.');
  if ((meta.pages || 1) > 1) throw refuse(415, 'animated_image', 'Please upload one still photo. Animated and multi-page files are not supported.');
  const w = meta.width || 0, h = meta.height || 0;
  if (!w || !h) throw refuse(415, 'not_an_image', 'That file is not a photo we can read. Please use a JPEG or PNG.');
  const mp = (w * h) / 1e6;
  Object.assign(info, { w, h, megapixels: Math.round(mp * 10) / 10, orientation: meta.orientation || 1, has_alpha: !!meta.hasAlpha, colour_space: meta.space || null });
  const cap = maxMegapixels(fmt);
  if (mp > cap) {
    throw refuse(422, 'too_many_pixels', `That ${FORMAT_LABEL[fmt] || 'image'} is ${Math.round(mp)} megapixels, more than the ${cap} we can open. Please save it as a smaller JPEG (under ${cap} megapixels) and try again.`);
  }
  const ex = readExif(meta.exif);
  Object.assign(info, { exif: ex.exif, has_gps: ex.has_gps });
  info.scan_ms = Math.round(performance.now() - t0);
  return { info, gps: ex.gps };
}
