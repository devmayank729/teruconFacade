// Catalogue (seeded from the frontend's lists; Terucon admins replace it through /admin/catalogue).
import { mediaUrl } from './auth.js';

// Rate bands in INR per sq ft, per tier [Value-Smart, Balanced, Signature, Bespoke], copied from the frontend's RATES
// table. Placeholders until Terucon sends real rates.
export const DEFAULT_RATES = {
  acp: [[200, 260], [260, 360], [380, 520], [550, 750]],
  glass: [[350, 480], [480, 700], [700, 1000], [1000, 1500]],
  aluminium: [[300, 450], [450, 650], [650, 950], [950, 1400]],
  metal: [[450, 650], [650, 950], [950, 1500], [1500, 2500]],
  stone: [[250, 350], [350, 500], [500, 750], [750, 1200]],
  pustone: [[220, 300], [300, 420], [420, 550], [550, 750]],
  hpl: [[380, 480], [480, 600], [600, 750], [750, 950]],
  grc: [[350, 480], [480, 700], [700, 1100], [1100, 1800]],
  terracotta: [[350, 500], [580, 780], [780, 1000], [1000, 1400]],
  wood: [[280, 380], [380, 520], [520, 720], [720, 1000]],
};

// key: [label, default module width m, module height m, default joint mm, texture kind, family]
export const SYSTEM_INFO = {
  acp: ['ACP panels', 1.22, 2.44, 10, 'solid', 'panel'],
  glass: ['Glass', 1.2, 3.0, 0, 'glass', 'glass'],
  aluminium: ['Aluminium fins and louvers', 0.6, 3.0, 0, 'fins', 'metal'],
  metal: ['Perforated metal', 1.0, 2.0, 6, 'perforated', 'metal'],
  stone: ['Natural stone', 0.6, 1.2, 6, 'stone', 'stone'],
  pustone: ['PU stone panels', 1.2, 0.6, 4, 'stone', 'stone'],
  hpl: ['HPL panels', 1.3, 3.05, 8, 'solid', 'panel'],
  grc: ['GRC panels', 1.2, 1.2, 10, 'grc', 'masonry'],
  terracotta: ['Terracotta baguettes', 0.15, 1.2, 0, 'baguette', 'masonry'],
  wood: ['Wood-look battens', 0.15, 3.0, 0, 'battens', 'wood'],
};

function P(pid, name, system, hex, finish = 'solid', tier = 1, kind = null) {
  return {
    id: pid, name, system, hex, finish, tier,
    type: `${SYSTEM_INFO[system][0]} · ${finish}`, img_key: '', kind: kind || SYSTEM_INFO[system][4],
  };
}

export function defaultCatalogue() {
  const products = [
    P('TIPL-SB826', 'Naxian White', 'acp', '#D7D1C7', 'solid', 1),
    P('TIPL-SB825', 'Williams Grey', 'acp', '#BAB5AD', 'solid', 1),
    P('TIPL-SB2006', 'Gun Metal', 'acp', '#3E3C3D', 'metallic', 1),
    P('TIPL-SB922', 'Chester Oak', 'acp', '#D8BD95', 'wood', 1, 'wood'),
    P('TIPL-SB912', 'Natural Walnut', 'acp', '#937353', 'wood', 2, 'wood'),
    P('TIPL-SB910', 'American Walnut', 'acp', '#833918', 'wood', 2, 'wood'),
    P('TIPL-SB3001', 'Fiery Copper', 'acp', '#D29674', 'metallic', 2),
    P('TIPL-CMT6002', 'Cortern Brown', 'acp', '#8A3E1C', 'textured', 2),
    P('ACP-PUREWHITE', 'Pure White', 'acp', '#F1EFEA', 'solid', 0),
    P('ACP-GRAPHITE', 'Graphite', 'acp', '#2B2C2E', 'solid', 1),
    P('ACP-CHAMPAGNE', 'Champagne', 'acp', '#C9B48D', 'metallic', 2),
    P('GL-CLEAR', 'Clear glass', 'glass', '#cfdde1', 'clear', 1),
    P('GL-GREY', 'Grey tinted glass', 'glass', '#525a5f', 'tinted', 1),
    P('GL-BLUE', 'Blue tinted glass', 'glass', '#456f92', 'tinted', 1),
    P('GL-BRONZE', 'Bronze tinted glass', 'glass', '#6e5642', 'tinted', 2),
    P('GL-GREEN', 'Green tinted glass', 'glass', '#4f7c69', 'tinted', 1),
    P('AL-BRONZE', 'Bronze anodised fins', 'aluminium', '#5b4636', 'anodised', 2),
    P('AL-GRAPHITE', 'Graphite powder-coat fins', 'aluminium', '#3d3f42', 'powder', 1),
    P('AL-TEAK', 'Teak wood-finish fins', 'aluminium', '#a9744a', 'wood', 2, 'fins'),
    P('MT-CORTEN', 'Corten perforated screen', 'metal', '#9a8162', 'perforated', 2),
    P('MT-CHARCOAL', 'Charcoal perforated screen', 'metal', '#3a3a3a', 'perforated', 2),
    P('ST-SANDSTONE', 'Dholpur sandstone', 'stone', '#c8b68f', 'honed', 1),
    P('ST-GRANITE', 'Grey granite', 'stone', '#8b8a87', 'flamed', 2),
    P('ST-MARBLE', 'White marble', 'stone', '#e8e4dc', 'honed', 3),
    P('PU-STACKED', 'Stacked stone panel', 'pustone', '#8a8278', 'stacked', 1),
    P('HPL-TEAK', 'Teak HPL', 'hpl', '#6e5a48', 'wood', 2, 'wood'),
    P('HPL-SLATE', 'Slate HPL', 'hpl', '#55595c', 'solid', 2),
    P('GRC-IVORY', 'Ivory GRC jaali', 'grc', '#e3ddd1', 'jaali', 2),
    P('TC-RED', 'Natural red terracotta', 'terracotta', '#b5653d', 'matte', 2),
    P('TC-SAND', 'Sand terracotta', 'terracotta', '#c9a27a', 'matte', 2),
    P('WD-TEAK', 'Teak battens', 'wood', '#a9744a', 'wood', 1),
    P('WD-OAK', 'Oak battens', 'wood', '#c9a77b', 'wood', 1),
    P('WD-WALNUT', 'Walnut battens', 'wood', '#6e4a33', 'wood', 2),
  ];
  const systems = Object.entries(SYSTEM_INFO).map(([key, info]) => ({
    key, label: info[0], module_m: [info[1], info[2]], joint_mm: info[3],
    rates_inr_sqft: DEFAULT_RATES[key],
    products: products.filter((p) => p.system === key),
  }));
  const palettes = [
    { k: 'warm-minimal', l: 'Warm minimal', s: 'Off-white with teak', c: ['#E2DBCD', '#A9744A'], codes: ['TIPL-SB826', 'WD-TEAK'], systems: ['acp', 'wood', 'hpl'] },
    { k: 'charcoal', l: 'Charcoal & champagne', s: 'Deep grey, soft gold', c: ['#3E3C3D', '#C9B48D'], codes: ['TIPL-SB2006', 'ACP-CHAMPAGNE'], systems: ['acp', 'aluminium'] },
    { k: 'sandstone', l: 'Sandstone calm', s: 'Beige stone, bronze', c: ['#C8B68F', '#7A5A3A'], codes: ['ST-SANDSTONE', 'AL-BRONZE'], systems: ['stone', 'aluminium', 'acp'] },
    { k: 'urban', l: 'Urban grey', s: 'Dove grey, graphite', c: ['#9A9B9A', '#2B2C2E'], codes: ['TIPL-SB825', 'ACP-GRAPHITE'], systems: ['acp', 'hpl', 'metal'] },
    { k: 'earth', l: 'Terracotta earth', s: 'Baked red, ivory', c: ['#B5653D', '#EBE2D0'], codes: ['TC-RED', 'GRC-IVORY'], systems: ['terracotta', 'grc', 'acp'] },
    { k: 'mono', l: 'Monochrome', s: 'Pure white, jet black', c: ['#F1EFEA', '#151515'], codes: ['ACP-PUREWHITE', 'ACP-GRAPHITE'], systems: ['acp', 'hpl'] },
    { k: 'sage', l: 'Sage & oak', s: 'Soft green, light oak', c: ['#8A9A84', '#D8BD95'], codes: [null, 'TIPL-SB922'], systems: ['acp', 'wood'] },
  ];
  const shades = {};
  for (const s of systems) shades[s.key] = s.products.map((p) => ({ code: p.id, name: p.name, hex: p.hex }));
  return { version: 'seed-2026-11-28', systems, shades, palettes, gallery: defaultGallery() };
}

/** The four inspiration cards the frontend ships (its INSPO list). The id is the frontend's gallery key and `read` is
 *  what reference_read reports for it, so a gallery pick never needs a model call. */
export function defaultGallery() {
  const g = (id, label, palette, style, systems, finish, pattern, hasGlass) => ({
    id, label, read: {
      palette, style, systems: systems.map(([key, sub]) => ({ key, sub })),
      finish, pattern, has_glass: hasGlass, source: 'gallery',
    },
  });
  return [
    g('glass-fins', 'Glass with bronze fins', ['#525A5F', '#5B4636', '#D9D0C3'], 'modern',
      [['glass', 'curtain'], ['aluminium', 'fins']], 'metallic', 'vertical', true),
    g('wood-stone', 'Wood battens & sandstone', ['#F1EFEA', '#A9744A', '#C8B68F'], 'contemporary',
      [['wood', null], ['stone', 'sandstone']], 'natural', 'vertical', false),
    g('terracotta', 'Terracotta baguettes', ['#B5653D', '#E3DDD1', '#6E5642'], 'contemporary',
      [['terracotta', 'baguettes'], ['glass', 'curtain']], 'matte', 'horizontal', true),
    g('showroom', 'Champagne ACP showroom', ['#C9B48D', '#5B4636', '#2B2C2E'], 'premium',
      [['acp', null], ['glass', 'structural'], ['aluminium', 'fins']], 'metallic', 'none', true),
  ];
}

export function catalogueProducts(cat) {
  const out = [];
  for (const s of cat.systems || []) {
    for (const p of s.products || []) out.push({ system: s.key, ...p });
  }
  return out;
}

export function catalogueSystem(cat, key) {
  for (const s of cat.systems || []) if (s.key === key) return s;
  const info = SYSTEM_INFO[key] || SYSTEM_INFO.acp;
  return {
    key, label: info[0], module_m: [info[1], info[2]], joint_mm: info[3],
    rates_inr_sqft: DEFAULT_RATES[key] || DEFAULT_RATES.acp, products: [],
  };
}

/** Shape the frontend reads: products carry id, name, type, hex, img (signed URL or ''). */
export function publicCatalogue(cat, base) {
  const out = { version: cat.version, systems: [], shades: cat.shades || {}, palettes: cat.palettes || [] };
  for (const s of cat.systems || []) {
    const prods = (s.products || []).map((p) => ({
      id: p.id, name: p.name, type: p.type || '', hex: p.hex || '#888',
      img: p.img_key ? mediaUrl(base, p.img_key) : '', tier: p.tier ?? 1,
      ...Object.fromEntries(['img_key', 'img_w', 'img_h', 'installed_img_key', 'module_mm', 'repeat_mm', 'gloss', 'grain'].filter((k) => p[k] !== undefined).map((k) => [k, p[k]])),
    }));
    out.systems.push({ key: s.key, label: s.label, products: prods });
  }
  return out;
}
