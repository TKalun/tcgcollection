# Collectr Showcase import alternatives (researched 2026-12-16)

Problem: `api-v2.getcollectr.com` returns CloudFront 403 from both the Jarvis
VM and Cloudflare Workers egress. SSR profile page
(`app.getcollectr.com/showcase/profile/@kalun`) loads fine but dehydrates only
the first 30 rows per portfolio; importer refuses incomplete reads
(1-5: 31/157 copies, 5-10: 38/75, 10-50: 31/72, 50+: 11/11 complete).
Constraint: free, no Collectr PRO. All live tests below were polite
(descriptive UA, ~0.4–0.6 s spacing), public data only, no WAF/captcha
bypass attempted, no credentials.

## Headline finding: SSR honours the search query — slice and union

The SSR page does **not** paginate (`offset`, `limit`, `page`,
`unstackedView=false`, `sortType`/`sortOrder`, `groupId`, `priceRangeMin/Max`,
`selectedFilters`, `languages`, `selectedCategoryFilters` all verified
2026-12-16 to return the identical first 30 rows), but it **does** honour
`?collection={id}&query={text}`: the server prefetches the first 30 rows
matching the search. Search matches name, set (`catalog_group`) and card
number tokens; multi-word queries narrow (AND-like).

Evidence (Pokemon Singles 1-5, collection `00ece65a-…`, expected 116 rows /
157 copies):
- `query=Meowth` → 1 row (Meowth ex 062/088), a card beyond row 30.
  `query=Rotom` → 2 rows, `query=Heracross` → Mega Heracross ex ×5.
  `query=Phantasmal` / `query=094` → the 22 Phantasmal Flames rows.
- Union of single-character slices `query=a`…`z` + `0`…`9` (36 requests):
  **114 unique rows / 153 copies**.
- Then querying each discovered set name (40 more requests):
  **116 rows / 157 copies — exactly Collectr's own totals. Provably
  complete**, using the same totals check the importer already uses to
  refuse partial reads.
- `cardType=sealed` → 0 rows, `gradedCards=graded` → 0 rows,
  `watchlist=true` → 0 rows: those filters also reach SSR, but query
  slicing alone suffices for raw portfolios.
- RSC variant (`RSC: 1` header) returns the same data as
  `text/x-component`, ~106 KB vs ~428 KB HTML — cheaper to parse, needs a
  small extractor variant.
- **CORS: the SSR page sends `Access-Control-Allow-Origin: *`** (verified
  with a staging Origin header, plain and query URLs). Thomas's browser can
  fetch the slices directly from the Kalun TCG site; no bookmarklet needed.

Costs/risks: ~40–76 requests for the largest portfolio (early-stop as soon
as union copies == expected total; smaller portfolios need fewer; 50+ needs
none). Each response is a full page (~106–428 KB), so server-side in one
Worker invocation would exceed the free 50-subrequest limit and strain CPU.
Client-side fetching avoids both, uses Thomas's residential IP (least likely
to be blocked), and shows progress. Reliability depends on Collectr keeping
`query` in SSR prefetch and ACAO `*`; completeness is always verified
against Collectr totals before import, so failure mode is the current
refusal, never a silent partial import. Implementation: moderate — reuse
`extractShowcasePageFromHtml` logic in the browser (or RSC extractor),
slice scheduler with early stop + set-name refinement, dedupe by
product/condition/grade/variant, totals gate, then existing preview/confirm.

## Other routes investigated

### SSR pagination / Next.js data routes — dead end
No offset/page/limit/sort/groupId/price params change SSR products (tested
live, identical first-30). App Router: no `_next/data/*.json` route; RSC
request returns the same first-30 (or query-sliced) payload. Only `query`,
`cardType`, `gradedCards`, `watchlist`, `collection` reach the server
prefetch. Bundle confirms the client API params (`searchString`, `filters`,
`sortType`, `sortOrder`, `groupId`, `unstackedView`) all go to blocked
api-v2; other showcase endpoints (`/data/showcase`, `/categories`,
`/hero-banner`) are on the same blocked host.

### Other public Collectr surfaces — nothing useful
Hosts in the bundle: `api-v2` (blocked), `app` (SSR), `auth` (login),
`public.getcollectr.com` (static assets only — profile photos, catalog-group
images), `www` (marketing). No embed/share/sitemap route serving portfolio
data found. `robots.txt` allows `/showcase/` (disallows `/profile/`).

### BinderDex — import free, export still Pro
Verified current (binderdex.com, crawled within a day): free Showcase import
in the app, but **CSV export is Pro** ($9.99/mo or $59.99/yr web, 7-day free
trial). No public-binder/API route to read data back out free was found.
Trial-then-cancel would work once but needs account + payment details and
manual steps; not a durable import door.

### Browser-assisted (bookmarklet / copy-paste) — viable fallback, now unnecessary
A bookmarklet on app.getcollectr.com could fetch api-v2 same-origin-ish or
SSR slices and download JSON. But CORS `*` on SSR means the Kalun site
itself can do the fetching with zero Thomas effort beyond clicking Import.
Keep bookmarklet only as fallback if Collectr drops ACAO. Copy-paste of
network responses: too fiddly for Thomas, reject.

### Community tools — none read Showcase fully
GitHub/web search found Collectr **CSV** importers (e.g. Rarebox) and
analyses of PRO exports, but no maintained tool that paginates the public
Showcase; BinderDex is the only Showcase reader found, and it keeps the
data. (BinderDex presumably faces the same api-v2 block server-side or uses
mobile-app egress; not verified.)

## Ranked options

1. **SSR query-slice union, fetched client-side** (recommended). Free,
   proven complete on the largest portfolio (116/157), totals-verified,
   no Thomas effort beyond the existing Import click, no Worker limits.
   Effort: moderate frontend work + tests.
2. **Same slicing server-side**, split across multiple Worker invocations
   (≤40 slices each, accumulate). Free, but more moving parts, datacenter
   egress, CPU/subrequest pressure. Only if client-side proves flaky.
3. **Bookmarklet** on Collectr's site exporting JSON for upload. Free,
   robust to CORS changes, but manual install/run per import.
4. **BinderDex import + 7-day Pro trial CSV export.** Free once, manual,
   payment details required, not repeatable as a feature.
5. **Collectr PRO CSV** ($59.99/yr) — excluded by constraint; existing door
   stays for anyone who has it.

Recommendation: implement option 1 as the Showcase door's fallback when
api-v2 is blocked: try API → SSR first pages → if truncated, query-slice
union in the browser with progress, totals gate before preview. Keep the
incomplete-read refusal exactly as is.
