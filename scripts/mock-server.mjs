// Local mock API + static server for frontend smoke tests.
// Usage: MOCK_AUTH=1 node scripts/mock-server.mjs [port]   (MOCK_AUTH=0 = signed out)
// Fixtures are test data only — never shipped in public/.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { searchTokensMatch } from "../src/lib.js";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "public");
const port = parseInt(process.argv[2] || "8791", 10);
const authed = process.env.MOCK_AUTH !== "0";
const empty = process.env.MOCK_EMPTY === "1";

const cards = [
  { product_id: 101, name: "Gyarados", number: "21", rarity: "Holo Rare", variant: "Holofoil", image_url: null, set_name: "Base Set", symbol_url: null, market_usd: 42.5, qty: 2,
    finishes: [{ finish: "", sub_type: "Holofoil", market_usd: 42.5, is_default: true },
      { finish: "Reverse Holofoil", sub_type: "Reverse Holofoil", market_usd: 61.0, is_default: false }],
    holdings: [{ condition: "NM", finish: "", qty: 1 }, { condition: "LP", finish: "Reverse Holofoil", qty: 1 }], total_usd: 94.35 },
  { product_id: 102, name: "Pikachu", number: "58", rarity: "Common", variant: "Normal", image_url: null, set_name: "Base Set", symbol_url: null, market_usd: 3.25, qty: 1,
    finishes: [{ finish: "", sub_type: "Normal", market_usd: 3.25, is_default: true },
      { finish: "Reverse Holofoil", sub_type: "Reverse Holofoil", market_usd: 5.5, is_default: false }],
    holdings: [{ condition: "NM", finish: "", qty: 1 }], total_usd: 3.25 },
];
const portfolios = empty ? [] : [
  { id: 1, name: "Pokemon Singles 10-50", sort_order: 0, locked: 1, total_qty: 3, unique_cards: 2, value_usd: 97.6 },
  { id: 2, name: "Wishlist", sort_order: 1, locked: 0, total_qty: 0, unique_cards: 0, value_usd: 0 },
];

// Showcase mock: complete sample with Pokemon + non-Pokemon portfolios
// for the picker. Username/link containing "mock-incomplete" simulates
// the blocked-API 502 (one truncated Pokemon portfolio, one complete
// small Pokemon portfolio, one Magic portfolio); selecting the
// truncated one re-returns 502, selecting only the small one succeeds.
// "mock-error" simulates a typed 404 with the CSV fallback.
const showcasePortfolios = [
  { id: "mock-1", name: "Pokemon Singles 10-50", default: true, game: "Pokemon", games: ["Pokemon"], rowCount: 1, totalQty: 2, expectedQty: 2, totals: { cards: 2, sealed: 0, graded: 0 }, truncated: false,
    rows: [{ name: "Gyarados", set: "Base Set", number: "21", variant: "Holofoil", condition: "NM", qty: 2, game: "Pokemon", graded: false, sealed: false, collectrProductId: "101" }] },
  { id: "mock-2", name: "Pokemon Singles 50+", default: false, game: "Pokemon", games: ["Pokemon"], rowCount: 1, totalQty: 1, expectedQty: 1, totals: { cards: 1, sealed: 0, graded: 0 }, truncated: false,
    rows: [{ name: "Pikachu", set: "Base Set", number: "58", variant: "Normal", condition: "NM", qty: 1, game: "Pokemon", graded: false, sealed: false, collectrProductId: "102" }] },
  { id: "mock-3", name: "Magic singles", default: false, game: "Magic: The Gathering", games: ["Magic: The Gathering"], rowCount: 1, totalQty: 1, expectedQty: 1, totals: { cards: 1, sealed: 0, graded: 0 }, truncated: false,
    rows: [{ name: "Mock Lotus", set: "Mock Set", number: "1", variant: "Normal", condition: "NM", qty: 1, game: "Magic: The Gathering", graded: false, sealed: false, collectrProductId: "999" }] },
];
const showcaseIncompletePortfolios = [
  { id: "mock-big", name: "Pokemon Singles 1-5", default: false, game: "Pokemon", games: ["Pokemon"], rowCount: 30, totalQty: 31, expectedQty: 157, totals: { cards: 157, sealed: 0, graded: 0 }, truncated: true,
    rows: [{ name: "Gyarados", set: "Base Set", number: "21", variant: "Holofoil", condition: "NM", qty: 31, game: "Pokemon", graded: false, sealed: false, collectrProductId: "101" }] },
  { ...showcasePortfolios[1], id: "mock-small" },
  { ...showcasePortfolios[2], id: "mock-magic" },
];
function showcasePreview(portfolios) {
  const preview = portfolios.flatMap((p) => p.rows.map((r) => ({
    row: { portfolio: p.name, portfolioId: p.id, name: r.name, set: r.set, number: r.number,
      variant: r.variant, condition: r.condition, qty: r.qty, game: r.game,
      grade: "", sealed: false, collectrProductId: r.collectrProductId, finish: "" },
    ...(r.game === "Pokemon"
      ? { status: "matched", productId: Number(r.collectrProductId), finish: "", warning: null }
      : { status: "unsupported", reason: `skipped at launch: ${r.game} is not imported yet (Pokemon only)` }),
  })));
  const counts = {};
  for (const p of preview) counts[p.status] = (counts[p.status] || 0) + 1;
  const skippedPortfolios = portfolios.map((p) => ({
    id: p.id, name: p.name, game: p.game,
    skippedRows: p.rows.filter((r) => r.game !== "Pokemon").length,
    rowCount: p.rowCount, totalQty: p.totalQty,
  })).filter((p) => p.skippedRows > 0);
  return { counts, preview, skippedPortfolios };
}
function showcaseHandler(body = {}) {
  const input = String(body.url || body.username || body.handle || "");
  const ids = Array.isArray(body.portfolioIds) && body.portfolioIds.length
    ? body.portfolioIds.map(String) : null;
  if (input.includes("mock-error")) {
    return [404, { error: "That Showcase was not found, or it is not public. You can still import with a Collectr PRO CSV.",
      code: "showcase_not_found_or_private", details: {}, fallback: "collectr_csv" }];
  }
  if (input.includes("mock-incomplete")) {
    const selected = ids
      ? showcaseIncompletePortfolios.filter((p) => ids.includes(p.id))
      : showcaseIncompletePortfolios;
    if (!ids || selected.some((p) => p.truncated)) {
      const summaries = selected.map(({ rows, ...rest }) => rest);
      return [502, {
        error: 'Collectr blocked the full Showcase read, and "Pokemon Singles 1-5" (31/157 copies) '
          + "could only be read partially (first 30 rows each), so nothing was imported. "
          + "Try again later, or import with a Collectr PRO CSV.",
        code: "showcase_incomplete", username: "mock-incomplete", source: "ssr", complete: false,
        portfolios: summaries,
        warnings: ['Portfolio "Pokemon Singles 1-5" is truncated: 30 rows / 31 copies read of 157 copies.'],
        fallback: "collectr_csv",
      }];
    }
    return [200, { username: "mock-incomplete", profileId: "@mock-incomplete", source: "ssr",
      complete: true, portfolios: selected, warnings: [], ...showcasePreview(selected) }];
  }
  const selected = ids
    ? showcasePortfolios.filter((p) => ids.includes(p.id)) : showcasePortfolios;
  return [200, { username: "mock", profileId: "@mock", source: "api", complete: true, warnings: [],
    portfolios: selected,
    ...(ids ? { availablePortfolios: showcasePortfolios.map(({ id, name, default: d }) => ({ id, name, default: d })) } : {}),
    ...showcasePreview(selected) }];
}

const api = {
  "GET /api/me": () => authed ? [200, { user: { id: 1, email: "test@example.com", display_name: "Test" } }] : [401, { error: "not signed in" }],
  "GET /api/fx": () => [200, { base: "USD", quote: "CAD", rate: 1.4307, asOf: "2026-12-10", source: "Frankfurter / ECB (mock)" }],
  "GET /api/prices-updated": () => [200, { pricesUpdatedOn: "2026-12-15" }],
  "GET /api/portfolios": () => [200, { portfolios }],
  "GET /api/portfolios/1/cards": () => [200, { portfolio: portfolios[0], cards, history: [{ day: "2026-12-15", value_usd: 97.6 }] }],
  "GET /api/portfolios/2/cards": () => [200, { portfolio: portfolios[1], cards: [], history: [] }],
  "GET /api/catalogue/sets": () => [200, { sets: [
    { group_id: 604, name: "Base Set", published_on: "1999-01-09", logo_url: null, symbol_url: null, set_size: 102, owned_unique: 2, set_value_usd: 12345.67 },
    { group_id: 605, name: "Jungle", published_on: "1999-06-16", logo_url: null, symbol_url: null, set_size: 64, owned_unique: 0, set_value_usd: 2345.67 },
  ] }],
  "GET /api/catalogue/search": (url) => {
    const q = url.searchParams.get("q") || "";
    const list = cards.filter((c) => searchTokensMatch(q,
      [c.name, c.set_name, c.number, c.rarity, c.variant]));
    return [200, { cards: list, total: list.length }];
  },
  "GET /api/catalogue/rarities": () => [200, { rarities: ["Common", "Holo Rare"] }],
  "GET /api/catalogue/cards": (url) => {
    const ids = (url.searchParams.get("ids") || "").split(",").map(Number);
    return [200, { cards: ids.map((id) => cards.find((c) => c.product_id === id)).filter(Boolean) }];
  },
  "GET /api/scan-index/manifest": () => [503, { error: "scanner data not uploaded yet (mock)" }],
  "GET /api/cards/101": () => [200, { card: { ...cards[0] }, finishes: cards[0].finishes, history: [{ day: "2026-12-15", market_usd: 42.5 }], graded: [
    { grader: "PSA", grade: 9, price_usd: 180, as_of: "2026-12-09", source_notes: "mock" },
    { grader: "PSA", grade: 10, price_usd: 520, as_of: "2026-12-09", source_notes: "mock" },
  ], holdings: [{ portfolio_id: 1, condition: "NM", finish: "", qty: 1 }, { portfolio_id: 1, condition: "LP", finish: "Reverse Holofoil", qty: 1 }] }],
  "GET /api/insight": () => [200, { portfolios: portfolios.map((p) => ({ id: p.id, name: p.name, value_usd: p.value_usd, unique_cards: p.unique_cards, total_qty: p.total_qty, top_holding: p.id === 1 ? { product_id: 101, name: "Gyarados", total_usd: 94.35 } : null })),
    history: [{ day: "2026-12-15", value_usd: 97.6 }],
    topHoldings: [{ product_id: 101, name: "Gyarados", set_name: "Base Set", number: "21", image_url: null, market_usd: 42.5, qty: 2, total_usd: 94.35, change_7d_pct: null,
      holdings: cards[0].holdings, finishes: cards[0].finishes }],
    sets: [{ set_name: "Base Set", unique_cards: 2, total_qty: 3, value_usd: 97.6 }],
    movers: { increases: [], decreases: [] } }],
  "GET /api/market": () => [200, { collecting: true, days: 1, breadth: null, movers: { increases: [], decreases: [] }, sets: { hottest: [], coldest: [] }, history: [] }],
  "POST /api/import/showcase": (url, body) => showcaseHandler(body),
  "POST /api/import/showcase/rows": (url, body) => {
    // Browser-sliced rows: echo a matched preview for supplied rows.
    const portfolios = (body.portfolios || []).map((p) => ({
      id: p.id, name: "Pokemon Singles 1-5", game: "Pokemon",
      rowCount: (p.rows || []).length,
      totalQty: (p.rows || []).reduce((n, r) => n + (r.qty || 1), 0),
      rows: (p.rows || []).map((r) => ({ ...r, game: r.game || "Pokemon" })),
    }));
    return [200, { username: "mock", profileId: "@mock", source: "ssr-slice",
      complete: true, portfolios, warnings: [], ...showcasePreview(portfolios) }];
  },
  "POST /api/import/confirm": () => [200, { importId: 7, portfolios: {} }],
};

const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const key = `${req.method} ${url.pathname}`;
  if (url.pathname.startsWith("/api/")) {
    if (!authed && url.pathname !== "/api/me") { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not signed in" })); }
    const handler = api[key];
    let reqBody = {};
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      try { reqBody = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { reqBody = {}; }
    }
    const [status, body] = handler ? handler(url, reqBody) : [200, { ok: true }];
    res.writeHead(status, { "content-type": "application/json" });
    return res.end(JSON.stringify(body));
  }
  const path = normalize(join(root, url.pathname === "/" ? "index.html" : url.pathname));
  try {
    const data = await readFile(path);
    res.writeHead(200, { "content-type": types[extname(path)] || "application/octet-stream" });
    res.end(data);
  } catch { res.writeHead(404); res.end("not found"); }
}).listen(port, () => console.log(`mock on http://localhost:${port} auth=${authed} empty=${empty}`));
