// Design brain: niche rules, style presets, design moves and an exact solver over the catalogue's products.
// Pure functions of (brief, catalogue, context): no I/O. Mirrors the Python `solve_variant` / `plan_finals` /
// `plan_reel`, including the order of floating-point operations, so the same brief picks the same products.
import { VARIANTS, VARIANT_LABEL } from './config.js';
import { catalogueProducts, catalogueSystem, SYSTEM_INFO } from './catalogue.js';
import { deltaE2000, rgbToLab } from './colour.js';
import { PyFloat, clamp, getPath, hexToRgb, newId, pyRound, stableHash } from './util.js';

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const arr = (x) => (Array.isArray(x) ? x : []);
const obj = (x) => (isObj(x) ? x : {});
const lc = (x) => String(x ?? '').toLowerCase();
const sysInfo = (k) => SYSTEM_INFO[k] || SYSTEM_INFO.acp;

export const STYLE_PRESETS = {
  modern: {
    direction: 'horizontal', joint_mm: 6, glass_pattern: 'ribbon', contrast: 'high', tier_shift: 0,
    max_materials: 3, glass_system: 'semi-structural', glass_tint: 'grey',
    prefers: { acp: 1.0, hpl: 0.6, aluminium: 0.7, metal: 0.5, stone: 0.3, pustone: 0.2, wood: 0.4, grc: 0.1, terracotta: 0.1 },
    caption: 'a crisp modern facade with long horizontal lines, flush panels and strong light-dark contrast',
  },
  contemporary: {
    direction: 'vertical', joint_mm: 10, glass_pattern: 'bays', contrast: 'medium', tier_shift: 0,
    max_materials: 3, glass_system: 'curtain', glass_tint: 'bronze',
    prefers: { wood: 1.0, aluminium: 0.9, terracotta: 0.8, stone: 0.6, acp: 0.6, hpl: 0.7, pustone: 0.5, grc: 0.5, metal: 0.6 },
    caption: 'a contemporary facade with a vertical rhythm of fins or battens and warm natural textures',
  },
  minimalist: {
    direction: 'horizontal', joint_mm: 4, glass_pattern: 'panel', contrast: 'low', tier_shift: 0,
    max_materials: 2, glass_system: 'structural', glass_tint: 'clear',
    prefers: { acp: 1.0, hpl: 0.8, stone: 0.5, grc: 0.4, pustone: 0.2, wood: 0.3, aluminium: 0.2, metal: 0.1, terracotta: 0.1 },
    caption: 'a minimalist facade in one calm material with very few joints and a single clean glazed panel',
  },
  premium: {
    direction: 'vertical', joint_mm: 20, glass_pattern: 'portal', contrast: 'medium', tier_shift: 1,
    max_materials: 3, glass_system: 'structural', glass_tint: 'bronze',
    prefers: { stone: 1.0, metal: 0.8, aluminium: 0.8, acp: 0.5, hpl: 0.6, wood: 0.6, terracotta: 0.5, grc: 0.6, pustone: 0.3 },
    caption: 'a premium facade with natural stone, deep shadow joints, metal detailing and a double-height glazed entrance',
  },
};

export const NICHES = {
  retail: { match: ['shop', 'retail', 'showroom', 'store', 'mall', 'outlet', 'boutique'], systems: { glass: 1.0, acp: 1.0, aluminium: 0.8, metal: 0.7, hpl: 0.6, stone: 0.5 }, glass_share: 'max', highlight_entrance: true, floors: 3, noun: 'retail showroom' },
  office: { match: ['office', 'corporate', 'commercial', 'it park', 'workspace', 'bank'], systems: { glass: 1.0, acp: 1.0, aluminium: 0.9, hpl: 0.6, metal: 0.6, stone: 0.5 }, glass_share: 'max', highlight_entrance: true, floors: 5, noun: 'office building' },
  hospitality: { match: ['hotel', 'resort', 'restaurant', 'cafe', 'hospitality', 'banquet', 'club'], systems: { stone: 1.0, wood: 0.9, metal: 0.8, aluminium: 0.7, terracotta: 0.7, acp: 0.5 }, glass_share: 'balanced', highlight_entrance: true, floors: 4, noun: 'boutique hotel' },
  institutional: { match: ['school', 'college', 'hospital', 'clinic', 'institution', 'university', 'temple', 'community'], systems: { acp: 1.0, hpl: 0.9, grc: 0.7, terracotta: 0.6, stone: 0.5, aluminium: 0.6 }, glass_share: 'balanced', highlight_entrance: true, floors: 4, noun: 'institutional building' },
  industrial: { match: ['factory', 'warehouse', 'industrial', 'plant', 'workshop', 'godown'], systems: { acp: 1.0, metal: 0.9, aluminium: 0.7, hpl: 0.5, glass: 0.5 }, glass_share: 'min', highlight_entrance: false, floors: 2, noun: 'industrial building' },
  residential: { match: ['home', 'house', 'villa', 'bungalow', 'residen', 'apartment', 'flat', 'duplex', 'row', 'independent'], systems: { wood: 1.0, stone: 0.9, acp: 0.8, pustone: 0.7, hpl: 0.7, terracotta: 0.6, aluminium: 0.6, glass: 0.5, grc: 0.4, metal: 0.3 }, glass_share: 'balanced', highlight_entrance: false, floors: 3, noun: 'family home' },
};

const DISLIKE_KEYS = {
  mirror: ['mirror', 'reflect'], gloomy: ['gloom', 'too dark', 'dark', 'dull'],
  loud: ['loud', 'flashy', 'bright colour', 'garish'], busy: ['busy', 'clutter', 'too many'],
  commercial: ['commercial', 'office look', 'corporate'], joints: ['joint', 'grid', 'lines'],
  heavy: ['heavy', 'bulky', 'massive'], overdone: ['overdone', 'ornate', 'too much'],
};

const LOOK_RULES = {
  warm: (f) => ((f.b > 8 || f.family === 'wood') ? 0.5 : -0.1),
  cool: (f) => ((f.b < 4 && f.C < 18) ? 0.4 : -0.1),
  natural: (f) => (['wood', 'stone', 'masonry'].includes(f.family) ? 0.6 : 0.0),
  earthy: (f) => ((['masonry', 'stone', 'wood'].includes(f.family) && f.b > 6) ? 0.6 : 0.0),
  bold: (f) => ((f.C > 25 || f.L < 30) ? 0.4 : 0.0),
  light: (f) => (f.L > 72 ? 0.5 : (f.L < 40 ? -0.3 : 0.0)),
  airy: (f) => (f.L > 72 ? 0.5 : 0.0),
  dark: (f) => (f.L < 40 ? 0.5 : 0.0),
  moody: (f) => (f.L < 40 ? 0.5 : 0.0),
  industrial: (f) => ((f.family === 'metal' || (f.C < 8 && f.L < 55)) ? 0.6 : 0.0),
  classic: (f) => (['stone', 'masonry'].includes(f.family) ? 0.6 : 0.0),
  traditional: (f) => (['stone', 'masonry'].includes(f.family) ? 0.6 : 0.0),
  sleek: (f) => ((f.kind === 'solid' && ['solid', 'metallic'].includes(f.finish)) ? 0.5 : 0.0),
};

const LOOK_SYSTEMS = {
  panel: ['acp', 'hpl'], acp: ['acp'], hpl: ['hpl'], stone: ['stone', 'pustone'], wood: ['wood', 'hpl'], timber: ['wood'],
  metal: ['metal', 'aluminium'], fin: ['aluminium'], louver: ['aluminium'], louvre: ['aluminium'], perforat: ['metal'],
  screen: ['metal'], terracotta: ['terracotta'], brick: ['terracotta'], grc: ['grc'], jaali: ['grc'], concrete: ['grc'],
};

export const GLASS_TINT_ID = { clear: 'GL-CLEAR', grey: 'GL-GREY', blue: 'GL-BLUE', bronze: 'GL-BRONZE', green: 'GL-GREEN' };
export const GLASS_SYSTEMS = ['curtain', 'semi-structural', 'structural', 'spider'];
export const SLOT_ZONES = ['upper', 'ground', 'parapet', 'entrance', 'columns', 'balcony'];

const txt = (...xs) => xs.filter((x) => x).map(String).join(' ').toLowerCase();

export function nicheFor(brief) {
  const p = obj(brief.purpose);
  const t = txt(p.type, p.subtype);
  for (const [k, n] of Object.entries(NICHES)) if (n.match.some((m) => t.includes(m))) return [k, n];
  return ['residential', NICHES.residential];
}

export function budgetTier(brief) {
  const b = obj(brief.budget);
  const t = b.tier;
  if (typeof t === 'number' && Number.isFinite(t) && !b.unsure) return Math.trunc(clamp(Math.trunc(t), 0, 3));
  return 1;
}

export function dislikes(brief) {
  const out = new Set();
  for (const a of arr(brief.avoid)) {
    const s = lc(a);
    for (const [k, keys] of Object.entries(DISLIKE_KEYS)) if (s.includes(k) || keys.some((x) => s.includes(x))) out.add(k);
  }
  return out;
}

export function productFeatures(p) {
  const lab = rgbToLab(hexToRgb(p.hex));
  const sysk = p.system || 'acp';
  const info = sysInfo(sysk);
  const tier = Math.trunc(Number(p.tier ?? 1));
  return {
    L: lab[0], a: lab[1], b: lab[2], C: Math.hypot(lab[1], lab[2]), lab, family: info[5], kind: p.kind || info[4],
    finish: p.finish ?? 'solid', tier: Number.isFinite(tier) ? tier : 1, system: sysk,
  };
}

const hexes = (xs) => arr(xs).filter((x) => typeof x === 'string' && /^#?[0-9a-fA-F]{6}$/.test(x));

/** The session's reel items, in display order. Stored as { items: {id: item}, order: [ids] }. */
export function reelItems(session) {
  const reel = obj((session || {}).reel);
  const items = reel.items || {};
  if (isObj(items)) {
    const order = Array.isArray(reel.order) && reel.order.length ? reel.order : Object.keys(items); // Python: `order or keys`
    return order.filter((k) => Object.hasOwn(items, k)).map((k) => items[k]);
  }
  return Array.isArray(items) ? [...items] : [];
}

export function designContext(brief, cat, session = null) {
  session = session || {};
  const [nk, niche] = nicheFor(brief);
  const refBrief = obj(brief.reference);
  const ref = (refBrief.id || refBrief.gallery_id) ? (obj(session.reference).read ?? null) : null;
  let transfer = refBrief.transfer;
  if (transfer === true || transfer === null || transfer === undefined) transfer = ['palette', 'materials', 'pattern'];
  else if (typeof transfer === 'string') transfer = [transfer];
  if (Array.isArray(transfer) && transfer.some((t) => t === 'framing' || t === 'vibe')) transfer = [...transfer, 'pattern'];
  const likes = new Set(), nots = new Set();
  const items = reelItems(session);
  for (const item of items) {
    const pids = Object.values(obj(obj(item.spec).slots)).filter((v) => v !== null && v !== undefined);
    if (item.reaction === 'like') pids.forEach((x) => likes.add(x));
    else if (item.reaction === 'not') pids.forEach((x) => nots.add(x));
  }
  // The designs this session already holds. Among exactly tied products the solver keeps these, so a re-plan (or a switch of
  // server) never swaps a product the customer already saw for an equally good one.
  const stored = {};
  for (const v of VARIANTS) { const sl = getPath(session, `finals.${v}.spec.slots`); if (isObj(sl)) stored[v] = sl; }
  return {
    niche_key: nk, niche, tier: budgetTier(brief), dislikes: dislikes(brief), reference: ref, stored,
    transfer: Array.isArray(transfer) ? transfer : [], likes, nots, adopted: obj(session.adopted), reel: items,
    seed: String(session._id || ''),
  };
}

function unary(p, f, slot, style, brief, ctx, catPalettes) {
  const sysk = f.system;
  let s = (style.prefers[sysk] ?? 0.2) + 0.6 * (ctx.niche.systems[sysk] ?? 0.3);
  const chosen = arr(brief.systems).filter(isObj).map((x) => x.key);
  if (chosen.length) s += chosen.includes(sysk) ? 1.4 : -0.8;
  if (ctx.reference && ctx.transfer.includes('materials')) {
    if (arr(ctx.reference.systems).map((x) => obj(x).key).includes(sysk)) s += 0.8;
  }
  if (style.tier_shift) s += 0.25 * f.tier;
  const col = obj(brief.colours);
  const targets = { base: [col.primary], ground: [col.secondary, col.primary], accent: [col.tertiary, col.secondary] }[slot];
  targets.filter(isObj).forEach((t, i) => {
    if (t.code && t.code === p.id) s += i === 0 ? 3.0 : 1.5;
    else if (t.hex) s -= deltaE2000(f.lab, rgbToLab(hexToRgb(t.hex))) / (i === 0 ? 14.0 : 28.0);
  });
  const pal = col.palette ? catPalettes.get(col.palette) : null;
  if (pal) {
    if (arr(pal.codes).includes(p.id)) s += 1.5;
    const hx = hexes(pal.c);
    if (hx.length) s -= Math.min(...hx.map((h) => deltaE2000(f.lab, rgbToLab(hexToRgb(h))))) / 30.0;
  }
  if (ctx.reference && ctx.transfer.includes('palette')) {
    const hx = hexes(ctx.reference.palette);
    if (hx.length) s -= Math.min(...hx.map((h) => deltaE2000(f.lab, rgbToLab(hexToRgb(h))))) / 25.0;
  }
  const fin = lc(brief.finish);
  if (fin && (f.finish.includes(fin) || (fin === 'natural' && ['wood', 'stone'].includes(f.family)))) s += 0.5;
  const specFin = lc(obj(obj(brief.specs)[sysk]).finish);
  if (specFin && f.finish.includes(specFin)) s += 0.4;
  for (const look of arr(brief.looks)) {
    const lk = lc(look);
    const rule = LOOK_RULES[lk];
    if (rule) s += rule(f);
    for (const [key, systems] of Object.entries(LOOK_SYSTEMS)) if (lk.includes(key) && systems.includes(sysk)) s += 0.9;
  }
  const d = ctx.dislikes;
  if (d.has('gloomy') && f.L < 40 && slot !== 'accent') s -= 1.2;
  if (d.has('loud') && f.C > 30) s -= 1.0;
  if (d.has('heavy') && ['stone', 'masonry'].includes(f.family) && slot === 'base') s -= 0.8;
  if (d.has('commercial') && f.family === 'metal') s -= 0.5;
  if (ctx.likes.has(p.id)) s += 0.8;
  if (ctx.nots.has(p.id)) s -= 1.0;
  if (slot === 'base' && ['fins', 'battens', 'baguette', 'perforated'].includes(f.kind)) s += style === STYLE_PRESETS.contemporary ? 0.2 : -0.4;
  if (slot === 'ground' && style !== STYLE_PRESETS.minimalist) {
    if (['stone', 'masonry'].includes(f.family)) s += 0.4;
    if (f.kind === 'perforated') s -= 0.4;
  }
  if (slot === 'accent' && f.family === 'stone') s -= 0.4;
  return s;
}

const NONE = -1;

/** What the solver may use for each wall slot of a design: the hard limits only (no ranking). Returns { cand: { base, ground,
 *  accent }, adopted: the idea the customer adopted for this design, or null, prods: every wall product — `cand` holds these
 *  same objects, which the solver relies on }. */
export function slotCandidates(variant, brief, cat, ctx, soft = false, move = null) {
  const style = STYLE_PRESETS[variant];
  const mv = move ? DESIGN_MOVES[move] : undefined;
  const prods = catalogueProducts(cat).filter((p) => p.system !== 'glass');
  const pins = soft ? {} : Object.fromEntries(Object.entries(obj(brief.swatches)).filter(([, v]) => v));
  const za = soft ? {} : obj(brief.zone_assignment);
  // STRICT_SYSTEMS (ctx.req, requirements.js): only the allowed wall systems, in every path below, and no extra price step
  // for the premium design.
  const req = ctx.req || null;
  const okSystem = (p) => !req || req.wallSystems.includes(p.system);
  const maxTier = budgetTier(brief) + 1 + (req ? 0 : style.tier_shift);
  let adopted = null;
  const rid = obj(ctx.adopted)[variant];
  if (rid) adopted = (arr(ctx.reel).find((i) => i.reel_id === rid) || {}).spec ?? null;

  const allowed = (p, slot, strict = true) => {
    if (adopted && obj(adopted.slots)[slot] === p.id) return true; // "Use this design" is an explicit pick
    if (!okSystem(p)) return false;
    if (strict && (p.tier ?? 1) > maxTier) return false;
    if (Object.hasOwn(pins, p.system) && pins[p.system] !== p.id) return false;
    const zoneSys = { base: za.upper, ground: za.ground, accent: za.entrance || za.parapet }[slot];
    if (strict && zoneSys && typeof zoneSys === 'string' && p.system !== zoneSys) return false;
    if (slot === 'base' && strict && !soft) {
      const chosen = arr(brief.systems).filter((x) => isObj(x) && x.key !== 'glass').map((x) => x.key);
      if (chosen.length && !chosen.includes(p.system)) return false;
    }
    return true;
  };

  const [featSlot, featSys, featKinds] = (mv && mv.feature) || [null, [], null];
  const carries = (p) => featSys.includes(p.system) && (!featKinds || featKinds.includes(p.kind || sysInfo(p.system)[4]));

  const cand = {};
  for (const slot of ['base', 'ground', 'accent']) {
    let c = prods.filter((p) => allowed(p, slot));
    // The fallback drops the price, pin and zone limits, never the strict systems: a system sold only above the budget wins.
    if (!c.length) { c = prods.filter((p) => allowed(p, slot, false)); if (!c.length) c = prods; }
    if (slot === featSlot) {
      const a = c.filter(carries);
      if (a.length) c = a; else { const b = prods.filter((p) => carries(p) && okSystem(p) && (!req || (p.tier ?? 1) <= maxTier)); if (b.length) c = b; }
    }
    cand[slot] = c;
  }
  return { cand, adopted, prods };
}

/** Exact search over (base, ground, accent) catalogue products. Returns up to topK specs, best first. `soft` (the
 *  reel) keeps the brief's systems, colours and looks as preferences but drops the hard limits; `move` steers products
 *  towards what can build that design move. */
export function solveVariant(variant, brief, cat, ctx, taken = null, topK = 1, soft = false, move = null) {
  const style = STYLE_PRESETS[variant];
  const mv = move ? DESIGN_MOVES[move] : undefined;
  const prefer = soft ? null : obj(ctx.stored)[variant] || null; // exact ties go to the design already stored for this variant
  const { cand, adopted, prods } = slotCandidates(variant, brief, cat, ctx, soft, move);
  // ctx.exclude (sticky picks, director.js): products the customer rejected are left out while something else can fill the slot.
  // Not from a design the customer chose with "Use this design".
  for (const slot of ctx.exclude && !adopted ? ['base', 'ground', 'accent'] : []) {
    const left = cand[slot].filter((p) => !ctx.exclude.has(p.id));
    if (left.length) cand[slot] = left;
  }
  const palMap = new Map(arr(cat.palettes).map((p) => [p.k, p]));
  const feats = new Map(prods.map((p) => [p.id, productFeatures(p)]));
  const U = {};
  for (const slot of Object.keys(cand)) U[slot] = Float64Array.from(cand[slot].map((p) => unary(p, feats.get(p.id), slot, style, brief, ctx, palMap)));
  taken = taken || [];
  for (const slot of ['base', 'ground', 'accent']) {
    cand[slot].forEach((p, i) => {
      for (const t of taken) {
        if (obj(t.slots)[slot] === p.id) U[slot][i] -= slot === 'base' ? 2.5 : 0.8;
        if (slot === 'base' && t.base_system === p.system) U[slot][i] -= 0.6;
      }
    });
  }
  if (mv) {
    for (const slot of ['base', 'ground', 'accent']) {
      const bias = obj(obj(mv.bias)[slot]);
      cand[slot].forEach((p, i) => {
        U[slot][i] += bias[p.system] ?? 0.0;
        const kind = feats.get(p.id).kind;
        if (slot === 'base' && mv.accent === 'required' && ['fins', 'battens', 'baguette', 'perforated'].includes(kind)
            && !obj(obj(mv.bias).base)[p.system]) U[slot][i] -= 1.0;
        if (slot === 'accent' && mv.panel_accent && ['fins', 'battens', 'baguette', 'perforated', 'jaali'].includes(kind)) U[slot][i] -= 1.2;
      });
    }
  }
  if (adopted) {
    for (const slot of ['base', 'ground', 'accent']) {
      cand[slot].forEach((p, i) => { if (obj(adopted.slots)[slot] === p.id) U[slot][i] += 6.0; });
    }
  }

  const B = cand.base, G = cand.ground, A = cand.accent;
  const nB = B.length, nG = G.length, nA = A.length + 1;
  const pidx = new Map(prods.map((p, i) => [p, i]));
  const ib = B.map((p) => pidx.get(p)), ig = G.map((p) => pidx.get(p)), ia = [...A.map((p) => pidx.get(p)), NONE];
  const Lb = B.map((p) => feats.get(p.id).L), Lg = G.map((p) => feats.get(p.id).L), La = [...A.map((p) => feats.get(p.id).L), NaN];
  const fb = B.map((p) => feats.get(p.id).family), fa = [...A.map((p) => feats.get(p.id).family), 'none'];
  const Ua = [...U.accent, 0.0];
  const c = (mv && mv.contrast) || style.contrast;
  const d = ctx.dislikes;
  const clip = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  // For each (base, ground) pair keep its best accent (exact ties go to the earlier catalogue entry; the Python
  // np.argsort left tie order to the numpy build, so it could differ between CPUs). The Python
  // loop skips repeated (base, ground) pairs when topK > 1, and for topK == 1 the global best is some pair's best, so
  // ranking the pairs is the same result without sorting the whole base x ground x accent tensor.
  const pairs = [];
  for (let b = 0; b < nB; b++) {
    for (let g = 0; g < nG; g++) {
      let bestA = -1, bestS = -Infinity, bestQ = -Infinity, bestPref = false;
      const pairPref = !!prefer && B[b].id === prefer.base && G[g].id === prefer.ground;
      for (let a = 0; a < nA; a++) {
        const none = ia[a] === NONE;
        let s = (U.base[b] + U.ground[g]) + Ua[a];
        const gap = Math.abs(Lb[b] - (none ? Lb[b] : La[a]));
        const gapG = Math.abs(Lb[b] - Lg[g]);
        if (c === 'high') {
          s += none ? -0.8 : clip((gap - 20) / 20, -1.0, 1.0);
          s += clip((gapG - 10) / 30, -0.3, 0.5);
        } else if (c === 'medium') {
          s += none ? -0.3 : ((gap >= 12 && gap <= 40) ? 0.6 : -0.4);
        } else {
          s += none ? 0.6 : (gap <= 12 ? 0.2 : -0.8);
        }
        const sameBg = ib[b] === ig[g];
        if (variant === 'minimalist') s += sameBg ? 1.0 : -0.3;
        else s += (sameBg ? -0.2 : 0.3) + (Lg[g] < Lb[b] ? 0.2 : 0.0);
        s += (fa[a] === fb[b] && !none && variant !== 'minimalist') ? -0.4 : 0.0;
        if (ia[a] === ib[b] && !none) s = -1e9;
        s += (ia[a] === ig[g] && !none) ? -0.3 : 0.0;
        const distinct = 1 + (sameBg ? 0 : 1) + ((!none && ia[a] !== ib[b] && ia[a] !== ig[g]) ? 1 : 0);
        if (distinct > style.max_materials) s = -1e9;
        if (d.has('busy')) s -= 0.6 * Math.max(0, distinct - 2);
        if (d.has('overdone')) s += none ? 0.4 : -0.2;
        if (mv && mv.accent === 'required') s += none ? -2.5 : 0.0;
        else if (mv && mv.accent === 'none') s += none ? 1.2 : -0.6;
        if (mv && mv.ground === 'distinct') s += sameBg ? -1.5 : 0.3;
        else if (mv && mv.ground === 'same') s += sameBg ? 1.0 : -0.4;
        const q = Math.round(s * 1e9); // scores that agree to 1e-9 are ties (last-bit noise differs between platforms)
        const accPref = pairPref && (a < A.length ? A[a].id : null) === (prefer.accent ?? null);
        if (q > bestQ || (q === bestQ && accPref && !bestPref)) { bestQ = q; bestS = s; bestA = a; bestPref = accPref; } // ties: the stored design, else the earlier catalogue entry
      }
      if (bestS >= -1e8) pairs.push({ b, g, a: bestA, s: bestS, q: bestQ, pref: bestPref ? 1 : 0, flat: (b * nG + g) * nA + bestA });
    }
  }
  pairs.sort((x, y) => (y.q - x.q) || (y.pref - x.pref) || (x.flat - y.flat));
  const out = [];
  for (const { b, g, a, s } of pairs) {
    if (out.length >= topK) break;
    const accent = a < A.length ? A[a] : null;
    out.push(buildSpec(variant, B[b], G[g], accent, brief, cat, ctx, s, mv ? move : null));
  }
  return out;
}

export function glassSystemName(s) {
  s = lc(s);
  if (!s) return null;
  if (s.includes('semi')) return 'semi-structural';
  if (s.includes('spider') || s.includes('point')) return 'spider';
  if (s.includes('curtain') || s.includes('unitis') || s.includes('unitiz') || s.includes('stick')) return 'curtain';
  if (s.includes('structural') || s.includes('frameless')) return 'structural';
  return null;
}

export function pickGlass(brief, style, cat, ctx) {
  const g = obj(brief.glass);
  let tint = g.tint;
  let appearance = g.appearance || (style.glass_tint !== 'clear' ? 'tinted' : 'clear');
  if (ctx.dislikes.has('mirror') && appearance === 'reflective') appearance = 'tinted';
  if (appearance === 'clear' && !tint) tint = 'clear';
  tint = tint || style.glass_tint;
  const glassProducts = arr(catalogueSystem(cat, 'glass').products);
  const pid = obj(brief.swatches).glass || GLASS_TINT_ID[tint] || 'GL-GREY';
  let prod = glassProducts.find((p) => p.id === pid) ?? null;
  if (!prod && glassProducts.length) prod = glassProducts[0];
  if (!prod) prod = { id: 'GL-GREY', name: 'Grey tinted glass', system: 'glass', hex: '#525a5f', tier: 1, kind: 'glass' };
  const subs = arr(brief.systems).filter((x) => isObj(x) && x.key === 'glass').map((x) => x.sub);
  subs.push(obj(obj(brief.specs).glass).system);
  const system = subs.map(glassSystemName).find((x) => x) || style.glass_system;
  let share = g.share || ctx.niche.glass_share;
  const looks = arr(brief.looks).map(lc).join(' ');
  const choseGlass = looks.includes('glass') || arr(brief.systems).some((x) => isObj(x) && x.key === 'glass');
  if (choseGlass && share === 'min' && !g.share) share = 'balanced';
  if (ctx.dislikes.has('commercial') && share === 'max') share = 'balanced';
  return [prod, appearance, system, share];
}

export function groovesFrom(brief) {
  const out = {};
  for (const [sysk, sp] of Object.entries(obj(brief.specs))) {
    if (!isObj(sp)) continue;
    const val = sp.groove || sp.joint || sp.joint_mm; // Python: groove or joint or joint_mm
    if (val === undefined || val === null) continue;
    const n = Number(val);
    if (Number.isFinite(n) && n > 0 && n <= 40) out[sysk] = new PyFloat(n); // Python: float(g)
  }
  return out;
}

const SUMMARY_NOUN = {
  acp: 'ACP', hpl: 'HPL', stone: 'stone', pustone: 'stone panels', grc: 'GRC', terracotta: 'terracotta',
  wood: 'battens', aluminium: 'fins', metal: 'screen', glass: 'glass',
};

function named(p) {
  const noun = SUMMARY_NOUN[p.system] || '';
  const name = p.name || '';
  return !noun || noun.toLowerCase().split(' ').some((w) => name.toLowerCase().includes(w)) ? name : `${name} ${noun}`;
}

export function specSummary(base, ground, accent, glass, pattern, direction) {
  const parts = [`${named(base)} above`];
  if (ground.id !== base.id) parts.push(`${ground.name} at ground floor`);
  if (accent) parts.push(`${accent.name} accents`);
  if (pattern !== 'none') {
    const word = { ribbon: 'ribbon bands', bays: 'vertical bays', panel: 'one clean panel', portal: 'a glazed entrance' }[pattern];
    parts.push(`${glass.name.toLowerCase()} in ${word}`);
  }
  return parts.join(', ') + `; ${direction} lines.`;
}

export function buildSpec(variant, base, ground, accent, brief, cat, ctx, score = 0.0, move = null) {
  const style = STYLE_PRESETS[variant];
  const [glass, appearance, gsys, share] = pickGlass(brief, style, cat, ctx);
  const mv = (move && DESIGN_MOVES[move]) || {};
  let direction = ['horizontal', 'vertical'].includes(brief.pattern) ? brief.pattern : (mv.direction || style.direction);
  if (ctx.reference && ctx.transfer.includes('pattern') && ['horizontal', 'vertical'].includes(ctx.reference.pattern)) {
    direction = !brief.pattern ? ctx.reference.pattern : direction;
  }
  const joint = !ctx.dislikes.has('joints') ? style.joint_mm : Math.max(3, Math.floor(style.joint_mm / 2));
  // With the requirements in the context (STRICT_SYSTEMS): no new glazing pattern when the customer kept the windows. With no
  // answer the niche's glass_share decides, as always ('min' = none).
  const pattern = share !== 'min' && !(ctx.req && ctx.req.glazing === 'none') ? style.glass_pattern : 'none';
  const hl = obj(brief.highlight);
  const entranceAccent = !!hl.entrance || ctx.niche.highlight_entrance || variant === 'premium';
  const crownAccent = !!hl.crown || variant === 'modern' || variant === 'premium';
  const acc = accent ? accent.id : null;
  const zones = {
    upper: 'base', ground: 'ground',
    parapet: acc && crownAccent ? 'accent' : 'base',
    entrance: acc && entranceAccent ? 'accent' : 'ground',
    columns: acc ? 'accent' : 'ground',
    balcony: acc && variant !== 'minimalist' ? 'accent' : 'base',
  };
  const slots = { base: base.id, ground: ground.id, accent: acc };
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const keepWalls = !!(ctx.req && ctx.req.keepWalls); // only glass was picked: the walls are not reclad
  const products = [], seen = new Set();
  for (const z of keepWalls ? [] : SLOT_ZONES) { // what is applied: a wall product that is not is not listed
    const pid = slots[zones[z]] || base.id;
    if (!seen.has(`${z}|${pid}`)) {
      seen.add(`${z}|${pid}`);
      products.push({ zone: z, code: pid, name: (byid.get(pid) || {}).name || pid });
    }
  }
  if (pattern !== 'none' || brief.existing_windows === 'replace') products.push({ zone: 'glass', code: glass.id, name: glass.name });
  const summary = specSummary(base, ground, accent, glass, pattern, direction);
  return {
    variant, label: VARIANT_LABEL[variant], score: pyRound(score, 3),
    move: mv.label ? move : null, move_label: mv.label ?? null,
    slots, zones, base_system: base.system,
    glass: { product: glass.id, appearance, system: gsys, share, pattern },
    layout: { direction, joint_mm: joint, grooves: groovesFrom(brief) },
    makeover: brief.makeover || 'replace', existing_windows: brief.existing_windows || 'keep',
    tier: ctx.tier, products,
    summary: mv.label ? `${mv.label}: ${summary}` : summary,
    ...(keepWalls ? { keep_walls: true } : {}),
  };
}

// ---------------------------------------------------------------- design moves
export const DESIGN_MOVES = {
  fins: {
    label: 'Vertical fins', direction: 'vertical', needs: ['aluminium', 'wood', 'terracotta'],
    styles: { contemporary: 1.0, premium: 0.6, modern: 0.4 },
    bias: { accent: { aluminium: 2.2, wood: 1.8, terracotta: 1.0 }, base: { acp: 0.4, hpl: 0.4 } },
    accent: 'required', looks: ['fin', 'louver', 'louvre', 'wood', 'timber'],
    feature: ['accent', ['aluminium', 'wood', 'terracotta'], ['fins', 'battens', 'baguette']],
    text: 'full-height vertical fins in {accent} between every column of windows, standing about 300 mm proud '
      + 'of the wall so they cast deep vertical shadows, over a calm wall of {base}. The fins are the design: '
      + 'from the street the building reads as one strong vertical rhythm.',
  },
  bands: {
    label: 'Floor bands', direction: 'horizontal', needs: null,
    styles: { modern: 1.0, minimalist: 0.4, contemporary: 0.3 },
    bias: { accent: { acp: 0.6, hpl: 0.5, grc: 0.4 } }, accent: 'required', contrast: 'high',
    panel_accent: true, looks: ['panel', 'acp', 'sleek', 'bold'],
    text: 'a continuous projecting band in {accent} at every floor slab, about 450 mm tall and 150 mm proud, '
      + 'running the full width of the building and around its corners; between the bands the wall is {base}, '
      + 'set back, so each floor of windows reads as one long horizontal ribbon with a sharp shadow line.',
  },
  frames: {
    label: 'Framed windows', direction: null, needs: null,
    styles: { modern: 0.8, premium: 0.8, minimalist: 0.3 },
    bias: { accent: { acp: 0.9, hpl: 0.5, aluminium: 0.3 } }, accent: 'required', contrast: 'high',
    panel_accent: true, looks: ['panel', 'acp', 'metal', 'bold'],
    text: 'a deep projecting box frame in {accent} around the windows, about 250 mm deep, grouping each window '
      + 'with the one above it so every pair reads as one tall framed bay; the wall around the frames is '
      + '{base}. The sculpted window boxes and their shadows are the design.',
  },
  grid: {
    label: 'Expressed grid', direction: null, needs: null,
    styles: { premium: 0.7, modern: 0.7, contemporary: 0.4 },
    bias: { accent: { grc: 0.8, stone: 0.6, acp: 0.5 } }, accent: 'required', avoid_if: ['busy', 'joints'],
    panel_accent: true, looks: ['stone', 'concrete', 'grc', 'classic'],
    text: "a bold structural grid: wide vertical pilasters at the building's columns and a beam at every slab "
      + 'edge, all in {accent} and projecting about 200 mm; each cell of the grid is filled with {base}, set '
      + 'back, with the windows inside it. The grid must read clearly over the whole renovated facade.',
  },
  block: {
    label: 'Two-tone massing', direction: null, needs: null,
    styles: { modern: 0.8, contemporary: 0.6 },
    bias: { accent: { acp: 0.8, hpl: 0.6 } }, accent: 'required', contrast: 'high', accent_ok: false,
    avoid_if: ['loud'], panel_accent: true, looks: ['bold', 'dark', 'moody', 'panel'],
    text: 'two interlocking volumes: one full-height vertical bay of the building (a corner or the stair-core '
      + 'side) clad in {accent}, the main body in {base}, separated by a slim recessed shadow gap, with the '
      + 'colour change wrapping over the parapet. Bold, asymmetric colour blocking: the outline stays '
      + 'exactly as it is, the colour alone makes its proportions read differently.',
  },
  screen: {
    label: 'Perforated screen', direction: null, needs: ['metal', 'grc'],
    styles: { contemporary: 0.8, premium: 0.7 },
    bias: { accent: { metal: 2.2, grc: 1.8 } }, accent: 'required', avoid_if: ['busy'],
    feature: ['accent', ['metal', 'grc'], null], looks: ['perforat', 'screen', 'jaali', 'metal'],
    text: 'a second skin of {accent} screen panels standing about 400 mm off the solid wall areas, the stair '
      + 'core and the parapet, leaving every window clear; behind and around it the wall is {base}. The '
      + 'screen covers large solid parts of the facade, so its pattern and soft shadows read at a glance.',
  },
  plinth: {
    label: 'Stone base & portal', direction: null, needs: ['stone', 'pustone'],
    styles: { premium: 1.0, contemporary: 0.4 },
    bias: { ground: { stone: 2.0, pustone: 1.6 }, accent: { aluminium: 0.6, metal: 0.5 } },
    ground: 'distinct', accent_ok: false, avoid_if: ['heavy'], looks: ['stone', 'classic', 'natural'],
    feature: ['ground', ['stone', 'pustone'], null],
    text: 'a heavy base: the ground floor clad in {ground} with deep shadow joints and a tall portal framing '
      + 'the entrance; above it the upper floors are light and calm in {base} with slim joints, finished by a '
      + 'crisp crown band in {accent} at the parapet.',
  },
  baguettes: {
    label: 'Terracotta baguettes', direction: 'horizontal', needs: ['terracotta'],
    styles: { contemporary: 1.0, premium: 0.5 },
    bias: { accent: { terracotta: 2.4 }, base: { terracotta: 0.8 } }, accent: 'required',
    feature: ['accent', ['terracotta'], null], looks: ['terracotta', 'brick', 'earthy', 'warm'],
    text: 'closely spaced horizontal {accent} baguettes over the solid wall between and beside the windows, '
      + 'warm and textured, with the window surrounds and the parapet edge in {base}. Rich warm texture '
      + 'over most of the facade.',
  },
  monolith: {
    label: 'Monolithic calm', direction: null, needs: null,
    styles: { minimalist: 1.0, premium: 0.3 },
    bias: { base: { acp: 0.6, hpl: 0.5, stone: 0.4 } }, accent: 'none', ground: 'same', accent_ok: false,
    looks: ['sleek', 'light', 'airy'],
    text: 'one calm material over the whole facade, {base}, as large-format panels with almost invisible '
      + 'joints; every window sits in a deep, sharp-edged reveal with a slim dark metal surround, so the '
      + 'building reads as one carved solid. No bands, no fins, no second colour.',
  },
  timber: {
    label: 'Warm timber bays', direction: 'vertical', needs: ['wood', 'hpl'],
    styles: { contemporary: 0.9, minimalist: 0.5 },
    bias: { accent: { wood: 2.2, hpl: 1.0 }, base: { acp: 0.4 } }, accent: 'required',
    feature: ['accent', ['wood', 'hpl', 'aluminium', 'acp'], ['wood', 'battens']],
    looks: ['wood', 'timber', 'warm', 'natural'],
    text: '{accent} timber-look battens lining the recessed parts of the facade, the balcony fronts, the '
      + 'soffits and the wall between windows on alternate bays; the rest of the wall is a light, smooth '
      + '{base}. Warm wood glowing against a calm light wall.',
  },
};
export const MOVE_SHOWN_PENALTY = 3.0;

export function moveFit(mid, brief, ctx, strict) {
  const mv = DESIGN_MOVES[mid];
  const chosen = new Set(arr(brief.systems).filter(isObj).map((x) => x.key));
  chosen.delete('glass'); chosen.delete(undefined); chosen.delete(null);
  const needs = new Set(mv.needs || []);
  if (ctx.req && needs.size && ![...needs].some((k) => ctx.req.moveSystems.includes(k))) return null; // STRICT_SYSTEMS
  const accentOnly = (brief.makeover || '') === 'accent';
  const inter = (a, b) => [...a].some((x) => b.has(x));
  if (strict && needs.size && chosen.size && !inter(needs, chosen)) return null;
  if (strict && accentOnly && mv.accent_ok === false) return null;
  const nsys = ctx.niche.systems;
  let s = needs.size ? 0.8 * Math.max(...[...needs].map((k) => nsys[k] ?? 0.2)) : 0.5;
  if (chosen.size && inter(needs, chosen)) s += 1.5;
  const looks = arr(brief.looks).map(lc).join(' ');
  if ((mv.looks || []).some((k) => looks.includes(k))) s += 1.2;
  let pat = ['horizontal', 'vertical'].includes(brief.pattern) ? brief.pattern : null;
  const ref = ctx.reference || {};
  const transfer = ctx.transfer || [];
  if (Object.keys(ref).length && transfer.includes('pattern') && !pat && ['horizontal', 'vertical'].includes(ref.pattern)) pat = ref.pattern;
  if (pat && mv.direction) s += mv.direction === pat ? 0.6 : -0.4;
  if (Object.keys(ref).length && transfer.includes('materials') && inter(needs, new Set(arr(ref.systems).map((x) => obj(x).key)))) s += 0.8;
  if ((mv.avoid_if || []).some((d) => ctx.dislikes.has(d))) s -= 2.0;
  if (ctx.dislikes.has('overdone') && mid === 'monolith') s += 0.6;
  if (accentOnly && mv.accent_ok === false) s -= 3.0;
  if ((ctx.move_likes || new Set()).has(mid)) s += 1.2;
  else if ((ctx.move_nots || new Set()).has(mid)) s -= 1.5;
  else if (strict && (ctx.move_seen || new Set()).has(mid)) s -= 0.8;
  return s;
}

/** itertools.permutations(items, r) in the same (lexicographic by position) order. */
export function* permutations(items, r) {
  const n = items.length;
  if (r > n) return;
  const used = new Array(n).fill(false);
  const cur = [];
  function* rec() {
    if (cur.length === r) { yield [...cur]; return; }
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      used[i] = true; cur.push(items[i]);
      yield* rec();
      cur.pop(); used[i] = false;
    }
  }
  yield* rec();
}

/** One distinct design move per variant: the best total fit where a variant only takes moves that suit it. */
export function chooseMoves(brief, ctx, strict, shown = null, fixed = null, seed = '') {
  shown = [...(shown || [])];
  fixed = Object.fromEntries(Object.entries(fixed || {}).filter(([v, m]) => Object.hasOwn(DESIGN_MOVES, m) && VARIANTS.includes(v)));
  const fixedMoves = new Set(Object.values(fixed));
  const fits = new Map();
  for (const mid of Object.keys(DESIGN_MOVES)) {
    const f = moveFit(mid, brief, ctx, strict);
    if (f === null || fixedMoves.has(mid)) continue;
    const jitter = (parseInt(stableHash([seed, mid]).slice(0, 6), 16) / 0xFFFFFF - 0.5) * 0.6;
    fits.set(mid, f + jitter - MOVE_SHOWN_PENALTY * shown.filter((m) => m === mid).length);
  }
  const free = VARIANTS.filter((v) => !Object.hasOwn(fixed, v));
  let best = null, bestS = -1e9;
  const keys = [...fits.keys()];
  for (const strictStyles of [true, false]) {
    for (const perm of permutations(keys, Math.min(free.length, keys.length))) {
      let s = 0.0, ok = true;
      for (let i = 0; i < Math.min(free.length, perm.length); i++) {
        const w = DESIGN_MOVES[perm[i]].styles[free[i]] ?? 0.0;
        if (strictStyles && w <= 0) { ok = false; break; }
        s += fits.get(perm[i]) + 1.5 * w;
      }
      if (ok && s > bestS) { best = perm; bestS = s; }
    }
    if (best !== null) break;
  }
  const out = { ...fixed };
  free.forEach((v, i) => { if (best && i < best.length) out[v] = best[i]; });
  let top = 'bands';
  if (fits.size) { let bv = -Infinity; for (const [k, v] of fits) if (v > bv) { bv = v; top = k; } }
  for (const v of VARIANTS) if (!(v in out)) out[v] = top; // fewer usable moves than variants: repeat the best
  return out;
}

/** The reactions on reel ideas, as design moves (a heart on a fins idea favours fins). */
export function moveCtx(ctx) {
  const likes = new Set(), nots = new Set(), seen = new Set();
  for (const item of arr(ctx.reel)) {
    const mid = item.move || obj(item.spec).move;
    if (mid && item.reaction === 'like') likes.add(mid);
    else if (mid && item.reaction === 'not') nots.add(mid);
    else if (mid) seen.add(mid);
  }
  return { ...ctx, move_likes: likes, move_nots: nots, move_seen: new Set([...seen].filter((m) => !likes.has(m) && !nots.has(m))) };
}

const isUpper = (s) => s.toLowerCase() !== s.toUpperCase() && s === s.toUpperCase();

export function phrase(p) {
  if (!p) return 'a slim dark bronze metal trim';
  let label = (SYSTEM_INFO[p.system] || ['cladding'])[0];
  if (!isUpper(label.slice(0, 3))) label = label[0].toLowerCase() + label.slice(1);
  return `${p.name} (${label}, ${String(p.hex ?? '').toUpperCase()})`;
}

/** The design move as a prompt line, with the spec's own products filled in. */
export function moveText(spec, cat) {
  const mv = DESIGN_MOVES[spec.move || ''];
  if (!mv || spec.keep_walls) return null; // a design move is a way of cladding the walls
  if (spec.scoped && mv.feature && !spec.scoped.slots.includes(mv.feature[0])) return null; // its main part is not being changed
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const slots = obj(spec.slots);
  const base = byid.get(slots.base);
  const ground = byid.get(slots.ground) || base;
  const accent = byid.get(slots.accent || '');
  const fill = { base: phrase(base), ground: phrase(ground), accent: phrase(accent) };
  return `Design idea, ${mv.label.toLowerCase()}: ` + mv.text.replace(/\{(base|ground|accent)\}/g, (_, k) => fill[k]);
}

export const AVOID_WORDS = {
  mirror: 'too much mirror glass', gloomy: 'a dark, gloomy look', loud: 'loud or flashy colours', busy: 'busy patterns',
  commercial: 'an overly commercial look', joints: 'cluttered joints', heavy: 'heavy, blocky massing', overdone: 'too many materials',
};
export const NOTES_MAX = 400;

/** The user's own words, safe to quote inside a prompt: one line, no control characters or double quotes. */
export function cleanNote(text, n = NOTES_MAX) {
  let s = String(text || '').replace(/[\x00-\x1f\x7f]+/g, ' ');
  s = s.replaceAll('"', "'").replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, n).join('').trimEnd();
}

export function clientLines(brief) {
  const out = [];
  const avoid = [];
  for (const a of arr(brief.avoid)) {
    const w = AVOID_WORDS[lc(a)] || cleanNote(a, 60);
    if (w && !avoid.includes(w)) avoid.push(w);
  }
  if (avoid.length) out.push('The client wants to avoid: ' + avoid.slice(0, 8).join('; ') + '.');
  const notes = cleanNote(brief.notes);
  if (notes) out.push(`The client's own request, follow it wherever it fits the rules below: "${notes}"`);
  return out;
}

// ---------------------------------------------------------------- candidate pools (v3 plan, Phase 4)

const BOLD_KINDS = new Set(['fins', 'battens', 'baguette', 'perforated', 'jaali']);
export const POOL_SIZE = 6;

/** A candidate the art director may choose: at most three wall materials and at most one bold pattern. (Allowed systems and the
 *  price tier are already held by the solver.) */
export function keepsRules(spec, cat) {
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const used = [...new Set(Object.values(spec.slots).filter(Boolean))];
  const bold = used.filter((id) => { const p = byid.get(id); return p && BOLD_KINDS.has(productFeatures(p).kind); });
  return used.length <= 3 && bold.length <= 1;
}

/** The solver's pick for a design, as the art director chose it. `ctx.picks` = { variant: index into that variant's pool },
 *  `ctx.art` = { variant: { title, why } }. */
function picked(pool, v, ctx) {
  const spec = pool[(ctx.picks || {})[v] || 0] || pool[0];
  const art = (ctx.art || {})[v];
  return art ? { ...spec, title: art.title, why: art.why } : spec;
}

/** Two designs the customer would call the same: the same design move, or the same wall products. */
export const sameDesign = (a, b) => (!!a.move && a.move === b.move) || ['base', 'ground', 'accent'].every((k) => (a.slots[k] ?? null) === (b.slots[k] ?? null));

/** Whether a stored design could still be built under this brief: its products are in the catalogue and the solver may use
 *  them for their slots, and its design move is still usable. Preferences (likes, colours) are not limits. */
export function stillBuildable(spec, variant, brief, cat, ctx) {
  if (spec.move && !(Object.hasOwn(DESIGN_MOVES, spec.move) && moveFit(spec.move, brief, moveCtx(ctx), true) !== null)) return false;
  const { cand } = slotCandidates(variant, brief, cat, ctx, false, spec.move || null);
  return ['base', 'ground', 'accent'].every((slot) => {
    const id = obj(spec.slots)[slot] ?? null;
    return id === null ? slot === 'accent' : cand[slot].some((p) => p.id === id);
  });
}

/** A stored design planned again from the same products and move, so that what the brief says today applies to it. Planning
 *  it from an unchanged brief gives the same plan hash: it is not rendered again. */
export function rebuildSpec(stored, variant, brief, cat, ctx) {
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const { base, ground, accent } = stored.slots;
  const spec = buildSpec(variant, byid.get(base), byid.get(ground), accent ? byid.get(accent) : null, brief, cat, ctx, Number(stored.score) || 0, stored.move || null);
  return stored.title ? { ...spec, title: stored.title, why: stored.why } : spec;
}

function finalChoices(brief, cat, ctx) {
  ctx = moveCtx(ctx);
  const fixed = Object.fromEntries(Object.entries(obj(ctx.kept)).map(([v, s]) => [v, s.move])); // kept designs hold their move
  for (const [v, rid] of Object.entries(obj(ctx.adopted))) {
    const item = arr(ctx.reel).find((i) => i.reel_id === rid);
    if (item && item.move) fixed[v] = item.move;
  }
  return { ctx, moves: chooseMoves(brief, ctx, true, null, fixed, ctx.seed || '') };
}

/** For each of the four designs, up to POOL_SIZE candidates on its design move, best first. Each design avoids the products of
 *  the solver's top picks for the ones before, so the first candidate is today's pick unless a rule removes it. An adopted
 *  idea ("Use this design") is the customer's own pick: its design has no other candidates.
 *  The designs the session already holds are left out of the context: their tie preference would reorder the candidates after
 *  the first plan, so the same brief would look like a new question and be asked (and drawn) again.
 *  `ctx.kept` = { variant: spec }: designs that stay (sticky picks). They get no pool, and the others avoid repeating them. */
export function candidatePool(brief, cat, ctx) {
  const c = finalChoices(brief, cat, { ...ctx, stored: {} });
  const kept = obj(c.ctx.kept);
  const pool = {}, taken = Object.values(kept);
  for (const v of VARIANTS) {
    if (kept[v]) continue;
    const ranked = solveVariant(v, brief, cat, c.ctx, taken, POOL_SIZE, false, c.moves[v]);
    if (!ranked.length) throw new Error(`the catalogue has no product that can build the ${v} design`);
    const ok = obj(c.ctx.adopted)[v] ? [] : ranked.filter((s) => keepsRules(s, cat));
    const list = ok.length ? ok : [ranked[0]];
    const unlike = list.filter((s) => !Object.values(kept).some((k) => sameDesign(s, k)));
    pool[v] = unlike.length ? unlike : list;
    taken.push(ranked[0]);
  }
  return pool;
}

export function planFinals(brief, cat, ctx) {
  if (ctx.picks) {
    const pool = candidatePool(brief, cat, ctx);
    return Object.fromEntries(VARIANTS.map((v) => [v, obj(ctx.kept)[v] || picked(pool[v], v, ctx)]));
  }
  const c = finalChoices(brief, cat, ctx);
  const specs = {}, taken = [];
  for (const v of VARIANTS) {
    const s = solveVariant(v, brief, cat, c.ctx, taken, 1, false, c.moves[v])[0];
    if (!s) throw new Error(`the catalogue has no product that can build the ${v} design`);
    specs[v] = s;
    taken.push(s);
  }
  return specs;
}

export function visualFamily(p) {
  const f = productFeatures(p);
  if (f.family === 'wood' || f.kind === 'wood' || lc(p.finish).includes('wood')) return 'wood';
  if (['stone', 'masonry', 'metal'].includes(f.family)) return f.family;
  return f.L > 68 ? 'panel-light' : (f.L < 40 ? 'panel-dark' : 'panel-mid');
}

export function reelSwatches(spec, byid) {
  const out = [], seen = new Set();
  for (const slot of ['base', 'ground', 'accent']) {
    const pid = spec.slots[slot];
    if (pid && !seen.has(pid) && byid.has(pid)) { seen.add(pid); out.push({ name: byid.get(pid).name, hex: byid.get(pid).hex }); }
  }
  const g = byid.get(spec.glass.product);
  if (g && spec.glass.pattern !== 'none') out.push({ name: g.name, hex: g.hex });
  return out;
}

/** The ideas' candidates, one list per style: first the solver's own pick (the most unlike the ones before it), then the rest
 *  of that style's best. */
function reelChoices(brief, cat, ctx, taken, shown, seed) {
  ctx = moveCtx(ctx);
  const rctx = { ...ctx, likes: new Set(), nots: new Set(), adopted: {}, stored: {} };
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  taken = (taken || []).filter(Boolean);
  const moves = chooseMoves(brief, ctx, false, shown, null, seed);
  const chosen = [], out = [];
  for (const v of VARIANTS) {
    const pool = solveVariant(v, brief, cat, rctx, taken, 8, true, moves[v]);
    if (!pool.length) continue;
    const famUsed = chosen.map((c) => visualFamily(byid.get(c.slots.base)));
    const lUsed = chosen.map((c) => productFeatures(byid.get(c.slots.base)).L);
    const pickScore = (s) => {
      const b = byid.get(s.slots.base);
      let pen = famUsed.includes(visualFamily(b)) ? 3.0 : 0.0;
      if (lUsed.length) pen += Math.min(...lUsed.map((L) => Math.abs(productFeatures(b).L - L))) < 10 ? 1.0 : 0.0;
      return s.score - pen;
    };
    let best = pool[0], bs = pickScore(pool[0]);
    for (const s of pool.slice(1)) { const sc = pickScore(s); if (sc > bs) { best = s; bs = sc; } }
    chosen.push(best);
    taken.push(best);
    out.push({ v, ranked: [best, ...pool.filter((s) => s !== best)] });
  }
  return out;
}

/** The art director's candidates for a round of ideas: { style: [specs, the solver's pick first] }. */
export function reelPool(brief, cat, ctx, taken = null, shown = null, seed = '') {
  return Object.fromEntries(reelChoices(brief, cat, ctx, taken, shown, seed)
    .map(({ v, ranked }) => [v, [ranked[0], ...ranked.slice(1).filter((s) => keepsRules(s, cat))].slice(0, POOL_SIZE)]));
}

/** Four inspiration ideas, one per style, each on a different design move. `taken`: specs already on screen, whose
 *  products are avoided; `shown`: their moves, which a new round avoids too. With `ctx.picks` (the art director) each style
 *  takes its picked candidate from reelPool(). */
export function planReel(brief, cat, ctx, taken = null, shown = null, seed = '') {
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  let chosen;
  if (ctx.picks) {
    const pool = reelPool(brief, cat, ctx, taken, shown, seed);
    chosen = Object.keys(pool).map((v) => picked(pool[v], v, ctx));
  } else chosen = reelChoices(brief, cat, ctx, taken, shown, seed).map((c) => c.ranked[0]);
  return chosen.map((s) => {
    let b = byid.get(s.slots.base);
    const mv = DESIGN_MOVES[s.move || ''] || {};
    const lead = mv.accent === 'required' ? s.slots.accent : (mv.ground === 'distinct' ? s.slots.ground : null);
    b = byid.get(lead || '') || b;
    const label = `${s.move_label || VARIANT_LABEL[s.variant]} · ${b.name}`;
    return {
      reel_id: newId('reel'), label: Array.from(label).slice(0, 64).join(''), summary: s.summary, style: s.variant,
      style_label: VARIANT_LABEL[s.variant], swatches: reelSwatches(s, byid), move: s.move, spec: s, status: 'queued', reaction: null,
      ...(s.title ? { title: s.title, why: s.why } : {}),
    };
  });
}
