import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { resolvePublishedOn } from "../src/lib.js";
import worker from "../src/worker.js";

const root = new URL("..", import.meta.url);
const schemaSql = readFileSync(new URL("schema.sql", root), "utf8");

// TCGplayer fills publishedOn with the fetch timestamp for groups with no
// known release date (found 2026-12-16: POP Series 1-9 etc. displayed as
// released "today" and sorted newest in Explore).
const FAKE = "2026-12-15T20:04:32.0872794Z";

test("resolvePublishedOn: real midnight date kept, normalized to YYYY-MM-DD", () => {
  assert.equal(resolvePublishedOn("2025-11-14T00:00:00", null), "2025-11-14");
  assert.equal(resolvePublishedOn("1999-01-09", null), "1999-01-09");
  assert.equal(resolvePublishedOn("2027-02-06T00:00:00", "2004-09-01"), "2027-02-06");
});

test("resolvePublishedOn: fake fetch timestamp falls back to TCGdex, else NULL", () => {
  assert.equal(resolvePublishedOn(FAKE, "2004-09-01"), "2004-09-01");
  assert.equal(resolvePublishedOn(FAKE, null), null);
  assert.equal(resolvePublishedOn(FAKE, undefined), null);
  assert.equal(resolvePublishedOn("2026-12-16T01:23:45", "not-a-date"), null);
  assert.equal(resolvePublishedOn(null, "2009-03-01"), "2009-03-01");
  assert.equal(resolvePublishedOn("", null), null);
  assert.equal(resolvePublishedOn(undefined, undefined), null);
});

test("cached catalogue: exactly the 14 fake-timestamp groups, POP dates from TCGdex", (t) => {
  const groupsFile = new URL("data/2026-12-16/tcgcsv/groups.json", root);
  if (!existsSync(groupsFile)) return t.skip("catalogue cache not present");
  const groups = JSON.parse(readFileSync(groupsFile, "utf8")).results;
  const fake = groups.filter((g) =>
    resolvePublishedOn(g.publishedOn, null) === null);
  assert.deepEqual(fake.map((g) => g.name).sort(), [
    "Blister Exclusives",
    "EX Trainer Kit 1: Latias & Latios",
    "EX Trainer Kit 2: Plusle & Minun",
    "First Partner Pack",
    "Miscellaneous Cards & Products",
    ...Array.from({ length: 9 }, (_, i) => `POP Series ${i + 1}`),
  ].sort());
  // POP Series join to TCGdex pop1..pop9 in ingest; their releaseDates win.
  for (let i = 1; i <= 9; i++) {
    const dex = JSON.parse(readFileSync(
      new URL(`data/2026-12-16/tcgdex/sets/pop${i}.json`, root), "utf8"));
    const group = groups.find((g) => g.name === `POP Series ${i}`);
    assert.equal(resolvePublishedOn(group.publishedOn, dex.releaseDate),
      dex.releaseDate, `POP Series ${i}`);
    assert.match(dex.releaseDate, /^200\d-\d{2}-\d{2}$/);
  }
});

test("worker: NULL published_on sorts after dated sets, newest first kept", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const token = "test-token";
  const hash = createHash("sha256").update(token).digest("base64url");
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sessions (id, user_id, expires_at)
      VALUES ('${hash}', 1, datetime('now', '+1 day'));
    INSERT INTO sets (group_id, name, published_on) VALUES
      (1, 'Base Set', '1999-01-09'),
      (2, 'Phantasmal Flames', '2025-11-14'),
      (3, 'POP Series 1', '2004-09-01'),
      (4, 'Blister Exclusives', NULL),
      (5, 'Miscellaneous Cards & Products', NULL);
    INSERT INTO cards (product_id, group_id, name, kind) VALUES
      (101, 1, 'Charizard', 'single'), (102, 2, 'Charizard', 'single'),
      (103, 3, 'Blaziken', 'single'), (104, 4, 'Pikachu', 'single'),
      (105, 5, 'Mew', 'single');`);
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
  const res = await worker.fetch(new Request("http://localhost/api/catalogue/sets", {
    headers: { cookie: `kalun_session=${token}` },
  }), { DB });
  assert.equal(res.status, 200);
  const { sets } = await res.json();
  assert.deepEqual(sets.map((s) => s.name), [
    "Phantasmal Flames", "POP Series 1", "Base Set",
    "Blister Exclusives", "Miscellaneous Cards & Products",
  ]);
  assert.equal(sets.at(-1).published_on, null);
});
