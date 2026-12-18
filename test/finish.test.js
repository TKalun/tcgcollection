import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalFinishName, defaultFinishSubType, resolveFinish,
  matchImportRow, holdingsValueUsd,
} from "../src/lib.js";
import worker from "../src/worker.js";

const root = new URL("..", import.meta.url);
const schemaSql = readFileSync(new URL("schema.sql", root), "utf8");
const migrationSql = readFileSync(new URL("migrations/001-holdings-finish.sql", root), "utf8");

// --- lib: finish name mapping ---------------------------------------------
test("canonicalFinishName folds case/spacing/punctuation and aliases", () => {
  assert.equal(canonicalFinishName("Reverse Holofoil"), "Reverse Holofoil");
  assert.equal(canonicalFinishName("reverse holo"), "Reverse Holofoil");
  assert.equal(canonicalFinishName("Reverse-Holo"), "Reverse Holofoil");
  assert.equal(canonicalFinishName("  REVERSE   HOLOFOIL "), "Reverse Holofoil");
  assert.equal(canonicalFinishName("holo"), "Holofoil");
  assert.equal(canonicalFinishName("Normal"), "Normal");
  assert.equal(canonicalFinishName("1st Edition"), "1st Edition");
  assert.equal(canonicalFinishName("first edition holofoil"), "1st Edition Holofoil");
  assert.equal(canonicalFinishName("Unlimited"), "Unlimited");
  assert.equal(canonicalFinishName("unlimited holo"), "Unlimited Holofoil");
  assert.equal(canonicalFinishName(""), "");
  assert.equal(canonicalFinishName(null), "");
  assert.equal(canonicalFinishName("Shadowless"), null);
  assert.equal(canonicalFinishName("Cosmos Holo"), null);
});

test("defaultFinishSubType mirrors marketSql ordering", () => {
  assert.equal(defaultFinishSubType("Unlimited", ["1st Edition", "Unlimited"]), "Unlimited");
  assert.equal(defaultFinishSubType(null, ["Reverse Holofoil", "Normal"]), "Normal");
  assert.equal(defaultFinishSubType(null, ["Reverse Holofoil", "Holofoil"]), "Holofoil");
  assert.equal(defaultFinishSubType("Holofoil", ["Reverse Holofoil"]), "Reverse Holofoil");
  assert.equal(defaultFinishSubType("Holofoil", []), "Holofoil");
  assert.equal(defaultFinishSubType(null, []), null);
});

test("resolveFinish: default '', named finish, warned fallbacks", () => {
  const subs = ["Normal", "Reverse Holofoil"];
  assert.deepEqual(resolveFinish("Normal", subs, "Normal"), { finish: "", warning: null });
  assert.deepEqual(resolveFinish("", subs, "Normal"), { finish: "", warning: null });
  assert.deepEqual(resolveFinish("Reverse Holo", subs, "Normal"),
    { finish: "Reverse Holofoil", warning: null });
  const unknown = resolveFinish("Shadowless", subs, "Normal");
  assert.equal(unknown.finish, "");
  assert.match(unknown.warning, /unknown finish "Shadowless"/);
  const unpriced = resolveFinish("1st Edition", subs, "Normal");
  assert.equal(unpriced.finish, "");
  assert.match(unpriced.warning, /no price for this card/);
  // Vintage: Unlimited is the default, 1st Edition is a named finish.
  assert.deepEqual(resolveFinish("Unlimited", ["1st Edition", "Unlimited"], "Unlimited"),
    { finish: "", warning: null });
  assert.deepEqual(resolveFinish("1st Edition", ["1st Edition", "Unlimited"], "Unlimited"),
    { finish: "1st Edition", warning: null });
});

test("import matching: Reverse Holofoil row matches the base product", () => {
  const catalogue = [
    { productId: 102, name: "Pikachu", setName: "Base Set", number: "58", variant: "Normal",
      subTypes: ["Normal", "Reverse Holofoil"] },
  ];
  assert.deepEqual(
    matchImportRow({ name: "Pikachu", set: "Base Set", number: "58", variant: "Reverse Holo" }, catalogue),
    { status: "matched", productId: 102, finish: "Reverse Holofoil", warning: null });
  const warned = matchImportRow(
    { name: "Pikachu", set: "Base Set", number: "58", variant: "Shadowless" }, catalogue);
  assert.equal(warned.status, "matched"); // still the base product
  assert.equal(warned.finish, "");
  assert.match(warned.warning, /unknown finish/);
});

test("holdingsValueUsd values each finish at its own price", () => {
  const holdings = [
    { condition: "NM", finish: "", qty: 1 },
    { condition: "LP", finish: "Reverse Holofoil", qty: 1 },
  ];
  assert.equal(holdingsValueUsd(42.5, holdings, { "Reverse Holofoil": 61 }), 94.35);
  // Missing finish price falls back to the default price, never 0.
  assert.equal(holdingsValueUsd(42.5, holdings, {}), 78.63);
  assert.equal(holdingsValueUsd(null, holdings, { "Reverse Holofoil": 61 }), 51.85);
});

// --- migration -------------------------------------------------------------
test("migration 001 rebuilds old holdings/import_items preserving rows", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE portfolios (id INTEGER PRIMARY KEY);
    CREATE TABLE cards (product_id INTEGER PRIMARY KEY);
    CREATE TABLE imports (id INTEGER PRIMARY KEY);
    CREATE TABLE holdings (
      portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
      product_id INTEGER NOT NULL REFERENCES cards(product_id),
      condition TEXT NOT NULL DEFAULT 'NM' CHECK (condition IN ('NM','LP','MP','HP','DMG')),
      qty INTEGER NOT NULL CHECK (qty > 0),
      PRIMARY KEY (portfolio_id, product_id, condition));
    CREATE INDEX idx_holdings_product ON holdings(product_id);
    CREATE TABLE import_items (
      import_id INTEGER NOT NULL REFERENCES imports(id),
      portfolio_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      condition TEXT NOT NULL, qty_before INTEGER NOT NULL, qty_after INTEGER NOT NULL);
    CREATE INDEX idx_import_items ON import_items(import_id);
    INSERT INTO portfolios VALUES (1), (2);
    INSERT INTO cards VALUES (101), (102);
    INSERT INTO imports VALUES (7);
    INSERT INTO holdings VALUES (1, 101, 'NM', 2), (1, 101, 'LP', 1), (2, 102, 'NM', 3);
    INSERT INTO import_items VALUES (7, 1, 101, 'NM', 0, 2);`);
  db.exec(migrationSql);
  const rows = db.prepare(
    "SELECT portfolio_id, product_id, condition, finish, qty FROM holdings ORDER BY portfolio_id, condition").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { portfolio_id: 1, product_id: 101, condition: "LP", finish: "", qty: 1 },
    { portfolio_id: 1, product_id: 101, condition: "NM", finish: "", qty: 2 },
    { portfolio_id: 2, product_id: 102, condition: "NM", finish: "", qty: 3 },
  ]);
  assert.deepEqual({ ...db.prepare("SELECT finish, qty_before, qty_after FROM import_items").get() },
    { finish: "", qty_before: 0, qty_after: 2 });
  // PK now includes finish: same condition, different finish coexists.
  db.exec("INSERT INTO holdings VALUES (1, 101, 'NM', 'Reverse Holofoil', 1)");
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  const pk = db.prepare("PRAGMA table_info(holdings)").all()
    .filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  assert.deepEqual(pk, ["portfolio_id", "product_id", "condition", "finish"]);
  // Re-running refuses at the guard and leaves data untouched.
  assert.throws(() => db.exec(migrationSql));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM holdings").get().n, 4);
});

test("fresh schema.sql includes finish; migration guard refuses to re-run on it", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sets (group_id, name) VALUES (1, 'Base Set');
    INSERT INTO cards (product_id, group_id, name) VALUES (101, 1, 'Gyarados');
    INSERT INTO portfolios (id, user_id, name) VALUES (1, 1, 'Singles');
    INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty)
      VALUES (1, 101, 'NM', 'Reverse Holofoil', 1);`);
  assert.throws(() => db.exec(migrationSql));
  assert.equal(db.prepare("SELECT finish FROM holdings").get().finish, "Reverse Holofoil");
});

// --- worker integration over node:sqlite (D1-shaped adapter) ---------------
function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const token = "test-token";
  const hash = createHash("sha256").update(token).digest("base64url");
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sessions (id, user_id, expires_at) VALUES ('${hash}', 1, datetime('now', '+1 day'));
    INSERT INTO sets (group_id, name, published_on) VALUES (1, 'Base Set', '1999-01-09');
    INSERT INTO cards (product_id, group_id, name, number, rarity, variant) VALUES
      (101, 1, 'Gyarados', '21', 'Holo Rare', 'Holofoil'),
      (102, 1, 'Pikachu', '58', 'Common', 'Normal'),
      (103, 1, 'Articuno', '2', 'Holo Rare', 'Unlimited');
    INSERT INTO prices (product_id, sub_type, market_usd, updated_on) VALUES
      (101, 'Holofoil', 42.5, '2026-12-15'), (101, 'Reverse Holofoil', 61.0, '2026-12-15'),
      (102, 'Normal', 3.25, '2026-12-15'), (102, 'Reverse Holofoil', 5.5, '2026-12-15'),
      (103, 'Unlimited', 14.57, '2026-12-15'), (103, '1st Edition', 35.74, '2026-12-15');
    INSERT INTO portfolios (id, user_id, name, sort_order, locked) VALUES
      (1, 1, 'Singles', 0, 0), (2, 1, 'Wishlist', 1, 0);
    INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty) VALUES
      (1, 101, 'NM', '', 1), (1, 101, 'LP', 'Reverse Holofoil', 1), (1, 102, 'NM', '', 2);`);
  const stmt = (sql, binds = []) => ({
    bind: (...args) => stmt(sql, args.map((a) => (a === undefined ? null : a))),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    run: async () => {
      const info = db.prepare(sql).run(...binds);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    },
  });
  const DB = {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
  const call = async (method, path, body) => {
    const res = await worker.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: { cookie: `kalun_session=${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), { DB });
    return { status: res.status, data: await res.json() };
  };
  const holdings = () => db.prepare(
    `SELECT portfolio_id, product_id, condition, finish, qty FROM holdings
     ORDER BY portfolio_id, product_id, finish, condition`).all().map((r) => ({ ...r }));
  return { db, call, holdings };
}

test("worker: holdings valued by finish; finishes + finish holdings in responses", async () => {
  const { call } = makeEnv();
  const cards = await call("GET", "/api/portfolios/1/cards");
  assert.equal(cards.status, 200);
  const gyarados = cards.data.cards.find((c) => c.product_id === 101);
  assert.equal(gyarados.market_usd, 42.5); // default-finish Market
  assert.equal(gyarados.total_usd, 94.35); // 42.5 NM default + 61*0.85 LP Reverse
  assert.deepEqual(gyarados.holdings, [
    { condition: "NM", finish: "", qty: 1 },
    { condition: "LP", finish: "Reverse Holofoil", qty: 1 },
  ]);
  assert.deepEqual(gyarados.finishes, [
    { finish: "", sub_type: "Holofoil", is_default: true, market_usd: 42.5 },
    { finish: "Reverse Holofoil", sub_type: "Reverse Holofoil", is_default: false, market_usd: 61 },
  ]);
  assert.equal(cards.data.portfolio.value_usd, 100.85); // + 2 x 3.25 Pikachu

  const search = await call("GET", "/api/catalogue/search?q=Gyarados&portfolioId=1");
  assert.equal(search.data.cards[0].total_usd, 94.35);
  assert.equal(search.data.cards[0].finishes.length, 2);
  assert.equal(search.data.cards[0].holdings[1].finish, "Reverse Holofoil");

  const detail = await call("GET", "/api/cards/103");
  assert.deepEqual(detail.data.finishes.map((f) => [f.finish, f.sub_type, f.market_usd]), [
    ["", "Unlimited", 14.57], ["1st Edition", "1st Edition", 35.74],
  ]);
  const detail101 = await call("GET", "/api/cards/101");
  assert.equal(detail101.data.holdings[1].finish, "Reverse Holofoil");

  const insight = await call("GET", "/api/insight?ids=1");
  const top = insight.data.topHoldings[0];
  assert.equal(top.product_id, 101);
  assert.equal(top.total_usd, 94.35);
  assert.equal(top.holdings[1].finish, "Reverse Holofoil");
  assert.equal(top.finishes.length, 2);
  assert.equal(insight.data.portfolios[0].value_usd, 100.85);
});

test("worker: adjust +/- and setConditionQty are scoped to the chosen finish", async () => {
  const { call, holdings } = makeEnv();
  // + with no finish adds NM default; naming the default sub_type does too.
  await call("POST", "/api/holdings/adjust", { portfolioId: 1, productId: 102, delta: 1 });
  await call("POST", "/api/holdings/adjust",
    { portfolioId: 1, productId: 102, delta: 1, finish: "Normal" });
  // + a named finish (alias accepted) adds NM of that finish.
  const added = await call("POST", "/api/holdings/adjust",
    { portfolioId: 1, productId: 102, delta: 1, finish: "reverse holo" });
  assert.equal(added.data.finish, "Reverse Holofoil");
  // setConditionQty for Reverse leaves default-finish copies untouched.
  await call("POST", "/api/holdings/adjust", {
    portfolioId: 1, productId: 102, finish: "Reverse Holofoil",
    setConditionQty: { NM: 1, LP: 2 },
  });
  // - removes worst-condition-first within Reverse only.
  await call("POST", "/api/holdings/adjust",
    { portfolioId: 1, productId: 102, delta: -1, finish: "Reverse Holofoil" });
  assert.deepEqual(holdings().filter((h) => h.product_id === 102), [
    { portfolio_id: 1, product_id: 102, condition: "NM", finish: "", qty: 4 },
    { portfolio_id: 1, product_id: 102, condition: "LP", finish: "Reverse Holofoil", qty: 1 },
    { portfolio_id: 1, product_id: 102, condition: "NM", finish: "Reverse Holofoil", qty: 1 },
  ]);
  // Removing more of a finish than held errors, even though other finishes exist.
  const tooMany = await call("POST", "/api/holdings/adjust",
    { portfolioId: 1, productId: 102, delta: -3, finish: "Reverse Holofoil" });
  assert.equal(tooMany.status, 400);
  // Unknown and unpriced finishes are rejected, not silently defaulted.
  assert.equal((await call("POST", "/api/holdings/adjust",
    { portfolioId: 1, productId: 102, delta: 1, finish: "Shadowless" })).status, 400);
  assert.equal((await call("POST", "/api/holdings/adjust",
    { portfolioId: 1, productId: 102, delta: 1, finish: "1st Edition" })).status, 400);
});

test("worker: move with finish moves only that finish; without moves all", async () => {
  const { call, holdings } = makeEnv();
  await call("POST", "/api/holdings/move",
    { fromId: 1, toId: 2, productIds: [101], finish: "Reverse Holofoil" });
  assert.deepEqual(holdings().filter((h) => h.product_id === 101), [
    { portfolio_id: 1, product_id: 101, condition: "NM", finish: "", qty: 1 },
    { portfolio_id: 2, product_id: 101, condition: "LP", finish: "Reverse Holofoil", qty: 1 },
  ]);
  await call("POST", "/api/holdings/move", { fromId: 1, toId: 2, productIds: [101] });
  assert.deepEqual(holdings().filter((h) => h.product_id === 101), [
    { portfolio_id: 2, product_id: 101, condition: "NM", finish: "", qty: 1 },
    { portfolio_id: 2, product_id: 101, condition: "LP", finish: "Reverse Holofoil", qty: 1 },
  ]);
  assert.equal((await call("POST", "/api/holdings/move",
    { fromId: 1, toId: 2, productIds: [102], finish: "Shadowless" })).status, 400);
});

test("worker: portfolio delete moveTo preserves finish", async () => {
  const { call, holdings } = makeEnv();
  const res = await call("DELETE", "/api/portfolios/1", { moveTo: 2 });
  assert.equal(res.status, 200);
  assert.ok(holdings().some((h) => h.portfolio_id === 2 && h.finish === "Reverse Holofoil"));
});

test("worker: import preview maps Variance, warns, confirm writes finish, undo restores", async () => {
  const { call, holdings } = makeEnv();
  const csv = [
    "Portfolio,Product Name,Set,Card Number,Variance,Card Condition,Quantity",
    "Imported,Pikachu,Base Set,58,Reverse Holo,Near Mint,2",
    "Imported,Pikachu,Base Set,58,Shadowless,Near Mint,1",
    "Imported,Gyarados,Base Set,21,Holofoil,Lightly Played,1",
  ].join("\n");
  const preview = await call("POST", "/api/import/preview", { source: "collectr_csv", csv });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.counts.matched, 3);
  const [reverse, shadowless, holo] = preview.data.preview;
  assert.equal(reverse.finish, "Reverse Holofoil");
  assert.equal(reverse.warning, null);
  assert.equal(shadowless.finish, "");
  assert.match(shadowless.warning, /unknown finish "Shadowless"/);
  assert.equal(holo.finish, ""); // Holofoil is Gyarados' default finish
  assert.equal(preview.data.warnings.length, 1);

  const items = preview.data.preview.map((p) => ({
    portfolioName: p.row.portfolio, productId: p.productId,
    condition: p.row.condition, finish: p.finish, qty: p.row.qty,
  }));
  // A duplicate row for the same holding aggregates into one undo record.
  items.push({ ...items[0], qty: 1 });
  const confirm = await call("POST", "/api/import/confirm",
    { source: "collectr_csv", mode: "add", items });
  assert.equal(confirm.status, 200);
  assert.deepEqual(confirm.data.warnings, []);
  const imported = holdings().filter((h) => h.portfolio_id === confirm.data.portfolios.Imported);
  assert.deepEqual(imported, [
    { portfolio_id: confirm.data.portfolios.Imported, product_id: 101, condition: "LP", finish: "", qty: 1 },
    { portfolio_id: confirm.data.portfolios.Imported, product_id: 102, condition: "NM", finish: "", qty: 1 },
    { portfolio_id: confirm.data.portfolios.Imported, product_id: 102, condition: "NM", finish: "Reverse Holofoil", qty: 3 },
  ]);

  const undo = await call("POST", `/api/import/${confirm.data.importId}/undo`, {});
  assert.equal(undo.status, 200);
  assert.equal(holdings().filter(
    (h) => h.portfolio_id === confirm.data.portfolios.Imported).length, 0);
});

test("worker: confirm with an unpriced finish falls back with a warning", async () => {
  const { call, holdings } = makeEnv();
  const confirm = await call("POST", "/api/import/confirm", {
    source: "collectr_csv", mode: "add",
    items: [{ portfolioName: "Singles", productId: 103, condition: "NM",
      finish: "Reverse Holofoil", qty: 1 }],
  });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.data.warnings.length, 1);
  assert.ok(holdings().some(
    (h) => h.product_id === 103 && h.finish === "" && h.qty === 1));
});
