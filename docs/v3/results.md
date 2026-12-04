# v3 results

## Phase 1: the render broker. Gate: **not passed** (one line)

Measured 2026-12-04 with `server/scripts/loadtest.mjs --broker 1` at `TIME_SCALE=1` against the fake providers (no paid calls), judged by `server/scripts/gate-phase1.mjs`. `BROKER` is still **off by default**.

**Every line passes except one: with 20 sessions arriving in 5 s and BFL renders ×2.5, first-idea p90 is 67.2 s; the line is 60.8 s.**

The fake's latencies are placeholders until the production numbers are in (`baseline.md`), and BFL's limit behaviour is assumed until BFL replies (`decisions.md` D0.2).

### The gate, `BFL_P0_RESERVE=0` (the default)

All times in seconds, p50 / p90. "Line" is the 1-session first idea at the same setting + one render time + 10 s.

| BFL times | Sessions | Complete | 429s / submissions | `bfl_busy` | Ideas on Klein/Gemini | Priority violations | First idea | Line | Result |
|---|---|---|---|---|---|---|---|---|---|
| ×2.5 (main) | 1 | 1 | 0 / 12 | 0 | 0 | 0 | 20.8 / 20.8 | | reference |
| ×2.5 | 10 | 10 | 0 / 120 | 0 | 0 | 0 | 29.7 / 46.3 | 60.8 | pass |
| ×2.5 | 20 | 20 | 0 / 240 | 0 | 0 | 0 | 51.1 / **67.2** | 60.8 | **FAIL** |
| ×1 | 1 | 1 | 0 / 12 | 0 | 0 | 0 | 8.7 / 8.7 | | reference |
| ×1 | 10 | 10 | 0 / 120 | 0 | 0 | 0 | 13.2 / 21.6 | 30.7 | pass |
| ×1 | 20 | 20 | 0 / 240 | 0 | 0 | 0 | 20.2 / 23.6 | 30.7 | pass |

429s per session: 0 in every session of every run (recorded per session in each JSON file). No lane time-out and no budget stop in any run.

**The 429 lines passed without being tested.** The broker holds BFL to 22 calls and the fake only answers 429 above 24, so no gate run ever saw one. What happens on a 429 (requeue, lower the limit, no failed idea) is shown only by `test/broker-e2e.test.js` (fake limit 3, broker 6). This matters while BFL's real limit is unconfirmed.

The ×1 reference was rerun at `1d9b15e`; the other five files were made at `ee7ae1f`. No `server/src` file changed between them. Tests: `npm test` 165 passed, 0 failed, 1 skipped (needs a real MongoDB), 166 in all.

Files: `load-2026-12-04-p1-{std,slow}-{1,10,20}.json`. Re-judge with `node scripts/gate-phase1.mjs --date 2026-12-04` (from `server/`; exit code 1).

### Today's code against the broker, same lab

Today's code is the Phase 0 baseline (`baseline.md`).

| Setting | | 429s / submissions | `bfl_busy` | Final retries | First idea | Four designs | Four "More ideas" | Whole session |
|---|---|---|---|---|---|---|---|---|
| ×1, 10 sessions | today | 240 / 360 | 0 | 0 | 14.3 / 22.9 | 61.5 / 72.3 | 46.3 / 65.9 | 99.6 / 112.7 |
| | broker | 0 / 120 | 0 | 0 | 13.2 / 21.6 | 61.6 / 66.6 | 63.8 / 68.2 | 102.3 / 105.9 |
| ×1, 20 sessions | today | 722 / 962 | 4 | 2 | 20.3 / 31.9 | 111.7 / 131.9 | 69.4 / 108.7 | 159.3 / 175.4 |
| | broker | 0 / 240 | 0 | 0 | 20.2 / 23.6 | 93.4 / 104.1 | 136.7 / 139.0 | 179.3 / 185.7 |
| ×2.5, 10 sessions | today (11 of 80 ideas on Klein) | 569 / 689 | 16 | 5 | 29.7 / 60.4 | 160.3 / 215.8 | 107.2 / 145.4 | 200.4 / 251.2 |
| | broker | 0 / 120 | 0 | 0 | 29.7 / 46.3 | 138.0 / 164.7 | 165.2 / 184.5 | 223.1 / 231.1 |

**What gets worse: "More ideas".** It is priority 3, behind the designs (priority 2), so under load it now takes longer than today: p50 69 → 137 s at 20 sessions ×1. The typical (p50) whole session is also longer in two of the three rows. The order is the plan's; if "More ideas" should compete with designs, that is a one-line change to the priority table.

At 20 sessions ×2.5 there is no baseline run. With the broker everything finishes in 443 / 456 s: 240 renders of about 40 s through 22 slots is about 7 minutes of work, which only a higher BFL limit shortens.

### The reserve that was planned as the tuning lever: it passes, and costs too much

`BFL_P0_RESERVE=R` keeps R of the 22 slots for first ideas **all the time**. One real run at R=12, 20 sessions ×2.5:

| p50 / p90, s | R=0 | R=12 |
|---|---|---|
| First idea | 51.1 / 67.2 | 34.2 / **58.4** (passes the 60.8 line by 2.4 s) |
| Four ideas | 99.0 / 125.5 | 149.7 / 211.5 |
| Four designs | 299.7 / 332.5 | 616.8 / 674.7 |
| Four "More ideas" | 344.7 / 378.1 | 732 / 778 (from the server log, see below) |

Designs and "More ideas" take about twice as long, because everything but first ideas is held to 10 slots even when no new visitor is arriving.

The R=12 file (`load-2026-12-04-p1r12-slow-20.json`) reports 10 of 20 sessions complete and wrong "more4" and "session" figures. That was a bug in the load test, not in the app: the server closes an event stream after 900 s and expects the browser to reconnect, and the harness did not. The server log shows all 240 renders finished (last one about 955 s after the first started). The "More ideas" times above are the server's own "ready in" seconds; for the 10 sessions the harness did record, they match to 0.1 s. First idea, four ideas and four designs were all recorded before 900 s. The harness now reconnects (checked by forcing a 4 s stream lifetime: 0 of 2 sessions complete before the fix, 2 of 2 after). An event replayed after a reconnect is timed when it is read again, up to 3 s late; that only touches runs longer than 900 s. R=12 was not rerun.

R=8, 10, 14 and 16 were not run for real; the simulation is in `decisions.md` D1.3.

### Proposed instead (simulated only, **not built**): hold the reserve only while new visitors are arriving

Hold R slots for N seconds after the latest new session's first idea, then release them. The proposal is **R=16 for 5 s**. Both tables are a virtual-clock simulation on the real broker at BFL ×2.5; reproduce with `LOG_LEVEL=ERROR node docs/v3/sim-window-reserve.mjs`.

The burst (20 sessions, round-1 ideas only, 30 seeds):

| Variant | Arrive over 5 s: first-idea p90 (draws over 60.8) | Median idea of round 1 | Arrive over 20 s: p90 (draws over) |
|---|---|---|---|
| No reserve | 61.5 (19 / 30) | 66.3 | 53.1 (0) |
| Static R=12 | 54.2 (1 / 30) | 99.8 | 43.5 (0) |
| Static R=16 | 44.9 (0 / 30) | 140.0 | 38.9 (0) |
| R=14 for 10 s | 52.7 (0 / 30) | 67.3 | 40.9 (0) |
| **R=16 for 5 s** | **44.9 (0 / 30)** | **67.8** | 38.9 (0) |

Steady visitors (40 sessions with designs and "More ideas", 10 seeds; times in seconds). One visitor is about 490 slot-seconds of work, so 22 slots keep up with one every 22 s or so; "every 15 s" is overload.

| New visitor every | Variant | First idea p90 | Four designs p50 / p90 |
|---|---|---|---|
| 15 s | No reserve | 40.8 | 160.6 / 217.4 |
| | Static R=12 | 39.1 | 794.8 / 924.7 |
| | **R=16 for 5 s** | 40.6 | 168.4 / 226.9 |
| | R=16 for 10 s | 40.9 | 211.7 / 276.5 |
| 25 s | No reserve | 39.5 | 76.4 / 82.0 |
| | Static R=12 | 39.4 | 548.6 / 640.8 |
| | **R=16 for 5 s** | 39.5 | 76.6 / 82.2 |
| 40 s | No reserve | 39.4 | 76.6 / 81.6 |
| | Static R=12 | 38.7 | 103.5 / 115.9 |
| | **R=16 for 5 s** | 39.7 | 76.6 / 81.6 |

Three things follow.

- With visitors arriving steadily, first ideas are inside the line with no reserve at all. The miss comes from many uploads within a few seconds: 20 over 20 s already pass.
- A static reserve is much worse in steady traffic than the single burst run suggested: at one visitor every 25 s, R=12 makes designs about 7 times slower.
- A 5 s window gets the burst benefit of static R=16 and leaves steady traffic almost unchanged. If visitors kept arriving less than 5 s apart for a long stretch, the window would stay on and behave like the static reserve for that stretch.

Limits of the simulation: no app overhead and no photo-read variation. The real 20-session ×2.5 runs came out about 4 to 6 s above it (at ×1 it matched), which is why the proposal is R=16 and not R=14. It needs the real gate before it is believed.

### What went wrong on the way

1. **The per-session cap was a wall.** With 18 of 22 slots idle, a session's designs waited 8-12 s behind its own "More ideas". Found by the first 1-session run, fixed in `ee7ae1f` (D1.2 item 12); that run was discarded.
2. **The laptop slept during a run** (lid closed; `caffeinate -i` does not prevent that). The gate accepted a 135 s first idea as the ×1 reference, so the ×1 lines "passed" against 157 s. The gate now rejects any run with an event-loop stall above 1 s (`1d9b15e`). The bad file is `load-2026-12-04-p1-std-1-slept.json`; the reference was rerun.
3. **The load test lost events after 900 s** (above).

### Open points

- **Queue notices are chatty under load.** `render_queue` events are stored (a database write each): about 100 per session in the 20-session ×2.5 run, 155 at R=12. Emitting only when the shown time changes, with coarser rounding, would cut this a lot. Not done.
- BFL's reply (limit, Klein pool, `Retry-After`, poll states) and the production latency numbers are still pending.
