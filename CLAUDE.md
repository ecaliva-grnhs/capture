# CLAUDE.md

Guidance for future Claude Code sessions working in this repo. Read this first,
then `README.md` (user-facing setup) and `supabase/schema.sql` (the database
contract). This file documents how the system fits together, how it ships, and
the conventions to keep.

## What this is

**Thought Capture** — a personal, single-user thought-capture app. You jot a
thought (from an Apple Shortcut or the installable PWA); Claude auto-tags it and
writes a one-line summary; Voyage embeds the body for semantic search. The UI is
a reverse-chronological feed with hybrid (semantic + keyword) search and tag
filtering.

It also hosts the **Archive** (`/archive`): drop a flatbed scan of cards,
photos or tickets and every item on it is detected and cut out in the browser
as its own transparent PNG; Claude reads what is printed on each one
(identify), researches it with web search (research), and the cutouts are
kept in Supabase Storage with their metadata. See [Archive](#archive).

- **Live:** https://capture-sage-two.vercel.app
- **Deploy:** Vercel auto-deploys from `main` (see [Deploy flow](#deploy-flow)).
- **Repo:** `ecaliva-grnhs/capture`

## Stack

- **Next.js 15 (App Router)** on Vercel — **plain JavaScript, not TypeScript**,
  ESM throughout (`"type": "module"` in `package.json`).
- **Supabase** (Postgres + `pgvector` + `tsvector`) — the only datastore. The
  schema is already applied to the live project.
- **Claude API** (`@anthropic-ai/sdk`) — auto-tagging + summary.
- **Voyage AI** — text embeddings (Anthropic ships no embeddings endpoint).
- **React 18**, no component framework, no CSS framework (hand-written
  `app/globals.css`).

## Architecture

### Write path (ingest)

```
Apple Shortcut / PWA
      │  POST /api/entries  { body, source?, url? }   x-capture-token: <TOKEN>
      ▼
requireCaptureToken → rate limit → parse/validate payload
      ▼
createEntry (lib/ingest.js)
      ├─ dedupe: sha256(body) within DEDUPE_WINDOW_SEC → collapse to existing
      ▼
enrich (lib/enrich.js) — Promise.allSettled, settled independently:
      ├─ autoTag (lib/anthropic.js)  → tags[] + summary   (forced tool call)
      └─ embed   (lib/embeddings.js) → 1024-dim vector
      ▼
insert into Supabase `entries` (needs_enrichment = true if either arm failed)
```

**The core invariant: a capture is never lost to a third-party outage.**
`enrich()` never throws — a failed arm degrades to `null` and the row is flagged
`needs_enrichment`, to be repaired later by the backfill pass. The insert always
runs; the only way to lose a thought is Postgres itself being unreachable, which
answers `503` so the client retries. If the *network* is down, the PWA writes the
thought to an IndexedDB outbox and replays it on reconnect.

### Read path

- **Feed** — `GET /api/entries`, reverse-chron, tag-filtered (AND), cursor-paged
  on `created_at`.
- **Search** — `GET /api/search`, hybrid. The query is embedded (semantic) *and*
  passed as text (full-text); the two rankings are fused with Reciprocal Rank
  Fusion inside `search_entries()` in Postgres. Degrades to full-text if
  embedding is unavailable (`semantic: false` in the response), and to pure
  vector if there are no lexical hits.
- **Tags** — `GET /api/tags`, filter-aware counts for the chips.

### Repair path

- `GET|POST /api/maintenance/backfill` re-enriches rows where
  `needs_enrichment = true OR embedding IS NULL`, a small batch per call,
  reporting `remaining`. Run by the Vercel cron (see below) and callable
  manually.

## Archive

Everything under `lib/scan/` is **pure JS over RGBA buffers, no dependencies**,
so the same code runs in the browser (from a canvas `ImageData`) and in Node
tests (from `tests/helpers/png.js`, a tiny PNG codec). Keep it that way: no
DOM, no Node APIs in `lib/scan/`.

### Detection (`lib/scan/segment.js`)

`segmentScan(image)` → `{ items: [{ id, bbox, quad, angle, width, height }] }`
in full-resolution pixels. Pipeline: downscale to ~700px → bed colour = median
of the border band (items often touch the edge) → threshold → opening (kills
hairs and the dark lid line along the scan edge; the erosion treats the world
outside the image as background so edge lines die) → closing → connected
components → `refineBlob` → `applySizePrior` → `dropNested` → reading order.

- **`refineBlob`** fills each blob's interior holes (fat pockets or specks;
  thin pockets are gaps between items and stay open), measures *boxiness*
  (hull area / min-area-rect area — robust to pale card interiors, unlike
  fill ratio), and if the blob is not boxy, or might be flush neighbours,
  erodes until a neck breaks, reconstructs each piece geodesically, and
  accepts the split only if the pieces are boxy and account for the parent.
- **`applySizePrior`** — sheets of same-size cards are the common case. When
  ≥3 items share a size, stacked fragments whose union is one unit are
  merged (a pale card whose middle vanished) and items that are a whole grid
  of units are cut into units (cards lying flush with no visible seam).
- Tunables are in `SEGMENT_DEFAULTS`; `tests/scan.test.js` asserts 9/9 cards
  on `tests/fixtures/card-sheet.png` (the beaded/painted art-card sheet). Run
  it after any change — it is the regression guard for the whole pipeline.

### Cutout (`lib/scan/extract.js`)

`extractItem(image, item, { pad, cornerRadius, maxSize })` de-rotates the
rectangle with bilinear sampling and makes everything outside it transparent.
`lib/scan/zip.js` is a store-only ZIP writer for "download all".

**File names** (`itemFileName`): `Last-First_Year_Team_Brand.png`, e.g.
`Smith-Ozzie_1988_Cardinals_Topps.png`. Subject is written Last-First with
suffixes kept (`Griffey-Ken-Jr`); 1-word or 5+-word subjects stay in order;
missing fields are skipped; punctuation is dropped, spaces become hyphens.
Falls back to the title, then `item-03.png`. The workbench de-duplicates
within a sheet (`_2`), and identify-by-id updates a saved item's download
name (`filename`), not its storage path. `safeName` on the server keeps
case and underscores.

### Identify / research (`lib/archive/`)

- `identify.js` — Claude vision with **structured output** (`output_config.format`
  JSON schema, `IDENTIFY_SCHEMA`): title, subject, year, brand, set, number,
  team, position, sport, transcribed text, condition, tags, confidence. The
  prompt says *transcribe, don't guess*; nulls are honest.
- `research.js` — same, plus the `web_search_20260318` server tool; resumes
  `pause_turn` up to 4 times; returns identification, origin, rarity, value
  estimate and sources. The two together are the "bonus" and "bonus bonus".
- Both go through `client.js` (`getArchiveClient`, Opus 5.5 by default via
  `ARCHIVE_MODEL`, 55 s timeout, server-side refusal fallback). Both accept an
  injected `client` for tests (`tests/archive.test.js`). Forced `tool_choice`
  is **not** available on Opus 5.5 — that is why these use structured output
  rather than the forced tool call `lib/anthropic.js` uses on Haiku.
- `items.js` — one row in `collection_items` + one PNG in the private
  `archive` storage bucket per cutout; list/get responses carry 1-hour signed
  URLs so the browser never holds a storage credential.

### Browser flow (`components/archive/ScanWorkbench.jsx`)

Decode (`createImageBitmap`, capped at 4000px) → `segmentScan` → render each
cutout to a canvas → PNG blob. Identify/research send a ≤1600px JPEG of the
cutout; save sends the full PNG as base64. All on the main thread (≈1 s for a
9-up sheet); a worker is the obvious next step if scans get huge.

**Crop editing.** `detected` (the item list) is editable state: tapping an
outline selects it and shows corner handles (resize in the item's own
rotated frame, so it stays a rectangle), a draggable body (move) and a
rotate handle; the edit bar has a numeric angle, Straighten, Reset (back to
the detector's quad), Remove crop, and Add crop (a unit-sized rectangle at
the centre). The geometry is in `lib/scan/edit.js` (pure, tested in
`tests/edit.test.js`). A commit re-cuts just that item via `renderCutout`
and clears its `saved` flag, so a re-cropped item can be saved again (as a
new row; the old one is not replaced).

### Collection (`components/archive/CollectionGrid.jsx`)

Filter menus come from `/api/archive/facets` (only values that exist are
offered), plus a debounced search box and a sort menu; every change
re-queries the list (offset-paged). Hover a tile for a quick delete and a
select checkbox; "Select" mode shows a sticky bulk bar (set a field, add
tags, identify, delete) that calls the bulk `PATCH`/`DELETE` on
`/api/archive/items`. "Edit" in an open tile is an inline form for the
identification fields, tags and notes (single-item `PATCH`).

## Security model

- **Fails closed.** Every route except `GET /api/health` requires `CAPTURE_TOKEN`
  (`lib/auth.js`, constant-time compare). If the token env var is unset,
  `required()` throws `503` and writes are refused — "single user, no auth" means
  no accounts, **not** an open database.
- The Supabase **service-role key bypasses RLS**, so `CAPTURE_TOKEN` is the real
  access control. The service-role key is server-only and never reaches the
  browser (`lib/supabase.js` runs on the server exclusively).
- Token is accepted as `x-capture-token: <TOKEN>` **or** `Authorization: Bearer
  <TOKEN>`. The cron endpoint additionally accepts `CRON_SECRET` (Vercel Cron can
  only issue a GET with a bearer token).
- Only `http(s)` URLs are storable (`lib/validate.js#safeUrl`) — the feed renders
  `url` as a link, so other schemes (`javascript:`) are rejected.
- `lib/http.js` ensures only `ApiError` messages reach the client; everything
  else is logged server-side and returned as a generic `500`.
- **Rate limiting lives in Postgres** (`check_rate_limit` RPC), not process
  memory — serverless instances don't share state. Fails *open* so a broken
  limiter never blocks a capture.

## Endpoints

All require the capture token except `GET /api/health`. Handlers live under
`app/api/**/route.js`; all are `runtime = 'nodejs'`, `dynamic = 'force-dynamic'`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/entries` | Ingest a thought (Shortcut/PWA). `201` new, `200` deduped. |
| `GET` | `/api/entries?tag=&limit=&before=` | Reverse-chron feed; repeat `tag` for AND; `before` is a `created_at` cursor. |
| `PATCH` | `/api/entries/:id` | Edit. Changing `body` re-enriches; explicit `tags`/`summary` override. |
| `DELETE` | `/api/entries/:id` | Remove an entry. |
| `GET` | `/api/search?q=&tag=&limit=&offset=` | Hybrid semantic + full-text search. |
| `GET` | `/api/tags?tag=` | Filter-aware tag counts. |
| `GET|POST` | `/api/maintenance/backfill?limit=` | Repair degraded entries (cron + manual). |
| `POST` | `/api/archive/items` | Save a cutout `{ image: <base64 png>, filename?, meta?, … }`. `201`. |
| `GET` | `/api/archive/items?limit=&offset=&sort=&q=&tag=&category=&sport=&brand=&team=&subject=&year=&set=&position=` | Collection with signed image URLs. `sort`: `newest` (default), `oldest`, `title`, `player`, `brand`, `year`, `year-desc`. Exact-match filters on `meta` fields; `q` is a substring search over title/player/team/brand/set/notes. Offset-paged (`nextOffset`). |
| `PATCH` | `/api/archive/items` | Bulk edit `{ ids, title?, category?, notes?, tags?, addTags?, removeTags?, meta? }`; `meta` merges per key (`null`/`''` removes). ≤200 ids. |
| `DELETE` | `/api/archive/items` | Bulk delete `{ ids }` (rows + files). |
| `GET` | `/api/archive/facets` | Distinct values + counts for sport/brand/team/subject/year/set/position, category and tag (drives the filter menus). |
| `GET|PATCH|DELETE` | `/api/archive/items/:id` | Read / edit (`title`, `tags`, `meta`, `research`, `notes`) / remove (row + file). |
| `POST` | `/api/archive/identify` | `{ image }` or `{ id }` → what is printed on the item (Claude vision). |
| `POST` | `/api/archive/research` | `{ image, metadata? }` or `{ id }` → what it is, rarity, value, sources (Claude + web search). |
| `GET` | `/api/health` | **Unauthenticated.** Lists missing required env var *names* only. |
| `GET` | `/manifest.webmanifest` | PWA manifest (route handler, not a static file). |

## Environment variables (names only — never commit values)

Defined and validated in `lib/env.js`. `.env.example` is the template; local dev
uses `.env.local`. Set the same names in the Vercel project.

**Required** (`REQUIRED_VARS`; a missing one fails closed and shows in
`/api/health`):

- `CAPTURE_TOKEN` — shared secret guarding every route.
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY` — service-role key, server-only.
- `ANTHROPIC_API_KEY`
- `VOYAGE_API_KEY`

**Optional:**

- `CRON_SECRET` — set by Vercel Cron; also accepted by the backfill route.
- `CLAUDE_MODEL` — default `claude-haiku-4-5-20251001`.
- `VOYAGE_MODEL` — default `voyage-3.5` (**1024-dim**, must match the schema).
- `ENRICH_TIMEOUT_MS` — per-call enrichment budget, default `9000`.
- `MAX_BODY_CHARS` — ingest size cap, default `20000`.
- `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_SEC` — default `60` per `60`s.
- `DEDUPE_WINDOW_SEC` — duplicate-collapse window, default `300`.
- `ARCHIVE_MODEL` — identify/research model, default `claude-opus-5-5`.
- `ARCHIVE_TIMEOUT_MS` — per-call budget, default `55000`.
- `ARCHIVE_BUCKET` — storage bucket for cutouts, default `archive`.
- `ARCHIVE_MAX_IMAGE_BYTES` — cutout upload cap, default 12 MiB.

## Database

- Single source of truth: **`supabase/schema.sql`** — idempotent, safe to re-run.
  Already applied to the live project. Run it in the Supabase SQL editor after
  changes.
- Tables `entries`, `rate_limit_hits` and `collection_items` (the archive),
  plus the private `archive` storage bucket (created by the same SQL). Key
  server-side functions:
  `search_entries()` (RRF hybrid search), `tag_counts()`, `check_rate_limit()`.
- **Embedding dimension is `vector(1024)` to match `voyage-3.5`.** Changing the
  embedding model means changing the column **and** `search_entries()` together;
  `npm test` (`tests/schema.test.js`) asserts the SQL and JS client agree.
- `body_hash` (generated) and `body_tsv` (trigger-maintained) have immutability
  constraints — see the comments in the SQL before touching them (a prior commit
  fixed a non-immutable generated column). `body_tsv` is trigger-maintained *by
  design* because `array_to_string`/`convert_to` are only `STABLE`.

## Deploy flow

- **Vercel auto-deploys every push to `main`** → https://capture-sage-two.vercel.app.
  There is no separate build/release step; a push is the deploy.
- After pushing, confirm Vercel picked it up (a new deployment tied to the commit
  SHA) and that `GET /api/health` returns `{ ok: true }` on the live URL.
- **`vercel.json`** schedules the maintenance cron: `path`
  `/api/maintenance/backfill`, `schedule` `0 9 * * *` (**once daily at 09:00
  UTC** — this is the Vercel Hobby-tier cron limit; earlier notes describing an
  "hourly" backfill are stale, the code and cron are daily). `CRON_SECRET` must
  be set in Vercel for the cron to authenticate.

## Conventions

- **Plain JS + ESM**, no TypeScript. Path alias `@/*` → repo root
  (`jsconfig.json`); use `@/lib/...` from app routes.
- **Dependency injection for testability.** `createEntry`, `enrich`, etc. accept
  their collaborators (`supabase`, `enrich`, `autoTag`, `embed`, `now`) as
  options so tests run with no network or database. Keep new logic testable the
  same way.
- **Error handling** goes through `lib/errors.js` / `lib/http.js`: throw an
  `ApiError` (or the `badRequest`/`unauthorized`/`notFound`/`tooManyRequests`/
  `unavailable` helpers) for anything client-facing; wrap handlers in `route()`.
- **Enrichment must never fail a capture.** Anything on the write path that calls
  a third party belongs behind the `enrich()` allSettled pattern, not inline in
  the request.
- **Tags** are normalized lowercase, `#`-stripped, deduped, ≤8, each ≤40 chars
  (`lib/anthropic.js#normalizeTags`, mirrored in the PATCH route).
- **Service worker is network-first for navigations** (`public/sw.js`); only
  immutable `/_next/static/*` is cache-first. A cache-first HTML shell goes stale
  on deploy and points at hashed chunks that 404 → blank screen. Don't change
  this without understanding why.
- **Client token** lives in `localStorage` (`lib/client/api.js`); the PWA prompts
  for it once via `TokenGate`. Offline captures queue in IndexedDB
  (`lib/client/outbox.js`) and replay on `online`/visibility — iOS Safari has no
  Background Sync, so the page drives the flush.
- **Commands:** `npm run dev`, `npm run build`, `npm test` (Node's built-in test
  runner, `tests/**/*.test.js`, no network/DB), `npm run lint`. Run `npm test`
  and `npm run lint` before pushing — a push to `main` is a production deploy.

## Design

Designs live in **Figma file `HbbMZ6R6dgsWt4lTNV9qa0`**, on the **"Capture App"**
page. Two directions are explored there:

- **Direction A — light / "Worklist":** light theme, worklist-style layout.
- **Direction B — dark mono:** dark, monochrome treatment.

The shipped UI (`app/`, `components/`, `app/globals.css`) is dark-themed
(`themeColor` `#0b0b0f`); reconcile against the current Figma direction before
larger UI work.

## Repo map

```
app/
  page.jsx                     feed + search + compose (client)
  archive/page.jsx             scan workbench + collection (client)
  layout.jsx                   metadata, PWA/apple-web-app config
  globals.css                  all styling (no framework)
  manifest.webmanifest/route.js
  api/
    entries/route.js           POST ingest, GET feed
    entries/[id]/route.js      PATCH, DELETE
    search/route.js            hybrid search
    tags/route.js              tag counts
    health/route.js            unauthenticated config check
    maintenance/backfill/route.js   repair pass (cron + manual)
    archive/items/route.js     POST save cutout, GET collection (filters/sort), bulk PATCH/DELETE
    archive/items/[id]/route.js GET, PATCH, DELETE
    archive/facets/route.js    filter values + counts
    archive/identify/route.js  Claude vision → printed metadata
    archive/research/route.js  Claude + web search → identification, value, sources
components/                    EntryCard, ComposeSheet, TokenGate
  archive/                     ScanWorkbench, CollectionGrid, ItemMeta
lib/
  env.js                       env access + CONFIG tunables
  auth.js                      token guards (capture + cron)
  ingest.js                    createEntry (dedupe → enrich → insert)
  enrich.js                    failure-tolerant tag+embed
  anthropic.js                 Claude auto-tag (forced tool call)
  embeddings.js                Voyage embed
  supabase.js                  server client (service-role)
  ratelimit.js                 Postgres-backed limiter
  validate.js                  payload/URL/cursor/limit parsing
  http.js / errors.js          ApiError + route() wrapper
  client/api.js                browser fetch helper + token
  client/outbox.js             IndexedDB offline queue
  client/scan.js               decode scan, render cutouts, download/zip
  scan/segment.js              item detection (pure JS, no deps)
  scan/extract.js              de-rotated transparent cutout
  scan/edit.js                 hand-edit a crop: resize/move/rotate, stays a rectangle
  scan/zip.js                  store-only ZIP writer
  archive/client.js            Claude client for archive calls
  archive/identify.js          structured-output identification
  archive/research.js          web-search research
  archive/items.js             collection_items + storage bucket
public/sw.js                   service worker (network-first navigations)
supabase/schema.sql            full DB schema (idempotent)
tests/                         node:test unit tests (no network/DB)
  fixtures/card-sheet.png      9-up sample scan for the detector tests
  helpers/png.js               tiny PNG codec for tests
vercel.json                    daily backfill cron
```
