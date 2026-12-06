# Morning report B: `v3/phase4`, 2026-12-05

## In short

- Your three fixes are done, tested and committed. Nothing is pushed or merged into `main`, no branch is deleted, `server/.env` is not committed.
- **The art director cannot work with its 4 s limit.** Real Gemini took 8 to 15 s when it answered. All 10 test questions would have fallen back.
- **Don't run the paid review yet.** It uses the same 4 s limit, and it has 8 photos where it needs 10.
- No BFL or other image-model call. The only paid calls were the Gemini smoke test: $0.08 for answered requests, about $0.13 at worst if the 5 unanswered ones are billed too (an estimate; your Vertex billing has the real figure).

## What I did

| Commit | What |
|---|---|
| `76d3395` | Merged `v3/perf-design`. Conflicts in `decisions.md` and `compare.mjs`. |
| `6b2c93e` | a. No glazing answer means the building type's usual glazing. |
| `75fe6b3` | b. Glass-only: the draft, estimate and product list hold only what is rendered. |
| `85e9ad7` | The page no longer shows or promises "keep the windows" before the customer answers. |
| `7e1e87b` | c. The art director's picks are sticky. |
| `f42e76e` | Smoke test script and its numbers. |

`v3/perf-design` got one more commit (`4358546`, idea check limit of 30 s) a few minutes after my merge. **It is not in this branch.** It belongs to the Phase 5 run, so I left it.

Each fix has tests. All four Phase 4 settings still default to off. **The page changes are not behind a setting**: the page now sends no windows answer until one is given, which the server treats as "keep" when the settings are off. I did not open the page in a browser; I only checked that its script parses.

## Test results

| After | Tests | Passed | Failed | Skipped |
|---|---|---|---|---|
| Merge | 234 | 233 | 0 | 1 |
| a | 237 | 236 | 0 | 1 |
| b | 242 | 241 | 0 | 1 |
| c (and the page fix) | 245 | 244 | 0 | 1 |
| Final code (`f42e76e`) | 245 | 244 | 0 | 1 |

The skipped one needs a real MongoDB. The first full run of c failed 6 tests: a mistake in my refactor changed designs even with the settings off. I fixed it before committing.

## c. Re-render counts, before and after

Designs rendered again / art-director calls, fake providers, 5 sessions, one save after each step:

| Step | Today's code (director off) | Director on, before | Director on, after |
|---|---|---|---|
| 1st like | 3 to 4 / 0 | 4 / 1 | **0 / 0** |
| 2nd like | 0 / 0 | 0 / 1 | **0 / 0** |
| 3rd like | 2 / 0 | 3 / 1 | **0 / 0** |
| "not this" on a product held by one design | 2 to 3 / 0 | 3 / 1 | **1 / 1** |

## Director smoke test (real Gemini, no image renders)

8 bench photos (read only), 10 questions, 14 requests, `gemini-3.8-flash` on Vertex `global`, from this laptop.

| Measure | Value |
|---|---|
| Per question, retries included: p50 / p90 / max | 14.0 s / 45.5 s / 96.0 s (the last never answered) |
| Per request that answered: fastest / median / slowest | 7.7 s / 13.2 s / 14.9 s |
| Requests with no response after 30 s | 5 of 14 |
| Falls back at 4 s (today) | 10 of 10 |
| Falls back at 10 s / 15 s / 20 s | 9 / 3 / 3 of 10 |
| Answers that failed our checks | 0 of 9 |
| Share of output tokens spent thinking | 87% |
| Cost | $0.08 for answered requests. Hung ones report no usage: billed like answered ones they would add about $0.05 (estimate). The script's spend stop, priced 2.2 times higher, counted $0.18 |

**Is 4 s enough? No.** **Proposed timeout: 20 s.** I did not change it. The designs would start that much later, and it is too slow for first ideas (`ART_DIRECTOR_REEL`) or "More ideas".

My suggestion before settling on 20 s: let me set this one call to thinking level "low" (the lowest the model allows; the default is "medium") and measure again, ideally from the server's region.

Also seen:
- After the director gives up, the provider code keeps retrying: at 4 s, one question sends 3 requests over 18 s. Not changed.
- For the Modern design, Gemini took the solver's own first candidate in all 9 answers.
- The script reads photos without Gemini, so its question lacked the "existing materials" line that production adds.

## Phase 4 review: dry run only

`node scripts/compare.mjs --review --max-usd 10` with the bench photos. Nothing was called.

Photos (8): `ennelise-building-927100_1920.jpg`, `image.png`, `image1.png`, `image2.png`, `manueltapi-building-1771484_1920.jpg`, `pexels-elmir-jafarov-375483362-27635248.jpg`, `pexels-hamidoffstudio-18503230.jpg`, `pexels-shox-34360408.jpg`

- 4 designs, today (A) and Phase 4 (B): **64 renders, about $6.40** before retries. Cap $10.
- Not counted in that: 16 art-director calls and the photo reads.
- Pass: B suits the building better on at least 6 photos, **with 10 or more voted**. 8 photos cannot pass.
- It would run on v2 prompts today. You decided it runs on v3, after Phase 5 merges.

## Decisions I made on my own

Full list: `decisions.md` D4.2 to D4.5. The ones to check:

1. **Order.** You earlier said these fixes come after Phase 5 merges. I followed the instructions you gave for this session instead. **The Phase 5 vote and the merge to `main` have not happened.**
2. **Windows.** Only "keep them as they are" blocks new glass (the page has no "no glass" answer). It blocks even next to a glass pick, unless glass is the only pick. "New frame colour" does not block.
3. **A browser draft saved earlier** with "keep" chosen now counts as unanswered.
4. **Sticky picks only with the director on.** With it off, a like re-renders as it does today.
5. **What makes a pick invalid:** a product or design move no longer allowed; "not this" on one of its wall products; or "Use this design". Any other changed answer asks about all four again, as before.
6. **"Use this design" asks nobody**: the customer already chose.
7. **The page changed without a setting** (the plan asks for one for behaviour changes). Without it the glazing rule would never apply, since every visitor sent "keep". `85e9ad7` makes nothing show as chosen until the customer picks; `git revert 85e9ad7` undoes that part alone, but the page would then promise unchanged windows to customers who may get new glass.
8. **One blocked command.** After the merge I tried the Phase 5 comparison dry run as an extra check you had not asked for. Auto mode refused it. I did not retry or work around it.

## What I need from you

1. **Director limit.** May I try thinking level "low" and measure again (well under $0.50)? Or set `ART_DIRECTOR_TIMEOUT_S=20`?
2. **Before any paid review:** settle 1. At 4 s the director's side of the review is the plain solver. Setting the limit for that one run also works: put `ART_DIRECTOR_TIMEOUT_S=20` in front of the command.
3. **Photos.** Add at least 2 to `bench/photos` (more as spares, since a photo can be rejected), or tell me a lower pass mark. I did not change the gate.
4. **Phase 5 vote**, then the merge to `main`, then `main` into this branch.
5. **"No glass" option?** The windows question only appears after glass is picked, so other customers cannot refuse the usual glazing.
6. **Sticky picks with the director off too?** It would cut today's re-renders to none for a like, but changes default behaviour.
7. **Leftovers for glass-only customers:** first-idea labels and swatches still name wall products, and "Minimal glass" draws nothing. Fix?
8. **Retries after the director gives up:** fix?
