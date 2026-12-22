# Kalun TCG — go-live (export-and-refactor, 2026-12-15)

Private launch target: `kaluntcgcollection.pages.dev`, Google sign-in,
invite-only (Thomas first), $0/month. Cloudflare is connected (full access;
Pages project `kaluntcgcollection`, D1 `tcgcollection-db`, old Worker
`cf-pages-worker-d1-app`). Nothing here is deployed yet and no GitHub
writes have been made.

## What's here
- `src/worker.js` — Cloudflare Worker API (plain JS, no build step)
- `src/lib.js` — pure logic (condition factors, allowlist, import matching, CSV)
- `schema.sql` — D1 schema: users+identities (provider-agnostic), sessions,
  allowlist, portfolios (order/lock), holdings (card+portfolio+condition+finish+qty;
  finish '' = default finish, else a `prices.sub_type` name),
  catalogue sets/cards (TCGplayer productId key, single/sealed/other),
  prices + price_history, graded_snapshot (dated Dec 8–9 2026), imports + undo
- `scripts/ingest.mjs` — TCGCSV catalogue/price ingestion (local, chunked SQL)
- `public/` — live frontend (below)
- `migrations/001-holdings-finish.sql` — one-time rebuild adding holdings/
  import_items finish to a DB created before it (see Finish section)
- `migrations/002-price-history-all-cards.sql` — one-time rebuild to
  compact all-card daily price history (see Price history section);
  **not yet applied** — resume job applies it after the D1 reset
- `test/` — `node --test` (47 tests: lib + showcase + finish/migration/
  worker + compact history)
- `functions/api/[[path]].js` — Pages Functions adapter serving `/api/*`
  on the pages.dev origin (Worker routes can't attach to `*.pages.dev`)
- `IMAGE_AUDIT.md` — image gap-fill audit (TCGdex → TCGplayer fallback)
- `scripts/mock-server.mjs` — local mock API + static server for smoke tests
  (`MOCK_AUTH=0|1 MOCK_EMPTY=1 node scripts/mock-server.mjs [port]`)
- `wrangler.toml` — Pages config; `wrangler.cron.toml` — cron Worker.
  Placeholders only, no secrets

## API routes (all data routes session-gated + user-scoped)
- `GET /api/auth/google` → Google OAuth (PKCE + state); `GET /api/auth/callback`
  verifies identity, checks invite allowlist, creates/links user by verified
  email, sets httpOnly Secure SameSite=Lax session cookie (30 days, hashed at rest)
- `POST /api/auth/logout`, `GET /api/me`
- `GET/POST /api/portfolios` (list includes condition-adjusted `value_usd`;
  NULL market counts 0), `PATCH/DELETE /api/portfolios/:id`
  (delete refused while locked; `{moveTo}` moves holdings), `POST /api/portfolios/reorder`,
  `GET /api/portfolios/:id/cards` → `{portfolio:{id,name,locked,total_qty,
  unique_cards,value_usd}, cards:[{…,market_usd,holdings:[{condition,finish,qty}],
  finishes:[{finish,sub_type,market_usd,is_default}],qty,total_usd}],
  history:[{day,value_usd}]}` (404 if not owned; `market_usd` is the
  default-finish price, `total_usd` values each copy at its finish's price)
- `POST /api/holdings/adjust` `{portfolioId,productId,delta|setConditionQty,finish?}`
  (finish omitted/'' = default; + adds NM of the chosen finish, − removes
  worst-condition-first within that finish only; `setConditionQty` sets one
  finish's quantities, other finishes untouched; unknown/unpriced finish →
  400), `POST /api/holdings/move` (optional `finish`: only that finish's
  copies move; omitted = all finishes)
- `GET /api/catalogue/sets?portfolioId=` (gallery + Progress for the
  current portfolio + Set Value = sum of every distinct catalogue
  single in the set once at default-finish Raw, portfolio-independent;
  ingest precomputes sync_state `set_values_json`, Worker falls back to
  a once-per-price-day KV-cached aggregate), `GET /api/catalogue/rarities`,
  `GET /api/catalogue/search?q=&groupId=&number=&rarity=&min=&max=&portfolioId=&limit=&offset=`
  → `{cards:[{…,market_usd,qty,holdings,finishes,total_usd}], total}`
  (holdings/qty/total are for `portfolioId` only if owned, else 0; limit ≤ 100),
  `GET /api/cards/:productId` (default price, per-finish prices in
  `finishes`, history, graded snapshot, your holdings with finish)
- `GET /api/fx` → `{base:'USD',quote:'CAD',rate,asOf,source}` (Frankfurter/ECB,
  cached a day in `sync_state`; stale cache, then dated fallback, on failure)
- `GET /api/insight?ids=1,2` (no `ids` = all your portfolios) →
  `{portfolios:[{id,name,value_usd,unique_cards,total_qty,top_holding}],
  history, topHoldings (top 20, `change_7d_pct` or null), sets (top 20),
  movers:{increases,decreases}}`; changes come only from real
  `price_history` (latest vs previous priced day; 7d vs most recent priced
  day ≥7 days earlier), empty when history is insufficient. Card detail
  `history` is `[{day:'YYYY-MM-DD', market_usd}]` decoded from compact
  storage; <2 points = frontend "Collecting data" state
- `GET /api/market` → `{collecting, days, breadth:{up,flat,down,total}|null,
  movers ($5+ cards), sets:{hottest,coldest}, history:[{day,value}]}` from
  `price_history` aggregates only; `collecting:true` with empty/null fields
  until 2 priced days exist. `history` value is a chain-linked index
  (100 = first priced day), set change is value-weighted latest vs previous day
- `POST /api/import/showcase` (Showcase scraper, see dated section below;
  incomplete reads refused with 502 `showcase_incomplete`),
  `POST /api/import/preview` (Collectr PRO CSV text, or Showcase rows JSON;
  each preview row carries resolved `finish` + `warning`, aggregate
  `warnings` for finish fallbacks),
  `POST /api/import/confirm` (Add default / Replace, undo record; items
  carry `finish`, unresolvable finishes fall back to default with a
  `warnings` entry in the response),
  `POST /api/import/:id/undo` (restores finish exactly)
- `GET /api/prices-updated`

## Finish dimension (2026-12-15)
`holdings.finish` is `''` for the default finish (`cards.variant` when set,
else Normal → Holofoil → Reverse Holofoil → alphabetical price row — the
`marketSql` order) or an exact `prices.sub_type` name (`Reverse Holofoil`,
`1st Edition`, …). Holdings are valued at their finish's price row in
portfolio totals, card totals, Insight and portfolio value; card-level
`market_usd`, catalogue min/max filters, Set Value and price history stay
default-finish. A named finish whose price row disappears falls back to the
default price, never 0. Tile +/− act on the default finish only; the
Qty-by-condition sheet gains a finish selector when a card has >1 priced
finish, and non-default copies show a finish chip on tiles/detail. Scan
still adds the default finish (no scan finish selector yet).
Import: Collectr CSV `Variance` and Showcase `product_sub_type` map through
`canonicalFinishName`/`resolveFinish` in `src/lib.js` (aliases like
`Reverse Holo`, case/spacing folded) against the matched base product's
priced sub_types — a Reverse Holofoil row matches the base product, it is
not filtered by `cards.variant`. Unknown/unpriced variants import as the
default finish with a preview warning, never silently.
**Staging DB migration:** the already-applied staging D1 needs
`migrations/001-holdings-finish.sql` applied once (backup export first;
do not re-apply the updated `schema.sql` to it before the migration —
schema.sql records 001 as applied for fresh installs and the migration's
guard insert would refuse). Existing holdings/import_items rows are
preserved with `finish=''`.

## TCGCSV structure (verified live 2026-12-15, two small requests)
- `GET https://tcgcsv.com/tcgplayer/categories` — 95 categories;
  **Pokemon (English) categoryId 3**, Pokemon Japan categoryId 85.
- `GET https://tcgcsv.com/tcgplayer/3/groups` — **222 groups**, fields:
  groupId, name, abbreviation, isSupplemental, publishedOn, modifiedOn, categoryId.
- Per docs: `.../3/{groupId}/products` and `.../3/{groupId}/prices`
  (products carry productId, name, extendedData incl. Number/Rarity;
  prices carry productId, subTypeName, low/mid/high/marketPrice).
  Not bulk-downloaded in prep, per TCGCSV's once-daily guidance.

## Ingestion design (Workers Free 10ms CPU, D1 100k writes/day)
Full catalogue + prices + graded snapshot = 83,995 rows (2026-12-15) — fits D1 writes only chunked, and JSON
parsing 222 group files would blow Worker CPU. So ingestion runs **locally**
(or a GitHub Action later): `scripts/ingest.mjs` downloads once daily, emits
≤5,000-row SQL chunks, applied via `wrangler d1 execute --file`. Day 1:
catalogue + prices. After: daily `--changed-only` sync (below). The Worker
cron (20:30 UTC, after TCGCSV's ~20:00 UTC update) only records sync state
and snapshots portfolio values. Price history starts at go-live, no backfill.

### Price history: every card, daily, compact (Thomas, 2026-12-15)
Thomas decided: stay on Cloudflare free for now, **with daily price history
for every catalogue card** (default finish only), decide on Workers Paid
later. `price_history(product_id, day, cents)` — `day` = days since
1970-01-01 UTC, `cents` = default-finish market price ×100, composite PK,
`WITHOUT ROWID`, no secondary index. Measured locally at **~15 bytes/row**
(929k synthetic rows); plan on 25–35 with D1 overhead/fragmentation.
- **Daily writes:** one history row per priced card (~30,980) appended by
  ingest in both full and `--changed-only` runs, plus changed price rows
  only. Total ≈ 31k + changed prices, well inside the 100k/day free limit.
  Same-day rerun is a no-op (upsert write-guard); a corrected same-day
  price updates that day's row. A card whose default-finish row has no
  market price gets no history row that day (never another finish's price).
- **Storage runway:** ~31k rows/day ≈ 11.3M rows/year ≈ 170 MB/year
  measured (~0.3–0.4 GB/year at planning size). The 500 MB free
  per-database cap is roughly **15–20 months** out at planning size
  (longer if measured size holds), other tables included. Then: shard
  history by year across free databases (10 DBs / 5 GB total), prune, or
  Workers Paid (US$5/mo: 50M writes/mo, 10 GB/db) — decision deferred.
- **Reads:** card detail + Insight movers use the `(product_id, day)` PK.
  Market aggregates scan by day (full scans, ~31k rows per day of
  history, metered as rows read): fine for months, but before ~150 days
  of history precompute daily market aggregates at ingest (one row/day)
  or accept a day index doubling history storage. Follow-up, not launch.
- Full-catalogue day caveat: a fresh full load now also emits ~31k
  history rows (83,995 + ~31k > 100k writes) — apply history chunks the
  next day on a from-scratch load. Staging catalogue is already applied,
  so the first daily sync after migration 002 fits easily. Images join at ingest: TCGdex first, TCGplayer product image
(`imageUrl`, only when `imageCount >= 1`) as fallback, else NULL → name
placeholder; `cards.image_source` records which. Set logos/symbols are
TCGdex-only. See `IMAGE_AUDIT.md` for coverage + hotlink caveat.
Singles/sealed classified by extendedData Number + name heuristics
(`classifyProduct`), spot-reviewed at first ingest.

### Ingestion dry-run results (2026-12-15, local only — nothing deployed)
`node scripts/ingest.mjs --date=2026-12-15` fetched TCGCSV category 3 once
(445 files) + TCGdex sets (222 files) + 140 asset HEAD probes, all cached
under `data/2026-12-15/` (tcgcsv/, tcgdex/, asset-probes.json); reruns are
cache-only (`--offline` proves it: 0 fetches). Descriptive User-Agent,
concurrency 4. Full detail in `data/report-2026-12-15.json`.

- **Catalogue:** 222 groups, 33,123 products = 28,849 single / 2,991 sealed /
  1,283 other (1,282 code cards + VSTAR Token). Classification was corrected
  from the data: code cards are `other` (not sealed), 586 unnumbered cards
  with Card Type are singles, kits/chests/stadiums/calendars are sealed.
  No duplicate productIds, no orphan prices.
- **Prices:** 45,848 subType rows kept in full (Normal 19,431 / Reverse
  Holofoil 13,758 / Holofoil 10,783 / 1st Edition 761 / Unlimited 761 /
  Unlimited Holofoil 179 / 1st Edition Holofoil 175); 30,980/33,123 products
  have a market price (**93.53%**; 465 singles unpriced). `cards.variant` is
  set for single-subType products and to Unlimited/Unlimited Holofoil for
  the 933 vintage products pricing both 1st Edition and Unlimited (else the
  Worker's alphabetical fallback prices raw copies as 1st Edition);
  otherwise NULL → Worker picks Normal → Holofoil → Reverse Holofoil.
- **TCGdex join:** 182/222 groups joined to a TCGdex set (171 by set-name
  variants incl. era-code/promo aliases, 11 by card overlap; the 40 unjoined
  are reprint/deck groups — World Championship Decks, League & Championship,
  Deck Exclusives, Battle Academy, trainer kits, Trick or Trade, etc.).
  Card images via TCGdex **22,937/28,849 singles (79.51%)**, rising to
  **28,153/28,849 (97.59%)** with the TCGplayer fallback (696 remaining,
  all `imageCount: 0`; sealed 2,892/2,991, other 1,283/1,283 — see
  `IMAGE_AUDIT.md`); 81.18% of numbered singles via TCGdex
  (20,841 via joined set, 153 via verified asset pattern, 1,943 via unique
  global name+number match for reprint groups). Biggest gaps are unnumbered
  reprint groups (World Championship 1,954, League 611, Miscellaneous 390,
  Deck Exclusives 291, Battle Academy 3×138) and TCGdex-missing subsets
  (Shiny Vault 122, Galarian Gallery 70, Dragon Majesty/Shining Legends).
  Logos **148/222 groups (66.67%)**, symbols **149/222 (67.12%)** — TCGdex
  itself lacks many (incl. Temporal Forces logo, Prismatic Evolutions /
  Surging Sparks / Stellar Crown / Base Set symbols; pattern probes 404).
  Asset formats verified live: card `<image>/low.webp`, logo `<logo>.webp`,
  symbol `<symbol>.png`. Remaining gaps stay NULL → name placeholders.
  TCGplayer fallback URLs are hotlinked (not probed, cache-only audit);
  staging load is the liveness check, `onerror` placeholder covers breakage.
- **Graded snapshot:** **240/240 cards matched** to catalogue productIds
  (set variants + number + name, rarity/parenthetical tiebreaks, e.g.
  Cosmos Holo printings, Jumbo duplicates rejected by set match);
  4,800 rows (PSA+TAG 1–10 incl. NULL = N/A), 857 priced cells,
  `as_of` 2026-12-09, deterministic ids so re-applying upserts.
- **SQL:** `data/sql/001…017-*.sql`, 17 chunks ≤5,000 rows (83,995 rows,
  ~0.29–1.09 MB each), table-ordered sets → cards → prices →
  graded_snapshot → sync_state (`prices_updated_on`/`catalogue_ingested_on`
  = 2026-12-15). Apply after `schema.sql`, in filename order:
  `for f in data/sql/*.sql; do wrangler d1 execute <db> --remote --file=$f; done`
  (83,995 writes fits the D1 100k/day free limit in one day; later days
  should apply prices chunks only). Validated locally in SQLite: schema +
  all chunks load, foreign_key_check clean, counts match the report,
  double-apply is idempotent, sample lookups OK (Base Set Charizard
  42382 $991.32, Arceus XY83 108613 $79.68, Fossil Articuno defaults to
  Unlimited $14.57 not 1st Edition $35.74).
- Daily refresh after go-live: run with the new `--date` (fresh cache dir,
  one TCGCSV download) `--changed-only --prev-date=<yesterday>`, apply
  prices + price_history + sync_state chunks; catalogue/graded chunks only
  when they change (full run weekly / on new-set release). `data/` is ~53 MB — do not commit the cache
  to GitHub; keep it local or in an artifact store.

## Frontend (`public/`)
Exported from the approved preview artifact, then refactored: the preview's
CSS and body HTML are preserved verbatim (black/yellow dark + light toggle,
Blinker, teal/crimson, bottom nav, drawer, condition UI, Scan yellow
corners + album slider sticky at bottom, import doors, padlock delete);
its seed data, sample histories and in-browser portfolio state are gone.
Export note: the artifact inlined **0 assets** — card/set images were local
`assets/...` paths in the preview, so the live site takes `image_url` /
`logo_url` / `symbol_url` from the catalogue API (`image_url` is
TCGdex-first with TCGplayer fallback, joined at ingest; logos/symbols
TCGdex-only) with a name placeholder when NULL or on load error. No pokemontcg.io anywhere.

- `public/index.html` — shell + auth gate (Google button → `/api/auth/google`,
  invite-only note; no data rendered until `/api/me` succeeds), sign-out,
  Info in go-live form with real-account privacy wording, Scan Beta badge.
- `public/styles.css` — preview CSS + a marked "Live additions" section.
- `public/app.js` — plain JS API client (401 → auth gate). Portfolios,
  Explore set gallery/search, card detail (graded snapshot + first-green
  computed in detail), Insight, Market, Scan album, import
  preview/confirm/undo incl. Showcase portfolio picker (first call lists
  public portfolios with counts; Pokemon tickable/pre-ticked, other games
  shown skipped-disabled; Continue re-calls with `portfolioIds`; a 502
  `showcase_incomplete` disables truncated portfolios with read-vs-expected
  counts + PRO CSV fallback, and a terminal incomplete view on re-call
  offers no confirm). Only theme/currency prefs persist in localStorage.
- Honest empty states everywhere: no portfolios, empty portfolio, graphs /
  Insight movers / Market show "Collecting data" until the API returns
  ≥2 days of real history. Scan is Beta with **no fake identification**:
  a photo starts unidentified, the matches sheet searches the catalogue by
  name, per-scan condition, Add all auto-resets the album.
- USD/CAD rate from `GET /api/fx` (dated fallback labelled); "Prices
  updated" line from `GET /api/prices-updated`.
- Local verification: `node --test` (39/39), `node --check` on all JS, and
  jsdom smoke tests against `scripts/mock-server.mjs` covering auth gate
  (no data signed out), portfolio render + collecting graph, Explore
  gallery/Progress, Scan Beta, Market collecting, Insight, empty state,
  and the Showcase picker (listing/counts/skipped reason, tick/untick,
  incomplete 502 handling, typed errors, confirm/undo).
  (Headless Chrome is policy-blocked on this VM; phone-width visual check
  still to do on staging.)

## Deploy runbook (staging → production)

Architecture: Pages serves `public/`; `functions/api/[[path]].js` (Pages
Functions) delegates `/api/*` to `src/worker.js` on the same origin —
Worker routes cannot attach to `*.pages.dev` (not our zone), and
same-origin keeps the session cookie + OAuth callback simple. Cron is a
separate Worker (`wrangler.cron.toml`, name `kalun-tcg-cron`, no public
route) sharing the D1 database, because Pages Functions has no cron.
`wrangler.toml` is the Pages config; both files carry placeholders only.

### 0. Prerequisites (Thomas)
- Google OAuth client: consent screen External, app "Kalun TCG", scopes
  openid/email/profile only, authorised redirect URI
  `https://kaluntcgcollection.pages.dev/api/auth/callback`. For staging
  sign-in, also add the staging preview origin's
  `/api/auth/callback` once its URL exists (step 4).
- Revoke/rotate the old pokemontcg.io key in the public repo history.
- Decide the TCGplayer image hotlink question (`IMAGE_AUDIT.md`).

### 1. Database — create new, do not reuse
Recommendation: **create a new D1 database `kalun-tcg`**; leave the old
`tcgcollection-db` untouched (it backs the old search site/Worker, so it
is the rollback path and its demo tables never mix with live data).
Free plan allows 10 databases.
```sh
wrangler d1 create kalun-tcg
# put the returned database_id into BOTH wrangler.toml and wrangler.cron.toml
wrangler d1 execute kalun-tcg --remote --file=schema.sql
```
(If a DB was ever created from the pre-`image_source` schema, first run
`ALTER TABLE cards ADD COLUMN image_source TEXT;` — see schema.sql note.)

### 2. Catalogue + prices + graded snapshot
Either apply the 2026-12-15 chunks as-is, or rerun ingest for fresh
prices first (`node scripts/ingest.mjs --date=<deploy date>`, one TCGCSV
download that day). Then, in filename order (sets → cards → prices →
graded_snapshot → sync_state; 83,995 rows fits the D1 100k writes/day
free limit in one day — don't apply anything else write-heavy that day):
```sh
for f in data/sql/*.sql; do wrangler d1 execute kalun-tcg --remote --file=$f; done
wrangler d1 execute kalun-tcg --remote --command \
  "SELECT (SELECT COUNT(*) FROM cards) cards, (SELECT COUNT(*) FROM prices) prices,
          (SELECT COUNT(*) FROM graded_snapshot) graded,
          (SELECT value FROM sync_state WHERE key='prices_updated_on') prices_on"
```
Expect 33,123 / 45,848 / 4,800 / the ingest date. Take a backup export
now and after first real import:
`wrangler d1 export kalun-tcg --remote --output=backup-<date>.sql`
(keep exports out of GitHub).

### 3. Secrets and vars
Pages project secrets (never chat, never committed):
```sh
wrangler pages secret put GOOGLE_CLIENT_ID --project-name=kaluntcgcollection
wrangler pages secret put GOOGLE_CLIENT_SECRET --project-name=kaluntcgcollection
```
There is **no `SESSION_SECRET`**: sessions are opaque 32-byte random
tokens, SHA-256-hashed at rest, so nothing needs signing. Vars in
`wrangler.toml`: `APP_ORIGIN=https://kaluntcgcollection.pages.dev` and
`ALLOWED_EMAILS` = Thomas's confirmed Google email (set at deploy time,
do not commit the real value). Preview environment needs its own
`APP_ORIGIN` (the preview URL) + same secrets, or staging sign-in will
redirect to production.

### 4. Staging deploy
```sh
wrangler pages deploy public --project-name=kaluntcgcollection --branch=staging
wrangler deploy --config wrangler.cron.toml   # cron Worker
```
This yields a preview URL (`<hash>.kaluntcgcollection.pages.dev`); the
production `kaluntcgcollection.pages.dev` still serves the old site.
Add `<preview-origin>/api/auth/callback` to the Google client and set
preview `APP_ORIGIN` before testing sign-in. Note: the existing Pages
project is Git-connected to `TKalun/tcgcollection` main — a direct
`wrangler pages deploy` upload coexists, but the next Git push to main
would overwrite production; sync this tree to GitHub in the same pass
(merge to main only when staging verifies), excluding `data/` cache
(~53 MB) and backup exports.

### 5. Staging egress test (decides Showcase completeness)
Sign in on staging, open Import → Collectr Showcase, enter `@kalun`:
- Picker lists all 12 public portfolios → Worker egress reaches
  `api-v2.getcollectr.com`; a full read should complete and preview.
- 502 `showcase_incomplete` with truncated counts → CloudFront blocks
  Worker egress too; Showcase import stays partial-only (small complete
  portfolios still importable) and PRO CSV is the full-import door.
Record the outcome here before production.

### 6. Acceptance checklist (staging, then production)
- [ ] Signed out: only sign-in page, no data, `/api/me` 401
- [ ] Non-allowlisted Google account: refused, no account created
- [ ] Thomas sign-in; empty state; create/rename/lock/delete portfolio
- [ ] Explore gallery (222 sets), Progress/Set Value, search, card detail
      with graded snapshot + first-green; images load (TCGdex + TCGplayer
      fallback), placeholders where NULL
- [ ] Import: Showcase picker tick/untick + skipped games; preview →
      confirm → totals reconciled vs Collectr (315 copies across the
      four Pokemon Singles portfolios); undo restores; PRO CSV door too
- [ ] Condition: + adds NM, − worst-first, Qty-by-condition, Totals adjust
- [ ] Scan Beta on phone: in-page camera opens (pages.dev origin),
      yellow corners, album slider at bottom, Add all auto-resets;
      phone-width layout incl. picker bottom sheet, bottom nav
- [ ] Insight/Market/graphs show "Collecting data" honestly; Prices
      updated line shows ingest date; USD/CAD toggle converts
- [ ] Cron Worker deployed; next 20:30 UTC run sets `last_cron_at`

### 7. Production + rollback
Promote by deploying the same build to production branch main (or merge
to GitHub main and let Pages build), then repeat the acceptance list on
`kaluntcgcollection.pages.dev`. Rollback: Pages dashboard →
Deployments → rollback to the previous deployment (old search site);
D1: restore from the step-2 export or D1 Time Travel to a pre-deploy
bookmark; disable cron with `wrangler delete --config wrangler.cron.toml`.
Old `tcgcollection-db` and `cf-pages-worker-d1-app` stay untouched until
production has run clean, then retire them deliberately.

## Known blockers / follow-ups
- **Google OAuth client** not yet created (step 1 above).
- **Collectr Showcase**: scraper built 2026-12-15 (below); Collectr's JSON
  API 403-blocks this VM, so completeness depends on Worker egress at
  staging. PRO CSV import works end-to-end as fallback.
- **Catalogue ingestion** dry-run done 2026-12-15 (above); chunks not yet
  applied to D1. Remaining image gaps: 696 singles + logo/symbol gaps
  render name placeholders. **Thomas decision pending:** TCGplayer image
  hotlink terms risk for private launch (see `IMAGE_AUDIT.md`).
- **Scan identification** is manual name search (Beta); OCR/fingerprint
  index is post-launch.
- Market/Insight/graphs need ≥2 days of `price_history` after go-live
  before they show real figures (collecting state until then).
- Market aggregates full-scan `price_history` by day; precompute daily
  aggregates at ingest before ~150 days of all-card history (rows-read
  metering), see Price history section.

## Collectr Showcase scraper (2026-12-15, workstream B)

`src/showcase.js` + `POST /api/import/showcase` replace the old 501.
No login, no PRO, no credentials, no bot-protection circumvention.

### How Collectr loads a Showcase (verified live against public @kalun)
- The web client (Next.js, `app.getcollectr.com/showcase/profile/@kalun`,
  HTTP 200) calls `GET https://api-v2.getcollectr.com/data/showcase/
  {profileId}?offset=&limit=30&id={collectionId}&unstackedView=true
  &username={anonUsername}`. Signed out, `{anonUsername}` is the all-zero
  UUID (also sent as `x-collectr-username`); `id` is the portfolio
  ("collection") id, `""` = default portfolio. Pagination is offset-based,
  steps of 30, until a short/empty page (client `getNextPageParam`).
- Response object: `handle`, `showcaseEnabled`, `collections`
  (all public portfolios: `id`/`name`/`default`), `products` (one page),
  and `total_cards`/`total_sealed`/`total_graded` (copy counts for the
  selected portfolio). Product fields used: `product_id` (TCGplayer
  product id — the catalogue key), `catalog_category_name` (game),
  `catalog_group` (set), `product_name`, `card_number`,
  `product_sub_type` (variant), `card_condition`, `quantity`,
  `grade_id` (`"52"` = raw; e.g. `"11"` = PSA 9, `"29"` = BGS 9),
  `is_card` (false = sealed).
- The profile page is server-rendered with that same response dehydrated
  into the Next.js flight payload (`self.__next_f`), first page only
  (30 rows). `?collection={id}` switches portfolio in the SSR payload;
  `offset`/`sortType`/`query`/`groupId` change the query key but not the
  SSR products (verified: identical product lists), so SSR cannot paginate.

### Blocker found
Direct `api-v2.getcollectr.com` calls from this VM return **HTTP 403,
CloudFront "Request blocked"** (919-byte HTML error; same with a
descriptive UA and with a browser UA + Origin/Referer). The client bundle
also ships an AWS WAF captcha integration (`x-aws-waf-token`, 405 retry),
which we do not attempt to satisfy. The SSR page itself loads fine.
Whether Cloudflare Worker egress gets the same 403 is unknown until
staging — that is the first thing to check there, because it decides
whether Showcase import is complete or partial-only in production.

### Behaviour
- `fetchShowcase(urlOrUsername, { portfolioIds })` tries the JSON API
  first: one `id=""` read for the portfolio list + default first page,
  then per-portfolio offset pagination (concurrency 4, 100-page safety
  cap, repeated-page loop guard). Returns `{ username, profileId,
  source, complete, portfolios: [{ id, name, default, game, games,
  rowCount, totalQty, expectedQty, totals, truncated, rows }], warnings }`
  with rows `{ name, set, number, variant, condition, qty, game, graded,
  sealed, collectrProductId, rarity, gradeId }`.
- On API block/upstream/parse failure (not on 404/429), it falls back to
  SSR first pages per portfolio. A portfolio is only `truncated: false`
  there if its returned copies add up to Collectr's own totals — a
  partial read is never presented as complete.
- `POST /api/import/showcase { url | username, portfolioIds? }` returns
  the existing preview shape `{ counts, preview }` (what `public/app.js`
  renders) plus `username/source/complete`, `portfolios` with rows (for
  the picker; `portfolioIds` reads only the picked ones),
  `skippedPortfolios`, and `warnings` (picker wired in `public/app.js`).
  Pokemon rows match by Collectr
  `product_id` against the catalogue first, then name/set/number;
  graded/sealed rows are unsupported; non-Pokemon rows are in the preview
  as unsupported "skipped at launch", not silently dropped.
- Incomplete read → **502 `showcase_incomplete`** with per-portfolio
  read/expected counts and no preview, so a truncated import cannot be
  confirmed. Other typed errors: `showcase_invalid_input` /
  `showcase_invalid_selection` (400), `showcase_not_found_or_private`
  (404), `showcase_rate_limited` (429), `showcase_blocked` /
  `showcase_upstream` / `showcase_parse_error` /
  `showcase_pagination_loop` (502). All error bodies carry
  `fallback: "collectr_csv"`.
- Fallback when blocked: the Collectr PRO CSV door (already working
  end-to-end), with a BinderDex cross-check as the previously discussed
  manual alternative. Selecting only small (≤30-row, totals-matching)
  portfolios via `portfolioIds` can still complete through SSR.

### Live check, @kalun, 2026-12-15
API 403 → SSR fallback read all **12 portfolios** in ~5.7s: Magic secret
lair (default, 30 rows/46 of 142 copies, truncated), One piece singles
2/2, Magic singles 21 rows/26, Dragonball 5/5, slab 2 graded/2,
digimon card game 25/25, missing 13/13, Pokemon Singles 1-5
(30 rows/31 of 157, truncated), Pokemon singles 5-10 (30/36 of 75,
truncated), Pokemon Singles 10-50 (30/31 of 72, truncated),
Pokemon Singles 50+ 11/11 complete, Palworld (30/33 of 57, truncated).
Pokemon Singles expected copies 157+75+72+11 = **315**, matching the
known Dec 8 total; only 101 rows / 109 copies are SSR-visible, so the
endpoint correctly returns `showcase_incomplete` for the full profile
from this network. A nonexistent handle returns SSR 200 with no
portfolio data → `showcase_not_found_or_private`.

### Tests
`test/showcase.test.js` + trimmed real fixtures in `test/fixtures/`
(default/Pokemon/slab pages from the @kalun SSR payload, SSR HTML,
CloudFront 403 body; profile/social/photo/price/link fields removed):
input parsing, row mapping (graded/sealed), API portfolio switching +
pagination + default-page reuse, `portfolioIds` selection, SSR
extraction, blocked→SSR truncation, SSR-complete small portfolio,
429/404/private handling, pagination-loop guard. Mock server showcase
handler returns a multi-portfolio sample (2 Pokemon + 1 Magic skipped),
honours `portfolioIds`, and supports `@mock-incomplete` / `@mock-error`
triggers for picker smoke tests.

## Staging status + resume checklist (2026-12-15 evening)

Thomas chose: wait for D1 free write-limit reset (midnight UTC =
2026-12-16 17:00 MST), keep $0, no Workers Paid. **No more D1 writes
until reset** — catalogue load + retries exhausted the 100k/day budget.

### Applied to D1 `kalun-tcg` (a6b0a2b2-0293-4d5b-95c0-7778a3abe24f) — verified read-only
- `schema.sql` (23 statements) — applied.
- All 17 chunks applied, counts verified exact: sets 222, cards 33,123,
  prices 45,848, graded_snapshot 4,800, prices_updated_on 2026-12-15,
  cards with image 32,328.
  `001-sets-cards.sql`, `002-cards.sql`, `003-cards.sql`, `004-cards.sql`,
  `005-cards.sql`, `006-cards.sql`, `007-cards-prices.sql`,
  `008-prices.sql`, `009-prices.sql`, `010-prices.sql`, `011-prices.sql`,
  `012-prices.sql`, `013-prices.sql`, `014-prices.sql`, `015-prices.sql`,
  `016-prices-graded_snapshot.sql`, `017-graded_snapshot-sync_state.sql`.
  (First pass silently rolled back on FK order; re-applied grouped
  sets → cards → prices → graded → sync. Nothing pending.)
- `migrations/001-holdings-finish.sql` — applied (finish dimension).
- Pending D1 writes: NONE for catalogue/schema. Cleanup only:
  `DROP TABLE _deploy_chunks;` (temp bundle staging, 1 row) after reset.
  Note: one `/api/auth/google` probe may have attempted an oauth_states
  insert while writes were exhausted — harmless either way.

### Staging preview deployed (no D1 writes needed)
- Working: https://c81076bc.kaluntcgcollection.pages.dev/ (200, auth gate)
  and https://f44fdaf4.kaluntcgcollection.pages.dev/ (same build);
  `/api/me` → 401 `{"error":"not signed in"}` signed out. Production
  `kaluntcgcollection.pages.dev` untouched (old site). Failed first
  attempt 7eef7c51 (truncated bundle) — ignore.
- Deploy method: direct upload `_worker.js` bundle (API + embedded
  static frontend; bundle staged via KV namespace `kalun-deploy-temp`
  83c544cb442a4e9dbf832f20f01be2ac — delete after reset). Branch alias
  `staging.kaluntcgcollection.pages.dev` root 404s (direct-upload alias
  quirk); use the deployment URL. Preview config: DB binding →
  kalun-tcg, ALLOWED_EMAILS set, APP_ORIGIN =
  https://c81076bc.kaluntcgcollection.pages.dev (env snapshots per
  deployment; f44fdaf4 carries it, c81076bc still has the staging-alias
  origin — sign in from f44fdaf4, or redeploy after secrets are set).
- Finish/holofoil: holdings identity is now
  (portfolio, product, condition, finish); valued at finish price;
  import variant mapping + warnings; UI chip + Qty-sheet finish
  selector. Tests 39/39. Scan adds default finish (documented).

### Resume after reset (in order)
1. Thomas: add redirect URI
   `https://f44fdaf4.kaluntcgcollection.pages.dev/api/auth/callback`
   (plus production `https://kaluntcgcollection.pages.dev/api/auth/callback`)
   to the Google OAuth client; add `GOOGLE_CLIENT_ID` /
   `GOOGLE_CLIENT_SECRET` secrets to Pages project preview + production
   (dashboard or wrangler; never chat). If redeploying staging, the
   deployment URL changes — update APP_ORIGIN + redirect URI to match,
   or set APP_ORIGIN to the branch alias once alias serving is fixed
   via a Git-connected staging branch deploy.
2. Cleanup writes: `DROP TABLE _deploy_chunks;` delete KV
   `kalun-deploy-temp`.
2b. **Apply migration 002 before the first daily sync** (backup export
   first): `wrangler d1 execute kalun-tcg --remote
   --file=migrations/002-price-history-all-cards.sql` — compact all-card
   daily price history (Thomas 2026-12-15: stay free, history for every
   card, Workers Paid decision deferred; see Price history section for
   write/storage estimates and the ~15–20-month 500 MB runway, then
   shard-by-year or paid). Do not re-apply `schema.sql` before it.
   Verify: `SELECT COUNT(*) FROM price_history` (0 expected) and
   `SELECT version FROM schema_migrations` includes
   `002-price-history-all-cards`. Redeploy staging with the updated
   Worker/frontend in the same pass (detail/Insight/Market read the new
   shape; the deployed f44fdaf4 build reads the old one).
3. Acceptance checklist above on staging (sign-in, non-allowlisted
   refusal, Showcase egress test with @kalun, import reconcile 315,
   phone camera/layout, finish selector on a Reverse Holofoil card).
4. Daily price sync: `node scripts/ingest.mjs --date=<today>
   --changed-only --prev-date=<yesterday>` emits changed price rows +
   one compact `price_history` row per priced card (~31k) + sync_state
   (upserts carry WHERE write-guards; same-day rerun is a no-op);
   full run weekly / on new-set release for new products. Apply
   changed chunks only — do not re-apply full catalogue same day as
   other write-heavy work. After the first sync verify
   `SELECT COUNT(*) FROM price_history` ≈ 30,980 and card detail shows
   one history point ("Collecting data" until day 2).
5. Cron Worker deploy, GitHub sync (exclude `data/`), production
   promotion + rollback per runbook. Old `tcgcollection-db` untouched.

### Resume completed (2026-12-16 evening MST)
- Backup export first: `backups/backup-2026-12-16-pre-migration-002.sql`
  (19.7 MB, 84,001 INSERTs; keep out of GitHub). Time Travel bookmark
  pre-migration: `00000008-00000000-00005144-31666a34162e164d2e9caf8d6143f52e`.
- Migration 002 applied + verified: ledger has 001 + 002
  (`002-price-history-all-cards`, 2026-12-17 00:35 UTC), compact
  `price_history(product_id, day INTEGER, cents INTEGER) WITHOUT ROWID`,
  count 0 before sync. Counts exact: sets 222, cards 33,123, prices
  45,848, graded 4,800, users/portfolios 0.
- Cleanup done: `_deploy_chunks` dropped; KV `kalun-deploy-temp` deleted
  (a temporary `kalun-deploy-temp2` used to stage the redeploy bundle was
  also deleted after deploy).
- Staging redeployed (preview, branch `staging`, production untouched,
  no GitHub push): deployment `f09d9b42`
  (https://f09d9b42.kaluntcgcollection.pages.dev/), and the branch alias
  https://staging.kaluntcgcollection.pages.dev/ serves it (root 200,
  `/api/me` 401 signed out, app.js hash matches `public/app.js`).
  Bundle built locally at `dist/_worker.js` (API + embedded static,
  same method as f44fdaf4; gzip-chunked via temp KV because the
  connector argument limit is ~128 KB).
- OAuth origin change (`src/worker.js` `appOrigin`): `redirect_uri` is
  derived from the request origin (APP_ORIGIN = fallback), so the stable
  branch alias works across redeploys. Verified: GET
  `https://staging.kaluntcgcollection.pages.dev/api/auth/google` 302s to
  Google with `redirect_uri=https://staging.kaluntcgcollection.pages.dev/api/auth/callback`
  and a client_id present (secrets live in Preview). **Thomas still needs
  to add that exact alias callback to the Google OAuth client** (the
  f44fdaf4 URI he added Dec 15 will not match the alias) and sign in at
  the alias URL. Preview env `APP_ORIGIN` still says the c81076bc URL;
  harmless now, update opportunistically. Tests 47/47.
- Showcase egress still unverified: `POST /api/import/showcase` is
  session-gated (401 signed out), so the Worker-egress test happens at
  Thomas's first signed-in import (@kalun picker; complete read vs
  502 `showcase_incomplete` decides Showcase vs PRO CSV door).
- First daily sync applied same evening (write budget: ~55k of 100k
  that UTC day): ingest `--date=2026-12-16 --changed-only
  --prev-date=2026-12-15` (TCGCSV fetched once; TCGdex cache seeded
  from Dec 15 after a fetch failure — changed-only emits no image data).
  24,027 changed price rows + 30,968 compact history rows (day 20803 =
  2026-12-16) + sync_state, applied as one D1 import
  (`data/sync-2026-12-16.sql`, locally FK-validated against the backup
  first; 1 price row for brand-new product 739092 excluded — not yet in
  catalogue, needs a full run; its history row was kept). Verified:
  `price_history` 30,968 rows, prices 45,879, sets/cards/graded
  unchanged, `prices_updated_on`/`history_latest_on` = 2026-12-16.
  Note: script also bumps `catalogue_ingested_on` to 2026-12-16 even
  though the catalogue itself was not re-applied (2 new products in
  TCGCSV: 33,125 vs 33,123 in D1 — full catalogue run still pending).
- Next: Thomas acceptance (add alias redirect URI → sign in at alias →
  Showcase @kalun import reconcile 315 copies / PRO CSV fallback →
  phone camera/layout → finish selector), then cron Worker deploy,
  GitHub sync (exclude `data/` + `backups/`), production promotion.

### Fake set release dates fixed (2026-12-16 evening MST)
- Thomas spotted POP Series etc. "released today": TCGplayer publishedOn
  is a fetch timestamp (non-midnight) for 14/222 groups with no known
  release date. `resolvePublishedOn` in `src/lib.js`: midnight date kept
  (normalized YYYY-MM-DD), else joined TCGdex `releaseDate`, else NULL.
  Ingest reports `releaseDateFixes`; changed-only runs never emit sets.
- Staging D1 corrected in place (14 rows): POP Series 1-9 =
  2004-09-01, 2005-08-01, 2006-04-01, 2006-08-01, 2007-03-01,
  2007-09-01, 2008-03-01, 2008-09-01, 2009-03-01 (TCGdex pop1-pop9);
  EX Trainer Kit 1/2, Blister Exclusives, First Partner Pack,
  Miscellaneous Cards & Products = NULL (no TCGdex join; TCGdex splits
  EX Trainer Kits into per-deck half-sets tk-ex-* dated 2004-07-01 /
  2006-03-01 if ever wanted). Verified 0 fake timestamps remain.
- Worker catalogue queries order `(published_on IS NULL),
  published_on DESC` so undated sets sort last; frontend already
  renders no date for NULL. Tests 51/51 (`test/release-dates.test.js`).
- Staging redeployed preview branch `staging`: deployment `caf7c86f`,
  alias https://staging.kaluntcgcollection.pages.dev/ root 200,
  `/api/me` 401 signed out, app.js hash matches. Production untouched,
  no GitHub push. Bundle rebuilt to `dist/_worker.js` (lib+showcase+
  worker, exports/imports stripped, public/ embedded as `__assets`),
  staged via temp KV `kalun-deploy-temp3` (deleted after deploy).

### CardCorpus set artwork fills (2026-12-16 evening MST)
- Thomas approved the full CARDCORPUS_AUDIT.md recommendation: CardCorpus
  is second source for set logos/symbols (TCGdex -> CardCorpus clean +
  parent-subset fills -> placeholder), ambiguous fills skipped (TCG
  Classic, Prize Pack, Burger King, trainer-kit symbols). Alias/parent/
  ambiguous tables in `src/lib.js` (`cardcorpusSetFor`, `pickSetArtwork`);
  ingest fetches+caches the CardCorpus English index per date and emits
  `logo_source`/`symbol_source`/`cardcorpus_id` (migration
  `003-set-artwork-provenance.sql`, applied to staging; existing artwork
  backfilled `tcgdex`). Changed-only sync emits no sets rows, so it cannot
  clobber fills; offline full ingest in a /tmp copy reproduced coverage.
- Coverage on staging D1: logos 148 -> **184/222**, symbols 149 ->
  **187/222** (36 logo + 37 symbol CardCorpus fills). Note: audit headline
  said symbols 188, but its own per-group table yields 38 symbol fills
  (149+38=187; clean 30 + parent 8) — 187 is verified in D1 and tests.
- SM Base Set misjoin fixed via `TCGDEX_JOIN_OVERRIDES` ("SM Base Set" ->
  `sm1`, was `base1` showing the Base Set logo): logo+symbol now TCGdex
  sm1, `tcgdex_id='sm1'`, `cardcorpus_id='english/sun-moon'`.
- Release dates from CardCorpus applied: EX Trainer Kit 1 2004-06-01,
  EX Trainer Kit 2 2006-03-01, First Partner Pack 2021-03-05
  (`CARDCORPUS_DATE_OVERRIDES`); Blister/Miscellaneous stay NULL.
- Fill SQL: `data/cardcorpus-fill-2026-12-16.sql` (47 guarded UPDATEs,
  all changed; validated against the pre-002 backup first). Info page
  credits CardCorpus CC BY 4.0. Card-image fallback unchanged (TCGplayer
  stays; 696 no-image singles via CardCorpus is a later audit).
- Staging redeployed preview branch `staging`: deployment `44ce8ebf`,
  alias https://staging.kaluntcgcollection.pages.dev/ root 200 (Info
  credit present), `/api/me` 401 signed out. Bundle rebuilt with new
  `scripts/build-bundle.mjs` (dist/_worker.js), staged via temp KV
  `kalun-deploy-temp4` (deleted after deploy). Production untouched, no
  GitHub push. Tests 57/57 (`test/cardcorpus.test.js`).

### Showcase query-slice union importer (2026-12-16 evening MST)
- Thomas approved SHOWCASE_ALTERNATIVES.md option 1 after his Showcase
  import hit the truncated-read refusal (1-5: 31/157, 5-10: 38/75,
  10-50: 31/72). Picker now keeps truncated Pokemon portfolios tickable;
  Continue first tries the server read, and on `showcase_incomplete`
  the browser slices each ticked truncated portfolio directly from
  Collectr's public SSR page (CORS `*`): seed page, then `query=a..z0..9`,
  then discovered set-name queries; concurrency 4, 150 ms spacing,
  retry-once per slice, dedupe by product/condition/grade/variant,
  early-stop at Collectr's expected total, progress + Stop button.
  Logic in `public/showcase-slice.js` (plain script, loaded before
  app.js; tests load the same file via vm).
- Rows go to new `POST /api/import/showcase/rows`: server re-reads the
  Showcase for authoritative names/totals and
  `validateClientShowcaseRows` (src/showcase.js) requires each truncated
  portfolio's client rows to be well-formed, deduplicated, and sum
  exactly to expectedQty; portfolios the server reads completely use
  server rows. Non-Pokemon/graded/sealed rows still reported skipped in
  the existing preview/confirm/undo flow. Incomplete union keeps the
  refusal view with found-vs-expected + PRO CSV guidance.
- Tests 66/66 (`test/showcase-slice.test.js`: real-fixture parser,
  union/dedupe/early-stop/incomplete/retry/cancel, server validation).
- Staging redeployed preview branch `staging`: deployment `3d58b8e6`,
  alias root 200, `/api/me` 401 signed out, served showcase-slice.js
  hash matches local. Bundle via temp KV `kalun-deploy-temp5` (deleted
  after deploy). Production untouched, no GitHub push, no D1 writes.
  Thomas to retry: sign in at alias -> Import from Collectr -> Showcase
  link @kalun -> tick Pokemon Singles portfolios -> Continue (browser
  reads in full, ~1 min) -> preview should reconcile 315 copies ->
  confirm.

### Import scale fix (2026-12-16 late MST)
- Thomas retry hit "Request failed" with the truncated-read warnings
  banner. Root causes at real import scale: `buildImportPreview`
  loaded all ~29k singles + ~46k price rows per preview (free Worker
  CPU), and `importConfirm` issued ~3 D1 queries per card (~720 for
  240 cards; free limit 50 queries/invocation). Slicing/preview could
  succeed, confirm could not.
- Fixes: preview loads only wanted product ids when rows carry
  Collectr ids (full catalogue only for name-matching CSV rows);
  `normalizeImportRow` preserves supplied product id; confirm batches
  (one portfolio lookup, one holdings lookup, chunked `DB.batch`
  writes). Frontend: missing slice script (stale tab) now says
  hard-refresh; slice reader errors surfaced in incomplete message;
  script tags cache-busted `?v=2026-12-16b`. Mock server gained
  `/api/import/showcase/rows`.
- Tests 68/68 (`test/import-scale.test.js`: 240-card confirm under
  50-query budget, id-scoped preview queries).

### Import bounce-back fix (2026-12-16 late MST)
- Thomas retry: slicing ran for the 3 truncated portfolios, then UI
  bounced silently back to picker (looked like failure at 50+, the
  server-complete portfolio). Root cause: preview bound 240 product
  ids in `IN (?,...)`; D1 caps bound parameters at 100/query, so
  `/api/import/showcase/rows` 500'd "too many SQL variables" after
  slicing. The catch wrote the error to `#importError` at the picker
  bottom, below the fold = silent bounce. CORS/slicing proven fine
  live (116 rows/157 exact; mixed 3-sliced + 50+ server rows = 315).
- Fixes: all IN-lists bind one JSON param via `json_each(?)`
  (`IN_JSON` in src/worker.js: finishes, catalogue holdings, insight,
  price changes, import preview/confirm); picker errors render a
  banner at the TOP of the picker (`pickerError`), cancel shows a
  named message; script tags `?v=2026-12-16c`.
- Tests 72/72: import-scale mock enforces D1 100-bind cap;
  mixed truncated+complete-last validation; bounce-path source tests.
  Local e2e with Thomas's real sliced rows: rows endpoint 200,
  240 matched, 157+75+72+11=315 copies.
- Staging redeployed preview branch `staging`: deployment `9946386d`,
  alias root 200, `/api/me` 401, served app.js hash matches local.
  Bundle via temp KV `kalun-deploy-temp6` (deleted after deploy).
  Production untouched, no GitHub push, Thomas's data not imported.

## Scanner Phase 1 (2026-12-17, deploy pending approval)

- Index built: 28,153/28,849 singles (97.59%), 14,301,740 bytes,
  version v1-2026-12-17-73579031, sha256 73579031…ddc13, 0 failures
  (TCGplayer CDN fallback filled 110 TCGdex 404s). Files:
  data/scan-index/{scan-index.bin,manifest.json}, cache data/scan-index-cache/
  (never commit). Rebuild: `python3 scripts/build-scan-index.py`.
- Serving: KV namespace kalun-scan-index
  (f6f0fc300e9e448b977676292368e588), keys `index` + `manifest`, bound as
  SCAN_INDEX in Pages preview config only; auth-gated
  /api/scan-index/{manifest,index}. Manifest uploaded; index NOT yet
  uploaded — connector execute cannot fetch external URLs (403) and
  per-argument limit (~128KB) makes chunked transfer ~114 approval
  pop-ups. Upload index via wrangler/GitHub static asset at sync time:
  `wrangler kv key put --namespace-id f6f0fc300e9e448b977676292368e588 index --path data/scan-index/scan-index.bin`
  then manifest likewise. Update path on catalogue change: rebuild,
  re-upload both keys; version in manifest triggers phone re-download.
- App bundle deploy staged: gzip chunk 0 in KV key deploy-chunk-0;
  chunk 1 approval timed out 2026-12-17, deployment not created.
  Staging still on previous deployment; production untouched.
- Tests 79/79. Spot-check 200 cached images brightened: top-1 175,
  top-5 200, ~56ms/query desktop. Misframed simulation: top-1 168,
  top-5 197. Real-photo benchmark still pending Thomas.

### Scanner slim index deployed to staging (2026-12-17 evening MST)
- Thomas approved slim switch. Builder now defaults `--variants 1`
  (slim, reproducible; `--variants 9` legacy augmented). Rebuilt index
  byte-identical to prepared slim: 28,153/28,849 singles (97.59%),
  1,689,196 bytes, variants=1, version `v2-2026-12-18-0a58ef82`,
  sha256 `0a58ef82…361411`, 0 failures. Matcher hashes 15 query crops
  and full-scans when variants==1; augmented path unchanged. Tests 80/80.
- Upload: gzip+base64 chunks via SCAN_INDEX KV (20 chunk approvals +
  assembly), chunks bulk-deleted after. Assembly hash-verified index and
  bundle before PUT index+manifest to KV and creating Pages preview
  deployment `30f58e67` (branch staging). Alias root 200, `/api/me` 401,
  `/api/scan-index/{manifest,index}` 401 signed out, served
  app.js/scan-match.js hashes match local. Production untouched
  (old search page), no GitHub push, no D1 writes. KV read-back verify
  approval expired; recheck opportunistically. Real-photo benchmark
  still pending Thomas.

### Scanner auto-download, no button (2026-12-17 evening MST)
- Thomas asked for no 'Download scanner data' button. Index now
  downloads itself: idle prefetch after sign-in
  (`requestIdleCallback`, 5s timeout fallback) + `ensureScanIndex()`
  on every Scan-page open (single-flight promise; retries after
  failure). `ensureIndex` manifest version check means updates are
  automatic; IndexedDB cache reused when version matches.
- UI: subtle spinner + 'Preparing scanner… %' status line in Scan
  header, then 'Scanner ready — N cards on this device.' Failure is a
  quiet line (name search still works, auto-retry next Scan visit);
  no button/modal anywhere. Photo taken before ready is queued
  (`waitingForIndex`, album 'Preparing…', sheet note) and matched
  automatically when the index lands — never lost.
- Tests 84/84 (auto-trigger source tests; ensureIndex cached-skip /
  download-and-cache / failure-rejects with stubbed fetch+IndexedDB).
- Deployed staging preview branch `staging`: deployment `54e40d2b`,
  alias root 200, `/api/me` 401 signed out, served app.js contains
  preparing states and no download button. Bundle gzip-chunked via
  SCAN_INDEX KV (2 chunks + assembly, hash-verified, chunks deleted).
  Production untouched, no GitHub push, no D1 writes.

### GitHub sync + daily-sync automation prep (2026-12-17 evening MST)
- Thomas approved queueing: GitHub sync + GitHub Actions daily price
  sync, cron Worker only for portfolio snapshots/staleness. Production
  promotion NOT approved — no merge to main, no production deploy.
- Code synced to TKalun/tcgcollection branch `go-live` (from main
  4adb5cb; old demo files not in this tree remain on the branch —
  snapshot push has no deletions — and go away at production merge).
  Excluded via .gitignore: data/ (raw cache, SQL chunks, scanner index
  + image cache; rebuild `python3 scripts/build-scan-index.py`),
  backups/, dist/, node_modules, .env/.dev.vars. No secrets or
  allowlist email in committed files (grep-verified; wrangler.toml
  ALLOWED_EMAILS is a placeholder, D1/KV ids are identifiers only).
- `.github/workflows/daily-sync.yml`: 23:30 UTC daily (16:30 BC) +
  manual dispatch with dry-run. Restores previous-day TCGCSV cache
  (actions/cache), fetches once, ingest changed-only, applies chunks
  to D1 kalun-tcg via wrangler, verifies prices_updated_on, writes a
  step summary with estimated D1 writes. Needs repo secrets
  CLOUDFLARE_API_TOKEN (scoped Account/D1/Edit) + CLOUDFLARE_ACCOUNT_ID
  — Thomas creates/pastes them; never chat. Schedule only fires from
  the default branch, so it stays inert until production merge.
- Ingest guards for Actions: missing previous-day cache falls back to
  emitting all price rows (WHERE write-guards still cap D1 writes);
  `--known-ids` holds price/history rows for brand-new products not
  yet in the catalogue (FK-fail guard, counted in report) until a
  full catalogue run.
- Cron handler finished: 23:45 UTC (wrangler.cron.toml), one
  INSERT..SELECT portfolio_value_history snapshot for all portfolios
  (condition-adjusted, finish-priced) + sync_stale flag when
  prices_updated_on is older than yesterday. Idempotent. NOT deployed
  yet — deploy with `wrangler deploy --config wrangler.cron.toml`
  when Thomas says go (trivially safe: 3 queries/day).
- Tests 86/86 (test/cron.test.js added). Ingest dry-run offline
  Dec 17 vs Dec 16: 55,670 rows emitted, 0 fetches.
- Daily sync 2026-12-17 applied 2026-12-17 evening MST (manual):
  ingest `--date=2026-12-17 --changed-only --prev-date=2026-12-16`
  (TCGCSV fetched once), 3 new sealed catalogue rows added
  (739089/739090 unpriced, 739092 Mega Rayquaza ex Premium
  Tournament Collection $99) so its price/history rows apply;
  `data/sync-2026-12-17.sql` locally FK-validated (rerun = 3
  sync_state changes), applied via D1 import API in one ingest:
  55,661 changes / 55,675 rows written of the 100k UTC-day budget.
  Verified: prices_updated_on/history_latest_on = 2026-12-17,
  price_history day 20803 = 30,968 + day 20804 = 30,965 rows
  (2 days of history), cards 33,126, prices 45,887. Evening-MST
  cadence keeps each sync in its own UTC write day.

### Card-detail open smoothness, desktop + mobile (2026-12-17 evening MST)
- Thomas: detail sheet not smooth on desktop, asked if loading skips
  animation. Root cause: `openDetail` awaited `/api/cards/:id` (5 D1
  queries) + full innerHTML render BEFORE unhiding the sheet, and
  desktop `.detail.open` had NO animation (only phones had sheet-up).
  So: click -> nothing during fetch -> fully-painted sheet pops in
  (desktop) / animates with full paint cost (mobile).
- Fix both breakpoints: skeleton sheet (known tile name/set/Market/
  image) opens immediately, fetch in parallel, fill held until slide
  finishes (340ms, skipped for reduced-motion), graph+graded paint
  deferred to requestIdleCallback, detail image eager+async decode,
  backdrop fade, transform/opacity-only animation. Desktop now
  sheet-in-right .3s; mobile sheet-up .32s unchanged, closing/swipe
  classes untouched. Stale-fetch guard via state.detailSeq.
- Tests 92/92 (test/detail-open.test.js). Deployed via GitHub: fix
  pushed to branch go-live (7b10c3a), new branch staging created from
  it so git build updates staging alias (direct-upload branch=staging
  now 400s: branch must exist in repo). Staging root 200, /api/me
  401, served app.js?v=2026-12-17c + styles.css hashes match local.
  Production untouched, no D1 writes. Temp deploy chunks deleted.

### Scanner real-photo robustness (2026-12-17 late MST)
- Thomas tested: scan only consistent when clear; in-page camera seemed
  to lack focus; sleeved/toploader had not matched yet. Root cause part 1:
  getUserMedia asked only {facingMode} -> often low-res, no focus control.
  Now: ideal 1920x1080 rear + continuous focus/exposure/WB where
  capabilities allow, tap-to-focus (pointsOfInterest + single-shot, ring
  UI), torch toggle where supported, live sharpness meter (gradient
  energy in guide; Sharp >=10.5 calibrated on catalogue images),
  ImageCapture full-sensor still preferred with guide-crop mapping,
  JPEG 0.92 fallback, low-confidence retake guidance. Phone camera app
  path unchanged. No auto-capture (sharpness guidance instead).
- Matcher: 15 crops -> 68 query variants (base crops to 0.76 scale,
  glare soft-clip normalize, unsharp, +/-3deg rotations) and distance
  reweighted to 0.25*(d64+p64+art) + 3*d256 (query-side only, no index
  rebuild). Simulated sleeve/toploader transforms (glare streaks, haze,
  blur, plastic frame, rotation; n=60/transform, full 28,153 index):
  clear top1/top5 48/59 -> ~49/59, sleeve 30/51 -> 45/59,
  toploader 11/23 -> 39/56, hard 2/4 -> ~14/27 (d256-only proxy).
  Simulations are harsher than a careful real photo; Thomas's labelled
  failing photos remain the tuning gold.
- Tests 94/94.

### Multi-token search (2026-12-17 late MST)
- Thomas: 'dragonite promo' / 'promo dragonite' should return Dragonite
  promos. Search is now multi-token, order-independent, AND-matched across
  name / set name / set abbreviation / rarity / collector number / finish
  (variant + priced sub_types), server-side in catalogueSearch via
  lib.cardSearchSql. Quoted phrases, partial tokens, aliases (promo,
  holo->holofoil, rh->reverse holofoil, first->1st, sv/swsh/sm), and
  whole-word v/ex/gx/vmax/vstar so 'vaporeon v' is not a V card.
  Ranking with a query: exact name, name-prefix, name-token hits, then
  newest set/number; no query keeps set collector order. Client mirrors
  (searchTokensMatch) for Portfolios tiles, Explore set text/suggestions,
  Insight picker; Scan manual search uses the server path. Real catalogue:
  75 Dragonite singles, 22 Dragonite promos. Tests: test/search.test.js.

### Card-number filter removed (2026-12-17 late MST)
- Thomas: card number search bar no longer needed now multi-token search
  covers number. Removed Explore gear "Card number" field, its wiring,
  badge counting, clear-filters entry, and backend `number` param.
  Portfolios gear never had one. No saved filter state existed (only
  theme/currency in localStorage). Number remains a search token
  ('dragonite xy96'). Tests 103/103.

### Search bar alignment (2026-12-17 late MST)
- Thomas: search bar positions don't look the same in Portfolios and
  Explore. Cause: Explore's shell sat inside .panel.add-card (1px
  border + 16px padding), insetting it ~17px per side vs Portfolios'
  full-content-width bar, plus margin overrides on the catalogue
  shell (margin:0) and strip. Fix: unify to the Portfolios spec —
  .panel.add-card chrome removed (transparent, no border/padding/
  margin), search-shell--catalogue class + strip override deleted.
  Same sticky top, width, left edge, gear, strip on both pages,
  desktop + mobile. Cache-bust ?v=2026-12-17g.
  test/search-bar-align.test.js.

### D1 rows-read blowout fix (2026-12-18)
- Dec 18 UTC read 35.6M rows vs 5M/day free limit; reads blocked until
  Dec 19 00:00 UTC (Dec 18 5pm BC). Offenders: /api/market ~250k/load
  (3 price_history scans), Explore sets gallery 60-90k, search LIKE
  ~66k/query (COUNT + page), rarities 33k/load.
- Market: ingest precomputes market_daily aggregates (breadth/movers/
  sets/step ratio, one row/day); Worker serves aggregates (tens of
  rows) with KV cache keyed by prices_updated_on in front; compute
  fallback at most once per price day. Backfill Dec 16-17 prepared in
  data/market-backfill-2026-12-17.sql (scripts/backfill-market.mjs,
  matched 28,378 singles) — apply after migration 004 + read reset.
- Sets gallery: sets.set_size stored (migration 004 + ingest); owned/
  Set Value from holdings join only. Pre-004 fallback: KV-cached sizes
  computed once per price day.
- Search: FTS5 trigram over cards.search_text (migration 005, ingest
  maintains, triggers sync), short tokens LIKE-filtered over candidates,
  window COUNT (no separate COUNT scan), page details by id only.
  Local measure: 'dragonite promo' 22 candidates vs 28,840 scan.
  Pre-005 fallback: single LIKE scan, candidate ids KV-cached per
  unique query per price day.
- Rarities: ingest stores sync_state rarities_json (1 row); KV/distinct
  scan once-per-day fallbacks.
- Migrations split: 004 cheap (market_daily, set_size, rarity index),
  005 expensive writes (search_text ~33k rewrites + trigram index) —
  time 005 against 100k writes/day, after that day's sync lands.
- Tests 117/117 incl. test/rows-read.test.js. No D1 access while
  blocked; deploy via git staging, data endpoints fail until reset.

### Scanner Phase 2 enhanced (opencollect) built 2026-12-18
- Thomas approved build. Runtime public/scan-embed.js: Grookey corner
  detector decode + perspective warp 224x320 + embed_v1_best embedder
  (Apache-2.0, sha-pinned opencollect CDN, CORS *) via onnxruntime-web
  1.31.1 jsdelivr (WebGPU else WASM), brute-force int8 index top-5.
- Embedding index: scripts/build-embed-index.py, 28,153 singles,
  7,432,408 B KTE1 int8, sha256 c890dc17…; ships gzip+base64 static
  asset public/scan-embed-index.b64 (9,043,149 B) to avoid chunked KV
  uploads. Manifest built into Worker (KV embed-manifest overrides).
- Opt-in UI ~46-61 MB total download (models 24.0 + index 9.0 + ORT
  runtime 14.9 WASM / 29.5 WebGPU), Wi-Fi hint, progress, Cache Storage
  versioned; Phase 1 hash instant fallback; never auto-add.
- Tests 138/138. Real-photo benchmark pending Thomas.

### Enhanced scanner auto-download (2026-12-18 evening MST)
- Thomas: "have the enhanced scanner auto download" — opt-in Download
  button/panel removed. Auto-download triggers idle after sign-in
  (hash index first, then enhanced behind it) and again whenever Scan
  opens, so failures retry on the next Scan visit; cached/current
  bundle restores silently, only missing/evicted/newer transfers.
- Quiet progress panel on Scan (MB + %, "standard scanner still works
  meanwhile"), ready/error lines, no cancel (no abort in ScanEmbed).
  Hash scanner remains instant fallback throughout.
- Exception: navigator.connection.saveData (browser data saver
  explicitly on) pauses the ~46-61 MB download with a quiet note;
  turn it off + reopen Scan to start. No settings UI.
- Info copy updated (auto-download, data-saver wait, attribution
  unchanged). Cache-bust ?v=2026-12-18b.

### Mobile freeze fix: scanner download/start split (2026-12-18 night MST)
- Thomas: "the website freezes now on mobile" after auto-download.
  Cause: ensureDownloaded was init — idle after sign-in on ANY page it
  loaded the ORT WebGPU bundle (~29.5 MB), downloaded 33 MB in
  parallel buffering+copying every file, ran a synchronous
  atob/charCode loop over the 9 MB base64 index (101 ms desktop Node,
  several× on phone + GC), then created both model sessions in
  parallel; repeated decode+session creation every reload even when
  cached. Progress re-rendered per network chunk.
- Fix: phase 1 download-only idle after sign-in (sequential, streamed
  to Cache Storage as Blob, no copies, size-checked, cached only when
  complete so a frozen/killed tab re-downloads at most one file);
  phase 2 start only on Scan open (WASM-only ORT ~14.9 MB, no WebGPU
  shader compile; sessions sequential releasing buffers; base64
  decode chunked/yielded, decoded index cached for later opens;
  corrupt/partial index evicted + one retry). Progress throttled
  (200 ms emit / 250 ms render), panel DOM skipped off Scan page,
  overall byte counts. Total download ~48 MB. Cache-bust ?v=2026-12-18c.

### Daily sync 2026-12-18 + migration 004 (interim job, 2026-12-18 evening BC)
- Pre-check: prices_updated_on/history_latest_on = 2026-12-17, ledger
  001-003 only. Ingest `--date=2026-12-18 --changed-only
  --prev-date=2026-12-17` (TCGCSV fetched once; TCGdex/CardCorpus cache
  seeded from Dec 17 after TCGdex fetch failures — changed-only emits no
  sets/cards). 54,606 rows emitted: changed prices + 30,965 history rows
  (day 20805) + market_daily (matched 28,377, stepRatio 0.999086) +
  sync_state. One brand-new product folded in as a catalogue row like
  Dec 17: 739399 Pitch Black Fun Pack (sealed, group 24688, unpriced, no
  price/history rows) -> `data/sync-2026-12-18.sql`.
- Local validation: backup + 002 + sync16 + 003 + CardCorpus fill +
  sync17 replica, then 004 (223 changes), market backfill (3), sync18
  (54,607 changes); FK clean, rerun = 5 changes (market_daily +
  sync_state guards), prices/history dated 2026-12-18, cards 33,127.
- Applied to staging D1 `kalun-tcg` as ONE import (004 + backfill +
  sync18, in that order): status complete, 559 queries, 54,833 changes,
  87,982 rows_written of the 100k UTC-day budget, size_after
  15,675,392. Verified: prices_updated_on/history_latest_on =
  2026-12-18, ledger includes 004, market_daily days 20803-20805,
  price_history day 20805 = 30,965 rows (3 days of history), cards
  33,127, no NULL set_size. Production untouched, no deploy/push.
- Migration 005 NOT applied — write budget: locally it costs 103,535
  row changes (33,127 search_text rewrites + ~70,407 FTS trigram shadow
  writes for 28,848 singles), i.e. over the 100k/day free cap on its own
  before D1 index metering (tonight's import metered 87,982
  rows_written for 54,833 changes), and tonight only ~12k remained
  after the sync. It cannot land in one shot on a sync day, nor alone.
  Needs a split plan (e.g. populate search_text one UTC day, build the
  FTS index under a build name in chunks across days, rename last —
  Worker uses cards_fts as soon as it exists, so a partial index under
  the real name would return incomplete search). Until then the
  Worker's LIKE + KV-cache fallback covers search.

### Scanner beta tags removed, download text to bottom (2026-12-18 night MST)
- Thomas: "remove the beta tags for scanner. And move the Scanner
  download text to the botom". Removed every scanner beta label:
  Scan heading badge, Scan note, matches-sheet note, match status
  lines, enhanced scanner panel title, Info (How it works + Your
  data). No other beta labels existed. Check-the-match wording kept
  without "Beta".
- Scanner download text (standard scanner ready/preparing line +
  enhanced scanner auto-download panel with progress/ready/error)
  moved from above the camera stage to the bottom of the Scan page:
  below the camera panel, above the sticky album bar, scrolling
  with the page (`.scan-download-bottom`). Progress behaviour
  unchanged. Cache-bust ?v=2026-12-18d. Tests 141/141.

### Scan heading + note removed (2026-12-18 night MST)
- Thomas (screenshot): remove the "Scan cards" heading and the
  "Matches are suggestions to verify against your card..." note from
  the Scan page altogether. Both elements removed; section keeps an
  aria-label, `.scan-note` CSS stays (matches sheet still uses it),
  camera stage top margin dropped so no gap is left at the panel top.
  Cache-bust ?v=2026-12-18e.

### Camera auto-opens on Scan page (2026-12-18 night MST)
- Thomas: "can you make the camera open automatically when in the
  scan page?" Route entry to Scan now auto-starts the in-page rear
  camera (same 1920x1080/focus/torch/guide pipeline); leaving Scan
  (or logout) stops the tracks. First visit shows the browser
  permission prompt; once granted it just opens.
- Cancel camera is respected for the rest of that visit — no
  immediate reopen; auto-open resumes on next Scan entry, and the
  Open camera button reopens manually anytime. Denied/unavailable:
  one attempt (no fallback re-prompt on NotAllowedError), plain
  error, Open camera / phone camera app / Upload stay as fallback,
  no retry loop. Single-flight + start-token guard: re-renders
  don't double-start, and a getUserMedia result arriving after
  leaving Scan is stopped and dropped. Album/matches/Add-all
  untouched; auto-open never clears the album.
- Tests 146/146 (new test/scan-camera-auto.test.js: mocked
  getUserMedia lifecycle — enter starts once, leave stops, Cancel
  respected, denied fallback, rapid-switch late stream dropped).
  Cache-bust ?v=2026-12-18f.
- Camera controls layout (same evening): torch (small round
  flashlight icon, yellow when on, slot reserved when unsupported)
  left, wide yellow Take photo pill with camera icon centre, small
  round ✕ cancel right; 48px icon buttons, 56px pill.
  Cache-bust ?v=2026-12-18g. Tests 147/147.

### Cron Worker deployed (2026-12-18 night BC)
- Thomas approved deploying now. Timing fix first: schedule moved
  23:45 UTC -> 03:00 UTC (20:00 BC, after interim ~19:25 BC sync and
  production 23:30 UTC Actions sync); snapshot day = sync_state
  prices_updated_on, stale = prices predate expected BC date.
- Handler extracted to standalone src/cron.js (wrangler.cron.toml
  main); src/worker.js imports shared valuation SQL + handler;
  build-bundle inlines cron.js. Tests 147/147.
- Deployed Worker kalun-tcg-cron via Cloudflare connector: D1 binding
  DB -> kalun-tcg, cron "0 3 * * *", workers.dev subdomain disabled.
  First automatic run 2026-12-19 20:00 BC (schedule created after
  2026-12-18 20:00 BC slot).
- Seeded 2026-12-18 snapshot manually (same INSERT..SELECT):
  1-5 $254.43, 5-10 $414.72, 10-50 $1,983.02, 50+ $895.41,
  missing $3,663.73; verified vs portfolio totals. sync_stale=0;
  last_cron_at left unset until first automatic run. No Dec 16-17
  backfill (not confirmed).
- Blurry Take photo fix + Open camera restyle (2026-12-18 night):
  Thomas: "the take photo button looks blurry" + "make open camera
  button have a similar style". Root cause: capture pill carried
  .primary (selection gradient) but overrode background to flat
  yellow + dark ink, while inheriting --selection-text-shadow
  (dark halo for cream-on-black) — dark text + dark halo on yellow
  read as blur; gradient hover also won on tap. Fix: both pills
  text-shadow/box-shadow none, flat accent-hover, antialiased;
  Open camera now same wide yellow pill with camera icon + label.
  Torch/cancel icons unaffected (never .primary), svg display:block.
  Cache-bust ?v=2026-12-18h. Tests 147/147.
- Camera buttons mockup v4 applied (2026-12-18 night, Thomas
  approved after mockup iterations; v5 cleanup rejected): Take
  photo is now a phone-style 80px circle shutter — solid yellow
  disc, black ring inside the edge, black camera icon, no text
  (aria-label only). Torch left / cancel right are 48px dark grey
  (#3a3a3c) circles, grey flashlight SVG in the emoji form (yellow
  when on), light grey ✕; torch slot still reserved when
  unsupported. Open camera is a wide 56px pill in the site's
  selection gradient (var(--selection-bg)) with cream ink, camera
  icon + label. Auto-open/cancel/denied behavior unchanged.
  Cache-bust ?v=2026-12-18i. Tests 147/147.
- Oval shutter fix (2026-12-18 night, Thomas: "the take photo
  button is oval on mobile"): the phone media query overrode the
  shutter to flex:1 1 auto (leftover from the wide-pill layout),
  stretching the 80px disc wide. Mobile override now flex:0 0 80px;
  shutter + torch/cancel also get flex-shrink:0, aspect-ratio:1,
  box-sizing:border-box. Row total 48+80+48+gaps fits 320px.
  Cache-bust ?v=2026-12-18j.

### Scanner number/symbol tie-breaker (2026-12-18 night MST)
- Thomas approved building OCR card-number reading + set-symbol
  matching after learning the enhanced scanner never reads set/number.
- New `public/scan-ocr.js`: Tesseract.js 6.0.1 (Apache-2.0) worker,
  eng best_int, whitelist + single-line PSM on tight bottom-corner
  zones of a new 700x980 straightened card canvas from
  `ScanEmbed.identify(..., {wantCardCanvas:true})`. Downloads in
  background behind the enhanced scanner (~7 MB; panel copy now
  ~55 MB total), worker starts on Scan open, data-saver respected,
  matches sheet shows immediately and re-ranks async. Early exit on
  exact candidate number.
- Re-rank rules conservative: unique exact number (score 3) or unique
  strong (2, no rival) promotes with "Number match <number>" badge;
  symbol only if score >=0.78 and margin >=0.10 over a different-set
  candidate, badge "Set symbol match"; number evidence beats symbol.
  Weak/absent reads: order unchanged, nothing shown. Never auto-adds.
- Symbol matching is candidate-guided (no all-sets index shipped):
  candidates' own `symbol_url` images -> 32x32 shape masks, mask +
  edge correlation over bottom-corner regions, multi-scale; CORS
  failures skip silently. Runs only if OCR did not resolve.
- Benchmarks (simulated): photo-scale straightened cards (700x980,
  70 catalogue cards, rendered number text, sleeve/toploader glare)
  number read 70/70 clean, 68/70 sleeve, 69/70 toploader (tight zones,
  PSM 7; wide strips were ~27% and catalogue-resolution 245px images
  ~7% — hence the high-res warp). Symbol synthetic shapes: top-1
  60/60 clean, 50/60 sleeve/toploader; confident-threshold hits were
  always correct. Real printed symbols are smaller/detailed — phone
  test is the verdict. PaddleOCR ONNX model package was evaluated but
  not used (failed an execution-risk check; not loaded).
- Tests 156/156 (new test/scan-ocr.test.js). Cache-bust
  `?v=2026-12-19a`. Info attribution for Tesseract.js added.

### Scanner readout footer (2026-12-19 night MST)
- Thomas: fail message if scanner can't read symbol/number, refined
  to "show the symbol and number at the bottom". Matches sheet now
  ends with a muted readout line after the tie-breaker finishes:
  "Checking card number and set symbol…" while it runs, then
  "Read number: 025/165 · Set symbol: [symbol img] Temporal Forces",
  per-half "couldn't read" when only one half resolves, or
  "Couldn't read the card number or set symbol — check the printing
  before adding." when neither does.
- Truthfulness rules (ScanOcr.tieBreakReadout, pure + tested): a
  unique candidate-matching number read shows that candidate's
  printed number (even if several candidates share it); a
  non-matching slash token shows only if read at least twice;
  conflicting exact reads of different numbers count as unread.
  Symbol shows only at the promotion threshold (>=0.78, margin
  >=0.10 over a different-set candidate) and never contradicting a
  number read. A tie-breaker error reports couldn't-read.
- Enhanced path only (hash fallback / manual search show nothing);
  cleared on Use-this re-pick and on fresh identify. Cache-bust
  ?v=2026-12-19b. Tests 159/159.

### Scanner reader real-photo fix: Absol 063/094 (2026-12-19 night MST)
- Thomas's unsleeved Absol (Phantasmal Flames 063/094) photo read
  neither number nor symbol. Reproduced locally with the real
  pipeline (manual-corner warp 700x980 + Tesseract.js 6.0.1,
  best_int, site params): all 4 zones x normal/inverted read
  nothing/garbage. Root causes: (1) zones spanned illustrator line
  + number line + silver border/copyright under single-line PSM,
  and text touched the crop edge — no padding; (2) Mega-era cards
  print a text set code ("PFL EN" box), no symbol icon to match;
  (3) modern-era zone ordering regex missed "ME02:" set names.
- Fix: tight number-line zones (y .940-.982) tried first on the era
  side, normal+inverted interleaved per zone, 24px white padding
  in zoneCanvas (decisive in grid search: padded tight inverted
  zone reads "UPY963/094" -> unique score-2 number promotion;
  unpadded read nothing). Set-code matching: candidate API now
  returns `set_code` (sets.abbreviation, PFL verified in catalogue
  data); exact OCR token (PFL or PFLEN) uniquely matching one
  candidate promotes with "Set code match PFL" badge and footer
  "Set code: PFL (ME02: Phantasmal Flames)". Fuzzy box reads
  (PFL -> QUAL on this photo, best partial "PF") are not trusted —
  on this photo the number carries it and the footer truthfully
  shows number read + set symbol/code couldn't read.
- Regression fixture test/fixtures/absol-063-094-bottom.png.b64
  (bottom-left crop of straightened card, base64 text for snapshot
  pushes). Tests 161/161. Cache-bust ?v=2026-12-19c. No D1 writes.

### Card detail: portfolio section under price history (2026-12-19)
- Thomas: move CURRENT PORTFOLIO / Qty / condition lines / Total
  section under the price history graph. Extracted
  detailPortfolioHtml(); detailHeavyHtml order is now Price
  history -> current-portfolio section -> graded tables. Behaviour
  unchanged (stepper, condition lines, Total); Insight detail
  (no portfolio) renders empty section as before. Section margins
  no longer clear the close button (16px 0 both breakpoints).
  Cache-bust ?v=2026-12-19d.

### Scanner readout: separate number and symbol/code lines (2026-12-19)
- Thomas: "seperate the symbol and number check on the scan? this
  way i know if only 1 fails to read". Matches-sheet footer is now
  two lines, one per check: "Card number: 063/094" / "Card number:
  couldn't read", then "Set symbol: [img] <set>" / "Set code: PFL
  (<set>)" / "Set symbol/code: couldn't read"; both-failed keeps a
  "Check the printing before adding." line. While running each line
  shows its own "checking…": number finalizes after OCR while the
  symbol check still runs. Symbol matching now also runs when the
  number promoted but no set code was read, so the second line
  reports a check that actually happened; a symbol-step failure
  preserves the number result. Truthfulness rules unchanged.
  Cache-bust ?v=2026-12-19e. Tests 162/162. No D1 writes.

### Card detail: name under image, Market under graph (2026-12-19)
- Thomas: move set name / card name / number under the card image;
  move Market price + finish chips under the price-history graph,
  before the current-portfolio section. Rarity + variant chips stay
  with the number under the image. Order is now image -> set ->
  name -> #number/rarity/variant -> Price history -> Market/finish
  chips (new detailMarketHtml) -> current portfolio -> graded
  (first-green badge with graded). Skeleton mirrors it (image
  first, known number/rarity chips, no Market chip); image wrap
  top margin clears the Close pill (30px desktop / 48px phone).
  Insight variant same order minus portfolio section.
  Cache-bust ?v=2026-12-19f. No D1 writes.

### Card price label: Market -> Raw (2026-12-19)
- Thomas: rename wording of Market for card NM pricing to Raw.
  Changed tiles, card-detail chip, Scan match price, Insight
  top-holdings/movers card price, Raw sort header, Min/Max raw
  filters (Portfolios + Explore), qty-sheet/condition-estimate and
  graded-net wording, Info card-price explanation, Scan condition
  aria labels, and CSV export header (Raw USD). Market page/nav,
  Market Index, Market Movers/movers, Market breadth/history and
  portfolio-comparison Market Value keep their names; internal
  market_* names unchanged. Cache-bust ?v=2026-12-19g. No D1 writes.

### Scanner reader: detector-warp gap fix (2026-12-19)
- Thomas rescanned Absol 063/094 (same photo) on phone AND desktop:
  both number and symbol/code lines couldn't read, though the local
  manual-corner warp read 063/094. Reproduced the app path exactly
  (detector quad -> 700x980 warp -> zones -> Tesseract): quad is good
  (score 0.97), no intake downscale (1536x2048 under the 2048 cap),
  served scan-ocr.js matched local. The tight zone at scale 2 read
  "4 0P063/004" — bold 9 misread as 0 on the slightly softer
  detector warp — scoring 0 against 063/094.
- Fix, three layers: (1) zone canvas upscale 2x -> 3x (same zone
  then reads "0P563/094"); (2) candidate-guided one-digit near-miss
  scoring (slash token, same part lengths, exactly one digit
  different, other part exact = score 2; unique-winner rule still
  guards promotion); (3) dedicated modern set-code box crop tried
  first for candidates with set_code (reads "PFL" exactly on this
  photo; exact-token trust unchanged).
- Verified by simulating the exact app path on the detector warp:
  texts include "PFL" and "4 0P563/094", promoted with badge
  "Number match 063/094 · Set code match PFL", readout number +
  set code both shown. Tests 166/166. Cache-bust ?v=2026-12-19h.
  No D1 writes.

### Later: card finish price history (Thomas, 2026-12-19)
- "Lets put card finish history on the list to do later." Current
  history is default-finish only (~31k rows/day); finish history
  would add ~15k writes/day (sync ~55k -> ~70k of 100k budget) and
  grow storage ~50% faster (500 MB cap ~10-13 months vs 15-20).
  Starts collecting when built, no backfill. Not scheduled.

### Scanner reader: Celebrations Pikachu 005/025 (2026-12-19)
- Thomas photo: toploader, holo full-art, white italic number over
  green art bottom-left, small white set symbol. Footer couldn't
  read either. Exact app path reproduced locally (detector quad
  score 0.971, warp clean — toploader edges did not shift it):
  every single-line PSM zone read garbage. The number is thin
  italic outline text; stretch-normalize makes hollow digits, and
  symbol/regulation/star clutter surrounds it. Where OCR got
  close it read the slash as 7 ("0057025"), which scoring did not
  recognise.
- Fix: (1) candidate-guided digit-stream scoring also accepts
  numerator+7+denominator (slash-as-7, score 2, unique-winner
  guard unchanged); (2) number-only zones (bln/brn, skipping
  symbol+regulation) with sparse-text PSM 11 fallback variants,
  run only when single-line zones produced no evidence — sparse
  crop reads "E000570250" on this photo, promoted "Number match
  005/025", footer shows the number; (3) symbol template scales
  extended down (0.45/0.55: printed symbol ~18x13px in the
  half-size region, old floor was 22px).
- Symbol still honestly couldn't-read on this photo: best score
  ~0.46 vs 0.78 threshold (small white linework over art,
  square-distorted template). Number carries it. Absol 063/094
  exact path still promotes; sparse skipped there (evidence
  already scored). Fixture
  test/fixtures/pikachu-005-025-bottom.png.b64. Cache-bust
  ?v=2026-12-19i. No D1 writes.

### Camera resolution ladder + sharpest-frame burst (2026-12-19)
- Thomas approved improvements 1+2. Resolution ladder: ideal
  3840x2160 -> 2560x1440 -> 1920x1080 -> plain rear camera; streams
  validating badly (long side <1280, aspect outside 1.2-2.1, frame
  rate <15) are stopped and the next rung tried; permission denial
  never retries. Status line shows actual track resolution.
- Sharpest-frame burst: Take photo samples 6 video frames over ~0.5s,
  scores guide crop on 100x140 downscale, keeps sharpest full-res
  frame only (losers released; shutter disabled + "Capturing — hold
  steady…" meanwhile). ImageCapture still used only when stream long
  side <1920 (materially higher sensor res); at 1080p+ burst wins.
- Cache-bust ?v=2026-12-19j. No D1 writes.

### Explore: All sets returns to first set (2026-12-19)
- Thomas: the back-to-all-sets button should also move back up to
  the first set. backToSets now awaits the gallery render, then
  scrolls to page top (sticky search offset natural, first set
  fully visible mobile/desktop). Cache-bust ?v=2026-12-19k.
  No D1 writes.

### Explore: infinite scroll replaces Show more (2026-12-19)
- Thomas: auto-show more cards when the bottom is reached instead of
  a button. Explore set view/search (the only paginated card surface;
  Portfolios renders all its cards) now uses an IntersectionObserver
  sentinel with 700px rootMargin prefetch, 48 cards/page.
- Append-only tile insertion (existing images/DOM untouched, scroll
  preserved), duplicate-load guard, generation guard so a filter
  change mid-load can't append stale results, offset advances by raw
  page size only after success (failed page retries via a Try again
  button, never skipped), Show more button remains only as the
  no-IntersectionObserver fallback. Re-entering Explore no longer
  re-appends the current page. Cache-bust ?v=2026-12-19l.
  No D1 writes.

### Scan match row tappable, wording trimmed (2026-12-19)
- Thomas: remove "- check set, number and finish" in scan match;
  press whole card-match area to choose instead of just Use this.
- Removed phrase from enhanced/hash confidence labels (now "Strong
  enhanced match" / "Possible enhanced match" / "Likely match"),
  possible-match status, search-results count, identified status.
  Sheet note now "tap a match to confirm".
- Whole match row is one native button (keyboard Enter/Space,
  aria-pressed, chosen row teal + "✓ Chosen"); Use this remains as
  visual span inside, single trigger, condition/photo unaffected.
- Identified-as status line removed entirely (screenshot clarification);
  number/symbol readout footer kept. Cache-bust ?v=2026-12-19n. No D1 writes.

### Scan finish selector (2026-12-19)
- Thomas approved the mockup: Finish chip row under Condition in the
  matches sheet, only when the chosen card has >1 finishes, chips
  label + Raw price in the selected currency, default pre-selected,
  per-scan like condition (no last-used, no Add-all batch chooser).
- Choosing a finish updates the chosen match price/variant, album
  thumbnail price + finish chip (Rev Holo/Holo short label), album
  Total (condition factor x finish Raw), and Add all, which now
  groups duplicates by product + finish and merges each group with
  that finish's existing holdings (payload carries finish). Re-pick
  of a different card resets finish to its default; re-tap of the
  chosen card keeps it. Single-finish cards show no row. Candidate
  and manual-search APIs already supplied finishes. Cache-bust
  ?v=2026-12-19o. Tests 182/182. No D1 writes.

### Card detail Raw default-finish label (2026-12-19)
- Thomas approved naming the yellow detail chip after the default
  finish when a card has multiple finishes, e.g. "Raw (Holofoil)"
  or "Raw (Normal)", and removing the duplicate default-finish chip;
  other finish chips remain. Single-finish cards keep plain "Raw".
  Card detail only; tiles and Scan unchanged. Cache-bust
  ?v=2026-12-19p. Tests 183/183. No D1 writes.

### Scan match finish hint, sheet note removed (2026-12-19)
- Thomas approved the mockup: finish hint chip on each match row
  under the Raw price, visible before choosing — exactly two
  finishes names the other finish with its price in the selected
  currency ("+ Reverse Holofoil $0.33"), three or more shows
  "N finishes", single-finish rows show nothing. Span inside the
  whole-row choose button, not a separate control; chosen row's
  hint names the remaining finish. Finish selector row unchanged.
- Matches sheet note removed entirely ("Check the match against
  your card. Scanner matches are suggestions: tap a match to
  confirm. Nothing is added until you confirm every scan.") and
  its .scan-note CSS. Readout footer kept. Cache-bust
  ?v=2026-12-19q. No D1 writes.

### Info page refreshed for recent changes (2026-12-19)
- Thomas standing instruction: update Info whenever necessary.
  Reviewed Info against current site and updated: import preview/
  undo + Pokemon-only/graded/sealed reporting; Explore order-free
  search, infinite scroll, All-sets-to-top, Progress/Set Value
  definition; Scan camera auto-open/cancel, resolution ladder,
  sharpest-frame burst, whole-row choose, finish hint + selector,
  separate number and symbol/code readout; Insight five stats;
  Market corrected to singles $5+ index/breadth/movers/hottest-
  coldest (no sealed claim); Raw (default finish) naming, other
  finish chips, default-finish-only price history; graded dated
  Dec 8-9 2026 snapshot; scanner download/credits consolidated
  (TCGCSV/CardCorpus/opencollect/ONNX/Tesseract credits kept).
  No beta/sample wording. Cache-bust ?v=2026-12-19r. No D1 writes.

### Mobile compactness pass + finish-hint wording (2026-12-19)
- Thomas approved applying all of MOBILE_COMPACT_AUDIT.md. Applied:
  scan match side column inline beside price on phones (no full-width
  Use-this row), confidence once, sheet heading "Scan N", Condition
  label, NM note dropped, photo small beside heading, search button
  removed (Enter), none-right shortened; download block collapses
  when ready (no ready lines), one-line downloading title; camera
  fallbacks slim (large again when camera denied), short status
  keeping resolution, Reset label; tiles inline Raw/Total labels,
  rarity off tiles; bulk row counts only, graph % only, Export CSV;
  Explore gallery count only, year-only dates, foot note removed,
  set head small inline logo + combined Progress/Set Value line,
  count "48 of 1,204"; Insight panel headings dropped (selector
  shows stat), Increases/Decreases, comparison share once +
  Unique/Total one line, scope sentence removed; Market method
  "Singles $5+ · N days", breadth label/parent headings dropped,
  panel padding 12px mobile; detail image 240px mobile, Price
  history heading to aria-label, variant chip deduped, current
  portfolio/Qty labels dropped, each-price only qty>1, graded cells
  grade only; drawer note removed; qty sheet header/rows shortened;
  import "nothing is written" only at preview, picker legend and
  truncated per-row reason trimmed; add-all Portfolio label dropped
  + short note; rename text shortened; sign-in sentence dropped;
  empty status lines no longer reserve height.
- Finish hint: chosen row shows no hint; unchosen two-finish hint
  reads "Also: Reverse Holofoil $0.33"; 3+ "N finishes" unchanged;
  Info updated to match.
- Skipped (flag-only in audit / settled wording): sign-out icon,
  sticky current strip, Progress/Set Value tile labels, sticky
  All-sets back bar, collapsing matched import list.
- Cache-bust ?v=2026-12-19s. No D1 writes.

### Insight Top holdings mobile row fix (2026-12-19)
- Thomas screenshot: Top holdings name column collapsed, thumbnail
  overlapped set text. Root cause: the mobile movers rule
  `.change-thumb{display:block}` was unscoped, un-dissolving the
  rank+thumbnail wrapper on every .top-card row and shifting Top
  holdings children into the wrong grid tracks (name in the 38px
  thumbnail column). Scoped to `.change-card .change-thumb`;
  `.change-main` min-width:0 at all widths; Raw label+amount inline
  flex; name/set wrap break-word not anywhere. Movers, Compare,
  Sets, Market and scan match rows checked for the same pattern.
  Cache-bust ?v=2026-12-19t. No D1 writes.

### Info desktop two-column layout (2026-12-19)
- Thomas screenshot: desktop Info panels were a 92ch column hugging
  the left of the 1240px wrap, empty space on the right. At
  >=981px Info is now two panel columns filling the wrap
  (How it works | Prices, Images | Your data); below that the
  92ch column is centered. Mobile unchanged.
- Other pages checked for the same pattern: Portfolios/Explore
  grids and Insight/Market panels are full-width, charts centered
  via .portfolio-graph-chart, Scan column centered by design.
  Info was the only left-hugging column.
- Cache-bust ?v=2026-12-19u. Tests 194/194. No D1 writes.

### Catalogue wrong-image fix: global-unique fallback removed (2026-12-19)
- Thomas spotted McDonald's Promos 2014/2017 Pikachu 005/012 showing
  the Celebrations Pikachu 005/025 image. Root cause: ingest's global
  name+number image fallback normalized both numbers to "5", TCGdex has
  no image for either McDonald's printing, and Celebrations was the
  unique Pikachu #5 with an image, so it was assigned to both.
  Collector numbers repeat across sets, so the fallback is removed:
  TCGdex image from the card's own joined set -> TCGplayer product
  image (correct by productId) -> placeholder. Regression test
  test/image-fallback.test.js. Info wording already described this
  order, no change needed.
- Offline audit on the Dec 18 cache: 1,888 cards changed image/source
  (1,832 TCGdex -> TCGplayer, 56 TCGdex -> no image/placeholder);
  singles with image 28,097/28,848 (97.4%). Largest groups: Prize
  Pack Series 741, Deck Exclusives 259, Miscellaneous 222, Jumbo 198.
  Many old global images were same-art reprints; new images are the
  correct product's own TCGplayer image, usually lower resolution.
- Applied to staging D1 `kalun-tcg`: 1,888 rows updated in 3 batches,
  exactly 1,888 rows_written (usage before: 88,053/100,000 for the
  UTC day; tonight's sync is after the 17:00 BC reset). Verified
  110410/152685 now serve their own TCGplayer product images.
- Scanner impact: all 1,888 affected cards are in the 28,153-card
  web hash/embed indexes and the Android app index, embedded from
  the old (other-printing) images. Indexes NOT rebuilt here; rebuild
  web + app indexes from corrected catalogue images before relying
  on matching for those cards (56 now have no catalogue image and
  would drop out of a rebuild unless another image source is used).

### Scanner indexes rebuilt from corrected images (2026-12-19)
- Rebuilt web hash + embed indexes and Android bundled index from the
  corrected catalogue (global-unique fallback removed). Coverage
  28,153 -> 28,095 cards: 56 now-imageless cards drop out, plus
  Okidogi 111/167 (551683) and Umbreon 059 Cosmos Holo (654638)
  whose TCGplayer CDN images 403. 1,938 images downloaded/re-embedded
  (1,832 corrected + 106 other changed/new URLs vs cache).
- Hash index v2-2026-12-19-e50bd4ab (1,685,716 B) uploaded to
  SCAN_INDEX KV index+manifest, sha256 verified in assembly.
- Embed index v1-2026-12-19-c08fb533 (7,417,096 B), gzip+base64
  static parts 9,019,736 B; Worker manifest version/bytes updated.
- Verified: McDonald's Pikachu 110410/152685 self-match top-1 from
  correct TCGplayer images; Absol top-1 clean/sleeve/toploader
  0.947/0.941/0.949, Pikachu Celebrations top-1 0.861/0.824/0.820
  (offline replica, unchanged/improved).

### Explore gallery set symbols + generated fallback logos (2026-12-19)
- Thomas: add set symbols to all sets on the Explore default page, and
  create logos for sets that don't have one. Gallery tiles now show
  the set symbol (28px desktop / 24px mobile, light chip) beside the
  set name; API already supplied symbol_url (187/222 coverage), missing
  symbols render nothing. No extra reads.
- Logo audit (Dec 18 report): 184/222 sets have a logo, 38 missing —
  mostly Trainer Kits, promos and exclusives (e.g. Deck Exclusives,
  Prize Pack Series Cards, World Championship Decks, Burger King
  Promos, Jumbo Cards, Miscellaneous Cards & Products, ME07: Flowing
  Fists). Those sets now get a generated fallback logo tile:
  black/yellow site-style gradient, Blinker uppercase set name, symbol
  chip when the set has one — deliberately not fake official artwork
  (Info says so). Used in the Explore gallery and the set head, and
  revealed if a real logo image fails to load. Deterministic CSS, no
  image assets.
- Info Explore line + generated-tile note updated. Cache-bust
  ?v=2026-12-19v. Tests 199/199. No D1 writes.

### Explore Set Value = full set total (2026-12-19)
- Thomas: gallery Set Value showed 0 / portfolio-based; it should be
  the sum of all cards in the set. Set Value is now every distinct
  catalogue single in the set, once each at default-finish Raw (NM),
  independent of current portfolio/qty/condition; Progress stays
  current-portfolio owned/set_size. Gallery tile and set head share
  the API field, so both fixed together.
- Efficiency: ingest precomputes per-set totals into sync_state
  `set_values_json` ({date, values}) from the default-finish cents it
  already builds for history (lib.setValuesFromCatalogue); the Worker
  reads that one row. Fallback before it lands for a price day: one
  aggregate scan, KV-cached per price day — never per gallery load.
- Info Explore line updated. Cache-bust ?v=2026-12-19w.

### Explore gallery hides zero-priced sets (2026-12-19)
- Thomas: remove the 6 sets with no priced singles (Kids WB Promos,
  Player Placement Trainer Promos, Ash vs Team Rocket Deck Kit,
  DP Training Kit 1 Blue/Gold, e-Reader Sample Cards) from the set
  gallery. Principled, not hardcoded: Set Value is null (not $0)
  when no single in the set has a price — ingest already omits those
  groups from set_values_json, and the Worker's once-per-day fallback
  aggregate now counts priced singles (KV key bumped to v2). The
  gallery render filters null-value sets (count follows); the API
  still returns them, so cards stay searchable and the set view
  still opens via search/set suggestions, showing Set Value N/A.
  They return to the gallery automatically if prices appear.
- Info Explore line updated. Cache-bust ?v=2026-12-19x.
  Tests 201/201. No D1 writes.

### Custom Energies set logos (2026-12-19)
- Thomas: create custom logo images for Energies sets (e.g. SVE: use
  the SV logo with energy cards in it). Audit: only two Energies
  groups exist — SVE Scarlet & Violet Energies (24382) and MEE Mega
  Evolution Energies (24461) — and neither has official logo artwork
  (TCGdex sve/mee logo null; CardCorpus fills only the SVE symbol).
- scripts/build-energy-logos.py composites each era logo (TCGdex
  sv01/me01) over a fan of that set's 8 basic energy cards (TCGplayer
  product images) on the black/yellow tile with an ENERGIES pill, so
  it cannot be mistaken for the era base set. Output SVG with embedded
  base64 JPEG (1200x675, ~200 KB each) in public/set-logos/ — text,
  so it pushes through the GitHub snapshot route.
- CUSTOM_SET_LOGOS in src/lib.js maps group_id -> asset; the Worker
  overrides logo_url in the sets API (no D1 write), ingest records
  logo_source='custom' on a full catalogue run. Info notes the custom
  generated Energies logos. Cache-bust ?v=2026-12-19y. Tests 203/203.

### SVE Energies logo not showing (2026-12-19)
- Thomas: SVE custom logo missing on site (MEE fine). Cause: the
  generated sve.svg carried a raw `&` in its aria-label ("Scarlet &
  Violet"), making it invalid XML; browsers refuse such SVGs as
  <img>, so the generated fallback tile showed instead. Asset fixed
  to `&amp;`, builder now quoteattr-escapes the label, regression
  test asserts no unescaped ampersand, and the SVE logo URL is
  cache-busted (?v=2) so a cached broken response cannot linger.
  Cache-bust ?v=2026-12-19z.

### Daily sync 2026-12-19 (interim job, 2026-12-19 evening BC)
- Pre-check: prices_updated_on/history_latest_on = 2026-12-18, ledger
  001-004 (005 still deferred, split plan awaiting Thomas's go).
  Ingest `--date=2026-12-19 --changed-only --prev-date=2026-12-18`
  (TCGCSV fetched once, cache-resumed after two fetch failures at
  concurrency 4, finished at concurrency 2; TCGdex/CardCorpus cache
  seeded from Dec 18). 55,586 rows emitted: 24,615 changed prices +
  30,965 history rows (day 20806) + market_daily (matched 28,383,
  stepRatio 1.002644) + sync_state incl. first `set_values_json`
  (214 sets, $619,772.68). Eight brand-new sealed products folded in
  as catalogue rows like Dec 17/18: 739412-739417, 739419, 739420
  Wonderful Waters Mini Tin range (group 2374, unpriced, no
  price/history rows) -> `data/sync-2026-12-19.sql`.
- Local validation: backup + 002 + sync16 + 003 + CardCorpus fill +
  sync17 + 004 + market backfill + sync18 replica, then sync19
  (55,594 changes); FK clean, rerun = 6 changes (market_daily +
  sync_state guards), cards 33,135, history day 20806 = 30,965.
- Applied to staging D1 `kalun-tcg`: D1 import upload is unreachable
  from the connector (external PUT 403), so the sha256-verified SQL
  was staged gzip+base64 in SCAN_INDEX KV (6 chunks, deleted after)
  and applied via multi-statement /query batches in file order
  (first sequential batch timed out at statement ~72 with 7,100
  price rows in; resumed idempotently from statement 70). Total
  55,594 changes, matching the replica exactly; ~55.6k rows_written
  of the 100k UTC-day budget. Verified: prices_updated_on/
  history_latest_on/catalogue_ingested_on = 2026-12-19, price_history
  day 20806 = 30,965 rows (4 days of history), cards 33,135,
  market_daily days 20803-20806, set_values_json dated 2026-12-19.
  Production untouched, no deploy/push.

### Custom logos for all logo-less sets (2026-12-19)
- Thomas liked the Energies logos and asked for custom logos for the
  sets that don't have one, design at Jarvis's discretion. Audit:
  38/222 groups have no TCGdex/CardCorpus logo; SVE/MEE already
  custom. scripts/build-custom-set-logos.py generates the other 34
  in the same style (1200x675 SVG, embedded JPEG, quoteattr-escaped
  labels): era logo where one fits (Trainer Kits, promos by era,
  Classic, Prize Pack, First Partner, SEA) or styled set-name title
  (Deck/Blister Exclusives, League & Championship, World
  Championship Decks, Jumbo, Professor Program, Pikachu World,
  Miscellaneous, Player Placement), yellow theme pill, mascot
  subtitle for Trainer Kits, fan of the set's own representative
  cards (mascots first, then Raw price, name-diverse, best centre)
  from the pinned Dec 19 TCGCSV cache. Sets with no card images
  (Player Placement, DP Training Kit 1 Blue/Gold with blue/gold
  accent, Ash vs Team Rocket, e-Reader Sample) get title/pill only.
  Includes the 6 zero-priced gallery-hidden sets (direct set view
  still shows a logo). Left on the generated name tile on purpose:
  ME07: Flowing Fists (24955) and First Partner Collection 2026
  (24584) — future sets with no singles yet, where a custom override
  would mask the official logo when it lands.
- CUSTOM_SET_LOGOS now maps 36 groups; Worker override + ingest
  logo_source='custom' unchanged. Info updated (custom logos, not
  official artwork, name tile is load-failure fallback only).
  Cache-bust ?v=2026-12-19aa. Contact sheet checked visually.
  Tests 205/205. No D1 writes.

### Furious Fists / Undaunted logos missing (2026-12-19)
- Thomas: XY - Furious Fists and Undaunted show no official logo.
  Cause: joins were right (xy3/hgss3, CardCorpus clean too) and both
  sources list a logo, but ingest appended `.webp` to TCGdex's
  extensionless logo base without probing when the field was present —
  xy3/hgss3 `logo.webp` 404 while `logo.png` serves, and the broken
  URL blocked the CardCorpus fallback, so the generated name tile
  showed. Same class: WoTC Promo `logo.webp` 404 / `logo.png` serves;
  Pitch Black + McDonald's 25th `symbol.png`/`symbol.webp` 404 with
  CardCorpus symbols available.
- Fix: ingest HEAD-probes logo webp+png and symbol png+webp for every
  joined set (lib `pickDexArtworkUrl`: first 200 wins, all-miss falls
  through to CardCorpus). Audit of all 148 TCGdex logo.webp / 148
  symbol.png URLs found only those five broken. Staging D1 minimal
  updates: 1481/1403/1418 logo_url -> .png, 24688/2782 symbol_url ->
  CardCorpus (5 rows written). Changed-only sync drops sets rows, so
  the D1 updates are what lands this now; ingest fix prevents
  recurrence on full runs. Tests 206/206. No public files changed,
  cache-bust unchanged ?v=2026-12-19aa.

### No-image card placeholder (2026-12-19)
- Thomas screenshot: Blaziken 14/111 (National Championships) [Staff]
  tile showed tiny alt text top-left, RAW N/A; most notable in World
  Championship Decks. Cause: no image exists at source (TCGplayer
  imageCount 0, no TCGdex image; 751/28,848 singles missing, WCD
  411 imageCount-0 products, League & Championship 36) and the
  placeholder span had no centred card-shaped box; onerror removed
  src, leaving a broken img alt artifact.
- Fix: thumbImg renders a card-aspect placeholder tile (name,
  set · #number, "No image", dashed border, centred) for null
  image_url, and onerror swaps the img for the same tile via
  data-ph/outerHTML (alt="" since name is adjacent). Small-thumb
  contexts (Insight change-thumb 40px, Scan album 54/47px) size the
  placeholder like the img and hide the set line. Detail sheet gets
  the larger variant. Cache-bust ?v=2026-12-19ab.
- Audit: random 240 TCGplayer imageCount>=1 URLs all HTTP 200;
  known exceptions Okidogi 111/167 (551683) and Umbreon 059 Cosmos
  Holo (654638) return 403 despite imageCount 1 — onerror placeholder
  now covers them in the UI.

### Web Scan removed — scanning solely in Android app (2026-12-19)
- Thomas decision: remove Scan feature from website; scan solely app.
- Removed Scan nav/page/camera/album/matches sheet/dialogs and all
  scan UI code from public/app.js; index no longer loads
  scan-match.js/scan-embed.js/scan-ocr.js, so website downloads no
  scanner code/data. Nav is 5 items: Portfolios/Explore/Insight/
  Market/Info (repeat(5,...)); #scan falls back to Portfolios.
- Backend scan-index/scan-embed endpoints and scanner assets/modules
  stay in repo for the app/future. Info: scanning in Android app,
  photos on-device, opencollect/ONNX/Tesseract attribution kept.
- Cache-bust ?v=2026-12-19ac. Tests 179/179 (obsolete web-Scan UI
  tests replaced with absence assertions; module/backend tests kept).

### Production promotion + sign-in graph crash (2026-12-19)
- Thomas approved production promotion. PR #1 go-live -> main merged
  (9786a49), production deployment c7e8a8d7 on
  kaluntcgcollection.pages.dev; old demo files removed, old D1/Worker
  kept as rollback. Production Pages config: D1 DB -> kalun-tcg, KV
  SCAN_INDEX, APP_ORIGIN production, Google secrets preserved.
- Sign-in first failed invite check: ALLOWED_EMAILS still held the
  wrangler.toml placeholder in production+preview and the allowlist
  table was empty (staging had only appeared fine via a still-valid
  session). Fixed by inserting Thomas into allowlist + setting
  ALLOWED_EMAILS in both configs; config checks must verify values,
  not just presence.
- Then landing crashed: "Cannot read properties of undefined
  (reading 'portfolio')". Cause: state.graphRange was never
  initialised; graphBlock('portfolio', ...) read
  state.graphRange['portfolio']. Latent until portfolio history
  reached two points (Dec 18 + Dec 19 snapshots), so it surfaced on
  first production sign-in. Fix: graphRange: {} in state, optional
  chaining on reads, ||= on range-button write. Regression
  test/graph-range.test.js loads the real frontend in a vm and
  renders a two-point portfolio graph. Cache-bust ?v=2026-12-19ad.
  Tests 182/182.

### Drawer drag-to-reorder (2026-12-19)
- Thomas: Edit order should drag portfolios instead of up/down
  arrows. Arrows removed; each row gets a drag handle (⠿,
  touch-action:none) in edit mode. Pointer events (touch + mouse):
  dragged row lifts/follows, siblings shift to open the drop gap,
  drop persists via existing POST /api/portfolios/reorder,
  pointercancel reverts with no write. Keyboard: focus handle +
  ArrowUp/ArrowDown. Info Portfolios line updated.
  Cache-bust ?v=2026-12-19ae. Tests 183/183.

### Mobile page-nav grid + boldness (2026-12-19)
- Thomas: mobile nav looked bold and still differed from the app.
  Audit: desktop nav is 22px icons (2-unit stroke) with 15px/700
  labels; mobile shrank icons to 18px and labels to
  clamp(9.5px,2.7vw,11.5px) but kept 700 and the 2-unit stroke, so
  both read relatively bolder. App 0.20 mirrors those mobile metrics
  (18dp icons, 2-unit stroke, Blinker Bold clamp labels), selected
  and unselected alike; only colour/gradient/shadow change.
- Fix: mobile grid drops the leftover Scan column
  (1.35fr 1fr .95fr .95fr .62fr for the five tabs), labels step
  down to 600, icon strokes to 1.7 (Info dot 2.8 -> 2.4). Desktop
  unchanged. Cache-bust ?v=2026-12-19af. Tests 186/186.

### Mobile page-nav icon stroke halved (2026-12-19)
- Thomas: try 50% less boldness. Interpreted as half the original
  2-unit icon stroke: mobile website nav icons 1.7 -> 1.0, Info dot
  2.4 -> 1.4; labels unchanged at 600, desktop unchanged.
  Cache-bust ?v=2026-12-19ag.

### Daily sync 2026-12-20/21: first GitHub Actions run landed late, misdated (interim job check, 2026-12-20 evening BC)
- Pre-checks: 18:15 BC migration-005 job found prices_updated_on
  still 2026-12-19 (Actions 23:30 UTC run had not landed; workflow
  page showed 0 runs earlier that evening), so evening 1 deferred.
  Interim job check later that evening (approval wait; ~21:55 BC)
  found prices_updated_on/history_latest_on/catalogue_ingested_on
  = 2026-12-21 — the Actions run started after midnight UTC and
  the workflow computes DATE as `date -u +%F`, so it synced the
  Dec 20 TCGCSV file under the Dec 21 label. PREV=2026-12-20 cache
  did not exist, so prevCacheMissing: full price emit
  (write-guarded) and market_daily skipped (Worker KV compute
  covers; market_daily still ends day 20806 = Dec 19).
- Verified in D1 `kalun-tcg`: price_history day 20806 (Dec 19)
  30,965 rows, day 20807 (Dec 20) ABSENT, day 20808 (Dec 21)
  30,953 rows. Dec 20 is a permanent history gap unless the
  Dec 21 rows are relabelled to Dec 20 before the Dec 21 23:30 UTC
  run overwrites day 20808 with Dec 21 prices (not done here:
  interim scope is no backfill/relabel surgery; knock-ons would
  include sync_state and the Actions cache key saved as
  tcgcsv-cache-2026-12-21 vs tomorrow's PREV=2026-12-20 restore).
- No interim sync run tonight: prices already advanced past
  today BC; re-syncing as Dec 20 would regress sync_state and
  duplicate the same TCGCSV file. Actions is confirmed live on
  main and advancing prices on its own, so interim cron job
  `kalun-tcg-interim-daily-sync` retired itself per its
  instructions. Fix still needed (needs Thomas: Jarvis's GitHub
  App lacks workflows permission): compute DATE/PREV in
  America/Vancouver in daily-sync.yml so a run delayed past
  midnight UTC still labels the BC/TCGCSV day correctly.

### Relabel Dec 21 -> Dec 20 (2026-12-20 late BC, Thomas chose relabel)
- Bookmark 0000008e-...2d195; UTC Dec 21 usage 54,974 before.
  price_history 20808->20807 (30,953), portfolio snapshots
  2026-12-21->2026-12-20 (4), sync_state dates + set_values_json
  date -> 2026-12-20. Total 30,965 rows written; UTC Dec 21 usage
  ~85,939/100k. Verified Dec 20 present / Dec 21 absent;
  market_daily still ends Dec 19.
- Knock-on: Dec 21 23:30 UTC Actions sync has ~14k headroom, likely
  cap-fails partway. Interim backup cron re-created daily 19:25 BC
  (date + full-history-count check, completes partial applies).
  Migration 005 shifted to Dec 22/23/24. Workflow DATE must move to
  America/Vancouver (Thomas paste; file in goal files/).

### Daily sync 2026-12-21 (interim backup job, 2026-12-21 evening BC)
- Pre-check: prices_updated_on/history_latest_on = 2026-12-20, no
  price_history day 20808 — the Dec 21 23:30 UTC Actions run wrote
  nothing observable (expected: only ~14k UTC-day headroom after the
  relabel). market_daily still ended Dec 19 (20806).
- Ingest `--date=2026-12-21 --changed-only --prev-date=2026-12-20`
  (TCGCSV fetched once, concurrency 2; TCGdex/CardCorpus cache seeded
  from Dec 19; known-ids from D1). Prev TCGCSV cache missing locally,
  so ingest emitted all 45,814 price rows write-guarded and skipped
  market_daily; changed rows were then diffed against D1's Dec 20
  prices locally: 24,462 changed + 30,950 history rows (day 20808) +
  sync_state incl. set_values_json (214 sets, $609,038.08) ->
  `data/sync-2026-12-21.sql`. No held brand-new products (0); TCGCSV
  catalogue 33,134 vs D1 33,135 (one product gone upstream).
- Local validation (seeded replica: known cards + D1 prices):
  55,417 changes, history 20808 = 30,950, no orphans, rerun = 5
  (sync_state guards). Applied to D1 `kalun-tcg` in 6 gzip chunks
  via connector execute (25-statement /query batches): 55,417
  changes exactly, ~55.4k rows_written of the fresh UTC Dec 22 cap.
  Verified prices/history/catalogue = 2026-12-21, day 20808 = 30,950,
  cards 33,135, prices 45,934.
- Market chain repair: backfilled market_daily Dec 20 (20807,
  matched 28,378, stepRatio 0.999508) and Dec 21 (20808, matched
  28,376, stepRatio 1.001874) from price_history matched singles,
  aggregates as lib marketAggregates (SQL aggregates + JS rounding;
  `data/market-backfill-2026-12-21.sql`, 2 rows). Verified
  market_daily contiguous 20803-20808 (Dec 16-21).
- Interim job NOT retired: Actions has not yet landed a full day
  cleanly (Dec 21 wrote nothing). Note the budget interaction: this
  backup's ~55.4k writes land in UTC Dec 22, so the Dec 22 23:30 UTC
  Actions run shares that UTC day's 100k cap (~44k headroom) and may
  cap-fail partway if it starts on time; if GitHub delays it past
  midnight UTC it should land full with the correct BC date (DATE
  fix live), the backup then skips and retires. Migration 005
  evening 1 (Dec 22 18:15 BC) guard will defer if Dec 22 prices have
  not fully landed by then.

### Mobile brand left edge (2026-12-21)
- Thomas: site logo slightly covered/inset by portfolio drawer on
  mobile/app; move it all the way left without moving other things.
  On <=640px drawer pages (lists/catalogue) content keeps 36px
  drawer inset, but .brand alone transforms translateX(-24px) back
  to the usual 12px left edge. Transform only: currency/theme/
  sign-out and all content keep exact positions; desktop and
  non-drawer pages unchanged. Cache-bust ?v=2026-12-21ah.
  Tests 187/187.

### Favicon logo (2026-12-21)
- Thomas uploaded logo (71x56 PNG, black background) now browser tab
  favicon: public/favicon.svg (square-padded logo embedded, since
  snapshot push is UTF-8 only), linked with cache-bust
  ?v=2026-12-21ai; asset cache-bust bumped ah -> ai.
