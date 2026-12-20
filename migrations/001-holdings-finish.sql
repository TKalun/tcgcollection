-- Migration 001: holdings finish dimension (2026-12-15).
-- holdings gains finish TEXT NOT NULL DEFAULT '' ('' = default finish) in
-- the PK (portfolio_id, product_id, condition, finish); import_items gains
-- the same column so import undo restores the exact finish. Existing rows
-- are preserved with finish='' — copies imported before this migration were
-- all valued at the default finish, which is exactly what '' means.
--
-- Apply ONCE to the already-applied staging DB, after a backup export:
--   wrangler d1 export kalun-tcg --remote --output=backup-<date>.sql
--   wrangler d1 execute kalun-tcg --remote --file=migrations/001-holdings-finish.sql
-- Do NOT apply the updated schema.sql to that DB before this file:
-- schema.sql records 001 as applied for fresh installs, and the guard
-- insert below would (correctly) refuse to run.
--
-- Rebuild pattern notes (D1): no BEGIN/COMMIT or PRAGMA foreign_keys —
-- wrangler d1 execute --file already applies the file as one batch, and
-- nothing references holdings/import_items, so dropping and renaming them
-- cannot violate an incoming foreign key; copied rows keep their outgoing
-- references to portfolios/cards/imports untouched. The schema_migrations
-- insert is first so a second run fails on its PK before any rebuild.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO schema_migrations (version) VALUES ('001-holdings-finish');

CREATE TABLE holdings_new (
  portfolio_id INTEGER NOT NULL REFERENCES portfolios(id),
  product_id INTEGER NOT NULL REFERENCES cards(product_id),
  condition TEXT NOT NULL DEFAULT 'NM' CHECK (condition IN ('NM','LP','MP','HP','DMG')),
  finish TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL CHECK (qty > 0),
  PRIMARY KEY (portfolio_id, product_id, condition, finish)
);
INSERT INTO holdings_new (portfolio_id, product_id, condition, finish, qty)
  SELECT portfolio_id, product_id, condition, '', qty FROM holdings;
DROP TABLE holdings;
ALTER TABLE holdings_new RENAME TO holdings;
CREATE INDEX idx_holdings_product ON holdings(product_id);

CREATE TABLE import_items_new (
  import_id INTEGER NOT NULL REFERENCES imports(id),
  portfolio_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  condition TEXT NOT NULL,
  finish TEXT NOT NULL DEFAULT '',
  qty_before INTEGER NOT NULL,
  qty_after INTEGER NOT NULL
);
INSERT INTO import_items_new
    (import_id, portfolio_id, product_id, condition, finish, qty_before, qty_after)
  SELECT import_id, portfolio_id, product_id, condition, '', qty_before, qty_after
  FROM import_items;
DROP TABLE import_items;
ALTER TABLE import_items_new RENAME TO import_items;
CREATE INDEX idx_import_items ON import_items(import_id);
