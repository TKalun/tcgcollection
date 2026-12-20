# Image gap-fill audit — TCGplayer fallback (2026-12-15, cache only)

Question: TCGdex card images cover 22,937/28,849 singles (79.51%), set logos
148/222 groups, symbols 149/222. Can the already-cached TCGCSV product data
fill the gaps, with no new paid source and no pokemontcg.io dependency?

**Answer: yes for card/product images, no for set logos/symbols.** Implemented
as fallback order TCGdex → TCGplayer → name placeholder. Singles coverage
rises to **28,153/28,849 (97.59%)**; the remaining 696 singles (2.41%) have
no usable image in either source. This is a hotlink to TCGplayer's CDN —
see "Licensing / hotlink caveat" before deploy; it is Thomas's call.

## Method

Cache only, no network: `data/2026-12-15/tcgcsv/products/*.json` (222 files,
33,123 products) joined by `productId` to the pre-change ingest output
(schema + `data/sql/*.sql` loaded into local SQLite: kind, group,
TCGdex `image_url`). Classification and TCGdex coverage are therefore exactly
the dry-run's, not re-derived. After implementing, ingest was rerun
`--offline` (0 fetches, 667 cache hits) and the regenerated chunks were
re-validated in SQLite (below). Image URLs themselves were **not** fetched or
HEAD-probed in this audit, so "coverage" means "a real image is recorded
upstream", not "the URL was verified live today" — first staging load is
that check, and the frontend `onerror` placeholder covers breakage.

## What the cached TCGCSV data carries

Every product (33,123/33,123) has:

- `imageUrl` — always non-empty, always exactly
  `https://tcgplayer-cdn.tcgplayer.com/product/<productId>_200w.jpg`
  (single host, single size 200w, embedded id always matching `productId`,
  0 exceptions). Because the URL is pattern-generated, its mere presence
  proves nothing.
- `imageCount` — the discriminating field: 1 for 31,771 products, 2–5 for
  161, and **0 for 1,191 (3.60%)**. `imageCount: 0` products still carry the
  pattern URL, but upstream records no image for them (e.g. Player Placement
  Trainer promos, XY/SM trainer-kit cards, future presale sealed). Storing
  those URLs would claim 100% coverage while very likely rendering
  placeholders/broken images, so the fallback requires `imageCount >= 1`
  and re-validates the URL pattern + productId before storing
  (`pickCardImage` / `tcgplayerImageUrl` in `src/lib.js`, unit-tested).

No other image-ish field exists: product keys are productId, name, cleanName,
imageUrl, categoryId, groupId, url, modifiedOn, imageCount, presaleInfo,
extendedData (no image fields inside extendedData). `url` is the TCGplayer
product page, not an image.

**Set logos/symbols: nothing helps.** Cached groups carry only groupId, name,
abbreviation, isSupplemental, publishedOn, modifiedOn, categoryId — no logo,
symbol, or image field. A product image is not a set logo and must not be
substituted for one. Logos stay 148/222 (66.67%), symbols 149/222 (67.12%),
gaps render the set name, as before.

## Coverage before / after

Singles (28,849):

| | Before (TCGdex only) | After (+ TCGplayer fallback) |
|---|---|---|
| With image | 22,937 (79.51%) | **28,153 (97.59%)** |
| Missing | 5,912 | **696 (2.41%)** |
| Numbered singles (28,255) | 22,937 (81.18%) | 27,716 (98.09%) |
| Unnumbered singles (594) | 0 | 437 (73.57%) |

The fallback fills 5,216 of the 5,912 TCGdex-missing singles (88.23% of the
gap) — including the groups TCGdex structurally cannot cover: World
Championship Decks (+1,543 of 1,954), League & Championship (+575/611),
Miscellaneous Cards & Products (+363/390), Deck Exclusives (+279/291),
Jumbo Cards (+139/148), the three Battle Academy groups (+413/414),
Prize Pack Series (+132/132), Shiny Vault (+122/122), Galarian Gallery
(+70/70). It is also the *correct printing's* image (keyed by productId),
unlike the TCGdex global name+number match, which can show another
printing's art — TCGdex still wins where present because its images are
larger/cleaner (`low.webp` vs 200px-wide JPEG; TCGplayer 200w will look
soft in card detail, fine on tiles).

Remaining 696 singles with no image in either source, by group (20 groups):
World Championship Decks 411, XY Trainer Kit: Bisharp & Wigglytuff 58,
XY Trainer Kit: Latias & Latios 54, SM Trainer Kit: Lycanroc & Alolan
Raichu 52, League & Championship Cards 36, Miscellaneous Cards & Products
27, Deck Exclusives 12, SM Promos 10, Jumbo Cards 9, My First Battle 8,
Player Placement Trainer Promos 4, Diamond and Pearl Promos 4, and 11
across 8 further groups. All 696 are `imageCount: 0` upstream. These render
name tiles; only a new source (or manual scans) fills them.

Sealed/other (never attempted via TCGdex, nothing displays them yet — the
API filters `kind='single'`): sealed 2,892/2,991 (96.69%) and other
1,283/1,283 (100%, code cards + VSTAR Token) now carry a TCGplayer
`image_url` too, future-proofing a sealed portfolio at no extra fetch.
All-products image coverage: 32,328/33,123 (97.60%), of which 9,391 rows
are TCGplayer-sourced (5,216 single + 2,892 sealed + 1,283 other).

## Licensing / hotlink caveat — decision for Thomas

Implemented as a **hotlink**: the browser loads
`tcgplayer-cdn.tcgplayer.com` directly. Nothing in this audit verified
TCGplayer's terms for that; TCGCSV republishing TCGplayer *price/product
data* does not by itself grant rights to TCGplayer-hosted *images*, and the
underlying card artwork is Pokémon/Nintendo/Creatures/GAME FREAK property
regardless of host (same caveat already applies to TCGdex images, which the
Info page discloses). Practical risks, in rough order:

- **Terms/attribution:** hotlinking a retailer's CDN outside its API/affiliate
  programme may breach its terms even if technically open; attribution
  ("some product images via TCGplayer") mitigates goodwill, not permission.
  The site is private/invite-only at launch, which lowers exposure but is
  not a licence. Revisit before any public or multi-user opening.
- **Breakage:** no SLA; TCGplayer can change the URL pattern, add
  referer/hotlink protection (403s), or drop images. Mitigation in place:
  `image_source` marks every fallback row, so they can be nulled in one
  `UPDATE` or re-pointed at a proxy without touching TCGdex rows; the
  frontend already swaps a failed image for the name placeholder
  (`thumbImg` onerror in `public/app.js` — verified, no change needed).
- **Bandwidth/privacy:** image bytes are TCGplayer's, and each tile load
  tells TCGplayer the viewer's IP (and that they use this site, via
  referer). For a single-user private site that is minor; it is still
  third-party traffic the Info page should disclose.
- **Quality:** 200w only in the data. Larger variants may exist on the CDN
  but are not in the cached data and were not guessed/probed.

Alternatives, if Thomas prefers not to hotlink:

1. **Proxy + cache through the Worker** (e.g. `/img/:productId` → CDN, with
   Cloudflare cache): hides referer/viewer IP, survives short upstream
   outages, one place to kill/swap the source; still fetches TCGplayer
   bytes and adds Worker requests, and caching copies raises its own terms
   question.
2. **Download and self-host** the 9,391 fallback images (R2/Pages): no
   hotlink, no breakage, our bandwidth/storage; but now *we* copy and
   redistribute the artwork, images go stale, and it is a bulk download
   from TCGplayer's CDN up front.
3. **Don't use it:** keep 79.51% and name tiles for the rest. Zero risk,
   visibly worse Explore/portfolio tiles for reprint/promo groups.

**Recommendation:** keep the hotlink fallback for the private launch — it
closes 88% of the gap for free, is fully reversible via `image_source`, and
degrades to today's placeholder if blocked — conditional on Thomas
accepting the terms risk above and on updating the Info page line "Card and
set images come via TCGdex" to disclose TCGplayer-sourced product images
(not yet edited). Decide proxy vs self-host vs drop before opening the site
beyond invite-only.

## What was implemented

- `src/lib.js` — `tcgplayerImageUrl(product)` (imageCount ≥ 1 + strict CDN
  pattern/productId validation) and `pickCardImage(tcgdexUrl, product)`
  returning `{url, source}` with source `tcgdex` | `tcgplayer` | `null`.
- `schema.sql` — new `cards.image_source TEXT` column + migration note
  (`ALTER TABLE cards ADD COLUMN image_source TEXT;` for a DB created from
  the old schema, run before applying new chunks; old chunks still apply
  either way since they name their columns).
- `scripts/ingest.mjs` — fallback applied to every product where TCGdex has
  no image (singles, sealed, other); `image_source` written and upserted;
  report gains `imageCoverage.singlesWithTcgdex / …TcgplayerFallback /
  singlesMissingImage`, `imageCoverageByKind`, `imageMethods.
  tcgplayer-fallback`, per-group `imagesTcgplayer`.
- `test/lib.test.js` — fallback ordering, imageCount 0, junk/mismatched URL
  rejection. `node --test` 26/26; `node --check` clean on changed JS.
  `public/app.js` unchanged (already renders `image_url` with onerror
  name-placeholder).
- SQL chunks **regenerated cache-only** (`node scripts/ingest.mjs
  --date=2026-12-15 --offline`, 0 fetches / 667 cache hits) so they match
  the new schema — no chunk regen is outstanding before deploy. Only the
  cards chunks (001–007) and `data/report-2026-12-15.json` changed;
  prices/graded/sync chunks are byte-identical. Still 17 chunks, 83,995
  rows. Validated locally in SQLite: schema + all chunks load,
  `foreign_key_check` clean, counts 222 sets / 33,123 cards / 45,848 prices
  / 4,800 graded, image_source consistent with image_url on every row,
  double-apply idempotent.

Not done: README update (parent handles), Info-page attribution line
(above), live URL liveness check (staging), logo/symbol gap (no source).
