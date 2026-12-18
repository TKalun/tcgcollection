# CardCorpus coverage audit — missing set logos/symbols (2026-12-16)

Read-only audit. No D1 writes, no deploy, no code changes.

## Bottom line

CardCorpus fills a large share of the TCGdex gaps, especially the real expansions,
McDonald's/Trick-or-Trade/Battle Academy tie-ins, and modern sets TCGdex has not
caught up on. It does **not** solve the catch-all TCGplayer groups (World Championship
Decks, League & Championship, Deck Exclusives, Miscellaneous, Blister Exclusives,
Jumbo) because CardCorpus models those as many small sets or not at all, with no
logo/symbol on the pieces.

| | Missing now | Clean fill (exact/alias) | Parent-set fallback | Ambiguous fill | Still missing | Coverage after clean+parent |
|---|---:|---:|---:|---:|---:|---:|
| Logos | 74 | 27 | 9 | 3 | 35 | 184/222 (82.9%) |
| Symbols | 73 | 31 | 8 | 11 | 23 | 188/222 (84.7%) |

- "Clean fill": CardCorpus set is the same set (exact name or unambiguous alias)
  and carries the picture id.
- "Parent-set fallback": subset groups (Shiny Vault, Galarian/Trainer Gallery,
  Classic Collection) have no CardCorpus set of their own; the parent set's
  logo/symbol exists. Using it matches the preview's old behaviour of sharing
  parent artwork for subsets, but the subset symbol printed on cards differs —
  a judgement call for Thomas.
- "Ambiguous fill": picture exists but choosing one is a guess — Trading Card Game
  Classic and Prize Pack logos differ per deck/series in CardCorpus (verified:
  different picture ids), Burger King spans 2008+2009, and the 11 trainer-kit
  symbols differ between kit halves (verified for XY Bisharp vs Wigglytuff).
  Any of these is still arguably better than a name placeholder.
- If ambiguous fills are accepted too: logos 187/222 (84.2%), symbols 199/222 (89.6%).

## Method

- Gap lists reconstructed from `data/report-2026-12-15.json` groupsDetail
  (222 groups; logo 148, symbol 149 — matches IMAGE_AUDIT.md). 80 groups miss
  logo and/or symbol.
- Fetched `https://pokemon.cardcorpus.com/v1/sets/english.json` once, cached at
  `data/cardcorpus-audit/english-sets-2026-12-16.json`: **324 English sets**,
  194 with logo picture id, 206 with symbol.
- Mapping: exact/normalized name first, then a hand-built alias table (era prefixes,
  McDonald's naming, promo naming, split trainer kits, subsets→parent). Every
  missing group is classified in the table below; none left unmapped.
- Probed **all 87** fillable logo/symbol image URLs
  (`https://img.cardcorpus.com/s1/480/{id}.avif`, HEAD): **87/87 HTTP 200**,
  `image/avif`, 686–17,504 bytes — real artwork, no placeholders. Results cached
  in `data/cardcorpus-audit/image-probes-2026-12-16.json`.
- Sanity: of the 148 groups that already have a TCGdex logo, 106 match a CardCorpus
  logo by normalized name alone; the other 42 are era-prefix/naming variants
  (SM - …, XY - …, Black and White, WoTC Promo, …) that alias cleanly. No sign
  CardCorpus is weaker than TCGdex on mainstream expansions.

## Per-group table (80 groups missing logo and/or symbol)

| Group | Needs | CardCorpus set | Conf. | Logo? | Symbol? | Note |
|---|---|---|---|---|---|---|
| ME07: Flowing Fists | logo+symbol | — | none | no | no | future set not in CC yet (Delta Reign is latest) |
| ME06: Delta Reign | logo+symbol | english/delta-reign | exact | yes | yes |  |
| McDonald's Promos 2026 | logo+symbol | english/mcdonald-s-collection-2026 | alias | yes | yes |  |
| ME: 30th Celebration | logo | english/30th-celebration | exact | yes | yes |  |
| ME: 30th Celebration Classic Collection | logo+symbol | english/30th-celebration | parent | yes | yes | Classic Collection subset; parent logo/symbol only |
| First Partner Collection 2026 | logo+symbol | — | none | no | no | 2026 product, no CC set |
| Player Placement Trainer Promos | logo+symbol | — | none | no | no | no CC equivalent |
| ME: Mega Evolution Promo | logo | english/me-black-star-promos | alias | yes | yes |  |
| MEE: Mega Evolution Energies | logo+symbol | english/mega-evolution-basic-energy | alias | no | no | CC set itself has no logo/symbol |
| McDonald's Promos 2024 | logo+symbol | english/mcdonald-s-collection-2024 | alias | yes | yes |  |
| SV: Prismatic Evolutions | symbol | english/prismatic-evolutions | exact | yes | yes | symbol only missing |
| SV08: Surging Sparks | symbol | english/surging-sparks | exact | yes | yes | symbol only |
| SV07: Stellar Crown | symbol | english/stellar-crown | exact | yes | yes | symbol only |
| Trick or Trade BOOster Bundle 2024 | logo+symbol | english/2024-trick-or-trade-booster-bundle | alias | yes | yes |  |
| Battle Academy 2024 | logo+symbol | english/battle-academy-2024 | exact | yes | yes |  |
| SV05: Temporal Forces | logo | english/temporal-forces | exact | yes | yes | logo only |
| Trading Card Game Classic | logo+symbol | english/pokemon-tcg-classic-charizard | ambiguous | yes | yes | CC splits Classic into 3 deck sets, same logo/symbol presumably |
| My First Battle | logo+symbol | english/my-first-battle | exact | yes | no | CC has logo, no symbol |
| McDonald's Promos 2023 | logo+symbol | english/mcdonald-s-match-battle-2023 | alias | yes | yes |  |
| Trick or Trade BOOster Bundle 2023 | logo+symbol | english/2023-trick-or-trade-booster-bundle | alias | yes | yes |  |
| Southeast Asia Exclusives | logo+symbol | — | none | no | no | regional exclusives, no CC set |
| SV: Scarlet & Violet Promo Cards | logo+symbol | english/sv-black-star-promos | alias | yes | yes |  |
| SVE: Scarlet & Violet Energies | logo+symbol | english/scarlet-violet-energies | alias | no | yes | CC has symbol, no logo |
| SWSH: Crown Zenith: Galarian Gallery | logo+symbol | english/crown-zenith | parent | yes | yes | Galarian Gallery subset |
| Prize Pack Series Cards | logo+symbol | english/play-pokemon-prize-pack-series-one | ambiguous | yes | no | CC splits by series 1-9, logo only, no symbol; series logos may differ |
| SWSH12: Silver Tempest Trainer Gallery | logo+symbol | english/silver-tempest | parent | yes | yes | Trainer Gallery subset |
| SWSH11: Lost Origin Trainer Gallery | logo+symbol | english/lost-origin | parent | yes | yes | Trainer Gallery subset |
| Trick or Trade BOOster Bundle | logo+symbol | english/2022-trick-or-trade-booster-bundle | alias | yes | yes | undated TCGplayer group = 2022 bundle (30 cards) |
| McDonald's Promos 2022 | logo+symbol | english/mcdonald-s-match-battle-2022 | alias | yes | yes |  |
| SWSH10: Astral Radiance Trainer Gallery | logo+symbol | english/astral-radiance | parent | yes | yes | Trainer Gallery subset |
| Battle Academy 2022 | logo+symbol | english/battle-academy-2022 | exact | yes | yes |  |
| SWSH09: Brilliant Stars Trainer Gallery | logo+symbol | english/brilliant-stars | parent | yes | yes | Trainer Gallery subset |
| Celebrations: Classic Collection | logo+symbol | english/celebrations | parent | yes | yes | Classic Collection subset |
| Shining Fates: Shiny Vault | logo+symbol | english/shining-fates | parent | yes | yes | Shiny Vault subset |
| McDonald's 25th Anniversary Promos | logo | english/mcdonald-s-25th-anniversary-2021 | alias | yes | yes | logo only |
| Battle Academy | logo+symbol | english/battle-academy-2020 | alias | yes | yes | undated group = 2020 Battle Academy |
| McDonald's Promos 2019 | logo+symbol | english/mcdonald-s-collection-2019 | alias | yes | yes |  |
| Hidden Fates: Shiny Vault | logo | english/hidden-fates | parent | yes | yes | Shiny Vault subset; logo only missing |
| McDonald's Promos 2018 | logo+symbol | english/mcdonald-s-collection-2018 | alias | yes | yes |  |
| Dragon Majesty | logo+symbol | english/dragon-majesty | exact | yes | yes |  |
| World Championship Decks | logo+symbol | — | none | no | no | CC splits into ~60 yearly deck sets, none with logo/symbol |
| SM Trainer Kit: Alolan Sandslash & Alolan Ninetales | logo+symbol | english/sm-trainer-kit-alolan-sandslash | ambiguous | no | yes | CC splits kit halves; symbol only, no logo |
| McDonald's Promos 2017 | logo+symbol | english/mcdonald-s-sun-moon-2017 | alias | yes | yes |  |
| Shining Legends | logo+symbol | english/shining-legends | exact | yes | yes |  |
| Ash vs Team Rocket Deck Kit (JP Exclusive) | logo+symbol | — | none | no | no | JP exclusive, not in English catalog |
| SM Trainer Kit: Lycanroc & Alolan Raichu | logo+symbol | english/sm-trainer-kit-lycanroc | ambiguous | no | yes | split halves; symbol only |
| Alternate Art Promos | logo+symbol | — | none | no | no | no CC equivalent |
| SM Base Set | symbol | english/sun-moon | alias | yes | yes | SM Base Set; note current dex join wrongly base1 |
| Deck Exclusives | logo+symbol | — | none | no | no | catch-all group, no CC set |
| McDonald's Promos 2016 | logo+symbol | english/mcdonald-s-collection-2016 | alias | yes | yes |  |
| League & Championship Cards | logo+symbol | — | none | no | no | catch-all league/championship, no single CC set |
| XY Trainer Kit: Pikachu Libre & Suicune | logo+symbol | english/xy-trainer-kit-pikachu-libre | ambiguous | no | yes | split halves; symbol only |
| McDonald's Promos 2015 | logo+symbol | english/mcdonald-s-collection-2015 | alias | yes | yes |  |
| XY Trainer Kit: Latias & Latios | logo+symbol | english/xy-trainer-kit-latias | ambiguous | no | yes | split halves; symbol only |
| Jumbo Cards | logo+symbol | — | none | no | no | jumbo catch-all, no CC set |
| XY Trainer Kit: Bisharp & Wigglytuff | logo+symbol | english/xy-trainer-kit-bisharp | ambiguous | no | yes | split halves; symbol only |
| McDonald's Promos 2014 | logo+symbol | english/mcdonald-s-xy-2014 | alias | yes | yes |  |
| XY Trainer Kit: Sylveon & Noivern | logo+symbol | english/xy-trainer-kit-sylveon | ambiguous | no | yes | split halves; symbol only |
| McDonald's Promos 2012 | logo+symbol | english/mcdonald-s-collection-2012 | alias | yes | yes |  |
| BW Trainer Kit: Excadrill & Zoroark | logo+symbol | english/bw-trainer-kit-excadrill | ambiguous | no | yes | split halves; symbol only |
| McDonald's Promos 2011 | logo+symbol | english/mcdonald-s-black-white-2011 | alias | yes | yes |  |
| HGSS Trainer Kit: Gyarados & Raichu | logo+symbol | english/hs-trainer-kit-gyarados | ambiguous | no | yes | split halves; symbol only |
| Countdown Calendar Promos | logo+symbol | english/countdown-calendar-2008 | alias | no | no |  |
| Burger King Promos | logo+symbol | english/burger-king-collection-2008 | ambiguous | yes | no | CC also 2009; TCGplayer group may span both; logo only in CC |
| DP Training Kit 1 Blue | logo+symbol | — | none | no | no | DP Training Kit halves not in CC (only Manaphy/Lucario kit) |
| DP Training Kit 1 Gold | logo+symbol | — | none | no | no | same |
| DP Trainer Kit: Manaphy & Lucario | logo+symbol | english/dp-trainer-kit-manaphy | ambiguous | no | yes | split halves; symbol only |
| EX Battle Stadium | logo+symbol | english/ex-battle-stadium | exact | no | no | CC set has neither logo nor symbol |
| Professor Program Promos | logo+symbol | — | none | no | no | professor program, no CC set |
| Kids WB Promos | logo | — | none | no | no | Kids WB promos, no CC set (logo only missing) |
| Best of Promos | logo | english/best-of-game | alias | no | yes | CC symbol only; logo only missing so no fill |
| e-Reader Sample Cards | logo+symbol | english/sample-set | alias | no | no | e-Reader sample cards; CC set has neither |
| Pikachu World Collection Promos | logo+symbol | english/pikachu-world-collection | alias | no | yes | CC symbol only, no logo |
| Base Set | symbol | english/base-set | exact | yes | yes | symbol only |
| Base Set (Shadowless) | symbol | english/base-set | alias | yes | yes | shadowless printing, same symbol |
| EX Trainer Kit 1: Latias & Latios | logo+symbol | english/ex-trainer-kit-latias | ambiguous | no | yes | split halves; symbol only |
| EX Trainer Kit 2: Plusle & Minun | logo+symbol | english/ex-trainer-kit-2-plusle | ambiguous | no | yes | split halves; symbol only |
| Blister Exclusives | logo+symbol | — | none | no | no | blister catch-all, no CC set |
| First Partner Pack | logo+symbol | english/first-partner-pack | exact | no | no | CC set has neither logo nor symbol |
| Miscellaneous Cards & Products | logo+symbol | english/miscellaneous-promos | alias | no | no | partial: TCGplayer catch-all broader than CC misc promos; CC has neither |

## Remaining gaps after CardCorpus (35 logos / 23 symbols)

Mostly structural, not fixable from any set-level source:

- **Catch-all TCGplayer groups with no single real-world set**: World Championship
  Decks (1,955 singles; CardCorpus has ~60 yearly deck sets, none with logo/symbol),
  League & Championship Cards, Deck Exclusives, Miscellaneous Cards & Products,
  Blister Exclusives, Jumbo Cards, Alternate Art Promos, Professor Program Promos,
  Player Placement Trainer Promos, Southeast Asia Exclusives, Kids WB Promos.
- **Sets CardCorpus has but without artwork**: Mega Evolution Energies, EX Battle
  Stadium, First Partner Pack, Countdown Calendar 2008, e-Reader Sample Cards
  (logo+symbol), My First Battle / Prize Pack (symbol), Scarlet & Violet Energies /
  Best of Game / Pikachu World Collection (logo), trainer kits (logo).
- **Not yet / not English**: ME07 Flowing Fists and First Partner Collection 2026
  (future; CardCorpus latest is Delta Reign, 2026-11-06), Ash vs Team Rocket Deck
  Kit (JP exclusive), DP Training Kit 1 Blue/Gold.

## Spot-checks

- **Fake-date groups**: CardCorpus has real release dates for POP Series 1–9
  (2004-09-01 … 2009-03-01), EX Trainer Kit 1 (2004-06-01), EX Trainer Kit 2
  (2006-03-01) and First Partner Pack (2021-03-05). Miscellaneous Cards & Products
  maps only partially to Miscellaneous Promos (1999-01-09) — not a true release
  date for the catch-all. Blister Exclusives has no CardCorpus set/date.
- **Card images for the 696 no-image singles**: sampled three gap set files
  (cached in `data/cardcorpus-audit/set-*.json`): XY Trainer Kit Bisharp 30/30
  cards with picture ids, 2022 World Championships Deck ADP 24/24, Shining
  Legends 81/81; probed card images return 200 AVIF at 480px (~33–46 KB).
  So CardCorpus very likely covers most of the 696 (trainer kits 164, World
  Championship 411) — but joining needs set+number+name matching against
  TCGplayer products, and World Championship decks must be split by year/deck,
  which the TCGplayer group does not record. That is a separate, larger audit.
- **SM Base Set warning**: current TCGdex join for SM Base Set is `base1` (wrong —
  it shows the Base Set logo); CardCorpus `english/sun-moon` is the correct set.
  Worth fixing in the same pass.

## Join risks

- No TCGplayer group/product IDs in the set index; join is by curated alias table
  (this audit's mapping) — fine for 222 groups, but new sets need a name match or
  a new alias row each release. CardCorpus lags TCGplayer on future sets
  (Flowing Fists absent), so TCGdex/placeholder remains the first fallback there.
- Split sets: trainer kits, TCG Classic, Prize Pack series, World Championship
  decks are multiple CardCorpus sets per TCGplayer group, sometimes with different
  artwork per piece (see Ambiguous above).
- Images are AVIF only at 240/480/960px. AVIF is fine in modern browsers; older
  Safari (<16) would need the existing onerror placeholder. Hotlinking
  img.cardcorpus.com is the intended use (static CDN, CORS open), unlike the
  TCGplayer CDN fallback.
- Longevity: newer project than TCGdex; mitigate by caching the set index and,
  if desired, mirroring the ~87 logo/symbol files locally (they are tiny).

## Licence / attribution

Dataset is **CC BY 4.0**: use for anything with credit to CardCorpus. Add a line
to the Info page ("Some set logos/symbols via CardCorpus, CC BY 4.0") alongside
the existing TCGdex/TCGplayer disclosure. Underlying Pokémon artwork remains
Nintendo/Creatures/GAME FREAK property, same as every other source.

## Recommendation

1. **Adopt CardCorpus as second source for set logos/symbols** (TCGdex → CardCorpus
   → name placeholder), using this audit's alias table. Clean fills alone take
   logos 148→175 and symbols 149→180; with parent-subset fallback 184/188.
   Decide with Thomas on parent-subset artwork and the ambiguous fills.
2. **Do not replace the TCGplayer card-image fallback yet.** CardCorpus card images
   look complete in samples and are larger (480px AVIF vs 200w JPEG) with a clean
   licence, but replacing means a product-level join for 33k products. Better
   sequence: first use CardCorpus only for the 696 no-image singles (biggest
   visible win, bounded join), evaluate, then consider swapping the fallback order.
3. Fix the SM Base Set `base1` misjoin in the same pass.
