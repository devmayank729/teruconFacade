// Sign lettering: text shaped with HarfBuzz (WebAssembly) straight from the bundled font files in assets/fonts.
//
// No system fonts are used, so the letters look the same on a Mac, in the slim Docker image (which has no fonts) and in
// tests. libvips' own text renderer was not used: on macOS it ignores a bundled font file and silently draws Helvetica.
// HarfBuzz also shapes Devanagari properly (conjuncts, matras), which Poppins covers; the other faces are Latin only and
// fall back to Poppins for a name they cannot draw.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hb from 'harfbuzzjs';

export const FONT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/fonts');

/** Lettering styles. `upper` sets the name in capitals; `track` is extra letter spacing in em. */
export const LETTERING = {
  sans: { file: 'Poppins-SemiBold.ttf', label: 'Modern sans', upper: false, track: 0.01 },
  light: { file: 'Poppins-Medium.ttf', label: 'Spaced capitals', upper: true, track: 0.14 },
  serif: { file: 'Marcellus-Regular.ttf', label: 'Classic serif', upper: true, track: 0.1 },
  display: { file: 'DMSerifDisplay-Regular.ttf', label: 'Elegant display', upper: false, track: 0.0 },
  condensed: { file: 'BebasNeue-Regular.ttf', label: 'Bold condensed', upper: true, track: 0.04 },
};
const FALLBACK = 'sans';

const loaded = new Map();

function load(key) {
  if (loaded.has(key)) return loaded.get(key);
  const def = LETTERING[key];
  if (!def) throw new Error(`unknown lettering ${key}`);
  const face = new hb.Face(new hb.Blob(fs.readFileSync(path.join(FONT_DIR, def.file))));
  const font = new hb.Font(face);
  const f = { key, def, face, font, upem: face.upem };
  const H = shapeRaw(f, 'H');
  const ext = H.glyphs.length ? font.glyphExtents(H.glyphs[0].gid) : null;
  f.cap = ext && ext.height ? Math.abs(ext.height) : f.upem * 0.7;
  loaded.set(key, f);
  return f;
}

function shapeRaw(f, text) {
  const buf = new hb.Buffer();
  buf.addText(text);
  buf.guessSegmentProperties();
  hb.shape(f.font, buf);
  const infos = buf.getGlyphInfos(), pos = buf.getGlyphPositions();
  const glyphs = infos.map((g, i) => ({ gid: g.codepoint, cluster: g.cluster, ax: pos[i].xAdvance, dx: pos[i].xOffset, dy: pos[i].yOffset }));
  return { glyphs, missing: glyphs.filter((g) => g.gid === 0).length };
}

/** Shape one line. Returns glyph outlines in font units (y up) with pen positions, the advance width in cap heights,
 *  the lettering actually used (a Latin-only face falls back to Poppins for scripts it lacks) and `missing` glyphs. */
export function shapeLine(text, key = 'sans') {
  let f = load(LETTERING[key] ? key : FALLBACK);
  const raw = String(text || '');
  const prep = (ff) => (ff.def.upper ? raw.toLocaleUpperCase('en-IN') : raw);
  let r = shapeRaw(f, prep(f));
  if (r.missing && f.key !== FALLBACK) {
    const fb = load(FALLBACK);
    const r2 = shapeRaw(fb, prep(fb));
    if (r2.missing < r.missing) { f = fb; r = r2; }
  }
  const track = f.def.track * f.upem;
  let x = 0;
  const parts = [];
  let lastCluster = null;
  for (const g of r.glyphs) {
    // tracking goes between clusters only, so a Devanagari conjunct or a matra is never pulled apart
    if (lastCluster !== null && g.cluster !== lastCluster) x += track;
    const d = f.font.glyphToPath(g.gid);
    if (d) parts.push({ d, x: x + g.dx, y: g.dy });
    x += g.ax;
    lastCluster = g.cluster;
  }
  // the visible extent: from the first ink to the last, so the block centres on the letters, not on side bearings
  let inkL = Infinity, inkR = -Infinity, top = 0, bottom = 0;
  x = 0; lastCluster = null;
  for (const g of r.glyphs) {
    if (lastCluster !== null && g.cluster !== lastCluster) x += track;
    const e = g.gid ? f.font.glyphExtents(g.gid) : null;
    if (e && e.width) {
      inkL = Math.min(inkL, x + g.dx + e.xBearing);
      inkR = Math.max(inkR, x + g.dx + e.xBearing + e.width);
      top = Math.max(top, e.yBearing + g.dy);
      bottom = Math.min(bottom, e.yBearing + e.height + g.dy);
    }
    x += g.ax;
    lastCluster = g.cluster;
  }
  if (!Number.isFinite(inkL)) { inkL = 0; inkR = 0; }
  return {
    lettering: f.key, upem: f.upem, cap: f.cap, parts, missing: r.missing,
    inkL, inkR, top, bottom, // font units
    widthCaps: (inkR - inkL) / f.cap, topCaps: top / f.cap, bottomCaps: bottom / f.cap,
  };
}

/** SVG markup for a shaped line: `scale` maps font units to output pixels; (ox, oy) is where the left ink edge meets the
 *  baseline, in output pixels (y down). */
export function lineSvg(line, scale, ox, oy) {
  const x0 = ox - line.inkL * scale;
  return line.parts.map((p) => `<path transform="translate(${(x0 + p.x * scale).toFixed(3)},${(oy - p.y * scale).toFixed(3)}) scale(${scale.toFixed(6)},${(-scale).toFixed(6)})" d="${p.d}"/>`).join('');
}
