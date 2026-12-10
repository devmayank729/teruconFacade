// The numbers the server really uses from a brief, and nothing else. A visitor can type any floor count or width, but the
// server clamps the floors and ignores a width outside 2-300 m (vision/render.js buildCtx). Anything that fingerprints a
// brief for caching (the photo context cache, the plan hash that decides whether a design is drawn again) must use these
// effective values, or typing 69 floors or 1000 m would rebuild the photo's layers and re-draw four paid images for a
// result identical to 13 floors and no width.
export const MAX_USER_FLOORS = 13; // what the studio accepts from the user; the page's MAX_FLOORS must match
export const MIN_WIDTH_M = 2, MAX_WIDTH_M = 300;

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** The floor count the brief asks for, as the server will use it (1..MAX_USER_FLOORS), or null when it asks for none. */
export function effectiveFloors(brief) {
  const fl = brief ? brief.floors : null;
  const fv = Math.trunc(num(fl !== null && typeof fl === 'object' ? fl.value : fl));
  return fv >= 1 ? Math.min(MAX_USER_FLOORS, fv) : null;
}

/** The width in metres the brief asks for, or null when it is missing or outside what the server accepts (it is ignored then). */
export function effectiveWidth(brief) {
  const uw = num(brief ? brief.width_m : null);
  return uw >= MIN_WIDTH_M && uw <= MAX_WIDTH_M ? uw : null;
}
