import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { parseSearchQuery, cardSearchSql, searchTokensMatch } from "../src/lib.js";

function fixtureDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sets (group_id INTEGER PRIMARY KEY, name TEXT, abbreviation TEXT, published_on TEXT);
    CREATE TABLE cards (product_id INTEGER PRIMARY KEY, group_id INTEGER, name TEXT,
      number TEXT, rarity TEXT, variant TEXT, kind TEXT DEFAULT 'single');
    CREATE TABLE prices (product_id INTEGER, sub_type TEXT, market_usd REAL);
    INSERT INTO sets VALUES
      (1,'SWSH: Sword & Shield Promo Cards','SWSH','2020-02-07'),
      (2,'Evolving Skies','EVS','2021-08-27'),
      (3,'Base Set','BS','1999-01-09'),
      (4,'XY Promos','XY','2013-11-08');
    INSERT INTO cards VALUES
      (10,1,'Dragonite V','SWSH154','Promo','Holofoil','single'),
      (11,4,'Dragonite','XY96','Promo','Holofoil','single'),
      (12,2,'Dragonite V','192/203','Ultra Rare','Holofoil','single'),
      (13,2,'Dragonite VMAX','215/203','Secret Rare','Holofoil','single'),
      (14,3,'Dragonite','4/102','Holo Rare','Holofoil','single'),
      (15,1,'Pikachu V','SWSH145','Promo','Holofoil','single'),
      (16,3,'Vaporeon','12/102','Holo Rare','Holofoil','single'),
      (17,2,'Umbreon VMAX','95/203','Ultra Rare','Reverse Holofoil','single');
    INSERT INTO prices VALUES
      (12,'Normal',5),(12,'Reverse Holofoil',9),(17,'Reverse Holofoil',20),(14,'1st Edition',900);
  `);
  return db;
}
function search(db, q) {
  const s = cardSearchSql(q);
  const rows = db.prepare(
    `SELECT c.product_id FROM cards c JOIN sets s ON s.group_id = c.group_id
     WHERE c.kind = 'single'${s.where ? ` AND ${s.where}` : ""}
     ORDER BY ${s.order || "c.product_id"}`).all(...s.binds, ...s.orderBinds);
  return rows.map((r) => r.product_id);
}

test("parse: tokens, phrases, aliases, punctuation", () => {
  assert.deepEqual(parseSearchQuery("promo dragonite").map((t) => t.text), ["promo", "dragonite"]);
  assert.deepEqual(parseSearchQuery('"sword shield" pikachu'),
    [{ text: "sword shield", phrase: true }, { text: "pikachu", phrase: false }]);
  assert.deepEqual(parseSearchQuery("088/198").map((t) => t.text), ["088", "198"]);
  assert.deepEqual(parseSearchQuery("").length, 0);
});

test("'dragonite promo' = 'promo dragonite', promos only", () => {
  const db = fixtureDb();
  const a = search(db, "dragonite promo");
  const b = search(db, "promo dragonite");
  assert.deepEqual([...a].sort(), [10, 11]);
  assert.deepEqual([...b].sort(), [...a].sort());
});

test("single token unchanged; partial token matches", () => {
  const db = fixtureDb();
  assert.deepEqual([...search(db, "dragonite")].sort(), [10, 11, 12, 13, 14]);
  assert.deepEqual([...search(db, "drag")].sort(), [10, 11, 12, 13, 14]);
  assert.deepEqual(search(db, "pikachu"), [15]);
});

test("name+set, name+number, quoted phrase", () => {
  const db = fixtureDb();
  assert.deepEqual([...search(db, "dragonite evolving")].sort(), [12, 13]);
  assert.deepEqual(search(db, "dragonite 192"), [12]);
  assert.deepEqual(search(db, "dragonite SWSH154"), [10]);
  assert.deepEqual([...search(db, '"sword & shield" dragonite')].sort(), [10]);
});

test("suffix tokens are whole-word: v / vmax", () => {
  const db = fixtureDb();
  const v = search(db, "dragonite v");
  assert.ok(v.includes(10) && v.includes(12) && !v.includes(13) && !v.includes(14));
  assert.deepEqual(search(db, "vaporeon v"), []); // Vaporeon is not a V card
  assert.deepEqual([...search(db, "vmax")].sort(), [13, 17]);
});

test("finish tokens reach priced sub_types", () => {
  const db = fixtureDb();
  assert.deepEqual([...search(db, "reverse holo")].sort(), [12, 17]);
  assert.deepEqual(search(db, "dragonite 1st edition"), [14]);
});

test("exact name ranks first; no-result is empty", () => {
  const db = fixtureDb();
  assert.equal(search(db, "dragonite")[0], 11); // exact 'Dragonite', newest first
  assert.deepEqual(search(db, "dragonite zzznope"), []);
  assert.deepEqual(search(db, "charizard promo"), []);
});

test("client mirror matches server semantics", () => {
  const fields = ["Dragonite V", "SWSH: Sword & Shield Promo Cards", "SWSH154", "Promo", "Holofoil"];
  assert.equal(searchTokensMatch("promo dragonite", fields), true);
  assert.equal(searchTokensMatch("dragonite evolving", fields), false);
  assert.equal(searchTokensMatch("vaporeon v", ["Vaporeon", "Base Set"]), false);
  assert.equal(searchTokensMatch("", fields), true);
});

test("no separate card-number filter field (multi-token search covers number)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const f of ["public/index.html", "public/app.js", "src/worker.js"]) {
    assert.ok(!readFileSync(new URL(`../${f}`, import.meta.url), "utf8").includes("catalogueNumber"), f);
  }
  // Number still searchable as a token.
  const db = fixtureDb();
  assert.deepEqual(search(db, "dragonite xy96"), [11]);
});
