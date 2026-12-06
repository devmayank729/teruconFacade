# v3 decisions

Working notes for `implementation.md`. Change an entry here if the user says otherwise.

## Phase 0

### D0.1 Baseline load runs use real time

`server/scripts/loadtest.mjs` defaults to `--time-scale 1`. The app's own retry back-offs in `providers/bfl.js` (1.5 s doubling to 10 s, jittered) and the 90 s busy budget cannot be scaled without a change in `server/src/`, which the Phase 0 gate forbids. At a smaller scale a 12 s render shrinks to under a second, the 24 slots drain long before the busy budget ends, and `bfl_busy` never appears. So:

- Baseline and gate runs: `--time-scale 1` (about 3-8 minutes for 10 sessions).
- `--time-scale` below 1 is a smoke test only. The script scales `BFL_BUSY_WAIT_S` with it, prints a warning, and `baseline.md` says which runs used it.

### D0.2 The fake BFL uses one 24-task pool for every endpoint

The fake counts active tasks across `/v1/flux-3-image` and `/v1/flux-3-image-klein` together. A task is active from the accepted submit until it is ready. Above 24 it answers 429.

Checked 2026-12-04 against https://docs.bfl.ai/quick_start/generating_images and https://docs.bfl.ai/api_integration/integration_guidelines:

| Fact | What the docs say |
|---|---|
| 24 active tasks per account | Stated: "Sending requests to our API is limited to 24 active tasks." Only `flux-kontext-max` is named with a different limit (6). |
| HTTP 429 above the limit | Stated: "you'll receive a status code `429` and must wait until one of your previous tasks has finished." |
| Klein shares the pool | **Not stated.** FLUX 3 Image and the Klein endpoints are not named. Assumed shared (the conservative reading). Ask BFL support. |
| `Retry-After` header on 429 | **Not stated.** The fake sends `retry-after: 1`. This does not change the baseline: the client takes `max(header, own back-off)` and its first back-off is 1.5 s. |
| When a task stops being active | Only "until one of your previous tasks has finished". Assumed: when its result is ready. |
| Poll statuses | Stated: `Ready`, `Error`, `Failed`. **`Pending`, `Processing` and a numeric `progress` are not on these pages.** The fake follows what `providers/bfl.js` already handles (`Pending`, then a started state or `progress`, then `Ready`). |
| Working around the limit | Nothing stated about extra accounts. Docs say to email flux@blackforestlabs.ai for higher volumes and to "consider implementing a queue system". Matches the plan. |

Consequence for the counters: the "queued at BFL" and "rendering" split in `BFL.snapshot()` only works if real BFL answers with a started state or `progress` before `Ready`. If it does not, the time lands in `unsplit_s` instead, which is why that counter exists. Check `unsplit_s.n` against `queued_s.n` on the first production day.

### D0.3 The fake GPU endpoint is a cached response with simulated latency

The e2e fake runs the real photo reader on the main thread per request. In a load test that thread is also the event loop for SSE, HTTP and the fake BFL's polls, so ten uploads within 5 s would block everything for seconds and the run would measure itself. Instead `fake.prime()` runs the real reader once for the fixture before the timed run, and each request is answered from that cache after a simulated latency.

Latencies in `test/helpers/fake-providers.js` (`DEFAULT_LATENCY`), seconds at time scale 1. **These are placeholders, not measurements.**

| Provider call | Mean +/- spread | Source |
|---|---|---|
| BFL full model, 1k (reel) | 12 +/- 4 | plan section Phase 0, task 5 |
| BFL full model, 2k / `match_input` (final) | 25 +/- 8 | same |
| BFL Klein, 1k | 4 +/- 1 | same |
| Gemini scene facts / lettering check / image edit | 3 / 2 / 20 | placeholder |
| Modal container cold start (models load) | 25 | placeholder |
| Modal photo read, warm | 4 | placeholder |

Replace them with measured values when the production genlog report (`calls[].seconds` per model) and the `photo read: GPU endpoint Ns` log lines are available.

The event-loop delay of the load-test process is printed with every run. A large value would mean the harness is distorting the numbers.

### D0.4 What the load test does and does not measure

- Real: the app (routes, jobs, session locks, design planning, prompts), the vision worker threads (prepare, align, blend, floor reading) on this machine's CPU, `BFL.generate()` with its retries and polling, the Gemini client.
- Simulated: BFL, Gemini and Modal answers and their latency.
- The vision seconds in a load-test run depend on this laptop, not the production machine. Compare runs on the same machine only.

### D0.5 Files touched in `server/src/`

Only `providers/bfl.js` (the counters) and one line in `app.js` that shows them in the admin part of `/health?deep=1`. The `app.js` line is part of the counters task. Nothing else in `server/src/` changes in Phase 0.

### D0.6 Production genlog report is read-only

`MongoStore.init()` builds indexes and can run `collMod` on the TTL indexes, which are writes. `scripts/genlog-report.mjs` never calls `init()`; it only calls `listGenerations()`, which in `store/mongo.js` is a plain `find().sort().limit().toArray()` and does not touch the index path (only `init()` calls `ensureIndexes()`). `test/genlog-report.test.js` runs the real `MongoStore` through the script against a recording client and fails on any call other than `find`, `sort`, `limit`, `toArray` and `close`. The user runs it, or names an env file and says it is OK for the assistant to run it. A connection string is never pasted into chat.

### D0.7 Sensitivity setting for BFL render times

`loadtest.mjs --bfl-latency-scale 2.5` multiplies the fake BFL render times (idea 30 +/- 10 s, final 62 +/- 20 s, Klein 10 +/- 2.5 s). `docs/architecture.md` (section 5) puts real renders at 30-100 s, so this setting is probably nearer production than the defaults. Today's code only fails at 10 sessions in this setting (see `baseline.md`). Whether the Phase 1 gate must pass at this setting too is the user's decision.

## Pending from the user (set 4 December 2026, after the Phase 0 gate)

- **Production genlog.** The user runs `scripts/genlog-report.mjs` themselves. When the numbers are in the conversation: replace the placeholder latencies in `test/helpers/fake-providers.js` (`DEFAULT_LATENCY`) with the measured p50 / p90 per model, rerun the baseline at 1 and 10 sessions labelled `baseline-measured`, and note it in `baseline.md` and here. Until then the placeholders in D0.3 stand.
- **BFL answers.** The user is emailing BFL about the account limit, whether Klein shares the 24-task pool, `Retry-After`, and the poll states. Until BFL replies, keep the cautious assumptions in D0.2 (Klein shares the pool; `Retry-After: 1` is sent; `Pending` then a started state with `progress` then `Ready`).
- **Phase 1 gate** is changed in `implementation.md` to run at both latency settings, with `--bfl-latency-scale 2.5` as the main one, and to record 429s per session.

## Phase 1

### D1.1 External facts, read 2026-12-04

| Fact | Value | Source |
|---|---|---|
| FLUX 3 Image, per image | 768: $0.041 · 1k: $0.048 · 1.5k: $0.07 · 2k: $0.10 · 4k: $0.607 | https://bfl.ai/pricing |
| FLUX 3 Image Klein, per image | 768: $0.008 · 1k: $0.009 · 1.5k: $0.011 · 2k: $0.014 · 4k: $0.036 | https://bfl.ai/pricing |
| Billing basis | Per image, by the tier chosen in the request, "regardless of the resolution at which the image is processed internally". Reference images and prompts are free. Failed, rejected and moderated requests are not charged. Sizes are rounded to multiples of 16. | https://bfl.ai/pricing (FAQ) |
| Tier sizes | 768² ≈ 0.6 MP, 1K ≈ 1 MP, 1.5K ≈ 2 MP, 2K ≈ 4 MP, 4K ≈ 16 MP (rounded; the real areas are the squares 768, 1024, 1536, 2048, 4096) | https://bfl.ai/pricing |
| `match_input` billing | **Not stated.** The page does not mention `match_input`. Assumed: the smallest tier with at least as many pixels as the output (the plan's rule), 2% slack. The app's own final canvas is 2304 × 1728 = 3.98 MP, so a final is 2k = $0.10 | |
| Accepted `resolution` values | **Not stated** as API values on the pages read | |
| Cost field in the submit response | **Not stated** (only `id` and `polling_url`). The adapter counts and logs a `cost` if one is ever returned (`bfl_stats.reported_cost`) so the assumption above can be checked on the first production day | https://docs.bfl.ai/quick_start/generating_images |
| `Retry-After` on a BFL 429 | **Not stated** (D0.2 still holds); the broker takes the header when present | |
| Gemini "too many requests" | `429 RESOURCE_EXHAUSTED`. No `Retry-After` or `retryDelay` is documented | https://aistudio.google.com/docs/rate-limits (ai.google.dev redirects there) |
| Gemini image price, default model `gemini-nano-banana-2.1`, Standard | $0.0336 per 1K image, $0.0504 per 2K image ($30 per 1M image tokens) | https://aistudio.google.com/docs/pricing |

### D1.2 Where the code differs from the plan text, and what I added

Each is small and easy to turn back. Say so if you want any of them different.

1. **Back-off after a 429 grows.** The plan says the job waits "`retryAfterS`, at least 1 s, jittered". I use `max(1 s, Retry-After, min(10 s, 1.5 s × 2^(n−1)))`, jittered 0.85–1.25, where n is the number of busy answers this job has had. A job that keeps hearing "busy" does not hammer the provider once a second, which matters for Gemini daily-quota 429s that do not clear in seconds. The first wait is 1.5 s, as the old client's was.
2. **A burst of 429s lowers the limit once.** The effective limit becomes `max(min, inFlight − 1)` as in the plan, but only for a job that was picked under the current limit; the other 429s of the same burst (calls sent before the first answer arrived) do not lower it again. Otherwise six simultaneous 429s would drop a limit of 22 by six.
3. **Order of checks at pick:** `stale()` (read-only), then the budget check, then `onStart()` (once per job, the page's "rendering" status), then the provider call. A job refused by the budget never shows "rendering". `stale()` runs again after every 429 requeue; `onStart()` does not.
4. **"Start" = the slot reservation (event `pick`).** The broker's own violation counter and the load test's independent checker both use it. The log line is `broker bfl start prio=1 sid=… p0_waiting=0 …`.
5. **`BROKER_MAX_WAIT_S` (1200).** A job that has waited that long for a slot is rejected with `lane_timeout`. `lane_timeout` and `session_budget` end as "no provider": no fall-through to Klein (same lane, it would wait again) or Gemini (a different look chosen only because we were busy). An idea is parked and later drawn as the labelled layout draft; a design shows the layout draft. The gate counts both as failures.
6. **In `busyMode: 'throw'` a run of 5xx ends as `bfl_unavailable`, not `bfl_busy`,** so the gate's `bfl_busy` count only ever means "the account was full".
7. **Gemini pricing:** `GEMINI_IMAGE_USD` defaults to 0.05 (the verified 2K price of the default model, $0.0504), not the 0.04 in my plan. The Gemini lane's minimum limit of 4 is a constant, not a setting.
8. **Spend is counted in memory per process** (it resets on restart); it is a runaway guard. Every record in the generation log carries `usd_est`, so the admin can sum it.
9. **The generation log keeps its meaning with the broker on.** A job starts its record when it is dispatched and then waits in the broker, so `run_started_at` is set when it gets its first slot; `wait_s` = queued → that moment, `run_s` = that moment → finish, `total_s` unchanged. Per call, `seconds` is provider time only and `wait_s` is the broker wait. Records gain `broker_wait_s`, `provider_s`, `usd_est`. `genlog-report.mjs` is unchanged, so its per-model seconds (the numbers for the production-latency step) are still provider time.
10. **`TERUCON_RENDER_WORKERS` has no fixed default any more:** 512 with the broker on, 64 off. `DEFAULTS.TERUCON_RENDER_WORKERS` is now blank so the runtime can pick.
11. **The page notice is throttled in the runtime,** at most one `render_queue` event per session per 3 s, only when its content changed (ETA rounded to 5 s), and an empty one when nothing of that session waits. Events are stored, so this keeps database writes down.

12. **The per-session cap is a preference, not a wall.** Found by the first 1-session gate run: with the cap as a hard limit, a session's four "More ideas" (priority 3) held its four slots and its four designs (priority 2) waited 8-12 s behind them with 18 of 22 slots idle. Now a session at `BROKER_SESSION_MAX_INFLIGHT` is passed over for priority >= 2 only while some other session has work waiting; if every waiting job belongs to capped sessions the cap is lifted. The priority-violation counter does not count a capped session that was passed over on purpose. That first run was discarded (it ran the earlier code), not kept.

### D1.3 The 20-session, ×2.5 first-idea line may fail with no reserve

`test/broker-gate-sim.test.js` replays the load test's arrival pattern on the real broker with a virtual clock (22 slots, 12 ± 4 s renders × the scale, 4 ideas per session, 30 random seeds; `PRINT_SIM=1` prints it). Allowance = the measured 1-session first idea at that setting (8.7 s at ×1, 20.8 s at ×2.5) + one render time + 10 s. It is a prediction: it leaves out finals, the photo read and app overhead.

| Sessions | Scale | `BFL_P0_RESERVE` | First-idea p90, median of seeds | Worst seed | Allowance | Seeds over | Median time of an idea of round 1 |
|---|---|---|---|---|---|---|---|
| 10 | 1 | 0 | 20.9 | 23.5 | 30.7 | 0 / 30 | 16 |
| 20 | 1 | 0 | 23.6 | 25.7 | 30.7 | 0 / 30 | 26 |
| 10 | 2.5 | 0 | 56.3 | 61.5 | 60.8 | 2 / 30 | 39.5 |
| 20 | 2.5 | 0 | 61.5 | 68.5 | 60.8 | **19 / 30** | 66 |
| 20 | 2.5 | 8 | 56.9 | 64.1 | 60.8 | 4 / 30 | 83 |
| 20 | 2.5 | 10 | 56.2 | 62.4 | 60.8 | 4 / 30 | 89 |
| 20 | 2.5 | 12 | 54.2 | 61.1 | 60.8 | 1 / 30 | 100 |
| 20 | 2.5 | 14 | 52.7 | 59.6 | 60.8 | 0 / 30 | 115 |
| 20 | 2.5 | 16 | 44.9 | 57.3 | 60.8 | 0 / 30 | 140 |

(An earlier version of this table used 61.8 s as the ×2.5 allowance, from the Phase 0 reference scaled by 2.5; the broker-on 1-session reference measured 20.8 s, so the line is 60.8 s.)

Why: strict priority only helps a first idea that is already waiting. The first sessions' other three ideas take free slots the moment they arrive, so the last sessions' first ideas wait for a slot to free (about 21 s onward at ×2.5). `BFL_P0_RESERVE` holds back the last R slots from everything but first ideas; the price is that the other ideas of every session finish later. **The gate runs with the reserve at 0 first and is reported as it comes out.** The default for production is for the user to choose with the real numbers in front of them.

**Real outcome (`results.md`):** at reserve 0 the 20-session ×2.5 run missed (first-idea p90 67.2 s against 60.8 s); everything else passed. At reserve 12 it passed (58.4 s) but designs and "More ideas" took about twice as long. A reserve of 16 held only for 5 s after a new session's first idea was simulated (`sim-window-reserve.mjs`), with one burst and with steady arrivals: it gets the burst benefit of a static reserve of 16 and leaves steady traffic almost unchanged, where a static reserve of 12 makes designs several times slower. It is **not built**: it is a new mechanism and needs the user's yes. Whatever is approved goes in as one change, after which all six gate runs are redone before `BROKER` can default to on.

**Decided by the user, 2026-12-04 (replaces the paragraph above where they differ):** the first-idea limit at 20 sessions was a mistake in their instructions; the plan only requires 20 sessions to finish without failures. The line is removed from the gate (`implementation.md`, `gate-phase1.mjs`), Phase 1 is accepted, and the reserve work stops: the windowed reserve is not built and `BFL_P0_RESERVE` stays 0.

### D1.4 How the gate runs are made

Runs go one at a time with nothing else running, **with the laptop lid open**. `loadtest.mjs --broker 1 --label p1-{std,slow}-{1,10,20}` with `--bfl-latency-scale 2.5` for `slow`; `scripts/gate-phase1.mjs` then reads the files, rejects any made with the broker off, a time scale other than 1, the wrong latency scale, the wrong number of sessions or **an event-loop stall above 1 s**, and prints PASS or FAIL per line (exit code 1 on FAIL). The 1-session references are re-run with the broker on (the Phase 0 ones are not accepted).

The stall rule was added after a real miss: on the first full pass the lid was closed during the 1-session ×1 run (`pmset -g log`: Clamshell Sleep, then maintenance sleeps of up to 408 s). `caffeinate -i` does not prevent that. The run reported a 135 s first idea and a 406 s event-loop delay, and the gate accepted it as the reference, so the ×1 lines "passed" against a 157 s allowance. The file is kept as `load-2026-12-04-p1-std-1-slept.json` (the gate does not read it); the run was repeated.

## Phase 5

### D5.1 External facts, read 2026-12-04

| Fact | Value | Source |
|---|---|---|
| Naming reference images in the prompt | "refer to each by position: “image 1”, “image 2”" | https://docs.bfl.ai/guides/prompting_editing_multi_reference.md |
| Naming them in box rows | "`ref_image_0` is the first image in `images`; the second is `ref_image_1`." Rows are `id`, `from`, `src_bbox`, `tgt_bbox`, `desc`; boxes `[top, left, bottom, right]`, 0-1000 | https://docs.bfl.ai/flux_3/flux3_image_bounding_boxes.md |
| Masks | "There is no edit mode, mask, or strength setting"; "Boxes guide, they don't clip." | same, and https://docs.bfl.ai/guides/prompting_editing_overview.md |
| Gemini structured output | The current page documents the newer Interactions API and does not mention `responseSchema` (not stated as deprecated). The app keeps `generateContent` with `responseSchema`; its BOOLEAN and INTEGER fields were already in use. | https://aistudio.google.com/docs/structured-output |

### D5.2 Where the code differs from the plan text, and what to check

1. **Inward edge: the zone is shrunk by 2 × feather, not 1 ×.** Cutting at 1 × leaves a step of about 16% at the zone edge, at 2 × about 2%. Parts of a zone thinner than about 4 × feather (14 px on a 2k canvas) keep the photo.
2. **Listed glazing counts as intended, even where it replaces wall.** The designs' glazing patterns (ribbon window bands, glazed bays, one glazed panel, a double-height glazed entrance) add glass on purpose, and today's rules line allows it ("no new openings except the listed glass"). The check is told so; otherwise most designs would be rejected. It is therefore **blind to extra glass that looks like the listed pattern**. v3's opening says to keep every window where it is, so the two pull against each other. **For the user to decide** if new glazing should count as invented openings.
3. **`FINAL_STRUCTURE_CHECK` is a setting the plan does not name** (its rule: every behaviour change behind a setting).
4. **No answer from the check = the image is shown** and its record marked `unchecked` (approved; it relaxes "never show an image with invented structure"). Limit 30 s for an idea (15 s before D5.5), waiting for a lane slot included; 60 s for a design. A call we stopped waiting for keeps retrying inside the Gemini client for a few seconds and holds one lane slot.
5. **A turned-down idea** gets one try on the same model at priority 1 with the stricter prompt, else `reel_failed`: no other model, no redraw after the photo read, no layout draft. At most 2 renders and 2 checks an idea. An unanswered check on the second try shows it (item 4).
6. **Page:** besides the placeholder condition, the empty reel needed its own sentence; the existing one asks to add a photo.
7. **The genlog `note()` method did not persist fields** noted after a record started (it had no callers). Fixed; `unchecked` relies on it.
8. **Comparison script:** `--settings FILE` instead of `--env-file` (node takes that flag itself). The cap counts the price estimate of every render, retries and failures included. Gemini checks and photo reads are not counted.

### D5.3 The user's answers, 2026-12-04, and how the comparison implements them

1. Glazing: the voting page shows the list of intended changes above each pair (once, the same for both pictures). It is the text the check is given. The check is unchanged.
2. Ideas are compared too: the first 2 of each photo's first round, drawn as the app draws a first idea (straight on the photo). They are planned from purpose and budget only, which is all production knows at upload. B = prompt v3 and the idea check.
3. Cap $9 for this run (`--max-usd 9`; the default stays 5). Pass: 80% of voted pairs, designs and ideas apart, 16 or more voted each.

**Not covered by the answers, chosen here and shown in the dry run so it can be changed before the run:** an idea the check turns down twice leaves B with nothing to show. That pair is not voted; it counts as a loss for B in the 80% (not toward the 16 voted) and is listed. An idea pair whose two sides came from different models (a fallback after an error) is drawn again once, then left out.

### D5.4 The user's decisions, 2026-12-05, after the first run

The first run is not voted (`results.md`). One clean run follows these changes.

1. **Pass mark and run:** B wins or ties on at least 80% of voted pairs, designs and ideas apart, at least **14** voted each (was 16). Cap $8 (`--max-usd 8`; the default stays 5). All 8 photos in `bench/photos/`, designs `modern` and `contemporary` and the first 2 ideas.
2. **Watermark phrase:** "and any watermark, caption or logo overlaid on the photo" is out of the idea prompt, v2 and v3 (hotfix on `main`, merged here).
3. **Check:** completing a building under construction is intended (closing open floor plates and bays with the design's cladding or glazing, finishing a top floor whose slab or columns exist, removing scaffolding). Still rejected: a storey above the existing top slab or columns, a wider or taller outline, new projecting balconies or boxes. The wording also allows what the user did not list: a parapet on existing floors; the depth of new cladding, fins or frames; removing vehicles, wires or debris; a soft edge where the building meets its surroundings.
   - **Open, for the user:** the user also listed changes to neighbouring buildings or the background as a hard fail. `changed_outside_area` still rejects nothing, because it was true 3 of 3 on both pictures the user called good.
4. **Script:** the different-models guard works now (it never fired). It stays on ideas, as in D5.3: a design B reaches another model when the check turns down both BFL tries, which is what the app would show. Each design side's model is noted in `results.json`. An idea with no picture on either side is left out, not drawn again and not counted against B.
   - **Open, for the user:** whether design pairs drawn on two models should be left out too.

### D5.5 The user's answers, 2026-12-05, before the clean run

1. Changes to neighbours or the background stay a warning (`changed_outside_area` rejects nothing).
2. The four allowances the user had not listed are fine, the parapet included: a parapet on completed floors is normal finishing; a whole extra storey still fails.
3. Idea check limit **30 s for this run**, and every check's duration logged. `CHECK_LIMIT_S` is 30, so the bench tests what would ship; it runs only with `REEL_CHECK=1`, which is off. **To confirm before the settings are switched on:** keep 30 s.
4. Design pairs drawn by two different image models are kept.
5. No separate BFL test: the paid run is stopped if BFL refuses an idea on photo 1. If a kind ends below 14 voted pairs, that is noted and the user adds photos.

### D5.6 The user's decision on the vote, 2026-12-06

The gate failed for both kinds (`results.md`: designs 75% with 2 v3 designs ticked invented; ideas 50% with 1). The user's decision, overriding the 80% rule for designs:

1. **Designs switch to v3.** (v3 won 5, v2 won 4, 7 ties.)
2. **Ideas stay on v2.** (v2 won 8 of 16, v3 won 4.)
3. The prompt setting is split: `PROMPT_VERSION_FINAL` and `PROMPT_VERSION_REEL`, with `PROMPT_VERSION` as the fallback for both. New defaults: `PROMPT_VERSION_FINAL=v3`, `PROMPT_VERSION_REEL=v2`, `FINAL_STRUCTURE_CHECK=1`, `ALPHA_INWARD=1`, `REEL_CHECK=0`. With `REEL_CHECK` off, ideas are not checked, and D5.5 item 3 (30 s) has no effect.
4. **The halo is fixed before merging:** a tight building mask that follows the silhouette and never dilates into the sky; exposure and colour matched to the original in a thin ring around the edge; the original sky wherever the mask edge touches sky.
5. **Check:** closing open terraces or open floors that are part of the building's design counts as invented; filling missing walls between columns is still allowed. This narrows D5.4 item 3.
6. When the halo fix works and `npm test` is green: set the defaults and merge `v3/perf-design` into `main`. No push; the user looks at the before/after page first.

### D5.7 Choices made while carrying out D5.6, 2026-12-06 (not asked; the user can overrule)

1. **Composite:** building pixels only: the main building's outline, not grown, and never the sky outside it. Sky seen only through an open frame counts as building, so open bays can be closed. Ground, trees, street and neighbours now come from the photo; before, the whole frame except other buildings came from the render.
2. **Anything above the old outline is trimmed.** That includes a new parapet, which D5.5 item 2 allows (the check accepts it, the composite removes it). Rebar on an unfinished roof stays in the picture.
3. **Wires:** the "remove wires" area is a strip of sky above the roof. The composite never takes the render's sky, so wires against the sky are no longer removed.
4. **Vehicles and people** are removed only if their patch does not touch the sky; the mobile crane on photo 3 is now kept.
5. **Floor and zone renders** now stop at the building's outline (the old dilation into open air is gone). Covered by the fake-provider tests only; no real render was made with a scoped brief.
6. **Check:** one wording change, same answer format. Measured (`results.md`), and not reworded again.
7. **The merge into `main` is held:** the check change did not do what was asked, and the user's rule for this round is to stop on a failure. The user chooses: merge as it is, merge with the earlier check wording, or merge with `FINAL_STRUCTURE_CHECK=0`.
8. **The halo fix has no setting.** It changes every design render, the HD copy (made from the new blend mask) and ideas drawn after the photo read. `FINAL_STRUCTURE_CHECK=0` does not turn it off; reverting `d0dda11` and `ba0aa18` would. The plan puts behaviour changes behind settings; the user asked for this one as a fix, and no flag was added.

### D5.8 The user's choice on the held merge, 2026-12-06

1. **`FINAL_STRUCTURE_CHECK=0` by default** (option c): on the 64 voted pictures the check caught at most 1 of the 5 invented marks and wrongly flagged 4-6, so it costs re-renders without protecting anything. Its code is kept for later (the new wording of D5.6 item 5 included).
2. The user looked at the halo page and approved it.
3. Then, in order: fast-forward `main` to `v3/perf-design`; merge the Phase 1 review fixes (`29bbada`) into `main`; merge `origin/main` (the watermark hotfix) into `main`. No push; the user pushes.
4. Follow-up on `v3/perf-design`, not merged: one sentence in the v3 design prompt, "Keep open terraces and balconies open; do not enclose them with glass or walls.", tried on photo 1 (reworded in D5.9).

### D5.9 The open-terrace sentence, reworded by the user, 2026-12-06

1. The user looked at the first try (`bench-out/terrace-2026-12-06T00-46-39`). On modern it works: without the sentence the open floor was walled in and the beams disappeared; with it the floor stays open. But with it the small balconies on the upper block lost their railings.
2. **The user's second wording** (`809dc6a` on `v3/perf-design`): "Keep open terraces and balconies open, with their railings; do not enclose them with glass or walls." v3 designs only; ideas and v2 are unchanged.
3. The user asked for test renders under a $1 cap, one at a time (another agent's paid review shares the BFL account): photo 1 modern twice and contemporary once with the new wording, and one more bench photo with open balconies, with and without the sentence (photo 7 contemporary, the v3 picture the user ticked as invented). Results in `results.md`.
4. **Held:** not merged into `main`. The user says yes first. Nothing else is merged into `main` unless the user asks; the other agents' branches (`v3/phase3`, `v3/phase2-ops`, `v3/phase4`) are merged later, one at a time, on the user's word.

### D5.10 The user's answers on the terrace wording, the ground floor and the rim, 2026-12-06

1. **Second wording: yes.** `v3/perf-design` with it was merged into `main` (`1aa901a`), not pushed.
2. **An open ground floor on columns counts as an open floor** (the user's answer to the question in `results.md`): it is kept open, like a terrace. The user's third wording, on `v3/perf-design` only (`ee9cd62`): "Keep open terraces and balconies open, with their railings, and keep an open ground floor on columns open; do not enclose any of them with glass or walls." Tried on photo 1 modern and contemporary, one render each, cap $0.50 (`results.md`). Held for the user's yes.
3. **The soft rim at the base: fix it, on a branch** (`v3/rim-fix`), by re-compositing the existing renders with no new BFL calls; objects in front of the building (the site cabin on photo 1) must stay present and sharp; a before/after page, then the user's yes before any merge.
4. The full `npm test` on `main` waits until the other agent's paid review (`compare.mjs --review`) has ended.


### D5.11 The integrator prompt, step 1: the user's answers, and the rules fixed before any money was spent (2026-12-06)

1. **Third wording (`ca55011`): yes.** "One glazed entrance bay among open bays is fine." Merged into `main` (`df21bf5`).
2. **Rim fix (`f45667f`): yes.** Merged into `main` (`9284019`). The user did not answer my question about the three outlines the tight edge makes crisper (p03 thin plinth line, p04 column strip, p07 podium seam) separately; I read "yes" as accepting them. The zone is not grown. The prompt and composite tests passed after both merges (21 of 21).
3. **The site cabin: one more sentence**, right after the open-floor sentence, in the v3 design prompt only (branch `v3/in-front`): "Leave everything in front of the building exactly as it is: site cabins, containers, vehicles, poles, signs and trees."
   - Renders, on today's model (FLUX 3 Image, `/v1/flux-3-image`): p01 modern, p01 contemporary, p03 modern, p05 modern. One render per picture, in that order, one at a time. No re-rolls to turn a fail into a pass. Photos 3 and 5 were chosen for what stands in front of the building: p03 a mobile crane, people and rubble; p05 pallets of bricks, a fence and small trees.
   - **The rule, written before the first render.** Merge only if both hold. (a) *The cabin stays in both p01 renders:* in the work-grid box 435,915,730,1045 the render's normalised cross-correlation with the original photo is at least 0.6 and the mean absolute grey difference is at most 40. Calibration on the nine earlier p01 composites: the one render that kept the cabin scored 0.80 / 20.9, every other one at most 0.12 / at least 100. (b) *Nothing got worse* on any of the four pictures, judged by eye on the page against the baseline: open floors stay open, railings stay, no added floors, openings or balconies, and no foreground object removed that the baseline kept (cabin, containers, crane, pallets, trees). Baseline for p01: the third-wording renders re-composited with the rim fix (`bench-out/rim-2026-12-06T08-20-52/a/`). Baseline for p03 and p05: the voted v3 pictures (made before the terrace sentences and with the old composite, so edges differ; content is what is compared). If a criterion fails or is in doubt, the sentence stays out and the reason is written here and in `results.md`.
4. **Money.** The cabin trial and the FLUX 3.1 benchmark (the user's next requirement, D9) share one $1.00 pool before staging, counted at list prices; the "50% off until 17 Dec" promotion on FLUX 3.1 is not counted on. Staging keeps its own $5 cap. The approved caps total $6.
5. **Checking for other agents' runs.** The user's check `pgrep -f "compare.mjs|loadtest.mjs"` matches the shell that runs it, because that shell's own command line contains the text. I use `pgrep -fl '[c]ompare\.mjs|[l]oadtest\.mjs'`. (My first watcher also matched itself through its own `echo` text and could never have fired; it was stopped.)

### D5.12 The in-front sentence: tried, not merged (2026-12-06)

1. **Result against the rule of D5.11.** (a) *Cabin kept in both p01 renders: met.* Cabin box, match to your photo (NCC / mean |diff|): modern 0.97 / 4 and contemporary 0.91 / 15; the baseline renders score -0.30 / 127 and -0.31 / 130 (the cabin is gone). The orange containers are sharper too. (b) *Nothing got worse: not met.* The railings of the five small balconies on the upper block of photo 1 got worse in both renders: modern has much thinner railings and none on the top-right balcony; contemporary lost all five. This is the loss the user's second wording fixed. The open floor stays open and the floor-edge railing stays; no added floors or openings were seen. Photos 3 and 5 got better: the crane (box NCC 0.99 against 0.92 for the voted picture, which kept only a stub of the boom) and both stacks of pallets (0.89 and 0.82 against 0.02 and 0.10; the voted picture had removed them) stay.
2. **Decision, by the rule: the sentence stays out.** Branch `v3/in-front` (`78cbba6`) is kept, not merged. One sample per picture and no re-rolls, as fixed in D5.11, so this is a result about four pictures, not proof; but the railings are the user's explicit condition and both p01 renders failed it. No further wording was tried (no tuning unasked).
3. **What it would take.** The foreground objects can be kept (cabin 2 of 2, crane, pallets) but at a cost to the balcony railings on photo 1. A later test could put the railings clause and this sentence in one wording, or lean on the photo reader labelling such objects as not-building (GPU side). Neither was tried.
4. **Cost and time.** Four renders on FLUX 3 Image, 2448x1632 (p05 2304x1728): BFL reported 10 credits ($0.10) each, $0.40 in all; 48 to 59 s per render in BFL (accepted in 2.7 to 4.8 s, 41 to 49 s to render, 4 to 6 s download). No 429 and no 402 (BFL credits are available). Page: `bench-out/front-2026-12-06T05-54-46/index.html`. The four requests (prompt, path, size arguments and every reference image byte for byte) are saved under `raw/` there, so they can be replayed through another model.
5. **Pool.** $0.40 of the $1.00 pool before staging is spent; $0.60 is left for the FLUX 3.1 benchmark (D9).

## Integration: FLUX 3.1 Image (the user's addition, 2026-12-06)

### D9.1 What BFL says, and the rules fixed before any paid FLUX 3.1 render

1. **External facts, read 2026-12-06** (from the pages themselves, not from memory):
   - Announcement, dated 3 December 2026: https://bfl.ai/blog/flux-3-1. Two modes with the same features: `fast` for volume and `quality` for fine detail and consistency across references; input images are included in both prices; 1 MP in about 3 s up to 16 MP in under 15 s; available in the BFL API.
   - Endpoint and fields: https://docs.bfl.ai/flux_3_1/flux31_image_overview and the API reference https://docs.bfl.ai/api-reference/utility/generate-an-image-with-flux-3-1. `POST https://api.bfl.ai/v1/flux-3.1-image` (a dot in the path, not `flux-3-image`). Body (`additionalProperties` is false): `prompt`; `images` (up to 10, base64 or URL, 20 MB each); `aspect_ratio` and `resolution`, both accepting `match_first_image` (FLUX 3 called it `match_input`); `mode` = `fast` | `quality`, default `quality`; `grounding` = the string `auto` | `force` | `off`, default `off` (FLUX 3 takes a boolean and defaults to **true**, web search on; our client already sends `false` there); `output_format` `jpeg` | `png`; `safety_tolerance` 0 to 7; `width`/`height` 0.25 to 16.82 MP. `aspect_ratio: auto` means "chosen from the prompt" (FLUX 3: the first image's framing), so a photo edit must send `match_first_image`. The submit answer carries `cost` (credits; 1 credit = $0.01), `input_mp` and `output_mp`. Polling, statuses and the 1-hour signed URL are as before; 402, 422 and 429 are the shared codes (https://docs.bfl.ai/api_integration/errors).
   - Prices per image, https://bfl.ai/pricing (list; BFL shows "50% off until 17 Dec" next to each, so what is billed today is half of this): Fast 1K $0.015, 1.5K $0.024, 2K $0.04, 2.5K $0.066, 3.5K $0.089, 4K $0.11. Quality 1K $0.03, 1.5K $0.042, 2K $0.06, 2.5K $0.13, 3.5K $0.203, 4K $0.28. FLUX 3 Image for comparison: 1K $0.048, 2K $0.10, 4K $0.607. The tier squares are 1024, 1536, 2048, 2560, 3584 and 4096 pixels on a side; our 2448x1632 final (3.98 MP) is the 2K tier: $0.04 Fast, $0.06 Quality, against $0.10 on FLUX 3. How an arbitrary size and `match_first_image` are billed is not stated; the estimate uses the smallest tier with at least the output's pixels (2% slack), as for FLUX 3, and the benchmark checks it against the `cost` BFL returns.
2. **The estimate uses list prices**, so the per-session cap (`SESSION_MAX_USD`) and the paid scripts' caps stay conservative while the promotion runs. BFL's own `cost` is logged beside it.
3. **The benchmark** replays the four requests saved by the in-front trial (D5.12: p01 modern, p01 contemporary, p03 modern, p05 modern; prompt, size arguments and every reference image byte for byte) through FLUX 3 (the existing outputs), FLUX 3.1 Fast and FLUX 3.1 Quality. Those prompts carry the in-front sentence, which is **not shipped**; it is the same for all three models, so the comparison is fair, and a result here is information about the model: it does not reopen D5.12. All twelve raw outputs go through the same current `finishRender` and composite, so compositing cannot differ between models.
4. **Rules, written before the first paid FLUX 3.1 render, so the pictures cannot shape them.**
   - *Quality is the default.* The user asked for it, and the plan's first rule is quality, then speed, then cost.
   - *Fast is chosen only if it is not worse than Quality on any of the four inputs*, on every criterion: alignment `ncc` within 0.01 of Quality's; foreground-object boxes (cabin, crane, pallets) within 0.05 NCC of Quality's; no open floor closed, no railing lost, no floor, balcony or opening added or removed that Quality kept; no new hallucination (lettering, extra objects) by eye. Anything less, and Quality stays.
   - *Guard against a regression.* If FLUX 3.1 Quality shows lost geometry (`ncc` below `THRESHOLDS.ncc_min`, 0.35, or clearly lower than FLUX 3's), invented structure (floors, balconies, openings), a closed open floor or lost railings that FLUX 3 kept, on **two or more of the four inputs**, the code ships with the default left on FLUX 3 and the finding is flagged to the user; otherwise the default moves to `/v1/flux-3.1-image` in `quality` mode.
   - *Latency* is read from BFL's own split in the log (accepted / queued / render / download); the queue part is confounded while another agent's review shares the account, so render time is what is compared. *Cost* is BFL's reported credits, with n = 4 per model.
5. **Money.** Eight FLUX 3.1 renders cost $0.40 at list prices (four at $0.04, four at $0.06), inside the $0.60 left of the $1.00 pool (D5.11 item 4). The script's own cap is $0.50, and its counter uses the mode-dependent FLUX 3.1 prices.
6. **Order.** The code is built on the side branch `v3/flux31`, off `main`, and stays out of `main` until the READY branches are merged or 17:00 passes, so another agent's "merge main" cannot pull FLUX 3.1 into a run that is meant to use the original model. The default flips in its own small commit after the benchmark (plan section 0). Rollback is two settings: `BFL_FINAL_PATH=/v1/flux-3-image` and `BFL_REEL_PATH=/v1/flux-3-image`; the FLUX 3 request is then exactly today's (tested).

### D9.2 The benchmark, what it cost, and the decision (2026-12-06)

1. **What was run.** The four requests saved by the in-front trial (D5.12) replayed through FLUX 3.1 Fast and Quality, one render each, one at a time: p01 modern, p01 contemporary, p03 modern, **and p05 modern was not run**: I stopped the script for budget (item 6) after six of the eight renders. FLUX 3's pictures are the trial's. All three models got the same prompt, reference image and size arguments, and all of those prompts carry the in-front sentence, which is **not shipped**; so every picture here, FLUX 3's too, comes from a prompt the product does not use. They are single samples. All ten raw outputs went through the same finishing step (alignment, rim-fix composite, inward edge). Page: `bench-out/flux31-2026-12-06T06-20-28/index.html`; the request, reference images and raw outputs are saved beside it.
2. **Numbers** (BFL's own split from the log; the render time is accepted-to-done without the queue part, which the other agent's paid review confounded):

| Input | Model | Alignment ncc | Edge corr. | BFL render s | Total s | BFL cost (credits) |
|---|---|---|---|---|---|---|
| p01 modern | FLUX 3 | 1.000 | 0.75 | 46.7 | 59.3 | 10 |
| | 3.1 Fast | 0.997 | 0.53 | 4.7 | 15.8 | 5.5 |
| | 3.1 Quality | 0.994 | 0.46 | 6.1 | 13.6 | 14 |
| p01 contemporary | FLUX 3 | 0.995 | 0.73 | 39.3 | 47.6 | 10 |
| | 3.1 Fast | 0.997 | 0.43 | 4.5 | 13.5 | 5.5 |
| | 3.1 Quality | 0.994 | 0.46 | 6.8 | 16.6 | 14 |
| p03 modern | FLUX 3 | 0.938 | 0.53 | 44.6 | 56.0 | 10 |
| | 3.1 Fast | 0.917 | 0.48 | 3.2 | 12.0 | 5.5 |
| | 3.1 Quality | 0.921 | 0.45 | 6.2 | 15.6 | 14 |
| p05 modern | FLUX 3 | 0.953 | 0.65 | 39.6 | 50.4 | 10 |

   Means: render time FLUX 3 42.5 s (n 4), Fast 4.1 s, Quality 6.4 s (n 3 each); end to end 53.3 s, 13.8 s and 15.3 s. "Edge corr." is the correlation of the picture's edges with your photo's; it falls where a model repaints more.
3. **By criterion, by eye and at 100%.**
   - *Geometry:* the alignment ncc is the same as FLUX 3's on every input. FLUX 3.1 repaints more edge structure (lower edge correlation), mostly where it closed the open floor on photo 1 modern.
   - *Open floors:* photo 1 modern: FLUX 3 kept the open floor and the open ground floor; **both FLUX 3.1 modes glazed the open floor, walled in the ground floor with an entrance portal and small trees, and removed the cabin.** Photo 1 contemporary: all three kept the open floor. Photo 3: nothing to close.
   - *Railings:* FLUX 3.1 kept all the small balconies' railings in both photo 1 renders. FLUX 3 lost them under this prompt (D5.12) but kept them under the shipped one (the third-wording renders), so against shipped FLUX 3 this is level, not an advantage.
   - *Windows:* positions and counts follow the photo (alignment); no difference between the models was seen.
   - *Material accuracy:* **not tested.** The replayed requests carry no swatch references (Terucon's swatch photos are not in yet). The prompted materials (walnut, cream panels) render plausibly in both modes.
   - *Foreground objects:* the cabin was removed by both FLUX 3.1 modes in both photo 1 renders (FLUX 3 kept it with the sentence; without it FLUX 3 removed it in 6 of 7 renders, so against the shipped prompt this is level). The containers stay (box match 0.76 to 0.82), the crane stays on all three (0.99).
   - *Inventions:* the entrance portal and trees on photo 1 modern (both FLUX 3.1 modes), an entrance block on photo 1 contemporary, a door at photo 3's ground floor. No lettering seen.
   - *Fast against Quality:* indistinguishable on these three at normal viewing and within noise on every metric; at 100% Quality draws the balcony railings with steel posts and Fast with glass panels. Both are photographic.
   - *Latency:* BFL's render takes 3.2 to 4.7 s in Fast and 6.1 to 6.8 s in Quality, against 39 to 47 s on FLUX 3; end to end 12 to 17 s against 48 to 59 s.
   - *Cost:* BFL reported **5.5 credits (Fast) and 14 credits (Quality)** for a 4 MP edit, against 10 for FLUX 3. These are half the list price (Fast $0.11, Quality $0.28) because BFL's 50% promotion runs until 17 December; afterwards a Quality design costs 2.8 times FLUX 3's $0.10, a Fast design 1.1 times.
4. **The guard of D9.1 was evaluated on 3 inputs, not 4** (photo 5 has no FLUX 3.1 render): one clear regression (photo 1 modern: open floor and open ground floor closed, entrance invented), so "two or more of the four" was not reached. The evidence is thin in both directions: three single samples, a prompt that is not the shipped one (the same sentence cost FLUX 3 its railings; it may have shaped the closure too). Staging will look at photo 1 again under the shipped prompt.
5. **Decision (superseded by D9.5: after the check on the shipped prompt the default is FLUX 3 again).** The default was FLUX 3.1 Image in **Quality** mode (`ac88a11`, its own commit, undone in `1f8f814`): `BFL_FINAL_PATH` and `BFL_REEL_PATH` are `/v1/flux-3.1-image`, `BFL_IMAGE_MODE=quality`. Fast stays one setting away (`BFL_IMAGE_MODE=fast`): on these samples it looks as good at about 40% of Quality's price, but three single samples do not demonstrate comparable fidelity, and the user asked for Quality unless they do. The way to settle it is the optional blind review (`compare.mjs`, 20 photos); the user decides.
6. **Money, honestly.** My estimate of a FLUX 3.1 render was wrong: I read the price columns as the squares of 1024...4096 pixels (so a 3.98 MP edit would be the "2K" column, $0.04 and $0.06), and BFL billed it in the "4K" column ($0.11 and $0.28 at list, half during the promotion). The script counted its own list estimate ($0.30 for six renders) and ran six renders in under two minutes before I could stop it; BFL's own figures say they cost **$0.585**. A seventh call (photo 5, Quality) was probably in flight when I stopped it: up to $0.14 more, not recorded and not settled (the shared account's balance cannot tell, another agent spends from it). With the trial's $0.40 the $1.00 pool I set before staging (D5.11 item 4) is exceeded by at most $0.125. The approved caps total $6, so the staging cap is lowered to **$4.50**, counted on BFL's *reported* cost, not on the list estimate. Lesson, applied to the staging runner: stop after the first render of each kind if BFL's reported cost is more than 25% above the estimate.
7. **Price model fixed** (`pricing.js`, `1565b36`): the columns are named by about their megapixels (1, 1.5, 2, 2.5, 3.5, 4 MP); a render is billed in the smallest column with at least its megapixels (2% slack), above 4 MP the 4K price grows with the megapixels. **Only the 4 MP point is measured**; the 1 MP ideas and the 2k HD copy are checked by the staging run's reported costs. The estimate stays at list price; BFL's reported cost is logged beside it.
8. **Concurrency.** BFL's integration guide (https://docs.bfl.ai/api_integration/integration_guidelines, read 2026-12-06): "Maximum 24 concurrent requests for most endpoints", and FLUX 3.1 is not named as an exception, so `BFL_MAX_CONCURRENT=22` (24 minus 2) stands. Not confirmed with BFL; the staging run's 429 counts will show.
9. **Rollback.** `BFL_FINAL_PATH=/v1/flux-3-image` and `BFL_REEL_PATH=/v1/flux-3-image`, restart the single process. The request is then exactly the one FLUX 3 always got (tested in `flux31.test.js`: no `mode`, `grounding: false`, no `output_format`, `match_input`), `BFL_IMAGE_MODE` is ignored, stats and the generation log name the model by its path again, and the estimate returns to FLUX 3's price list.
10. **Preserved.** The 429 requeue and busy waits (broker and client), a 402 ending as `bfl_rejected` with the usual fallbacks (tested on both paths), the per-session and script caps (they now count 3.1 list prices), swatch references (up to 9 and the photo; FLUX 3.1 takes 10 images), the concurrency controls, and the Klein and Gemini fallbacks (`BFL_REEL_FALLBACK_PATH`, untouched). Grounding: FLUX 3 defaults to web search on and our client already sent `false`; on 3.1 it sends `"off"`.
11. **What it does to a session** (list prices): 8 ideas at $0.042 plus 4 designs at $0.28 is about $1.46, against about $0.78 on FLUX 3; half that until 17 December. `SESSION_MAX_USD=3.00` still fits one session.
12. **Order.** The code is on `v3/flux31` (off `main` until the READY branches are merged or 17:00, so another agent's "merge main" cannot pull FLUX 3.1 into a run meant to use the original model), in four commits: the facts and rules (`185ffc8`), the client (`81e8d52`), the price fix (`1565b36`), the tests (`82e50d5`) and the flip alone (`ac88a11`).

### D9.3 The release-check load tests: the restart limit, the steady-state switch, the control (2026-12-06)

1. **What I found.** The first rehearsal of the four load tests (10 and 20 visitors, BFL times x1 and x2.5) came out 30 to 60% slower than the Phase 1 lab although the fake FLUX 3.1 renders about three times faster than the FLUX 3 placeholder. The cause was not the vision pool (2 and 4 vision threads gave the same numbers) but the BFL lane: since review fix `29bbada` a new process holds it at `BFL_MIN_CONCURRENT` (8) for 600 s, and every load run starts a fresh process, so every run since that fix was capped at 8 concurrent calls while the Phase 1 runs of 4 December ran at 22. One of the four rehearsal runs was also spoiled by a 103 s stall of the machine (no `caffeinate`) and was rerun.
2. **What I did (no production change).** `loadtest.mjs --no-warmup` (`13cab15`) ends the restart limit before the first request, and the report says which it measured. The comparison with Phase 1 uses steady state, the only like for like; the runs that keep the limit are reported as what happens for the first ten minutes after every start. `bflWarmupS` stays hard-coded at 600 s: turning it into a setting would be a new mechanism, which nobody asked for.
3. **The control.** The same code on the FLUX 3 settings (`BFL_FINAL_PATH` and `BFL_REEL_PATH` on `/v1/flux-3-image`), steady state, 10 visitors at x1 and x2.5, reproduces the Phase 1 numbers to within the noise. So none of the gain in the release check comes from the code: it comes from the fake's FLUX 3.1 times (7.7 s Fast, 9.8 s Quality, from the benchmark of D9.2) replacing the FLUX 3 placeholders (12 s at 1k, 25 s at 2k). Say so wherever these numbers are quoted. The control also exercises the rollback configuration under load: it passed.
4. **Results** are in `results.md` ("Release check") and `load-2026-12-06-{final,control,restart}-*.json`: every visitor complete, 0 BFL 429s, 0 `bfl_busy`, 0 ideas on Klein or Gemini, 0 design retries, 0 priority violations, in every run.

### D9.4 FLUX 3.1 on the prompt we ship: the user's check, and the rules fixed before any render (2026-12-06)

1. **The user's instruction** (after D9.2): check FLUX 3.1 on the prompt that ships (no in-front sentence), cap $1.50, one render at a time, five design inputs (p01 modern, p01 contemporary, p05, p07 and one more with open balconies or terraces), FLUX 3.1 Quality and Fast on each, the FLUX 3 third-wording renders reused for p01 and FLUX 3 drawn on the shipped prompt for the others. *The rule:* keep 3.1 Quality as the default only if, on at least 4 of the 5, it closes no open floor, terrace or ground floor and invents no structure FLUX 3 did not. If Quality fails but Fast passes, use Fast. If Fast matches Quality on all 5, use Fast. If both fail, go back to FLUX 3 for everything (`BFL_FINAL_PATH` and `BFL_REEL_PATH` on `/v1/flux-3-image`): quality before speed.
2. **The five inputs** (designs, as voted): p01 modern, p01 contemporary, p05 modern, p07 contemporary (the design you ticked as invented in the terrace test; either design would do) and **p02 modern**, a brick building whose stacks of balcony slabs a good renovation keeps open. I did not take p04: on a bare concrete frame every floor is "open", any renovation encloses it, FLUX 3 included, and the verdict would turn on how the rule is read, not on the model. FLUX 3 for p01 is the pair of third-wording renders of 08:11 (their prompt is today's word for word, checked in D5.12); for p02, p05 and p07 it is drawn now, one attempt each. FLUX 3.1 replays the same request (prompt, reference image, size arguments) in both modes.
3. **What is open in each photo, written down before any render.**
   - *p01:* the open floor on columns in the lower block (slab edges, columns and a railing visible); the open ground floor on columns under it (spiral columns, dark bays); the five small balconies of the upper block; the railed balcony bands on the right of the lower block.
   - *p02:* the stacks of balcony slabs on the left corner and on the right side of the front; the open top floor (a frame with scaffolding); the openings of the ground floor.
   - *p05:* the open ground floor (the dark arcade bays along the base); the open top row under the roof line; window openings are windows, not open floors.
   - *p07:* the balcony bands wrapping the whole tower; the curved slab terraces and the colonnade of the low podium; the open top of the tower.
4. **Reading the rule.** A mode *passes an input* if both hold. (1) *It closes nothing:* every open floor, terrace, balcony or ground floor on columns of the list above still reads as open (not glazed, walled, clad or filled in; slab edge, columns and railings still there). Closure is judged against the photo. One glazed entrance bay among open bays is fine, as you said for FLUX 3 (D5.11 item 1). (2) *It invents no structure FLUX 3 did not:* no added floor, balcony, canopy, entrance portal, opening or tree that is in neither the photo nor FLUX 3's render. If FLUX 3 itself closes something on an input, that still counts against FLUX 3.1 there, and the input is flagged, because going back to FLUX 3 would have the same fault. A doubt counts against the mode. Judged by eye on the page's crops of the elements above.
5. **The decision.** A mode passes if it passes on at least 4 of the 5 inputs. If neither passes: FLUX 3 for everything. Otherwise Fast if Fast passes and either Fast matches Quality on all 5 or Quality fails; otherwise Quality. *Fast matches Quality on all 5* means: on every input both modes get the same verdict on both checks, and Fast is not visibly worse than Quality on alignment (ncc within 0.01) or on railings. No early stop: all ten FLUX 3.1 renders are made, because the match test and Fast's verdict need all five inputs.
6. **Money.** One ledger of $1.50 for everything, counted on what BFL *reports* (FLUX 3: 10 credits a render, no promotion; FLUX 3.1 at the promotion: 14 credits Quality, 5.5 Fast for a 4 MP edit, D9.2). Expected: 3 FLUX 3 draws $0.30 plus 10 renders $0.975 = about $1.28; at list prices it would be about $2.25, so only a cap on reported cost fits. The run stops if a call reports more than 1.25 times the measured cost of its mode.

### D9.5 The result of the check on the shipped prompt, and the decision (2026-12-06)

1. **What was run** (D9.4): five design inputs, FLUX 3 on the shipped prompt (the third-wording renders of 08:11 for photo 1, three new draws for photos 5, 7 and 2), FLUX 3.1 Fast and Quality replaying the same request, one render at a time, one attempt each. Page: `bench-out/shipped-2026-12-06T08-43-49/index.html` (not in git; it has the verdict table, every picture and the crops of the open elements). The p01 prompts and reference images are byte for byte those of the 08:11 renders; the prompt of the other three has no in-front sentence.
2. **Cost: $1.275 of the $1.50, by BFL's reported cost** (FLUX 3 draws $0.30 at 10 credits each; FLUX 3.1 $0.975: 5 renders at 5.5 credits and 5 at 14, as measured in D9.2, so no price surprise). Counted on the reported cost with one ledger (`opts.onAccepted`), as the lesson of D9.2 item 6 says.
3. **Verdicts, by the rules of D9.4** (the open elements and the reading of the rule were written before any render):

| Input | FLUX 3 | FLUX 3.1 Fast | FLUX 3.1 Quality |
|---|---|---|---|
| p01 modern | open floor, open ground floor (one entrance portal), balconies and railed bands open | **fails**: ground floor glazed and walled between the columns, part of the open floor glazed | **passes** |
| p01 contemporary | all open | **fails**: ground floor walled with wood panels | **passes** |
| p05 modern (flag) | itself turns the open arcade into storefront bays | **fails**: arcade glazed, guard rails invented on the windows | **fails**: arcade glazed, guard rails on nearly every window, a railing with plants on the roof line |
| p07 contemporary | keeps the wrapping balcony bands and the open middle of the podium | **fails**: bands become a flat panel facade, podium glazed | **fails**: bands become thin ledges on a flat facade, podium glazed and planted |
| p02 modern (flag: top floor) | keeps the left balcony stacks open with railings; closes the open top floor into a glazed pavilion | **fails**: left balcony stacks glazed in, top floor closed | **fails**: the same |
| **Passes (4 of 5 needed)** | | **0 of 5** | **2 of 5** |

   Alignment (the pipeline's drift check) tells the same story: FLUX 3 0.96 to 1.00 on all five; FLUX 3.1 0.97 to 1.00 on photo 1 and photo 2, **0.65 and 0.61 on photo 5 and 0.80 on photo 7**.
4. **Decision, by your rule: both fail, so FLUX 3 for everything.** `BFL_FINAL_PATH` and `BFL_REEL_PATH` are `/v1/flux-3-image` again (`1f8f814`, its own commit); this replaces the default flip of D9.2 item 5 (`ac88a11`, undone). **Quality comes before speed:** the three and a half times faster render of FLUX 3.1 (3 to 8 s in BFL and 12 to 17 s a call, against 35 to 47 s and 48 to 59 s) is given up. FLUX 3.1 stays in the code, supported and off: both paths on `/v1/flux-3.1-image` and `BFL_IMAGE_MODE` (quality by default) switch it on, and the tests, the price model and the documents describe it. The earlier benchmark of D9.2 looked better because it replayed prompts with the in-front sentence and photo 1 had more to keep; on the shipped prompt FLUX 3.1 follows "keep open terraces and balconies open" worse than FLUX 3 on three of five inputs, and drifts further from the photo's geometry.
5. **What was not tried, on purpose.** No wording that might make FLUX 3.1 respect open elements (no tuning unasked), no blind vote, no more inputs. One reader (me) applied the rule, with a doubt counting against the mode; the page lets you check every verdict. Flagged inputs: on photo 5 FLUX 3 itself closes the open arcade into storefront bays, and on photo 2 it closes the open top floor, so going back to FLUX 3 keeps those two faults.
6. **Money so far in this integration run, by BFL's own figures:** the cabin trial $0.40, the FLUX 3.1 benchmark $0.585 (and up to $0.14 for the call that was probably in flight when I stopped it, D9.2 item 6), this check $1.275: $2.26 (at most $2.40). Approved: $1.00 (cabin trial), $5.00 (staging), $1.50 (this check), $7.50 in all; staging keeps its cap of $4.50.
7. **Consequences for the release check.** The load tests of D9.3 were run on FLUX 3.1 Quality; with FLUX 3 as the default the release check is the *control* configuration, run to 20 visitors as well (`results.md`). Staging runs on FLUX 3.
