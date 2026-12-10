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

## Phase 4

The user approved the plan on 2026-12-04: branch `v3/phase4`; Premium loses its extra price step; glass-only customers keep their walls; a slot with no allowed product takes the base wall's.

### D4.1 What the code does that the plan does not spell out (check these)

1. **Under `STRICT_SYSTEMS`, no new glazing unless glass was asked for.** "Asked" = new windows, the glass system, a glass share or a glass look. First ideas are planned before any of that is answered, so **they lose their glazing patterns** (ribbon bands, bays). *Replaced on 2026-12-05: see D4.2.*
2. **Price tier:** one step above the budget for every design. When none of the allowed systems is sold within it, the customer's system wins. A design move that cannot be built within it is swapped for another.
3. **Glass only:** the walls are not reclad in the prompts and no design move is described. **The price estimate and the layout draft still count and draw the walls.** Not changed. *Fixed on 2026-12-05: see D4.3.*
4. **Scoped prompts:** a design idea whose main part is out of scope (a stone base when the ground floor is excluded) is not described.
5. **Art director:** the stored designs are left out of the candidate pool (their tie preference made the same brief look new and re-render). While it is being asked, the brief save answers with nothing to re-render; the designs are queued by a job a few seconds later. "More ideas" waits for it in the request.
6. **Gemini enum:** the schema uses `{type: STRING, enum: [...]}`, as the photo-facts call already does. Sent to the real API on 2026-12-05 and accepted (D4.5).
7. **Failures around the director** (photo gone, resize worker or store failing) give the solver's picks, kept like any answer; designs and ideas still arrive. "Use this design" while the director is asked answers with that design as being reworked.

### D4.2 Glazing (2026-12-05)

Asked for: no answer means the building type's usual glazing (the niche's `glass_share`: shops and offices get it, industrial gets none); only an explicit "no glass" or "keep existing windows" blocks new glazing; `STRICT_SYSTEMS` applies to cladding systems only.

Decided without you (check these):

1. **The page now sends `existing_windows` only once the windows question is answered.** It pre-filled "keep them as they are" and sent it with every save, so every visitor would have counted as refusing. Nothing is shown as chosen until the customer picks, and the review page promises unchanged windows only then.
2. **The page has no "no glass" answer**, so only "keep them as they are" blocks. The question appears only after glass is picked (or the reference photo has glass): other customers cannot refuse the usual glazing.
3. "Keep them as they are" blocks new glass even next to a glass pick or share, except when glass is the only system picked (there would be nothing to design).
4. "New frame colour" does not block.
5. A draft saved in the browser before this change, with "keep" chosen, now counts as unanswered.

### D4.3 Glass only: what is drawn, listed and priced (2026-12-05)

- The layout draft paints the glazing (and new frames when asked) and removes what was to be removed; every other pixel is the photo, and the blend mask says so.
- The estimate has lines for the glazing and frames only, and its area is what a design glazes or frames (the largest of the four), not the whole front.
- The design's product list holds the glass only; no wall product sample is sent with the render.

Not changed: first-idea labels, swatches and the one-line summary still name wall products; "Minimal glass" with glass as the only pick still draws nothing.

### D4.4 Sticky picks (2026-12-05)

With `ART_DIRECTOR=1`, a like, a "not this", new ideas or "Use this design" no longer asks for all four designs again.

My definitions (check these):

1. **Only with the director on.** With it off, planning is as before (a like still re-renders what it re-rendered). Doing the same there would change default behaviour.
2. **A design stays** while nothing else it depended on has changed (any other changed answer asks for all four, as before) **unless it became invalid**: a product or its move may no longer be used; a wall product of it is on an idea marked "not this" since the last plan (not if also liked or picked by code in the brief; not for glass only; not for a design chosen with "Use this design"); or "Use this design" was just chosen for it, or elsewhere for an idea with the same move or walls.
3. "Still allowed" is the solver's own list of products for the slot, not membership in the director's top six (that list shifts with every like). The three-materials / one-bold-pattern rule is not checked again: a stored choice passed it, or nothing could.
4. Only the invalid designs are asked about; the question names the kept ones. Rejected products are left out of the new candidates while anything else fits.
5. "Use this design" alone asks nobody: the customer chose. The title and reason are the idea's own, if it had them.
6. The session stores `pick_state` (what the designs were planned under): a fingerprint, the rejected products and the adoptions.

A "not this" on a product used by all four designs re-picks all four.

### D4.5 Director smoke test, real Gemini (2026-12-05). No default changed

`server/scripts/director-smoke.mjs`: 8 bench photos, 10 questions (2 photos again with a showroom brief), 30 s per request, no image rendered. Raw answers in `bench-out/` (not committed). Run from a laptop against the Vertex `global` endpoint, not from where the server runs.

External facts, read 2026-12-05:
- Price of `gemini-3.8-flash`: $0.75 per 1M input and $3.75 per 1M output (thinking included) until 2026-12-31, $1.50 / $7.50 from 2027: <https://aistudio.google.com/docs/pricing>. That is the AI Studio price page; the calls went through Vertex AI, whose price page could not be read (a search summary showed the same global price).
- Thinking on `gemini-3.8-flash`: default "medium"; "low" is the lowest level; it cannot be turned off: <https://aistudio.google.com/docs/thinking>. That page names the field of another API (`thinking_level`); the field for the call we make was not checked.

Measured:
- Every successful answer came from `gemini-3.8-flash`. The enum schema was accepted; all 9 answers passed our checks (ids, repeats, rules).
- Time of the 9 requests that answered: 7.7 to 14.9 s, median 13.2 s.
- 5 of 14 requests had no response after 30 s.
- Time per question, retries included: p50 14.0 s, p90 45.5 s, max 96.0 s (that one never answered).
- Fallbacks: at 4 s, 10 of 10. At 10 s, 9. At 15 s or 20 s, 3 (the ones with a hung request).
- Tokens: 52,248 input, 1,535 answer, 9,920 thinking (87% of output). Answered requests cost $0.08 at the published price; the hung ones report no usage.

**4 s is not enough.** Proposed `ART_DIRECTOR_TIMEOUT_S=20` (above the slowest answer seen, with room for the queue), **not applied**: the designs would start that much later, and it is too slow for `ART_DIRECTOR_REEL` or "More ideas". Better to try first, with your word: thinking level "low" for this call, then measure again from the server's region.

Found while testing, **not changed**: when the director gives up, the provider code keeps going. It treats its own time-out as a retryable error, so with a 4 s limit and a slower answer one question sends 3 requests over 18 s (checked against the fake provider).


### D4.6 Director: no re-send, thinking "low", limit 9.3 s; page check (2026-12-06)

- **Re-send bug fixed.** When the director gives up, the Gemini request is aborted and nothing more is sent, also while the client waits to retry a 429 or 5xx. Other Gemini calls retry as before. The new tests failed on the old code first (3 requests where 1 is expected).
- **Thinking "low"** for the director only, sent as `generationConfig.thinkingConfig.thinkingLevel: "LOW"` to Gemini 3 and later. Gemini 2.5, the last fallback model, refuses the field (<https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thinking>).

Smoke test, real Gemini (Vertex `global`, from a laptop, one question at a time, no image rendered). The model was pinned to `gemini-3.8-flash` for the measurement. Credentials: the main checkout's `server/.env`, read only. Raw answers: `bench-out/director-smoke-2026-12-05T22-06-19` (not committed).

| Measure | Value |
|---|---|
| Questions / requests / answered | 10 / 10 / 10 (10 bench photos, all asked as "Business centre") |
| p50 / p90 / fastest / slowest | 4.0 / 7.3 / 3.1 / 8.1 s |
| Over the limit at 4 / 6 / 8 / 9.3 s | 6 / 2 / 1 / 0 of 10 |
| Choices turned down by our checks | 0 |
| Thinking tokens reported | none (87% of output on 2026-12-05) |
| Cost | $0.05 at list price; the script's stop counter, priced high, said $0.11 (cap $0.30) |
| Gemini took the solver's first candidate | modern 10, premium 5, contemporary 2, minimalist 0 of 10 |

- **`ART_DIRECTOR_TIMEOUT_S` is now 9.3** (p90 + 2 s, not rounded), as the default in `config.js`. **0 of 10 over it is an in-sample figure:** the limit comes from the same 10 questions. Expect some fallbacks in use; the check speed test saw one "low" answer take 66.8 s.
- **`ART_DIRECTOR_REEL` stays off (finals only).** The call would add 4.0 s at the median, 7.3 s at p90 and up to 9.3 s before the first idea.
- `ART_DIRECTOR` stays off by default.
- This worktree's `server/.env` still holds the old key, which Google refuses. A paid run from here needs `--settings` pointing at a file with the new one.

**Page check of `85e9ad7`** (Chrome, headless, fake providers, "Guide me" with glass):

- Passed: no windows option is preselected; the note "stay exactly as they are" appears only after "keep" is tapped; the saved brief has no `existing_windows` until then.
- **Failed, not changed:** before any answer, the review's "Glass" row already reads "windows: keep them as they are" (`index.html:1776`). So D4.2 point 1 is only partly true. From the code, not seen in the browser: the design descriptions (`index.html:1827`) also say "existing windows and doors untouched" while unanswered. Proposed fix: require `s.windowsAnswered` on both lines. *Fixed: see D4.7.*

### D4.7 Page wording before the windows question is answered (2026-12-06)

Asked for: the review's "Glass" row and the design descriptions say what the server will do, not "keep". Revised the same day, on the user's answers: name the amount; fix the factory and warehouse case.

| Unanswered, and | Review "Glass" row says | Design descriptions say |
|---|---|---|
| no glass picked, or glass with no amount | windows: not answered, so the usual glazing for your building type | with the usual glazing for your building type, and existing doors untouched |
| an amount picked | windows: not answered, so minimal (or balanced, or maximum) glazing, as you chose | with minimal (balanced, maximum) glazing, as you chose, and existing doors untouched |
| factory or warehouse, glass among the systems, no amount | windows: not answered, so balanced glazing | with balanced glazing, and existing doors untouched |

- One helper, `glazeNow()` (`index.html`, beside `hasGlass()`), builds the phrase for both places. The factory branch mirrors the server's own test: glass in the systems the page sends (a glass reference with no glass system does not count), building type industrial, no amount. The server then lifts its usual "minimal" to balanced (`design.js` `pickGlass`).
- "Answered" is the same test the page uses when it sends the brief. The descriptions change for every unanswered customer, including those who never see the question.
- Checked in Chrome on fake providers, nine visitors through to the designs page: office with no amount, minimal, maximum; factory with no amount, minimal, and with no glass picked; and (earlier) glass unanswered, "keep", no glass. In every case the wording matched what the server planned (new glazing on all four designs, or on none). Screenshots in `bench-out/pagecheck-2026-12-06b` and `-06c` (not committed). No real BFL call.

Found, **not changed**:

- **With Phase 4 off (the default), answering "keep them as they are" does not stop new glazing.** All four designs got it and their render prompts listed it, next to "keep every window and door opening where it is". So the review note "stay exactly as they are" (`index.html:1755`) and "existing windows and doors untouched" are not fully true. `STRICT_SYSTEMS=1` blocks the new glazing. Agreed 2026-12-06: leave the "keep" wording until the Phase 4 review. If Phase 4 does not pass, soften it then, together with the general statements that windows are kept or locked (`index.html` lines 66, 125, 764, 1495 and 1810).
- **"Maximum glazing, as you chose" is false when the customer also ticks "Overly commercial look".** The server lowers maximum to balanced for that dislike (`design.js` `pickGlass`). The old wording ("the amount you chose") had the same gap. A fix is one more condition in `glazeNow()` (maximum becomes balanced when `avoid` has `commercial`). Not made: not asked for.

### D4.8 The paid Phase 4 review, 2026-12-06: stopped by BFL credits, cannot pass (nothing changed)

Run folder `bench-out/review-2026-12-06T01-59-36` (UTC in the name; not committed). Started 07:29 IST on `b72fbb0` + `efc38e2` (main `27a45b0` merged), 10 photos, cap $10. Both sides drew designs on v3 with the inward edge; `FINAL_STRUCTURE_CHECK`, `REEL_CHECK` and `ART_DIRECTOR_REEL` were off; B was `STRICT_SYSTEMS` + director + scoped prompts.

**BFL answered "HTTP 402 Insufficient credits" from 08:34 (photo 7, `contemporary B`) to the end.** Every later render tried BFL twice, then fell back to Gemini (attempt 3, 843x1264 against BFL's 1632x2432), or ended as a layout draft when that draft failed its check. The run did not stop for it: the script has no stop on a 402.

| Photo | Drawn by | Usable for the vote |
|---|---|---|
| p01 to p06 | BFL, 48 renders, no retries, $0.10 each | yes |
| p07 | 3 by BFL, 2 by Gemini, **3 are layout drafts** (`contemporary B`, `premium A`, `premium B`) | no |
| p08 | all 8 by Gemini | no (not the production model) |
| p09 | 6 by Gemini, then the $10 cap stopped it | not in the vote set |
| p10 | not reached | not in the vote set |

- The vote tool is offered 8 photos (p01 to p08). **6 are clean.** The pass mark needs 10 voted, so **the review cannot pass; this is not a failure of Phase 4 either.** No gate was changed.
- Estimate shown by the run: $9.95 of $10. BFL reported a cost of 10 credits ($0.10) for each of the 51 renders it drew ($5.10; counted from the log). From `p07 contemporary B` on, each render counted $0.25 in the estimate (two refused BFL attempts, presumably not charged, plus a Gemini image). The Gemini images and the BFL balance are in the user's billing.
- Art director, real Gemini, 18 calls (photos 1 to 9): **4 fell back to the solver (22%)**, all four by timeout at 9.3 s: the first-idea call on photos 2 and 5, and the designs call on photos 4 and 7. So B's designs for p04 (a clean photo) and p07 are the solver's picks, not the director's. Designs call median 4.27 s, max 9.31 s. First-idea call (what `ART_DIRECTOR_REEL` would add before the first idea) **median 4.26 s, max 9.3 s**. The smoke test earlier today had 0 of 10 over 9.3 s.
- Found, **not changed:** `review.mjs` / `compare.mjs` keep drawing, and spending, after BFL answers 402. A stop on the first 402 ("BFL credits are empty") would have ended the run after photo 7 at about $5.20.
- Options for the vote and the rest are in the report to the user; none was started.

### D4.9 Credits topped up: the stop on a 402, the tick, one vote set, and what was left alone (2026-12-06; commit `17a3e21`)

The user topped up BFL and asked CC #2 to finish the review without them (decide by their rules, write it here, wait only for the vote). Choices made on the way, none asked:

- **Stop on empty credits.** `providers/bfl.js` answers HTTP 402 with the render error `bfl_credits_empty` ("BFL credits are empty (HTTP 402)"): no resend, no waiting, counted in `failed` and `http4xx`, and logged **once per outage** at error level as `bfl_credits_empty: ...` (a successful render re-arms it). The 402 branch sits before the generic `>= 400` throw and touches nothing else in the file. `capRenders()` (compare.mjs, used by both scripts) takes the refused render off the spend (nothing was drawn or billed), turns `spend.empty` and `spend.hit` on, and refuses every later paid call, so no fallback model (BFL firm 1, Gemini) is paid for a run that cannot finish. The run ends with "BFL credits are empty. The run stopped at the first HTTP 402, with about $X spent on renders before it.", `results.stopped = bfl_credits_empty`, exit code 1. Production behaviour on a 402 is unchanged (next provider), only the code and the log line are new. Tests: `bfl-credits.test.js` (fake BFL switch `bflEmpty`), a stop test in `compare.test.js` and in `review.test.js`.
- **The tick the gate names.** The user's gate says "no B image ticked as invented". Only the Phase 5 page (`compare.mjs`) had that tick; the Phase 4 page (`review.mjs`) had three buttons and nothing to tick, so the condition could never fail. Added one tick under each of the eight pictures ("Invented floors, balconies or windows", no word about which set it is). A vote saves the design names ticked on each set by A and B; `reviewSummary` counts `invented_in_b` / `invented_in_a` (images) and **the pass needs `invented_in_b` = 0** on top of B on at least 6 photos with 10 voted. This implements the user's stated gate; the 6-of-10 mark and the "no difference does not count" rule are unchanged.
- **One vote set of 10.** `review.mjs --from N --keep RUN`: draws photos N.. only and carries the finished buildings before N over from an earlier run folder (read only: pictures, side key, material lists, director calls; `results.carried` names it and the spend of that run). The vote tool asks in `key.json` order, so the set runs p01..p10. The earlier folder was not written to.
- **p01 to p06 kept, p07 to p10 re-drawn.** The old p07 (3 layout drafts) and p08 (all Gemini) were in the old key; they are not in the new set. Photo numbers were checked offline, byte for byte, against the old run's `pNN-photo.jpg`: p01 to p08 are identical, so the four re-drawn buildings are the same buildings the old run meant. Same code as the first run: `main` was **not** merged again before this run (only the 402 stop and the review tooling changed since).
- **Balance.** `GET /v1/credits` (free) read 990 credits before the run. BFL reports `cost 10` per render and the run's estimate counts $0.10 per render, so 1 credit = $0.01 and 990 = about $9.90, enough for the $3.20 estimate and the $5 cap. The account is shared with Claude Code #1's render tests, so the balance difference over the run is an upper bound on this run's cost.
- **"Is another agent's run going?" check.** `pgrep -f "compare.mjs|loadtest.mjs"` also matches an old `until` watcher shell of this session (pid 56322; the sandbox refused `kill`, so it was left) and the user's idle vote server. Decision: only a `node` process running `compare.mjs` / `loadtest.mjs` with a render or load run (not `--vote`) or `node --test` counts as "another run going".
- **A layout draft or a Gemini image in p07 to p10 stays in the vote set.** With the 402 stop, one can only come from an ordinary cause (moderation, drift, timeout), which is what the app would show. It is listed below, not re-drawn.
- **FLUX 3.1 (addendum to the same prompt) is not part of this branch.** CC #2 finishes the Phase 4 review on the model and configuration it started with (`BFL_FINAL_PATH` as in `.env`, FLUX 3). The migration starts after the branches are integrated and has its own owner; nothing here changes model ids, price tables, API parameters or `.env` for it. For whoever migrates: keep the `bfl_credits_empty` code, its message and the once-per-outage log line (and `capRenders`' stop, which reads the code); the bench cost estimate comes from `bflPriceUsd(path, ...)` and must follow the new price table. **FLUX 3 reference outputs for the comparison** are the run folders `bench-out/review-2026-12-06T01-59-36` (p01 to p06 are the kept ones) and the new run of D4.10 (not committed; `bench-out/` is ignored): `view/` holds the 1600 px pictures shown to the voter (not BFL's raw files), `data/media/s/*/photo/*/` holds each photo's `orig.jpg`, `work.jpg`, `outline.png` and `arrays.npz`, `results.json` the material lists, titles and director picks. **The prompts were not saved** (the review passes no generation log), so a comparison must rebuild them from the same photo read and spec, or draw FLUX 3 again.

### D4.10 The Phase 4 review, second run: 10 buildings to vote on (2026-12-06)

Run folder `bench-out/review-2026-12-06T05-59-31` (UTC in the name; not committed). Started 11:29 IST, ended 12:10, on the same code as the first run plus the review tooling of D4.9 (`main` not merged again). `--review --from 7 --keep review-2026-12-06T01-59-36 --max-usd 5`, photos in the bench folder, 10 photos in all.

- **The set:** p01 to p06 carried over from the first run (BFL, no retries there), **p07 to p10 drawn again**: 32 renders, **all BFL** (1632x2432, 1632x2448, 1488x2656, 2304x1728 canvases), **no Gemini image, no layout draft, no check rejection**. One design, `p10 contemporary A`, hit a network failure (`bfl_unreachable: fetch failed`) at the first attempt and was drawn at the second (the estimate counts it: $3.30; BFL's own reported cost was 10 credits for each of the 32 renders = **$3.20**). 10 buildings, 0 left out, the vote tool asks in p01..p10 order, 90 pictures, `results.carried` names the first run. The first run's folder was only read (no file in it changed). Photo numbers p01 to p08 were checked byte for byte against the first run's pictures.
- **Balance:** 990 credits before, 622 after (about $3.68). That is an upper bound on this run's cost: the account is shared with Claude Code #1's renders.
- **Art director, all 20 calls of the set:** 4 fell back to the solver (20%), all by the 9.3 s timeout: first-idea on photos 2, 5 and 9, designs on photo 4. So **B's designs are the solver's picks on p04 only**; on p07 to p10 they are the director's. First-idea call (what `ART_DIRECTOR_REEL` would add before the first idea): **median 5.1 s, max 9.3 s**; designs call median 5.18 s, max 9.31 s. (These medians are over all 10 buildings, the first six from the first run; that run's own medians over its 9 photos were 4.27 s and 4.26 s. The call and its 9.3 s limit did not change; the difference was not investigated.)
- **The vote page** was run for real once (server and Chrome, one ticked picture, one click, vote file in a scratch folder): the tick was saved under the right set, the saved file holds no photo names.
- Votes: `docs/v3/review-2026-12-06-votes.json`, written by the vote tool as the user votes.

### D4.11 Phase 2.5, checked again on the final code: each card shows the moment its event arrives (2026-12-06)

`implementation.md` Phase 2.5: "`reel_ready` and `final_ready` are already sent per image. Check that `index.html` shows each card as its event arrives and never waits for all four." Checked in Chrome against the fake providers (a global-fetch guard refuses every outside host; 0 real calls), with one fake BFL task held as "Processing" in each phase (first ideas, then designs) and released later. **Result: no fix needed, so there is no page commit.** Three of four ideas, and three of four designs, were on the page (readouts "3 of 4 ideas ready" / "3 of 4 designs ready", three images painted) while the fourth was held; the fourth card came only after the release. From the `EventSource` event to the card in the page: 3 to 12 ms; to the picture decoded: 6 to 22 ms. All 8 assertions true, `outboundCallsRefused` empty. First run on the Phase 4 merge, repeated on `17a3e21` plus the review run; only 1280 px width was tried. The script is a scratch file (not in the repo); screenshots in `bench-out/cards-2026-12-06b/` (not committed).

### D4.12 Main merged during the vote wait; the page's windows wording made true for `STRICT_SYSTEMS=1` (2026-12-06; `bda0c7d`, `417dba5`)

Chosen without asking, as the user's rules say.

- **Main merged before the vote, not after (this reverses steps 6 and 7 of the user's list).** Main had gained Phase 3 (swatch cache and product references), the rim fix and the open-ground-floor wording since the last merge, and the votes could take hours; resolving the conflicts early costs nothing, and the tree ends the same. The flip of the defaults, the full `npm test` and the READY commit still come after the vote. Conflicts: `render.js`, `reel.js`, `prompts.js`, `fake-providers.js`, `results.md`, `decisions.md`; both sides kept (main's `collectSwatches` / `swatchImages` / `promptGuard` / the Gemini-after-check-fail rule with this branch's scoped prompts and director).
- **Main's `collectSwatches()` (Phase 3, `pipeline/common.js`) changed, for Claude Code #1's attention:** it now sends **no sample for a wall that stays** (`spec.keep_walls`, glass-only designs) and none for a slot or glazing that `spec.scoped` leaves out (`SCOPED_PROMPTS`). Without that, a glass-only design would have sent wall-product pictures the prompt never names. With neither flag on, a spec has neither key and the function behaves exactly as on main. Test: `glass-only.test.js`, "a sample only for the wall slots and the glazing the brief puts in scope".
- **A glass-only render now sends the glass sample** (Phase 3 sends the glazing product's picture, "glazing as in image N"). The old test "no sample of a wall product is sent with a glass-only render" was written for a time when only walls had samples; it now asserts the sample sent is the glass's and never a wall product's.
- **The page's windows wording, checked in Chrome with `STRICT_SYSTEMS=1 SCOPED_PROMPTS=1` against fake providers** (`bench-out/pagecheck-2026-12-06d/`, not committed). The claim "kept" is true only with `STRICT_SYSTEMS=1`; **a rollback to `STRICT_SYSTEMS=0` makes "Untouched in every design", the review note and the "existing windows and doors untouched" line false again.**
  - Found: **glass as the only system, "Keep them as they are" answered: the server draws new glazing on all four designs** (`requirements.js`: with the walls kept too there would be nothing left to design). The page had said "existing windows and doors untouched" and shown the note "Your existing windows, doors and railings stay exactly as they are." Now (one helper, `glassOnly()` / `keepHolds()`, from the same `sysList()` the brief sends): the review row says "windows: cannot be kept with glass only, so new glazing is drawn", the design line says "new glazing, since glass is all you picked", the note is not shown, and the option's own sub-label reads "Not with glass only: new glazing is still drawn". The option stays enabled: the flow did not change. The server rule was not changed.
  - Fixed: "Overly commercial look" ticked with "Maximum glass" answered: the server plans balanced; the page now says "balanced glazing (maximum is lowered when you avoid an overly commercial look)" instead of "maximum glazing, as you chose".
  - Static claims (the list the user gave): landing text now "you choose whether your windows and doors stay as they are"; chip "You choose what happens to windows and doors"; photo step "Your structure stays intact; you decide about the windows."; photo-read status "Photo read. Floors, windows and doors found." (was "locked"); photo caption "windows & doors found" (was "locked"). The brush note ("everything else stays untouched") is about the painted area and was left. Line numbers had moved since the user's list (66, 125, 764, 1498, 1813 now).
  - The true "keep" path: a wall system and glass picked, windows kept: no new glazing in any design or idea (new assertion in `requirements.test.js`).
- **Glass as the only system plus an explicit "Minimal glass" (found 2026-12-06, decided by the user the same day: do not offer it).** Minimal means no glazing pattern (`'min' = none`, long-standing), and with `STRICT_SYSTEMS=1` the walls are kept, so all four designs were the unchanged photo (estimate about 0 sq ft). Without `STRICT_SYSTEMS` the niche's walls were reclad, so it did not show. **Now:** with glass the only system, the guided step and the details step offer balanced and maximum only (`glassOpts()`); a "Minimal" picked earlier counts as no amount (`glassAmt()`: not sent, not shown, not drawn in the 3D model), so the server lifts it as for any chosen glass (office: its usual, factory: balanced). With a wall system too, or nothing picked yet, all three stay. The server was not changed: an old or other client that still sends `min` with glass only gets today's result. Checked in Chrome (`minimal` 0, balanced 1, maximum 1 offered; four designs with glazing) and by `page-glass-amount.test.js`, which cuts the page's small methods out of `index.html` and fails if the option returns or any read of the amount bypasses `glassAmt()` (mutation-checked).

### D4.13 The Phase 4 vote, 2026-12-06: gate not passed; the defaults set by the user's rule (2026-12-06)

The user voted all 10 buildings on `review-2026-12-06T05-59-31` (votes saved by the vote tool, committed as `docs/v3/review-2026-12-06-votes.json`: no photo names, no images). A is today's designs, B is `STRICT_SYSTEMS` + the art director + scoped prompts.

| Building | Better | Images ticked invented |
|---|---|---|
| 1 | B | none |
| 2 | B | none |
| 3 | no difference | none |
| 4 | B | A: modern, contemporary |
| 5 | **A** | **B: premium** |
| 6 | B | **B: contemporary, premium**; A: modern, minimalist, premium |
| 7 | B | none |
| 8 | **A** | none |
| 9 | no difference | none |
| 10 | no difference | none |

**B better on 5, A better on 2, no difference on 3. Invented: 3 images of B (of 40), 5 of A (of 40).** The gate as the user wrote it (B better on most, 6 of 10 voted with "no difference" not counting, and no B image ticked as invented) **is not passed, on both counts**: 5 is below 6, and one invented B image is enough to fail it.

**Defaults, by the user's rule for a failed gate** (decided in advance, applied without asking): `STRICT_SYSTEMS=1` and `SCOPED_PROMPTS=1` anyway (rendering only what the customer picked is the user's requirement, not a question of taste), `ART_DIRECTOR=0`, `ART_DIRECTOR_REEL=0`. The art director's code stays, behind its flags. Own commit.

What the vote can and cannot say (not investigated, no paid call):
- B is three changes at once, so the vote cannot say which one produced the 3 invented images (the photo 5 and 6 sets). The director's picks were the director's on photos 5 and 6 (its designs call fell back only on photo 4, where B won and A had 2 invented images); the invented geometry comes from the render and its prompt, which the picks only choose products for. With `ART_DIRECTOR=0` the picks are the solver's, as in A.
- B's invented images are on two buildings of ten; A had them on two as well (4 and 6) with more images.
- Director timing, for the record: 4 of 20 calls fell back (all the 9.3 s limit), first-idea median 5.1 s, max 9.3 s. `ART_DIRECTOR_REEL` stays off as before.

**Rollback configuration** (all in the environment, no deploy of code): `STRICT_SYSTEMS=0 SCOPED_PROMPTS=0` restores the previous planning and prompts. **That also makes the page's windows claims false again** (see D4.12: "untouched in every design", the keep note, the description line), so a rollback of `STRICT_SYSTEMS` needs the wording of D4.7 back with it. `ART_DIRECTOR=1` switches the director on for designs.

### D4.14 The branch as handed to the integrator (2026-12-06, after the gate)

- **Main merged three times** (`bda0c7d` before the vote, `b3fa210` with FLUX 3.1 supported and off and the deploy kit, then two docs commits and the last two small ones, `04d8402`): nothing behind `main` at the READY commit. Conflicts in the second merge: `providers/bfl.js` (main's `generate()` call with the 3.1 mode and the reported-cost hook, then the credits flag), `fake-providers.js` (main's FLUX 3.1 body check, then one 402 switch: `fake.set({ bflEmpty: true })` or `startFakeProviders({ bflCredits: false })`), `decisions.md` and `results.md` (main's sections first). **`flux31.test.js`: a 402 is `bfl_credits_empty` on both the FLUX 3 and the FLUX 3.1 path now (it was `bfl_rejected`)**; the deploy checklist line says the same. FLUX 3 is still the default model; nothing about FLUX 3.1 was changed here.
- **Full `npm test` after the defaults flip, on the tree before main's last two small commits (a README line and the plan line of `staging.mjs`): 332 tests, 331 passed, 0 failed, 1 skipped (needs a real MongoDB).** After them, the tests that touch what they changed (`staging`, `review`, `compare`, `bfl-credits`, `flux31`) were run again: 36 of 36. Main alone is 274 tests, 273 passed (the integrator's count); the rest are this branch's: the director, requirements, glass-only, review, compare, `bfl-credits` and `page-glass-amount` tests. The baseline before the flip, on the first merge, was 315, 314 passed.
- **The page, with the real defaults (no overrides): office, no amount** says "not answered, so the usual glazing for your building type"; **maximum glass with "Overly commercial look"** says balanced; **glass only with "keep" answered** says new glazing is drawn, with no keep note. The plans match (new glazing on all four designs).
- **Spent on this branch's paid review:** the first run $9.95 estimate of $10 (BFL: 51 renders, $5.10, then the credits ran out), the second run $3.20 on BFL's reported cost (estimate $3.30). Balance 990 credits before the second run, 622 after (shared account). Nothing else was paid for in this branch's final steps.
- **For whoever works on this next:** the art director's code, flags and tests are all still there (`ART_DIRECTOR=1` for designs); only its default is off. `STRICT_SYSTEMS=0` / `SCOPED_PROMPTS=0` roll the other two back (with the page wording, D4.12).

### D9.6 The integration: the merges, the release check and the run with real providers (2026-12-06)

The integrator prompt of 2026-12-06 said to decide by its rules, write each decision here and carry on. What was decided and done, in order:

1. **Merges into `main`** (no push). A branch was merged only when its last commit subject began with `READY:`, or on your yes in the prompt (the first two rows). Every full `npm test` was started only while no other agent's paid or heavy run was going. None of my merges had a conflict (recomputed with `git merge-tree`); Codex and Claude Code #2 had merged `main` into their branches first and resolved theirs there.

| Merge | Commit | Full `npm test` after (tests, passed, failed, skipped) | Notes |
|---|---|---|---|
| `v3/perf-design`: the third wording for open floors (your yes, step 1a) | `df21bf5` 11:22 | covered by the run at `6189200` | |
| `v3/rim-fix` (your yes, step 1b) | `9284019` 11:22 | covered by the run at `6189200` | |
| `v3/phase3` (Codex: catalogue and swatch cache, product references, retry flags) | `6189200` 11:34 | 257, 256, 0, 1 | |
| `v3/phase2-ops` (agy: vision pool timing, Modal settings, memory snapshots, the deploy kit) | `feafa20` 14:32 | 259, 258, 0, 1 | |
| `v3/flux31` (FLUX 3.1 supported and off, the staging runner, `--no-warmup`, documents) | `2953a09` 14:55 | 274, 273, 0, 1 | |
| `v3/phase4` (Claude Code #2: strict systems and scoped prompts on, art director off, `bfl_credits_empty`) | `cf1aa95` 16:05 | 332, 331, 0, 1 (15 min 39 s) | its READY commit 3e26f7e came at 16:04; `main` was already inside it |

   The skipped test needs a real MongoDB (`TEST_MONGO_URI`). **Not merged:** `v3/in-front` (the in-front sentence, D5.12: your rule left it out). The trial renders, the benchmark pages and every `bench-out/` folder stay out of git.
2. **One semantic conflict, found before the merge and fixed on the other side.** `v3/flux31` made a 402 end as `bfl_rejected` (a test pinned it); `v3/phase4` made it `bfl_credits_empty` (logged once per outage, never resent). I asked Claude Code #2 to keep its behaviour and move the FLUX 3.1 test and the checklist line to it, and not to build on a resolution of mine; it did (its commit `b9c735b` and the READY merge). `main` has one 402 switch in the fake (`fake.set({ bflEmpty: true })` or `startFakeProviders({ bflCredits: false })`), and a 402 is `bfl_credits_empty` on both FLUX paths.
3. **The load tests** (step 3) ran on the merged tree with every default on, at 10 and 20 visitors and both latency settings, in steady state (`--no-warmup`), and once with the restart limit. They reproduce Phase 1 to within 6.3% in every median (`results.md`): no 429, no `bfl_busy`, every visitor complete. **The Phase 2 gate item "lower median first idea and four designs than Phase 1" is recorded as not shown by the lab:** the first idea is equal (13.2 s against 13.2 s) and the four designs are 6% lower in two runs of the same code (57.7 s and 58.1 s against one Phase 1 run of 61.6 s), which one Phase 1 run cannot tell from the spread between runs. The reason (the fake has constant times and an in-memory store) and the real gain (agy's Modal snapshot, from the next deploy) sit beside it in `results.md`. Nothing was tuned to make a number pass. The other two Phase 2 gate items are met (`finishRender` waits 0.34 s on average against the 1 s limit; renders call only the cached catalogue and swatch lookups). The earlier FLUX 3.1 and pre-merge control files are kept under their own names (`flux31-*`, `control-*`).
4. **The real staging run** (step 3): run once, on `cf1aa95`: five visitors, FLUX 3 on BFL, real Gemini and the live Modal reader, cap $4.50 (your $5, lowered after the benchmark's overspend, counted on BFL's reported cost), after checking that no other run was going and that BFL's balance (567 credits) covered the cap. **Result:** all five visitors complete; 60 of 60 renders by FLUX 3 (no Klein, no Gemini, no layout draft, no retry); $3.92 reported ($0.784 a visitor, equal to the list estimate; the price-surprise check passed: ideas 4.8 credits against 4.8 estimated, designs 10 against 10); **but BFL answered 429 to 265 of 325 submissions (82%) against a target of at most 1%, and it did so while only 1 to 7 of our calls were active**, although it had accepted 8 at once earlier in the same run (so a fixed limit below 8 cannot explain it): the cause is unknown (another consumer of the shared key, BFL's own load, or a rate limit that our 265 retries kept feeding). I changed no setting in response (tuning is not mine to do unasked) and did not rerun (a rerun would spend money to repeat the same condition). The finding, the questions for BFL and what to change if BFL confirms a fixed limit below 8 are in `results.md`, `deploy-checklist.md` and `FINAL.md`. The first real timings (first idea 61 s median, four designs 261 s, session 620 s, all with the lane at 8 and the Modal reader cold, no snapshot yet) are in `results.md`; there is no real-traffic baseline to compare them with (`baseline.md` section 2 was never filled).
5. **The 20-photo blind review is skipped** (your instruction). `bench/photos` has 10 photos; the dry run (`node scripts/compare.mjs --photos ../bench/photos --n 20`, nothing called) prices 10 photos at $5.92 on FLUX 3 ($4.00 designs, $1.92 ideas), so 20 would be about $11.84 plus retries. Its B side switches both structure checks on, which the shipped defaults leave off (written in `FINAL.md`).
6. **Credits.** BFL's balance (the free `GET /v1/credits`, a number only; called once as a precondition of the staging step, not a render) was 567 credits ($5.67) before the staging run: enough for the $4.50 cap, so no top-up was needed. **After the run the balance was 199 credits ($1.99), 368 credits lower: $0.24 less than the $3.92 BFL reported. Top the account up before the next paid step, and before real traffic if the live site uses the same key.**
7. **Documents** updated as the prompt asked: `server/README.md` (settings, scripts, test count), `docs/architecture.md`, `docs/v3/deploy-checklist.md` (Phases 2 to 5, the broker, the deploy kit, FLUX 3.1 off, release status), `docs/v3/results.md` (a Phase 2 section; the release check rewritten for the FLUX 3 default; the staging run), and `docs/v3/FINAL.md`.

## Phase 10: FLUX 3.1 Quality everywhere, the fallback chain, the flow trace (2026-12-07)

### D10.1 The user's decision: FLUX 3.1 Image Quality for every render

The user asked to "migrate the generation part to 3.1 quality for all". `BFL_FINAL_PATH` and `BFL_REEL_PATH` now default to `/v1/flux-3.1-image` (`BFL_IMAGE_MODE=quality`). This reverses the outcome of D9.5, where 3.1 failed the check on the shipped prompt (Quality 2 of 5, 4 needed); that finding has not been re-tested and still stands. Back to FLUX 3 = the two paths. At list price a 4 MP design is $0.28 (FLUX 3: $0.10); `SESSION_MAX_USD` was not changed.

### D10.2 The fallback chain

Order (the user's, with WaveSpeed put in place of fal.ai, also by the user): BFL, WaveSpeed, BFL Klein, Gemini, then the layout draft. A step without its key is skipped. Choices made while building it, which the user can overrule:

1. **WaveSpeed runs FLUX 3.1 Image in Quality**, the same model as the primary. Photos go through their documented upload (data URIs are not documented); they keep uploads 7 days. The paid submit is sent once and not repeated after an error.
2. **Provider errors move on at once and do not use up `MAX_RETRIES`**, which now limits pictures received. So a transient BFL error goes to the next provider; it no longer gets a second BFL try first.
3. **After the check turns a picture down** the same provider gets the stricter prompt (as before); the only other provider ever tried then is Gemini, with `FINAL_GEMINI_AFTER_CHECK_FAIL=1`.
4. **A busy BFL** (429): with WaveSpeed configured, after `BFL_BUSY_FALLBACK_S` = 30 s the job is rejected (`lane_busy`) and WaveSpeed takes it. Without this a throttled account would hold a visitor in BFL's line for up to 20 minutes. Without WaveSpeed nothing changes. 30 s is a first guess, not measured.
5. **Klein is skipped when the BFL account itself is the problem** (no credits, refused, unreachable, busy).
6. **HD downloads never go to Gemini.**
7. **Paid scripts leave WaveSpeed out** (their caps cannot see that spend, and it would add a provider to a result). `compare.mjs` and `review.mjs` keep the providers they had: designs BFL then Gemini, ideas BFL, Klein, Gemini. One difference: a design's provider error now goes to Gemini without a second BFL try (item 2). `staging.mjs` runs BFL, Klein, Gemini.

Not done, offered to the user: refunding the session's spend estimate for calls that were certainly not billed (a 402, a 401), which today count against `SESSION_MAX_USD`.

### D10.3 The flow trace

`server/src/flow.js` prints one line per step with the job's tag; `FLOW_LOG` (on), `FLOW_COLOR`, `LOG_LEVEL=CRITICAL` for the trace alone. "Cold start" on the Modal warm-up line is inferred from the wait (5 s or more), not reported by Modal. `npm run demo:flow` shows it with fake providers.

**Not verified against real services:** the WaveSpeed client (no key when written), and what size WaveSpeed returns for its "4k" tier.

## Phase 11: "Our choice" at once, smaller designs, WaveSpeed first (2026-12-09)

### D11.1 The user's request and the four answers

The request: do not leave the visitor on a loading screen; show four pictures made automatically ("our choice") at once; those are 1K, the designs made from the visitor's answers are 1.5K on BFL and 2K on WaveSpeed; make it faster, switching provider if needed. The user's answers to four questions: **swap in place** (each design card shows "Our choice" until the visitor's own design takes it); **WaveSpeed first**; the lettering check may hold a design **8 s at most**; **Download HD** gives the design on screen (the stored render, no second render).

### D11.2 "Our choice" on the results screen (`index.html`)

The four pictures are not new renders: they are the first ideas, already drawn on the visitor's photo at upload, one per design style. `ourChoice()` takes, per style, the first idea with a picture that is not a layout draft and that the visitor did not say no to; the card is marked "Our choice" until the design of that style has a picture. The large view stays on its card, so the design replaces the idea in front of the visitor. Nothing is claimed about materials or windows for an idea ("it may not follow every choice you made"), because ideas are drawn before most answers. A design that fails leaves the idea in place and says so. With no idea for a style (ideas still drawing, or none) the card looks as before. HD download and quotation now always refer to the design on screen (before, a view that had moved by itself could ask for another design).

### D11.3 Sizes and prices

Ideas 1K (unchanged). Designs: 2 MP canvas on WaveSpeed (`WAVESPEED_FINAL_RESOLUTION`, billed as its "2k", $0.06 list), 1.5 MP elsewhere (`FINAL_RESOLUTION`, BFL's "1.5K", $0.042 list). Before this, a design was 4 MP ($0.28 list). The names differ between providers: BFL's "1.5K" column is 1.5 MP, while this app's older tier "1.5k" is 2 MP, so both are now set in megapixels. A design is kept as its own HD file from 1200 px on the long side (was 1800).

### D11.4 Speed

`RENDER_CHAIN=wavespeed,bfl,klein,gemini`; `WAVESPEED_MAX_CONCURRENT` 10 → 22 (my choice, with the lane now carrying every render; WaveSpeed's documented limit depends on the account level); `LETTERING_CHECK_LIMIT_S=8`. From the generation log of 2026-12-08 (4 MP designs, BFL first): a design job took 20 to 80 s of which the image call was 14 to 18 s; most of the rest is taken to have been the lettering check (inferred, the log does not time it by itself). **No real render has been timed at the new settings.**

### D11.5 Limits and open points

1. A busy WaveSpeed is never handed to BFL: `BFL_BUSY_FALLBACK_S` only moves a job from BFL to a later WaveSpeed step. A render waits in WaveSpeed's line up to `BROKER_MAX_WAIT_S` (20 min), then becomes the layout draft. (Errors, as opposed to "too many requests", do move on to BFL.) The option the user chose was worded "no quick fallback", which understates this. A symmetric hand-over was not added.
2. WaveSpeed's Bronze level (the default) allows 5 predictions a minute and 2 at once; one visitor needs 8. The account level is not verified.
3. What pixel size WaveSpeed returns for "2k" is not documented and not verified.
4. A design shown after the 8 s limit has not been checked for new lettering (`unchecked` in the generation log).
5. Every visitor photo now goes to WaveSpeed first (kept there 7 days).

## Phase 12: The building-name sign (the user's request, 2026-12-08; branch `v3/signage`)

### D12.1 Drawn as a 3D object on each design, never by the image model

Asked for: the sign rendered as a 3D object at the right place on every design, precise in position and size, calibrated from the Modal photo read plus a small Gemini call, in several designs and colours, chosen by default, real-looking, and with no added time.

What it does:

1. **The image model is never asked for the sign.** The design prompts still say "no text", and the lettering check still runs on the clean design. The sign is drawn afterwards by `vision/sign.js` on a copy of the clean design (the "plate"). So a misspelt or garbled name can never happen, and no render is ever retried because of the sign.
2. **Where and how big, from the Modal arrays.**
   - The wall's metres (`u`, `v`) and pixels give a local homography (RANSAC, then Tukey-weighted least squares).
   - That gives the sign's perspective and its real letter height: about 1/7 of a storey at the ground-floor fascia, 1/5 on the crown, and smaller above the entrance.
   - On the three stored sessions the fit residual is 0.16 to 0.8 px at work size.
   - Each design is then searched for the cleanest stretch of its own wall inside that place: no windows, doors or frames under the letters, fully on the building, near the axis.
   - Loose letters are used on one plain material. A board is used on cladding with ribs, slats or mixed materials.
3. **Real-looking.**
   - Exposure, white balance and grain come from the design itself, and light and shade from Modal's shading map.
   - Returns are lit by their own normals, with bevels, brushed metal, a cast shadow and a contact shadow, at 2×2 supersampling.
   - Text is shaped by HarfBuzz from bundled OFL fonts (`assets/fonts`). Devanagari is drawn with Poppins.
4. **Defaults.** Each design style has its own finishes and lettering (modern: black, white or steel sans; contemporary: bronze display; minimalist: spaced capitals; premium: gold or bronze serif). The finish is the first one that stands out against that design's wall. The default place follows the building type and height (`defaultPlace`).
5. **No new render for a sign change.** The sign is outside `planHashFor`, and has its own hash (`signHashFor`). A new name, colour or place redraws the sign on the stored plate (`sign` job) and sends `final_ready` again for that design. Switching the sign off shows the plate.
6. **Time.**
   - About 300 to 450 ms per design. This was measured in the end-to-end test on a 2304×1728 design (about 4 MP) with one vision thread, so the four designs queued one after another (450, 732, 1019 and 1275 ms after each design finished).
   - That figure covers decoding, the drawing and two JPEG encodes, and it is added before `final_ready`.
   - The drawing alone is 70 to 120 ms at display size.
   - The sign is drawn once, at full size; the display copy is a reduction of it, so both always show the same sign.
   - The upscaled HD path draws the sign again on the HD image.
   - A sign change on finished designs costs the same per design. Nothing is rendered and no model is asked (the end-to-end test counts both).

### D12.2 What Gemini is used for, and what was tried and dropped

- **Kept: signs already on the building** (`gemini.signSpots`, one small call per photo, low priority, never waited for). A new sign covers the largest old one, so two never show. An answer that arrives after the designs redraws the sign.
- **Dropped:** Gemini's boxes for the plain bands, the main face and the entrance. All three test photos are unfinished brick shells. There are no plain bands on them, because those appear only in the designs. Using its boxes as geometry made 2 of 3 photos worse: an entrance sign drawn into a dark void, and a top sign shrunk onto a far-left parapet. The Modal door labels gave the better entrance.
- **`recommended` is stored but not used.** It said "top" for every photo.

### D12.3 Where no sign is drawn (check this)

- **A wall fit worse than 2.5 px residual gets no sign** (`IMPRECISE_PX`), and the next place is tried. On a corner view (session `fe56f23f`) Modal's `u`/`v` mixes the two faces: the wall directions were 12–19° off when measured on the photo itself, so that session gets no sign at all.
  - Tried and dropped: rebuilding the wall from the design's own vanishing points. The rebuilt direction swung with the line detector's settings and produced crooked signs.
  - The residual gate is necessary but not sufficient: during the Gemini face-box trial, a crooked sign passed at 1.34 px.
  - Corner views need a per-face plane id from Modal before signs can be drawn there.
- A good fit (residual ≤ 2.5 px) has its directions checked against the design's own straight lines, and is corrected by at most 4° (residual ≤ 1 px) or 8°.
- When a sign is not drawn, `final_ready` and the session carry `sign: { applied: false, reason }`. The page says so; it must not look like a bug.

### D12.4 The questions on the page

- **Signage is its own step in all three doors**, just before the last picks step. It starts on "Yes" with every choice on auto, so typing the name is the only thing to do. With no name, no sign is drawn.
- Choices offered: style (auto, 3D letters, fascia board), placement (auto, ground floor, top, entrance), and under "Colour, letter size and lettering": colour (auto, five finishes, and "My accent colour" when the palette has one), letter size (auto, subtle, medium, bold) and lettering (auto and five faces). The expert door shows all of them at once. The brief field names are the server's: `signage: { on, text, line2, type, place, finish, brand_hex, size, lettering }`. Both name fields are capped at 40 characters, as on the server.
- **Not offered:** logo upload, night glow and heights in millimetres. The server draws none of these.
- **The results page has a sign editor.** It sends the change only when Update is tapped, not on each keystroke. A status line says where the sign went, whether it moved from the chosen place, and why a design has none (D12.3's reasons, in plain words).
- **Floors** is a titled question on the photo step: "How many floors does the building have?" **Which floors** is the scope question, now titled "Which floors are we redesigning?" with "All floors" in place of "Whole front".
- **"Any additional requirements?"** replaces the untitled notes box. It is optional, capped at 400 characters with a counter (the server's `NOTES_MAX`), and goes into every render prompt as before.

## Phase 13: Editing one floor: the zone, the edge, the poles (the user's report, 2026-12-09)

### D13.1 What the user saw and the causes

A scaffolded 503 x 609 building, "second floor" (floors count from G = 0, so `floors: [2]`), glass and tinted glass, free text "car
showroom". On both servers the scaffold poles stood in front of the new glazing, the new material showed as slivers between them, the
slab edges were torn, vertical timber-looking members stood in front of the glass, and a flat pale-blue patch with an invented
neighbour block sat at the building's right edge. The two servers share this path, so both made the same mistake.

1. The floor was cut by each pixel's own height (`floorMasks`). A pole stands off the wall plane, so its height fell into another floor:
   holes shaped like poles (the photo's poles pasted back in front of the new floor), teeth where a pole crosses a slab line. Along the
   outline of that floor the old cut had 32.4% holes; the new strip 1.7%.
2. The zone took in what perception calls building but is not facade: a tree at the top right, a neighbour behind a gap, sky seen
   through scaffold frames labelled wall. The model draws on every pixel of the zone, so it invented sky, a neighbour block with a
   dark rectangle, and a pale disc there.
3. The style captions name materials ("fins or battens", "natural stone"), and a glass-only prompt carried them.
4. The poles of the floors above and below were never touched (outside the zone), so a pole that ran through all floors stopped at the
   slab lines of the chosen one.

### D13.2 What was built (the user's answers: $1 cap, remove the poles with a pole mask, no invented content behind them, the building's edge stays the photo, both servers)

- `src/vision/floorzone.js`: a floor is the strip between its slab lines (shrink-only edge clamp; `FLOOR_ZONE=bands` = old).
- `src/vision/render.js` `facadeOnly`, `trimTails`: the strip keeps to facade pixels, a rim clear of foliage, no cut-off pieces, end
  columns go back to the photo where sky, tree, ground or no depth takes a quarter of them; no open-air margin (`FLOOR_EDGE=off` = old).
  On the stored photo: 0 of the 2,383 pixels the model had drawn at the right edge are inside the zone (the old cut: all of them;
  the floor strip alone: 1,933).
- `src/vision/poles.js`: the pole mask (colour AND depth) and the clean-up from the photo's own wall; see the README for what it leaves
  alone. Measured share of the building: 7.2% on the user's photo (seeds only), 0.2% on a finished three-storey control, 0 on a steel
  tube stock photo, a steel frame is skipped (11.4% of it has no depth; the others 0.2% to 2.3%).
- `src/vision/tasks.js`: `canvasPhoto(p, ctx, rz)` cleans only for partial scopes.
- `src/prompts.js`: v3 glass-only prompts (v2 untouched, its fixture is the review baseline).
- Tests: `poles.test.js` 10 (the zone test fails with `FLOOR_EDGE=off`, three fail with `POLE_CLEAN=off`, the see-through test fails
  without the guard, the unlike-sides test fails if a pole is judged row by row instead of as a whole), `floor-zone.test.js` 8,
  `glass-only-prompts.test.js` 4.

### D13.3 Evidence

Offline, on seven stored photos (zone with the edge rule against without it): 0 to 17.5% smaller on six, the steel frame's few
patches 58% smaller, never larger (0 px added).
Live, WaveSpeed FLUX 3.1 on the user's photo, `floors: [2]`, "contemporary", $0.06 a render. Six renders in three rounds, **$0.36 of the
$1 cap in all** (WaveSpeed balance $10.13 to $9.77): round 1, two renders (contemporary and modern) on the first version of the code;
round 2, one per server on a later version (ncc 0.63 and 0.66); round 3, one per server on the final code, which is the evidence here
(the cleaned picture sent to the model is byte-identical on the two servers). Result of round 3: the edited floor is a clean glazed
storefront with a balustrade and brick pilasters, no pole in front of the glass; the right edge (sky, scaffold frames, neighbour wall,
tree, slab) is the photograph; ncc 0.66 (server) and 0.72 (server2) against the retry gate of 0.35. The same stored raw image
finished with the old code instead scored 0.62 to 0.63 and showed the invented block. Pictures, the prompt that was sent and the
finished renders are in `server2/experiment/evidence/`.

### D13.4 Limits (say them to the user)

Recall is partial: many lower-floor and left-scaffold poles stay, and so do ledgers, braces, ties and rope knots, clusters wider than
2.2% of the width, poles over sky or across a gap (nothing real to copy), and anything within the edge rim. A pole found only in
parts is cleaned only in those parts, so a patch or a short dash can stand in its line (seen in the live renders at a dark window).
Faint ghost bands remain where a blue prop was taken out. A pole with an edge or a gap behind most of its length stays whole. A steel frame is skipped.
Measured live on one photo. The HD "layout draft" fallback copies its surroundings from the original (not cleaned).

## Phase 14: Fewer, clearer questions; the recommendation at the end; the sign drawn by the image model (the user's request, 2026-12-10)

### D14.1 The user's request

1. After a tap on an answer, scroll to the next question and highlight it once.
2. Colour-code the questions. The "what to remove from the photo" question (parking, people…) was read as "do you want parking there or not".
3. Drop the "Purpose (villa, showroom…)" question.
4. The four ideas drawn at upload are not shown in between. They appear only at the end, with "your preference is under processing, here is our recommendation".
5. Fix the sign: it was pasted in the middle and at the wrong angle. "Or choose some other way."

### D14.2 The page (`index.html`, copied to `server2/site/index.html`; tests `test/page-questions.test.js`, `test/page-our-choice.test.js`)

- **Moving on by itself.** A tap that turns on a single-choice answer (a card, a chip, a segment, a switch) scrolls to the next question and flashes an amber outline on it for 1.5 s.
  - Questions where several answers are expected (erase, avoid, owned floors, systems, zones, looks, slots, shades, transfer, assign) stay put.
  - The last question pulses the Continue button instead.
  - Taps that turn an answer off, synthetic clicks and taps on the results screen or in the photo viewer do nothing.
  - With reduced motion the scroll is instant.
- **Colour.** Brown means "pick what you want". Red means "this goes away". Red is always paired with a ✕ and verb-first labels ("Erase parked vehicles"), so it does not rely on colour alone.
  - "Anything to erase from your photo?" is now its own titled question, in a red panel. It says it only cleans up the picture and does not change what gets built.
  - "Avoid in my designs" is red too.
  - The brief's field names are unchanged.
- **Purpose dropped** from doors 1 and 2. The building type alone is required, and the brief sends `purpose: { type, subtype: null }` (the design niche comes from the type). Door 3 (expert) keeps its subtype.
- **The ideas at the end.** No idea cards on the photo, scope, final-touches or review steps, and no "do these feel right" wording.
  - The ideas are still drawn at upload (same cost, same speed). They show on the results screen as "Our recommendation", with "Your preferences are being processed. Here is our recommendation…".
  - Each card is replaced by the visitor's own design when it is ready.
  - "Our choice" is now "Our recommendation" everywhere on the page (D11.2).

### D14.3 The sign: drawn by the image model, checked, and blended in (reverses D12.1 item 1)

Why: the compositor (D12.1) places the sign from Modal's wall fit. Where that fit is poor (corner views, D12.3) the sign is crooked or left off, and the user saw a flat label in the middle at the wrong angle. The image model draws letters in the wall's own perspective and light. D12.1 rejected it because its letters can come out garbled. Here every result is read back and checked before it is used.

How (`src/pipeline/signai.js`, `src/vision/signblend.js`, task `signBlend`, `gemini.signCheck`; switch `SIGN_MODE`, default `ai`):

1. **The design is shown first, clean.** In `ai` mode `renderFinal` sends `final_ready` with `sign: { pending: true }` and dispatches the `sign` job. The page says "Adding your sign… about half a minute". The job is in the render queue, so a minute-long call never holds a general worker.
2. **One image edit per attempt**, through the broker's Gemini lane at priority MORE, charged `GEMINI_IMAGE_USD` to the session.
   - The model sees the display copy of the design (≤1600 px).
   - The prompt gives the exact name and the place. "auto" resolves by building type: shops and hotels at the front, homes of 3+ floors on top, lower homes over the entrance, an old sign replaced.
   - It also gives the finish and lettering (the design style's defaults, D12.1 item 4) and the size.
   - Hard rules: follow the wall's perspective, do not cover or remove windows or doors, change nothing else, add no other text.
3. **The check.** A Gemini text call compares the design and the edit. It returns the text as drawn, the sign's box and slanted outline, and four yes/no answers: on the building, follows the wall, covers openings, other text. The attempt is turned down if:
   - the letters and digits (case, spaces and punctuation ignored) differ from the name;
   - the sign does not follow the wall;
   - it is off the building;
   - it covers an opening;
   - other text appeared;
   - it has no usable box.
4. **The blend.** The model's picture comes back smaller than the design and up to a pixel or two shifted. It is resized, aligned by normalised cross-correlation on a ring around the sign (refused below 0.72), and colour-matched on that ring.
   - Only the pixels that changed, inside a band around the sign's slanted outline, are taken. Everything else is the design's own pixels.
   - A picture that is reframed, unrelated or has no change is refused.
5. **Retry and fallback.** `SIGN_AI_TRIES=2`: the second attempt is told why the first was turned down. If both fail, that design keeps no sign. `SIGN_AI_FALLBACK=compose` draws the compositor's sign instead.
   - The page says why ("our check found the letters or their angle were not right…").
   - For a reason another attempt may fix (check failed, drawing failed, busy, error), the sign editor's button becomes "Try the sign again on Premium" (or "on N designs").
   - The tap raises `signage.retry` in the brief. That counter is outside the sign's hash, so only the designs without a sign are redrawn, and each takes one attempt per tap (it records the counter it answered in `sign.retry`). Other brief saves never retry, so nothing loops.
   - Not offered for `sign_limit` or `budget`.
6. **Limits and races.** `SIGN_AI_MAX_PER_SESSION=24` image calls per visit, on top of `SESSION_MAX_USD`.
   - A second job for the same design and the same sign does nothing while one runs.
   - A sign whose name or look changed while it was being drawn is dropped at the write (the hash is checked again under the session lock), and the newer job's sign is shown.
   - A job that fails outside the drawing shows the clean design with reason `error` (the job's `fail` handler), never a lasting "Adding your sign…".
   - The `sign` job runs in the render queue (512 slots with the broker, no per-session order), so the four designs' signs are drawn side by side and never hold a general worker.
7. **HD.** The model's picture and the box are stored (`finals.<v>.sign_ai`). The upscaled HD download blends the same picture again at its size: no new call, same letters.
8. **Settings.** `SIGN_MODE=compose` restores Phase 12 exactly, and `off` draws no sign. Without Gemini, `ai` acts as `compose`. `GEMINI_SIGN_MODEL` can name another model (blank = `GEMINI_IMAGE_MODEL`). `SIGN_VERSION` is 2.

### D14.4 Evidence (2026-12-10)

- **Prototype.** One edit each on 3 stored designs, with gemini-nano-banana-2.1 via Vertex: a front view (686c3b, modern, steel, front) and two corner views (0dd817 premium gold top; fe56f2 modern white top, the session that gets no sign from the compositor, D12.3).
  - All three spelled "TERUCON INDIA" exactly and followed the wall's slant.
  - Edit times: 30 s, 30 s and 64 s.
  - Outputs were 1024², 1264×843 and 944×1108 for designs of 1408², 1600×1067 and 1363×1600. That is why the blend resizes and aligns.
- **The real checker on those three edits** took 7 s, 9 s and 33 s.
  - It read the name correctly every time.
  - It turned down 0dd817 with `covers_openings` (the model had blanked windows near the sign), so that design would get a second attempt.
  - It accepted the other two. Blend: shift ≤1 px, NCC 0.89 and 0.97, 90 to 140 ms.
  - The crops look right: flat on the shop band; along the slanted parapet on the corner view.
- **Spend:** 3 image calls (≈ $0.15 at `GEMINI_IMAGE_USD`) plus 6 text checks.
- **Tests.** `test/sign-ai.test.js` (11 tests) covers:
  - the blend: outside the region unchanged byte for byte; a change inside the box but away from the letters not copied; reframed, unrelated and unchanged pictures refused;
  - the judge and the prompt;
  - the sign job with a fake model and the real store, media and blend: a misspelt first attempt retried with the reason, then blended and sent; two turned-down attempts leave the clean design; the allowance stops the second call; compose / no Gemini never asks the model;
  - "Try the sign again": one new attempt per tap and none without; a name changed mid-drawing (the newer sign wins); the failure handler.
  - The page (`test/page-questions.test.js`): the "Adding your sign…" line, the new reasons, and when the button offers another attempt.
  - `e2e-providers` pins `SIGN_MODE=compose` for its compositor test.

### D14.5 Limits (say them to the user)

- **Not run end to end live.** The page → job → Gemini → blend path ran only with a fake model. The real model and checker ran on stored designs by script.
- **Time.** Each sign arrives about 30 to 60 s after its design, up to about 2 minutes when a retry is needed. Each sign change on the results page takes the same.
- **Cost.**
  - One to two image calls per design: about $0.20 to $0.40 for the four designs, and the same again for each sign change.
  - This counts toward `SESSION_MAX_USD` ($3). A visitor who changes the sign many times can use up the allowance that HD downloads also need.
  - `SIGN_AI_MAX_PER_SESSION` caps it at 24 calls (≈ $1.20).
- **Untested live:** a second line, Devanagari names, a brand colour, "replace the old sign", and very long names.
- **A design can end with no sign** when both attempts are turned down. The page says so and offers "Try the sign again". `SIGN_AI_FALLBACK=compose` trades that for the compositor's sign.
- **Sessions already in progress get the new sign, at a cost.** `SIGN_VERSION` went from 1 to 2, so every stored sign is out of date. The next brief save of a live session queues the image model's redraw: about $0.20 to $0.40 for that session.
- **One server process.** The guard against a duplicate sign job for the same design and sign is in the process's memory. That is safe with one instance (`TERUCON_API_MAX_CONTAINERS=1` today). With more instances, two could draw the same sign at once (paid twice, and the last one written wins).
- **A server restart during a sign leaves it "pending".** Nothing re-queues it. The page keeps saying "Adding your sign…" for that design until the brief is saved again (any change, such as a sign update, queues it).
