// Prompt compiler: deterministic text, the language model never names products. Port of the Python compile_* functions;
// the JSON rows inside the prompts use Python's json.dumps formatting so the text is the same, character for character.
import { catalogueProducts, catalogueSystem, SYSTEM_INFO } from './catalogue.js';
import { env } from './config.js';
import { STYLE_PRESETS, clientLines, moveText } from './design.js';
import { GLASS_WHERE, layoutFor, moduleOf } from './vision/compose.js';
import { pyJson } from './util.js';
import { log } from './log.js';

const dumps = (o) => pyJson(o, { sortKeys: false, ascii: false });
/** The keep line of a scoped spec (SCOPED_PROMPTS), naming the photo the way the prompt does. */
const keepLines = (spec, image) => (spec.scoped && spec.scoped.keep.length ? [`Keep exactly as in ${image}: ${spec.scoped.keep.join('; ')}.`] : []);

// Mark visitor-provided lines so the last catalogue-ID guard never rewrites them.
const visitorLines = (brief) => clientLines(brief || {}).map((text) => ({ text }));
function guardedPrompt(lines, cat, guard = {}) {
  const ids = catalogueProducts(cat).map((p) => p.id).filter((id) => typeof id === 'string' && id.length)
    .sort((a, b) => b.length - a.length).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = ids.length ? new RegExp(ids.join('|'), 'gi') : null;
  let stripped = false;
  const text = lines.map((line) => {
    if (typeof line !== 'string') return line.text;
    if (!pattern) return line;
    return line.replace(pattern, () => { stripped = true; return ' '; });
  }).join('\n');
  if (stripped && !guard.logged) { guard.logged = true; log.warn('prompt_id_stripped'); }
  return text;
}

/** Which wording the renovation prompts use: 'v2' is the original text, 'v3' asks for a re-clad that keeps the building as it
 *  is (v3 plan, Phase 5). `kind` is 'reel' for ideas, anything else is a design. In order: the kind's own setting
 *  (PROMPT_VERSION_REEL, PROMPT_VERSION_FINAL), then PROMPT_VERSION, then the kind's default. The compilers take the answer as
 *  an option and default to v2. */
export function promptVersion(kind) {
  const own = kind === 'reel' ? 'PROMPT_VERSION_REEL' : 'PROMPT_VERSION_FINAL';
  return env(own, env('PROMPT_VERSION', env(own))).trim().toLowerCase() === 'v3' ? 'v3' : 'v2';
}

// v3's opening, the same for ideas and designs: what to change, and what must not.
const RECLAD = "Re-clad only the parts listed below with the products shown. Keep the building's shape, its floors, and every window, "
  + 'door and balcony exactly where they are.';
// v3 designs only (the user's sentence, 2026-12-06): the model tended to wall in open floors of unfinished buildings.
// "with their railings" is the user's second wording: with the first the small balconies lost their railings.
// The third wording (2026-12-06, the user's): an open ground floor on columns counts as an open floor, so it is named too.
const KEEP_OPEN = 'Keep open terraces and balconies open, with their railings, and keep an open ground floor on columns open; '
  + 'do not enclose any of them with glass or walls.';
const num = (x) => (Number.isInteger(x) ? String(x) : String(x)); // Python prints 12.0 for a float; the port prints 12

// A glass-only pick (spec.keep_walls) changes the glazing and nothing else. The styles' own captions name materials (fins or battens,
// natural stone, a double-height glazed entrance), and a model draws what a caption names. So for such a spec the v3 prompts name
// glass only and say that nothing else changes. v2 stays byte for byte what it was (the prompts-v2 fixture is the baseline of the
// review runs): the ideas, which run on v2 by default, keep the style caption until they move to v3.
const GLASS_MOOD = {
  modern: 'a crisp modern look, with long horizontal glazing lines and strong light-dark contrast',
  contemporary: 'a light, warm contemporary look, with generous glazed bays',
  minimalist: 'a calm minimalist look, with a single clean glazed panel',
  premium: 'a refined premium look, with deep-framed glazing',
};
const glassMood = (spec) => GLASS_MOOD[spec.variant] || 'a clean, well-proportioned look';
const GLASS_ONLY_RULE = 'nothing else changes: add no fins, battens, louvres, screens, timber or stone';

export function productDesc(p, cat, layout, image = null) {
  const sysd = catalogueSystem(cat, p.system);
  const [mw, mh, kind] = moduleOf(p, sysd, layout);
  const label = (SYSTEM_INFO[p.system] || ['cladding'])[0];
  const fin = p.finish ?? 'solid';
  let s = image ? `${label.toLowerCase()} (as in image ${image}, ${fin} finish)` : `${p.name} ${label.toLowerCase()} (${String(p.hex).toUpperCase()}, ${fin} finish)`;
  if (['solid', 'wood', 'grc'].includes(kind)) s += `, ${Math.trunc(mw * 1000)} x ${Math.trunc(mh * 1000)} mm panels with ${num(layout.joint_mm)} mm dark recessed joints`;
  else if (kind === 'stone') s += `, ${Math.trunc(mw * 1000)} x ${Math.trunc(mh * 1000)} mm slabs in running bond with thin joints`;
  else if (['fins', 'battens', 'baguette'].includes(kind)) {
    const sp = { fins: 300, battens: 150, baguette: 120 }[kind];
    s += `, ${layout.direction} members at ${sp} mm centres casting soft shadows`;
  } else if (kind === 'perforated') s += ', fine round perforations over a dark backing';
  return s;
}

const ordinal = (n) => `${n}${(n % 100 >= 10 && n % 100 <= 20) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th')}`;

/** [0, 1, 2, 5] -> "the ground to 2nd floors and the 5th floor" (0 = ground floor, as the frontend numbers them). */
export function floorPhrase(idx) {
  idx = [...new Set(idx.map((i) => Math.trunc(Number(i))))].sort((a, b) => a - b);
  const name = (i) => (i === 0 ? 'ground' : ordinal(i));
  const runs = [];
  let start = null;
  idx.forEach((v, i) => {
    if (start === null) start = v;
    if (i === idx.length - 1 || idx[i + 1] !== v + 1) { runs.push([start, v]); start = null; }
  });
  const parts = runs.map(([a, b]) => (a === b ? `the ${name(a)} floor` : `the ${name(a)} to ${name(b)} floors`));
  return parts.length === 1 ? parts[0] : parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
}

export const ZONE_WORDS = {
  entrance: 'the entrance surround', columns: 'the columns', balcony: 'the balcony fronts',
  parapet: 'the parapet and roof edge', ground: 'the ground floor walls', upper: 'the upper floor walls',
};
export const REMOVE_WORDS = { wires: 'overhead wires and cable poles', vehicles: 'parked vehicles', people: 'people' };

export function reelRows(spec, cat, swatchImages = {}) {
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const rows = [];
  for (const [slot, where] of [['base', 'upper floors'], ['ground', 'ground floor'], ['accent', 'parapet, entrance and edges']]) {
    const pid = spec.keep_walls ? null : spec.slots[slot]; // only glass was picked (STRICT_SYSTEMS): the walls are not reclad
    const inScope = (s) => !spec.scoped || spec.scoped.slots.includes(s); // SCOPED_PROMPTS
    if (pid && inScope(slot) && (slot !== 'ground' || pid !== spec.slots.base || !inScope('base'))) {
      rows.push({ id: `${slot}_cladding`, desc: `${where}: ${productDesc(byid.get(pid), cat, layoutFor(spec, byid.get(pid)), swatchImages[pid])}` });
    }
  }
  const g = spec.glass;
  if (g.pattern !== 'none' && (!spec.scoped || spec.scoped.glazing !== 'none')) {
    const gp = byid.get(g.product) || { name: 'tinted glass' };
    rows.push({ id: 'glazing', desc: swatchImages[g.product] ? `${g.pattern} glazing as in image ${swatchImages[g.product]}, ${g.system} system` : `${g.pattern} glazing in ${gp.name.toLowerCase()}, ${g.system} system` });
  }
  return rows;
}

/** The materials the render applies, in words with their exact colours (no ground-floor row when it is not renovated). */
export function finalRows(spec, cat, groundInScope = true, swatchImages = {}) {
  const rows = reelRows(spec, cat, swatchImages);
  return groundInScope ? rows : rows.filter((r) => r.id !== 'ground_cladding');
}

/** One final design as an edit of the user's photo. scope: { mode, floors (selected indices), total (storeys), zones,
 *  box, keep_boxes }. */
export function compileFinalPrompt(spec, cat, scope, attempt = 0, swatchRows = null, remove = null, brief = null, { version = 'v2', swatchImages = {}, promptGuard = {} } = {}) {
  const style = STYLE_PRESETS[spec.variant];
  const mode = scope.mode || 'all';
  const total = Math.trunc(Number(scope.total) || 0);
  const sel = [...new Set((scope.floors || []).map((i) => Math.trunc(Number(i))))].sort((a, b) => a - b);
  const groundIn = mode !== 'floors' || sel.includes(0);
  const glassOnly = !!spec.keep_walls && version === 'v3';
  const lines = [version === 'v3'
    ? `Image 1 is a photograph of a real building. ${RECLAD} ${KEEP_OPEN} Show the same photograph of the main building `
      + '<renovate> after this work, as an architect\'s finished project photograph taken from exactly the same spot.'
    : 'ref_image_0 is a photograph of a real building. Show the same photograph after a professionally '
      + 'designed facade renovation of the main building <renovate>, as an architect\'s finished project '
      + 'photograph taken from exactly the same spot.'];
  if (mode === 'floors' && sel.length) {
    const rest = total ? Array.from({ length: total }, (_, i) => i).filter((i) => !sel.includes(i)) : [];
    let s = `Renovate only ${floorPhrase(sel)} of the main building`
      + (total ? ` (this building has ${total} storeys including the ground floor; floors are counted up from the ground floor)` : '') + '.';
    if (rest.length) s += ` Leave ${floorPhrase(rest)} exactly as in the photo, unchanged.`;
    lines.push(s);
  } else if (mode === 'zones' && scope.zones && scope.zones.length) {
    const words = scope.zones.filter((z) => z in ZONE_WORDS).map((z) => ZONE_WORDS[z]);
    // Python indexed words[0] and crashed (IndexError) when none of the zone names was known
    if (words.length) {
      lines.push('Renovate only ' + (words.length > 1 ? words.slice(0, -1).join(', ') + ' and ' + words[words.length - 1] : words[0])
        + ' of the main building. Everything else stays exactly as it is in the photo.');
    } else lines.push('Renovate the whole visible facade of the main building.');
  } else if (mode === 'mask') {
    lines.push('Renovate only the part of the main building inside <renovate>. Everything else stays exactly as it is in the photo.');
  } else lines.push('Renovate the whole visible facade of the main building.');
  const mk = spec.makeover || 'replace';
  if (spec.keep_walls) lines.push('Keep the existing wall finish and colour as they are; change only the glazing.');
  else if (mk === 'accent') {
    lines.push('Keep the existing wall finish and colour, and add the new materials as accents only: a crown '
      + 'band at the parapet, corner strips, slab-edge fascia bands, the entrance surround and the columns.');
  } else if (mk === 'overclad') lines.push('Clad over the existing walls with the new cladding system: flush, crisp edges and returns.');
  else lines.push('Replace the existing wall finish with the new cladding.');
  const mt = moveText(spec, cat);
  if (mt) lines.push(mt + ' This idea must be obvious at first glance; it is what makes this design different.');
  lines.push(glassOnly
    ? `Design concept: ${glassMood(spec)}. Make the glazing read clearly at a glance: clean glazing lines, slim dark frames and neat reveals.`
    : `${mt ? 'Mood' : 'Design concept'}: ${style.caption}. Make the ${mt ? 'idea' : 'concept'} `
    + 'read clearly at a glance: real material texture, crisp panel joints and edges, neat window surrounds '
    + 'and reveals, finished slab edges and soffits, a finished parapet'
    + (groundIn ? ' and a clean, well-detailed ground floor and entrance.' : '.'));
  lines.push('Facade elements:', dumps(finalRows(spec, cat, groundIn, swatchImages)));
  lines.push(...visitorLines(brief));
  const ew = spec.existing_windows || 'keep';
  if (ew === 'replace') lines.push('Replace the existing windows with the new glazing in the same openings, with slim dark frames.');
  else if (ew === 'frame') lines.push('Keep every window in place and add slim 80 mm metal frames around each opening.');
  else lines.push('Keep every window and door opening where it is, at its size, finished with neat reveals.');
  lines.push('Show the renovated part completed and cared for: remove scaffolding, bamboo poles, construction '
    + 'nets and sheeting, loose cables, debris and stains from it.');
  const gone = (remove || []).filter((r) => r in REMOVE_WORDS).map((r) => REMOVE_WORDS[r]);
  if (gone.length) lines.push('Also remove ' + gone.join(', ') + ' from the photo and continue the background naturally.');
  lines.push("Keep from the photo: the camera position, perspective, framing and light; the building's outline, "
    + 'height and number of floors; the position and size of every window, door and balcony; the '
    + 'neighbouring buildings, boundary walls, sky, trees and street'
    + ((remove || []).includes('people') || (remove || []).includes('vehicles') ? '.' : ', vehicles and people.'));
  lines.push('Rules: use only the listed materials and colours; no extra floors and no new openings except the '
    + `listed glass; ${glassOnly ? `${GLASS_ONLY_RULE}; ` : ''}no text, letters, numbers, logos or signage. A sharp, high-resolution `
    + 'architectural photograph in natural daylight, with real material texture, crisp joints, natural '
    + 'shadows and reflections consistent with the photo.');
  lines.push(...keepLines(spec, version === 'v3' ? 'image 1' : 'ref_image_0'));
  if (attempt >= 1) lines.push('Be strict: the camera, perspective, building outline and every opening stay exactly where they are in the photo.');
  const rows = [];
  if (scope.box) rows.push({ id: 'renovate', from: 'ref_image_0', src_bbox: scope.box, tgt_bbox: scope.box, desc: 'this part of the building, renovated as described' });
  (scope.keep_boxes || []).forEach((b, i) => rows.push({ id: `keep_${i + 1}`, from: 'ref_image_0', src_bbox: b, tgt_bbox: b, desc: 'neighbouring building, unchanged' }));
  rows.push(...(swatchRows || []));
  // The prose counts images from 1 ("image 1"); BFL's box rows name them from 0 (ref_image_0 is the first). Say it once.
  if (rows.length && (version === 'v3' || swatchRows?.length)) {
    const hasPhotoRow = rows.some((row) => row.from === 'ref_image_0');
    const hasSwatchRows = !!swatchRows?.length;
    lines.push('In the element rows below, ' + (hasPhotoRow ? 'ref_image_0 is image 1' : '')
      + (hasPhotoRow && hasSwatchRows ? '; ' : '')
      + (hasSwatchRows ? 'ref_image_1 and higher are images 2 and higher, the product samples' : '') + '.');
  }
  if (rows.length) lines.push('Elements, boxes as [top, left, bottom, right] on a 0-1000 grid of the photo: ' + dumps(rows));
  return guardedPrompt(lines, cat, promptGuard);
}

export function compileReelPrompt(spec, cat, niche, floors, brief = null, { promptGuard = {} } = {}) {
  const style = STYLE_PRESETS[spec.variant];
  const mt = moveText(spec, cat);
  return guardedPrompt([
    `Photorealistic architectural photograph of a ${floors}-storey ${niche.noun} in an Indian city, `
    + 'street-level eye-height view, soft daylight, 24 mm lens, the whole front facade in frame.',
    ...(mt ? [mt] : []),
    `Mood: ${style.caption}.`,
    'Facade elements:', dumps(reelRows(spec, cat)),
    ...visitorLines(brief),
    'No text, letters, logos, signage, people or watermarks. Real built materials only.',
  ], cat, promptGuard);
}

/** An inspiration image on the user's own photo: no masks or layout draft, so the prompt carries the structure rules
 *  itself. The design move leads, so the four ideas differ in composition, not only in colour. */
export function compileReelPhotoPrompt(spec, cat, brief = null, { version = 'v2', attempt = 0, swatchImages = {}, promptGuard = {} } = {}) {
  const style = STYLE_PRESETS[spec.variant];
  const glassOnly = !!spec.keep_walls && version === 'v3';
  const mt = moveText(spec, cat);
  return guardedPrompt([
    version === 'v3'
      ? `Image 1 is a photograph of a real building. ${RECLAD} Show the result as an architect's finished project photograph of the same building.`
      : 'Image 1 is a photograph of a real building. Show the same building after a complete, professionally '
        + "designed facade renovation, as an architect's finished project photograph.",
    'Keep from image 1: the camera position, perspective and framing; the building\'s outline, height and number '
    + 'of floors; the position and size of every window, door and balcony; the neighbouring buildings, sky, trees '
    + 'and street.',
    ...(mt ? [mt + ' This idea must be obvious at first glance; it is what makes this design different.'] : []),
    glassOnly
      ? `Design concept: ${glassMood(spec)}. Make the glazing read clearly at a glance: clean glazing lines, slim dark frames and neat reveals.`
      : `${mt ? 'Mood' : 'Design concept'}: ${style.caption}. Make the ${mt ? 'idea' : 'concept'} read clearly `
      + 'at a glance: real material texture, crisp panel joints and edges, neat window surrounds and reveals, a '
      + 'finished parapet and a clean, well-detailed ground floor and entrance.',
    'Facade elements:', dumps(reelRows(spec, cat, swatchImages)),
    ...visitorLines(brief),
    'Show the building completed and cared for: remove scaffolding, bamboo poles, construction fencing and '
    + 'sheeting, loose cables, debris and stains.',
    'Rules: use only the listed materials and colours; do not add floors or new openings; '
    + `${glassOnly ? `${GLASS_ONLY_RULE}; ` : ''}no text, letters, `
    + 'numbers, logos or signage on the building. Photorealistic architectural photograph in soft daylight, sharp '
    + 'detail, natural shadows and reflections.',
    ...keepLines(spec, 'image 1'),
    // a second try, after the check found added structure or text in the first
    ...(attempt >= 1 ? ['Be strict: the camera, perspective, building outline and every opening stay exactly where they are in the photo.'] : []),
  ], cat, promptGuard);
}

/** What a render was asked to do, in words, for the check call (gemini.checkEdit): everything named here is intended and is not
 *  "added structure". Built from what the spec already has: the scope, the materials, the design idea, the listed glazing (the
 *  render rules allow it where it replaces wall), the window treatment and what was to be removed. */
export function allowedChanges(spec, cat, scope = {}, remove = null, { promptGuard = {} } = {}) {
  const sel = [...new Set((scope.floors || []).map((i) => Math.trunc(Number(i))))].sort((a, b) => a - b);
  const zones = (scope.zones || []).filter((z) => z in ZONE_WORDS).map((z) => ZONE_WORDS[z]);
  let where = 'the visible facade of the main building';
  if (scope.mode === 'floors' && sel.length) where = `${floorPhrase(sel)} of the main building`;
  else if (scope.mode === 'zones' && zones.length) where = `${zones.join(', ')} of the main building`;
  else if (scope.mode === 'mask') where = 'one marked part of the main building';
  const groundIn = scope.mode !== 'floors' || sel.includes(0);
  const out = [`New cladding, finishes and colours on ${where}`, `Materials: ${finalRows(spec, cat, groundIn).map((r) => r.desc).join('; ')}`];
  const mt = moveText(spec, cat);
  if (mt) out.push(`The design idea, which may add depth to the wall such as bands, fins, frames, pilasters or a screen. ${mt}`);
  const pattern = (spec.glass || {}).pattern;
  if (pattern && pattern !== 'none' && (!spec.scoped || spec.scoped.glazing !== 'none')) out.push(`New glazing as listed (${GLASS_WHERE[pattern] || pattern}), also where it replaces wall`);
  if (spec.existing_windows === 'replace') out.push('New glass and frames in the existing windows');
  else if (spec.existing_windows === 'frame') out.push('New frames around the existing windows');
  const gone = ['scaffolding, poles, nets, sheeting, loose cables, debris and stains',
    ...(remove || []).filter((r) => r in REMOVE_WORDS).map((r) => REMOVE_WORDS[r])];
  out.push(`Removing ${gone.join(', ')}`);
  return guardedPrompt([out.map((x) => x.replace(/\.$/, '')).join('.\n') + '.'], cat, promptGuard);
}
