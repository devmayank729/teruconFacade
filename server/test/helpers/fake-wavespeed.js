// A fake WaveSpeed API, written from WaveSpeed's documentation (read 2026-12-07). As strict as the documentation lets it be, because the
// real service has not been called yet:
//   * `Authorization: Bearer <key>` is required on the API calls. The upload address and the image's address must NOT receive it (counted).
//   * POST /api/v3/media/uploads {filename, size, content_type} -> {code, data: {download_url, upload: {method, url, headers}}}; the PUT
//     must carry exactly the declared number of bytes and content type.
//   * POST /api/v3/black-forest-labs/flux-3.1-image/edit: images is required (1 to 10 uploaded addresses, each at most 4 MP and at least
//     256 px a side), resolution 1k | 2k | 4k, mode quality | fast. /text-to-image takes no images.
//   * GET /api/v3/predictions/<id>/result: created -> processing -> completed | failed (with a numeric `code` and a text `error`).
// Modes (fake.set): { submitStatus } answers every submit with that HTTP status, { failCode, failError } end every task as failed,
// { uploadStatus } answers the upload request with that status, { emptyOutputs }, { latencyS }.
import http from 'node:http';
import crypto from 'node:crypto';
import sharp from 'sharp';

const readBody = (req) => new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); });
const clock = () => performance.now() / 1000;
const ASPECTS = new Set(['21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '1:1', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2']);

export async function startFakeWaveSpeed(opts = {}) {
  const state = { submitStatus: 0, uploadStatus: 0, failCode: 0, failError: '', emptyOutputs: false, latencyS: opts.latencyS ?? 0.3, ...opts };
  const stats = { uploads: 0, puts: 0, submissions: 0, accepted: 0, polls: 0, files: 0, badAuth: 0, keyLeaks: 0, bodies: [], paths: [], inputSizes: [] };
  const uploads = new Map(); // id -> { size, type, bytes }
  const tasks = new Map();   // id -> { ref, startAt, readyAt }
  const send = (res, status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
  const authed = (req) => /^Bearer \S+$/.test(String(req.headers.authorization || ''));

  async function submit(req, res, model, body) {
    stats.submissions++;
    stats.paths.push(model);
    if (state.submitStatus) return send(res, state.submitStatus, { code: state.submitStatus, message: state.submitStatus === 403 ? 'account suspended' : 'upstream trouble' }, state.submitStatus === 429 ? { 'retry-after': '1' } : {});
    const edit = model.endsWith('/edit');
    let b;
    try { b = JSON.parse(body.toString()); } catch { return send(res, 400, { code: 400, message: 'bad json' }); }
    const bad = (m) => send(res, 400, { code: 400, message: m });
    if (typeof b.prompt !== 'string' || !b.prompt) return bad('prompt is required');
    if (!['1k', '2k', '4k'].includes(b.resolution)) return bad('resolution must be 1k, 2k or 4k');
    if (!['quality', 'fast'].includes(b.mode)) return bad('mode must be quality or fast');
    if (!['jpeg', 'png'].includes(b.output_format)) return bad('output_format must be jpeg or png');
    if (b.aspect_ratio !== undefined && !ASPECTS.has(b.aspect_ratio)) return bad('aspect_ratio not allowed');
    let ref = null;
    if (edit) {
      if (!Array.isArray(b.images) || !b.images.length || b.images.length > 10) return bad('images needs 1 to 10 items');
      for (const u of b.images) {
        const id = new URL(u, 'http://x').pathname.split('/').pop();
        const up = uploads.get(id);
        if (!up?.bytes) return bad('Media Access Failed: the URL was not uploaded');
        const m = await sharp(up.bytes).metadata().catch(() => null);
        if (!m || m.width * m.height > 4e6 || Math.min(m.width, m.height) < 256) return bad(`image outside limits: ${m?.width}x${m?.height}`);
        stats.inputSizes.push([m.width, m.height]);
        ref ??= up.bytes;
      }
    } else if ('images' in b) return bad('text-to-image takes no images');
    const id = crypto.randomUUID();
    const t = clock();
    tasks.set(id, { ref, startAt: t + state.latencyS * 0.3, readyAt: t + state.latencyS });
    stats.accepted++;
    stats.bodies.push({ ...b, images: b.images?.length, prompt: undefined });
    return send(res, 200, { code: 200, message: 'success', data: { id, status: 'created', urls: { get: `http://${req.headers.host}/api/v3/predictions/${id}/result` } } });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const base = `http://${req.headers.host}`;
      const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : Buffer.alloc(0);
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'put' && req.method === 'PUT') {
        stats.puts++;
        if (req.headers.authorization) stats.keyLeaks++;
        const up = uploads.get(parts[1]);
        if (!up || body.length !== up.size || req.headers['content-type'] !== up.type) { res.writeHead(400); return res.end(); }
        up.bytes = body;
        res.writeHead(200);
        return res.end();
      }
      if (parts[0] === 'out') {
        stats.files++;
        if (req.headers.authorization) stats.keyLeaks++;
        const k = tasks.get(parts[1].replace(/\.jpg$/, ''));
        const img = k?.ref
          ? await sharp(k.ref).modulate({ brightness: 0.93 }).tint({ r: 240, g: 245, b: 255 }).jpeg({ quality: 92 }).toBuffer()
          : await sharp({ create: { width: 1024, height: 768, channels: 3, background: { r: 170, g: 175, b: 180 } } }).jpeg({ quality: 90 }).toBuffer();
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(img);
      }
      if (parts[0] !== 'api') return send(res, 404, {});
      if (!authed(req)) { stats.badAuth++; return send(res, 401, { code: 401, message: 'invalid API key' }); }
      if (url.pathname === '/api/v3/media/uploads' && req.method === 'POST') {
        stats.uploads++;
        if (state.uploadStatus) return send(res, state.uploadStatus, { code: state.uploadStatus, message: 'upload refused' });
        const b = JSON.parse(body.toString());
        const id = crypto.randomUUID();
        uploads.set(id, { size: b.size, type: b.content_type, bytes: null });
        return send(res, 200, { code: 200, data: { type: 'image', download_url: `${base}/dl/${id}`, filename: b.filename, size: b.size, upload: { method: 'PUT', url: `${base}/put/${id}`, headers: { 'content-type': b.content_type } } } });
      }
      if (parts[2] === 'predictions' && parts[4] === 'result') {
        stats.polls++;
        const k = tasks.get(parts[3]);
        if (!k) return send(res, 404, { code: 404, message: 'not found' });
        const t = clock();
        const id = parts[3];
        if (t < k.startAt) return send(res, 200, { code: 200, data: { id, status: 'created', outputs: [] } });
        if (t < k.readyAt) return send(res, 200, { code: 200, data: { id, status: 'processing', outputs: [] } });
        if (state.failCode || state.failError) return send(res, 200, { code: 200, data: { id, status: 'failed', code: state.failCode, error: state.failError, outputs: [] } });
        return send(res, 200, { code: 200, data: { id, status: 'completed', outputs: state.emptyOutputs ? [] : [`${base}/out/${id}.jpg`], timings: { inference: state.latencyS * 1000 } } });
      }
      if (req.method === 'POST') return await submit(req, res, parts.slice(2).join('/'), body);
      return send(res, 404, {});
    } catch (e) {
      if (!res.headersSent) send(res, 500, { code: 500, message: String(e && e.message) });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, stats,
    /** Settings that point the app at this fake (apply with Object.assign(process.env, ws.env())). */
    env: () => ({ WAVESPEED_API_KEY: 'wavespeed-fake-key', WAVESPEED_BASE: base }),
    set: (o) => Object.assign(state, o),
    close: async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); },
  };
}
