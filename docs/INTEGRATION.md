# Facade Studio frontend integration guide

Nov 28, 2026 · @Board  Algo

## How to use this guide

This guide tells Claude Code how to connect the existing single-file frontend (`index.html`) to the Facade Studio backend and apply the question audit, in eight phases that each end with checks. To use it, export this doc to Markdown, save it in the repo as `docs/INTEGRATION.md`, and tell Claude Code: "Read docs/INTEGRATION.md and complete Phase 1. Stop after its checks pass."

The frontend is built so it works before the backend exists. A mock API with the same interface ships in Phase 1, and every later phase is tested against it first.

**In scope:** changes to `index.html` only, covering the question flow, the backend calls, the inspiration reel, the results screen and the quotation page.

**Out of scope:** the backend itself (see the architecture doc), replacing the 3D massing preview with the compositor draft, and rendering side or rear views.

**Ground rules for Claude Code**

1. Edit only `index.html`: the template and the `<script type="text/x-dc">` block. Do not modify `support.js`, `three.module.js`, `facade3d-v4.js` or `studio-images.json`.
2. Stay build-free. No npm packages, bundler or framework. New code goes in the `Component` class or in plain top-level helpers above it.
3. Follow the template conventions already in the file. Bindings are plain paths (`{{ b.title }}`), never expressions. Conditionals use `<sc-if value="…">`, loops `<sc-for list="…" as="…">`, element refs `ref="{{ … }}"`. All logic lives in JavaScript: `renderVals()` and the block builders.
4. A new question type needs three edits: its flag in `KINDS`, a template branch `<sc-if value="{{ b.isX }}">` inside the blocks loop, and a builder returning `B({ key, isX: true, … })`.
5. Never put API keys, model names or prompts in the frontend. The frontend sends answers and catalogue IDs; the backend owns models, prompts and products.
6. Every network call is asynchronous and failure-tolerant: on error, show a toast and keep the flow moving. No screen may dead-end because a request failed.
7. Keep every `localStorage` access inside `try/catch`, as the file already does. Change the storage key from `terucon.facade.v3` to `terucon.facade.v4`, because the state shape changes.
8. Work one phase at a time. Pass that phase's checks, commit, then start the next.
9. Keep mock mode working after every phase.
10. Match the existing look: ink `#291C0E`, secondary `#6E473B`, amber `#F5B357`, background `#E1D4C2`, the Switzer and Zodiak fonts, rounded pills, and touch targets of at least 44 px.

## Map of the existing index.html

Almost every change lands in a handful of functions inside `class Component`; the template needs four new pieces. Function names below are as they appear in the file today.

| Area | In index.html | What changes | Phase |
| --- | --- | --- | --- |
| Config | `data-props` on the script tag (`showIds`, `promptHelpers`, `units`) | Keep. Add a `<meta name="terucon-api-base">` in `<helmet>` for the backend URL | 1 |
| State | `fresh()` | Add session, photo-reading, reel, finals and estimate fields. Remove signage, lighting, dusk and other cut fields | 1, 3 |
| Storage | `KEY`, `saveDraft()`, resume in `renderVals()` (`I.onResume`) | New key; draft also stores `sessionId`; resume fetches a server snapshot | 1 |
| Constants | `SIGN_*`, `LIGHT2`, `LIGHT3`, `RENDER`, `AVOID1/2/3`, `REMOVE`, `FINISH`, `ZONES3`, `TRANSFER`, `SHADES`, `PALETTES` | Cut, merge or replace with catalogue data | 3, 7 |
| Steps | `DOORS`, `steps()`, `canNext()`, `next()`, `back()`, `goStep()` | New step lists with `stage` and `when`; validation; sync the brief on every step change | 4 |
| Photo | `readFile()`, `loadImg()`, `importLink()`, `useSample()`, `analyse()` | Upload to the backend; keep `analyse()` for instant hints | 2 |
| Mask | `bindMask()`, `redrawMask()`, `clearMask()`, `this.paths` | Add a box tool; export a PNG mask | 2 |
| Reference | `pickInspo()`, `refState` timer | Real upload and `reference_read` event | 5 |
| Design | `sysList()`, `colours()`, `colourFor()`, `autoAssign()` | Glazing subtype in Guided; shades from the catalogue | 3, 7 |
| Estimate | `est()`, `RATES`, `MASS`, `HEIGHT`, `SIGN_RATE`, `LIGHT_RATE`, `dims()`, `scopeFrac()` | Becomes a fallback; the server's measured estimate wins. Drop signage and lighting lines | 6 |
| 3D preview | `modelCfg()`, `syncViewer()`, `loadFx()` | Keep. Always pass `sign: null`, `lighting: 'none'`, `dusk: false` | 3 |
| Brief | `payload()` (shown under "View AI input") | Replace with `brief()` matching the API contract | 1, 4 |
| Questions | `stepBlocks(k)` and builders: `photoB`, `typeCards`, `typeChips`, `subChips`, `stepper`, `sides`, `scopeB`, `cleanupB`, `sliderB`, `dimsB`, `signB`, `gate`, `tierB`, `slotsB`, `shadesB` | Rewired per step; several builders deleted | 3, 4 |
| Generation | `generate()`, `genStages()` | Real progress from server events; the timer version stays as mock | 6 |
| Results | `renderVals()` → `res`, `est`; `VARS` | Images and estimate from the server; status placeholders; HD download | 6 |
| Review | `reviewRows()`, review guard notes | New rows; windows note becomes conditional; disclaimer checkbox | 4 |
| Quote | `quoteBlocks()` | Adds city, brand, metal base; posts to the backend | 8 |
| Template | blocks loop, `isResults`, `isGen`, live preview (`pv.isPhoto`) | New `isReel` block, outline overlay, box-tool toggle, status text | 2, 5, 6 |

## Target flow

All three doors move to the same backbone: purpose and budget first, photo second, dislikes and the inspiration reel last. Each step carries a `stage` tag, and the backend keys its jobs off stages, not step names. Steps with a `when` condition are skipped when it is false.

**Door 1 · Inspiration photo** (7 steps, 6 when there is no glass)

| # | Key | Stage | Screen content |
| --- | --- | --- | --- |
| 1 | `start1` | start | Building type, purpose subtype, investment tier |
| 2 | `photo1` | photo | Building photo, floors (pre-filled), optional width |
| 3 | `inspo1` | reference | Inspiration photo or gallery, "what caught your eye" |
| 4 | `scope1` | scope | Whole front, floors or zones, brush or box, clear away |
| 5 | `glass1` | glass | Glass look, tint, existing windows. Only `when` the reference maps to glass |
| 6 | `last1` | dislikes | Shared dislike chips, notes, inspiration reel |
| 7 | `review` | review | Brief, edit links, disclaimer |

**Door 2 · Guided** (8 steps, 7 when there is no glass)

| # | Key | Stage | Screen content |
| --- | --- | --- | --- |
| 1 | `start2` | start | Building type cards, purpose subtype, investment tier |
| 2 | `photo2` | photo | Photo, floors (pre-filled), optional width |
| 3 | `scope2` | scope | Scope, brush or box, clear away, makeover depth |
| 4 | `looks2` | look | One or two looks |
| 5 | `glass2` | glass | Glass share, glass look, tint, glazing system, glass vs wall, existing windows. Only `when` a look is glass |
| 6 | `colour2` | colour | Palette or custom shades (real shades only), pattern, entrance and crown highlights |
| 7 | `last2` | dislikes | Shared dislike chips, notes, optional reference photo, inspiration reel |
| 8 | `review` | review | Brief, edit links, disclaimer |

**Door 3 · Expert** (8 steps)

| # | Key | Stage | Screen content |
| --- | --- | --- | --- |
| 1 | `start3` | start | Category, subtype, investment tier |
| 2 | `photo3` | photo | Photo, floors (pre-filled), width, optional height |
| 3 | `scope3` | scope | Owned floors, zones, brush or box, transformation depth, clear away |
| 4 | `systems3` | look | Up to three systems with subtypes, zone assignment |
| 5 | `details3` | details | Visible specs per system, Terucon swatch, glass ratio and existing windows when glass is chosen |
| 6 | `colour3` | colour | Colour slots, real shades, RAL code, contrast, finish, pattern, highlights |
| 7 | `brief3` | dislikes | Shared dislike chips, one notes box, optional reference photo, inspiration reel |
| 8 | `review` | review | Brief, edit links, disclaimer |

**When the frontend calls the backend**

1. **Door chosen:** `POST /sessions`, then open the event stream.
2. **Any step left, forwards or backwards:** `PATCH /sessions/{id}/brief` with the full brief and that step's `stage`.
3. **Photo picked:** `POST /photo` immediately, without waiting for Continue. The photo read starts at once, and so do the first four inspiration ideas: the server plans them from the answers given so far (purpose and budget), each on a different design move, emits `reel_planned` and renders all four in parallel straight from the upload. The page shows four cards over the user's own photo right away (`reelB('photo')`, under the photo card) and each image as its `reel_ready` arrives. A replaced photo keeps only the first round of ideas and redraws them on the new photo.
4. **Reference picked:** `POST /reference` immediately.
5. **Scope left with brush or box strokes:** `POST /mask`, then the `PATCH` carries the returned `mask_id`.
6. **Entering the `review` step** (updated Nov 30, 2026; it was the `dislikes` step): the `PATCH` includes `start_finals: true`. This starts the four final renders in parallel. Each final is built on its own design move (fins, floor bands, framed windows, a stone base…) from the user's systems, favouring moves of ideas the user liked and avoiding those marked "Not this", and its prompt carries the notes and avoid chips. They start after the `dislikes` step because that step's answers (notes, avoid, reactions) all change the renders: starting earlier meant leaving that step restarted all four while the first four were still running. The reel is never re-planned by later answers; its first ideas are usually ready long before this.
7. **Heart or "Not this" on a reel image:** `POST /reactions`, one call per tap.
7a. **"Show me 4 more ideas"** (on the photo step, the dislikes step and the results screen): `POST /reel/more`. The server plans four more from the whole brief and the reactions, on design moves not shown yet, and emits `reel_planned` with the whole list (old and new); the new cards fill in like the first four. At most 16 ideas per session; while a round is still drawing it answers 409 `reel_busy`.
8. **"Create my 4 designs":** a final `PATCH` with `stage: "review"` and `start_finals: true` (safe to repeat), then the results screen.
9. **Any later change** to a design-affecting answer, from review or results: `PATCH` again. The server re-renders only the variants that changed and says so in events. The notes ("Anything else?") and the avoid chips are written into every render prompt, so changing them re-renders the finals too.

## API contract

This is the boundary between the frontend and the backend; both sides build to it, and the mock in Phase 1 implements it exactly. All bodies are JSON unless marked multipart. Every call after `POST /sessions` sends `Authorization: Bearer <token>`.

**Endpoints**

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| POST | `/sessions` | `{ "door": "D1" \| "D2" \| "D3" }` | `{ session_id, token }` |
| GET | `/sessions/{id}` | — | Snapshot for resume: `{ brief, photo, reel, finals, estimate }` |
| GET | `/catalogue` | — | Catalogue (Phase 7), cacheable with ETag |
| POST | `/warm` | none, no session | 204. Sent when the page opens: the server boots the GPU photo reader |
| PATCH | `/sessions/{id}/brief` | `BriefV1` (below) | `{ brief_version, rerender: ["modern", …] }` |
| POST | `/sessions/{id}/photo` | multipart `file`: JPEG, long edge at most 2400 px | 202 `{ photo_id }` |
| POST | `/sessions/{id}/mask` | multipart `file`: PNG, white = redesign, black = keep | `{ mask_id }` |
| POST | `/sessions/{id}/reference` | multipart `file`, or `{ "gallery_id": "…" }` | 202 `{ reference_id }` |
| POST | `/sessions/{id}/reactions` | `{ reel_id, reaction: "like" \| "not" \| null }` | 204 |
| POST | `/sessions/{id}/adopt` | `{ reel_id }` | 202 |
| POST | `/sessions/{id}/reel/more` | — | 202 `{ items }` (the four new ideas); 409 `no_photo` / `reel_busy`, 429 `reel_full` with a `text` to toast |
| POST | `/sessions/{id}/hd` | `{ variant }` | 202 |
| POST | `/sessions/{id}/quote` | `{ variant, contact, city, boq, brands, metal_base }` | `{ quote_id }` |
| GET | `/sessions/{id}/events?token=…` | — | Server-sent events (below). The token goes in the query because `EventSource` cannot set headers |

**BriefV1**, sent whole on every `PATCH`. Fields that do not apply to a door are `null` or empty. `client_rev` goes up by one on every send; the server ignores a brief older than the last one it accepted.

```json
{
  "schema": "brief.v1",
  "client_rev": 7,
  "door": "D2",
  "stage": "colour",
  "start_finals": false,
  "purpose": { "type": "commercial", "subtype": "Business centre" },
  "budget": { "tier": 1, "magnitude": 45, "unsure": false },
  "photo_id": "ph_92a1",
  "floors": { "value": 6, "confirmed": true },
  "width_m": null,
  "height_m": null,
  "scope": { "mode": "zones", "floors": [], "zones": ["entrance", "columns"], "mask_id": "mk_11c0" },
  "makeover": "overclad",
  "remove": ["wires", "vehicles"],
  "reference": { "id": null, "gallery_id": null, "transfer": [] },
  "looks": ["panels", "glass"],
  "systems": [{ "key": "acp", "sub": null }, { "key": "glass", "sub": "semi" }],
  "zone_assignment": null,
  "glass": { "share": "balanced", "appearance": "tinted", "tint": "grey", "contrast": "contrast" },
  "existing_windows": "keep",
  "specs": { "acp": { "finish": "solid", "groove": "10" } },
  "swatches": { "acp": "TIPL-SB826" },
  "colours": {
    "palette": null,
    "primary": { "hex": "#D7D1C7", "code": "TIPL-SB826" },
    "secondary": { "hex": "#3E3C3D", "code": "TIPL-SB2006" },
    "tertiary": null,
    "ral": null
  },
  "finish": "satin",
  "pattern": "vertical",
  "highlight": { "entrance": true, "crown": false },
  "avoid": ["mirror", "busy"],
  "notes": "keep the ground floor simple",
  "disclaimer_accepted": false
}
```

**Server events** on the stream. Each event has an `id`, so a dropped connection resumes from where it left off.

| Event | Data | Frontend does |
| --- | --- | --- |
| `photo_read` | `{ photo_id, floors, floors_confidence, width_m, height_m, ground_floor_m, floor_height_m, issues: [{code, text}], outline_url }` | Pre-fill floors unless the user changed them; below 0.6 confidence ask the user to check the count against the floor lines drawn in the outline; use the measured storey heights for the model when the count is the one shown; add issues to the photo card; show the outline |
| `photo_rejected` | `{ code, text }` | Show `text` as the photo error and clear the photo |
| `reference_read` | `{ reference_id, palette, style, systems: [{key, sub}], finish, pattern, has_glass }` | Fill the "What our AI sees" panel; set the reference systems |
| `reel_planned` | `{ items: [{ reel_id, label, summary, style, style_label, swatches: [{ name, hex }], move, round }] }` | Always the whole list: keep cards whose `reel_id` is still there (with their image and reaction), add the new ones as pending, drop the rest |
| `reel_ready` | `{ reel_id, url, preview, photo_id }` | Show that card's image (skip it if `photo_id` is not the current photo) |
| `reel_failed` | `{ reel_id }` | Hide that card |
| `final_status` | `{ variant, status, attempt }` | Update the variant's status line. Status is one of `queued`, `rendering`, `checking`, `retrying`, `ready`, `preview`, `failed` |
| `final_ready` | `{ variant, url, preview, products: [{ zone, code, name }] }` | Show the image; label it "Preview" if `preview` is true |
| `estimate_ready` | `{ low_inr, high_inr, area_m2, area_sqft, confidence, lines: [{ label, sub, low_inr, high_inr }] }` | Replace the client-side estimate |
| `hd_ready` | `{ variant, url }` | Start the download |
| `server_error` | `{ code, text, retryable }` | Toast `text` |

Image URLs point to Terucon's own storage and stay valid for at least 24 hours. The frontend never sees a model provider's URL.

## Phase 1 · Config, API client, mock mode, sessions

After this phase every door opens a server session (or a mock one), and the event stream is connected. Nothing visible changes yet.

**1. Backend address.** Add one line inside `<helmet>`. An empty value, or `?mock=1` in the page URL, means mock mode.

```html
<meta name="terucon-api-base" content="">
```

**2. The client.** Add above `class Component`. The server's error event is named `server_error` because `EventSource` fires its own `error` on every connection drop.

```js
const API_BASE = (() => { try { const m = document.querySelector('meta[name="terucon-api-base"]'); return ((m && m.content) || '').replace(/\/+$/, ''); } catch (e) { return ''; } })();
const MOCK = !API_BASE || /[?&]mock=1\b/.test(location.search);
const EVENTS = ['photo_read', 'photo_rejected', 'reference_read', 'reel_planned', 'reel_ready', 'reel_failed', 'final_status', 'final_ready', 'estimate_ready', 'hd_ready', 'server_error'];

class Api {
  constructor(base) { this.base = base; this.token = ''; this.es = null; }
  async req(method, path, body, isForm) {
    const headers = {};
    if (this.token) headers.Authorization = 'Bearer ' + this.token;
    if (body != null && !isForm) headers['Content-Type'] = 'application/json';
    const r = await fetch(this.base + path, { method, headers, body: body == null ? undefined : isForm ? body : JSON.stringify(body) });
    if (!r.ok) { let info = {}; try { info = await r.json(); } catch (e) {} const err = new Error(info.text || 'Request failed (' + r.status + ')'); err.status = r.status; err.code = info.code; throw err; }
    return r.status === 204 ? null : r.json();
  }
  form(blob, name) { const f = new FormData(); f.append('file', blob, name); return f; }
  async createSession(door) { const d = await this.req('POST', '/sessions', { door }); this.token = d.token; return d; }
  resume(sid, token) { this.token = token; return this.req('GET', `/sessions/${sid}`); }
  catalogue() { return this.req('GET', '/catalogue'); }
  saveBrief(sid, brief) { return this.req('PATCH', `/sessions/${sid}/brief`, brief); }
  uploadPhoto(sid, blob) { return this.req('POST', `/sessions/${sid}/photo`, this.form(blob, 'photo.jpg'), true); }
  uploadMask(sid, blob) { return this.req('POST', `/sessions/${sid}/mask`, this.form(blob, 'mask.png'), true); }
  uploadReference(sid, blob) { return this.req('POST', `/sessions/${sid}/reference`, this.form(blob, 'reference.jpg'), true); }
  galleryReference(sid, galleryId) { return this.req('POST', `/sessions/${sid}/reference`, { gallery_id: galleryId }); }
  react(sid, reelId, reaction) { return this.req('POST', `/sessions/${sid}/reactions`, { reel_id: reelId, reaction }); }
  adopt(sid, reelId) { return this.req('POST', `/sessions/${sid}/adopt`, { reel_id: reelId }); }
  hd(sid, variant) { return this.req('POST', `/sessions/${sid}/hd`, { variant }); }
  quote(sid, body) { return this.req('POST', `/sessions/${sid}/quote`, body); }
  listen(sid, onEvent) {
    this.close();
    const es = new EventSource(`${this.base}/sessions/${sid}/events?token=${encodeURIComponent(this.token)}`);
    EVENTS.forEach(name => es.addEventListener(name, m => { let d = {}; try { d = JSON.parse(m.data); } catch (e) {} onEvent(name, d); }));
    es.onopen = () => onEvent('connection', { ok: true });
    es.onerror = () => onEvent('connection', { ok: false });
    this.es = es;
  }
  close() { if (this.es) { this.es.close(); this.es = null; } }
}
```

**3. The mock.** Add a `MockApi` class with exactly the same methods. It returns fixed ids and emits events through `setTimeout`, using the placeholder images the page already preloads (`inspo-*` and `result-*`). Its constructor takes a resolver, `new MockApi(id => this.state.imgs[id] || '')`, so it can hand out image URLs.

| Mock method | Emits |
| --- | --- |
| `uploadPhoto` | `reel_planned` after 150 ms with the four `INSPO` looks (a replaced photo keeps the first four), then one `reel_ready` per item, all within 1.6–3 s of each other (they render in parallel); `photo_read` after 1.2 s (`floors: 4`, no issues, empty `outline_url`) |
| `moreIdeas` | `reel_planned` with the whole list plus four new ideas, then their `reel_ready` events together |
| `galleryReference` or `uploadReference` | `reference_read` after 1.3 s, copied from the matching `INSPO` entry |
| `saveBrief` with `start_finals: true` (first time) | `final_status: rendering` per variant, then the four `final_ready` events together, 2.2–3.8 s later; `estimate_ready` built from the existing client `est()` numbers |
| `adopt` | `final_status: queued` for every variant, then new `final_ready` events |
| `hd` | `hd_ready` with the same image after 1 s |
| `listen` | Stores the callback. `close()` clears all timers |

**4. Wire it into the component.**

- In the constructor: `this.api = MOCK ? new MockApi(id => this.state.imgs[id] || '') : new Api(API_BASE);`
- In `fresh()`, add `sessionId: null, token: '', clientRev: 0`. `saveDraft()` already copies every `fresh()` key, so the session survives a reload.
- Change `KEY` to `'terucon.facade.v4'`.
- In `componentWillUnmount()`, call `this.api.close()`.
- At the end of `startDoor()`, call `this.ensureSession().catch(() => {})`. Add these three methods:

```js
ensureSession() {
  // Cached promise, so the photo upload and brief sync can await the same session.
  if (this.state.sessionId) return Promise.resolve(this.state.sessionId);
  if (!this.sessionP) {
    this.sessionP = this.api.createSession(DOORS[this.state.door].id)
      .then(d => {
        this.setState({ sessionId: d.session_id, token: d.token });
        this.api.listen(d.session_id, (name, data) => this.onEvent(name, data));
        return d.session_id;
      })
      .catch(e => {
        this.sessionP = null;
        this.toast('The design server is not reachable. Keep going; we will retry.');
        throw e;
      });
  }
  return this.sessionP;
}
onEvent(name, d) {
  switch (name) {
    case 'connection': this.setState({ online: d.ok }); break;
    case 'server_error': this.toast(d.text || 'Something went wrong on our side.'); break;
    default: break; // later phases add a case per event
  }
}
syncBrief(stage, startFinals) {
  const s = this.state;
  if (!s.sessionId) return this.ensureSession().then(() => this.syncBrief(stage, startFinals), () => {});
  this.rev = Math.max(this.rev || 0, s.clientRev) + 1;
  this.setState({ clientRev: this.rev });
  const body = Object.assign(this.brief(), { client_rev: this.rev, stage, start_finals: !!startFinals });
  return this.api.saveBrief(s.sessionId, body).catch(() => this.toast('Saved here; we will sync when the connection is back.'));
}
```

- In `next()` and `back()`, call `this.syncBrief(cur.stage, nxt && nxt.stage === 'dislikes')` before moving, where `cur` and `nxt` are the current and next step objects. Until Phase 4 adds `stage` to every step, pass the step key.
- Rename `payload()` to `brief()` and keep "View AI input" showing it. Phase 4 rewrites its body to match BriefV1.
- On resume (`I.onResume`), if the draft has a `sessionId`, call `this.api.resume(sid, token)`, apply the snapshot with the same code that handles the events, and call `listen` again. If resume fails, clear the ids and call `ensureSession()`.

**Checks**

- [ ] With an empty meta value, picking any door creates a mock session, and the console shows no errors.
- [ ] With the meta pointing at the dev backend, `POST /sessions` fires once per door and the Network tab shows an open EventStream.
- [ ] With the network off, a toast appears and every step can still be completed.
- [ ] Reloading mid-flow and pressing Continue keeps the same `sessionId`.

## Phase 2 · Photo, reading results, floors and the mask

After this phase the photo goes to the backend the moment it is picked. The floor count comes back pre-filled, the detected outline shows on the preview, and the user can correct the area with a brush or a box.

**1. Upload on pick.** In `loadImg()`, in the `which === 'photo'` branch, call `this.sendPhoto(img)` after the `setState`. `useSample()` goes through `loadImg()`, so the sample is uploaded too.

```js
toUploadBlob(img) {
  const sc = Math.min(1, 2400 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * sc); c.height = Math.round(img.naturalHeight * sc);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  // toBlob throws a SecurityError if a linked image tainted the canvas.
  return new Promise((res, rej) => { try { c.toBlob(b => (b ? res(b) : rej(new Error('empty'))), 'image/jpeg', 0.9); } catch (e) { rej(e); } });
}
async sendPhoto(img) {
  this.setState({ photoState: 'uploading', photoRead: null, photoId: null });
  let blob;
  try { blob = await this.toUploadBlob(img); }
  catch (e) {
    this.setState({ photo: null, photoState: '' });
    this.err('photo', 'We couldn’t use that link. Save the photo to your device and upload it instead.');
    return;
  }
  try {
    const sid = await this.ensureSession();
    const r = await this.api.uploadPhoto(sid, blob);
    this.setState({ photoId: r.photo_id, photoState: 'reading' });
  } catch (e) {
    this.setState({ photoState: 'failed' });
    this.toast('The photo did not upload. Tap Replace to try again.');
  }
}
```

**2. State.** Add to `fresh()`: `photoId: null, photoState: '', photoRead: null, floorsTouched: false, maskId: null, maskTool: 'brush'`. In `setFloors()`, also set `floorsTouched: true`, since only the stepper and its quick buttons call it.

**3. Events.** Add two cases to `onEvent()`:

```js
case 'photo_read':
  this.setState(st => ({
    photoState: 'read', photoRead: d, photoId: d.photo_id || st.photoId,
    floors: st.floorsTouched || !d.floors ? st.floors : clamp(d.floors, 1, MAX_FLOORS),
    issues: uniq(st.issues.concat((d.issues || []).map(i => i.text)))
  }));
  break;
case 'photo_rejected':
  this.paths = [];
  this.setState({ photo: null, photoState: '', photoRead: null, strokes: 0, err: { which: 'photo', msg: d.text } });
  break;
```

**4. Floors readout.** In `stepper()`, when `photoRead` exists, set `readout2` to "Found in your photo · change it if it’s wrong", or, when `floors_confidence` is under 0.6 and the user has not changed the count, "We think G+N · check the floor lines on your photo". While `photoState` is `'reading'`, show "Reading your photo…".

**5. Validation.** In `canNext()` for the photo stage, block only when `photoState === 'failed'` ("The photo did not upload. Tap Replace.") or when there is no photo. Do not wait for `photo_read`; reading continues in the background.

**6. Outline overlay.** Terucon's spec requires showing what was detected before generating. In the template, inside the `pv.isPhoto` container, add this after the photo `<span>` and before the mask `<canvas>`:

```html
<sc-if value="{{ pv.hasOutline }}"><span aria-hidden="true" style="position:absolute; inset:0; width:100%; height:100%; background:url({{ pv.outline }}) center / cover no-repeat; opacity:.75; pointer-events:none;"></span></sc-if>
```

In `renderVals()` set `pv.hasOutline` to true when the mode is `'photo'`, the results are not showing, and `photoRead.outline_url` exists; `pv.outline` is that URL. While it shows, the caption reads "Outlines found in your photo · brush or box to correct".

**7. Brush and box.** Each entry in `this.paths` becomes an object: `{ t: 'brush', pts: [[u, v], …] }` or `{ t: 'box', a: [u, v], b: [u, v] }`, in coordinates from 0 to 1. The preview box has the photo's own aspect ratio, so these map straight onto the photo.

- In `bindMask()`, `pointerdown` pushes a brush or a box according to `this.state.maskTool`. `pointermove` extends `pts` for a brush or sets `b` for a box. `pointerup` sets `this.maskDirty = true`.
- In `redrawMask()`, draw brushes as today. Draw boxes as a rectangle filled `rgba(245,179,87,.35)` with an amber outline, normalising corners with `Math.min` and `Math.max`.
- In `clearMask()`, also set `this.maskDirty = true`.
- Add a two-button tool switch, Brush and Box, shown when `pv.brush` is true. Put it bottom-left of the preview, and hide the caption while it shows, because the caption sits in the same spot. Rename "Clear brush" to "Clear".

```html
<sc-if value="{{ pv.brush }}"><div style="position:absolute; z-index:4; left:10px; bottom:10px; display:flex; gap:3px; padding:4px; border-radius:999px; background:rgba(21,16,10,.62); backdrop-filter:blur(8px);"><sc-for list="{{ pv.tools }}" as="t"><button type="button" aria-pressed="{{ t.on }}" onClick="{{ t.onClick }}" style="min-height:32px; padding:0 12px; border:0; border-radius:999px; background:{{ t.bg }}; color:{{ t.ink }}; font:500 12px/1 Switzer, Helvetica, Arial, sans-serif; cursor:pointer;">{{ t.label }}</button></sc-for></div></sc-if>
```

**8. Export and upload the mask** when the user leaves the scope stage. In `next()` and `back()`, if the current step's stage is `'scope'`, run `this.sendMask().then(() => this.syncBrief(…))` so the `PATCH` carries the new `mask_id`.

```js
exportMask() {
  const p = this.state.photo;
  if (!p || !this.paths.length) return Promise.resolve(null);
  const sc = Math.min(1, 2400 / Math.max(p.w, p.h)), c = document.createElement('canvas');
  c.width = Math.round(p.w * sc); c.height = Math.round(p.h * sc);
  const x = c.getContext('2d'), W = c.width, H = c.height;
  x.fillStyle = '#000'; x.fillRect(0, 0, W, H);
  x.fillStyle = '#fff'; x.strokeStyle = '#fff'; x.lineCap = 'round'; x.lineJoin = 'round'; x.lineWidth = Math.max(14, W * 0.045);
  this.paths.forEach(s => {
    if (s.t === 'box') {
      const u0 = Math.min(s.a[0], s.b[0]), v0 = Math.min(s.a[1], s.b[1]), u1 = Math.max(s.a[0], s.b[0]), v1 = Math.max(s.a[1], s.b[1]);
      x.fillRect(u0 * W, v0 * H, (u1 - u0) * W, (v1 - v0) * H);
      return;
    }
    x.beginPath();
    s.pts.forEach(([u, v], i) => (i ? x.lineTo(u * W, v * H) : x.moveTo(u * W, v * H)));
    if (s.pts.length === 1) x.lineTo(s.pts[0][0] * W + 0.1, s.pts[0][1] * H);
    x.stroke();
  });
  return new Promise(res => c.toBlob(res, 'image/png'));
}
async sendMask() {
  if (!this.paths.length) { if (this.state.maskId) this.setState({ maskId: null }); return; }
  if (!this.maskDirty) return;
  const blob = await this.exportMask();
  if (!blob) return;
  try {
    const sid = await this.ensureSession();
    const r = await this.api.uploadMask(sid, blob);
    this.maskDirty = false;
    this.setState({ maskId: r.mask_id });
  } catch (e) { this.toast('Could not save your strokes; we will use the zones you picked instead.'); }
}
```

The brush width matches what the user saw (4.5% of the width, at least 14 px). Strokes live on `this` and are not saved in drafts; after a reload, the uploaded `maskId` still stands.

**Checks**

- [ ] Picking a photo starts `POST /photo` before Continue is pressed.
- [ ] The floors stepper changes to the detected count when `photo_read` arrives, unless the user had already changed it.
- [ ] A linked image that blocks canvas export shows the "save and upload" message, never a blank screen.
- [ ] Brush and box strokes both appear in the downloaded mask PNG, at the right place on a portrait photo and a landscape one.
- [ ] The outline overlay shows on the photo tab and disappears on the results screen.

## Phase 3 · Question cuts, merges and additions

This phase applies the question audit to constants, state and builders. Phase 4 then places the surviving questions in the new step order. The IDs in the table are the audit's (D2-05a and so on).

**1. Constants.** Replace or add these; delete the ones listed after the code.

```js
const AVOID = [['mirror', 'Too much mirror glass'], ['gloomy', 'Dark and gloomy'], ['loud', 'Loud or flashy colours'], ['busy', 'Busy patterns'], ['commercial', 'Overly commercial look'], ['joints', 'Cluttered joints'], ['heavy', 'Heavy, blocky massing'], ['overdone', 'Too many materials']];
const REMOVE = [['wires', 'Overhead wires & poles'], ['vehicles', 'Parked vehicles'], ['people', 'People']];
const FINISH = [['matte', 'Matte'], ['satin', 'Satin'], ['metallic', 'Metallic'], ['brushed', 'Brushed']];
const TRANSFER = [['vibe', 'The overall architectural vibe'], ['materials', 'The materials & textures'], ['palette', 'The colour palette'], ['framing', 'The fins, louvers & framing']];
const ZONES3 = [['entire', 'Entire'], ['front', 'Front'], ['ground', 'Ground'], ['upper', 'Upper'], ['balcony', 'Balcony fronts'], ['columns', 'Columns'], ['entrance', 'Entrance'], ['parapet', 'Parapet'], ['brush', 'Brush / box mask']];
const GLASS_LOOK = [['clear', 'Clear', 'See-through, low reflection'], ['tinted', 'Tinted', 'Coloured, some reflection'], ['reflective', 'Reflective', 'Mirror-like'], ['frosted', 'Frosted', 'Translucent, no view in']];
const WINDOWS = [['keep', 'Keep them as they are', 'Untouched in every design'], ['frame', 'New frame colour', 'Same windows, refreshed frames'], ['replace', 'Replace with new glazing', 'Part of the new glass design']];
```

- Delete `SIGN_T`, `SIGN_POS`, `SIGN_FIN`, `SIGN_SCALE`, `SIGN_LIGHT`, `SIGN_H`, `LIGHT2`, `LIGHT3`, `RENDER`, `TONE`, `AVOID1`, `AVOID2`, `AVOID3`, `SIGN_RATE`, `LIGHT_RATE`.
- In `VIS.glass`, add `['frosted', 'Frosted']` to the reflectivity options.
- In `IMG_IDS`, remove the `sign-*`, `light-*` and `tone-*` ids so the preloader stops requesting them. Do not add new image ids; `studio-images.json` stays untouched, so new questions use chips and segments, not picture cards.

**2. State.** In `fresh()`:

- Remove `signOn`, `signType`, `signText`, `signLine2`, `signLogo`, `signPos`, `signFin`, `signScale`, `signH`, `signLight`, `lighting`, `renderTime`, `dusk`, `keep`, `extras`, `tone`, `matMode`, `posNotes`, `negNotes`, `dimsOpen`, `boqOpen`.
- Move `brands`, `tb` and the city into the quote state (Phase 8).
- Add `glassSub: null, windows: 'keep', disclaimer: false`. `sides` stays at `1` only because the fallback estimate reads it; no question sets it.

After removing each field, search the file for it and fix every reference. The known ones:

| Removed | Referenced in |
| --- | --- |
| Signage fields | `est()` via `signW()`, `modelCfg()` (`sign`, `brandName`), `payload()`, `reviewRows()`, live-preview brief chips ("Signage"), `gate()`, `signB()`, `setType()` (`signPos`), `stepBlocks` cases `final1`, `details2`, `glazing3`, `loadImg()` (`logo` branch) |
| `lighting`, `renderTime`, `dusk` | `lightKey()`, `est()`, `modelCfg()`, `payload()`, `reviewRows()`, preview Day and Dusk buttons (`pv.onDay`, `pv.onDusk`), `details2`, `glazing3`, `final1` |
| `keep` | `cleanupB()`, `payload()`, `reviewRows()` |
| `extras` | `photoB()` (`showExtras`, `onExtra`), `addExtras()`, `payload()`, `reviewRows()` |
| `tone` | `payload()`, `reviewRows()` (Mood row), `looks2`, `colour3` |
| `matMode` | `setLooks()`, `setMatMode()`, `modelCfg()` hover logic, `payload()`, `looks2` |
| `posNotes`, `negNotes` | `payload()`, `brief3` |

In `modelCfg()`, always pass `sign: null`, `lighting: 'none'` and `dusk: false`, and replace `s.matMode !== 'mixed'` with `s.looks.length < 2`. Remove the Day and Dusk buttons from the 3D preview template.

**3. Changes by question**

| Audit IDs | Change |
| --- | --- |
| D1-01b, D2-01b, D3-01b | Side views: set `showExtras: false` in `photoB()`; delete `addExtras()` |
| D1-03 | Drop the "warm night lighting" trait (done by the new `TRANSFER`) |
| D1-04, D2-10a, D3-09a | One dislike list, `AVOID`, in every door |
| D1-04b, D2-10b, D3-09b, D3-09c | One `notes` textarea per door, placeholder "Anything else? e.g. keep the ground floor simple" |
| D1-05a, D2-02a, D3-02a | Building type moves to the start step |
| D2-02b, D3-02b, plus Door 1 | Purpose subtype moves to the start step and becomes required in every door |
| D1-05b, D2-02c, D3-02c | Floors move to the photo step, pre-filled (Phase 2) |
| D1-05c, D2-02d, D3-02d | Visible sides: stop calling `sides()` |
| D1-07a, D2-03e, D3-03e | Delete the keep-surroundings toggle from `cleanupB()`; the backend always keeps them |
| D1-07b, D2-03f, D3-03f | Clear away offers wires, vehicles and people only (new `REMOVE`) |
| D1-08a, D2-08c, D3-08b | Delete render time and lighting questions |
| D1-08b, D2-09, D3-08c | Delete `gate()` and `signB()` and every call to them |
| D1-09, D2-10c, D3-10 | Investment slider moves to the start step |
| D1-09b, D2-10d, D3-02e | Width moves to the photo step; `dimsB()` shows width only, plus height in the Expert door |
| D1-09c, D2-10e | Height: removed outside the Expert door |
| D1-09d, D2-10f, D3-02g | City moves to the quotation page |
| D2-05a | Delete the single-or-mix question. `setLooks()` always allows two; tag them Main and Accent when two are picked |
| D2-06a, D3-07c | Delete overall tone |
| D2-06b, D2-06c | Glass feel and glass-vs-wall move to the glass step |
| D2-07c, D3-07e | Finish offers four options (new `FINISH`) |
| D2-08a, D2-08b | Entrance and crown highlights move to the colour step |
| D3-03b | Zones drop Side and Rear (new `ZONES3`) |
| D3-04b, D3-06s | Metal base and preferred brand move to the quotation page |
| D3-08a | Glass ratio moves into `details3`, under the glass specs |
| D3-10b | Delete the engineering drawer from `brief3`; `tierB()` is called only by the quotation page |

**4. New questions**

- **Glass look** (Guided and Inspiration glass steps): a segment from `GLASS_LOOK` writing `spec.glass.appearance` through `setSpec('glass', 'appearance', v)`, then tint chips from `VIS.glass[0].o` with colour dots writing `spec.glass.colour`. `colourFor('glass')` already reads `spec.glass.colour`, so the 3D preview follows.
- **Glazing system** (Guided glass step, optional): four picture cards from `SYS.glass.subs`, which already have images (`system-glass`, `sub-glass-structural`, `sub-glass-semi`, `sub-glass-spider`). They write `glassSub`. In `sysList()` for the Guided door, use `s.glassSub || 'curtain'` as the glass subtype.
- **Existing windows** (every glass step, and `details3` when glass is chosen): a segment from `WINDOWS` writing `windows`.
- **Reference photo** (Guided `last2`, Expert `brief3`): `photoB('ref', …)` with the head "Have a design you like? (optional)". In these doors it never changes `sysList()`; the backend uses it as a reference only.
- **Disclaimer** (review, every door): a toggle writing `disclaimer`. Use the exact sentence from page 8 of the TIPL Digital Studio Framework. Until it is pasted in, use: "I understand these designs are conceptual visualisations and need technical checks by Terucon before any work."

**5. Copy that changes.** On the intro, the hero line ends "your windows and doors stay as they are unless you choose to change them", and the chip "Windows, doors & railings always preserved" becomes "Windows and doors kept unless you choose". On review, the guard note about windows shows only when `windows === 'keep'`.

**Checks**

- [ ] Searching the file for `signOn`, `signB`, `gate(`, `lightKey`, `dusk`, `matMode`, `posNotes`, `extras` and `AVOID1` finds nothing.
- [ ] The 3D preview still loads and updates in every door.
- [ ] The estimate breakdown has no signage or lighting lines.
- [ ] Glass tint picked in the Guided door changes the 3D model's glass colour.

## Phase 4 · New step order

This phase rewrites `DOORS`, the `stepBlocks()` cases, `canNext()`, `brief()` and `reviewRows()` to the target flow. Every step gains a `stage`, and optional steps gain a `when` test.

**1. `DOORS`.** Replace the whole constant. Titles follow the existing two-part style (`t` plain, `em` italic).

```js
const DOORS = {
  inspo: { id: 'D1', name: 'Inspiration photo', steps: [
    { k: 'start1', stage: 'start', name: 'Basics', t: 'First, what is', em: 'this building?', sub: 'Its purpose and your budget let us start designing straight away.' },
    { k: 'photo1', stage: 'photo', name: 'Your building', t: 'Now, your', em: 'building.', sub: 'One clear daytime photo of the front is all we need.' },
    { k: 'inspo1', stage: 'reference', name: 'Inspiration', t: 'The look', em: 'you love.', sub: 'We carry over what you like about it, and leave out what you don’t.' },
    { k: 'scope1', stage: 'scope', name: 'Scope', t: 'What are we', em: 'changing?', sub: 'The whole front, only your floors, or a few areas.' },
    { k: 'glass1', stage: 'glass', name: 'Glass', when: c => c.hasGlass(), t: 'How should the', em: 'glass look?', sub: 'Tint, reflection, and what happens to your existing windows.' },
    { k: 'last1', stage: 'dislikes', name: 'Your picks', t: 'Which of these', em: 'feel right?', sub: 'Tap a heart or Not this, and tell us anything to avoid.' },
    { k: 'review', stage: 'review', name: 'Review', t: 'Ready when', em: 'you are.', sub: 'Check your brief, then we create four designs.' }] },
  guided: { id: 'D2', name: 'Guide me', steps: [
    { k: 'start2', stage: 'start', name: 'Basics', t: 'First, what is', em: 'this building?', sub: 'Its purpose and your budget let us start designing straight away.' },
    { k: 'photo2', stage: 'photo', name: 'Building', t: 'Let’s see', em: 'your building.', sub: 'A daytime photo of the front. Your structure and windows stay intact.' },
    { k: 'scope2', stage: 'scope', name: 'Scope', t: 'What are we', em: 'changing?', sub: 'The whole front or just part of it, and how big a change you want.' },
    { k: 'looks2', stage: 'look', name: 'Materials', t: 'Looks that', em: 'catch your eye.', sub: 'Pick one, or two to pair. We match them to real Terucon systems.' },
    { k: 'glass2', stage: 'glass', name: 'Glass', when: c => c.hasGlass(), t: 'How should the', em: 'glass look?', sub: 'How much glass, its tint, and what happens to your existing windows.' },
    { k: 'colour2', stage: 'colour', name: 'Colour', t: 'Colour', em: '& pattern.', sub: 'Start from a curated palette, or pick your own from real shades.' },
    { k: 'last2', stage: 'dislikes', name: 'Your picks', t: 'Which of these', em: 'feel right?', sub: 'Tap a heart or Not this, and tell us anything to avoid.' },
    { k: 'review', stage: 'review', name: 'Review', t: 'Ready when', em: 'you are.', sub: 'Check your brief, then we create four designs.' }] },
  expert: { id: 'D3', name: 'Full specification', steps: [
    { k: 'start3', stage: 'start', name: 'Typology', t: 'Typology &', em: 'investment.', sub: 'Building category, subtype and investment level.' },
    { k: 'photo3', stage: 'photo', name: 'Elevation', t: 'Primary', em: 'elevation.', sub: 'Photo, floor count and known dimensions.' },
    { k: 'scope3', stage: 'scope', name: 'Scope', t: 'Scope &', em: 'depth.', sub: 'Owned floors, zones or a painted mask, transformation depth and obstructions.' },
    { k: 'systems3', stage: 'look', name: 'Systems', t: 'Facade', em: 'systems.', sub: 'Up to three systems with subtypes, mapped zone by zone.' },
    { k: 'details3', stage: 'details', name: 'Details', t: 'Visible', em: 'material details.', sub: 'Geometry, tint, glass ratio and Terucon swatches.' },
    { k: 'colour3', stage: 'colour', name: 'Colour', t: 'Colour &', em: 'composition.', sub: 'Exact shades, RAL code, finish, pattern and contrast.' },
    { k: 'brief3', stage: 'dislikes', name: 'Brief', t: 'Deal-breakers &', em: 'your picks.', sub: 'What to avoid, notes, a reference, and reactions to our first ideas.' },
    { k: 'review', stage: 'review', name: 'Review', t: 'Ready when', em: 'you are.', sub: 'Check the specification, then we create four designs.' }] }
};
```

**2. Navigation.**

- `steps()` returns `d.steps.filter(st => !st.when || st.when(this))`. `goStep()` already clamps the index.
- Add `hasGlass() { return this.sysList().some(x => x.key === 'glass'); }`.
- Replace step-key checks with stage checks wherever a key family was tested, for example `/^photo/.test(k)` becomes `st.stage === 'photo'` in `canNext()`, `pvMode()` and `brushWanted()`.
- `brushWanted()` and `pickMode()` test `stage === 'scope'` instead of the old keys.

**3. `stepBlocks()` cases.** Reuse the existing builders; new blocks take ids such as `D2-G1` so the review aids keep working.

| Step keys | Blocks, in order |
| --- | --- |
| `start1`, `start2`, `start3` | Building type (`typeCards` in Guided, `typeChips` elsewhere) → `subChips('2 · Purpose')` → `sliderB(null, '3 · Investment comfort level')` |
| `photo1`, `photo2`, `photo3` | `photoB('photo', …)` → `stepper('Floors including ground')` → width field (Expert adds height) |
| `inspo1` | Today's `inspo1` blocks without the dislike chips and notes, which move to `last1` |
| `scope1` | `scopeB()` → clear-away chips |
| `scope2` | `scopeB()` → clear-away chips → makeover cards (`TREAT`) |
| `scope3` | Today's `scope3` without the keep-surroundings toggle |
| `looks2` | Looks cards only, tagged Main and Accent when two are picked |
| `glass1` | Glass look segment → tint chips → existing-windows segment |
| `glass2` | Glass share cards (`GLASS`) → glass look → tint → glazing system cards → glass vs wall (`CONTRAST`) → existing windows |
| `colour2` | Palettes → custom shades toggle, slots and shades → finish → pattern → entrance and crown toggles |
| `systems3` | Today's systems cards and zone assignment, without metal base |
| `details3` | Today's visible specs and swatches, without brands; when glass is chosen, glass ratio and existing windows after the glass specs |
| `colour3` | Today's `colour3` without overall tone |
| `last1` | Dislike chips (`AVOID`) → notes → reel (Phase 5) |
| `last2`, `brief3` | Dislike chips → notes → optional reference photo → reel (Phase 5) |
| `review` | Review rows → guard notes → disclaimer toggle |

**4. `canNext()`.** Keep the existing scope, looks and systems rules, keyed by stage. Add: the start stage needs `btype` and `bsub` ("Choose the building type and its purpose"). The photo stage needs a photo, and `photoState` must not be `'failed'`. The review stage needs `disclaimer` ("Please tick the confirmation to continue").

**5. `brief()`.** Replace the Phase 1 stub with the full BriefV1 mapping:

```js
brief() {
  const s = this.state, door = DOORS[s.door] || {}, sys = this.sysList();
  const sp = k => Object.assign({}, DEF[k], s.spec[k] || {}), g = sp('glass');
  const pal = s.palette ? PALETTES.find(p => p.k === s.palette) : null;
  const col = c => (c ? { hex: c.hex, code: c.code || null } : null);
  const mode = s.door === 'expert' ? (s.scope === 'floors' ? 'floors' : s.zones3.indexOf('entire') >= 0 ? 'all' : 'zones') : s.scope;
  return {
    schema: 'brief.v1', door: door.id || null,
    purpose: { type: s.btype, subtype: s.bsub },
    budget: { tier: s.budgetUnsure ? null : this.tier(), magnitude: s.budgetUnsure ? null : s.budget, unsure: s.budgetUnsure },
    photo_id: s.photoId,
    floors: { value: s.floors, confirmed: s.floorsTouched || !!s.photoRead },
    width_m: +s.dims.width || null,
    height_m: s.door === 'expert' ? +s.dims.height || null : null,
    scope: { mode, floors: s.scope === 'floors' ? s.owned.filter(f => f < s.floors) : [], zones: s.door === 'expert' ? s.zones3 : s.scope === 'zones' ? s.zones : [], mask_id: s.maskId },
    makeover: s.treat, remove: s.remove,
    reference: { id: s.referenceId || null, gallery_id: s.refInspo || null, transfer: s.door === 'inspo' ? s.transfer : [] },
    looks: s.door === 'guided' ? s.looks : [],
    systems: sys.map(x => ({ key: x.key, sub: x.sub || null })),
    zone_assignment: s.door === 'expert' && s.systems.length > 1 ? this.assignMap(s.systems.map(x => x.key)) : null,
    glass: this.hasGlass() ? { share: s.glass, appearance: g.appearance, tint: g.colour, contrast: s.contrast } : null,
    existing_windows: s.windowsAnswered || s.windows !== 'keep' ? s.windows : null, // null = the windows question was not answered
    specs: sys.reduce((o, x) => { o[x.key] = sp(x.key); return o; }, {}),
    swatches: s.swatch,
    colours: {
      palette: s.palette,
      primary: col(s.c1) || (pal ? { hex: pal.c[0], code: null } : null),
      secondary: col(s.c2) || (pal ? { hex: pal.c[1], code: null } : null),
      tertiary: col(s.c3), ral: s.ral || null
    },
    finish: s.finish, pattern: s.pattern,
    highlight: { entrance: s.hlEntrance, crown: s.hlTop },
    avoid: s.avoid, notes: s.notes || '',
    disclaimer_accepted: s.disclaimer
  };
}
```

Change the label above the JSON on the results screen to "Brief sent to the design server".

**6. `reviewRows()`.** Rows, in order: Building (type, subtype, floors) · Investment · Photo · Scope (with makeover depth and clear-away) · Inspiration (Door 1 only) · Materials (Guided and Expert) · Glass (only when glass: share, look, tint, system, windows) · Colour and finish · Avoid · Notes. Each Edit link jumps by stage: `steps.findIndex(x => x.stage === stage)`. Under the rows, show the existing guard notes; the windows note appears only when `windows === 'keep'`. Then the disclaimer toggle.

**Checks**

- [ ] In each door the progress bar shows the step counts from the target-flow tables.
- [ ] In Guided, leaving out the "Sleek glass" look skips the glass step in both directions; picking it again brings the step back.
- [ ] Continue on the start step stays disabled until a subtype is picked.
- [ ] "View AI input" shows valid BriefV1 JSON for every door, with no `undefined` values.
- [ ] Every Edit link on the review screen lands on the right step.

## Phase 5 · Inspiration reel, reactions and the reference photo

After this phase the four inspiration images appear on the dislikes step, every heart or "Not this" reaches the backend, and the inspiration photo is read by the server instead of a timer.

> **Updated Nov 2026.** Cards now take the photo's own aspect ratio (no 3:2 crop), show the style and material swatches from `reel_planned`, open a lightbox with a before/after slider against the user's photo (Escape closes, arrow keys step through ideas), and form a 2 × 2 grid on wide screens or a swipeable row on phones. See `reelB`, `reelLbView` and the `isReel` / `lb` templates in `index.html`

> **Updated Nov 30, 2026.** The reel starts at photo upload, not on the dislikes step: `reelB('photo')` sits under the photo card on every door's photo step and shows four cards over the user's blurred photo at once, before `reel_planned` even arrives, each replaced by its image as it lands. The page scrolls them into view once per new photo. The column count comes from the real column width and the photo's shape (`geo()`, `reelCols()`): 4 across when they stay readable, otherwise 2, never 3; phones keep the swipeable row. Every reel block ends with "Show me 4 more ideas" (`POST /reel/more`). The lightbox puts the image beside its details on landscape screens 1000 px and wider..

**1. State.** Add to `fresh()`: `reel: [], referenceId: null, refRead: null`. Each reel item is `{ id, label, summary, url, status, reaction }`, where `status` is `'planned'`, `'ready'` or `'failed'` and `reaction` is `'like'`, `'not'` or `null`.

**2. Events.**

```js
case 'reel_planned':
  this.setState(st => ({ reel: (d.items || []).map(it => ({
    id: it.reel_id, label: it.label, summary: it.summary, url: '', status: 'planned',
    reaction: (st.reel.find(r => r.id === it.reel_id) || {}).reaction || null
  })) }));
  break;
case 'reel_ready':
  this.setState(st => ({ reel: st.reel.map(r => (r.id === d.reel_id ? Object.assign({}, r, { url: d.url, status: 'ready' }) : r)) }));
  break;
case 'reel_failed':
  this.setState(st => ({ reel: st.reel.map(r => (r.id === d.reel_id ? Object.assign({}, r, { status: 'failed' }) : r)) }));
  break;
case 'reference_read':
  this.setState({ refState: 'done', referenceId: d.reference_id, refRead: d, refPal: d.palette || [] });
  break;
```

**3. Reactions.** A second tap on the same button clears it.

```js
react(id, reaction) {
  const s = this.state, cur = (s.reel.find(r => r.id === id) || {}).reaction, next = cur === reaction ? null : reaction;
  this.setState(st => ({ reel: st.reel.map(r => (r.id === id ? Object.assign({}, r, { reaction: next }) : r)) }));
  if (s.sessionId) this.api.react(s.sessionId, id, next).catch(() => this.toast('Could not save that reaction.'));
}
```

**4. The reel block.** Add `'isReel'` to `KINDS`, then this builder. `ctx` is `'step'` on the dislikes step and `'results'` on the results screen, where each ready image also offers "Use this design".

```js
reelB(ctx) {
  const s = this.state, items = s.reel.filter(r => r.status !== 'failed');
  const head = ctx === 'results'
    ? { part: 'Four other directions for your building' }
    : H('', 'Which of these feel right?', 'Four different directions on your own building. Your taps shape the final designs.');
  return B(Object.assign({
    key: 'reel-' + ctx, isReel: true, hasItems: items.length > 0, empty: !items.length,
    emptyText: s.photo ? 'Your first ideas are on their way…' : 'Add a photo to see first ideas on your building.',
    items: items.map(r => {
      const like = r.reaction === 'like', nope = r.reaction === 'not';
      return {
        label: r.label, summary: r.summary, img: r.url, hasImg: !!r.url, pending: !r.url, statusText: 'Drawing on your photo…',
        liked: like ? 'true' : 'false', noped: nope ? 'true' : 'false',
        likeBg: like ? INK : 'transparent', likeInk: like ? CR : INK, nopeBg: nope ? INK2 : 'transparent', nopeInk: nope ? CR : INK,
        bd: like ? INK : 'rgba(41,28,14,.12)',
        onLike: () => this.react(r.id, 'like'), onNope: () => this.react(r.id, 'not'),
        showUse: ctx === 'results' && !!r.url, onUse: () => this.adopt(r.id)
      };
    })
  }, head));
}
```

In the template, inside the blocks loop, next to the other kinds:

```html
<sc-if value="{{ b.isReel }}">
  <sc-if value="{{ b.empty }}"><p style="margin:0; padding:14px 16px; border-radius:14px; background:rgba(255,255,255,.45); font:500 13.5px/1.5 Switzer, Helvetica, Arial, sans-serif; color:#6E473B;">{{ b.emptyText }}</p></sc-if>
  <sc-if value="{{ b.hasItems }}">
    <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(min(100%, 220px), 1fr)); gap:10px;">
      <sc-for list="{{ b.items }}" as="r">
        <div style="display:flex; flex-direction:column; border-radius:18px; overflow:hidden; background:#EFE6D8; border:1.5px solid {{ r.bd }};">
          <div style="position:relative; aspect-ratio:3 / 2; background:#ddd1bf;">
            <sc-if value="{{ r.hasImg }}"><span role="img" aria-label="{{ r.label }}" style="position:absolute; inset:0; background:url({{ r.img }}) center / cover no-repeat; animation:tcFade .4s ease both;"></span></sc-if>
            <sc-if value="{{ r.pending }}"><span style="position:absolute; inset:0; display:grid; place-items:center; font:500 12.5px/1.4 Switzer, Helvetica, Arial, sans-serif; color:#6E473B;">{{ r.statusText }}</span></sc-if>
          </div>
          <div style="display:flex; flex-direction:column; gap:8px; padding:10px 12px 12px;">
            <span style="font:600 14px/1.25 Switzer, Helvetica, Arial, sans-serif;">{{ r.label }}</span>
            <span style="font:400 12.5px/1.4 Switzer, Helvetica, Arial, sans-serif; color:#6E473B;">{{ r.summary }}</span>
            <div style="display:flex; flex-wrap:wrap; gap:6px;">
              <button type="button" aria-pressed="{{ r.liked }}" onClick="{{ r.onLike }}" style="min-height:44px; padding:0 14px; border-radius:999px; border:1px solid rgba(41,28,14,.34); background:{{ r.likeBg }}; color:{{ r.likeInk }}; font:500 13px/1 Switzer, Helvetica, Arial, sans-serif; cursor:pointer;">Feels right</button>
              <button type="button" aria-pressed="{{ r.noped }}" onClick="{{ r.onNope }}" style="min-height:44px; padding:0 14px; border-radius:999px; border:1px solid rgba(41,28,14,.34); background:{{ r.nopeBg }}; color:{{ r.nopeInk }}; font:500 13px/1 Switzer, Helvetica, Arial, sans-serif; cursor:pointer;">Not this</button>
              <sc-if value="{{ r.showUse }}"><button type="button" onClick="{{ r.onUse }}" style="min-height:44px; padding:0 14px; border:0; border-radius:999px; background:#F5B357; color:#1F150A; font:600 13px/1 Switzer, Helvetica, Arial, sans-serif; cursor:pointer;">Use this design</button></sc-if>
            </div>
          </div>
        </div>
      </sc-for>
    </div>
  </sc-if>
</sc-if>
```

**5. Reference photo, read by the server.**

- `pickInspo(k)` keeps setting the gallery image, then calls `this.api.galleryReference(sid, k)` after `ensureSession()`. The `INSPO` key is the gallery id.
- In `loadImg()`, the `which === 'ref'` branch uploads with `toUploadBlob()` and `api.uploadReference()`.
- Delete both `this.later(() => this.setState({ refState: 'done' }), …)` timers; `reference_read` sets the state now, and the mock emits it.
- The "What our AI sees" panel reads `refRead`: style, systems (names from `SYS`), finish and pattern.
- `sysList()` for Door 1 returns `refRead.systems` when present, else the chosen `INSPO` preset's systems, else an empty list. It no longer invents ACP plus glass for an unread upload. `hasGlass()` is also true when `refRead.has_glass` is.

**Checks**

- [ ] In mock mode, four reel cards appear on the dislikes step, fill in one by one, and keep their reactions after going back and forth.
- [ ] Each tap on Feels right or Not this sends one `POST /reactions`; a second tap sends `reaction: null`.
- [ ] A failed reel image disappears and the others stay.
- [ ] Uploading an inspiration photo shows the reading state until `reference_read` arrives, then the extracted palette and systems.

## Phase 6 · Final designs, results, estimate and HD download

After this phase the results screen shows real renders as each one passes the checks, the estimate comes from the measured photo, and the user can download an HD image. The timer-driven `generate()` survives only inside the mock.

**1. State and status text.** Add to `fresh()`: `finals: {}, serverEst: null, hdBusy: false`. Each `finals[variant]` is `{ status, url, preview, products, attempt }`, keyed by the `VARS` keys (`modern`, `contemporary`, `minimalist`, `premium`).

```js
const STATUS_TEXT = { queued: 'Waiting to start', rendering: 'Rendering', checking: 'Checking materials and windows', retrying: 'Improving a detail', ready: 'Ready', preview: 'Preview ready', failed: 'Could not render' };
```

**2. Events.**

```js
case 'final_status':
  this.setState(st => ({ finals: Object.assign({}, st.finals, { [d.variant]: Object.assign({}, st.finals[d.variant], { status: d.status, attempt: d.attempt }) }) }));
  break;
case 'final_ready':
  this.setState(st => ({ finals: Object.assign({}, st.finals, { [d.variant]: { status: d.preview ? 'preview' : 'ready', url: d.url, preview: !!d.preview, products: d.products || [] } }) }));
  break;
case 'estimate_ready': this.setState({ serverEst: d }); break;
case 'hd_ready': this.setState({ hdBusy: false }); this.download(d.url, 'terucon-' + d.variant + '.jpg'); break;
```

When a `PATCH` response lists variants in `rerender`, set each one's status to `'queued'` but keep its old `url`, so the user still sees the previous image while the new one renders. Its label adds " · Updating…" until the new `final_ready` arrives.

**3. `generate()`.** It now only switches to the results view and confirms the final brief:

```js
generate() {
  const n = this.steps().length;
  this.setState({ step: n, maxStep: n, done: true, view: 'after', variant: 0, showJson: false, quote: false, sent: false });
  this.syncBrief('review', true);
}
```

Delete the timer loop. `genStages()` becomes one line per variant: its name and its `STATUS_TEXT`.

**4. `renderVals()`.**

- `anyReady` is true when some `finals[k].url` exists. ~~Show the generating section while `isRes && !anyReady`~~ **Updated Nov 30, 2026:** the results section shows at once. A progress strip counts the designs still drawing, the large view and each thumbnail show the user's blurred photo with a scan line until their design lands, and the large view follows the first ready design until the user picks one (`variantPicked`).
- **Updated Nov 30, 2026, layout:** the live-preview pane is hidden on the results screen (`L.asideDisp`), so the results use the full width. From 1000 px up, the design sits on the left, as tall as the screen allows in the photo's own shape and pinned while the side scrolls; the four designs, estimate and actions sit beside it (4 thumbnails across when the side column is 600 px or wider, otherwise 2). Below 1000 px everything stacks. Screens 2200 px and wider use a 1880 px page instead of 1520 px (`maxW`).
- On the results screen, `blocks` is `[this.reelB('results')]` unless the quote form is open. The reel stays visible while the finals arrive, and each image offers "Use this design".
- **Updated Dec 9, 2026, "Our choice":** until a design has a picture, its card and the large view show the first idea of that style (`ourChoice()`: has a `url`, not `preview`, not failed, `reaction` not `'not'`), marked "Our choice"; the design replaces it in place. Ideas standing in above are left out of the reel block below. This needs `style` on every reel item (`reel_planned` and the session snapshot send it). Download HD and the quotation use the design on screen (`this.requestHd(variant)`). The blurred photo remains only for a card with no idea. See `docs/v3/decisions.md` D11.
- Main image and thumbnails come from `finalView(k)` instead of `this.im('result-' + k)`:

```js
finalView(k) {
  const f = this.state.finals[k] || {};
  if (f.url) return { img: f.url, hasImg: true, isPh: false, hasPh: false, canCopy: false, ph: '' };
  if (MOCK && !f.status) return this.im('result-' + k);
  return { img: '', hasImg: false, isPh: true, hasPh: true, ph: STATUS_TEXT[f.status || 'queued'], canCopy: false };
}
```

- The image label adds " · Preview" when `preview` is true. Each thumbnail's subline shows its status until it is ready.
- `res.desc` names the products when `finals[k].products` is not empty, for example "Built from Naxian White ACP (TIPL-SB826) and grey semi-structural glazing". Otherwise keep today's sentence.

**5. Estimate.** Server first, client as fallback:

```js
estView() {
  const s = this.state, d = s.serverEst, units = this.props.units || 'sq ft';
  if (!d) { const e = this.est(); return { range: inrRange(e.lo, e.hi), areaLabel: 'Facade area ~' + n0(units === 'm²' ? e.m2 : e.sqft) + ' ' + units, note: 'Rough figure until your photo is measured', lines: e.lines }; }
  return {
    range: inrRange(d.low_inr, d.high_inr),
    areaLabel: 'Facade area ~' + n0(units === 'm²' ? d.area_m2 : d.area_sqft) + ' ' + units + ' · measured from your photo',
    note: (s.budgetUnsure ? 'Best-fit level' : TIER[this.tier()]) + ' · supply and installation, GST included',
    lines: (d.lines || []).map(l => ({ label: l.label, sub: l.sub, amt: inrRange(l.low_inr, l.high_inr) }))
  };
}
```

In `est()`, delete the signage and lighting lines.

**6. HD download.** Add a "Download HD" button beside "Save design". It sets `hdBusy`, shows "Preparing HD…" in its label, and calls `this.api.hd(sid, VARS[s.variant][0])`. `hd_ready` calls:

```js
download(url, name) {
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener'; a.target = '_blank';
  document.body.appendChild(a); a.click(); a.remove();
}
```

Browsers ignore `download` for images on another domain and open them in a new tab instead; that is acceptable.

**7. Smaller updates.**

- "Save design" stores `{ sessionId, variant, brief: this.brief(), finals }` instead of the old payload.
- "Edit my choices" keeps going to the review step. Pressing Create again sends the new brief; the server re-renders only what changed.
- `adopt(id)` clears `finals`, keeps the results view and calls `this.api.adopt(sid, id)`.

**Checks**

- [ ] In mock mode, Create shows the generating panel with four status lines, then the first image replaces it while the other three keep their status text.
- [ ] A `final_ready` with `preview: true` shows the "Preview" label.
- [ ] The estimate switches from "Rough figure" to "measured from your photo" when `estimate_ready` arrives.
- [ ] Changing a colour from "Edit my choices" keeps the old images visible, marked as updating, until the new ones arrive.
- [ ] Download HD saves or opens the image.

## Phase 7 · Catalogue, real shades and swatches

After this phase every colour the user can pick is a real Terucon shade, the swatch picker in the Expert door appears, and systems Terucon does not sell are hidden. The static lists stay in the file as the offline fallback.

**1. Catalogue shape.** `GET /catalogue` returns the shape the existing swatch block already reads (`cat.systems[].products[]` with `id`, `name`, `type`, `hex`, `img`), plus shades and palettes:

```json
{
  "version": "2026-11-20",
  "systems": [
    { "key": "acp", "products": [
      { "id": "TIPL-SB826", "name": "Naxian White", "type": "ACP · solid", "hex": "#D7D1C7", "img": "https://…/sb826.jpg", "tier": 1 }
    ] },
    { "key": "glass", "products": [] }
  ],
  "shades": {
    "acp": [{ "code": "TIPL-SB826", "name": "Naxian White", "hex": "#D7D1C7" }, { "code": "TIPL-SB2006", "name": "Gun Metal", "hex": "#3E3C3D" }]
  },
  "palettes": [
    { "k": "charcoal", "l": "Charcoal & champagne", "s": "Deep grey, soft gold", "c": ["#3E3C3D", "#C9B48D"], "codes": ["TIPL-SB2006", null], "systems": ["acp", "aluminium"] }
  ]
}
```

**2. Load it once.** In `componentDidMount()`:

```js
this.api.catalogue().then(cat => {
  this.setState({ cat });
  try { localStorage.setItem('terucon.catalogue', JSON.stringify(cat)); } catch (e) {}
}).catch(() => {
  try { const c = JSON.parse(localStorage.getItem('terucon.catalogue') || 'null'); if (c) this.setState({ cat: c }); } catch (e) {}
});
```

The mock returns a small catalogue built from today's `SHADES` and `PALETTES`, so mock mode exercises the same code.

**3. Shades per material.** Each colour slot belongs to a solid system: slot 1 to the first non-glass system, slot 2 to the second, slot 3 to the third, which matches how `colourFor()` already indexes them.

```js
slotSystem(slot) {
  const solid = this.sysList().filter(x => x.key !== 'glass');
  return (solid[['c1', 'c2', 'c3'].indexOf(slot)] || solid[0] || {}).key || null;
}
shadesFor(key) {
  const c = this.state.cat, list = c && c.shades && key && c.shades[key];
  return list && list.length ? list.map(x => [x.name, x.hex, x.code]) : SHADES;
}
```

- `shadesB()` lists `this.shadesFor(this.slotSystem(s.slot))` instead of `SHADES`.
- `pickShade(hex, name, code)` stores `{ hex, name, code }`, and `shadesB()` passes the code through, so `brief()` sends catalogue codes.
- Palettes come from `cat.palettes`, keeping only those whose `systems` include the main system; fall back to `PALETTES`. When a palette is picked, `brief()` sends its `codes` beside its hex values.
- The RAL note changes to "We’ll use the closest Terucon shade to RAL …". The server does that mapping; the local `RAL` table stays only for the preview colour.

**4. Swatches.** The Expert swatch block in `details3` already reads `cat.systems`, so it appears once the catalogue loads. No change beyond confirming it renders.

**5. Hide what is not sold.** When `cat` is loaded, filter the intro's system rail, the Expert system cards (`SYS_KEYS`) and the Guided looks (`LOOKS`, through each look's `sys`) to systems present in `cat.systems`. This keeps Terucon's catalogue the single source of truth, as its spec requires.

**Checks**

- [ ] With the catalogue loaded, picking ACP in Guided and opening custom shades shows only ACP shades, each with its code.
- [ ] The Expert swatch strip appears in `details3` and a picked swatch appears in the brief's `swatches`.
- [ ] Removing a system from the mock catalogue hides its card in the intro rail, the Guided looks and the Expert systems.
- [ ] With the backend down and a cached catalogue, the same lists still appear.

## Phase 8 · Quotation page

After this phase every engineering, brand and city question lives on the quotation page, and the request reaches the backend with the chosen design attached.

**1. State.** `tb` and `brands` stay in `fresh()` as they are. Add `city: ''` and `metalBase: 'al'`. Phase 3 already removed `dims.city`.

**2. `quoteBlocks()`**, in this order:

1. The heading and note that exist today.
2. `...this.tierB()`, pre-filled from the investment tier exactly as now. It is no longer called from any design step.
3. Metal base chips (`BASE_METAL`), only when a metal system is in `sysList()`, writing `metalBase`.
4. Preferred brand chips per chosen system (`BRANDS`, with "Let Terucon pick" first), writing `brands`.
5. City, as an `isFields` block writing `city`.
6. The contact fields and send button that exist today.

**3. Sending.** Keep today's check (a name and a 10-digit mobile number), then:

```js
async sendQuote() {
  const s = this.state, t = this.tier();
  const boq = Object.keys(TB_AUTO).reduce((o, k) => { o[k] = s.tb[k] || TB_AUTO[k][t]; return o; }, Object.assign({}, s.tb));
  const body = {
    variant: VARS[s.variant][0], contact: s.contact, city: s.city || null, boq, brands: s.brands,
    metal_base: this.sysList().some(x => x.key === 'metal') ? s.metalBase : null
  };
  try {
    const sid = await this.ensureSession();
    await this.api.quote(sid, body);
    this.setState({ sent: true, quote: false });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (e) { this.toast('Your request did not go through. Please try again.'); }
}
```

The button shows "Sending…" while the request runs, and a second tap is ignored. The thank-you panel that exists today stays.

**Checks**

- [ ] No engineering, brand, metal-base or city question appears before the results screen in any door.
- [ ] The BOQ chips are pre-filled from the investment tier, and an override is sent instead of the default.
- [ ] A failed send keeps every typed value in the form.
- [ ] A successful send shows the thank-you panel once, even after a double tap.

## Testing and definition of done

The integration is done when every door runs end to end in mock mode and against the dev backend, at three screen widths, with the network failing at any step. There is no test framework in the file, so testing is a scripted manual pass; add Playwright later if the page moves into a repo with a build.

**Run-through, once per door, in mock mode and then against the dev backend**

1. Open the page, pick the door, choose type, subtype and a tier. Confirm `PATCH /brief` with `stage: "start"`.
2. Upload a photo. Confirm the upload starts before Continue, the floors pre-fill, and the outline appears.
3. On scope, draw one brush stroke and one box. Confirm `POST /mask` on Continue and the `mask_id` in the next brief.
4. Pick materials, glass and colours. Confirm the glass step appears only when glass is chosen.
5. Reach the dislikes step. Confirm `start_finals: true` was sent and the four reel cards fill in. Tap a heart and a "Not this".
6. Review: confirm every Edit link works and Create stays disabled until the disclaimer is ticked.
7. Results: confirm statuses, images arriving one by one, the measured estimate, "Use this design" on a reel image, and Download HD.
8. Request a quotation, and confirm the body sent and the thank-you panel.

**Failure drills**

- Turn the network off at steps 1, 2, 5 and 7 in turn. Each time a toast appears, nothing freezes, and turning the network back on resumes the flow.
- Reload during step 5 and during results. The session, reel and finals come back from the snapshot.
- Paste a link to a photo on another site. The "save and upload" message appears.

**Screens.** Check at 375 px (phone layout, preview bar and fixed bottom nav), 768 px, and 1280 px (split layout with the sticky preview), the three layouts `renderVals()` switches between.

**Definition of done**

- [ ] All eight phases' checks pass.
- [ ] The console shows no errors or warnings in any door, in mock mode or live.
- [ ] No API key, model name or prompt text appears anywhere in `index.html`.
- [ ] "View AI input" shows valid BriefV1 JSON for each door.
- [ ] New buttons reach 44 px tall and carry `aria-pressed` where they toggle.
- [ ] The audit's cut questions are gone and its added questions are present.
- [ ] Mock mode still works with the meta tag empty, so designers can demo without the backend.

## Open questions

None of these block Phases 1 to 8 in mock mode, but each must be answered before going live.

- [ ] **Backend team:** the API base URL per environment, and which frontend origins CORS should allow.
- [ ] **Backend team:** confirm anonymous session tokens are enough, or whether quotes need a phone OTP.
- [ ] **Backend team:** confirm the estimate totals include GST, as the result screen will say.
- [ ] **Terucon:** the exact disclaimer sentence from page 8 of the TIPL Digital Studio Framework.
- [ ] **Terucon:** keep three doors, or merge into the single 9-step flow its framework describes.
- [ ] **Terucon:** confirm signage and night lighting are dropped, since its framework lists both.
- [ ] **Terucon:** confirm whether Aludecor, Alucobond and Viva stay in the preferred-brand list.
- [ ] **Terucon:** the launch catalogue: products, shades with codes, palettes, and which systems are sold.
- [ ] **Product:** whether saved designs need accounts, or stay in the browser as today.
