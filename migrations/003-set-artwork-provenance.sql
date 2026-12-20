-- Migration 003: set logo/symbol provenance + CardCorpus mapping (2026-12-16).
-- CardCorpus becomes the second source for set logos/symbols (TCGdex ->
-- CardCorpus clean/parent fills -> placeholder; ambiguous skipped; Thomas
-- approved 2026-12-16, see CARDCORPUS_AUDIT.md). sets gains logo_source /
-- symbol_source ('tcgdex' | 'cardcorpus' | NULL, matching logo_url /
-- symbol_url) and cardcorpus_id (mapped CardCorpus set id, when one exists).
-- Existing artwork all came from TCGdex, so sources backfill to 'tcgdex'
-- where a URL exists; the CardCorpus fill update runs after this migration
-- and overwrites the rows it touches (including SM Base Set, whose TCGdex
-- join was wrongly base1).
--
-- Apply ONCE to the already-applied staging DB:
--   wrangler d1 execute kalun-tcg --remote --file=migrations/003-set-artwork-provenance.sql
-- Do NOT apply the updated schema.sql to that DB before this file:
-- schema.sql records 003 as applied for fresh installs, and the guard
-- insert below would (correctly) refuse to run. The guard insert is first
-- so a second run fails on its PK before the non-idempotent ALTERs.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO schema_migrations (version) VALUES ('003-set-artwork-provenance');

ALTER TABLE sets ADD COLUMN logo_source TEXT;
ALTER TABLE sets ADD COLUMN symbol_source TEXT;
ALTER TABLE sets ADD COLUMN cardcorpus_id TEXT;

UPDATE sets SET logo_source = 'tcgdex' WHERE logo_url IS NOT NULL;
UPDATE sets SET symbol_source = 'tcgdex' WHERE symbol_url IS NOT NULL;
