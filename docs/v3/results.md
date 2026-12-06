# v3 results

## Phase 1: the render broker. Passed, accepted 2026-12-04

Load tests on 2026-12-04 against the fake providers (no paid calls), `TIME_SCALE=1`. `BROKER=1` is the default since this gate; `BROKER=0` in `server/.env` turns it off. `node scripts/gate-phase1.mjs --date 2026-12-04` (from `server/`) prints GATE: PASS. The first-idea limit applies at 10 sessions only: the user removed it for 20 sessions, which only have to finish without failures.

### Baseline against Phase 1

Baseline = the code before the broker (`baseline.md`). Times in seconds, p50 / p90.

| Sessions, BFL times | | Complete | 429s / submissions | `bfl_busy` | Ideas on Klein | Final retries | First idea | Four designs | Four "More ideas" | Whole session |
|---|---|---|---|---|---|---|---|---|---|---|
| 10, ×1 | baseline | 10/10 | 240 / 360 | 0 | 0 | 0 | 14.3 / 22.9 | 61.5 / 72.3 | 46.3 / 65.9 | 99.6 / 112.7 |
| | Phase 1 | 10/10 | 0 / 120 | 0 | 0 | 0 | 13.2 / 21.6 | 61.6 / 66.6 | 63.8 / 68.2 | 102.3 / 105.9 |
| 20, ×1 | baseline | 20/20 | 722 / 962 | 4 | 2 | 2 | 20.3 / 31.9 | 111.7 / 131.9 | 69.4 / 108.7 | 159.3 / 175.4 |
| | Phase 1 | 20/20 | 0 / 240 | 0 | 0 | 0 | 20.2 / 23.6 | 93.4 / 104.1 | 136.7 / 139.0 | 179.3 / 185.7 |
| 10, ×2.5 | baseline | 10/10 | 569 / 689 | 16 | 11 | 5 | 29.7 / 60.4 | 160.3 / 215.8 | 107.2 / 145.4 | 200.4 / 251.2 |
| | Phase 1 | 10/10 | 0 / 120 | 0 | 0 | 0 | 29.7 / 46.3 | 138.0 / 164.7 | 165.2 / 184.5 | 223.1 / 231.1 |
| 20, ×2.5 | baseline | not measured | | | | | | | | |
| | Phase 1 | 20/20 | 0 / 240 | 0 | 0 | 0 | 51.1 / 67.2 | 299.7 / 332.5 | 344.7 / 378.1 | 443.5 / 456.0 |

- No 429, no `bfl_busy`, no idea on Klein or Gemini and no priority violation in any Phase 1 run.
- **"More ideas" is slower than the baseline:** it is priority 3, behind the designs.
- **The gate never produced a 429** (the broker stops at 22, the fake refuses above 24). The requeue on a 429 is covered only by `test/broker-e2e.test.js`.
- The fake's latencies are placeholders until the production numbers are in, and BFL's limit behaviour is assumed until BFL replies (`decisions.md` D0.2).

Files: `load-2026-12-04-p1-{std,slow}-{1,10,20}.json` (`p1-std-1` is the rerun). Also kept, and not part of the gate: `...-p1-std-1-slept.json` (the laptop slept during it; the gate now rejects such a run) and `...-p1r12-slow-20.json` (reserve experiment; its "More ideas" and session figures are wrong, because the load test did not yet reconnect its event stream after 900 s).

### Reserve work: stopped

`BFL_P0_RESERVE` exists and stays 0. A reserve held only for a few seconds after a new visitor was explored and **not built** (user, 2026-12-04). The experiment is `sim-window-reserve.mjs`; the full write-up is this file at commit `4535032`.

### Still open

- `render_queue` events are stored (a database write each): about 100 per session in the 20-session ×2.5 run.
- BFL's reply (limit, Klein pool, `Retry-After`, poll states) and the production latency numbers.

## Phase 2: the other waits (2026-12-06; agy for 2.2 and 2.3, Codex for 2.1 and 2.4; notes in `phase2-ops.md` and `phase3.md`)

The gate in `implementation.md` has three parts. Each one, with what was measured:

| Gate | Result |
|---|---|
| Lower median time to first idea and to all designs than Phase 1, with ten visitors | **Not shown by the lab.** First idea 13.2 s against 13.2 s (p50, ten visitors, x1): equal, **not lower**. Four designs 57.7 s against 61.6 s, 6% lower; the run of the same code before agy's merge gave 58.1 s, 6% lower. One Phase 1 run cannot tell that difference from the spread between runs, so for the designs the gate is neither shown nor refuted, and for the first idea it is not met. What Phase 2 removed (a catalogue read every 30 s, a swatch read per render) costs milliseconds against the fake's in-memory store, so this harness cannot show it. The real gain is the Modal cold read below, measured on the live reader; it arrives with the next deploy |
| `finishRender` waits under 1 s on average for a worker (ten visitors) | **Met:** 0.34 s on average in the final ten-visitor run (p90 1.6 s, max 2.7 s; 40 tasks), 0.07 s in the run before Phase 4 was merged and 0.04 s in agy's first run: the figure moves with how the BFL answers happen to line up. With twenty visitors at once it was 0.51 s on average (p90 1.4 s, max 6.3 s). The plan's limit is 1 s on average. `TERUCON_VISION_THREADS` stays at its default (2 on a machine with 3 or more cores) |
| Renders no longer read the catalogue or swatches from the store, proved with a store-call counter | **Met at the lookups:** `test/phase3-cache.test.js` makes ten `rt.catalogue()` and `rt.swatch()` calls and counts one store read and one media read (a refresh makes two). The render paths call only those two lookups (`pipeline/finals.js`, `reel.js`, `render.js` and `common.js`); their other `media.get` calls read the customer's own photo files |

Image-worker waits with ten visitors at once (fake providers, x1, steady state, `cf1aa95`; from the `vision <task>: wait=... run=...` log lines):

| Vision task | Calls | Wait avg | Wait p90 | Wait max | Run avg | Run p90 | Run max |
|---|---:|---:|---:|---:|---:|---:|---:|
| `readFloors` | 10 | 1.244 s | 2.726 s | 2.726 s | 1.139 s | 1.202 s | 1.202 s |
| `prepareRender` | 40 | 2.631 s | 4.544 s | 4.952 s | 0.281 s | 0.466 s | 0.544 s |
| `estimate` | 10 | 2.054 s | 4.127 s | 4.127 s | 1.226 s | 1.418 s | 1.418 s |
| `finishRender` | 40 | 0.340 s | 1.631 s | 2.729 s | 1.235 s | 1.400 s | 1.710 s |

`prepareRender`, `estimate` and `readFloors` queue behind each other when all ten visitors arrive together; `finishRender` queues far less (its tasks arrive as BFL's answers come back, spread over time), though it too reached 2.7 s at worst. Whether four threads shorten those three waits was not measured; end to end, 2 and 4 threads gave the same numbers (see the release check below).

**The Modal reader (2.3, agy; the live app's models, L40S, five cold reads each, about $0.66 spent):**

| | Memory snapshot off | Memory snapshot on |
|---|---:|---:|
| Cold read, median | 34.3 s | **16.6 s (-51.7%)** |
| Cold read, worst | 63.4 s | 18.3 s |
| Warm read, median | 11.5 s | 8.7 s |

Masks, geometry and the summary came out identical; the shading differs run to run as before. `MODAL_MEMORY_SNAPSHOT=1` is the default in `backend/terucon_backend.py`; **it takes effect at the next Modal deploy.** Warm containers stay at 0 (about $1.95 an hour each). In the ten-visitor load test the fake GPU started 10 containers; `@modal.concurrent(max_inputs=2, target_inputs=1)` stays, with `(4, 2)` as the proposal if bursts cause too many cold boots.

**2.5 (each image the moment it is ready):** checked in `index.html`: `reel_ready` and `final_ready` each update one card (`fin(st, d.variant, ...)`); nothing waits for all four. No change needed.

## Phase 5: realism and no invented geometry. **Gate failed 2026-12-06; the user switched designs to v3 anyway**

Defaults since the user's decisions (`decisions.md` D5.6 and D5.8): `PROMPT_VERSION_FINAL=v3`, `PROMPT_VERSION_REEL=v2`, `ALPHA_INWARD=1`, `FINAL_STRUCTURE_CHECK=0`, `REEL_CHECK=0`. Choices and deviations: `decisions.md` D5. With these defaults, `npm test`: 208 passed, 0 failed, 1 skipped, of 209 (2026-12-06). The figures in the first three points below are from before these changes.

- `npm test`: 201 passed, 0 failed, 1 skipped (needs a real MongoDB), 202 in all (2026-12-05).
- Smoke run with all four on (3 sessions, fake providers, 0.2 × time, nothing written): 3 of 3 sessions complete; 36 checks (8 ideas and 4 designs each); none turned down, none unchecked. The fakes say nothing about how often the real check rejects, or how long it takes.
- No paid call had been made on 2026-12-04; the ones since are below.

### First run, 2026-12-05: stopped by the script, not voted (the user's decision)

`bench-out/compare-2026-12-04T19-11-10` (UTC in the name). 5 of the 8 photos, cap $9, estimate $2.75.

- The script stopped during photo 3: the first idea got no picture on either side, and it took that for a dead image model. Photos 4 and 5 were never read.
- BFL refused all 28 idea renders it was asked for ("Protected Content", `bfl_request_moderated`; 14 on each of its two models), v2 and v3 alike, and no design render.
- It left 5 design and 3 idea pairs; 1 idea pair was left out (its check timed out twice).

### Watermark test, 2026-12-05 (estimate $0.19)

One bench photo, today's (v2) idea prompt: with "and any watermark, caption or logo overlaid on the photo" BFL refused 2 of 2; without it, it drew 2 of 2. The phrase is removed on `main` (`38eb113`, not pushed) and here (`85ce754`). v3's idea prompt without the phrase has **not** been sent to BFL.

### Check change, 2026-12-05 (`e89a560`)

The saved pictures of the first run, 3 asks each, Gemini only. The table counts passes.

| Picture | The user's verdict | Old wording | New wording |
|---|---|---|---|
| Photo 1, rejected try 1 | good | 0 of 3 | 3 of 3 |
| Photo 2, rejected try 1 | good | 2 of 3 | 3 of 3 |
| Photo 2, rejected try 2 | none | 1 of 3 | 3 of 3 |
| Photo 2, rejected try 3 | bad | 1 of 3 | 0 of 3 |
| The 4 designs the run showed, together | none | 9 of 12 | 8 of 12 |

Time per ask, direct (no broker): old wording over 15 s in 15 of 24 (median 16 s, longest 51 s); new 12 of 24 (median 14 s, longest 32 s). An idea waits 15 s for its check (`CHECK_LIMIT_S`), then is shown unchecked.

### Clean run (2026-12-05) and the vote (2026-12-06)

`bench-out/compare-2026-12-04T23-37-52` (UTC in the name): 8 photos, designs `modern` and `contemporary` and the first 2 ideas, estimate $5.03 of the $8 cap. Every picture came from BFL's `flux-3-image`; no refusals, no pair left out. Check times and the rest of the run: `morning-A.md`. One voter; votes in `compare-2026-12-04-votes.json`.

| 16 pairs each | v3 won | v2 won | Ties | v3 won or tied | Invented ticked on v3 | Invented ticked on v2 |
|---|---|---|---|---|---|---|
| Designs | 5 | 4 | 7 | **75%** (needs 80%) | **2** (`p01-contemporary`, `p07-contemporary`) | 1 (`p02-modern`) |
| Ideas | 4 | 8 | 4 | **50%** (needs 80%) | **1** (`p03-idea1`) | 1 (`p03-idea2`) |

- v3 won the designs `p02-modern`, `p04-modern`, `p05-contemporary`, `p08-contemporary`, `p08-modern`; v2 won `p01-contemporary`, `p01-modern`, `p06-contemporary`, `p07-contemporary`.
- v3 won the ideas `p03-idea2`, `p05-idea2`, `p06-idea2`, `p08-idea2`; v2 won `p01-idea1`, `p01-idea2`, `p02-idea2`, `p03-idea1`, `p05-idea1`, `p07-idea1`, `p07-idea2`, `p08-idea1`.
- **Result: the gate fails for both kinds.** The user's decision (`decisions.md` D5.6): designs switch to v3 anyway; ideas stay on v2.
- The user also saw a pale halo around the tower on photo 7 (both designs and a v3 idea), to be fixed before merging.

### The halo (2026-12-06)

**Cause.** The image model repaints a loose, blocky patch around the building and its sky there differs from the photo's (it does this on ideas too, which are never composited). With scope "all" the composite took the whole frame except other buildings, sky included.

**Fix** (`d0dda11`, `ba0aa18`; choices in D5.7): the render supplies building pixels only, never the sky outside the building, with a 1 px edge there; the render's sky left inside the outline takes the photo's sky colour.

**Measured** on 6 new v3 design renders of photos 7, 4 and 3 with the raw output saved (estimate $0.60 of $2), before any JPEG step. Sky within 40 px of the building identical to the photo: **1.3–10.2% before, 100% after** on all six. Mean colour difference there (ΔE2000): 4.2–10.6 before, 0 after. The composite takes about 0.81 s a design instead of 0.57 s (median, 4 MP).

Before/after page (not in git): `bench-out/halo-2026-12-05T21-42-52/index.html`.

**The v3 idea halo is not fixed:** ideas are not composited. Ideas stay on v2.

### The rim at the foot of the building (2026-12-06, branch `v3/rim-fix`, `dc0bc35`; the user said yes, merged into `main` as `9284019`)

**Cause.** The halo fix made the edge tight against the sky only. Everywhere else the composite kept its wide inward fade (about 14 canvas pixels), so at the foot of the wall and around objects in front of it a band of the old photo showed through (the pale haze of the old site cabin above the containers on photo 1, the blurred foot of the wall on photo 3).

**Fix (a).** The zone has a tight edge, about one pixel of anti-aliasing, against everything outside it that is not the main building's own wall: ground, objects in front of it, trees, other buildings and the margin kept around them (`tightNeighbours`). The wide fade stays inside the building (floors and painted scopes) and around removal patches. Alpha is still exactly 0 outside the zone; `ALPHA_INWARD=0` is unchanged. No setting (like the halo fix).

**Measured offline, no BFL call:** 15 saved raw renders (photos 1, 3, 4 and 7), each finished again with the live step (`tasks.finishRender`). "Today" reproduces the 9 renders that have a saved live picture byte for byte, so the comparison is against what the pipeline produced. Along the non-sky outline the fading band was **12.7-13.3 px wide, now 1.0-1.6 px**; the part where the old photo visibly differs from the render (ΔE2000 above 10) went from **4.2-9.4 px to 0.1-0.8 px**. No pixel of any sky changed (none has render weight, before or after), and every pixel that changed lies within 30 px of the new tight edge. The composite still takes about 1 s a render.

Before/after page (not in git): `bench-out/rim-2026-12-06T08-20-52/index.html`.

**Objects in front of the building.** What the photo reader calls building is where the render may paint. It calls the site cabin on photo 1 "wall" (95% of its pixels), so the render decides what shows there: the model kept the cabin in 1 of the 7 photo 1 renders (second wording, contemporary) and deleted it in the other 6, painting wall. Where it kept it, the cabin stays present and sharp after the fix, which only removes its greenish haze (inside the cabin's box it changed the lowest 24 pixel rows of the work grid and nothing else). Where it deleted it, compositing cannot bring it back without knowing it is an object. Anything the reader does not call building (the containers below the cabin, ground clutter, poles, signs, trees) is the photo's own pixels and as sharp as the photo.

**Tried and not shipped.** A detector on the photo's own metric maps (wall pixels clearly closer to the camera than the wall behind them, at the foot of the building), run once with one fixed set of constants, found the front of the cabin on photo 1 but also marked glass strips (photo 7), a doorway and rubble (photo 5) and wall strips (photo 3), and missed the cabin's side face. I stopped there (time box) rather than refine it. Ways forward: a prompt sentence that keeps site cabins and containers as they are, or the photo reader labelling such objects as not-building.

**What the tight edge makes more visible.** Where the reader's outline stops short of the real wall, a thin strip of the old wall now stays as a clean line instead of being faded (the old plinth at the foot of the wall on photo 3, the old column edge beside the new cladding on photo 4); where it splits one building in two (the podium of photo 7) the new cladding ends at a clean vertical line. The outline is the same as before.

### The check with the user's new rule (2026-12-06)

`a392b17`: closing an open terrace, loggia or open floor of the design counts as invented; filling missing walls between columns stays allowed. All 64 voted pictures, asked twice (`node scripts/check-votes.mjs <run folder> --yes --passes 2`; estimate $0.89 of $1). "Invented" = the check answers added floors, balconies or openings.

| | Pass 1 | Pass 2 |
|---|---|---|
| Of the 5 pictures the user ticked, called invented | **0** | **1** |
| Of the 59 not ticked, called invented | **6** | **4** |
| Same verdict as the user | 53 of 64 | 56 of 64 |

**The check does not match the user's judgement.** One that never flags anything would agree on 59 of 64. The two passes disagree on 9 of 64, and with 5 ticks the catch count is within noise.

| Ticked picture | What the check answered |
|---|---|
| `p01-contemporary` v3 | nothing in pass 1; moved openings in pass 2 |
| `p02-modern` v2 | only "outside the building changed" (a warning), both passes |
| `p03-idea1` v3, `p03-idea2` v2 | only "outside the building changed", both passes |
| `p07-contemporary` v3 | nothing, both passes |

- "Outside the building changed" was true on 3 of the 5 ticked pictures, and on 20 and 16 of the 59 others.
- On the 16 v3 designs the run had also checked (2 ticked): the earlier wording caught 0 and flagged 0 others; the new one caught 0 and flagged 2.
- The v3 design prompt asks to "show the renovated part completed and cared for" and does not say to keep open terraces or floors open. With the check on, this may cause rejections and layout drafts on buildings that have them.

### The open-terrace sentence with its railings (2026-12-06, `809dc6a`)

Page: `bench-out/terrace2-2026-12-06T07-14-18/index.html` (not committed). Five renders, BFL only, one at a time, $0.50 of the $1 cap: no busy answers, one try each, 49-74 s each, no findings. Same photo analysis, the voted design and the halo-fix compositing as before; Gemini and the check off. The prompts differ only by the sentence: on photo 1 the new prompt without the sentence is byte for byte the earlier no-sentence prompt, and with the first wording it is the earlier first-wording prompt; photo 7's "without" is the same prompt with exactly one copy of the sentence taken out. **One render per picture: samples, not proof.**

| Picture | Open floor / terraces | Balconies and railings |
|---|---|---|
| p01 modern, no sentence (earlier render) | walled in, beams gone | |
| p01 modern, first wording (earlier render) | stays open | **small upper balconies lost their railings** |
| p01 modern, new wording, render 1 and render 2 | stays open (beams, columns, railings) | railings on the small upper balconies in both |
| p01 contemporary, new wording | stays open | railings on the small upper balconies |
| p07 contemporary, no sentence | | no railings along the tower's balconies (the few at the right edge are the photo's own pixels) |
| p07 contemporary, new wording | | railings along the balconies from top to bottom, slabs open |

- On photo 1 contemporary the first wording had kept the railings too, so the loss was seen on one modern render only.
- **Photo 7 tested railings, not enclosure.** The v3 picture the user ticked had its balconies glazed in; this render without the sentence dropped the railings but did not glaze the balconies. It does not show that the sentence stops glazing.
- **Not covered by the sentence, and the user's call:** on photo 1 the ground floor on columns got panels or glass between some of the columns in every render, with and without the sentence. The sentence names terraces and balconies only. Whether that ground floor counts as an open floor to keep open, or as missing walls between columns (which may be filled), was the user's call: it counts as an open floor (D5.10).

### The third wording: the ground floor on columns mostly stays open (2026-12-06, `ee9cd62`)

Page: `bench-out/terrace3-2026-12-06T08-11-25/index.html` (not committed). Two renders (photo 1 modern and contemporary), BFL only, one at a time, **$0.20 of the $0.50 cap**: one try each, 57 s and 49 s; the contemporary one met a busy answer (429) from BFL, which the broker handled (put back in line, retried after 1.4 s) and which the spend count correctly did not bill. Same photo analysis, the voted design and today's compositing; Gemini and the check off. The prompts differ only by the sentence (byte for byte against the second-wording prompts of the last run). **One render per picture: samples, not proof.**

| Picture | Open floor under the top block | Small upper balconies | Ground floor on columns |
|---|---|---|---|
| modern, second wording, render 1 (earlier) | stays open | railings | grey panel wall in the middle bays |
| modern, second wording, render 2 (earlier) | stays open | railings | panels, a door and glass between some columns |
| modern, **third wording** | stays open (columns, beams, railings) | railings | bays open (the background shows through on the left, railings on the right), one bay with a glazed entrance door |
| contemporary, second wording (earlier) | stays open | railings | open on columns |
| contemporary, **third wording** | stays open | railings | bays open (the background shows through on the left, railings and planters on the right), one bay with a glazed entrance door |

- **In both new renders one ground-floor bay is glazed as an entrance.** The wording says "do not enclose any of them with glass or walls"; whether one glazed entrance bay among open bays counts as enclosing is the user's call. Single samples.
- The site cabin in front of the ground floor is gone in both new renders. It is a compositing matter, not the sentence: the photo reader calls the cabin "wall", so the composite takes the render's version of that spot (item 3 of D5.10).

### To run the gate

1. Put 10 or more photos (jpg, png or webp) in `bench/photos/` (gitignored): finished and under-construction buildings, straight-on and corner views, narrow shopfronts and full fronts, some with trees, poles or scaffolding in front. A spare or two helps: the photo read may reject one.
2. From `server/`: `node scripts/compare.mjs --max-usd 8` lists the photos and the cost without calling anything. Add `--yes` to run it, only on the user's "go". 8 photos: 32 design renders and 32 idea renders; each rejected attempt adds one.
3. `node scripts/compare.mjs --vote <run folder>` opens the voting page. A second voter adds `--voter designer`.

**Pass rule** (the user's, 2026-12-04): v3 wins or ties on at least 80% of voted pairs, judged separately for designs (16 or more voted) and for ideas (16 or more voted); **14 each from 2026-12-05** (the user's). The plan's other line still applies: no B image ticked for invented floors or openings. `npm test` green.

**If it passes:** `PROMPT_VERSION=v3`, `ALPHA_INWARD=1`, `FINAL_STRUCTURE_CHECK=1` and `REEL_CHECK=1` become the defaults in one commit, the result is recorded here, and `v3/perf-design` is merged into `main` (not pushed). **If it fails:** stop and show which pairs lost and why.

### The in-front sentence (2026-12-06, branch `v3/in-front` `78cbba6`; tried, not merged)

"Leave everything in front of the building exactly as it is: site cabins, containers, vehicles, poles, signs and trees." right after the open-floor sentence, v3 designs only. Four renders on FLUX 3 Image, one each, one at a time (`decisions.md` D5.11 fixed the rule before the first one, D5.12 has the result). Page: `bench-out/front-2026-12-06T05-54-46/index.html`. Match to the photo in a box (NCC / mean |diff|, higher / lower is closer to the photo), baseline then new:

| Picture | Object box | Baseline | With the sentence | Small balconies' railings (photo 1) |
|---|---|---|---|---|
| p01 modern | cabin | -0.30 / 127 | 0.97 / 4 | much thinner, none on the top-right one (baseline: all five clear) |
| p01 contemporary | cabin | -0.31 / 130 | 0.91 / 15 | all five gone (baseline: all five clear) |
| p03 modern | crane | 0.92 / 14 | 0.99 / 4 | |
| p05 modern | pallets right / left / trees | 0.02 / 53, 0.10 / 54, 0.63 / 26 | 0.89 / 18, 0.82 / 18, 0.63 / 24 | |

The baselines are the third-wording renders re-composited with the rim fix (p01) and the voted v3 pictures (p03, p05). The cabin, the crane and the pallets stay, but the small balconies of photo 1 lose their railings, which was the user's condition, so the sentence is out. Single samples. Cost $0.40 (BFL reported 10 credits per render), 48 to 59 s per render.

## FLUX 3.1 Image: benchmark and migration (2026-12-06, branch `v3/flux31`)

The user asked for the primary BFL model to move from FLUX 3 Image to FLUX 3.1 Image, Quality mode by default and Fast configurable. `decisions.md` D9.1 has what BFL says and the rules fixed before any paid render; D9.2 has the full write-up. Page: `bench-out/flux31-2026-12-06T06-20-28/index.html`. Four saved requests replayed (the prompts carry the in-front sentence, which is not shipped, for all models), single samples, three inputs rendered on FLUX 3.1 (photo 5 not rendered: budget).

| Input | Model | Alignment ncc | BFL render s | Total s | BFL cost (credits) |
|---|---|---|---|---|---|
| p01 modern | FLUX 3 / 3.1 Fast / 3.1 Quality | 1.000 / 0.997 / 0.994 | 46.7 / 4.7 / 6.1 | 59.3 / 15.8 / 13.6 | 10 / 5.5 / 14 |
| p01 contemporary | FLUX 3 / 3.1 Fast / 3.1 Quality | 0.995 / 0.997 / 0.994 | 39.3 / 4.5 / 6.8 | 47.6 / 13.5 / 16.6 | 10 / 5.5 / 14 |
| p03 modern | FLUX 3 / 3.1 Fast / 3.1 Quality | 0.938 / 0.917 / 0.921 | 44.6 / 3.2 / 6.2 | 56.0 / 12.0 / 15.6 | 10 / 5.5 / 14 |

- **Faster:** BFL's render takes about 4 s (Fast) or 6 s (Quality) against about 43 s; end to end 12 to 17 s against 48 to 59 s.
- **Same geometry** by the alignment check. **One clear regression** on the three: photo 1 modern, where FLUX 3 kept the open floor and the open ground floor and both FLUX 3.1 modes glazed the floor, walled in the ground floor (an entrance portal, small trees) and removed the cabin. Photo 1 contemporary and photo 3 were fine. Fast and Quality look alike.
- **Costs more per design:** BFL reported 14 credits ($0.14) for Quality and 5.5 ($0.055) for Fast against 10 ($0.10) for FLUX 3. These are half the list price (Quality $0.28, Fast $0.11) because of BFL's promotion until 17 December.
- **Not tested:** material accuracy with swatch references (none exist yet), photo 5, anything beyond single samples.
- **Decision:** the default first moved to FLUX 3.1 Quality (`decisions.md` D9.2); **after the check on the prompt we ship (next section) it is FLUX 3 again** (D9.5). FLUX 3.1 stays in the code, off.
- **Money:** the benchmark cost $0.585 for six renders by BFL's figures, above my estimate; D9.2 item 6.

### The check on the prompt we ship (2026-12-06, `decisions.md` D9.4 and D9.5)

The user's check: five design inputs, no in-front sentence, FLUX 3 (the third-wording renders for photo 1, new draws for photos 5, 7 and 2) against FLUX 3.1 Quality and Fast replaying the same request, one render at a time, cap $1.50. Rules and the open elements of each photo were written before any render. Page: `bench-out/shipped-2026-12-06T08-43-49/index.html` (not in git). Cost $1.275 by BFL's reported cost.

| Input | FLUX 3 | FLUX 3.1 Fast | FLUX 3.1 Quality | Alignment ncc (FLUX 3 / Fast / Quality) |
|---|---|---|---|---|
| p01 modern | all open | **fails**: ground floor walled, part of the open floor glazed | **passes** | 0.997 / 0.997 / 0.995 |
| p01 contemporary | all open | **fails**: ground floor wood-panelled | **passes** | 0.990 / 0.998 / 0.994 |
| p05 modern (flag) | itself closes the arcade into storefront bays | **fails**: arcade glazed, guard rails invented | **fails**: arcade glazed, guard rails and a roof railing invented | 0.963 / 0.647 / 0.611 |
| p07 contemporary | balcony bands and podium kept | **fails**: bands flattened, podium glazed | **fails**: bands flattened, podium glazed and planted | 0.975 / 0.800 / 0.802 |
| p02 modern (flag: top floor) | left balconies kept open | **fails**: balconies glazed in | **fails**: balconies glazed in | 0.991 / 0.988 / 0.966 |
| **Passes (4 of 5 needed)** | | **0 of 5** | **2 of 5** | |

**Neither mode passes, so by the user's rule the default is FLUX 3 for everything** (`BFL_FINAL_PATH` and `BFL_REEL_PATH` on `/v1/flux-3-image`, `1f8f814`). BFL's render time (FLUX 3 35 to 47 s; 3.1 Fast 3 to 5 s, Quality 4 to 8 s) and the whole call (48 to 59 s against 12 to 17 s) are given up: quality comes before speed. Single samples, one reader.

## Release check: load tests against fake providers (2026-12-06, `main` at `cf1aa95`)

`node scripts/loadtest.mjs --sessions N --bfl-latency-scale S --no-warmup`, real time (`TIME_SCALE=1`), `caffeinate` on, 2 vision threads, the fixture photo, one process on this laptop (Apple M5, 10 cores), **every default on**: FLUX 3, the render broker, the Phase 5 settings, Phase 4's `STRICT_SYSTEMS` and `SCOPED_PROMPTS` (the art director is off). No paid calls. Times are seconds, p50 / p90. **Steady state** (`--no-warmup`) is the only run that can be compared with Phase 1: see the next section.

| Sessions, BFL times | | Complete | 429s / submissions | `bfl_busy` | Ideas on Klein | Final retries | First idea | Four designs | Four "More ideas" | Whole session |
|---|---|---|---|---|---|---|---|---|---|---|
| 10, x1 | Phase 1 (4 December) | 10/10 | 0 / 120 | 0 | 0 | 0 | 13.2 / 21.6 | 61.6 / 66.6 | 63.8 / 68.2 | 102.3 / 105.9 |
|  | **release check: FLUX 3 (the default)** | 10/10 | 0 / 120 | 0 | 0 | 0 | 13.2 / 21.5 | 57.7 / 67.6 | 62.8 / 65.3 | 99.5 / 106.4 |
|  | earlier run of the same settings, before the Phase 2 merge | 10/10 | 0 / 120 | 0 | 0 | 0 | 13.2 / 21.5 | 58.1 / 69.9 | 64.4 / 67.7 | 100.9 / 108.3 |
|  | FLUX 3.1 Quality (off; for the record) | 10/10 | 0 / 120 | 0 | 0 | 0 | 10.2 / 18.2 | 30.1 / 33.1 | 33.7 / 35.5 | 72.1 / 74.2 |
| 20, x1 | Phase 1 (4 December) | 20/20 | 0 / 240 | 0 | 0 | 0 | 20.2 / 23.6 | 93.4 / 104.1 | 136.7 / 139 | 179.3 / 185.7 |
|  | **release check: FLUX 3 (the default)** | 20/20 | 0 / 240 | 0 | 0 | 0 | 19.8 / 23.6 | 93 / 104.2 | 135 / 138.7 | 178.9 / 184.5 |
|  | FLUX 3.1 Quality (off; for the record) | 20/20 | 0 / 240 | 0 | 0 | 0 | 17 / 19.8 | 59.4 / 62.8 | 70.1 / 72.4 | 112.1 / 116.1 |
| 10, x2.5 | Phase 1 (4 December) | 10/10 | 0 / 120 | 0 | 0 | 0 | 29.7 / 46.3 | 138 / 164.7 | 165.2 / 184.5 | 223.1 / 231.1 |
|  | **release check: FLUX 3 (the default)** | 10/10 | 0 / 120 | 0 | 0 | 0 | 29.7 / 46.3 | 134.6 / 165.3 | 166.1 / 190.8 | 223.7 / 231.5 |
|  | earlier run of the same settings, before the Phase 2 merge | 10/10 | 0 / 120 | 0 | 0 | 0 | 29.7 / 46.3 | 135 / 165.5 | 166.1 / 190.9 | 223.7 / 231.6 |
|  | FLUX 3.1 Quality (off; for the record) | 10/10 | 0 / 120 | 0 | 0 | 0 | 25.2 / 46.1 | 69.6 / 78.8 | 98.4 / 107.8 | 147.1 / 151.5 |
| 20, x2.5 | Phase 1 (4 December) | 20/20 | 0 / 240 | 0 | 0 | 0 | 51.1 / 67.2 | 299.7 / 332.5 | 344.7 / 378.1 | 443.5 / 456 |
|  | **release check: FLUX 3 (the default)** | 20/20 | 0 / 240 | 0 | 0 | 0 | 50.3 / 63 | 301.3 / 332.3 | 344.8 / 370.5 | 441.6 / 455 |
|  | FLUX 3.1 Quality (off; for the record) | 20/20 | 0 / 240 | 0 | 0 | 0 | 44.7 / 49.3 | 145.4 / 152.6 | 198 / 214.7 | 274.2 / 276.7 |

- **Every visitor complete in every run (60 of 60), 0 BFL 429s in 720 submissions, 0 `bfl_busy`, 0 ideas on Klein or Gemini, 0 design retries, 0 priority violations**; the BFL lane reached its limit (peak 22 active) and the harness's event-loop delay was 12.1 ms at p99 and at most 78 ms in the worst run, so the harness is not what is measured.
- **With the FLUX 3 default the release check reproduces Phase 1; it is not faster.** Medians, release check against Phase 1: 10 visitors x1: first idea 13.2 s (Phase 1 13.2), four designs 57.7 s (61.6); 20 visitors x1: first idea 19.8 s (Phase 1 20.2), four designs 93 s (93.4); 10 visitors x2.5: first idea 29.7 s (Phase 1 29.7), four designs 134.6 s (138); 20 visitors x2.5: first idea 50.3 s (Phase 1 51.1), four designs 301.3 s (299.7). The largest difference in any median (first idea, four designs, "More ideas" or whole session) is 6.3% (finals4_s, std 10 visitors). So the speed-up of Phase 2 is **not visible in this lab** (its gate asked for lower medians than Phase 1; see the Phase 2 section): the fake has constant render and read times and an in-memory store (`decisions.md` D0.4), so the waits Phase 2 removed cost it almost nothing; and what Phases 3 to 5 add costs nothing measurable either.
- Runs of the same settings before the Phase 2 merge (`load-2026-12-06-control-*`, 10 visitors) gave four designs 58.1 s and whole session 100.9 s at x1, against 57.7 s and 99.5 s now.
- The FLUX 3.1 rows (**off**, kept for the record) are faster only because the fake's FLUX 3.1 render time (7.7 s in Fast, 9.8 s in Quality, measured on 4 MP edits on 2026-12-06) is shorter than the 12 s and 25 s placeholders it uses for FLUX 3: four designs 30.1 s at 10 visitors x1. The fake does not vary its time with the picture size, and the 3.1 times come from six real renders.
- The vision pool is not the limit at 10 visitors: 2 and 4 vision threads gave the same numbers (first idea 17.6 s, four designs 63.8 s, session 147 s in both; measured on the FLUX 3.1 runs with the restart limit on, `64d3d79`).

- Files: `load-2026-12-06-final-{std,slow}-{10,20}.json` (the release check, FLUX 3, `cf1aa95`) and `load-2026-12-06-final-restart-std-10.json`; `load-2026-12-06-flux31-*` and `flux31-restart-*` (FLUX 3.1 Quality, off); `load-2026-12-06-control-{std,slow}-10.json` (FLUX 3 before the Phase 2 merge); Phase 1: `load-2026-12-04-p1-*`. Each file says what it measured in `meta` (`bfl_restart_limit`, `git`).

### The first ten minutes after a restart

Since review fix `29bbada` the broker holds the BFL lane at `BFL_MIN_CONCURRENT` (8) for the first 600 s of a process (`bflWarmupS` in `brokerFromEnv`): tasks BFL accepted before a restart are not recovered, so a new process must not fill the account at once. The load test starts a fresh process, so **by default a run measures that limit, not steady state, and every load run on `main` since that fix was capped at 8 while the Phase 1 runs (4 December, before the fix) ran at 22.** `loadtest.mjs --no-warmup` (`13cab15`) ends the limit before the first request; its reports say which they measured (`meta.bfl_restart_limit`). Without it, the same runs:

| Sessions, BFL times | | Complete | 429s / submissions | `bfl_busy` | Ideas on Klein | Final retries | First idea | Four designs | Four "More ideas" | Whole session |
|---|---|---|---|---|---|---|---|---|---|---|
| 10, x1 | **FLUX 3 (the default), restart limit on** | 10/10 | 0 / 120 | 0 | 0 | 0 | 18.2 / 22.5 | 128.4 / 149.9 | 187.1 / 193.8 | 239.5 / 254.4 |
| 10, x1 | FLUX 3.1 Quality, restart limit on (off; for the record) | 10/10 | 0 / 120 | 0 | 0 | 0 | 17.6 / 19.3 | 63.8 / 68.7 | 99 / 114.2 | 147.3 / 158.9 |
| 20, x1 | FLUX 3.1 Quality, restart limit on (off; for the record) | 20/20 | 0 / 240 | 0 | 0 | 0 | 27.4 / 37.2 | 150.6 / 166.6 | 203.9 / 221.3 | 294.1 / 316.8 |
| 10, x2.5 | FLUX 3.1 Quality, restart limit on (off; for the record) | 10/10 | 0 / 120 | 0 | 0 | 0 | 46.3 / 48.4 | 192.7 / 213.1 | 232.7 / 314.5 | 350.8 / 380.7 |
| 20, x2.5 | FLUX 3.1 Quality, restart limit on (off; for the record) | 20/20 | 0 / 240 | 0 | 0 | 0 | 68.5 / 90 | 412.5 / 460.4 | 452.1 / 566.8 | 650.1 / 666.2 |

So for ten minutes after every start, ten visitors at once wait about 2.2 times as long for their four designs as in steady state (128.4 s against 57.7 s at x1; whole session 239.5 s against 99.5 s) and are slower than the Phase 1 lab. That is the price of the restart limit, written in `deploy-checklist.md`. The FLUX 3.1 rows were run before `--no-warmup` existed, on `64d3d79`.

### The staging run with real providers (2026-12-06, 16:44 to 16:55, `main` at `cf1aa95`)

`node scripts/staging.mjs --photos ../bench/photos --pick <5 bench photos> --max-usd 4.5 --label release-check --yes`, started by a wrapper that first checked that no other run was going and read BFL's balance (free `GET /v1/credits`, a number only) before and after. One process on this laptop with an in-memory store (`MONGO_URI` removed), **real BFL (FLUX 3 for ideas and designs), real Gemini and the live Modal reader**, five photos from `bench/photos` uploaded within one second, each visitor answering the brief, asking for "More ideas" once and getting four designs: 12 BFL renders each, 60 in all. Result file: `staging-2026-12-06-release-check.json`. The cap was $4.50 (below your $5), counted on BFL's reported cost; it was not reached.

**Read the times with two things in mind.** (1) The process had just started, so the BFL lane was held at 8 concurrent calls for the whole run (the restart limit above); in steady state it would be 22. (2) The live Modal reader has no memory snapshot yet (cold read about 34 s, worst 63 s; the snapshot arrives with the next Modal deploy), and five photos at once start five containers. Seconds from the upload:

| Visitor | Photo read | First idea | Four ideas | Four designs | Four "More ideas" | Whole session |
|---|---|---|---|---|---|---|
| 1 | 103 | 30 | 50 | 415 | 535 | 638 |
| 2 | 74 | 40 | 67 | 198 | 552 | 627 |
| 3 | 81 | 61 | 91 | 216 | 468 | 559 |
| 4 | 79 | 85 | 136 | 261 | 484 | 620 |
| 5 | 80 | 94 | 151 | 306 | 420 | 571 |
| **median** | **80** | **61** | **91** | **261** | **484** | **620** |

- **All five visitors complete; every one of the 60 renders came from FLUX 3 on BFL: 0 ideas on Klein or Gemini, 0 layout drafts, 0 design retries** (generation log: `delivered_by` bfl 40 + 20, one attempt each, no failed call).
- **Cost per visitor $0.784** by BFL's reported cost (4.8 credits an idea at 1K, 10 a design at 2K; no promotion on FLUX 3), the same as the list estimate: **$3.92 for the five**. BFL's balance went from 567 to 199 credits, **$3.68, 24 credits less than the reported cost**; the reported cost is the safe upper bound. Gemini calls and the Modal GPU reads are not counted.
- **BFL answered 429 to 265 of 325 submissions (82%). The target is at most 1%, so it is not met outside the lab (the lab: 0).** The broker put every refused job back in line, so nothing failed and nothing gave up (0 `bfl_busy`), but 193 of the refusals hit ideas and 72 hit designs, the first came 153 s into the run and the last 593 s in, and most of the time between was spent in back-off (retry delays 1.3 to 12.5 s, median 9.8 s). **BFL refused while the broker had only 1 to 7 of its own calls active (median 3 not yet rendered, 4 not yet downloaded)**, yet it had accepted 8 at once earlier: the peak was 8, the first 150 s ran with 8 in flight and no refusal, and 6 of the 20 designs were accepted while 8 tasks were active. **A fixed per-account limit below 8 cannot explain that, so the cause is unknown.** Three candidates: (a) another consumer of the same key (it is shared, and the live site can hold up to 22 slots on it; the balance did not fall by more than this run spent, which speaks against other spending, but BFL's side cannot be seen from here); (b) BFL's own capacity, which would refuse whatever our count; (c) a rate or sliding-window limit that the broker's own 265 retries (about 0.6 requests a second) kept feeding. This is the first real evidence on BFL's limit; `decisions.md` D0.2 had assumed 24 for every endpoint. The counts come from the run's server log, kept with `analyze-429.py` in `bench-out/staging-2026-12-06-release-check/` (not in git: the log holds this machine's paths).
- **First idea:** median 61 s, slowest 94 s. Visitors 1 and 2 filled the eight slots with their four ideas each, so the first ideas of visitors 3 to 5 waited for slots to free (BFL renders an idea in about 40 s); with 22 slots all five would start at once and the first idea would be about 40 s for everyone (an inference, not measured).
- **Four designs:** 198 to 415 s from the upload, median 261 s. They start after the photo read (74 to 103 s: five cold Modal containers at once, Gemini facts, `readFloors`), then wait in line behind the ideas and the 429 back-off (design `wait_s` median 60 s, p90 74 s).
- **Real BFL render times:** ideas 40.2 s median (p90 53.8 s), designs 41.5 s (p90 49.0 s), 1.4 s queued at BFL, 2.2 s to accept, 3.6 s to download. The fake's placeholders were 12 s and 25 s, so **the lab's absolute times do not predict these**; the lab shows the broker's behaviour, not speed.
- **No real-traffic baseline exists.** `baseline.md` section 2 (the production generation log) was never filled: nobody gave me read access, and the staging run's in-memory log is gone, so these are the first real numbers and have nothing to be compared with except the lab's. The report above is `genlog-report.mjs`'s own summary function over the run's records.

What to do about the 429s (not done: it is tuning, which you did not ask for). Ask BFL in writing: (1) FLUX 3 Image's concurrency limit on this account, and whether it depends on image size; (2) whether a 429 can come from BFL's own load rather than from this account's count; (3) whether refused requests count against a rate limit; (4) whether a 429 carries `Retry-After`. Find out whether the live site or anything else uses the same key. **Lower `BFL_MIN_CONCURRENT` and `BFL_MAX_CONCURRENT` only if BFL confirms a fixed limit below 8**: for the other causes it would only throttle below the 8 that BFL demonstrably accepted. Until then watch `rate_429` under `bfl_stats` in `/health?deep=1` in the first hour after a deploy.

## Phase 4: design brain v2. Code on `v3/phase4` 2026-12-04, **gate not run**

All settings off (`STRICT_SYSTEMS=0`, `ART_DIRECTOR=0`, `ART_DIRECTOR_REEL=0`, `SCOPED_PROMPTS=0`). With them off the 60 golden design cases and the v2 prompts match exactly. Choices and consequences: `decisions.md` D4.

- Spec audit: 50 briefs (every niche, 10 system choices, 4 budgets, 5 scopes), their designs, two rounds of ideas and every candidate: no problem.
- Smoke run with all four on (3 sessions, fake providers): 3 of 3 complete. The load test's fake director answers nothing, so all 11 asks were fallbacks.
- `npm test`: 231 passed, 0 failed, 1 skipped (needs a real MongoDB), 232 in all.
- One like, then a brief save (fake providers): today 3 designs re-render and no director call; with `ART_DIRECTOR=1`, 4 designs and 1 call. The fake always picks the second candidate, so the real number can differ.
- No paid call on 2026-12-04. The numbers above are from before the fixes below.

### To run the gate

From `server/`: `node scripts/compare.mjs --review --max-usd 10` lists photos and cost without calling anything; add `--yes` only on the user's "go" (10 photos: 80 renders, about $8). Then `node scripts/compare.mjs --vote <run folder>`. Pass: spec audit 100%; Phase 4 suits the building better on at least 6 of 10 photos; the fallback rate and the first-idea call time are accepted.

## Phase 4 fixes and director smoke test, 2026-12-05. **Gate still not run**

The glazing rule, glass-only drawing and pricing, and sticky director picks: `decisions.md` D4.2 to D4.4.

`npm test` after each step (passed / in all; 0 failed each time; 1 skipped needs a real MongoDB): merge of `v3/perf-design` 233 / 234; glazing 236 / 237; glass only 241 / 242; sticky picks 244 / 245.

**Sticky picks, designs rendered again / art-director calls** (fake providers, 5 sessions, one save after each step). The director-off column is unchanged by the fix; ranges are over the sessions, which are seeded differently.

| Step | Director off | Director on, before | Director on, after |
|---|---|---|---|
| 1st like | 3 to 4 / 0 | 4 / 1 | 0 / 0 |
| 2nd like | 0 / 0 | 0 / 1 | 0 / 0 |
| 3rd like | 2 / 0 | 3 / 1 | 0 / 0 |
| "not this" on a product held by one design (new session) | 2 to 3 / 0 | 3 / 1 | 1 / 1 |

The fake director always picks the second candidate, so real counts can differ for "not this"; a like asks nobody.

**Director smoke test, real Gemini** (`gemini-3.8-flash`, 10 questions, 14 requests; details in D4.5): per question p50 14.0 s, p90 45.5 s; per answered request 7.7 to 14.9 s; 5 requests hung past 30 s. At the current 4 s limit 10 of 10 fall back; at 20 s, 3 of 10. **4 s is not enough.** Proposed 20 s; not changed.

**Review dry run** (`--review --max-usd 10`, nothing called): 8 photos, 64 renders, about $6.40 before retries; 16 director calls and the photo reads not counted. It needs 10 voted photos, so it cannot pass with 8.


## Phase 4 gate, 2026-12-06: not passed (details in decisions.md D4.8 to D4.13)

Blind review, 10 buildings, four designs each, today's (A) against `STRICT_SYSTEMS` + art director + scoped prompts (B); all renders BFL, run folders `bench-out/review-2026-12-06T01-59-36` (photos 1 to 6 kept) and `review-2026-12-06T05-59-31` (the set voted; photos 7 to 10 re-drawn after BFL credits ran out in the first run). Votes: `docs/v3/review-2026-12-06-votes.json`.

| | |
|---|---|
| B better | 5 (1, 2, 4, 6, 7) |
| A better | 2 (5, 8) |
| No difference | 3 (3, 9, 10) |
| Images ticked invented | B 3 of 40 (photo 5 premium; photo 6 contemporary, premium); A 5 of 40 |
| Gate | needs B on at least 6 and no B image ticked invented: **not passed** |
| Art director | 4 of 20 calls fell back (9.3 s limit), first-idea median 5.1 s, max 9.3 s |
| Cost | second run: 32 BFL renders at 10 credits = $3.20 (first run: 48 clean BFL renders, $4.80, plus the failed part, see D4.8) |

Defaults after the gate (the user's rule for a failed gate): `STRICT_SYSTEMS=1`, `SCOPED_PROMPTS=1`, `ART_DIRECTOR=0`, `ART_DIRECTOR_REEL=0`.
