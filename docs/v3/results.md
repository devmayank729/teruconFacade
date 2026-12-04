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
