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
