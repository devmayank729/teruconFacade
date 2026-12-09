// Estimate: measured area x catalogue rates x access factor, GST included. Port of variant_cost / combine_estimate.
import { DEFAULT_RATES, SYSTEM_INFO, catalogueSystem } from './catalogue.js';
import { clamp, pyRound } from './util.js';

export const SQFT_PER_M2 = 10.7639;
export const GST = 0.18;

/** `elements` = [{ kind, system, area_m2, productName }]. */
export function variantCost(spec, elements, cat, heightM) {
  const tier = Math.trunc(Number(spec.tier ?? 1)) || 0;
  const access = heightM > 30 ? 1.15 : (heightM > 15 ? 1.08 : 1.0);
  const bySys = new Map();
  for (const e of elements) {
    if (e.kind === 'cleanup' || !e.system) continue;
    if (!bySys.has(e.system)) bySys.set(e.system, { area: 0.0, names: new Set() });
    const s = bySys.get(e.system);
    s.area += e.area_m2;
    s.names.add(e.productName);
  }
  const lines = [];
  let loT = 0.0, hiT = 0.0;
  for (const [sysk, s] of bySys) {
    const own = catalogueSystem(cat, sysk).rates_inr_sqft;
    const rates = Array.isArray(own) && own.length ? own : (DEFAULT_RATES[sysk] || DEFAULT_RATES.acp);
    const [loR, hiR] = rates[Math.trunc(clamp(tier, 0, rates.length - 1))];
    const sqft = s.area * SQFT_PER_M2;
    const lo = sqft * loR * access, hi = sqft * hiR * access;
    loT += lo; hiT += hi;
    lines.push({ system: sysk, label: (SYSTEM_INFO[sysk] || [sysk])[0], area_m2: s.area, names: [...s.names].sort(), low: lo, high: hi });
  }
  return { lines, low: loT, high: hiT, access };
}

const r1000 = (x) => Math.trunc(pyRound(x / 1000.0) * 1000);

/** Python's f"{x:,.0f}" */
export const groupThousands = (x) => String(pyRound(x)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function combineEstimate(perVariant, areaM2, summary) {
  const vs = Object.values(perVariant);
  let lows = vs.filter((v) => v.high > 0).map((v) => v.low);
  let highs = vs.filter((v) => v.high > 0).map((v) => v.high);
  if (!lows.length) { lows = [0.0]; highs = [0.0]; }
  const conf = summary.scale_confident && (summary.scale_spread ?? 1) <= 0.1 ? 'high' : (summary.scale_confident ? 'medium' : 'low');
  const widen = conf === 'low' ? 0.15 : 0.0;
  const low = Math.min(...lows) * (1 - widen), high = Math.max(...highs) * (1 + widen);
  const agg = new Map();
  for (const v of vs) {
    for (const ln of v.lines) {
      if (!agg.has(ln.system)) agg.set(ln.system, { label: ln.label, low: ln.low, high: ln.high, area: ln.area_m2, names: new Set() });
      const a = agg.get(ln.system);
      a.low = Math.min(a.low, ln.low); a.high = Math.max(a.high, ln.high);
      a.area = Math.max(a.area, ln.area_m2);
      ln.names.forEach((nm) => a.names.add(nm));
    }
  }
  const lines = [...agg.values()].sort((a, b) => b.high - a.high).map((a) => ({
    label: a.label, sub: `${groupThousands(a.area * SQFT_PER_M2)} sq ft · ` + [...a.names].sort().join(', ').slice(0, 90),
    low_inr: r1000(a.low * (1 - widen)), high_inr: r1000(a.high * (1 + widen)),
  }));
  lines.push({ label: 'GST 18%', sub: 'included in the total', low_inr: r1000(low * GST), high_inr: r1000(high * GST) });
  return {
    low_inr: r1000(low * (1 + GST)), high_inr: r1000(high * (1 + GST)),
    area_m2: pyRound(areaM2, 1), area_sqft: pyRound(areaM2 * SQFT_PER_M2), confidence: conf, lines,
    per_variant: Object.fromEntries(Object.entries(perVariant).map(([k, v]) => [k, { low_inr: r1000(v.low * (1 + GST)), high_inr: r1000(v.high * (1 + GST)) }])),
  };
}
