// Admin panel API: the generation log and the visitors behind it. Every route needs `Authorization: Bearer <ADMIN_TOKEN>`
// (the guard comes from app.js). Read-only: nothing here changes a session, and the image route does NOT count as the
// visitor seeing an image (that would make opening the panel mark everything as viewed).
import { contentTypeFor } from '../media.js';
import { GEN_KINDS, GEN_STATUSES, contactOf, genRetentionDays, publicGen, queryGenerations, summarize, viewState } from '../genlog.js';
import { env } from '../config.js';
import { diagnose } from '../telemetry.js';
import { jsonable, now } from '../util.js';

const SID = /^[0-9a-f]{32}$/;
const GID = /^g_[0-9a-f]{12}$/;
// What the panel may fetch: the images of a session (ideas, designs, HD files, the visitor's photo and reference).
const ADMIN_MEDIA = /^s\/[0-9a-f]{32}\/(reel|final|hd|photo|ref)\/[A-Za-z0-9_./-]+$/;
const startedAt = now();
// All the overview and the visitor list need from a record (the rest of it, calls and design, is for the detail view).
const TOTALS_FIELDS = ['kind', 'sid', 'status', 'run_s', 'started_at', 'finished_at', 'delivered_at', 'viewed_at'];
// ...and what a visitor card needs to list their pictures.
const CARD_FIELDS = [...TOTALS_FIELDS, 'label', 'style', 'provider', 'wait_s', 'attempts', 'door', 'ip'];
const CARD_ROWS = 8;

const num = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v != null ? Math.min(hi, Math.max(lo, n)) : dflt; };
const pickEnum = (v, allowed) => (typeof v === 'string' && allowed.includes(v) ? v : undefined);

export function mountAdminApi(app, rt, { ApiError, guard }) {
  const out = (res, body) => res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }).json(jsonable(body));

  /** sid -> contact left on a quotation request, newest quote first. */
  async function contactsFor(sids) {
    const map = new Map();
    if (!sids.length) return map;
    const quotes = (await rt.store.quotesForSessions(sids)).sort((a, b) => b.ts - a.ts);
    for (const q of quotes) {
      const c = contactOf(q.body);
      const prev = map.get(q.sid);
      if (!prev) map.set(q.sid, { ...c, quotes: 1, last_quote_at: q.ts, variant: q.body && q.body.variant ? String(q.body.variant) : null });
      else prev.quotes += 1;
    }
    return map;
  }

  const withUsers = async (items) => {
    const contacts = await contactsFor([...new Set(items.map((g) => g.sid))]);
    const at = now();
    return items.map((g) => { const p = publicGen(g, at); p.user.contact = contacts.get(g.sid) || null; return p; });
  };

  app.get('/admin/api/overview', ...guard, async (req, res) => {
    const hours = num(req.query.hours, 1, 24 * 120, 24);
    const since = now() - hours * 3600;
    const rows = await rt.store.listGenerations({ since, fields: TOTALS_FIELDS, limit: 5000 });
    const at = now();
    const queues = { jobs: { running: rt.jobs.running, waiting: rt.jobs.pending }, renders: { running: rt.renders.running, waiting: rt.renders.pending } };
    out(res, {
      now: at, hours, since,
      server: {
        store: rt.storeKind, uptime_s: Math.round(at - startedAt), retention_days: genRetentionDays(), session_ttl_days: Number(env('SESSION_TTL_DAYS')) || 30,
        image_models: { bfl: rt.bfl.enabled, wavespeed: !!rt.wavespeed?.enabled, gemini: !!rt.gemini.enabled }, trust_proxy: !!app.get('trust proxy'), queues,
        broker: rt.broker ? rt.broker.stats() : false,
        memory: rt.guard.snapshot(), shed_total: rt.guard.shedTotal, photo_archive: rt.cloudinary.enabled,
        unclean_exits: (await rt.store.listActivity({ kind: 'unclean_exit', since, limit: 50 }).catch(() => [])).map((a) => ({ ts: a.ts, ...restartSummary(a.data) })),
      },
      totals: summarize(rows, at),
      sessions_started: await rt.store.countSessions(since),
      truncated: rows.length >= 5000,
    });
  });

  app.get('/admin/api/generations', ...guard, async (req, res) => {
    const f = {
      limit: num(req.query.limit, 1, 200, 50),
      before: req.query.before !== undefined ? num(req.query.before, 0, 1e12, undefined) : undefined,
      kind: pickEnum(req.query.kind, GEN_KINDS),
      status: pickEnum(req.query.status, GEN_STATUSES),
      view: pickEnum(req.query.view, ['seen', 'unseen', 'seen_live', 'seen_later', 'delivered', 'returned', 'left', 'pending', 'none']),
      sid: typeof req.query.sid === 'string' && SID.test(req.query.sid) ? req.query.sid : undefined,
      since: req.query.hours !== undefined ? now() - num(req.query.hours, 1, 24 * 400, 24) * 3600 : undefined,
    };
    const page = await queryGenerations(rt.store, f);
    out(res, { items: await withUsers(page.items), next: page.next, scanned: page.scanned });
  });

  app.get('/admin/api/generations/:id', ...guard, async (req, res) => {
    if (!GID.test(req.params.id)) throw new ApiError(404, 'not_found', 'No such generation.');
    const g = await rt.store.getGeneration(req.params.id);
    if (!g) throw new ApiError(404, 'not_found', 'No such generation (it may be older than the retention period).');
    const [user] = await withUsers([g]);
    const sess = await rt.store.getSession(g.sid);
    const siblings = await rt.store.listGenerations({ sid: g.sid, slim: true, limit: 500 });
    const stat = g.media_key ? await rt.media.stat(g.media_key).catch(() => null) : null;
    const photoKey = sess && sess.photo && sess.photo.photo_id ? `s/${g.sid}/photo/${g.photo_id || sess.photo.photo_id}/orig.jpg` : null;
    const photoStat = photoKey ? await rt.media.stat(photoKey).catch(() => null) : null;
    out(res, {
      generation: { ...publicGen(g), prompt: g.prompt || null, user: user.user },
      image: stat ? { key: g.media_key, bytes: stat.size } : null,
      photo: photoStat ? { key: photoKey, bytes: photoStat.size } : null,
      visitor: sess ? visitorInfo(sess) : null,
      visitor_generations: siblings.length,
      visitor_expired: !sess,
    });
  });

  /** Images the session itself holds (ideas planned + finals drawn). Renders from before the log existed have no record, so a
   *  visitor with images but no generations is shown as "made before logging began" instead of "nothing". */
  const imagesMade = (s) => ((s.reel && Array.isArray(s.reel.order) ? s.reel.order.length : 0)
    + Object.values(s.finals || {}).filter((f) => f && ['ready', 'preview'].includes(f.status)).length);

  /** One restart as the panel shows it: why it is suspected, memory at the last heartbeat, what was running. */
  const restartSummary = (d = {}) => ({
    boot_id: d.boot_id || null, suspected: d.suspected || null, up_s: d.up_s ?? null, silent_s: d.silent_s ?? null, peak_rss_mb: d.peak_rss_mb ?? null,
    mem: d.mem || null, stage: d.stage || null, jobs: d.jobs || [], vision: d.vision || null, commit: d.commit || null, error: d.error || null,
  });

  /** An activity row for the panel. The private part is for this panel only (GPS and where the photo is archived); it never
   *  goes into a log or to the visitor's page. Cloudinary links are only listed for photo_archive rows. */
  const activityRow = (a) => ({
    id: a._id, ts: a.ts, kind: a.kind, sid: a.sid || null, data: a.data || {},
    ...(a.private && a.private.gps ? { gps: a.private.gps } : {}),
    ...(a.kind === 'photo_archive' && a.private ? { archive: a.private } : {}),
  });

  const visitorInfo = (s) => ({
    sid: s._id, door: s.door ?? null, created: s.created ?? null, client: s.client || null, images_made: imagesMade(s),
    photo: s.photo ? { status: s.photo.status ?? null, w: s.photo.w ?? null, h: s.photo.h ?? null, floors: s.photo.floors ?? null } : null,
  });

  app.get('/admin/api/users', ...guard, async (req, res) => {
    const limit = num(req.query.limit, 1, 100, 30);
    const before = req.query.before !== undefined ? num(req.query.before, 0, 1e12, undefined) : undefined;
    const since = req.query.hours !== undefined ? now() - num(req.query.hours, 1, 24 * 400, 24) * 3600 : undefined;
    const sessions = await rt.store.listSessions({ before, since, limit });
    const sids = sessions.map((s) => s._id);
    const [gens, contacts] = await Promise.all([
      sids.length ? rt.store.listGenerations({ sids, fields: CARD_FIELDS, limit: 5000 }) : [],
      contactsFor(sids),
    ]);
    const at = now();
    const by = new Map();
    for (const g of gens) { if (!by.has(g.sid)) by.set(g.sid, []); by.get(g.sid).push(g); }
    const items = sessions.map((s) => {
      const list = by.get(s._id) || [];
      const done = list.filter((g) => ['ready', 'preview'].includes(g.status));
      const seen = done.filter((g) => ['seen_live', 'seen_later'].includes(viewState(g, at).code)).length;
      const last = list.reduce((m, g) => Math.max(m, g.finished_at || g.started_at || 0), 0);
      return {
        ...visitorInfo(s), contact: contacts.get(s._id) || null,
        generations: list.length, ready: list.filter((g) => g.status === 'ready').length, preview: list.filter((g) => g.status === 'preview').length,
        failed: list.filter((g) => g.status === 'failed').length, running: list.filter((g) => g.status === 'running').length,
        seen, left: done.filter((g) => viewState(g, at).code === 'left').length,
        run_s: Math.round(list.reduce((a, g) => a + (g.run_s || 0), 0) * 10) / 10,
        last_activity: Math.max(last, s.created || 0) || null,
        recent: list.slice(0, CARD_ROWS).map((g) => publicGen(g, at)), more: Math.max(0, list.length - CARD_ROWS),
      };
    });
    out(res, { items, next: sessions.length === limit ? sessions[sessions.length - 1].created : null });
  });

  app.get('/admin/api/users/:sid', ...guard, async (req, res) => {
    if (!SID.test(req.params.sid)) throw new ApiError(404, 'not_found', 'No such visitor.');
    const sid = req.params.sid;
    const [sess, gens, contacts, events, activity] = await Promise.all([
      rt.store.getSession(sid), rt.store.listGenerations({ sid, slim: true, limit: 500 }),
      contactsFor([sid]), rt.store.eventsAfter(sid, 0, 400), rt.store.listActivity({ sid, limit: 300 }).catch(() => []),
    ]);
    if (!sess && !gens.length) throw new ApiError(404, 'not_found', 'No such visitor (the session may have expired).');
    const at = now();
    const items = await withUsers(gens);
    out(res, {
      visitor: sess ? { ...visitorInfo(sess), brief: sess.brief ?? null } : { sid, expired: true },
      contact: contacts.get(sid) || null,
      generations: items,
      // Everything logged for this visitor (newest first): uploads with their fingerprints and where they are archived, what the
      // server did with each photo, and the numbers they typed next to the ones the server used.
      activity: activity.map(activityRow),
      totals: summarize(gens, at),
      // What the visitor did, in order: the event names and times only (the payloads hold links and answers).
      timeline: events.map((e) => ({ seq: e.seq, name: e.name, ts: e.ts, variant: e.data && (e.data.variant || e.data.reel_id) ? String(e.data.variant || e.data.reel_id) : null, status: e.data && typeof e.data.status === 'string' ? e.data.status : null })),
    });
  });

  // The black box: server starts, restarts that were not on purpose, memory pressure and turned-away uploads.
  app.get('/admin/api/server', ...guard, async (req, res) => {
    const hours = num(req.query.hours, 1, 24 * 120, 72);
    const since = now() - hours * 3600;
    const [runs, events] = await Promise.all([
      rt.store.listRuns(20),
      rt.store.listActivity({ since, limit: 200 }),
    ]);
    const kinds = new Set(['server_boot', 'unclean_exit', 'memory_pressure', 'upload_shed', 'job_failed']);
    out(res, {
      now: now(), hours, current: rt.telemetry.snapshot(),
      runs: runs.map((r) => ({
        boot_id: r._id, started: r.started, last_beat: r.last_beat, clean_exit: r.clean_exit === true, exit_reason: r.exit_reason || null, commit: r.commit || null,
        peak_rss_mb: r.peak_rss_mb ?? null, mem: r.mem || null, stage: r.stage || null, jobs: r.jobs || [],
        ...(r.clean_exit !== true && r._id !== rt.telemetry.bootId ? { verdict: diagnose(r, now()).suspected } : {}),
      })),
      events: events.filter((a) => kinds.has(a.kind)).map(activityRow),
    });
  });

  // Images for the panel, fetched with the Bearer token and shown as a blob: a plain <img src> could not send the token, and
  // the public /media route would count the admin as the visitor seeing the image.
  app.get('/admin/media/*key', ...guard, async (req, res) => {
    const key = Array.isArray(req.params.key) ? req.params.key.join('/') : String(req.params.key || '');
    if (!ADMIN_MEDIA.test(key) || key.includes('..')) throw new ApiError(404, 'not_found', 'Image not found.');
    const st = await rt.media.stat(key).catch(() => null);
    if (!st) throw new ApiError(404, 'not_found', 'The image is no longer stored (it is deleted after the media retention period).');
    res.set({ 'Content-Type': contentTypeFor(key), 'Content-Length': String(st.size), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' });
    rt.media.stream(key).on('error', () => res.destroy()).pipe(res);
  });
}
