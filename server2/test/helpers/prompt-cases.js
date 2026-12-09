// The renovation prompts for a fixed brief: used to pin the v2 text byte for byte (fixtures/prompts-v2.json) and to check v3.
import { defaultCatalogue } from '../../src/catalogue.js';
import { designContext, planFinals, planReel } from '../../src/design.js';
import { compileFinalPrompt, compileReelPhotoPrompt } from '../../src/prompts.js';

const BRIEF = {
  purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1, magnitude: 45 }, systems: [{ key: 'acp' }, { key: 'glass', sub: 'semi' }],
  colours: { primary: { hex: '#D7D1C7', code: 'TIPL-SB826' }, secondary: { hex: '#3E3C3D', code: 'TIPL-SB2006' } },
  pattern: 'vertical', highlight: { entrance: true }, avoid: ['mirror', 'busy'], scope: { mode: 'all' }, remove: ['vehicles'], looks: ['panels', 'glass'],
  notes: 'Make the entrance "grand"',
};

const SWATCH_ROWS = [{ id: 'swatch_base', from: 'ref_image_1', src_bbox: [0, 0, 1000, 1000], tgt_bbox: [100, 80, 900, 920], desc: 'Silver sample, for the main walls' }];
const FLOORS = { mode: 'floors', floors: [1, 2, 3], total: 4, box: [100, 80, 760, 920], keep_boxes: [[0, 940, 1000, 1000]] };

export function promptSpecs() {
  const cat = defaultCatalogue();
  const ctx = designContext(BRIEF, cat, {});
  const finals = planFinals(BRIEF, cat, ctx);
  const reel = planReel(BRIEF, cat, ctx, Object.values(finals), Object.values(finals).map((s) => s.move), 'prompt-cases:1');
  return { cat, brief: BRIEF, finals, reel, swatchRows: SWATCH_ROWS, floorsScope: FLOORS };
}

/** Every prompt shape, as { name: text }. `opts` is passed to both compilers (nothing = today's call). */
export function promptCases(opts) {
  const { cat, brief, finals, reel } = promptSpecs();
  const extra = opts === undefined ? [] : [opts];
  return {
    final_all: compileFinalPrompt(finals.modern, cat, { mode: 'all' }, 0, null, ['vehicles'], brief, ...extra),
    final_floors_swatch_retry: compileFinalPrompt(finals.premium, cat, FLOORS, 1, SWATCH_ROWS, [], brief, ...extra),
    final_zones: compileFinalPrompt(finals.minimalist, cat, { mode: 'zones', zones: ['entrance', 'parapet'] }, 0, null, null, null, ...extra),
    final_mask: compileFinalPrompt(finals.contemporary, cat, { mode: 'mask', box: [200, 200, 800, 800] }, 2, null, ['wires', 'people'], brief, ...extra),
    reel_photo: compileReelPhotoPrompt(reel[0].spec, cat, brief, ...extra),
    reel_photo_no_brief: compileReelPhotoPrompt(reel[1].spec, cat, null, ...extra),
  };
}
