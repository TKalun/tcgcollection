-- Kalun TCG go-live schema (Cloudflare D1 / SQLite).
-- Apply: wrangler d1 execute kalun-tcg --remote --file=schema.sql
-- Provider-agnostic auth: users + identities (Google now, magic-link later).
-- Migration for a DB created before image_source existed (2026-12-15):
--   ALTER TABLE cards ADD COLUMN image_source TEXT;
-- Run that before applying ingest chunks that insert image_source; older
-- chunks (explicit column lists, no image_source) apply either way.
-- Holdings finish (2026-12-15): a DB created before holdings.finish /
-- import_items.finish existed must apply migrations/001-holdings-finish.sql
-- INSTEAD of re-applying this file first (this file records 001 as applied
-- for fresh installs, which would block the migration's guard).
-- Compact price history (2026-12-15): likewise, a DB with the old
-- price_history (day TEXT, market_usd REAL) must apply
-- migrations/002-price-history-all-cards.sql instead of this file first.
-- Set artwork provenance (2026-12-16): likewise, a DB whose sets table
-- lacks logo_source/symbol_source/cardcorpus_id must apply
-- migrations/003-set-artwork-provenance.sql instead of this file first.
-- Rows-read budget (2026-12-18): likewise, an existing DB must apply
-- migrations/004-read-optimizations.sql then 005-search-fts.sql instead
-- of this file first (market_daily, sets.set_size, cards.search_text,
-- cards_fts).

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,          -- verified email, lowercased
  display_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS identities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL,              -- 'google' | 'magic_link' | ...
  subject TEXT NOT NULL,               -- provider-stable id (Google 'sub')
  email TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider, subject)
);

CREATE TABLE IF NOT EXISTS allowlist (
  email TEXT PRIMARY KEY,              -- lowercased; only these may sign in
  note TEXT,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,                 -- SHA-256 hash of the cookie token, never the token
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  code_verifier TEXT NOT NULL,         -- PKCE
  redirect_to TEXT NOT NULL DEFAULT '/',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Catalogue (TCGCSV / TCGplayer). product_id is the price key.
CREATE TABLE IF NOT EXISTS sets (
  group_id INTEGER PRIMARY KEY,        -- TCGplayer groupId
  game TEXT NOT NULL DEFAULT 'pokemon',
  name TEXT NOT NULL,
  abbreviation TEXT,
  published_on TEXT,
  is_supplemental INTEGER NOT NULL DEFAULT 0,
  logo_url TEXT, symbol_url TEXT,      -- TCGdex first, CardCorpus fallback; cached at ingest
  tcgdex_id TEXT,
  logo_source TEXT, symbol_source TEXT, -- 'tcgdex' | 'cardcorpus' | NULL (matches logo/symbol_url)
  cardcorpus_id TEXT,                  -- mapped CardCorpus set id, when one exists
  set_size INTEGER                     -- singles in set, stored at ingest (gallery reads no cards)
);

CREATE TABLE IF NOT EXISTS cards (
  product_id INTEGER PRIMARY KEY,      -- TCGplayer productId
  group_id INTEGER NOT NULL REFERENCES sets(group_id),
  game TEXT NOT NULL DEFAULT 'pokemon',
  name TEXT NOT NULL,
  number TEXT,                         -- collector number as printed, e.g. '088/198'
  rarity TEXT,
  variant TEXT,                        -- Normal / Holofoil / Reverse Holofoil / ...
  kind TEXT NOT NULL DEFAULT 'single', -- single | sealed | other
  image_url TEXT,                      -- TCGdex first, TCGplayer fallback; NULL = gap, show name tile
  image_source TEXT,                   -- 'tcgdex' | 'tcgplayer' | NULL (matches image_url)
  search_text TEXT,                    -- lowercase haystack for FTS/LIKE search (lib.buildSearchText)
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_cards_group ON cards(group_id, kind);
CREATE INDEX IF NOT EXISTS idx_cards_name ON cards(name);
CREATE INDEX IF NOT EXISTS idx_cards_kind_rarity ON cards(kind, rarity);
-- FTS5 trigram over search_text: substring search without scanning cards
-- (D1 rows-read budget, 2026-12-18). External content; triggers keep it
-- in sync when ingest upserts cards. Tokens <3 chars cannot trigram-
-- match; the Worker LIKE-filters those over the FTS candidate set.
CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
  search_text, content='cards', content_rowid='product_id',
  tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS cards_fts_ai AFTER INSERT ON cards BEGIN
  INSERT INTO cards_fts(rowid, search_text) VALUES (new.product_id,
    COALESCE(new.search_text, lower(new.name || ' ' || COALESCE(new.rarity, '')
      || ' ' || COALESCE(new.number, '') || ' ' || COALESCE(new.variant, ''))));
END;
CREATE TRIGGER IF NOT EXISTS cards_fts_ad AFTER DELETE ON cards BEGIN
  INSERT INTO cards_fts(cards_fts, rowid, search_text)
    VALUES ('delete', old.product_id, old.search_text);
END;
CREATE TRIGGER IF NOT EXISTS cards_fts_au AFTER UPDATE OF search_text ON cards BEGIN
  INSERT INTO cards_fts(cards_fts, rowid, search_text)
    VALUES ('delete', old.product_id, old.search_text);
  INSERT INTO cards_fts(rowid, search_text) VALUES (new.product_id,
    COALESCE(new.search_text, lower(new.name || ' ' || COALESCE(new.rarity, '')
      || ' ' || COALESCE(new.number, '') || ' ' || COALESCE(new.variant, ''))));
END;

CREATE TABLE IF NOT EXISTS prices (
  product_id INTEGER NOT NULL REFERENCES cards(product_id),
  sub_type TEXT NOT NULL DEFAULT 'Normal',
  market_usd REAL, low_usd REAL, mid_usd REAL, high_usd REAL,
  updated_on TEXT NOT NULL,            -- TCGCSV file date
  PRIMARY KEY (product_id, sub_type)
);

-- Daily history for EVERY catalogue card, default finish only (Thomas,
-- 2026-12-15: stay on D1 free, decide on Workers Paid later). Compact
-- encoding: day = days since 1970-01-01 UTC, cents = market_usd*100.
-- WITHOUT ROWID + composite PK, no secondary index: ~25-35 bytes/row, so
-- ~31k rows/day grows ~0.3-0.4 GB/year (500 MB free per-DB cap in roughly
-- 15-20 months; shard by year or Workers Paid after that). History starts
-- at go-live, no backfill. One row per priced card per day, appended by
-- scripts/ingest.mjs alongside changed-only price updates.
CREATE TABLE IF NOT EXISTS price_history (
  product_id INTEGER NOT NULL,
  day INTEGER NOT NULL,                -- days since 1970-01-01 UTC
  cents INTEGER NOT NULL,              -- default-finish market price, USD cents
  PRIMARY KEY (product_id, day)
) WITHOUT ROWID;

-- Precomputed Market aggregates, one row/day, emitted by ingest from the
-- local TCGCSV cache (breadth/movers/hottest sets/step ratio as JSON).
-- /api/market reads these rows (tens) instead of scanning price_history
-- (~31k rows/day of history, three scans per load before 2026-12-18).
CREATE TABLE IF NOT EXISTS market_daily (
  day INTEGER PRIMARY KEY,             -- days since 1970-01-01 UTC
  step_ratio REAL NOT NULL DEFAULT 1,  -- chain-link step vs previous day
  payload TEXT NOT NULL                -- JSON {collecting,breadth,movers,sets}
);

CREATE TABLE IF NOT EXISTS portfolio_value_history (
  portfolio_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  value_usd REAL NOT NULL,             -- condition-adjusted, incl. qty changes
  PRIMARY KEY (portfolio_id, day)
);

-- Graded snapshot (Dec 8-9 2026 PriceCharting-based; dated, not live).
-- product_id filled when catalogue matching resolves name/set/number.
CREATE TABLE IF NOT EXISTS graded_snapshot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER,
  card_name TEXT NOT NULL, set_name TEXT NOT NULL, card_number TEXT,
  grader TEXT NOT NULL,                -- PSA | TAG
  grade INTEGER NOT NULL,              -- 1..10
  price_usd REAL,                      -- NULL = N/A, never estimated
  as_of TEXT NOT NULL,                 -- '2026-12-09'
  source_notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_graded_product ON graded_snapshot(product_id);

CREATE TABLE IF NOT EXISTS portfolios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  game TEXT NOT NULL DEFAULT 'pokemon',
  sort_order INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,   -- locked = no delete button (UI) + API refuses delete
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_portfolios_user ON portfolios(user_id, sort_order);

CREATE TABLE IF NOT EXISTS holdings (
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  product_id INTEGER NOT NULL REFERENCES cards(product_id),
  condition TEXT NOT NULL DEFAULT 'NM' CHECK (condition IN ('NM','LP','MP','HP','DMG')),
  -- '' = default finish (cards.variant, else Normal/Holofoil/Reverse
  -- Holofoil fallback); otherwise an exact prices.sub_type name, e.g.
  -- 'Reverse Holofoil'. Copies are valued at their finish's price row.
  finish TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL CHECK (qty > 0),
  PRIMARY KEY (portfolio_id, product_id, condition, finish)
);
CREATE INDEX IF NOT EXISTS idx_holdings_product ON holdings(product_id);

CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  source TEXT NOT NULL,                -- collectr_showcase | collectr_csv
  summary TEXT,                        -- JSON counts
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  undone_at TEXT
);

-- Per-holding before/after so an import can be undone exactly.
CREATE TABLE IF NOT EXISTS import_items (
  import_id INTEGER NOT NULL REFERENCES imports(id),
  portfolio_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  condition TEXT NOT NULL,
  finish TEXT NOT NULL DEFAULT '',     -- same '' = default finish as holdings
  qty_before INTEGER NOT NULL,
  qty_after INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_import_items ON import_items(import_id);

CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,                -- 'prices_updated_on', 'catalogue_cursor', ...
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Applied-migration ledger. Fresh installs from this file already include
-- migrations 001-005's shapes, so they are recorded here; each migration file itself
-- inserts the same row first and fails on the PK if re-run (or run against
-- a fresh DB), before touching holdings.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO schema_migrations (version) VALUES ('001-holdings-finish');
INSERT OR IGNORE INTO schema_migrations (version) VALUES ('002-price-history-all-cards');
INSERT OR IGNORE INTO schema_migrations (version) VALUES ('003-set-artwork-provenance');
INSERT OR IGNORE INTO schema_migrations (version) VALUES ('004-read-optimizations');
INSERT OR IGNORE INTO schema_migrations (version) VALUES ('005-search-fts');
