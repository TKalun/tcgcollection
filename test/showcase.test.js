import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ShowcaseError, parseShowcaseInput, parseShowcasePage, mapShowcaseProduct,
  extractShowcasePageFromHtml, fetchShowcase, toImportRows,
} from "../src/showcase.js";

// Fixtures are trimmed from the public @kalun Showcase payload (2026-12-15):
// the SSR dehydrated object is the same shape the web client receives from
// GET /data/showcase/@kalun. Profile/social/photo/price/link fields removed.
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const fixtureText = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const defaultPage = fixture("showcase-profile-default.json");
const pokemonPage = fixture("showcase-collection-pokemon.json");
const slabPage = fixture("showcase-collection-slab.json");
const byId = Object.fromEntries(defaultPage.collections.map((c) => [c.name, c.id]));

const jsonRes = (body, status = 200) => ({
  status, ok: status >= 200 && status < 300,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});

// Mock Collectr API: id="" -> default portfolio page; id=<collection> ->
// that portfolio, sliced by offset/limit like the real endpoint.
function mockApi(pagesByCollectionId, calls = []) {
  return async (url) => {
    const u = new URL(url);
    calls.push(u);
    assert.equal(u.hostname, "api-v2.getcollectr.com");
    const id = u.searchParams.get("id") || "";
    const offset = Number(u.searchParams.get("offset") || 0);
    const limit = Number(u.searchParams.get("limit") || 30);
    const page = id === "" ? defaultPage : pagesByCollectionId[id];
    if (!page) return jsonRes({ error: "not found" }, 404);
    return jsonRes({ ...page, products: page.products.slice(offset, offset + limit) });
  };
}

test("showcase input: URL, @handle, bare handle, UUID, collection preselect", () => {
  assert.deepEqual(parseShowcaseInput("https://app.getcollectr.com/showcase/profile/@kalun"),
    { profileId: "@kalun", username: "kalun", collectionId: null });
  assert.equal(parseShowcaseInput("@kalun").profileId, "@kalun");
  assert.equal(parseShowcaseInput("kalun").username, "kalun");
  const uuid = "cfc42293-fc35-406b-85c0-d75cc522609e";
  assert.equal(parseShowcaseInput(`https://app.getcollectr.com/showcase/profile/${uuid}`).profileId, uuid);
  assert.equal(
    parseShowcaseInput(`https://app.getcollectr.com/showcase/profile/@kalun?collection=${byId.slab}`).collectionId,
    byId.slab);
  for (const bad of ["", "https://example.com/showcase/profile/@kalun",
    "https://app.getcollectr.com/portfolio", "not a handle!"]) {
    assert.throws(() => parseShowcaseInput(bad),
      (e) => e instanceof ShowcaseError && e.code === "showcase_invalid_input", bad);
  }
});

test("row mapping: trim, game, variant, qty, graded label, sealed flag", () => {
  const [jirachi] = parseShowcasePage(pokemonPage).rows;
  assert.equal(jirachi.name, "Jirachi"); // trailing spaces in product_name
  assert.equal(jirachi.set, "XY Promos");
  assert.equal(jirachi.number, "XY112");
  assert.equal(jirachi.variant, "Holofoil");
  assert.equal(jirachi.condition, "NM");
  assert.equal(jirachi.game, "Pokemon");
  assert.equal(jirachi.graded, false); // grade_id 52 = raw
  assert.equal(jirachi.sealed, false);
  assert.equal(jirachi.collectrProductId, "117266");

  const slab = parseShowcasePage(slabPage);
  assert.equal(slab.rows[0].graded, "PSA 9"); // grade_id 11
  assert.equal(slab.rows[1].graded, "BGS 9"); // grade_id 29
  assert.equal(slab.expectedQty, 2); // total_graded, total_cards 0

  const sealed = mapShowcaseProduct({
    product_name: "Booster Box", catalog_category_name: "Pokemon",
    catalog_group: "Base Set", is_card: false, quantity: "2", grade_id: "52",
  });
  assert.equal(sealed.sealed, true);
  assert.equal(sealed.qty, 2);
  assert.equal(sealed.condition, null);
});

test("API fetch: portfolio switching + offset pagination, default page reused", async () => {
  const calls = [];
  const fetchImpl = mockApi({
    [byId["Pokemon Singles 50+"]]: pokemonPage, // 5 products
    [byId.slab]: slabPage, // 2 products
    [byId["Magic secret lair"]]: defaultPage, // 3 products
  }, calls);
  const result = await fetchShowcase("https://app.getcollectr.com/showcase/profile/@kalun",
    { fetchImpl, pageSize: 2 });
  assert.equal(result.source, "api");
  assert.equal(result.complete, true);
  assert.equal(result.username, "kalun");
  assert.deepEqual(result.portfolios.map((p) => [p.name, p.rowCount, p.game]), [
    ["Magic secret lair", 3, "Magic: The Gathering"],
    ["slab", 2, "Pokemon"],
    ["Pokemon Singles 50+", 5, "Pokemon"],
  ]);
  // Default portfolio: first page came from the id="" response, so its
  // pagination continues at offset 2 instead of refetching offset 0.
  const offsetsFor = (id) => calls.filter((u) => (u.searchParams.get("id") || "") === id)
    .map((u) => Number(u.searchParams.get("offset")));
  assert.deepEqual(offsetsFor(""), [0]);
  assert.deepEqual(offsetsFor(byId["Magic secret lair"]), [2]);
  assert.deepEqual(offsetsFor(byId["Pokemon Singles 50+"]), [0, 2, 4]); // short last page stops
  assert.deepEqual(offsetsFor(byId.slab), [0, 2]); // exact page -> one empty page stops
  // Anonymous public contract: all-zero username, unstacked rows.
  assert.equal(calls[0].searchParams.get("username"), "00000000-0000-0000-0000-000000000000");
  assert.equal(calls[0].searchParams.get("unstackedView"), "true");
  const rows = toImportRows(result);
  assert.equal(rows.length, 10);
  assert.equal(rows.find((r) => r.name === "Jirachi").portfolio, "Pokemon Singles 50+");
});

test("API fetch: portfolioIds selection only reads the picked portfolios", async () => {
  const calls = [];
  const fetchImpl = mockApi({ [byId.slab]: slabPage }, calls);
  const result = await fetchShowcase("@kalun",
    { fetchImpl, portfolioIds: [byId.slab] });
  assert.deepEqual(result.portfolios.map((p) => p.name), ["slab"]);
  assert.equal(result.availablePortfolios.length, 3);
  assert.ok(calls.every((u) => ["", byId.slab].includes(u.searchParams.get("id") || "")));
  await assert.rejects(
    fetchShowcase("@kalun", { fetchImpl, portfolioIds: ["nope"] }),
    (e) => e.code === "showcase_invalid_selection");
});

test("SSR extraction: dehydrated page object out of Next.js flight HTML", () => {
  const page = extractShowcasePageFromHtml(fixtureText("showcase-ssr.html"));
  assert.equal(page.handle, "kalun");
  assert.equal(page.collections.length, 3);
  assert.equal(page.products.length, 2);
  assert.equal(extractShowcasePageFromHtml("<html>no data</html>"), null);
});

test("blocked API (CloudFront 403) falls back to SSR and flags truncation", async () => {
  const blocked = fixtureText("showcase-api-403.html");
  const ssr = fixtureText("showcase-ssr.html"); // Pokemon 50+: 2 rows, total 11
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return url.includes("api-v2.") ? jsonRes(blocked, 403) : jsonRes(ssr);
  };
  const result = await fetchShowcase("@kalun",
    { fetchImpl, portfolioIds: [byId["Pokemon Singles 50+"]] });
  assert.equal(result.source, "ssr");
  assert.equal(result.complete, false); // never present a partial read as complete
  assert.equal(result.portfolios[0].truncated, true);
  assert.equal(result.portfolios[0].rowCount, 2);
  assert.equal(result.portfolios[0].expectedQty, 11);
  assert.match(result.warnings.join(" "), /403/);
  assert.match(result.warnings.join(" "), /truncated/);
});

test("SSR fallback is complete when a portfolio provably fits one page", async () => {
  // Same trimmed page, totals adjusted to the 2 returned copies.
  const page = { ...pokemonPage, products: pokemonPage.products.slice(0, 2), total_cards: "2" };
  const flight = `8:{"pages":[${JSON.stringify(page)}]}\n`;
  const html = `<script>self.__next_f.push([1,${JSON.stringify(flight)}])</script>`;
  const fetchImpl = async (url) =>
    url.includes("api-v2.") ? jsonRes(fixtureText("showcase-api-403.html"), 403) : jsonRes(html);
  const result = await fetchShowcase("@kalun",
    { fetchImpl, portfolioIds: [byId["Pokemon Singles 50+"]] });
  assert.equal(result.source, "ssr");
  assert.equal(result.complete, true);
  assert.equal(result.portfolios[0].rowCount, 2);
});

test("error handling: rate limit does not fall back, private/not-found, bad shape", async () => {
  let ssrCalls = 0;
  await assert.rejects(fetchShowcase("@kalun", {
    fetchImpl: async (url) => {
      if (!url.includes("api-v2.")) ssrCalls++;
      return jsonRes("slow down", 429);
    },
  }), (e) => e.code === "showcase_rate_limited" && e.details.status === 429);
  assert.equal(ssrCalls, 0);

  await assert.rejects(fetchShowcase("@kalun", {
    fetchImpl: async () => jsonRes({ error: "nope" }, 404),
  }), (e) => e.code === "showcase_not_found_or_private");

  // Blocked API + SSR page with no portfolio data = not found / private,
  // with the API block kept in details for diagnosis.
  await assert.rejects(fetchShowcase("@kalun", {
    fetchImpl: async (url) => url.includes("api-v2.")
      ? jsonRes(fixtureText("showcase-api-403.html"), 403)
      : jsonRes("<html><body>profile</body></html>"),
  }), (e) => e.code === "showcase_not_found_or_private"
    && e.details.apiError.code === "showcase_blocked"
    && e.details.apiError.botProtection === true);

  assert.throws(() => parseShowcasePage({ products: [] }),
    (e) => e.code === "showcase_parse_error");
  assert.throws(() => parseShowcasePage({ ...pokemonPage, showcaseEnabled: false }),
    (e) => e.code === "showcase_not_found_or_private");
});

test("pagination loop guard: repeated page stops instead of looping", async () => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const page = (u.searchParams.get("id") || "") === "" ? defaultPage : pokemonPage;
    return jsonRes({ ...page, products: page.products.slice(0, 2) }); // ignores offset
  };
  await assert.rejects(fetchShowcase("@kalun",
    { fetchImpl, pageSize: 2, portfolioIds: [byId["Pokemon Singles 50+"]] }),
  (e) => e.code === "showcase_pagination_loop");
});
