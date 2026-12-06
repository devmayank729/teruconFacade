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

### To run the gate

1. Put 10 or more photos (jpg, png or webp) in `bench/photos/` (gitignored): finished and under-construction buildings, straight-on and corner views, narrow shopfronts and full fronts, some with trees, poles or scaffolding in front. A spare or two helps: the photo read may reject one.
2. From `server/`: `node scripts/compare.mjs --max-usd 8` lists the photos and the cost without calling anything. Add `--yes` to run it, only on the user's "go". 8 photos: 32 design renders and 32 idea renders; each rejected attempt adds one.
3. `node scripts/compare.mjs --vote <run folder>` opens the voting page. A second voter adds `--voter designer`.

**Pass rule** (the user's, 2026-12-04): v3 wins or ties on at least 80% of voted pairs, judged separately for designs (16 or more voted) and for ideas (16 or more voted); **14 each from 2026-12-05** (the user's). The plan's other line still applies: no B image ticked for invented floors or openings. `npm test` green.

**If it passes:** `PROMPT_VERSION=v3`, `ALPHA_INWARD=1`, `FINAL_STRUCTURE_CHECK=1` and `REEL_CHECK=1` become the defaults in one commit, the result is recorded here, and `v3/perf-design` is merged into `main` (not pushed). **If it fails:** stop and show which pairs lost and why.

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

