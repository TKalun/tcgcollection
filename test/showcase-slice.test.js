import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { validateClientShowcaseRows, ShowcaseError } from "../src/showcase.js";

// Load the exact browser file (plain script) so shipped logic is tested.
const sliceSrc = readFileSync(new URL("../public/showcase-slice.js", import.meta.url), "utf8");
const sandbox = { console, URLSearchParams, setTimeout, Promise };
vm.createContext(sandbox);
vm.runInContext(`${sliceSrc}\nthis.ShowcaseSlice = ShowcaseSlice;`, sandbox);
const ShowcaseSlice = sandbox.ShowcaseSlice;

const ssrFixture = readFileSync(new URL("./fixtures/showcase-ssr.html", import.meta.url), "utf8");

// Build a fake SSR page like Collectr's: flight payload with pages[0].
function ssrHtml(products, totals) {
  const page = {
    handle: "kalun", showcaseEnabled: true,
    collections: [{ id: "col-1", name: "Pokemon Singles 1-5", default: false }],
    products,
    total_cards: totals, total_sealed: 0, total_graded: 0,
  };
  const flight = `8:{"dehydratedState":{"queries":[{"state":{"data":{"pages":[${JSON.stringify(page)}]}}}]}}`;
  return `<html><body><script>self.__next_f.push([1,${JSON.stringify(flight)}])</script></body></html>`;
}

const product = (i, over = {}) => ({
  product_id: String(1000 + i),
  catalog_category_name: "Pokemon",
  catalog_group: `Set ${i % 5}`,
  product_name: `Card${i} Alpha`,
  card_number: String(i),
  quantity: "1",
  grade_id: "52",
  is_card: true,
  card_condition: "NM",
  product_sub_type: "Normal",
  ...over,
});

// Mock Collectr SSR search: query matches name/set/number (substring,
// case-insensitive), first 30 matching rows only — like the real page.
function mockSsr(products, totals, calls = []) {
  return async (url) => {
    const u = new URL(url);
    const q = (u.searchParams.get("query") || "").toLowerCase();
    calls.push(q);
    const matched = products.filter((p) => !q
      || p.product_name.toLowerCase().includes(q)
      || p.catalog_group.toLowerCase().includes(q)
      || String(p.card_number).toLowerCase().includes(q));
    return { ok: true, status: 200, text: async () => ssrHtml(matched.slice(0, 30), totals) };
  };
}

test("slice parser: trimmed real SSR fixture extracts and maps rows", () => {
  const page = ShowcaseSlice.parsePage(ShowcaseSlice.extractPageFromHtml(ssrFixture));
  assert.ok(page);
  assert.ok(page.rows.length > 0);
  assert.ok(page.rows[0].name);
  assert.ok(page.rows[0].game);
  assert.ok(page.expectedQty > 0);
});

test("slice union: chars + set refinement reach exact total, deduped", async () => {
  // 45 rows; every name contains 'a' so char slices cap at 30, set-name
  // slices surface the rest (the proven real-world pattern).
  const products = Array.from({ length: 45 }, (_, i) => product(i));
  const result = await ShowcaseSlice.slicePortfolio({
    fetchImpl: mockSsr(products, 45),
    profileId: "@kalun", portfolioId: "col-1", expectedQty: 45,
    delayMs: 0, concurrency: 4,
  });
  assert.equal(result.complete, true);
  assert.equal(result.rows.length, 45);
  assert.equal(result.totalQty, 45);
  assert.equal(new Set(result.rows.map(ShowcaseSlice.rowKey)).size, 45);
});

test("slice union: early stop once total reached", async () => {
  const products = Array.from({ length: 10 }, (_, i) => product(i));
  const calls = [];
  const result = await ShowcaseSlice.slicePortfolio({
    fetchImpl: mockSsr(products, 10, calls),
    profileId: "@kalun", portfolioId: "col-1", expectedQty: 10, delayMs: 0,
  });
  assert.equal(result.complete, true);
  assert.equal(calls.length, 1); // seed page already complete
});

test("slice union: incomplete union is reported, never complete", async () => {
  const products = Array.from({ length: 10 }, (_, i) => product(i));
  const result = await ShowcaseSlice.slicePortfolio({
    fetchImpl: mockSsr(products, 99),
    profileId: "@kalun", portfolioId: "col-1", expectedQty: 99, delayMs: 0,
  });
  assert.equal(result.complete, false);
  assert.equal(result.totalQty, 10);
});

test("slice union: a failing slice retries once and does not sink the union", async () => {
  const products = Array.from({ length: 35 }, (_, i) => product(i));
  const inner = mockSsr(products, 35);
  let failedOnce = false;
  const fetchImpl = async (url) => {
    const q = new URL(url).searchParams.get("query");
    if (q === "b" && !failedOnce) { failedOnce = true; throw new Error("network"); }
    return inner(url);
  };
  const result = await ShowcaseSlice.slicePortfolio({
    fetchImpl, profileId: "@kalun", portfolioId: "col-1", expectedQty: 35, delayMs: 0,
  });
  assert.equal(result.complete, true);
  assert.equal(result.failures, 0); // retry recovered it
});

test("slice union: cancel stops and reports cancelled", async () => {
  const products = Array.from({ length: 45 }, (_, i) => product(i));
  let progressCalls = 0;
  const result = await ShowcaseSlice.slicePortfolio({
    fetchImpl: mockSsr(products, 45),
    profileId: "@kalun", portfolioId: "col-1", expectedQty: 45, delayMs: 0,
    isCancelled: () => progressCalls > 2,
    onProgress: () => { progressCalls++; },
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.complete, false);
});

const authoritative = (over = {}) => ({
  id: "col-1", name: "Pokemon Singles 1-5", default: false, game: "Pokemon",
  games: ["Pokemon"], rowCount: 30, totalQty: 31, expectedQty: 3,
  totals: { cards: 3, sealed: 0, graded: 0 }, truncated: true, rows: [],
  ...over,
});
const clientRow = (over = {}) => ({
  name: "Pikachu", set: "Base Set", number: "58", variant: "Normal",
  condition: "Near Mint", qty: 2, game: "Pokemon", graded: false,
  sealed: false, collectrProductId: "42382", rarity: "Common", gradeId: "52",
  ...over,
});

test("server validation: exact-total client rows accepted, names from server", () => {
  const [p] = validateClientShowcaseRows([authoritative()], [{
    id: "col-1", name: "Forged Name", expectedQty: 999,
    rows: [clientRow(), clientRow({ name: "Eevee", collectrProductId: "42383", qty: 1 })],
  }]);
  assert.equal(p.name, "Pokemon Singles 1-5");
  assert.equal(p.truncated, false);
  assert.equal(p.totalQty, 3);
  assert.equal(p.rowCount, 2);
});

test("server validation: short, duplicate, and malformed rows refused", () => {
  const short = () => validateClientShowcaseRows([authoritative()],
    [{ id: "col-1", rows: [clientRow()] }]);
  assert.throws(short, (e) => e instanceof ShowcaseError
    && e.code === "showcase_incomplete_rows");
  const dup = () => validateClientShowcaseRows([authoritative()],
    [{ id: "col-1", rows: [clientRow(), clientRow({ qty: 1 })] }]);
  assert.throws(dup, /duplicate/);
  const malformed = () => validateClientShowcaseRows([authoritative()],
    [{ id: "col-1", rows: [clientRow({ qty: 0 }), clientRow({ name: "Eevee", qty: 3 })] }]);
  assert.throws(malformed, /malformed/);
  const badId = () => validateClientShowcaseRows([authoritative()],
    [{ id: "col-1", rows: [clientRow({ collectrProductId: "x;DROP" }), clientRow({ name: "Eevee", qty: 1 })] }]);
  assert.throws(badId, /invalid product id/);
  const missing = () => validateClientShowcaseRows([authoritative()], []);
  assert.throws(missing, /not read completely/);
});

test("server validation: complete server read ignores client rows", () => {
  const serverRows = [clientRow({ qty: 3 })];
  const [p] = validateClientShowcaseRows(
    [authoritative({ truncated: false, rows: serverRows, totalQty: 3, rowCount: 1 })],
    [{ id: "col-1", rows: [clientRow({ name: "Forged", qty: 99 })] }]);
  assert.equal(p.rows, serverRows);
  assert.equal(p.totalQty, 3);
});

test("server validation: mixed truncated + complete-last (Thomas's 4 portfolios)", () => {
  // 1-5 / 5-10 / 10-50 truncated (client-sliced), 50+ server-complete
  // and LAST with no client rows — the exact mix that bounced on staging.
  const trunc = (id, name, expectedQty) => authoritative({
    id, name, expectedQty, totalQty: 31, rowCount: 30, truncated: true, rows: [],
  });
  const serverRows50 = [clientRow({ name: "Charizard", collectrProductId: "42384", qty: 11 })];
  const portfolios = validateClientShowcaseRows([
    trunc("col-1", "Pokemon Singles 1-5", 3),
    trunc("col-2", "Pokemon singles 5-10", 2),
    trunc("col-3", "Pokemon Singles 10-50", 1),
    authoritative({ id: "col-4", name: "Pokemon Singles 50+", truncated: false,
      rows: serverRows50, totalQty: 11, rowCount: 1, expectedQty: 11 }),
  ], [
    { id: "col-1", rows: [clientRow(), clientRow({ name: "Eevee", collectrProductId: "42383", qty: 1 })] },
    { id: "col-2", rows: [clientRow({ qty: 2 })] },
    { id: "col-3", rows: [clientRow({ qty: 1 })] },
    // no col-4 client rows: server read was complete
  ]);
  assert.deepEqual(portfolios.map((p) => [p.name, p.totalQty, p.truncated]), [
    ["Pokemon Singles 1-5", 3, false],
    ["Pokemon singles 5-10", 2, false],
    ["Pokemon Singles 10-50", 1, false],
    ["Pokemon Singles 50+", 11, false],
  ]);
  assert.equal(portfolios[3].rows, serverRows50);
});
