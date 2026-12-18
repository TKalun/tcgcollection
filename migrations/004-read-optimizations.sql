-- Migration 004: rows-read budget, part 1 (2026-12-18).
-- Dec 18 UTC read 35.6M rows vs the 5M/day free limit (reads blocked
-- until Dec 19 00:00 UTC = Dec 18 5pm BC). /api/market scanned
-- price_history three times per load (~250k rows), the Explore sets
-- gallery joined all 33k cards, rarities scanned cards. This migration
-- is the cheap half: precomputed market aggregates + stored set sizes.
-- Apply AFTER the read reset, then apply data/market-backfill-*.sql
-- (Dec 16-17 aggregates + rarities, computed from the local cache).
-- Writes here are small (222 set rows + indexes); the expensive search
-- index is migration 005, split out so its write cost can be timed
-- against the 100k writes/day budget separately.
-- Guard insert first: a second run fails on the PK before the ALTERs.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO schema_migrations (version) VALUES ('004-read-optimizations');

CREATE TABLE IF NOT EXISTS market_daily (
  day INTEGER PRIMARY KEY,             -- days since 1970-01-01 UTC
  step_ratio REAL NOT NULL DEFAULT 1,  -- chain-link step vs previous day
  payload TEXT NOT NULL                -- JSON {collecting,breadth,movers,sets}
);

ALTER TABLE sets ADD COLUMN set_size INTEGER;
UPDATE sets SET set_size = (
  SELECT COUNT(*) FROM cards
  WHERE cards.group_id = sets.group_id AND cards.kind = 'single');

CREATE INDEX IF NOT EXISTS idx_cards_kind_rarity ON cards(kind, rarity);
