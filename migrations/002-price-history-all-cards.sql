-- Migration 002: compact all-card daily price history (2026-12-15).
-- Thomas decided: stay on Cloudflare free for now, WITH daily price
-- history for every catalogue card (default finish), decide on Workers
-- Paid later. The old price_history (product_id, day TEXT 'YYYY-MM-DD',
-- market_usd REAL) becomes (product_id, day INTEGER days-since-epoch,
-- cents INTEGER) in a WITHOUT ROWID table with the composite PK and no
-- secondary index: ~25-35 bytes/row instead of ~60+, so ~31k rows/day
-- grows ~0.3-0.4 GB/year and the 500 MB free per-database cap is roughly
-- 15-20 months out (then shard by year, prune, or Workers Paid).
--
-- Existing rows are converted in place (day text -> day number,
-- market_usd -> cents rounded); rows with NULL market_usd carry no price
-- information and are dropped. At staging the table is expected empty or
-- near-empty (history starts at go-live), so this is cheap either way.
--
-- Apply ONCE to the already-applied staging DB, after the D1 free
-- write-limit reset (2026-12-16 17:00 MST) and a backup export, BEFORE
-- the first daily sync that appends history:
--   wrangler d1 export kalun-tcg --remote --output=backup-<date>.sql
--   wrangler d1 execute kalun-tcg --remote --file=migrations/002-price-history-all-cards.sql
-- Do NOT apply the updated schema.sql to that DB before this file:
-- schema.sql records 002 as applied for fresh installs, and the guard
-- insert below would (correctly) refuse to run.
--
-- Rebuild pattern notes (D1): same as migration 001 — no BEGIN/COMMIT or
-- PRAGMA foreign_keys (wrangler d1 execute --file applies the file as one
-- batch); nothing references price_history, so drop/rename cannot violate
-- an incoming foreign key. WITHOUT ROWID is supported by D1 (SQLite).
-- The schema_migrations insert is first so a second run fails on its PK
-- before any rebuild.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO schema_migrations (version) VALUES ('002-price-history-all-cards');

CREATE TABLE price_history_new (
  product_id INTEGER NOT NULL,
  day INTEGER NOT NULL,                -- days since 1970-01-01 UTC
  cents INTEGER NOT NULL,              -- default-finish market price, USD cents
  PRIMARY KEY (product_id, day)
) WITHOUT ROWID;
INSERT OR IGNORE INTO price_history_new (product_id, day, cents)
  SELECT product_id,
         CAST(julianday(day) - julianday('1970-01-01') AS INTEGER),
         CAST(ROUND(market_usd * 100) AS INTEGER)
  FROM price_history
  WHERE market_usd IS NOT NULL AND day IS NOT NULL;
DROP TABLE price_history;
ALTER TABLE price_history_new RENAME TO price_history;
