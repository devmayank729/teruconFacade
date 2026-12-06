# Phase 2.1, 3 and 2.4 notes

- The catalogue and up to `SWATCH_CACHE_SIZE` normalized 1024-pixel JPEG references (64 by default) are warmed at startup, after admin writes, and on a five-minute refresh. Original source bytes are not retained. A cache miss reads the image from storage once, normalizes it and adds it to the LRU; an evicted reference can therefore cause a later storage read. A failed refresh preserves the last catalogue; a failed initial read caches the default.
- Uploads produce a 1024-pixel, quality-90 JPEG with image dimensions; optional product metadata passes through the catalogue API. The admin overview lists products missing swatches and warns about names containing their product ID or digits. There is no product form in the admin panel.
- Photo-based reel and final renders select base, ground, accent and glass references in order, deduplicate products, and cap them at `MAX_SWATCH_REFS` (at most nine, leaving room for the building image). Rows identify the image number. Missing swatches are logged.
- `FINAL_GEMINI_AFTER_CHECK_FAIL=0` prevents a check failure from selecting Gemini; `=1` retains the former retry ladder. `REEL_KLEIN_FALLBACK` controls the Klein fallback after a provider failure.
- No paid calls were made. The real-image quality gate was not attempted.

## Verification and scope

The fake-provider HTTP gate verifies reference count, order and image numbers on reel and final requests. The HTTP upload test verifies normalization, stored dimensions and the warmed reference. Product names, `design.js` and the no-swatch v2 prompt snapshot remain unchanged. Tests check the seeded catalogue's IDs across prompt variants; the admin warning is advisory, so an administrator can still introduce a code through an arbitrary name, or a visitor through free text. The real-image quality gate has not been attempted; no paid calls were made.

On 2026-12-06 the fake-provider reference gate and the HTTP upload test passed on loopback. One full `npm test` run completed with 244 tests: 243 passed, none failed and one live MongoDB test skipped. The suite used a clean environment and a temporary loopback-only connection guard.
