-- Prototype v1 schema for Cloudflare D1 (tcgcollection-db).
-- Replaces the demo sql/schema.sql (users + generic items). The old file is
-- left untouched on main; this file is the v1 schema on branch prototype-v1.
-- Apply with: wrangler d1 execute tcgcollection-db --file=sql/schema-v1.sql
-- then the four sql/seed-v1-*.sql files.
--
-- SECURITY WARNING: the users table stores password_hash, but prototype-v1
-- does NOT implement real auth. The Worker login endpoint still returns a
-- demo token with no password check (see worker/index.js). Do not put real
-- credentials in this table until v2 implements password hashing
-- (e.g. scrypt/argon2 in the Worker) and a signed token with a server secret.
-- The demo login exists so the UI flow can be tested, nothing more.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, -- v2 only; v1 demo login does not check this
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per distinct card + printing. `game` defaults to pokemon and is
-- the extension point for MTG / One Piece / Digimon / Palworld in v2.
-- psa_json / tag_json are JSON arrays of 10 numbers-or-null (grades 1-10),
-- matching the seeded CSVs exactly. NULL = N/A in the source (no recent sale).
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  game TEXT NOT NULL DEFAULT 'pokemon',
  portfolio TEXT NOT NULL,
  name TEXT NOT NULL,
  set_name TEXT NOT NULL,
  card_number TEXT NOT NULL,
  rarity TEXT,
  qty INTEGER NOT NULL DEFAULT 1,
  raw_price REAL NOT NULL,
  psa_json TEXT NOT NULL DEFAULT '[null,null,null,null,null,null,null,null,null,null]',
  tag_json TEXT NOT NULL DEFAULT '[null,null,null,null,null,null,null,null,null,null]',
  source_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (game, name, set_name, card_number)
);
CREATE INDEX IF NOT EXISTS idx_cards_game ON cards (game);
CREATE INDEX IF NOT EXISTS idx_cards_name ON cards (name);
CREATE INDEX IF NOT EXISTS idx_cards_set ON cards (set_name);

-- Custom lists. A list belongs to one user; default lists are the four
-- Pokemon Singles portfolios, seeded with is_default = 1.
CREATE TABLE IF NOT EXISTS lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id),
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  game TEXT NOT NULL DEFAULT 'pokemon',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, name)
);

-- A card lives in exactly one list per user, so list totals never
-- double-count. (Enforced in the app too; the UNIQUE keeps the DB honest.)
CREATE TABLE IF NOT EXISTS list_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id INTEGER NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  card_id INTEGER NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
  qty INTEGER NOT NULL DEFAULT 1,
  UNIQUE (list_id, card_id)
);
CREATE INDEX IF NOT EXISTS idx_list_items_card ON list_items (card_id);

-- Priced cells, one row per card / company / grade that has a price.
-- company: 'raw' (grade 0), 'PSA', 'TAG'. as_of is the date the price was
-- checked. v1 seeds graded prices from cards.psa_json / tag_json; v2
-- materialises them here from the live price sync.
CREATE TABLE IF NOT EXISTS prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  company TEXT NOT NULL,
  grade INTEGER NOT NULL,
  price REAL NOT NULL,
  as_of TEXT NOT NULL,
  UNIQUE (card_id, source, company, grade)
);
CREATE INDEX IF NOT EXISTS idx_prices_card ON prices (card_id);

-- Audit trail for price refreshes (seed + every Update Prices attempt).
CREATE TABLE IF NOT EXISTS price_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  status TEXT NOT NULL, -- 'seed' | 'ok' | 'fallback' | 'failed'
  cards_updated INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
