import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";

const root = new URL("..", import.meta.url);
const schemaSql = readFileSync(new URL("schema.sql", root), "utf8");

// Regression: Thomas's 240-card Showcase import died as "Request failed".
// Confirm issued ~3 D1 queries per card (~720 total, free limit is
// 50/invocation) and preview loaded the whole catalogue + all prices.
// Both must stay lean at real import scale.
function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const token = "test-token";
  const hash = createHash("sha256").update(token).digest("base64url");
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sessions (id, user_id, expires_at) VALUES ('${hash}', 1, datetime('now', '+1 day'));
    INSERT INTO sets (group_id, name, published_on) VALUES (1, 'Base Set', '1999-01-09');`);
  const card = db.prepare(
    "INSERT INTO cards (product_id, group_id, name, number, variant) VALUES (?, 1, ?, ?, 'Normal')");
  const price = db.prepare(
    "INSERT INTO prices (product_id, sub_type, market_usd, updated_on) VALUES (?, 'Normal', 1.5, '2026-12-16')");
  for (let i = 0; i < 240; i++) {
    card.run(1000 + i, `Card ${i}`, String(i + 1));
    price.run(1000 + i);
  }
  let queries = 0;
  let inBatch = false;
  const sqlSeen = [];
  const stmt = (sql, binds = []) => ({
    // D1 caps bound parameters at 100 per query; stock SQLite allows
    // far more, so enforce the cap here or scale bugs pass locally and
    // die on staging (240-id IN-list preview, 2026-12-16 bounce-back).
    bind: (...args) => {
      if (args.length > 100) throw new Error(`too many SQL variables: ${args.length} binds`);
      return stmt(sql, args.map((a) => (a === undefined ? null : a)));
    },
    first: async () => { if (!inBatch) queries++; sqlSeen.push(sql); return db.prepare(sql).get(...binds) ?? null; },
    all: async () => { if (!inBatch) queries++; sqlSeen.push(sql); return { results: db.prepare(sql).all(...binds) }; },
    run: async () => {
      if (!inBatch) queries++; sqlSeen.push(sql);
      const info = db.prepare(sql).run(...binds);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    },
  });
  // D1 batch counts as one query against the invocation limit.
  const DB = {
    prepare: (sql) => stmt(sql),
    batch: async (s) => { queries++; inBatch = true; try { return await Promise.all(s.map((x) => x.run())); } finally { inBatch = false; } },
  };
  const call = async (path, body) => {
    queries = 0; sqlSeen.length = 0;
    const res = await worker.fetch(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { cookie: `kalun_session=${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }), { DB });
    return { status: res.status, data: await res.json(), queries, sqlSeen: [...sqlSeen] };
  };
  return { db, call };
}

test("import confirm: 240 cards within free-plan query budget", async () => {
  const { db, call } = makeEnv();
  const items = Array.from({ length: 240 }, (_, i) => ({
    portfolioName: i < 120 ? "Pokemon Singles 1-5" : "Pokemon Singles 5-10",
    productId: 1000 + i, condition: "NM", finish: "", qty: 1,
  }));
  const res = await call("/api/import/confirm", { source: "collectr_showcase", mode: "add", items });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.ok(res.queries < 50, `confirm used ${res.queries} queries (free limit 50)`);
  const holdings = db.prepare("SELECT COUNT(*) n, SUM(qty) q FROM holdings").get();
  assert.equal(holdings.n, 240);
  assert.equal(holdings.q, 240);
  const importItems = db.prepare("SELECT COUNT(*) n FROM import_items").get();
  assert.equal(importItems.n, 240);
});

test("import preview: Showcase rows load only wanted products", async () => {
  const { call } = makeEnv();
  const rows = Array.from({ length: 240 }, (_, i) => ({
    portfolio: "Pokemon Singles 1-5", name: `Card ${i}`, set: "Base Set",
    number: String(i + 1), variant: "Normal", condition: "NM", qty: 1,
    collectrProductId: String(1000 + i),
  }));
  const res = await call("/api/import/preview", { source: "collectr_showcase", rows });
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
  assert.equal(res.data.counts.matched, 240);
  const catalogueQueries = res.sqlSeen.filter((s) => s.includes("FROM cards c"));
  assert.ok(catalogueQueries.length >= 1);
  for (const q of catalogueQueries) {
    assert.match(q, /product_id IN \(SELECT value FROM json_each/, "catalogue query must be id-scoped via json_each, not full scan or 240 binds");
  }
  const priceQueries = res.sqlSeen.filter((s) => s.includes("FROM prices"));
  for (const q of priceQueries) assert.match(q, /product_id IN \(SELECT value FROM json_each/);
});
