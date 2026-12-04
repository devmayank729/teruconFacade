// The one check of an edited image (v3 plan, Phase 5): new text, and invented floors, balconies or openings. One Gemini call
// through the broker's Gemini lane.
import { StaleJob } from '../errors.js';
import { log } from '../log.js';
import { errMessage } from '../util.js';

/** The hard reasons an answer of gemini.checkEdit() gives for not showing the image ([] = show it). */
export function checkReasons(answer) {
  const out = [];
  if (answer.new_text) out.push('lettering');
  if (answer.added_floors_or_balconies || answer.added_or_moved_openings) out.push('structure_added');
  return out;
}

/** Ask the check at `priority`. Resolves to null when there is no answer within `limitS` seconds (waiting for a lane slot
 *  included) or Gemini cannot be reached; the caller then shows the image and marks it as unchecked. */
export async function runCheck(rt, { sid, item = null, priority, limitS, photo, edited, allowed }) {
  if (!rt.gemini.enabled) return null;
  let late = false, timer = null;
  const call = rt.viaBroker({ lane: 'gemini', sid, priority, kind: 'check', item, stale: () => late },
    (m) => rt.gemini.checkEdit(photo, edited, allowed, { ...m, timeout: limitS }));
  const limit = new Promise((resolve) => { timer = setTimeout(() => { late = true; resolve(null); }, limitS * 1000); });
  try {
    const answer = await Promise.race([call, limit]);
    if (late) log.warn('structure check: no answer within %d s', limitS);
    return answer;
  } catch (e) {
    if (!(e instanceof StaleJob)) log.warn('structure check failed: %s', errMessage(e));
    return null;
  } finally {
    clearTimeout(timer);
    call.catch(() => {}); // a call we stopped waiting for may still fail later
  }
}
