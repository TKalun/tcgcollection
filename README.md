# Kalun TCG Collection — Prototype v1

Branch: `prototype-v1` (do not merge to `main` yet, do not deploy yet).
Live v1 target (not yet deployed): https://kaluntcgcollection.pages.dev/

## What this is

A free, multi-game-ready collection site. Pokemon first; MTG / One Piece /
Digimon / Palworld later. Each card has a `game` field (default `pokemon`)
in the data, the D1 schema, and the lists, so other games plug in without
a redesign.

Seed data: **240 Pokemon Singles cards, 315 by quantity, $3,511.77 raw
total**, checked Dec 8–9, 2026, from the Collectr showcase @kalun.
Source files: `data/pokemon-singles-graded.csv` (audit copy) and
`data/cards-*.json` (what the app loads). Prices are numbers or N/A only —
no price was invented.

## What v1 does

- **Demo login** (`index.html`) — clearly labelled demo. Any username /
  password works. See the security warning below.
- **Main app** (`app.html` + `app.js`, styled by `styles.css`, wallpaper
  `cMegaXWallpaper.png` kept): all 240 cards on load.
- **Search** by name / set / card number.
- **Filters:** portfolio (list), set, rarity, raw-price range, and
  worth-grading colour.
- **Sort:** name, raw price ↑/↓, PSA 9 net, PSA 10 net, total value (raw × qty).
- **Pricing shown:** raw, PSA 9, PSA 10, TAG 9, TAG 10, plus a detail panel
  with the full PSA 1–10 / TAG 1–10 table, per-grade nets, and Source Notes.
- **Worth-grading colour** — net = graded price − raw price − grading fee
  (shipping excluded). Green net > $25, amber $0.01–$25, red net ≤ $0.
  The baseline is **PSA 9 net** (the realistic outcome for a raw card);
  PSA 10 is shown as upside, and the detail panel shows the **PSA 8
  downside** (PSA 8 net vs PSA 9 net, with a warning when a green-at-9
  card goes negative at 8).
- **Lists:** the four Pokemon Singles portfolios are the default lists.
  Create / delete custom lists, move a card with its per-row dropdown,
  or bulk-select (checkboxes, incl. "select all shown") and move many at
  once. Each card lives in exactly one list, so per-list counts and raw
  totals never double-count. Lists persist in the browser (localStorage)
  in v1; the D1 schema (`sql/schema-v1.sql`) is per-user for v2.
- **Update Prices button:** tries the free, no-key TCGCSV daily file
  (TCGplayer raw prices only). TCGCSV carries no graded prices and v1 has
  no TCGplayer product-id mapping for these cards, so on success *or*
  failure it keeps the cached seed and says so, with a timestamp. No
  prices are ever silently changed. The seed is labelled
  "last updated Dec 8–9, 2026" everywhere.
- **Export filtered view** as CSV.

## Grading fees used (Dec 2026)

- PSA: $39.99 ≤$500, $59.99 ≤$1,000, $79.99 ≤$1,500, $199 ≤$2,500,
  $349 ≤$5,000, $599 ≤$10,000, $999 above. Tier set by the graded price.
  Verified: Arceus XY83 PSA 9 net $1,340.07; Palkia (Call of Legends 19)
  PSA 9 net $1,094.60.
- TAG: $29.95 ≤$250, $39.95 ≤$500, $59.95 ≤$1,000, $79.95 ≤$1,500,
  $149.95 ≤$2,500, $299.95 ≤$5,000. Verified: Gyarados (21) TAG 10 net
  $3,136.34.

## Caveats (carried over from the seed data — do not ignore)

1. PriceCharting PSA 7–9 figures are **any-grader sold averages, not
   PSA-only**. Only PSA 10 is PSA-specific.
2. Low PSA grades are **not comparable across portfolios**: the 5-10 file
   filled PSA 2–6 from PriceCharting's grade model; the other three files
   left PSA 1–6 N/A as estimates, not live sold values.
3. TAG is thinly traded: TAG 10 on 27/240 cards, TAG 9 on 6/240, TAG 1–6
   on 0/240.
4. Some PSA 10 prices are volatile or single-sale driven — flagged per
   card in Source Notes (click a card for its notes).

## ⚠️ Security warning — demo login is NOT real auth

The original Worker login returned `btoa(username:Date.now())` with **no
password check**, and prototype-v1 keeps that behaviour so the demo flow
can be tested. Anyone can forge a token. The UI says "demo login" on
every page, and `index.js` falls back to a local demo token when the
Worker is unreachable so the prototype works statically.

**Do not use a real password here, and do not ship this as-is.** v2 must
add real password hashing (scrypt/argon2) against `users.password_hash`
and signed tokens with a server secret (`wrangler secret put JWT_SECRET`),
and verify the token on every `/api/*` route.

## What was removed

- The hardcoded pokemontcg.io API key in the old `search.js` is **gone**.
  No API key, secret, or token is committed anywhere on this branch.
  `search.js` is now a 3-line redirect stub; `search.html` redirects to
  `app.html`.
- pokemontcg.io is **not used at all** — it is deprecated and shuts down
  March 1, 2027.

## Free-only

No paid APIs, no Collectr PRO. Raw prices: TCGCSV (free daily TCGplayer
mirror). Graded prices: the Dec 2026 seed only, until a free graded
source is mapped in v2. (Pokemon Price Tracker has a free tier of
100 credits/day and lists TAG, but that would take 3+ days for all 240
cards and is not wired in yet.)

## Files

| File | What it is |
|---|---|
| `index.html`, `index.js` | Demo login page |
| `app.html`, `app.js`, `styles.css` | The v1 app |
| `search.html`, `search.js` | Redirect shims to `app.html` (old search page replaced) |
| `data/cards-1-5.json`, `cards-5-10.json`, `cards-10-50.json`, `cards-50-plus.json` | Seed cards (240 total) |
| `data/pokemon-singles-graded.csv` | Audit copy of the seed CSVs |
| `sql/schema-v1.sql` | D1 schema: users, cards, lists, list_items, prices, price_updates |
| `sql/seed-v1-*.sql` | Seed data, one file per portfolio (apply after the schema) |
| `worker/index.js` | Worker: demo login + `GET /api/cards`, `GET /api/lists`, `POST /api/prices/update` |
| `wrangler.toml` | Unchanged (D1 binding `tcgcollection-db`) |

## Preview / test locally

```bash
git checkout prototype-v1
python3 -m http.server 8000
# open http://localhost:8000/index.html
# log in with any name (demo), you land on app.html with all 240 cards
```

Checks that were run before pushing (see `app.js` fee tables):
- 240 cards, 315 by quantity, $3,511.77 raw total — matches the seed CSVs.
- Arceus XY83 PSA 9 net $1,340.07, Palkia PSA 9 net $1,094.60,
  Gyarados (21) TAG 10 net $3,136.34 — all reproduce exactly.
- No API key / secret / token strings in the branch (grep for
  `pokemontcg.io`, `X-Api-Key`, and the old key value: only the removal
  notes in this README and in `search.js` mention them).

## Deploy to Cloudflare (only when Thomas approves — NOT done in v1)

```bash
git checkout prototype-v1
npx wrangler d1 execute tcgcollection-db --file=sql/schema-v1.sql
npx wrangler d1 execute tcgcollection-db --file=sql/seed-v1-1-5.sql
npx wrangler d1 execute tcgcollection-db --file=sql/seed-v1-5-10.sql
npx wrangler d1 execute tcgcollection-db --file=sql/seed-v1-10-50.sql
npx wrangler d1 execute tcgcollection-db --file=sql/seed-v1-50-plus.sql
npx wrangler deploy            # Worker
npx wrangler pages deploy .    # Pages (or push to main and let Cloudflare build)
```

## What remains for v2

- Real auth (password hashing + signed tokens + per-user rows in D1).
- Live price sync: TCGplayer product-id mapping for the 240 cards so the
  Update Prices button can actually refresh raw prices from TCGCSV, and
  a graded source for PSA/TAG (free tier is rate-limited — see above).
- Collectr Showcase scraper (public showcase, no PRO): import/refresh
  cards directly instead of the static seed, using BinderDex's import
  preview only as a cross-check of what matched.
- Multi-game: MTG / One Piece / Digimon / Palworld price adapters
  (Palworld has no established pricing API yet — manual prices first).
- Price history charts and per-list alerts.
