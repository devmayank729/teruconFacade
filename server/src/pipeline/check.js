// The one check of an edited image (v3 plan, Phase 5): new text, and invented floors, balconies or openings. One Gemini call
// through the broker's Gemini lane.
import { StaleJob } from '../errors.js';
import { log } from '../log.js';
import { errMessage, now } from '../util.js';

/** The hard reasons an answer of gemini.checkEdit() gives for not showing the image ([] = show it). */
export function checkReasons(answer) {
  const out = [];
  if (answer.new_text) out.push('lettering');
  if (answer.added_floors_or_balconies || answer.added_or_moved_openings) out.push('structure_added');
  return out;
}

/** Ask the check at `priority`. Resolves to null when there is no answer within `limitS` seconds (waiting for a lane slot
 *  included) or Gemini cannot be reached; the caller then shows the image and marks it as unchecked. Every check's duration
 *  is logged, and for one given up on, also how its call ended (each try is cut off at `limitS`, so a late answer comes
 *  from a retry). */
export async function runCheck(rt, { sid, item = null, priority, limitS, photo, edited, allowed, ask = null, what = 'structure check' }) {
  if (!rt.gemini.enabled) return null;
  let late = false, timer = null;
  const t = now(), took = () => (now() - t).toFixed(1), name = item ?? sid;
  const call = rt.viaBroker({ lane: 'gemini', sid, priority, kind: 'check', item, stale: () => late },
    (m) => (ask ? ask({ ...m, timeout: limitS }) : rt.gemini.checkEdit(photo, edited, allowed, { ...m, timeout: limitS })));
  const limit = new Promise((resolve) => { timer = setTimeout(() => { late = true; resolve(null); }, limitS * 1000); });
  try {
    const answer = await Promise.race([call, limit]);
    if (late) log.warn('%s %s: no answer within %s s', what, name, limitS);
    else log.info('%s %s: %s after %ss (limit %s s)', what, name, answer ? 'answered' : 'no answer', took(), limitS);
    return answer;
  } catch (e) {
    if (!(e instanceof StaleJob)) log.warn('%s %s: failed after %ss: %s', what, name, took(), errMessage(e));
    return null;
  } finally {
    clearTimeout(timer);
    // A call we stopped waiting for may still answer or fail later; both are handled, so neither goes unhandled.
    const ended = (how) => { if (late) log.info('%s %s: the call given up on ended after %ss: %s', what, name, took(), how); };
    call.then((a) => ended(a ? 'an answer' : 'no answer'), (e) => ended(errMessage(e)));
  }
}
