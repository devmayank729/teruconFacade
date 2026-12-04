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

## Phase 5: realism and no invented geometry. Code complete 2026-12-04, **gate not run**

All four settings are off by default (`PROMPT_VERSION=v2`, `ALPHA_INWARD=0`, `REEL_CHECK=0`, `FINAL_STRUCTURE_CHECK=0`), so nothing changes in production until the gate passes. Choices and deviations: `decisions.md` D5.

- `npm test`: 195 passed, 0 failed, 1 skipped (needs a real MongoDB), 196 in all.
- Smoke run with all four on (3 sessions, fake providers, 0.2 × time, nothing written): 3 of 3 sessions complete; 36 checks (8 ideas and 4 designs each); none turned down, none unchecked. The fakes say nothing about how often the real check rejects, or how long it takes.
- No paid call has been made.

### To run the gate

1. Put 10 or more photos (jpg, png or webp) in `bench/photos/` (gitignored): finished and under-construction buildings, straight-on and corner views, narrow shopfronts and full fronts, some with trees, poles or scaffolding in front. A spare or two helps: the photo read may reject one.
2. From `server/`: `node scripts/compare.mjs --max-usd 9` lists the photos and the cost without calling anything. Add `--yes` to run it, only on the user's "go". 10 photos: 40 design renders (about $4.00) and 40 idea renders (about $1.92); each rejected attempt adds one.
3. `node scripts/compare.mjs --vote <run folder>` opens the voting page. A second voter adds `--voter designer`.

**Pass rule** (the user's, 2026-12-04): v3 wins or ties on at least 80% of voted pairs, judged separately for designs (16 or more voted) and for ideas (16 or more voted). The plan's other line still applies: no B image ticked for invented floors or openings. `npm test` green.

**If it passes:** `PROMPT_VERSION=v3`, `ALPHA_INWARD=1`, `FINAL_STRUCTURE_CHECK=1` and `REEL_CHECK=1` become the defaults in one commit, the result is recorded here, and `v3/perf-design` is merged into `main` (not pushed). **If it fails:** stop and show which pairs lost and why.

## Phase 4: design brain v2. Code on `v3/phase4` 2026-12-04, **gate not run**

All settings off (`STRICT_SYSTEMS=0`, `ART_DIRECTOR=0`, `ART_DIRECTOR_REEL=0`, `SCOPED_PROMPTS=0`). With them off the 60 golden design cases and the v2 prompts match exactly. Choices and consequences: `decisions.md` D4.

- Spec audit: 50 briefs (every niche, 10 system choices, 4 budgets, 5 scopes), their designs, two rounds of ideas and every candidate: no problem.
- Smoke run with all four on (3 sessions, fake providers): 3 of 3 complete. The load test's fake director answers nothing, so all 11 asks were fallbacks.
- `npm test`: 231 passed, 0 failed, 1 skipped (needs a real MongoDB), 232 in all.
- One like, then a brief save (fake providers): today 3 designs re-render and no director call; with `ART_DIRECTOR=1`, 4 designs and 1 call. The fake always picks the second candidate, so the real number can differ.
- No paid call. The art director has never been sent to the real Gemini.

### To run the gate

From `server/`: `node scripts/compare.mjs --review --max-usd 10` lists photos and cost without calling anything; add `--yes` only on the user's "go" (10 photos: 80 renders, about $8). Then `node scripts/compare.mjs --vote <run folder>`. Pass: spec audit 100%; Phase 4 suits the building better on at least 6 of 10 photos; the fallback rate and the first-idea call time are accepted.
