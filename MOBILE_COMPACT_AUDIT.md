# Mobile compactness audit — Kalun TCG staging

Read-only audit, 2026-12-19. Based on `public/index.html`, `public/app.js`, `public/styles.css` as served on staging (cache-bust 19q, including the finish hint and matches-sheet note removal). Space estimates are for a ~390px-wide phone. Nothing here overrides Thomas's settled decisions: Total shows at qty 0/1, scan readout footer stays, finish hint/selector and condition selector stay, Raw labels stay, "Prices updated" line stays, Info is explanation by design.

## Top 10 by benefit

1. **Scan match row: shrink the full-width "Use this" row.** The whole row is now the tap target, but mobile CSS still gives the side area its own full-width row with a 50px "Use this" pill (plus a full-width confidence pill above it on the best match). Move "Use this / ✓ Chosen" inline at the right of the price line and drop the separate side row. **Saves ~55–85px per match** — with 5 candidates that's most of a screen. Risk: none to function; the pill is now purely a visual affordance, which is exactly what it already is.
2. **Scan download/status block: collapse the two "ready" lines into one (or none).** Once ready, Scan shows both "Scanner ready — 28,153 cards on this device." and a boxed "Enhanced scanner ready" panel. Before ready, the panel carries a 3-line title ("Enhanced scanner — downloads automatically once (~55 MB, best on Wi-Fi), then stays cached on this device. Better on sleeved/toploader cards, and checks the card number and set symbol to tell reprints apart.") plus a 2-line note repeating that the standard scanner works and photos aren't uploaded. Shorten to one line while downloading ("Enhanced scanner downloading (~55 MB) — standard scanner works meanwhile"), one short line or nothing when ready. **Saves ~70–120px** on the Scan page. Risk: loses the sleeved/toploader and privacy reassurance in situ; both already live on Info.
3. **Matches sheet header stack: heading + condition label + condition note + photo.** "Scan 1 — Pikachu" repeats the chosen match's name below; "Condition for this scan" could be "Condition"; the note "Near Mint estimate: $70.76 (100% of Raw)." repeats the match price; "Your photo" thumbnail + caption takes ~80px before matches start. Shorten heading to "Scan 1", label to "Condition", drop the note when NM (keep for played conditions where the estimate differs), shrink photo or put it beside the heading. **Saves ~90–130px** before the first match. Risk: played-condition estimate is useful — keep that case.
4. **Explore set head: logo plate + name + Progress + Set Value.** In a set, the head is a 92px full-width logo plate, then name, "Progress: 4/21 · 2024-…", "Set Value $x" — all of which the gallery tile just showed. Inline a small logo beside the name and combine Progress/Set Value into one line. **Saves ~70–90px** at the top of every set. Risk: less pretty; set identity still clear from name + symbol.
5. **Portfolios bulk row duplicates totals shown twice above it.** "Select all" + "Showing 116 of 116 cards · Total: 157 · $253.90" — the dollar total is already in the graph panel and the sticky strip. Shorten to "116/116 · Total 157" or merge Select all into the sort bar. **Saves ~40px** (whole row if merged). Risk: filtered-vs-total count is genuinely useful when searching; keep the counts, drop the money.
6. **Card tiles: Raw/Total labels stacked over amounts.** Each tile spends two label lines ("RAW" over price, "TOTAL" over price) plus a full-width stepper. Inline as "Raw $0.16 · Total $0.32" on one line (labels kept, per decision). **Saves ~26–30px per tile row**, compounding over a long portfolio. Risk: prices slightly less scannable; colour coding (yellow/teal) already separates them.
7. **Drawer note.** "Tap a portfolio to view it. The Current portfolio is where Explore quantities and Scan's Add all start. Every portfolio can be renamed or deleted; the padlock at the top right of the rename popup locks a portfolio so its × delete button is hidden. Tap ✎ beside a portfolio to rename it or lock/unlock it, or Edit order to reorder portfolios with the ↑ ↓ buttons." — 6+ lines at the foot of the drawer, plus an empty status line reserving 18px. Cut to one line or remove (Info covers it). **Saves ~90–110px** of drawer scroll. Risk: first-time discoverability of lock/rename; the ✎ and Edit order buttons are visible without it.
8. **Card detail image block.** Close-pill clearance (48px top margin) + padded image wrap + 300px-wide image pushes set/name/graph below the fold. Shrink image to ~240px and tighten wrap padding. **Saves ~80px**, bringing Price history into view sooner. Risk: card art smaller; it's identification, not inspection — and Thomas chose image-first order, so keep order, just size.
9. **Scan camera secondary buttons + status paragraph.** "Use phone camera app" and "Upload a photo" are two 52px buttons in their own row under the shutter, and the status line runs 3–4 lines ("Line the card itself (not the sleeve/toploader edges) up inside the yellow corners (3840×2160). Continuous focus on — tap the card to focus there. Watch the sharpness label, then tap Take photo."). Make the two fallbacks one slim row of smaller buttons; shorten status to "Fill the yellow corners · tap to focus · wait for Sharp" (keep resolution — Thomas uses it to verify). **Saves ~60–80px**, album bar more likely visible without scrolling. Risk: fallback buttons less prominent when camera is denied — could keep them large only in the denied state.
10. **Import: "nothing is written" repeated at every step.** Home ("Nothing is written until you check a preview and confirm."), picker summary ("…Nothing is written until you check the preview and confirm."), slicing ("Nothing is imported until the full total is found and you check the preview…"), preview ("Check this preview before confirming — nothing has been written yet."). Keep it on the preview (the decision point), drop or shorten earlier. Also the truncated-portfolio reason repeats per row under a banner that already explains it. **Saves ~60–140px** across import steps, more with many portfolios. Risk: reassurance during a long read; the slicing progress line already shows nothing has landed.

## Per-screen detail

### Global chrome
- Top row: logo lockup + currency pill + theme + "Sign out" text button, 48px tall + 16px margin. Sign out could be an icon to free width, but height is already tight. Already compact.
- Bottom nav: 58px, six labelled icons, weighted columns. Already compact; labels earn their place.
- Back-to-top pill overlaps content bottom-right; smaller on mobile already. Fine.

### Portfolios
- Sticky stack: search (54px) + current strip (28px) + sort bar (~38px) + gaps ≈ 132px permanently pinned. Each bar is slim; the stack is the cost. The sort bar's Card/Qty/Total/Raw repeat tile labels but are controls, not decoration. Could hide the current strip while at the very top (graph panel shows name + total there) — saves 32px of pinned height once scrolled… actually only matters scrolled, where the strip earns it. Leave.
- Graph panel: name, total pill, "▲ x% vs previous day", graph, range buttons. "vs previous day" could drop to just the % — saves a line only if it wraps. Minor.
- Bulk row: see Top 10 #5.
- Tiles: see #6. Set line "ME02: Phantasmal Flames · #063/094 · Common" with symbol wraps on long set names; rarity could drop from tiles (it's in detail and filters). Saves a wrap line on some tiles (~16px). Risk: rarity is a quick-glance signal when browsing.
- Bottom: "Export filtered view (CSV)" → "Export CSV"; empty status line reserves 21px. Saves ~25px at page foot. "Prices updated" stays.
- Empty states: heading + sentence + two buttons in a 28px-padded box. Fine for a rare state.

### Explore — gallery
- "Sets" heading + "222 sets" duplicates the Explore nav label; the count is the only new info. Could drop heading, keep count small. Saves ~28px.
- Set tile: 72px logo plate + name + full date "2024-11-08" + "Progress: 4/21" + "Set Value $x". Date could be year-only or dropped (order already implies recency); "Progress:"/"Set Value" labels could shorten to "4/21" and the teal amount alone — but labels were Thomas's chosen wording, flag only. Saves ~16–34px per tile row if both go.
- Foot note "Progress and Set Value count the current portfolio." sits after 222 tiles where nobody reads it; the sticky strip already names the current portfolio. Remove or move to top. Saves ~20px and a confusing orphan line.
- Empty status line reserves 20px. Minor.

### Explore — set view / search
- Set head: see #4. Back bar "← All sets" is another sticky 40px under search + strip (≈162px pinned total in set view). Could merge back button into the set head row (non-sticky) — but sticky back is handy deep in a set. Trade-off, flag only.
- Count line: "Showing 48 of 1,204 cards — quantities are in Pokemon Singles 1-5" — second half duplicates the sticky strip. Shorten to "48 of 1,204". Saves a wrap line (~18px).
- Tiles same as Portfolios (#6); no checkbox column, already tighter.

### Scan — camera/album
- See #2, #9. Camera stage 3:4 up to 72dvh is the point of the page; leave.
- Album bar: 112px sticky above nav; empty text "Scanned cards land here. Tap one to check its match." is fine. "Reset scan" → "Reset" frees width in the fixed column. Minor.
- Status messages after capture ("Possible match: Pikachu — tap the scan, then tap the match to confirm.") are one line of real guidance; retake-tips status is long but only on failure. Leave failure text; it's when it's needed.

### Scan — matches sheet
- See #1, #3. Confidence appears twice: a line above candidates ("Strong enhanced match") and a pill on the best row. Drop one. Saves ~30px.
- Search row (input + "Search" button) always sits below candidates even when the match is confident; it's the manual fallback, keep — but the button could go (Enter/search key submits). Saves width, not height.
- "None of these look right? Try a different name search above, or search Explore by name, set and number instead." — two lines under results; shorten to "None right? Search above or in Explore." Saves ~20px.
- Match row sub-line repeats variant that the finish hint/selector also covers. Minor.
- Readout footer, finish hint/selector, condition selector: keep as decided.

### Insight
- Picker bar: title ("All portfolios") + sub ("5 of 5 portfolios") + All/Clear buttons, then stat selector, then panel heading repeating the selected stat ("Market Movers" under the Movers tab). Panel h2 could drop since the selector shows it. Saves ~30px per stat.
- Comparison rows: share % shown twice (bar head and "(38.2%)" after Market Value); "Market Value -", "Unique Cards -", "Total -", "Top Holding -" each on its own line. Combine Unique/Total into one line, drop duplicate %. Saves ~45px per portfolio.
- Movers: "Biggest Increases"/"Biggest Decreases" subheads under "Market Movers" — shorten to "Increases"/"Decreases". Minor. Rows already compact (Raw word hidden on mobile).
- Top holdings rows carry "Raw" label + price + total + qty; fine.
- Scope picker dialog: "Insight combines every portfolio you select. Changes apply straight away." + search + count/All/Clear + rows + Done. The sentence could go (behaviour is visible). Saves ~40px. Rows show "116 cards · Total: 157" — fine.

### Market
- "Market Index" + method line "Singles priced $5+, from the daily price sync · 3 days of history." — method matters, keep, maybe shorten to "Singles $5+ · 3 days". Saves a wrap line.
- Breadth: heading + "Cards priced $5+" label repeats the method line; legend "Up 4,720 (16.6%)" etc. is information, keep. Drop the repeated label. Saves ~20px.
- "Sets" heading over "Hottest sets"/"Coldest sets" — drop the parent heading. Saves ~30px. Same for "Market movers" over Biggest Increases/Decreases (keep one level).
- Panels: 16px padding + 16px gaps throughout Insight/Market; tightening to 12px saves ~8px per panel. Minor, affects feel.

### Info
- Explanation by design; only true redundancy flagged: enhanced-scanner download explained in both "How it works" (Scan bullet) and "Your data and photos"; invite-only stated on sign-in and again in Your data; condition/finish mechanics in Prices section overlap the Scan bullet. Trimming the Scan bullet's download detail (keep in Your data) saves ~5 lines. Risk: Info is where Thomas sends questions; completeness may beat compactness here.

### Card detail
- See #8. Set name (uppercase) + card name + #number/rarity/variant chips: variant chip can duplicate the Raw (finish) chip below. Minor.
- "Price history" heading + graph + range buttons: heading could merge with range row. Saves ~24px.
- Current-portfolio box: "CURRENT PORTFOLIO" label + name + "Qty" label over stepper; condition rows show "NM ×1 · $x each · $x" where each = line at qty 1. Drop "each" when qty 1, drop "Qty" label (stepper is self-evident). Saves ~30px.
- Graded: "PSA"/"TAG" headings, then every cell repeats "PSA 10", "net $x". Cell could be just grade + price + net amount. Colour key + formula line + snapshot date + source notes stack at the foot; key and formula could combine into one line. Saves ~40–60px in the graded section. Risk: net labelling clarity — colour already encodes sign.

### Drawer
- See #7. Head: "Portfolios" + Edit order + × (48px). Rows 56px with meta "116 cards · Total: 157 · $253.90" — information-dense, keep. Add-portfolio input + Add, Import button 50px. All earning space except the note and empty status reserve.

### Qty-by-condition sheet
- Header text: "Surskit · ME06: Delta Reign · #002/103 — Normal Raw $0.16 (Near Mint). Condition values are estimates." two-three lines; finish selector below repeats finish + price. Shorten to name + "Raw $0.16 · estimates" when finish selector present. Saves ~20–40px.
- Rows: "NM Near Mint · 100%" + "$0.16 each · $0.00" — full condition name + % + each + line, ×5 rows. Could drop full names (NM/LP/… are standard) or the % (in Info). Saves ~0px height (same lines) but less clutter; row height is set by the 44px stepper. Already compact vertically.
- Total row + "Saved." note reserve + Done 48px. Note could overlay/toast instead of reserving. Minor.

### Import
- See #10. Source buttons carry a description line each — useful first time, keep.
- Picker: intro sentence + Select all/Clear + legend "Choose portfolios to import" + summary box. Legend duplicates intro; drop legend. Saves ~24px.
- Preview: 4 summary boxes + note + Destination radio explanations (2 lines each) + sections. Destination text is a real decision, keep; "Matched (240)" list capped at 50 rows is the bulk — collapsing matched list behind a details toggle would save the most scroll. Risk: Thomas verifying import contents — but he admitted he doesn't read all lines; counts + ambiguous/unmatched are the check that matters. Flag as option, not recommendation.
- Actions: primary full-width on mobile, Back/Cancel below. Fine.

### Add-all / Reset / delete / rename dialogs
- Add-all: title "Add all to portfolio" + "Add 5 scanned cards (Total $x) to:" + "Portfolio" label + select + note "Duplicates stack onto copies already in the portfolio. The album clears once the cards are added." Drop the "Portfolio" label (text already says "to:"), shorten note to "Album clears after adding." Saves ~45px. Risk: duplicates-stack behaviour is worth knowing once; it's also in Info? (Not explicitly — keep short version.)
- Reset: "Clear the album?" + "Clear all 5 scans from the album? Cards already added to a portfolio stay there." Already tight.
- Delete: counts + "This cannot be undone." + move/remove choice. Tight; keep.
- Rename: "Rename X. The padlock locks the portfolio so its delete button is hidden." — padlock explanation every time; shorten to "Rename X." Saves ~20px. Risk: lock discoverability, same as drawer note.

### Sign-in
- Brand + "Your private card collection tracker." + Google button + "Invite-only — only allowlisted Google accounts can sign in." + empty status reserve. Drop one of the two sentences. Saves ~24px on a screen with nothing else. Already compact; lowest priority.

## Already compact — leave alone
- Bottom nav, sticky search + gear (filters hidden), current-portfolio strip, sort bar.
- Tiles' checkbox overlay, condition/finish chips only when relevant, NM invisible.
- Scan shutter row, album thumbnails with price/badges, whole-row match tap, finish hint.
- Insight stat selector (five stats, one row, short labels on mobile), movers two-column rows.
- Qty sheet row heights, condition/finish selectors (hidden when single-finish).
- Empty/collecting states: honest, one heading + one line.
