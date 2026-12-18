-- Migration 005: rows-read budget, part 2 — FTS5 trigram search
-- (2026-12-18). Multi-token LIKE search scanned all 33k cards twice per
-- query (COUNT + page). cards.search_text is one lowercase haystack per
-- card (name/set/abbr/rarity/number/variant/priced sub_types, see
-- lib.buildSearchText); cards_fts indexes it for substring MATCH.
-- WRITE COST WARNING: populating search_text rewrites ~33k card rows
-- and building the trigram index writes many shadow rows. Time this
-- against the 100k writes/day free budget: apply AFTER that day's
-- price sync has landed and before the next sync, ideally on a day
-- whose sync writes are already counted, and watch the dashboard.
-- Until this is applied the Worker falls back to single-scan LIKE with
-- KV-cached candidate ids (one scan per unique query per price day).
-- Guard insert first: a second run fails on the PK before the ALTER.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO schema_migrations (version) VALUES ('005-search-fts');

ALTER TABLE cards ADD COLUMN search_text TEXT;
UPDATE cards SET search_text = lower(
  name || ' ' ||
  COALESCE((SELECT s.name || ' ' || COALESCE(s.abbreviation, '')
            FROM sets s WHERE s.group_id = cards.group_id), '') || ' ' ||
  COALESCE(rarity, '') || ' ' || COALESCE(number, '') || ' ' ||
  COALESCE(variant, '') || ' ' ||
  COALESCE((SELECT group_concat(sub_type, ' ') FROM prices
            WHERE prices.product_id = cards.product_id), ''));

CREATE VIRTUAL TABLE cards_fts USING fts5(
  search_text, content='cards', content_rowid='product_id',
  tokenize='trigram');
INSERT INTO cards_fts(rowid, search_text)
  SELECT product_id, search_text FROM cards WHERE kind = 'single';

CREATE TRIGGER cards_fts_ai AFTER INSERT ON cards BEGIN
  INSERT INTO cards_fts(rowid, search_text) VALUES (new.product_id,
    COALESCE(new.search_text, lower(new.name || ' ' || COALESCE(new.rarity, '')
      || ' ' || COALESCE(new.number, '') || ' ' || COALESCE(new.variant, ''))));
END;
CREATE TRIGGER cards_fts_ad AFTER DELETE ON cards BEGIN
  INSERT INTO cards_fts(cards_fts, rowid, search_text)
    VALUES ('delete', old.product_id, old.search_text);
END;
CREATE TRIGGER cards_fts_au AFTER UPDATE OF search_text ON cards BEGIN
  INSERT INTO cards_fts(cards_fts, rowid, search_text)
    VALUES ('delete', old.product_id, old.search_text);
  INSERT INTO cards_fts(rowid, search_text) VALUES (new.product_id,
    COALESCE(new.search_text, lower(new.name || ' ' || COALESCE(new.rarity, '')
      || ' ' || COALESCE(new.number, '') || ' ' || COALESCE(new.variant, ''))));
END;
