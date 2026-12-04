// What the customer asked for, in one place (v3 plan, Phase 4): which cladding systems may be used, whether new glazing is
// asked for, which wall slots may change, and what must stay as it is. Pure: reads the brief, the photo read and the reel
// reactions. Used by the strict product filter (STRICT_SYSTEMS), the art director and the scoped prompts (SCOPED_PROMPTS).
import { budgetTier, cleanNote, designContext, nicheFor } from './design.js';
import { floorPhrase, ZONE_WORDS } from './prompts.js';

/** With no system picked, a niche's systems at least this likely are allowed. */
export const NICHE_WEIGHT = 0.5;
const SLOTS = ['base', 'ground', 'accent'];
const ZONE_SLOTS = { upper: 'base', ground: 'ground', parapet: 'accent', entrance: 'accent', columns: 'accent', balcony: 'accent' };

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const obj = (x) => (isObj(x) ? x : {});
const arr = (x) => (Array.isArray(x) ? x : []);
const lc = (x) => String(x ?? '').toLowerCase();

/** { allowedSystems, wallSystems, moveSystems, glazing, slots, keepWalls, tier, niche, avoid, looks, colours, notes, liked, disliked, keep }.
 *
 *  - Cladding systems the customer picked are the only ones allowed; with none picked, the niche's likely ones.
 *  - `glazing`: 'replace' = new glass was asked for (new windows, the glass system, a glass share or a glass look); 'usual' =
 *    nothing was said, so the building type's usual glazing applies (the niche's glass_share); 'none' = the customer answered
 *    "keep them as they are" about the windows, the one thing that blocks new glass. The page sends `existing_windows` only
 *    once that question was answered. Which cladding systems were picked says nothing about glass.
 *  - `slots`: the wall slots that may change. Only glass picked = none (the walls stay as they are).
 *  - `wallSystems`: what the solver may use for the wall products (for glass only: the niche's, which are then not applied). */
export function requirementsFrom(brief, photoSummary, cat, ctx = designContext(brief || {}, cat)) {
  brief = obj(brief);
  const [nicheKey, niche] = nicheFor(brief);
  const known = new Set(arr(cat && cat.systems).filter((s) => arr(s.products).length).map((s) => s.key)); // systems that can be built
  const picked = arr(brief.systems).filter(isObj).map((x) => x.key).filter((k) => k && (!known.size || known.has(k)));
  const walls = picked.filter((k) => k !== 'glass');
  const keepWalls = picked.length > 0 && walls.length === 0;
  const windows = brief.existing_windows || null; // null: not answered
  const asked = windows === 'replace' || picked.includes('glass') || !!obj(brief.glass).share || arr(brief.looks).some((l) => lc(l).includes('glass'));
  // "Keep them as they are" blocks new glass, even next to a glass pick. Not when glass is all that was picked: with the walls
  // kept too there would be nothing left to design.
  const refused = windows === 'keep' && !keepWalls;
  const glazing = refused ? 'none' : asked ? 'replace' : 'usual';
  const wallSystems = walls.length ? [...new Set(walls)] : Object.entries(niche.systems).filter(([k, w]) => w >= NICHE_WEIGHT && k !== 'glass').map(([k]) => k);
  const allowedSystems = [...(keepWalls ? [] : wallSystems), ...(glazing === 'none' ? [] : ['glass'])];
  // The systems a design move may be built on: those sold within the price tier (one step above the budget). When none of the
  // allowed systems is, the customer's system wins over the budget.
  const maxTier = budgetTier(brief) + 1;
  const affordable = wallSystems.filter((k) => arr((arr(cat && cat.systems).find((s) => s.key === k) || {}).products).some((p) => (p.tier ?? 1) <= maxTier));
  const moveSystems = affordable.length ? affordable : wallSystems;

  const scope = obj(brief.scope);
  const mode = scope.mode || 'all';
  const floors = [...new Set(arr(scope.floors).map((i) => Math.trunc(Number(i))).filter(Number.isFinite))].sort((a, b) => a - b);
  const zones = arr(scope.zones).filter((z) => z in ZONE_SLOTS);
  let slots = [...SLOTS];
  if (mode === 'floors' && floors.length && !floors.includes(0)) slots = slots.filter((s) => s !== 'ground');
  if (mode === 'zones' && zones.length) slots = slots.filter((s) => zones.some((z) => ZONE_SLOTS[z] === s));
  if (brief.makeover === 'accent') slots = ['accent'];
  if (keepWalls) slots = [];

  // What must not change, in words the prompt can use.
  const keep = [];
  const floorValue = isObj(brief.floors) ? brief.floors.value : brief.floors;
  const total = Math.trunc(Number(obj(photoSummary).floors) || Number(floorValue) || 0);
  if (mode === 'floors' && floors.length && total) {
    const rest = Array.from({ length: total }, (_, i) => i).filter((i) => !floors.includes(i));
    if (rest.length) keep.push(floorPhrase(rest));
  }
  if (mode === 'zones' && zones.length) keep.push(`every part of the building except ${zones.map((z) => ZONE_WORDS[z]).join(', ')}`);
  if (keepWalls) keep.push('the existing walls and their finish');
  else if (brief.makeover === 'accent') keep.push('the existing wall finish and colour');
  if (glazing === 'none') keep.push('every window and door as it is');
  else keep.push('the position and size of every window and door opening');
  keep.push('the neighbouring buildings, sky, trees and street');

  return {
    allowedSystems, wallSystems, moveSystems, glazing, slots, keepWalls, tier: budgetTier(brief), niche: nicheKey,
    avoid: [...(ctx.dislikes || [])], looks: arr(brief.looks).map(String), colours: obj(brief.colours), notes: cleanNote(brief.notes),
    liked: [...(ctx.likes || [])], disliked: [...(ctx.nots || [])], keep,
  };
}

/** designContext(), and with `strict` (STRICT_SYSTEMS) the requirements the solver then holds to. */
export function planContext(brief, cat, session = null, strict = false) {
  const ctx = designContext(brief, cat, session);
  if (strict) ctx.req = requirementsFrom(brief, obj((session || {}).photo).summary, cat, ctx);
  return ctx;
}

/** The spec as the prompts should read it (SCOPED_PROMPTS): only the wall slots and glazing the requirements put in scope, and
 *  the keep list. A copy: the stored spec keeps all its products, and the price estimate does not change. */
export const scopedSpec = (spec, req) => ({ ...spec, scoped: { slots: req.slots, glazing: req.glazing, keep: req.keep } });

/** scopedSpec() from this session's brief and photo read. */
export function scopedFor(spec, brief, sess, cat) {
  return scopedSpec(spec, requirementsFrom(brief || {}, obj((sess || {}).photo).summary, cat, designContext(brief || {}, cat, sess)));
}
