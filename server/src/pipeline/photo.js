// The photo-read and reference-read jobs.
import { SYSTEM_INFO } from '../catalogue.js';
import { defaultGallery } from '../catalogue.js';
import { PRIORITY } from '../broker.js';
import { reelItems } from '../design.js';
import { BrokerReject } from '../errors.js';
import { log } from '../log.js';
import { errMessage, getPath, jsonable, now } from '../util.js';
import { lanczosResize, loadRgb, toJpeg } from '../vision/image.js';
import { analyze } from './analyze.js';
import { LOW_RES_SIDE, photoKeys } from './common.js';
import { queueFinals } from './finals.js';
import { maybeRenderReel } from './reel.js';

const WORK_SIDE = 1600;

/** Mark the photo unusable and drop any inspiration image already rendered from it (the reel renders straight from the
 *  upload, so it can finish before the read rejects the photo), so neither the page nor a resumed session shows them. */
export async function rejectPhoto(rt, sid, pid, text, code = 'not_building', status = 'rejected') {
  const sess = await rt.store.getSession(sid);
  if (!sess || (sess.photo || {}).photo_id !== pid) return;
  rt.telemetry.audit('photo_read', { sid, photo_id: pid, outcome: status, code, text });
  const updates = { 'photo.status': status };
  for (const item of reelItems(sess)) {
    if (item.photo_id === pid) {
      const rid = item.reel_id;
      Object.assign(updates, {
        [`reel.items.${rid}.status`]: 'queued', [`reel.items.${rid}.url_mediakey`]: '',
        [`reel.items.${rid}.preview`]: false, [`reel.items.${rid}.photo_id`]: null,
      });
    }
  }
  await rt.store.set(sid, updates);
  await rt.emit(sid, 'photo_rejected', { code, text });
}

export const photoJob = {
  session: (sid) => sid,
  async run(rt, sid, pid) {
    const k = photoKeys(sid, pid);
    const t0 = performance.now(), steps = {};
    const step = (name, extra) => { const m = rt.telemetry.stage(sid, `photo:${name}`, { pid, ...extra }); steps[name] = { at_ms: Math.round(performance.now() - t0), rss_mb: m.rss_mb }; return m; };
    step('start');
    const data = await rt.media.get(k.orig);
    if (!data) throw new Error('photo missing');
    const img = await loadRgb(data, WORK_SIDE);
    const work = await toJpeg(img.data, img.w, img.h, 92);
    await rt.media.put(k.work, work);
    step('analyze'); // Gemini facts, then the Modal GPU: waiting on the network, little memory here
    const res = await analyze(rt, work, sid);
    if (res.rejected) { await rejectPhoto(rt, sid, pid, res.rejected); return; }
    const summary = res.summary;
    rt.lastModels = summary.models || {};
    let sess = await rt.store.getSession(sid);
    if (!sess || (sess.photo || {}).photo_id !== pid) return; // a newer photo replaced this one
    const codes = new Set((summary.issues || []).map((i) => i.code));
    let buildShare = 0;
    let floorIssues = [];
    try {
      // share of the frame, the main building's width, and its floors measured from the slab lines (floors.js)
      const before = step('readFloors', { npz_kb: Math.round(res.npz.length / 1024) }); // the memory-hungry step: it runs the moment Modal answers
      const st = await rt.vision.run('readFloors', { workJpeg: work, npz: res.npz, summary });
      const after = rt.guard.snapshot();
      const took = Math.round(performance.now() - t0 - steps.readFloors.at_ms);
      log.info('photo read %s: floor analysis took %dms, memory %d -> %d MB of %d MB (peak %d MB)', String(sid).slice(0, 8), took, before.rss_mb, after.rss_mb, after.limit_mb, rt.telemetry.peak.rss_mb);
      buildShare = st.share;
      if (st.summary) {
        const before = { floors: summary.floors, facts: (summary.facts || {}).floors };
        Object.assign(summary, st.summary);
        floorIssues = st.issues || [];
        if (st.npz) res.npz = Buffer.from(st.npz);
        if (st.outline) res.outline = Buffer.from(st.outline);
        const fr = summary.floors_read || {};
        log.info('photo read: floors %s (gemini %s, geometry %s, read %s; %s, confidence %s), storeys %s m',
          summary.floors, before.facts ?? '-', fr.geometry ?? '-', before.floors ?? '-', summary.floors_source,
          summary.floors_confidence, JSON.stringify(summary.storey_heights_m || []));
      } else if (st.error) log.warn('floor read failed, keeping the photo read\'s floors: %s', st.error);
      if (st.width) summary.width_m = st.width; // the building the photo is about, not the neighbours joined to it
    } catch (e) {
      // the floor read is the heavy step: if its worker died, still measure the building share so a good photo is not
      // rejected as "no building front"
      log.warn('floor read failed, keeping the photo read\'s floors: %s', e.message);
      try {
        const st = await rt.vision.run('photoStats', { npz: res.npz });
        buildShare = st.share;
        if (st.width) summary.width_m = st.width;
      } catch (e2) { log.warn('photo stats failed: %s', e2.message); }
    }
    if (summary.is_exterior === false || codes.has('not_building') || codes.has('interior') || buildShare < 0.04) {
      const text = ((summary.issues || []).find((i) => ['not_building', 'interior'].includes(i.code)) || {}).text
        || 'We could not find a building front in this photo. Please take a photo of the whole front from the street.';
      await rejectPhoto(rt, sid, pid, text);
      return;
    }
    const issues = (summary.issues || []).filter((i) => !['not_building', 'interior'].includes(i.code));
    for (const fi of floorIssues) if (!issues.some((i) => i.code === fi.code)) issues.push(fi);
    const phW = Math.trunc(Number(sess.photo.w)) || 0, phH = Math.trunc(Number(sess.photo.h)) || 0;
    if (phW && phH && Math.min(phW, phH) < LOW_RES_SIDE) {
      issues.push({ code: 'low_resolution', text: 'This photo is small, so the designs will look softer. A photo at least 800 pixels on its short side keeps material detail sharp.' });
    }
    if (!summary.scale_confident) {
      issues.push({ code: 'width_unsure', text: 'We could not confirm the building width from the photo. Enter it for a tighter estimate.' });
    }
    summary.issues = issues;
    await rt.media.put(k.npz, res.npz);
    await rt.media.put(k.outline, res.outline);
    // measured storey heights, so the page's model and preview estimate use this building's floors, not type defaults
    const dims = {
      height_m: summary.height_m ?? null, ground_floor_m: summary.ground_floor_m ?? null, floor_height_m: summary.floor_height_m ?? null,
    };
    await rt.store.set(sid, {
      'photo.status': 'ready', 'photo.summary': jsonable(summary), 'photo.outline_url_mediakey': k.outline,
      'photo.url_mediakey': k.work, 'photo.floors': summary.floors, 'photo.floors_confidence': summary.floors_confidence,
      'photo.width_m': summary.width_m, 'photo.issues': issues,
      'photo.height_m': dims.height_m, 'photo.ground_floor_m': dims.ground_floor_m, 'photo.floor_height_m': dims.floor_height_m,
    });
    const done = step('done');
    rt.telemetry.audit('photo_read', {
      sid, photo_id: pid, outcome: 'ready', floors: summary.floors, floors_source: summary.floors_source ?? null, width_m: summary.width_m ?? null, total_ms: Math.round(performance.now() - t0),
      steps, mem: done, models: summary.models || null, issues: (summary.issues || []).map((i) => i.code),
    });
    await rt.emit(sid, 'photo_read', {
      photo_id: pid, floors: summary.floors, floors_confidence: summary.floors_confidence, width_m: summary.width_m,
      ...dims, issues, outline_url_mediakey: k.outline,
    });
    sess = await rt.store.getSession(sid);
    rt.dispatch('sign_spots', sid, pid); // signs already on the building, for the name sign (never waited for)
    await maybeRenderReel(rt, sid, sess);
    if (getPath(sess, 'flags.finals_started')) await queueFinals(rt, sid);
  },
  /** A read that threw must not leave the page waiting: end it like a rejected photo so the user can try again. */
  async fail(rt, e, sid, pid) {
    await rejectPhoto(rt, sid, pid, 'We could not read that photo. Please try again, or use another photo.', 'read_failed', 'failed');
  },
};

const hexes = (xs) => (Array.isArray(xs) ? xs : []).filter((x) => typeof x === 'string' && /^#?[0-9a-fA-F]{6}$/.test(x));

async function readFromImage(rt, bytes, sid = '') {
  const img = await loadRgb(bytes, 1024);
  const jpeg = await toJpeg(img.data, img.w, img.h, 88);
  const read = rt.gemini.enabled
    ? await rt.viaBroker({ lane: 'gemini', sid, priority: PRIORITY.SOON, kind: 'ref' }, (m) => rt.gemini.readReference(jpeg, m)).catch((e) => { if (e instanceof BrokerReject) { log.warn('reference read skipped: %s', errMessage(e)); return null; } throw e; })
    : null;
  return read || rt.vision.run('heuristicReference', { image: bytes });
}

export const referenceJob = {
  session: (sid) => sid,
  async run(rt, sid, rid) {
    const sess = await rt.store.getSession(sid);
    const ref = (sess || {}).reference || {};
    if (ref.reference_id !== rid) return;
    let read = null;
    if (ref.gallery_id) {
      const cat = await rt.catalogue();
      const gallery = [...(Array.isArray(cat.gallery) ? cat.gallery : []), ...defaultGallery()]; // an admin catalogue may omit it
      const g = gallery.find((x) => x.id === ref.gallery_id);
      if (g && g.read) read = { ...g.read };
      else if (g && g.img_key) {
        const data = await rt.media.get(g.img_key);
        if (data) read = await readFromImage(rt, data, sid);
      }
      if (!read) read = { palette: [], style: null, systems: [], finish: null, pattern: null, has_glass: null, source: 'unknown_gallery_id' };
    } else {
      const data = await rt.media.get(ref.key || '');
      if (!data) throw new Error('reference missing');
      read = await readFromImage(rt, data, sid);
    }
    read = { ...read };
    read.palette = hexes(read.palette).map((h) => '#' + h.replace(/^#+/, '').toUpperCase()).slice(0, 4);
    read.systems = (Array.isArray(read.systems) ? read.systems : []).filter((s) => s && typeof s === 'object' && s.key in SYSTEM_INFO);
    await rt.store.set(sid, { 'reference.status': 'ready', 'reference.read': jsonable(read) });
    await rt.emit(sid, 'reference_read', {
      reference_id: rid, palette: read.palette, style: read.style, systems: read.systems, finish: read.finish,
      pattern: read.pattern, has_glass: read.has_glass,
    });
    const s2 = await rt.store.getSession(sid);
    if (getPath(s2, 'flags.finals_started')) await queueFinals(rt, sid); // the reel is not re-planned: a later "More ideas" round uses it
  },
  /** Do not leave the page waiting on "What our AI sees": answer with an empty read. */
  async fail(rt, e, sid, rid) {
    const sess = await rt.store.getSession(sid);
    if (((sess || {}).reference || {}).reference_id !== rid) return;
    await rt.store.set(sid, { 'reference.status': 'failed' });
    await rt.emit(sid, 'reference_read', { reference_id: rid, palette: [], style: null, systems: [], finish: null, pattern: null, has_glass: null });
  },
};

export { lanczosResize, now };
