import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  dayNumber, isoDay, priceToCents, centsToUsd, historyRowsForDay,
} from "../src/lib.js";
import worker from "../src/worker.js";

const root = new URL("..", import.meta.url);
const schemaSql = readFileSync(new URL("schema.sql", root), "utf8");
const migrationSql = readFileSync(
  new URL("migrations/002-price-history-all-cards.sql", root), "utf8");

// --- compact encoding -------------------------------------------------------
test("dayNumber/isoDay round-trip; bad input is null", () => {
  assert.equal(dayNumber("1970-01-01"), 0);
  assert.equal(isoDay(0), "1970-01-01");
  for (const iso of ["2026-12-15", "2026-12-16", "2027-01-01", "2028-02-29"]) {
    assert.equal(isoDay(dayNumber(iso)), iso);
  }
  assert.equal(dayNumber("2026-12-16") - dayNumber("2026-12-15"), 1);
  assert.equal(dayNumber("15/12/2026"), null);
  assert.equal(dayNumber(null), null);
  assert.equal(isoDay(1.5), null);
});

test("priceToCents/centsToUsd round-trip; null/negative stay null", () => {
  assert.equal(priceToCents(42.5), 4250);
  assert.equal(priceToCents(0.01), 1);
  assert.equal(priceToCents(991.32), 99132);
  assert.equal(centsToUsd(4250), 42.5);
  assert.equal(priceToCents(null), null);
  assert.equal(priceToCents(undefined), null);
  assert.equal(priceToCents(-1), null);
  assert.equal(centsToUsd(null), null);
});

test("historyRowsForDay: default finish only, unpriced default = no row", () => {
  const rows = [
    // variant Holofoil is default; Reverse price must not be recorded
    { productId: 101, subType: "Holofoil", marketPrice: 42.5 },
    { productId: 101, subType: "Reverse Holofoil", marketPrice: 61 },
    // no variant: Normal beats Reverse Holofoil
    { productId: 102, subType: "Reverse Holofoil", marketPrice: 5.5 },
    { productId: 102, subType: "Normal", marketPrice: 3.25 },
    // vintage default Unlimited, not 1st Edition
    { productId: 103, subType: "1st Edition", marketPrice: 35.74 },
    { productId: 103, subType: "Unlimited", marketPrice: 14.57 },
    // default row present but market null: no row (never another finish)
    { productId: 104, subType: "Normal", marketPrice: null },
    { productId: 104, subType: "Reverse Holofoil", marketPrice: 9 },
  ];
  const variants = new Map([[101, "Holofoil"], [103, "Unlimited"]]);
  assert.deepEqual(historyRowsForDay(rows, variants, "2026-12-16"), [
    { product_id: 101, day: dayNumber("2026-12-16"), cents: 4250 },
    { product_id: 102, day: dayNumber("2026-12-16"), cents: 325 },
    { product_id: 103, day: dayNumber("2026-12-16"), cents: 1457 },
  ]);
  assert.throws(() => historyRowsForDay(rows, variants, "nope"));
});

// --- migration --------------------------------------------------------------
test("migration 002 converts old price_history rows, drops NULL prices", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE price_history (
      product_id INTEGER NOT NULL, day TEXT NOT NULL, market_usd REAL,
      PRIMARY KEY (product_id, day));
    INSERT INTO price_history VALUES
      (101, '2026-12-15', 42.5), (101, '2026-12-16', 43.01),
      (102, '2026-12-15', NULL), (103, '2026-12-15', 0.07);`);
  db.exec(migrationSql);
  const rows = db.prepare(
    "SELECT product_id, day, cents FROM price_history ORDER BY product_id, day")
    .all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { product_id: 101, day: dayNumber("2026-12-15"), cents: 4250 },
    { product_id: 101, day: dayNumber("2026-12-16"), cents: 4301 },
    { product_id: 103, day: dayNumber("2026-12-15"), cents: 7 },
  ]);
  // WITHOUT ROWID: no rowid column.
  assert.throws(() => db.prepare("SELECT rowid FROM price_history").all());
  // Re-running refuses at the guard and leaves data untouched.
  assert.throws(() => db.exec(migrationSql));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM price_history").get().n, 3);
});

test("fresh schema.sql has compact history; migration 002 guard refuses on it", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  db.exec(`INSERT INTO price_history (product_id, day, cents) VALUES (101, ${dayNumber("2026-12-16")}, 4250)`);
  assert.equal(db.prepare("SELECT cents FROM price_history").get().cents, 4250);
  assert.throws(() => db.exec(migrationSql));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM price_history").get().n, 1);
});

// --- append idempotency (the exact upsert ingest emits) ---------------------
test("history append: same-day rerun writes nothing, correction updates", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const append = (pid, day, cents) => db.prepare(
    `INSERT INTO price_history (product_id, day, cents) VALUES (?, ?, ?)
     ON CONFLICT(product_id, day) DO UPDATE SET cents = excluded.cents
     WHERE price_history.cents IS NOT excluded.cents`).run(pid, day, cents).changes;
  const d = dayNumber("2026-12-16");
  assert.equal(append(101, d, 4250), 1);
  assert.equal(append(101, d, 4250), 0); // rerun: no rewrite, no duplicate
  assert.equal(append(101, d, 4300), 1); // corrected same-day price
  assert.equal(append(101, d + 1, 4300), 1); // next day always appends
  const rows = db.prepare("SELECT day, cents FROM price_history ORDER BY day")
    .all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ day: d, cents: 4300 }, { day: d + 1, cents: 4300 }]);
});

// --- worker: detail / insight movers / market read compact history ----------
function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const token = "test-token";
  const hash = createHash("sha256").update(token).digest("base64url");
  const d0 = dayNumber("2026-12-08");
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sessions (id, user_id, expires_at) VALUES ('${hash}', 1, datetime('now', '+1 day'));
    INSERT INTO sets (group_id, name, published_on) VALUES (1, 'Base Set', '1999-01-09');
    INSERT INTO cards (product_id, group_id, name, number, rarity, variant) VALUES
      (101, 1, 'Gyarados', '21', 'Holo Rare', 'Holofoil'),
      (102, 1, 'Pikachu', '58', 'Common', 'Normal');
    INSERT INTO prices (product_id, sub_type, market_usd, updated_on) VALUES
      (101, 'Holofoil', 46.75, '2026-12-16'), (102, 'Normal', 3.25, '2026-12-16');
    INSERT INTO portfolios (id, user_id, name, sort_order, locked) VALUES (1, 1, 'Singles', 0, 0);
    INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty) VALUES
      (1, 101, 'NM', '', 1), (1, 102, 'NM', '', 1);
    INSERT INTO price_history (product_id, day, cents) VALUES
      (101, ${d0}, 4250), (101, ${d0 + 7}, 4400), (101, ${d0 + 8}, 4675),
      (102, ${d0 + 7}, 325), (102, ${d0 + 8}, 325);`);
  const stmt = (sql, binds = []) => ({
    bind: (...args) => stmt(sql, args.map((a) => (a === undefined ? null : a))),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    run: async () => {
      const info = db.prepare(sql).run(...binds);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    },
  });
  const DB = { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
  const call = async (path) => {
    const res = await worker.fetch(new Request(`http://localhost${path}`, {
      headers: { cookie: `kalun_session=${token}` },
    }), { DB });
    return { status: res.status, data: await res.json() };
  };
  return { db, call };
}

test("worker: card detail history decoded to {day, market_usd}", async () => {
  const { call } = makeEnv();
  const detail = await call("/api/cards/101");
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.history, [
    { day: "2026-12-08", market_usd: 42.5 },
    { day: "2026-12-15", market_usd: 44 },
    { day: "2026-12-16", market_usd: 46.75 },
  ]);
});

test("worker: insight movers + market aggregates from compact history", async () => {
  const { call } = makeEnv();
  const insight = await call("/api/insight?ids=1");
  assert.equal(insight.status, 200);
  const top = insight.data.topHoldings.find((t) => t.product_id === 101);
  assert.equal(top.change_7d_pct, 10); // 42.50 -> 46.75 over 8 days (<= latest-7)
  assert.equal(insight.data.movers.increases[0].product_id, 101);
  assert.equal(insight.data.movers.increases[0].change_1d_pct, 6.25); // 44 -> 46.75

  const market = await call("/api/market");
  assert.equal(market.status, 200);
  assert.equal(market.data.collecting, false);
  assert.equal(market.data.days, 3);
  assert.deepEqual(market.data.breadth, { up: 1, flat: 1, down: 0, total: 2 });
  assert.equal(market.data.history[0].day, "2026-12-08");
  assert.equal(market.data.history.at(-1).day, "2026-12-16");
});
