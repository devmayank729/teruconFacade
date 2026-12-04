# v3 baseline (Phase 0)

Measured 4 December 2026 on `v3/perf-design` (code of `main` at `466ecb9`, plus the read-only BFL counters). Machine: Apple M5, 10 cores, 16 GB, Node v26.13.1.

## 1. Unit tests (before any change)

`cd server && npm test` on `466ecb9`:

| Tests | Passed | Failed | Skipped | Time |
|---|---|---|---|---|
| 102 | 101 | 0 | 1 (the MongoDB test, needs `TEST_MONGO_URI`) | 189 s (README says about 130 s) |

After the Phase 0 changes the result is in section 6.

## 2. Production generation log

**No production data in this baseline.** I was not given read access to production. The script is ready and never writes to the database (it never calls `store.init()`, which builds indexes and can change TTL indexes). To fill this section, run it yourself:

```text
! node server/scripts/genlog-report.mjs --env-file <your env file> --since 30d
```

or, from an export of the `generations` collection: `node server/scripts/genlog-report.mjs --from-json generations.json --since 30d`. Add `--json` for a machine-readable copy. Paste or save the output in `docs/v3/` and replace this section. Do not put a connection string in chat.

What it will show that the lab cannot: the real `wait_s`, `run_s` and `total_s` per kind, seconds per model, and how often `bfl_busy`, `geometry_drift`, `lettering` and `gemini_empty` really happen. The lab numbers below depend on the render times I assumed (section 5).

## 3. Load test against fake providers

`server/scripts/loadtest.mjs`, all runs at `TIME_SCALE=1` (baseline-grade; no smoke-scale runs are used below), 2 vision threads, one process, fixture `facade4_14m.jpg`. Sessions start spread evenly over 5 s, answer the brief with no think time, ask for "More ideas" once, and wait for 4 ideas, 4 more ideas and 4 finals. Fake render times: 12 +/- 4 s (idea), 25 +/- 8 s (final), Klein 4 +/- 1 s. BFL account limit 24 active tasks, shared by all endpoints. Raw data: `docs/v3/load-2026-12-04-*.json`.

Times are seconds. "First idea" and "four ideas" count from the upload. "Four finals" counts from the start of the finals. Each cell is p50 / p90.

| Sessions | Complete | First idea | Four ideas | Four finals | Whole session | BFL submissions | 429 share | BFL accept time avg / max | Gave up (`bfl_busy`) | Ideas on Klein | Final retries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1/1 | 8.7 / 8.7 | 16.2 / 16.2 | 35.2 / 35.2 | 66.3 / 66.3 | 12 | 0.0% | 0 / 0 | 0 | 0 | 0 |
| 5 | 5/5 | 10.2 / 10.2 | 14.7 / 16.2 | 35.5 / 51.3 | 66.4 / 85.8 | 103 | 41.7% | 2.8 / 24.1 | 0 | 0 | 0 |
| 10 | 10/10 | 14.3 / 22.9 | 16.2 / 26.8 | 61.5 / 72.3 | 99.6 / 112.7 | 360 | 66.7% | 10.5 / 52.8 | 0 | 0 | 0 |
| 20 | 20/20 | 20.3 / 31.9 | 33.6 / 97.6 | 111.7 / 131.9 | 159.3 / 175.4 | 962 | 75.1% | 16.9 / 87.2 | 4 | 2 | 2 |
| 1, BFL render times x2.5 | 1/1 | 20.8 / 20.8 | 40.3 / 40.3 | 66.9 / 66.9 | 98.0 / 98.0 | 12 | 0.0% | 0 / 0 | 0 | 0 | 0 |
| 10, BFL render times x2.5 | 10/10 | 29.7 / 60.4 | 40.3 / 156.5 | 160.3 / 215.8 | 200.4 / 251.2 | 689 | 82.6% | 21.5 / 88.8 | 16 | 11 | 5 |

"429 share" = BFL answers of 429 divided by submissions, from the fake's own count; the app's counters agree in every run. "Gave up" = calls that ended as `bfl_busy` after the 90 s busy budget. "Ideas on Klein" = ideas delivered by `/v1/flux-3-image-klein` because the full model gave up, so they look different from the others.

### What this shows

1. **The rate-limit storm is reproduced.** With 5 sessions 42% of submissions are answered 429; with 10 sessions 67% (target after Phase 1: at most 1%). Each 429 is a wasted round trip and a sleep of about 1.3 s or more, so a task waits on average 10.5 s (up to 53 s) just to be accepted.
2. **At 10 sessions nothing fails yet in the lab; it only waits.** Everything finishes, with 0 `bfl_busy`. Compared with one user, the first idea is 5.6 s slower at p50 and 14 s slower at p90, the four finals take 26 s longer at p50, and the whole session takes about 33 s longer.
3. **Failures start at 20 sessions**, or at 10 sessions when BFL renders are slower (last row: 16 calls gave up, 11 of 80 ideas came out on Klein, 5 finals needed a retry). The plan says real renders hold a slot for 30-100 s (`docs/architecture.md`, section 5), so the slow-BFL row may be closer to production than the 12 s / 25 s row. Production genlog data would settle it.
4. **So the Phase 1 gate "0 `bfl_busy` at 10 sessions" is already met by today's code in the fast-BFL lab, and so is the first-idea target.** Against the single-user time (8.7 s), the first idea at 10 sessions is 14.2 s slower at p90; the allowance in section 1 of the plan (one render time + 10 s, about 22 s here) is not exceeded. What today's code fails at 10 sessions is the 429 share (67% against 1%) and the waits (four finals +26 s at p50). In the x2.5 setting the single-user first idea is 20.8 s, and the 10-session p90 is 39.6 s slower (allowance about 40 s: at the edge), with 16 `bfl_busy` and 11 ideas on Klein. **Decision for you:** whether the Phase 1 gate is run at the standard setting only, or also at `--bfl-latency-scale 2.5` (recommended: it is the setting where today's code visibly fails, so passing it proves more).
5. **The render queue saturates.** At 10 sessions the 64-slot render pool is full and 10 more jobs wait; at 20 sessions 61 wait, and the p90 queue wait before a job even starts is 47 s (ideas) and 45 s (finals). That is the first-in-first-out queue with no priorities that section 2 of the plan describes.

## 4. Counters on the app side

`/health?deep=1` (admin) now returns `bfl_stats`: submissions, 429s, 5xx, `busy_giveups`, and accept / queued / render / download seconds. In the lab, "queued at BFL" averages 1.1 s and render 15.4 s (37.7 s in the slow run), matching the fake. On the first production day, check `unsplit_s.n` against `queued_s.n`: if BFL does not report a started state or `progress` before `Ready`, the time lands in `unsplit_s` and the queued / render split is not available (see `decisions.md`, D0.2).

## 5. Caveats

- **The fake render times are assumptions** (plan task 5 defaults), not measurements. They decide whether and where failures start. Section 2 is the way to replace them.
- **The photo-read time (29-51 s) is mostly the simulated Modal cold start (25 s, a placeholder).** Every session in a burst starts its own container, as `target_inputs=1` does on the real endpoint (10 containers for 10 reads, 10 for 20). Use it for comparing runs, not as a measurement of production. The first idea does not wait for the photo read.
- **The vision steps run for real on this laptop** (alignment, blending, floor reading, 2 worker threads). Their seconds will differ on the production machine. Compare runs on this machine only.
- **The harness is not the bottleneck:** event-loop delay p99 is 11-12 ms in every run (the worst single stall was 146 ms at 20 sessions and 98 ms in the slow run).
- **Klein sharing the 24-task pool, the `Retry-After` header, and the `Pending` / `Processing` / `progress` states are not in BFL's docs** (checked 2026-12-04); the fake assumes them (`decisions.md`, D0.2). The 429 retry delay in the client is `max(Retry-After, own back-off)` with a first back-off of 1.5 s, so the header does not change these numbers.
- One seed (`seed=1`) and one run per row. Run-to-run noise is not measured; differences of a few seconds between rows should not be read as signal.

## 6. After the Phase 0 changes

`cd server && npm test`: **117 tests, 116 passed, 0 failed, 1 skipped** (the same MongoDB test), about 210 s. The 15 new tests cover the counters (`bfl-stats.test.js`), the fakes (`fake-providers.test.js`) and the report (`genlog-report.test.js`).

The only changes in `server/src/` are the BFL counters (`providers/bfl.js`, +66 lines) and the one line in `app.js` that shows them in `/health?deep=1`.
