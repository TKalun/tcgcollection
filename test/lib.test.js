import { test } from "node:test";
import assert from "node:assert/strict";
import {
  conditionValue, planAdjust, isAllowlisted, matchImportRow,
  parseCsv, normalizeImportRow, normalizeCondition, classifyProduct, normNumber,
  holdingsValueUsd, pctChange, escapeLike,
  FX_FALLBACK, parseFxCache, isFxCacheFresh, computeMarketIndex,
  tcgplayerImageUrl, pickCardImage,
} from "../src/lib.js";

test("condition math uses Thomas's factors", () => {
  assert.equal(conditionValue(100, "NM"), 100);
  assert.equal(conditionValue(100, "LP"), 85);
  assert.equal(conditionValue(100, "MP"), 75);
  assert.equal(conditionValue(100, "HP"), 60);
  assert.equal(conditionValue(100, "DMG"), 40);
  assert.equal(conditionValue(10, "LP", 3), 25.5);
  assert.equal(conditionValue(null, "NM"), null);
});

test("+ adds NM, - removes worst first", () => {
  assert.deepEqual(planAdjust([{ condition: "LP", qty: 1 }], 1),
    [{ condition: "NM", qty: 1 }, { condition: "LP", qty: 1 }]);
  assert.deepEqual(planAdjust([{ condition: "NM", qty: 2 }, { condition: "DMG", qty: 1 }], -1),
    [{ condition: "NM", qty: 2 }]);
  assert.throws(() => planAdjust([{ condition: "NM", qty: 1 }], -2));
});

test("allowlist is case-insensitive and exact", () => {
  assert.equal(isAllowlisted("Thomas@Example.com", ["thomas@example.com"]), true);
  assert.equal(isAllowlisted("other@example.com", ["thomas@example.com"]), false);
  assert.equal(isAllowlisted("", ["thomas@example.com"]), false);
  assert.equal(isAllowlisted("thomas@example.com.evil.com", ["thomas@example.com"]), false);
});

const catalogue = [
  { productId: 1, name: "Absol", setName: "Roaring Skies", number: "40/108", variant: "Holofoil" },
  { productId: 2, name: "Absol", setName: "Roaring Skies", number: "40/108", variant: "Reverse Holofoil" },
  { productId: 3, name: "Gyarados", setName: "Base Set", number: "6/102", variant: "Holofoil" },
];

test("import matching: set+number, variant disambiguates", () => {
  assert.deepEqual(
    matchImportRow({ name: "Gyarados", set: "Base Set", number: "6", variant: "" }, catalogue),
    { status: "matched", productId: 3, finish: "", warning: null });
  assert.equal(
    matchImportRow({ name: "Absol", set: "Roaring Skies", number: "040/108", variant: "" }, catalogue).status,
    "ambiguous");
  // Several products for one set+number: variant still picks the product,
  // and that product's own variant is its default finish ('').
  assert.deepEqual(
    matchImportRow({ name: "Absol", set: "Roaring Skies", number: "40", variant: "Reverse Holofoil" }, catalogue),
    { status: "matched", productId: 2, finish: "", warning: null });
  assert.equal(
    matchImportRow({ name: "Missingno", set: "Nowhere", number: "1", variant: "" }, catalogue).status,
    "unmatched");
  assert.equal(
    matchImportRow({ name: "Gyarados", set: "Base Set", number: "6", grade: "PSA 10" }, catalogue).status,
    "unsupported");
});

test("CSV parse + Collectr header aliases + condition normalization", () => {
  const csv = 'Portfolio,Product Name,Set,Card Number,Variance,Card Condition,Quantity\r\n"Singles, 1-5","Absol, ex",Roaring Skies,40,Holofoil,Lightly Played,2\r\n';
  const rows = parseCsv(csv).map(normalizeImportRow);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].portfolio, "Singles, 1-5");
  assert.equal(rows[0].name, "Absol, ex");
  assert.equal(rows[0].condition, "LP");
  assert.equal(rows[0].qty, 2);
  assert.equal(normalizeCondition("Near Mint"), "NM");
  assert.equal(normalizeCondition("minty fresh"), null);
});

test("number normalization and sealed classification", () => {
  assert.equal(normNumber("088/198"), "88");
  assert.equal(normNumber("SWSH085"), "swsh85");
  assert.equal(classifyProduct({ name: "Absol", extendedData: [{ name: "Number", value: "40/108" }] }), "single");
  assert.equal(classifyProduct({ name: "Roaring Skies Booster Box", extendedData: [] }), "sealed");
});

test("holdings value: condition-adjusted, NULL market counts 0", () => {
  assert.equal(holdingsValueUsd(100, [{ condition: "NM", qty: 1 }, { condition: "LP", qty: 2 }]), 270);
  assert.equal(holdingsValueUsd(10, [{ condition: "DMG", qty: 3 }]), 12);
  assert.equal(holdingsValueUsd(null, [{ condition: "NM", qty: 5 }]), 0);
  assert.equal(holdingsValueUsd(100, []), 0);
});

test("pctChange: real changes only, null without a baseline", () => {
  assert.equal(pctChange(110, 100), 10);
  assert.equal(pctChange(90, 100), -10);
  assert.equal(pctChange(100, 100), 0);
  assert.equal(pctChange(33.33, 30), 11.1);
  assert.equal(pctChange(100, null), null);
  assert.equal(pctChange(null, 100), null);
  assert.equal(pctChange(100, 0), null);
});

test("escapeLike neutralizes LIKE wildcards", () => {
  assert.equal(escapeLike("50%_off\\"), "50\\%\\_off\\\\");
  assert.equal(escapeLike("Pikachu"), "Pikachu");
});

test("FX cache: parse, freshness window, dated fallback", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const fresh = parseFxCache(JSON.stringify({
    rate: 1.42, asOf: "2026-12-15", source: "Frankfurter / ECB",
    fetchedAt: "2026-12-15T00:00:00Z",
  }));
  assert.equal(fresh.rate, 1.42);
  assert.equal(isFxCacheFresh(fresh, now), true);
  assert.equal(isFxCacheFresh({ ...fresh, fetchedAt: "2026-12-14T11:59:59Z" }, now), false);
  assert.equal(isFxCacheFresh({ ...fresh, fetchedAt: null }, now), false);
  assert.equal(parseFxCache("not json"), null);
  assert.equal(parseFxCache(JSON.stringify({ rate: -1, asOf: "2026-12-15" })), null);
  assert.equal(parseFxCache(null), null);
  assert.deepEqual(FX_FALLBACK,
    { rate: 1.4307, asOf: "2026-12-10", source: "Frankfurter / ECB (fallback)" });
});

test("market index: chain-linked over matched products, 100 base", () => {
  const rows = [
    { day: "2026-12-15", product_id: 1, market_usd: 10 },
    { day: "2026-12-15", product_id: 2, market_usd: 30 },
    { day: "2026-12-16", product_id: 1, market_usd: 11 },
    { day: "2026-12-16", product_id: 2, market_usd: 33 },
    { day: "2026-12-16", product_id: 3, market_usd: 999 }, // new card: no fake jump
    { day: "2026-12-17", product_id: 1, market_usd: 11 },
    { day: "2026-12-17", product_id: 2, market_usd: null },
  ];
  assert.deepEqual(computeMarketIndex(rows), [
    { day: "2026-12-15", value: 100 },
    { day: "2026-12-16", value: 110 },
    { day: "2026-12-17", value: 110 },
  ]);
  assert.deepEqual(computeMarketIndex([]), []);
});

import { normSetKey, setNameVariants, baseCardName } from "../src/lib.js";

test("set name variants bridge TCGplayer codes and promo naming", () => {
  const shares = (a, b) => setNameVariants(a).some((v) => setNameVariants(b).includes(v));
  assert.equal(normSetKey("Scarlet & Violet"), "scarlet and violet");
  assert.ok(shares("SV01: Scarlet & Violet Base Set", "Scarlet & Violet"));
  assert.ok(shares("SWSH07: Evolving Skies", "Evolving Skies"));
  assert.ok(shares("SWSH: Sword & Shield Promo Cards", "SWSH Black Star Promos"));
  assert.ok(shares("XY Promos", "XY Black Star Promos"));
  assert.ok(shares("EX Unseen Forces", "Unseen Forces"));
  assert.ok(!shares("Evolving Skies", "Fusion Strike"));
});

test("baseCardName strips number suffix and finish parenthetical", () => {
  assert.equal(baseCardName("Charizard ex - 199/165"), "Charizard ex");
  assert.equal(baseCardName("Pikachu (Holofoil)"), "Pikachu");
  assert.equal(baseCardName("Mew - SWSH085"), "Mew");
  assert.equal(baseCardName("Unown (A)"), "Unown (A)");
  assert.equal(baseCardName("Mr. Mime"), "Mr. Mime");
});

test("classification: code cards other, unnumbered cards single, kits sealed", () => {
  const p = (name, ext) => ({ name, extendedData: Object.entries(ext).map(([name, value]) => ({ name, value })) });
  assert.equal(classifyProduct(p("Code Card - Booster Box", { Rarity: "Code Card" })), "other");
  assert.equal(classifyProduct(p("Grass Energy (Prize Pack Series 1)", { Rarity: "Common", "Card Type": "Grass" })), "single");
  assert.equal(classifyProduct(p("Bulbasaur", { Rarity: "Unconfirmed" })), "single");
  assert.equal(classifyProduct(p("Paradox Rift Build & Battle Stadium", {})), "sealed");
  assert.equal(classifyProduct(p("Fall 2022 Collector Chest", {})), "sealed");
  assert.equal(classifyProduct(p("Team Up Prerelease Kit", {})), "sealed");
  assert.equal(classifyProduct(p("VSTAR Token", { Rarity: "Promo" })), "other");
  assert.equal(classifyProduct(p("Charizard - 4/102", { Number: "4/102" })), "single");
});

test("set variants: era prefixes, promo aliases, energies, McDonald's", () => {
  const shares = (a, b) => setNameVariants(a).some((v) => setNameVariants(b).includes(v));
  assert.ok(shares("XY - Ancient Origins", "Ancient Origins"));
  assert.ok(shares("SWSH: Sword & Shield Promo Cards", "SWSH Black Star Promos"));
  assert.ok(shares("Sword & Shield Promo", "SWSH: Sword & Shield Promo Cards"));
  assert.ok(shares("SVE: Scarlet & Violet Energies", "Scarlet & Violet Energy"));
  assert.ok(shares("McDonald's Promos 2024", "McDonald's Collection 2024"));
  assert.ok(shares("ME: 30th Celebration Classic Collection", "30th Classic Collection"));
  assert.equal(baseCardName("Porygon-Z (67)"), "Porygon-Z");
  assert.equal(baseCardName("Scraggy - BW25 (Cosmos Holo)"), "Scraggy");
});

test("classification: starter/gift sets sealed", () => {
  assert.equal(classifyProduct({ name: "Pokemon 2-Player Starter Set", extendedData: [] }), "sealed");
  assert.equal(classifyProduct({ name: "Pokemon TCG: Starter Gift Set", extendedData: [] }), "sealed");
});

test("image fallback: TCGdex first, TCGplayer only when imageCount >= 1", () => {
  const prod = (over) => ({ productId: 83439, imageCount: 1,
    imageUrl: "https://tcgplayer-cdn.tcgplayer.com/product/83439_200w.jpg", ...over });
  assert.deepEqual(pickCardImage("https://assets.tcgdex.net/en/x/y/1/low.webp", prod()),
    { url: "https://assets.tcgdex.net/en/x/y/1/low.webp", source: "tcgdex" });
  assert.deepEqual(pickCardImage(null, prod()),
    { url: "https://tcgplayer-cdn.tcgplayer.com/product/83439_200w.jpg", source: "tcgplayer" });
  // imageCount 0: URL is pattern-generated, not a real image -> placeholder.
  assert.deepEqual(pickCardImage(null, prod({ imageCount: 0 })), { url: null, source: null });
  assert.equal(tcgplayerImageUrl(prod({ imageCount: undefined })), null);
  // Junk / mismatched URLs are rejected, never stored.
  assert.equal(tcgplayerImageUrl(prod({ imageUrl: "https://example.com/83439_200w.jpg" })), null);
  assert.equal(tcgplayerImageUrl(prod({
    imageUrl: "https://tcgplayer-cdn.tcgplayer.com/product/99999_200w.jpg" })), null);
  assert.equal(tcgplayerImageUrl(prod({ imageUrl: null })), null);
  assert.equal(tcgplayerImageUrl(null), null);
});
