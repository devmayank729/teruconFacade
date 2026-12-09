import { PRIORITY } from '../broker.js';
import { VARIANTS, envOn } from '../config.js';
import { reelItems } from '../design.js';
import { log } from '../log.js';
import { errMessage } from '../util.js';
import { planContext } from '../requirements.js';
import { BUSY_FINAL } from './common.js';
import { designQuestion, direct } from './director.js';
import { crmJob, estimateJob, finalJob, hdJob, queueFinals } from './finals.js';
import { photoJob, referenceJob } from './photo.js';
import { addReelRound, reelJob } from './reel.js';
import { signJob, signSpotsJob } from './sign.js';

/** Ask the art director outside any request and any session lock, then plan: the designs ('finals') or the first ideas. */
export const directJob = {
  session: (sid) => sid,
  quiet: true,
  async run(rt, sid, stage) {
    if (stage !== 'finals') { await addReelRound(rt, sid); return; } // the round asks the director itself
    const sess = await rt.store.getSession(sid);
    if (!sess) return;
    try {
      const brief = sess.brief || {};
      const cat = await rt.catalogue();
      const { ctx, pool, ask } = designQuestion(sess, { brief, ctx: planContext(brief, cat, sess, envOn('STRICT_SYSTEMS')), cat });
      if (ask) await direct(rt, sid, sess, { brief, ctx, cat, pool, priority: PRIORITY.FINAL });
    } catch (e) { log.warn('art director %s: could not ask: %s', sid.slice(0, 8), errMessage(e)); }
    // Always queue: it finds the answer (or asks about a newer brief), and reports plan_failed if planning itself is broken.
    const changed = await queueFinals(rt, sid);
    if (changed.directing) return;
    // A design the answer left as it was: say so, in case the page was told it would be reworked.
    const after = await rt.store.getSession(sid);
    for (const v of VARIANTS) {
      const f = ((after || {}).finals || {})[v];
      if (f && !changed.includes(v)) await rt.emit(sid, 'final_status', { variant: v, status: f.status, attempt: f.attempt || 0 });
    }
  },
};

export function registerJobs(rt) {
  rt.handlers = { photo: photoJob, reference: referenceJob, reel: reelJob, final: finalJob, estimate: estimateJob, hd: hdJob, crm: crmJob, direct: directJob, sign: signJob, sign_spots: signSpotsJob };
  return rt;
}

/** Jobs live in this process, so a restart loses the work in flight and leaves its state saying "reading", "rendering" or
 *  "queued" for good: the page would spin until the session expired. At startup, settle what a previous process left
 *  half-done (Mongo-backed sessions only; the in-memory store does not survive a restart anyway). */
export async function recoverInterrupted(rt) {
  const cut = await rt.genlog.settleInterrupted(); // generation log: renders the last process was running when it stopped
  if (cut) log.info('recovery: %d generation record(s) marked interrupted', cut);
  if (typeof rt.store.findInterrupted !== 'function') return 0;
  let ids = [];
  try { ids = await rt.store.findInterrupted(); } catch (e) { log.warn('recovery scan failed: %s', errMessage(e)); return 0; }
  let n = 0;
  for (const sid of ids) {
    await rt.lock(sid, async () => {
      const sess = await rt.store.getSession(sid);
      if (!sess) return;
      const updates = {}, events = [];
      const ph = sess.photo || {};
      if (ph.status === 'reading') {
        updates['photo.status'] = 'failed';
        events.push(['photo_rejected', { code: 'read_failed', text: 'We could not finish reading that photo. Please upload it again.' }]);
      }
      for (const v of VARIANTS) {
        const f = (sess.finals || {})[v];
        if (f && BUSY_FINAL.includes(f.status)) {
          updates[`finals.${v}.status`] = 'failed';
          events.push(['final_status', { variant: v, status: 'failed', attempt: f.attempt || 0 }]);
        }
      }
      for (const item of reelItems(sess)) {
        if (['queued', 'waiting'].includes(item.status) && !item.url_mediakey) {
          updates[`reel.items.${item.reel_id}.status`] = 'failed';
          events.push(['reel_failed', { reel_id: item.reel_id }]);
        }
      }
      if (!events.length) return;
      await rt.store.set(sid, updates);
      for (const [name, data] of events) await rt.emit(sid, name, data);
      n++;
    });
  }
  if (n) log.info('recovery: settled work interrupted by the last shutdown in %d session(s)', n);
  return n;
}
