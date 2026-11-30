// Minimal NumPy .npz / .npy reader and writer (no dependencies). The GPU endpoint and the Python backend write
// np.savez_compressed archives; this reads them and can write archives NumPy reads back.
import zlib from 'node:zlib';
import { halfToFloat } from './vision/np.js';

const DTYPES = {
  '|u1': Uint8Array, '|b1': Uint8Array, '|i1': Int8Array,
  '<u2': Uint16Array, '<i2': Int16Array, '<u4': Uint32Array, '<i4': Int32Array,
  '<f4': Float32Array, '<f8': Float64Array,
  '<f2': Uint16Array, // half floats are widened to float32 on read
};
const NAMES = new Map([
  [Uint8Array, '|u1'], [Int8Array, '|i1'], [Uint16Array, '<u2'], [Int16Array, '<i2'],
  [Uint32Array, '<u4'], [Int32Array, '<i4'], [Float32Array, '<f4'], [Float64Array, '<f8'],
]);

function readZip(buf) {
  // Locate the end-of-central-directory record.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (buf.readUInt32LE(lho) !== 0x04034b50) throw new Error('bad zip entry');
    const dstart = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(dstart, dstart + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`unsupported zip method ${method}`);
    if (data.length !== usize) throw new Error('zip entry size mismatch');
    out.set(name, data);
  }
  return out;
}

export function parseNpy(buf) {
  if (buf.length < 10 || buf.toString('latin1', 0, 6) !== '\x93NUMPY') throw new Error('not an .npy array');
  const major = buf[6];
  const hlen = major === 1 ? buf.readUInt16LE(8) : buf.readUInt32LE(8);
  const hstart = major === 1 ? 10 : 12;
  const header = buf.toString('latin1', hstart, hstart + hlen);
  const descr = /'descr'\s*:\s*'([^']+)'/.exec(header)?.[1];
  const fortran = /'fortran_order'\s*:\s*(True|False)/.exec(header)?.[1] === 'True';
  const shapeText = /'shape'\s*:\s*\(([^)]*)\)/.exec(header)?.[1] ?? '';
  const shape = shapeText.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  const T = DTYPES[descr] || DTYPES[descr?.replace('=', '<')];
  if (!T) throw new Error(`unsupported dtype ${descr}`);
  if (fortran && shape.length > 1) throw new Error('fortran-ordered arrays are not supported');
  const start = hstart + hlen;
  const n = shape.reduce((a, b) => a * b, 1);
  const bytes = n * T.BYTES_PER_ELEMENT;
  if (buf.length - start < bytes) throw new Error('truncated .npy data');
  // Copy into an aligned buffer: Buffer slices are not guaranteed to be aligned for Float32Array.
  const ab = new ArrayBuffer(bytes);
  new Uint8Array(ab).set(buf.subarray(start, start + bytes));
  if (descr === '<f2') return { dtype: '<f4', shape, data: halfToFloat(new T(ab)), isBool: false };
  return { dtype: descr, shape, data: new T(ab), isBool: descr === '|b1' };
}

/** Parse an .npz archive into { name: { shape, data, dtype, isBool } }. */
export function loadNpz(buf) {
  const files = readZip(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  const out = {};
  for (const [name, data] of files) {
    if (!name.endsWith('.npy')) continue;
    out[name.slice(0, -4)] = parseNpy(data);
  }
  return out;
}

function npyBytes(arr, shape, isBool) {
  const T = arr.constructor;
  const descr = isBool ? '|b1' : NAMES.get(T);
  if (!descr) throw new Error('unsupported array type');
  const shapeStr = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(', ')})`;
  let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeStr}, }`;
  const total = 10 + header.length + 1;
  header += ' '.repeat((64 - (total % 64)) % 64) + '\n';
  const head = Buffer.alloc(10);
  head.write('\x93NUMPY', 0, 'latin1');
  head[6] = 1; head[7] = 0;
  head.writeUInt16LE(header.length, 8);
  return Buffer.concat([head, Buffer.from(header, 'latin1'), Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)]);
}

/** Write an .npz archive (deflate-compressed). `arrays` = { name: { data: TypedArray, shape: [..], isBool? } }. */
export function dumpNpz(arrays) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, a] of Object.entries(arrays)) {
    const raw = npyBytes(a.data, a.shape, a.isBool);
    const comp = zlib.deflateRawSync(raw, { level: 6 });
    const fname = Buffer.from(name + '.npy', 'utf8');
    const crc = zlib.crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(fname.length, 26);
    locals.push(lh, fname, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(fname.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, fname);
    offset += 30 + fname.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(arrays).length, 8); end.writeUInt16LE(Object.keys(arrays).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
