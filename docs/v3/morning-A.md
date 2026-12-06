# Overnight run, 2026-12-05: tasks A to D

## Read first: I exposed your Gemini service-account private key

About 07:05 IST, while looking into the sign-in failure below, a script of mine treated `GOOGLE_APPLICATION_CREDENTIALS` in `server/.env` as a file path. It holds the key's JSON itself, so Node's "name too long" error printed all of it, private key included. This broke your rule never to print secret values. The mistake is mine.

- **Where it went:** into this session's transcript on your Mac (`ls ~/.claude/projects/*/1402d935-*.jsonl`), to the model service as part of the conversation, and probably into terminal scrollback. I searched `~/.claude`, the temp folders and the repo (leaving out `.env` files and `node_modules`) and found no other copy. I did not edit or delete the transcript.
- **Not in git:** `server/.env` was never committed and is ignored. No private key is in any commit on the branches here.

**Separate, and earlier: Google refuses this account.** Calls have failed since 06:56 IST, and Google answers "account not found" when asked for a new token (still so at 07:03). So the exposed key cannot sign in at present. I don't know why the account is gone. My requests with it were model calls, a model list and token requests; none of these changes an account.

What to do:

1. Treat the key (its id ends `7c55`) as exposed. Don't restore or re-enable the account and carry on with that key: delete the key and make a new one, or make a new account.
2. If you did not delete or disable the account yourself, check the Google Cloud admin activity log around 06:56 IST.
3. If the live server uses the same key, its Gemini calls are failing (photo reading, checks, Gemini renders). It needs the new key.
4. Put the new key in `server/.env`. Delete the transcript file if you want the old key's text off this Mac.

## Status

| Task | State |
|---|---|
| A. Watermark hotfix | Done, not pushed |
| B. Paid comparison run | Done, waiting for your vote |
| C. Check speed | Partial: stopped when sign-in failed |
| D. This report | Done |

Nothing was pushed or merged into `main`, and no branch was deleted. `v3/phase4` and `review/phase1` were not touched. No flags were added or turned on. Phase 5 is waiting for your vote.

## What you need to do

1. **The key and the account** (above). Gemini must work before the Phase 5 defaults reach the live server: `npm test` uses fakes and passes without it, but a server with a dead account gets no answer from any check. The Phase 4 director smoke test needs it too.
2. **Vote** (section B), then tell me. Voting does not use Gemini. If it passes, I make the Phase 5 defaults and merge into `main`, without pushing.
3. **Push the hotfix** and open its pull request (section A).
4. **Answer:** keep the idea check limit at 30 s for the flip? It is `CHECK_LIMIT_S` in `server/src/pipeline/reel.js`, 15 before.
5. **Later:** after Phase 5, your order has me merge `main` into `v3/phase4`. Other agents work there now, so tell me when that is safe.

## A. Watermark hotfix on its own: done

Branch `hotfix/idea-watermark`, from `origin/main` (`466ecb9`):

| Commit | Change |
|---|---|
| `bd486ec` | Cherry-pick of `38eb113`: the phrase out of `server/src/prompts.js` |
| `339daf0` | The same phrase out of `backend/terucon_backend.py` (line 3514) |

- `npm test` on that branch: 101 passed, 0 failed, 1 skipped (needs a real MongoDB), 102 in all.
- `backend/` has no tests of its own. The file parses; it was not run.
- No live render was made with the hotfix. The evidence is the watermark test: refused 2 of 2 with the phrase, drawn 2 of 2 without it (v2 prompt).
- Left alone: "No text, letters, logos, signage, people or watermarks" in the text-only idea prompt (used when there is no photo to edit). You did not ask for it and it was not tested.
- A trial merge with local `main` and with `v3/perf-design` is clean. Local `main` is 17 commits ahead of `origin/main` (Phase 0 and 1 work and the watermark fix), so once the pull request is merged, merge `origin/main` into `main` before pushing anything else.

From the repo folder (merging and deploying are yours):

```bash
git push -u origin hotfix/idea-watermark
```

```bash
gh pr create --base main --head hotfix/idea-watermark \
  --title "First ideas: stop asking BFL to remove watermarks and logos" \
  --body 'With the phrase "and any watermark, caption or logo overlaid on the photo" in the idea prompt, BFL refused a test photo 2 of 2 times ("Protected Content"). Without it, it drew 2 of 2.

Changes one line in server/src/prompts.js and the same line in backend/terucon_backend.py. npm test: 101 passed, 1 skipped.

🤖 Generated with [Claude Code](https://claude.com/claude-code)'
```

## B. Paid comparison run: done, waiting for your vote

Run folder `bench-out/compare-2026-12-04T23-37-52` (named in UTC; it ran from 05:07 to about 06:30 IST). `npm test` on `v3/perf-design` before it: 202 passed, 1 skipped, 203 in all.

**16 design pairs and 16 idea pairs to vote on**, 14 needed of each. No pair was left out, and no idea left v3 with nothing to show.

| | Designs | Ideas |
|---|---|---|
| Tries turned down | 1 on v2, 1 on v3 | none |
| Checks answered; p50 / p90 / longest | 17; 9.2 / 29.4 / 30.9 s | 16; 9.1 / 20.5 / 25.0 s |
| Checks over 15 s | 4 | 3 |
| No answer within the limit (60 s designs, 30 s ideas) | none | 1 |

- Check times include waiting for a Gemini slot. The one unanswered idea check made that pair be drawn again; the second try was checked. The call given up on ended after 96 s with no answer. At the old 15 s limit, 4 of the 17 idea checks would have gone unanswered; at 30 s, 1 did.
- BFL refused nothing, including all four idea renders on photo 1 (your stop condition). Every picture came from `flux-3-image`, so no pair mixes two models. No 429s, no sign-in errors, no layout drafts. The Mac did not sleep.
- Voting page checked with read-only requests: the page, the list (32 to do), every image; `key.json` is not served. **Nothing was voted.**

Vote (open http://127.0.0.1:8765; a second voter adds `--voter designer`):

```bash
cd server && node scripts/compare.mjs --vote ../bench-out/compare-2026-12-04T23-37-52
```

Votes are saved to `docs/v3/compare-2026-12-04-votes.json`. **Before voting, don't open** `key.json`, `results.json` or `run.log` in the run folder, or anything in `bench-out/check-speed-*`: they can give away which side is which.

Pass: v3 wins or ties on at least 80% of voted pairs, designs and ideas apart, at least 14 voted each, and no v3 picture ticked for invented floors or openings.

## C. Check speed: partial

Today's check against a faster model and lower thinking, on saved pictures from both runs (both sides of each pair and turned-down tries), without reading which side is which. Same question and answer format for all. No default changed.

The plan was 70 pictures. Sign-in failed from the 48th and the script reached its money limit at the 59th. **47 pictures were answered by all four settings** (26 design, 21 idea); the table is on those 47 only.

| Setting | p50 | p90 | Longest | Same verdict as today | Turned down | Flagged a neighbour or background change | Per call |
|---|---|---|---|---|---|---|---|
| Today: `gemini-3.8-flash`, default thinking | 8.7 s | 17.2 s | 38.1 s | | 3 | 23 | $0.0056 |
| Today, asked a second time | 9.4 s | 17.2 s | 46.6 s | 44/47 | 2 | 18 | $0.0059 |
| `gemini-3.8-flash`, LOW thinking | 2.9 s | 5.7 s | 66.8 s | 44/47 | 0 | 16 | $0.0026 |
| `gemini-3.5-flash-lite` (MINIMAL) | 1.7 s | 2.4 s | 4.1 s | 44/47 | 0 | 0 | $0.0011 |

- **The 44/47 is misleading.** A check that always passes would score it too, because today's turned down only 3.
- **Neither faster setting turned down anything**, including the 4 pictures today's setting turned down in one run or both (only 1 in both). Nobody has looked at whether those 4 are really faulty.
- `flash-lite` never flagged a neighbour or background change either (today: 23 of 47). It appears to answer "no" to everything.
- **My view:** both are much faster, and neither is shown to catch anything. Don't switch on this evidence. A fair test needs pictures with known faults (an added floor, a moved window, added lettering).
- These times are one call at a time with no queue, so they are lower than what a busy server would see.

## Cost

| | Spent (estimate) | Cap |
|---|---|---|
| A | none | |
| B | $5.03 for renders. Gemini checks and photo reads are not metered; probably under $1 | $8 |
| C | $0.75 from Google's token counts, at Gemini API list prices (Vertex prices not checked). The script counted failed calls too, reached $0.95 and stopped | $1 |

## Decisions I made on my own

**A**
- Branched with `--no-track`, cherry-picked with `-x`, and put the Python line in its own commit.

**B**
- Changed `CHECK_LIMIT_S` itself to 30 rather than only for this run, so the run tested what would ship. It has no effect while `REEL_CHECK` is off.
- Added a log line with each check's duration (the v2 designs' old lettering check is not logged) and named design checks per pair in the log.
- Applied your photo-1 stop rule by watching the log, not with code. Kept the Mac awake with `caffeinate`.

**C**
- Chose `gemini-3.5-flash-lite` (the newest text Flash-Lite this project could see) as the faster model and LOW as the lower thinking setting.
- Asked today's setting twice, to see how often it disagrees with itself.
- Did not look for another credential once sign-in failed.

**Around the failure**
- Asked Google's token endpoint for its error text, and sent you one terminal notification about the account.
- After the exposure: searched git history without reading any secret, listed which files hold a copy, and saved a note so a later session does not repeat the mistake.
