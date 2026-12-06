# v3 final report (2026-12-06)

Written at the end of the integrator run (Claude Code #1) from your integrator prompt of 2026-12-06. Every number below is from `docs/v3/results.md`, `docs/v3/decisions.md`, `docs/v3/phase2-ops.md`, `docs/v3/phase3.md` or the JSON files beside them; the 429 timeline of section 4.3 is counted from the staging server log kept in `bench-out/` (not in git). **Nothing is pushed.** Section 9 has the command.

## 1. In one paragraph

The work is merged on local `main` (nothing is pushed) and the tests are green: 332 tests, 331 passed, 1 skipped. **In the lab the render broker removed the 429 storm** (the old code had 67 to 83% of BFL submissions refused at 10 to 20 visitors; with the broker 0%, every visitor complete). The lab cannot show speed: the release check reproduces Phase 1 and the Phase 2 speed gate is not shown. **Real providers changed the picture.** In the one staging run (5 visitors, FLUX 3, $3.92) every visitor completed and every render came from FLUX 3, with no fallback, **but BFL answered 429 to 82% of submissions while the broker had only 1 to 7 of its own calls in flight**, although it had accepted 8 at once earlier in the run: the cause is unknown (another user of the key, BFL's own load, or a rate limit that the broker's retries kept feeding). That needs BFL's written answer before real traffic. Real renders also take about 40 s each, so in that run the first idea came after 61 s and four designs after 261 s (median, from the upload; the lane was held at 8 after a start and the Modal reader had no snapshot), against 13 s and 58 s in the lab. **Quality:** the Phase 5 and Phase 4 blind votes both missed their lines; by your rules the designs are on prompt v3, Phase 4's strict systems and scoped prompts are on, the art director and both structure checks are off, and **FLUX 3 stays the model**: FLUX 3.1 is in the code, off, because it failed your check on the shipped prompt. **Waiting on others:** BFL's answer on its limit, Terucon's server, Terucon's swatch photos (the Phase 3 real check, about $2) and the optional 20-photo review. **BFL's balance is 199 credits ($1.99):** top it up before the next paid step.

## 2. The plan's targets (`implementation.md` section 1), one by one

| Target | Result | Verdict |
|---|---|---|
| Quality at least as good as today (blind review on 20 photos, wins or ties on 80% of pairs, no invented floors, balconies or openings) | The 20-photo review was **not run** (you said to skip it; section 7). The two blind votes that were run did not reach the line: Phase 5 designs won or tied 75% of 16 pairs (80% needed), ideas 50%; Phase 4 (B against A) won 5 of 10 buildings, 3 of 40 B images ticked invented. You chose the defaults after each | **Not shown**; decided by you |
| Ten users at once: 0 renders fail with `bfl_busy`; every session gets 4 ideas and 4 designs | 10 and 20 visitors, at both latency settings: every visitor complete, 0 `bfl_busy`, 0 ideas on Klein or Gemini, 0 design retries; with real providers: five visitors, all complete, 60 of 60 renders by FLUX 3, 0 `bfl_busy`, no fallback | **Met** |
| Fast first image: with 10 sessions, p90 at most one render time + 10 s above a single user (the Phase 1 gate's rule) | Single user 8.7 s (x1) and 20.8 s (x2.5). Ten visitors: p90 21.5 s against a limit of 8.7 + 12 + 10 = 30.7 s (x1), and 46.3 s against 20.8 + 30 + 10 = 60.8 s (x2.5), on the fake's FLUX 3 times (worked by hand: `gate-phase1.mjs` needs a single-user run of the same day). **With real providers, right after a start** (5 visitors, the lane held at 8, the Modal reader cold): first idea 30 s for the visitor who did not wait and 94 s for the slowest; by the same arithmetic (30 s + about 40 s of render + 10 s) the limit would be about 80 s, so visitors 4 and 5 (85 s and 94 s) are over it (section 4.3) | **Met in the lab; over the line with real providers right after a start** |
| No rate-limit storms: 429s / submissions at most 1% | Lab: 0 of 120 (10 visitors) and 0 of 240 (20 visitors) in every run; the baseline code gave 67% to 83%. **Real staging run (5 visitors, FLUX 3): 265 of 325 submissions (82%) were answered 429**, with only 1 to 7 of the broker's own calls in flight (section 4.3) | **Met in the lab, not with real providers** |
| Designs follow the customer and the catalogue (spec audit over 50 generated briefs) | Spec audit over 50 generated briefs (every niche, 10 system choices, 4 budgets, 5 scopes; the designs, two rounds of ideas and every candidate): no problem found (`test/spec-audit.test.js`, run with the Phase 4 code) | **Met** |
| Cost under control: logged per session, with a hard cap | `usd_est` in every generation record; `SESSION_MAX_USD=3.00` stops a session's renders (`session_budget`); BFL's own reported cost is logged next to our estimate. About $0.78 for 8 ideas and 4 designs on FLUX 3; measured in the staging run: $0.784 a visitor by BFL's reported cost, $3.92 for five | **Met** |

## 3. What is done, phase by phase

**Phase 0, baseline and harness.** A load test against fake providers (`scripts/loadtest.mjs`), the fakes (`test/helpers/fake-providers.js`), a read-only generation-log report (`scripts/genlog-report.mjs`) and read-only BFL counters in `/health?deep=1`. Baseline (today's code of 4 December, fake BFL): at 10 visitors 67% of BFL submissions got a 429 (240 of 360); at 20 visitors 75% (722 of 962), with 4 renders that gave up (`bfl_busy`), 2 ideas that fell to Klein and 2 designs retried; at 10 visitors and slow BFL (x2.5) 83% (569 of 689), 16 `bfl_busy`, 11 ideas on Klein, 5 design retries. `docs/v3/baseline.md`.

**Phase 1, the render broker (accepted 2026-12-04).** One fair priority queue in front of BFL and Gemini (`src/broker.js`): first ideas before designs before more ideas, a 429 puts the job back in line, BFL's limit is respected (22 of its 24; the staging run shows BFL refusing below that, section 4.3), a per-session cost guard, "In line, about N s" on the page. Lab result: **0 BFL 429s and 0 `bfl_busy` at 10 and 20 visitors**, every visitor complete. An independent review (`docs/v3/review-phase1.md`) found three high-severity faults, fixed in `ce6894b` and `29bbada`, and a fourth in the merge (`5c32b5f`). One consequence you should know: since `29bbada` a new process holds the BFL lane at 8 concurrent calls for its first 10 minutes (section 4.2), so a restart under load is slower for ten minutes.

**Phase 2, the other waits (Codex for 2.1 and 2.4, agy for 2.2 and 2.3).**
- *2.1 catalogue and swatch cache:* loaded at start, reloaded after admin writes, refreshed every 5 minutes; renders call only `rt.catalogue()` and `rt.swatch()` (`test/phase3-cache.test.js`: ten lookups, one store read, one media read). The remaining `media.get` calls in a render read the customer's own photo files, not products.
- *2.2 image workers:* every task logs `vision <task>: wait=... run=...`. With ten visitors at once `finishRender` waited **0.34 s on average** in the final run (p90 1.6 s, max 2.7 s; 0.51 s with twenty visitors), 0.07 s in the run before Phase 4 was merged and 0.04 s in agy's: it moves with how the BFL answers happen to line up. The plan's limit for more threads is 1 s on average, so `TERUCON_VISION_THREADS` stays 2. `prepareRender`, `estimate` and `readFloors` queue 1.2 to 2.6 s on average when all ten arrive together; 2 and 4 threads gave the same end-to-end numbers.
- *2.3 Modal reader:* the scale-down window, minimum containers and memory snapshots are settings in `backend/.env` (`MODAL_*`). **Memory snapshots are on by default, from the next deploy:** median cold read 34.3 s to 16.6 s (-51.7%), worst 63.4 s to 18.3 s, warm read 11.5 s to 8.7 s, masks and geometry identical (five cold reads each, L40S, about $0.66 spent). Warm containers stay at 0 (about $1.95 an hour each; 10:00 to 20:00 IST would be about $585 a month: your decision, `docs/v3/phase2-ops.md`). In the 10-visitor load test the fake GPU started 10 containers.
- *2.4 retries:* Gemini takes a design only after a provider failure, not after a failed check (`FINAL_GEMINI_AFTER_CHECK_FAIL=0`); Klein takes an idea only after a provider error.
- *2.5 each image as it is ready:* checked in `index.html`: `reel_ready` and `final_ready` each update one card; nothing waits for all four. No change needed.
- **The Phase 2 speed gate is not shown by the lab.** It asks for a lower median first idea and four-designs time than Phase 1 with ten visitors. On the same fake times the release check gives a first idea of 13.2 s against 13.2 s (equal, **not lower**) and four designs in 57.7 s against 61.6 s (6% lower; a run of the same code before agy's merge gave 58.1 s, also 6% lower). One Phase 1 run cannot tell that from the spread between runs, so for the designs the gate is neither shown nor refuted, and for the first idea it is not met. The waits Phase 2 removed are milliseconds against the fake in-memory store; the real gain is the Modal cold read above, which only a deploy shows.

**Phase 3, real products in every render (Codex, merged 2026-12-06).** Product reference images in every photo-based render (`MAX_SWATCH_REFS=4`; base, ground, accent, glass in that order; the prompt rows name the image numbers), swatch upload normalizes to 1024 px JPEG, catalogue writes reject names containing product ids, missing swatches are logged once. Tests with fakes only (reference count, order and image numbers on every request). **The real-image quality check has not been done: it needs Terucon's swatch photos** (section 7). `docs/v3/phase3.md`.

**Phase 4, design brain v2 (Claude Code #2).** Merged 2026-12-06 after its `READY:` commit. The brief becomes a list of what a design may use (`src/requirements.js`): with `STRICT_SYSTEMS=1` every slot of every design and idea takes products only from the cladding systems the customer picked (or the niche's likely ones when they picked none); glass as the only system leaves the walls as they are; kept windows get no new glass. With `SCOPED_PROMPTS=1` the prompt lists only the wall parts and glazing in scope plus what must stay as it is, and no reference sample goes out for a wall that stays. An **art director** (one Gemini call that chooses among the solver's candidates, picks saved on the session so a later brief save does not re-render paid designs) is in the code behind `ART_DIRECTOR` and `ART_DIRECTOR_REEL`.

**The gate was not passed.** Blind review of 10 buildings, four designs each, today's (A) against the Phase 4 set (B): **B better on 5, A better on 2, no difference on 3** (6 of 10 were needed), and **3 of 40 B images were ticked invented** (none allowed; A had 5 of 40). The director fell back to the solver in 4 of 20 calls (9.3 s limit) and the call that would run before the first idea took a median 5.1 s (max 9.3 s), time `ART_DIRECTOR_REEL` would add to every first idea. By your rule for a failed gate: `STRICT_SYSTEMS=1` and `SCOPED_PROMPTS=1` are on (rendering only what the customer picked is a requirement, not a taste), **`ART_DIRECTOR=0` and `ART_DIRECTOR_REEL=0`** (`decisions.md` D4.13). The spec audit over 50 generated briefs (every niche, 10 system choices, 4 budgets, 5 scopes; the designs, two rounds of ideas and every candidate) found no problem (`test/spec-audit.test.js`). A 402 from BFL is now the code `bfl_credits_empty`: logged once per outage at error level, never resent, and the paid scripts stop on it. The paid review cost $5.10 (51 renders, then BFL's credits ran out, D4.8) and $3.20 on BFL's reported cost.

**Phase 5, realism and no invented geometry (decided by you 2026-12-06).** The blind vote did not pass (designs: v3 won or tied 75% of 16 pairs, 80% needed; ideas 50%). You switched the four **designs** to prompt v3 anyway and kept **ideas** on v2; both structure checks are off. Since then, on your instructions: the pale halo around buildings is fixed (sky within 40 px of the building identical to the photo in 6 of 6 test renders, before 1 to 10%); the open-terrace and open-ground-floor sentence (third wording) is in the design prompt; and the rim at the foot of the building is a tight edge (the fading band went from about 13 px to 1 to 1.6 px, sky untouched). One more sentence ("leave everything in front of the building as it is") was tried on four renders and **left out by your rule**: it kept the site cabin, the crane and the pallets but cost the small balconies of photo 1 their railings (`decisions.md` D5.12).

**FLUX 3.1 Image (your addition, 2026-12-06): built, checked, off.** The client supports FLUX 3.1 in Quality and Fast (request fields, prices, BFL's reported cost, logging, tests; the FLUX 3 request is unchanged and a test pins it). On the benchmark it was about 3.5 times faster end to end (12 to 17 s a render against 48 to 59 s) with the same geometry by the alignment check, but it cost more per design (BFL billed 14 credits for Quality, 5.5 for Fast, against 10 for FLUX 3; half the list price while its promotion runs until **17 December**). **On the prompt we ship, your check failed it:** Quality passed 2 of 5 inputs and Fast 0 of 5 (4 needed); it glazes balconies and open floors and flattens balcony bands that FLUX 3 keeps, and invents guard rails. **FLUX 3 stays the default** (`BFL_FINAL_PATH` and `BFL_REEL_PATH` on `/v1/flux-3-image`); switching 3.1 on is those two settings and `BFL_IMAGE_MODE` (`decisions.md` D9, `results.md`).

**Phase 8, release check.** Done except the 20-photo blind review (skipped on your instruction; section 7). **Load tests** at 10 and 20 visitors and both latency settings with every default on (FLUX 3, the broker, Phases 2 to 5): every visitor complete, 0 BFL 429s, 0 `bfl_busy`, no fallback, and the medians reproduce Phase 1 to within 6.3%; they do not beat it (section 4.1). **One staging run** with real providers (five visitors at once, FLUX 3, $3.92): every visitor complete and every render from FLUX 3, **but BFL answered 429 to 82% of submissions while the broker had only 1 to 7 calls in flight** (section 4.3): the first real evidence on BFL's limit; the cause is unknown (another user of the key, BFL's own load, or a rate limit that the broker's retries kept feeding). Documents updated: `server/README.md`, `docs/architecture.md`, `docs/v3/deploy-checklist.md`, `docs/v3/results.md`, `docs/v3/decisions.md` (D9.5 and D9.6) and this file. The gate says all targets of section 1 are met and you sign off: section 2 shows which are not.

## 4. Numbers

### 4.1 Load tests against fake providers (steady state), Phase 1 against the release check

Fake providers, real time, `--no-warmup`, every default on, `main` at `cf1aa95`, times in seconds (p50 / p90). The FLUX 3.1 rows are off and kept for the record; their speed comes from the fake's measured FLUX 3.1 render time, not from the code.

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

### 4.2 The first ten minutes after a restart

A new process holds the BFL lane at 8 concurrent calls for its first 10 minutes (`bflWarmupS`), because tasks BFL accepted before a restart are not recovered. Ten visitors at once wait about 2.2 times as long for their four designs in that window (128.4 s against 57.7 s at x1).

| Sessions, BFL times | | Complete | 429s / submissions | `bfl_busy` | Ideas on Klein | Final retries | First idea | Four designs | Four "More ideas" | Whole session |
|---|---|---|---|---|---|---|---|---|---|---|
| 10, x1 | **FLUX 3 (the default), restart limit on** | 10/10 | 0 / 120 | 0 | 0 | 0 | 18.2 / 22.5 | 128.4 / 149.9 | 187.1 / 193.8 | 239.5 / 254.4 |
| 10, x1 | FLUX 3.1 Quality, restart limit on (off; for the record) | 10/10 | 0 / 120 | 0 | 0 | 0 | 17.6 / 19.3 | 63.8 / 68.7 | 99 / 114.2 | 147.3 / 158.9 |
| 20, x1 | FLUX 3.1 Quality, restart limit on (off; for the record) | 20/20 | 0 / 240 | 0 | 0 | 0 | 27.4 / 37.2 | 150.6 / 166.6 | 203.9 / 221.3 | 294.1 / 316.8 |
| 10, x2.5 | FLUX 3.1 Quality, restart limit on (off; for the record) | 10/10 | 0 / 120 | 0 | 0 | 0 | 46.3 / 48.4 | 192.7 / 213.1 | 232.7 / 314.5 | 350.8 / 380.7 |
| 20, x2.5 | FLUX 3.1 Quality, restart limit on (off; for the record) | 20/20 | 0 / 240 | 0 | 0 | 0 | 68.5 / 90 | 412.5 / 460.4 | 452.1 / 566.8 | 650.1 / 666.2 |

### 4.3 The staging run with real providers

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

### 4.4 Tests

`npm test` on `main` at `cf1aa95` (all merges in): **332 tests, 331 passed, 0 failed, 1 skipped** (it needs a real MongoDB, `TEST_MONGO_URI`), 15 min 39 s. The count after each merge: 257 (Phase 3) → 259 (Phase 2 ops) → 274 (FLUX 3.1) → 332 (Phase 4). No test makes a paid call; every provider is a fake.

## 5. Every setting that changed, with its default

The code defaults are in `server/src/config.js` (`DEFAULTS`); `server/.env.example` lists the ones you may want to change; `server/README.md` has the same table with what each does. "Before" is the state of `origin/main` (4f5faaa). To undo one, set the "Before" value in the service environment (it overrides `.env`) and restart the single process without overlap.

| Setting | Default now | Before | Phase | What it does, and how it turns off |
|---|---|---|---|---|
| `BROKER` | `1` | no broker | 1 | One fair priority queue in front of BFL and Gemini; a 429 puts the job back in line. `BROKER=0` = direct calls as before |
| `BFL_MAX_CONCURRENT` / `BFL_MIN_CONCURRENT` | `22` / `8` | none | 1 | BFL's docs say 24 active tasks and two stay free (the staging run did not bear that out for FLUX 3: `results.md`). A 429 lowers the limit for a minute, never under 8; **a new process holds 8 for its first 10 minutes** |
| `BFL_P0_RESERVE` | `0` | none | 1 | Slots only a first idea may take; 0 = none (reserve work stopped, your decision of 4 December) |
| `GEMINI_MAX_CONCURRENT` | `16` | none | 1 | Gemini lane limit |
| `BROKER_SESSION_MAX_INFLIGHT` | `4` | none | 1 | Slots one session may hold for designs, more ideas and HD |
| `BROKER_MAX_WAIT_S` | `1200` | none | 1 | A render that waits this long in line gives up (`lane_timeout`); 0 = never |
| `SESSION_MAX_USD` / `GEMINI_IMAGE_USD` | `3.00` / `0.05` | none | 1 | Runaway guard: estimated render spend per session (list prices); 0 = no cap |
| `TERUCON_INSTANCES` | `1` | none | 1 | Exactly one API process per BFL account; a value above 1 logs an error |
| `TERUCON_RENDER_WORKERS` | blank (512 with the broker, 64 without) | `64` | 1 | Renders in flight; they only wait inside the broker |
| `SWATCH_CACHE_SIZE` | `64` | none | 2.1 | Product reference images kept in memory (1024 px JPEG) |
| `MAX_SWATCH_REFS` | `4` | up to 2 | 3 | Product reference images in one render (FLUX takes 10 images in all) |
| `FINAL_GEMINI_AFTER_CHECK_FAIL` | `0` | Gemini after a failed check | 2.4 | `1` = the old retry ladder |
| `REEL_KLEIN_FALLBACK` | `1` | Klein fallback | 2.4 | Klein for an idea only after a provider error; `0` = never |
| `TERUCON_VISION_THREADS` | blank (2 on a machine with 3 or more cores) | the same | 2.2 | Unchanged: `finishRender` waits 0.34 s on average with ten visitors (limit 1 s) |
| `MODAL_APP_NAME`, `MODAL_SCALEDOWN_WINDOW`, `MODAL_MIN_CONTAINERS` (in `backend/.env`) | `terucon-facade`, `300`, `0` | the same, fixed in code | 2.3 | Now settable; values unchanged |
| `MODAL_MEMORY_SNAPSHOT` (`backend/.env`) | `1` | off | 2.3 | **From the next Modal deploy:** cold read 34.3 s to 16.6 s. `0` = off |
| `MODAL_GPU_SNAPSHOT` (`backend/.env`) | `0` | none | 2.3 | Experimental GPU snapshots; off |
| `PROMPT_VERSION_FINAL` | `v3` | `v2` | 5 | The four designs: "re-clad only the listed parts, keep every window and door where it is". `v2` = the old wording |
| `PROMPT_VERSION_REEL` | `v2` | `v2` | 5 | Ideas stay on v2 (v3 won or tied 50% of idea pairs) |
| `ALPHA_INWARD` | `1` | off | 5 | The blend edge lies inside the scope: no generated pixel passes it (fixes the halo; tight edge at the foot) |
| `FINAL_STRUCTURE_CHECK` / `REEL_CHECK` | `0` / `0` | none | 5 | `1` = designs / ideas are also checked for added floors, balconies or windows. Off: on the voted pictures it caught at most 1 of 5 invented marks and flagged 4 to 6 of the other 59 |
| `BENCH_MAX_USD` | `5` | none | 5 | A paid script refuses a render that would pass this estimate |
| `BFL_FINAL_PATH` / `BFL_REEL_PATH` | `/v1/flux-3-image` | `/v1/flux-3-image` | FLUX 3.1 | **Unchanged: FLUX 3.** FLUX 3.1 is switched on by setting both to `/v1/flux-3.1-image` |
| `BFL_IMAGE_MODE` | `quality` | none | FLUX 3.1 | `quality` or `fast`; only read when the paths name FLUX 3.1 |
| `STRICT_SYSTEMS` | `1` | none | 4 | Every slot of every design and idea takes products only from the customer's picked cladding systems (else the niche's likely ones); glass as the only system leaves the walls as they are; kept windows get no new glass. `0` = the old planning, **and the page's "windows kept" wording becomes false** (D4.12) |
| `SCOPED_PROMPTS` | `1` | none | 4 | The prompt lists only the wall parts and glazing in scope plus what must stay as it is; no reference sample for a wall that stays |
| `ART_DIRECTOR` / `ART_DIRECTOR_REEL` | `0` / `0` | none | 4 | **Off.** `1` = one Gemini call chooses among the solver's candidates for the designs / the ideas |
| `ART_DIRECTOR_TIMEOUT_S` | `9.3` | none | 4 | After this the solver's own picks are used (`art_director_fallback`) |

## 6. What is off, and why

- **FLUX 3.1 Image (Quality and Fast): in the code, off.** It failed your check on the prompt we ship: Quality passed 2 of 5 design inputs and Fast 0 of 5 (4 were needed). It glazes balconies and open floors and flattens balcony bands that FLUX 3 keeps open, and it invents guard rails (`decisions.md` D9.4 and D9.5, page `bench-out/shipped-2026-12-06T08-43-49/index.html`). It would be about 3.5 times faster end to end and, until 17 December, cheaper per call than at list price; neither buys the quality back. Switching it on is two settings (`BFL_FINAL_PATH`, `BFL_REEL_PATH`), and `docs/v3/deploy-checklist.md` says what to watch.
- **Both structure checks** (`FINAL_STRUCTURE_CHECK=0`, `REEL_CHECK=0`): off, on your decision of 6 December. On the 64 voted pictures they caught at most 1 of 5 invented marks and wrongly flagged 4 to 6 of the other 59.
- **Prompt v3 for the ideas:** ideas stay on v2 (v3 won or tied 50% of the idea pairs; 80% needed).
- **The "in front of the building" sentence** (branch `v3/in-front`, `78cbba6`, local, not merged): on your rule it stays out. It kept the site cabin, the crane and the pallets but cost the small balconies of photo 1 their railings.
- **The first-idea reserve** (`BFL_P0_RESERVE=0`): not built, your decision of 4 December.
- **A warm Modal GPU** (`MODAL_MIN_CONTAINERS=0`) and **GPU snapshots** (`MODAL_GPU_SNAPSHOT=0`): a warm L40S costs about $1.95 an hour (about $585 a month from 10:00 to 20:00 IST); that is a money decision for you. GPU snapshots are experimental.
- **More image workers** (`TERUCON_VISION_THREADS` above 2): not needed; `finishRender` waits 0.34 s on average with ten visitors (limit 1 s).
- **The art director** (`ART_DIRECTOR=0`, `ART_DIRECTOR_REEL=0`): in the code with its tests, off, because the Phase 4 gate was not passed (B better on 5 of 10 buildings, 3 of 40 B images ticked invented, `decisions.md` D4.13). With `ART_DIRECTOR_REEL=1` it would also add up to 9.3 s (median 5.1 s in the review) before every first idea.

## 7. What is left, and who it waits on

1. **BFL's real limit, and who else uses the key (waits on BFL and on whoever runs the live site; before real traffic).** In the staging run BFL answered 429 to 265 of 325 submissions while the broker had only 1 to 7 of its own calls in flight (section 4.3). BFL had accepted 8 at once earlier in the same run, so a fixed limit below 8 cannot explain the refusals; the cause is unknown. Ask BFL in writing (FLUX 3's concurrency limit on this account and whether it depends on image size; whether a 429 can come from BFL's own load; whether refused requests count against a rate limit; whether a 429 carries `Retry-After`), find out whether the live site or anything else uses the same key, and lower `BFL_MIN_CONCURRENT` and `BFL_MAX_CONCURRENT` only if BFL confirms a fixed limit below 8. Nothing failed in the run, so this is about speed (and about not sending BFL hundreds of refused requests), not correctness; but the plan's target (at most 1% 429s) is not met outside the lab until this is settled. In the first hour after a deploy watch `rate_429` under `bfl_stats` in `/health?deep=1`.
2. **Terucon's server (waits on whoever holds Terucon's hosting and Modal accounts).** Deploy the API with `docs/v3/deploy-guide.md` (one Ubuntu VM, Node 22, MongoDB, HTTPS, PM2, nginx) and walk `docs/v3/deploy-checklist.md`. Redeploy the Modal reader (`./deploy.sh`) to get the memory snapshots (cold read 34.3 s to 16.6 s); until then the live reader is unchanged. Nothing was deployed from here, and no production data was read.
3. **Terucon's swatch photos (waits on Terucon).** One reference photo per product, uploaded through `POST /admin/swatch/:pid`. Then the Phase 3 real check: renders with real product references against today's, about **$2**. Until then renders describe a product by its colour and name.
4. **The 20-photo blind review: skipped, as you said.** It needs 20 photos (`bench/photos` has 10). The command prints what it would do and its cost, and calls nothing: `cd server && node scripts/compare.mjs --photos ../bench/photos --n 20`. At FLUX 3 prices it is about $5.92 per 10 photos ($4.00 designs, $1.92 ideas), so about $11.84 for 20 plus retries. To run it: `node scripts/compare.mjs --photos <dir of 20> --n 20 --max-usd 13 --yes`, then `node scripts/compare.mjs --vote bench-out/compare-<time>` for you and a Terucon designer. **One caveat:** its B side switches both structure checks on, which the shipped defaults leave off, so it would judge a slightly different B than the one that ships.
5. **Real latency numbers from the production server** (waits on a few days of real traffic): run `node scripts/genlog-report.mjs` (read-only) and compare with `docs/v3/baseline.md` section 2, which was never filled because nobody gave me production access. The lab's times are placeholders; the staging run gave the first real ones.
6. **BFL credits.** After the staging run the balance was **199 credits ($1.99)**. A session costs about $0.78 on FLUX 3; nothing in the server polls the balance, and a 402 ends renders as `bfl_credits_empty`. Top up, or turn on BFL's auto top-up, before the next paid step and before real traffic.

## 8. Money spent in this run

Counted on what BFL reported it charged (1 credit = $0.01), except where said. The approved pools were $1 (step 1c), $5 (staging) and $1.50 (your check on the shipped prompt); the FLUX 3.1 benchmark was to stay inside the existing caps and was taken from the $1.

| Item | Cap | Spent |
|---|---|---|
| Cabin sentence trial (4 renders) | $1.00 | $0.40 |
| FLUX 3.1 benchmark (6 renders) | inside the $1 above | **$0.585**, against my estimate of $0.30 (I priced FLUX 3.1 by pixel-square columns; BFL bills by megapixel), plus one call in flight at the stop that could have added up to $0.14 |
| The check on the shipped prompt (FLUX 3 draws $0.30, FLUX 3.1 $0.975) | $1.50 | $1.275 |
| The staging run (5 visitors, real BFL, Gemini and Modal) | $5.00 (set to $4.50 after the benchmark's overspend) | **$3.92** by BFL's reported cost (the balance fell $3.68, from 567 to 199 credits); under the $4.50 I set |
| **Total** | | **$6.18** by BFL's reported cost ($6.32 counting the call in flight at the benchmark's stop), against $7.50 approved |

**I went over the $1 of step 1c by at most $0.125** (cabin trial $0.40 + benchmark $0.585 + one call in flight, up to $0.14): the price table I wrote for FLUX 3.1 was wrong, BFL's reported cost showed it, the table was fixed (`pricing.js`), and every later paid step counted BFL's *reported* cost (`decisions.md` D9.2 item 6). Not counted by any cap: Gemini calls and the Modal GPU's reads of the staging photos. Other agents' paid runs are in their documents: the Phase 4 review $5.10 and $3.20 (`decisions.md` D4.8, D4.14), agy's Modal snapshot benchmark about $0.66 (`phase2-ops.md`).

## 9. The push command

Everything is committed on local `main`, which is ahead of `origin/main` (`4f5faaa` is an ancestor of `main`, so the push is a plain fast-forward: no force, no history rewrite; `git log --oneline origin/main..main` lists the commits). A scan of the tracked files found no keys and no customer photos: only the two `.env.example` files are tracked, and nothing under `bench/`, `bench-out/` or `terucon_data/`.

From the repository root, with a clean `git status`:

```
git push origin main
```

If you would rather look first, push a side branch, compare it on GitHub, then push `main`:

```
git push origin main:v3-ready
git push origin main
```

Not pushed, and not needed: the side branches `v3/phase2-ops`, `v3/phase3`, `v3/phase4`, `v3/flux31`, `v3/perf-design` and `v3/rim-fix` are all inside `main`. `v3/in-front` is not merged and stays local.

After the push, deploy the API server with `docs/v3/deploy-guide.md` and walk `docs/v3/deploy-checklist.md`; redeploy the Modal reader (`./deploy.sh`) to get the memory snapshots.
