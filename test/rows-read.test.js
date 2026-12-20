import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { dayNumber, buildSearchText, searchFtsQuery, marketAggregates } from "../src/lib.js";
import worker from "../src/worker.js";

const root = new URL("..", import.meta.url);
const schemaSql = readFileSync(new URL("schema.sql", root), "utf8");
const mig004 = readFileSync(new URL("migrations/004-read-optimizations.sql", root), "utf8");
const mig005 = readFileSync(new URL("migrations/005-search-fts.sql", root), "utf8");

function makeEnv(seed = "") {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const token = "test-token";
  const hash = createHash("sha256").update(token).digest("base64url");
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sessions (id, user_id, expires_at)
      VALUES ('${hash}', 1, datetime('now', '+1 day'));
    INSERT INTO sets (group_id, name, abbreviation, published_on, set_size) VALUES
      (1, 'SWSH: Sword & Shield Promo Cards', 'SWSH', '2020-02-07', 2),
      (2, 'Evolving Skies', 'EVS', '2021-08-27', 2),
      (3, 'Empty Set', 'EMP', '2022-01-01', 0);
    INSERT INTO portfolios (id, user_id, name, sort_order, locked)
      VALUES (1, 1, 'Singles', 0, 0);`);
  const card = (id, group, name, number, rarity, variant, subs) => {
    const setName = { 1: "SWSH: Sword & Shield Promo Cards", 2: "Evolving Skies" }[group];
    const abbr = { 1: "SWSH", 2: "EVS" }[group];
    const text = buildSearchText({ name, setName, abbreviation: abbr, rarity, number, variant, subTypes: subs });
    db.prepare(`INSERT INTO cards (product_id, group_id, name, number, rarity, variant, search_text)
                VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, group, name, number, rarity, variant, text);
  };
  card(10, 1, "Dragonite V", "SWSH154", "Promo", "Holofoil", ["Holofoil"]);
  card(11, 1, "Pikachu V", "SWSH145", "Promo", "Holofoil", ["Holofoil"]);
  card(12, 2, "Dragonite V", "192/203", "Ultra Rare", "Holofoil", ["Normal", "Reverse Holofoil"]);
  card(13, 2, "Dragonite VMAX", "215/203", "Secret Rare", "Holofoil", ["Holofoil"]);
  db.exec(`INSERT INTO prices (product_id, sub_type, market_usd, updated_on) VALUES
      (10, 'Holofoil', 20, '2026-12-17'), (11, 'Holofoil', 5, '2026-12-17'),
      (12, 'Normal', 30, '2026-12-17'), (12, 'Reverse Holofoil', 45, '2026-12-17'),
      (13, 'Holofoil', 80, '2026-12-17');
    INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty)
      VALUES (1, 10, 'NM', '', 3), (1, 12, 'LP', '', 1);
    INSERT INTO sync_state (key, value) VALUES ('prices_updated_on', '2026-12-17');`);
  if (seed) db.exec(seed);
  const queries = [];
  const stmt = (sql, binds = []) => ({
    bind: (...args) => stmt(sql, args.map((a) => (a === undefined ? null : a))),
    first: async () => { queries.push(sql); return db.prepare(sql).get(...binds) ?? null; },
    all: async () => { queries.push(sql); return { results: db.prepare(sql).all(...binds) }; },
    run: async () => {
      queries.push(sql);
      const info = db.prepare(sql).run(...binds);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    },
  });
  const DB = { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
  const kv = new Map();
  const SCAN_INDEX = {
    get: async (k) => kv.get(k) ?? null,
    put: async (k, v) => { kv.set(k, v); },
  };
  const call = async (path) => {
    const res = await worker.fetch(new Request(`http://localhost${path}`, {
      headers: { cookie: `kalun_session=${token}` },
    }), { DB, SCAN_INDEX });
    return { status: res.status, data: await res.json() };
  };
  return { db, call, queries, kv };
}

test("lib: searchFtsQuery splits long/short tokens", () => {
  assert.deepEqual(searchFtsQuery("dragonite v"),
    { match: '"dragonite"', shortTokens: [{ text: "v", phrase: false }],
      tokens: [{ text: "dragonite", phrase: false }, { text: "v", phrase: false }] });
  assert.equal(searchFtsQuery("v ex"), null);
  assert.equal(searchFtsQuery(""), null);
});

test("lib: marketAggregates breadth/movers/step ratio", () => {
  const agg = marketAggregates([
    { product_id: 1, name: "A", number: "1", image_url: null, group_id: 1, set_name: "S", market_usd: 11, prev_usd: 10 },
    { product_id: 2, name: "B", number: "2", image_url: null, group_id: 1, set_name: "S", market_usd: 9, prev_usd: 10 },
    { product_id: 3, name: "C", number: "3", image_url: null, group_id: 2, set_name: "T", market_usd: 5, prev_usd: 5 },
  ]);
  assert.deepEqual(agg.breadth, { up: 1, flat: 1, down: 1, total: 3 });
  assert.equal(agg.stepRatio, 25 / 25);
  assert.equal(agg.movers.increases[0].product_id, 1);
});

test("market: aggregates table path, then KV cache (no history scan)", async () => {
  const payload = JSON.stringify({ collecting: false,
    breadth: { up: 1, flat: 0, down: 0, total: 1 },
    movers: { increases: [], decreases: [] }, sets: { hottest: [], coldest: [] } });
  const { db, call, queries } = makeEnv(`
    INSERT INTO market_daily (day, step_ratio, payload) VALUES
      (${dayNumber("2026-12-16")}, 1, '{"collecting":true,"breadth":null,"movers":{"increases":[],"decreases":[]},"sets":{"hottest":[],"coldest":[]}}'),
      (${dayNumber("2026-12-17")}, 1.1, '${payload}');`);
  const first = await call("/api/market");
  assert.equal(first.status, 200);
  assert.equal(first.data.days, 2);
  assert.deepEqual(first.data.history, [
    { day: "2026-12-16", value: 100 }, { day: "2026-12-17", value: 110 }]);
  assert.ok(!queries.some((q) => q.includes("price_history")),
    "aggregates path must not scan price_history");
  db.exec("DELETE FROM market_daily");
  queries.length = 0;
  const second = await call("/api/market");
  assert.equal(second.data.days, 2); // KV cache, keyed by prices_updated_on
  assert.ok(!queries.some((q) => q.includes("market_daily") || q.includes("price_history")));
});

test("market: compute fallback runs once per price day (KV cached)", async () => {
  const d = dayNumber("2026-12-16");
  const { call, queries } = makeEnv(`
    INSERT INTO price_history (product_id, day, cents) VALUES
      (10, ${d}, 1000), (10, ${d + 1}, 2000), (12, ${d}, 3000), (12, ${d + 1}, 3000);`);
  const first = await call("/api/market");
  assert.equal(first.data.collecting, false);
  assert.equal(first.data.breadth.total, 2);
  const scans = queries.filter((q) => q.includes("price_history")).length;
  assert.ok(scans > 0);
  queries.length = 0;
  const second = await call("/api/market");
  assert.deepEqual(second.data, first.data);
  assert.ok(!queries.some((q) => q.includes("price_history")),
    "second load same price day must be KV-only");
});

test("sets gallery: Progress is portfolio, Set Value is full catalogue set", async () => {
  const { call, queries } = makeEnv();
  const { data } = await call("/api/catalogue/sets?portfolioId=1");
  assert.equal(data.sets.length, 2); // empty set excluded, as before
  const promo = data.sets.find((s) => s.group_id === 1);
  assert.equal(promo.set_size, 2);
  assert.equal(promo.owned_unique, 1); // Progress: current portfolio only
  // Set Value: every distinct single in the set once (20 + 5), not just
  // the owned card, no qty multiplier (owned qty is 3).
  assert.equal(promo.set_value_usd, 25);
  const skies = data.sets.find((s) => s.group_id === 2);
  assert.equal(skies.owned_unique, 1);
  assert.equal(skies.set_value_usd, 110); // 30 default finish + 80, LP factor not applied
  assert.ok(!queries.some((q) => /COUNT\(c\.product_id\)/.test(q)),
    "gallery must not count-join all cards");
  // No portfolio selected: Progress 0, Set Value unchanged.
  const anon = await call("/api/catalogue/sets");
  assert.equal(anon.data.sets.find((s) => s.group_id === 1).owned_unique, 0);
  assert.equal(anon.data.sets.find((s) => s.group_id === 1).set_value_usd, 25);
  // Aggregate fallback runs once per price day, then KV cache serves it.
  queries.length = 0;
  await call("/api/catalogue/sets?portfolioId=1");
  assert.ok(!queries.some((q) => q.includes("set-values aggregate")),
    "repeat gallery load same price day must not re-aggregate the catalogue");
});

test("sets gallery: ingest-precomputed set_values_json wins, stale ignored", async () => {
  const fresh = makeEnv(`INSERT INTO sync_state (key, value) VALUES
    ('set_values_json', '{"date":"2026-12-17","values":{"1":999.5,"2":110}}');`);
  const { data } = await fresh.call("/api/catalogue/sets?portfolioId=1");
  assert.equal(data.sets.find((s) => s.group_id === 1).set_value_usd, 999.5);
  assert.ok(!fresh.queries.some((q) => q.includes("set-values aggregate")),
    "precomputed values must not trigger the aggregate scan");
  const stale = makeEnv(`INSERT INTO sync_state (key, value) VALUES
    ('set_values_json', '{"date":"2026-12-16","values":{"1":999.5}}');`);
  const again = await stale.call("/api/catalogue/sets?portfolioId=1");
  assert.equal(again.data.sets.find((s) => s.group_id === 1).set_value_usd, 25);
});

test("sets gallery: zero-priced sets hidden from gallery, still searchable", async () => {
  const { call } = makeEnv(`
    INSERT INTO sets (group_id, name, abbreviation, published_on, set_size)
      VALUES (4, 'Kids WB Promos', 'KWBP', '2004-01-01', 1);
    INSERT INTO cards (product_id, group_id, name, number, rarity, variant, search_text)
      VALUES (14, 4, 'Pikachu', '005/005', 'Promo', '', 'pikachu kids wb promos kwbp promo 005/005');`);
  const { data } = await call("/api/catalogue/sets?portfolioId=1");
  // API keeps the set (suggestions/direct set view), value null not 0.
  const kwbp = data.sets.find((s) => s.group_id === 4);
  assert.ok(kwbp);
  assert.equal(kwbp.set_value_usd, null);
  assert.equal(data.sets.filter((s) => s.set_value_usd != null).length, 2);
  // Cards remain searchable, by name and by direct groupId set view.
  const byName = await call("/api/catalogue/search?q=pikachu");
  assert.ok(byName.data.cards.some((c) => c.product_id === 14));
  const byGroup = await call("/api/catalogue/search?groupId=4");
  assert.deepEqual(byGroup.data.cards.map((c) => c.product_id), [14]);
  // Gallery render filters null-value sets; count follows the filter.
  const app = readFileSync(new URL("public/app.js", root), "utf8");
  assert.match(app, /state\.catalogue\.sets\.filter\(\(s\) => s\.set_value_usd != null\)/);
  // Precomputed values omitting a group also mean unpriced -> null.
  const pre = makeEnv(`INSERT INTO sync_state (key, value) VALUES
    ('set_values_json', '{"date":"2026-12-17","values":{"1":25}}');`);
  const preData = (await pre.call("/api/catalogue/sets")).data;
  assert.equal(preData.sets.find((s) => s.group_id === 2).set_value_usd, null);
});

test("rarities: sync_state list, one row", async () => {
  const { call, queries } = makeEnv(
    `INSERT INTO sync_state (key, value) VALUES ('rarities_json', '["Promo","Ultra Rare"]');`);
  const { data } = await call("/api/catalogue/rarities");
  assert.deepEqual(data.rarities, ["Promo", "Ultra Rare"]);
  assert.ok(!queries.some((q) => q.includes("FROM cards")));
});

test("search: FTS trigram + short-token filter + window total", async () => {
  const { call } = makeEnv();
  const promo = await call("/api/catalogue/search?q=dragonite%20promo&portfolioId=1");
  assert.deepEqual(promo.data.cards.map((c) => c.product_id), [10]);
  assert.equal(promo.data.total, 1);
  assert.equal(promo.data.cards[0].qty, 3);
  const v = await call("/api/catalogue/search?q=dragonite%20v");
  assert.ok(v.data.cards.some((c) => c.product_id === 10));
  assert.ok(!v.data.cards.some((c) => c.product_id === 13)); // VMAX is not V
  const rh = await call("/api/catalogue/search?q=dragonite%20rh");
  assert.deepEqual(rh.data.cards.map((c) => c.product_id), [12]);
  const page2 = await call("/api/catalogue/search?q=dragonite&limit=2&offset=2");
  assert.equal(page2.data.total, 3);
  assert.equal(page2.data.cards.length, 1);
  const past = await call("/api/catalogue/search?q=dragonite&limit=2&offset=99");
  assert.equal(past.data.total, 3);
  assert.equal(past.data.cards.length, 0);
});

test("search: LIKE fallback before migration 005, KV-cached candidates", async () => {
  const { db, call, queries } = makeEnv();
  db.exec(`DROP TRIGGER cards_fts_ai; DROP TRIGGER cards_fts_ad;
           DROP TRIGGER cards_fts_au; DROP TABLE cards_fts;`);
  const first = await call("/api/catalogue/search?q=dragonite%20promo");
  assert.deepEqual(first.data.cards.map((c) => c.product_id), [10]);
  assert.equal(first.data.total, 1);
  const scans = queries.filter((q) => q.includes("COUNT(*) OVER") && !q.includes("cards_fts")).length;
  assert.equal(scans, 1); // one candidate scan, no separate COUNT query
  queries.length = 0;
  const second = await call("/api/catalogue/search?q=dragonite%20promo");
  assert.deepEqual(second.data.cards.map((c) => c.product_id), [10]);
  assert.ok(!queries.some((q) => q.includes("COUNT(*) OVER") && !q.includes("cards_fts")),
    "repeat query same price day must hit KV candidate cache");
});

test("migrations 004+005 on pre-existing DB shape", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE schema_migrations (version TEXT PRIMARY KEY,
             applied_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO schema_migrations (version) VALUES
      ('001-holdings-finish'), ('002-price-history-all-cards'),
      ('003-set-artwork-provenance');
    CREATE TABLE sets (group_id INTEGER PRIMARY KEY, name TEXT, abbreviation TEXT);
    CREATE TABLE cards (product_id INTEGER PRIMARY KEY, group_id INTEGER,
      name TEXT, number TEXT, rarity TEXT, variant TEXT, kind TEXT DEFAULT 'single');
    CREATE TABLE prices (product_id INTEGER, sub_type TEXT, market_usd REAL);
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO sets VALUES (1, 'XY Promos', 'XY'), (2, 'Base Set', 'BS');
    INSERT INTO cards VALUES
      (11, 1, 'Dragonite', 'XY96', 'Promo', 'Holofoil', 'single'),
      (14, 2, 'Dragonite', '4/102', 'Holo Rare', 'Holofoil', 'single'),
      (99, 2, 'Booster Box', NULL, NULL, NULL, 'sealed');
    INSERT INTO prices VALUES (11, 'Holofoil', 50), (14, 'Reverse Holofoil', 60);`);
  db.exec(mig004);
  assert.equal(db.prepare("SELECT set_size FROM sets WHERE group_id = 1").get().set_size, 1);
  assert.equal(db.prepare("SELECT set_size FROM sets WHERE group_id = 2").get().set_size, 1);
  assert.throws(() => db.exec(mig004)); // guard
  db.exec(mig005);
  const hits = db.prepare(
    "SELECT rowid FROM cards_fts WHERE search_text MATCH '\"dragonite\" AND \"promo\"'")
    .all().map((r) => r.rowid);
  assert.deepEqual(hits, [11]);
  assert.throws(() => db.exec(mig005)); // guard
});
