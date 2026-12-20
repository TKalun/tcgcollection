import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  cardcorpusSetFor, pickSetArtwork, pickDexArtworkUrl, cardcorpusImageUrl,
  CARDCORPUS_AMBIGUOUS, CARDCORPUS_DATE_OVERRIDES, TCGDEX_JOIN_OVERRIDES,
  resolvePublishedOn,
} from "../src/lib.js";

const root = new URL("..", import.meta.url);
const ccFile = new URL("data/cardcorpus-audit/english-sets-2026-12-16.json", root);
const ccSets = existsSync(ccFile)
  ? JSON.parse(readFileSync(ccFile, "utf8")).sets : [];

test("pickSetArtwork: TCGdex first, CardCorpus fills only the missing piece", () => {
  const cc = { logo: "aaa", symbol: "bbb" };
  assert.deepEqual(pickSetArtwork("dex-logo", "dex-sym", cc), {
    logo: "dex-logo", logoSource: "tcgdex",
    symbol: "dex-sym", symbolSource: "tcgdex",
  });
  const filled = pickSetArtwork(null, "dex-sym", cc);
  assert.equal(filled.logo, "https://img.cardcorpus.com/s1/480/aaa.avif");
  assert.equal(filled.logoSource, "cardcorpus");
  assert.equal(filled.symbolSource, "tcgdex");
  assert.deepEqual(pickSetArtwork(null, null, null), {
    logo: null, logoSource: null, symbol: null, symbolSource: null,
  });
  assert.equal(cardcorpusImageUrl(null), null);
});

test("cardcorpusSetFor: clean alias, parent fallback, ambiguous skipped", (t) => {
  if (!ccSets.length) return t.skip("CardCorpus cache not present");
  const clean = cardcorpusSetFor("Shining Legends", ccSets);
  assert.equal(clean.kind, "clean");
  assert.equal(clean.set.id, "english/shining-legends");
  assert.ok(clean.set.logo && clean.set.symbol);

  const parent = cardcorpusSetFor("Shining Fates: Shiny Vault", ccSets);
  assert.equal(parent.kind, "parent");
  assert.equal(parent.set.id, "english/shining-fates");

  // Ambiguous artwork (per deck/series/year/kit-half) is never guessed,
  // even though CardCorpus has split sets for these groups.
  for (const name of CARDCORPUS_AMBIGUOUS)
    assert.equal(cardcorpusSetFor(name, ccSets), null, name);
  assert.equal(cardcorpusSetFor("Trading Card Game Classic", ccSets), null);
  assert.equal(cardcorpusSetFor("Prize Pack Series Cards", ccSets), null);
  assert.equal(cardcorpusSetFor("Burger King Promos", ccSets), null);

  // Unknown groups: no fuzzy guess.
  assert.equal(cardcorpusSetFor("World Championship Decks", ccSets), null);
  assert.equal(cardcorpusSetFor("ME07: Flowing Fists", ccSets), null);
});

test("SM Base Set: TCGdex join override to sm1 (was wrongly base1)", (t) => {
  assert.equal(TCGDEX_JOIN_OVERRIDES["SM Base Set"], "sm1");
  const dexFile = new URL("data/2026-12-16/tcgdex/sets/sm1.json", root);
  if (!existsSync(dexFile)) return t.skip("TCGdex cache not present");
  const sm1 = JSON.parse(readFileSync(dexFile, "utf8"));
  assert.equal(sm1.name, "Sun & Moon");
  assert.ok(sm1.logo, "sm1 logo exists");
  assert.ok(sm1.symbol, "sm1 symbol exists");
});

test("CardCorpus release-date overrides for fake-timestamp groups", () => {
  const FAKE = "2026-12-15T20:04:32.0872794Z";
  assert.equal(resolvePublishedOn(FAKE, null,
    CARDCORPUS_DATE_OVERRIDES["EX Trainer Kit 1: Latias & Latios"]), "2004-06-01");
  assert.equal(resolvePublishedOn(FAKE, null,
    CARDCORPUS_DATE_OVERRIDES["EX Trainer Kit 2: Plusle & Minun"]), "2006-03-01");
  assert.equal(resolvePublishedOn(FAKE, null,
    CARDCORPUS_DATE_OVERRIDES["First Partner Pack"]), "2021-03-05");
  // Blister/Miscellaneous have no true date: stay NULL.
  assert.equal(CARDCORPUS_DATE_OVERRIDES["Blister Exclusives"], undefined);
  assert.equal(CARDCORPUS_DATE_OVERRIDES["Miscellaneous Cards & Products"], undefined);
  assert.equal(resolvePublishedOn(FAKE, null, undefined), null);
  // A real TCGplayer date still wins over any fallback.
  assert.equal(resolvePublishedOn("2025-11-14T00:00:00", null, "2004-06-01"),
    "2025-11-14");
});

test("cached catalogue coverage: logos 184/222, symbols 187/222 after fills", (t) => {
  const reportFile = new URL("data/report-2026-12-15.json", root);
  if (!ccSets.length || !existsSync(reportFile))
    return t.skip("catalogue/CardCorpus cache not present");
  const groups = JSON.parse(readFileSync(reportFile, "utf8")).groupsDetail;
  assert.equal(groups.length, 222);
  let logos = 0, symbols = 0;
  for (const g of groups) {
    // Pre-fill TCGdex artwork; SM Base Set's logo was base1's (wrong) and
    // its symbol missing — the sm1 join override supplies both from TCGdex.
    let dexLogo = g.logo ? "dex" : null;
    let dexSymbol = g.symbol ? "dex" : null;
    if (g.name === "SM Base Set") { dexLogo = "dex-sm1"; dexSymbol = "dex-sm1"; }
    const art = pickSetArtwork(dexLogo, dexSymbol,
      cardcorpusSetFor(g.name, ccSets)?.set);
    if (art.logo) logos++;
    if (art.symbol) symbols++;
  }
  // Audit headline said symbols 188; its own per-group table yields 38
  // symbol fills (149 + 38 = 187). 187 is what the mapping produces.
  assert.equal(logos, 184);
  assert.equal(symbols, 187);
});

test("migration 003: provenance columns + backfill, guard refuses rerun", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE sets (group_id INTEGER PRIMARY KEY, name TEXT NOT NULL,
             logo_url TEXT, symbol_url TEXT, tcgdex_id TEXT);
           INSERT INTO sets VALUES (1, 'Base Set', 'dex-logo', NULL, 'base1'),
                                   (2, 'Shining Legends', NULL, NULL, NULL);`);
  const migration = readFileSync(
    new URL("migrations/003-set-artwork-provenance.sql", root), "utf8");
  db.exec(migration);
  const rows = db.prepare(
    "SELECT group_id, logo_source, symbol_source, cardcorpus_id FROM sets ORDER BY group_id").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { group_id: 1, logo_source: "tcgdex", symbol_source: null, cardcorpus_id: null },
    { group_id: 2, logo_source: null, symbol_source: null, cardcorpus_id: null },
  ]);
  assert.throws(() => db.exec(migration), /UNIQUE|constraint/i);
});

test("pickDexArtworkUrl: probed format wins, all-miss falls through", () => {
  const base = "https://assets.tcgdex.net/en/xy/xy3/logo";
  // Furious Fists / Undaunted regression: logo.webp 404, logo.png serves.
  assert.equal(pickDexArtworkUrl(base,
    { [`${base}.webp`]: 404, [`${base}.png`]: 200 }, ["webp", "png"]),
    `${base}.png`);
  assert.equal(pickDexArtworkUrl(base,
    { [`${base}.webp`]: 200, [`${base}.png`]: 200 }, ["webp", "png"]),
    `${base}.webp`);
  // Every probed format missing -> null, so CardCorpus can fill.
  assert.equal(pickDexArtworkUrl(base,
    { [`${base}.webp`]: 404, [`${base}.png`]: 404 }, ["webp", "png"]), null);
  // Unprobed keeps the preferred format; no base stays null.
  assert.equal(pickDexArtworkUrl(base, {}, ["webp", "png"]), `${base}.webp`);
  assert.equal(pickDexArtworkUrl(null, {}, ["webp", "png"]), null);
});
