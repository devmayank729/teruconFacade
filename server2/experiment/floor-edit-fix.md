# The "edit one floor" fix (2026-12-09)

Built in `server2/`, then, at the user's request, ported to `server/` as well: the files below are byte-identical in the two folders.
Nothing is committed. The decisions are in `docs/v3/decisions.md` Phase 13 (D13.1 to D13.4) and the README section "Editing one floor".

## What the user saw

Photo 503 x 609, scaffolded building, "second floor" selected (the page numbers floors from G = 0, so this is `floors: [2]`), glass
and tinted glass, free text "car showroom". On both servers: the scaffold poles and props stood in front of the new glazing, the new
material showed as slivers between them, the slab edges and soffits were torn, and vertical timber-looking members stood in front of
the glass.

## Evidence (the saved run: `server/terucon_data/media/s/8f22.../` and `server2/.../e00d.../`)

- Same photo, same code on the whole path (`prompts.js`, `vision/render.js`, `compose.js`, `perception.js`, `floors.js`,
  `pipeline/render.js`, `finals.js`, `design.js`, `requirements.js` were byte-identical in the two folders before this change), and the
  two composite masks (`final/*-mask.png`) are byte-identical. "Both servers make the same mistake" is expected.
- The zone was rebuilt offline from the stored arrays (`work.jpg`, `arrays.npz`); it matches the saved mask (IoU 0.94 at canvas size).
  The photo read's floor lines are not stored, so floor 2 was fitted to the mask: V in [3.25, 5.6) m.
- Along the outline of that floor (first to last zone pixel in each column) the old cut had **32.4% holes** (13,657 of 42,213 px);
  the new strip has **1.7%** (511 of 30,319 px). 12,392 of the old holes were building pixels, 11,591 of them labelled `wall` (the poles,
  props and ledgers); the rest were sky 792, tree 6, window 3.
- The old outline was also about 12,000 px longer than the new one: it ran up into the tree at the top right and down the building's
  right edge. The new strip has neither of those two.

## Causes, with where they are

1. **The floor was cut by each pixel's own height** (`perception.js floorMasks`, used by `vision/render.js floorsMask`). A pole or
   prop stands off the wall plane, so its measured height differs from the wall's at the same image row: it fell into another floor's
   band. Result: pole-shaped holes (the photo's poles pasted back in front of the new floor, `compositeZone`), teeth where a pole crosses
   a slab line (torn slab edges), and soffits split at random.
2. **The style captions name materials** (`design.js STYLE_PRESETS.caption`, used by `prompts.js`): contemporary "a vertical rhythm
   of fins or battens", premium "natural stone ... a double-height glazed entrance". On a glass-only pick the prompt said "keep the
   walls, change only the glazing" and also asked for fins. Part of the vertical timber in the stored result is therefore likely drawn
   by the model and part is the photo's own poles pasted back (cause 1); the stored composite cannot tell the two apart, because the
   provider's raw image is not kept.

## What changed

- `src/vision/floorzone.js` (new): a floor is the strip of the building between its slab lines, read per column (the main run of the
  band; a median across neighbouring columns removes poles and teeth; short gaps are bridged). Poles and props inside the strip are in
  the zone, so the render replaces them. An edge may not run past the median of a wider window by more than a quarter of a floor, which
  cuts off tongues; it only ever moves an edge inward. A facade that really steps keeps its step. Too little band to read: the old cut.
  `FLOOR_ZONE=bands` brings the old cut back, for an A/B.
- `src/vision/render.js`: `floorsMask` calls it; `facadeOnly` and `trimTails` (new) make the strip a facade strip: wall, window, door,
  railing, column and sign pixels only, a rim of 1.2% of the width clear of foliage, pieces cut off from the main strip dropped (opened,
  judged by size, given back), and end columns returned to the photo where sky, tree, ground or no depth on the facade plane (V is NaN:
  scaffold frames over open sky, which perception labels wall) takes a quarter or more of them. No open-air margin is added for a floor
  edit. `FLOOR_EDGE=off` brings the old zone back.
- `src/vision/poles.js` (new): `detectPoles(ctx)` and `cleanPoles(rgb, ...)`. The mask needs two witnesses: a thin near-vertical bar in
  colour and a thin ridge/trough in the depth channel V (mullions and pilasters sit on the wall plane and give none). Only OTHER and WALL
  labelled pixels, clear of the building's edge band, of protected classes (+2 px) and of any gap in the facade plane (2% of the width).
  Skipped as a whole: no building, an open frame (fill under 0.5 of its bounding box), a see-through frame (more than 6% of the building
  has no depth), a mask above 16% of the building. The clean-up fills each masked run row by row from the same row's real wall beside it
  (seam-matched, no side off by more than 70 grey levels) and a plain ramp where no strip fits; a pole whose two sides are unlike
  on most of its rows (an edge lies behind it) is left whole. Runs wider than 2.2% of the width stay. Vertical smoothing of filled
  pixels only. `POLE_CLEAN=off`, `POLE_EXTEND=on`.
- `src/vision/tasks.js`: `canvasPhoto(p, ctx, rz)` cleans only for floor, zone and mask scopes (never for the whole building); the model
  is shown the cleaned canvas and the pixels kept outside the zone come from it; `prepareRender` reports `poles`.
- `src/prompts.js`: for a glass-only spec (`keep_walls`) in the **v3** prompts the concept line names glass only and the rules say
  "nothing else changes: add no fins, battens, louvres, screens, timber or stone". **v2 is not touched** (the prompts-v2 fixture is the
  review runs' baseline).
- Tests: `test/poles.test.js` (10), `test/floor-zone.test.js` (8), `test/glass-only-prompts.test.js` (4). Each rule has a test that fails
  with its switch off.

## Status of each finding of the first write-up

3. Right edge, invention coming back: **fixed.** 0 of the 2,383 bundle pixels are in the zone (the old cut: all; the floor strip alone:
   1,933). The strip ends at the brick pilaster; the sky, the scaffold frames, the neighbour wall and the tree beyond it are the photo.
4. Poles on the floors above and below: **partly fixed.** The pole mask and clean-up take out what the detector finds (7.2% of the
   building on this photo); many others stay (see limits).
5. The pale-blue patch: **gone** with the zone (it was the model's invention behind the removed bundle).
6. Slab-line noise at depth steps: left (a new mechanism would be needed).
7. The strip over the tree and the neighbour: **fixed** by `facadeOnly`.
8. An open steel frame: the zone is still patches, and the pole clean-up is **skipped** on it (11.4% of its building has no depth).
9. A 503 x 609 source is enlarged about 2.5 times: left.

## Evidence

- Free: the stored raw renders re-finished with the final code; zone before/after on seven stored photos (0 to 17.5% smaller on six, the
  steel frame's few patches 58% smaller, never larger); the pole mask on all seven (7.2%, 2.2%, 1.7%, 0.2%, 8.5%, skipped, 0%).
- Live, WaveSpeed FLUX 3.1 only, the user's photo, `floors: [2]`, "contemporary", $0.06 and 24 to 26 s a render. Six renders in three
  rounds, **$0.36 of the $1 cap in all** (WaveSpeed balance $10.13 to $9.77): round 1, two renders (contemporary, modern) on the first
  version of the code; round 2, one per server on a later version (ncc 0.63 and 0.66); round 3, one per server on the final code, the
  evidence here: ncc 0.66 (server) and 0.72 (server2), the gate is 0.35; the cleaned picture sent to the model is byte-identical on the
  two. The edited floor is a clean glazed storefront with a balustrade and brick pilasters, no pole in front
  of the glass; the right edge is the photograph. Files in `server2/experiment/evidence/`: `live-server1-photo-vs-result.jpg`,
  `live-server2-photo-vs-result.jpg` (photo | result), `live-server1-right-edge.jpg`, `live-server2-right-edge.jpg`,
  `poles-photo-vs-cleaned-canvas.jpg` (what the model is given), `edited-floor-closeup-photo-server1-server2.jpg` (photo, server,
  server2, one under the other), `live-server1-result.jpg`, `live-server2-result.jpg`, `prompt-sent-glass-only.txt`.
- Signage: the same photo's finished design gets its 3D name on the ground-floor fascia on both servers, byte-identical.

## Limits (all stated to the user)

Recall is partial: many poles on the lower floors and the left scaffold stay; ledgers, braces, ties and rope knots stay; clusters wider
than 2.2% of the width stay; poles over sky, across a gap or within the edge rim stay by rule; a pole found only in parts is cleaned only
in those parts, so a patch or a short dash can stand in its line (visible at the dark window in the right-edge pictures); faint ghost
bands remain where a blue prop was taken out. The HD "layout draft" fallback copies its surroundings from the original. 0% invention inside the regenerated floor
cannot be guaranteed by the zone: it only guarantees that nothing outside the zone changes except the removed poles' own pixels, filled
from real neighbouring wall. Measured live on one photo.
