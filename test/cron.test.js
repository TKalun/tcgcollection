import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";

const root = new URL("..", import.meta.url);
const schemaSql = readFileSync(new URL("schema.sql", root), "utf8");

// Cron Worker (wrangler.cron.toml): portfolio snapshots + stale flag.
// Heavy price sync lives in GitHub Actions; this must stay a handful of
// queries (Workers Free CPU) and be idempotent on same-day rerun.
function makeEnv(pricesOn) {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO portfolios (id, user_id, name, sort_order, locked) VALUES (1, 1, 'P', 0, 0);
    INSERT INTO sets (group_id, name, published_on) VALUES (1, 'Base Set', '1999-01-09');
    INSERT INTO cards (product_id, group_id, name, number, variant) VALUES (100, 1, 'Card', '1', 'Normal');
    INSERT INTO prices (product_id, sub_type, market_usd, updated_on) VALUES (100, 'Normal', 10, '2026-12-17');
    INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty) VALUES (1, 100, 'LP', '', 2);`);
  if (pricesOn) db.exec(
    `INSERT INTO sync_state (key, value) VALUES ('prices_updated_on', '${pricesOn}')`);
  const stmt = (sql, binds = []) => ({
    bind: (...args) => stmt(sql, args),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    run: async () => { db.prepare(sql).run(...binds); return {}; },
  });
  const DB = {
    prepare: (sql) => stmt(sql),
    batch: async (s) => { for (const x of s) await x.run(); },
  };
  return { db, env: { DB } };
}

async function runCron(env, iso) {
  let pending;
  await worker.scheduled(
    { scheduledTime: Date.parse(iso) }, env,
    { waitUntil: (p) => { pending = p; } });
  await pending;
}

test("cron snapshots condition-adjusted portfolio value, idempotent", async () => {
  const { db, env } = makeEnv("2026-12-18");
  await runCron(env, "2026-12-19T03:00:00Z");
  await runCron(env, "2026-12-19T03:00:00Z"); // rerun overwrites, no dup
  const rows = db.prepare(
    "SELECT portfolio_id, day, value_usd FROM portfolio_value_history").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].day, "2026-12-18"); // prices_updated_on, not UTC run date
  assert.equal(rows[0].value_usd, 17); // 2 x $10 x LP 0.85
  const stale = db.prepare(
    "SELECT value FROM sync_state WHERE key='sync_stale'").get();
  assert.equal(stale.value, "0");
});

test("cron flags stale sync when prices predate expected BC date", async () => {
  const { db, env } = makeEnv("2026-12-16");
  await runCron(env, "2026-12-19T03:00:00Z");
  const stale = db.prepare(
    "SELECT value FROM sync_state WHERE key='sync_stale'").get();
  assert.equal(stale.value, "1");
  const last = db.prepare(
    "SELECT value FROM sync_state WHERE key='last_cron_at'").get();
  assert.ok(last.value);
});
