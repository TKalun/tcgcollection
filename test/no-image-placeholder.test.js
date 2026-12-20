import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

// Regression (2026-12-19): Blaziken 14/111 [Staff] (League &
// Championship, TCGplayer imageCount 0, no TCGdex image) rendered as
// tiny alt text in the tile corner — the placeholder span had no
// centred card-shaped box, and onerror removed src leaving a broken
// img. Most visible in World Championship Decks (411 imageCount-0).
test("no-image cards get a named placeholder tile, onerror swaps to it", () => {
  assert.ok(app.includes("img-failed"), "placeholder class");
  assert.ok(app.includes("<em>No image</em>"), "placeholder labelled");
  assert.ok(app.includes("card.set_name"), "placeholder names the set");
  assert.ok(app.includes('onerror="this.outerHTML=this.dataset.ph"'),
    "broken URL swaps in placeholder, no alt-text artifact");
  assert.ok(!app.includes("removeAttribute('src')"),
    "old broken-img onerror removed");
});

test("placeholder keeps the card aspect box and centres its text", () => {
  assert.ok(/\.thumb-img\.img-failed[^{]*\{[^}]*display:flex/.test(css));
  assert.ok(/\.thumb-img\.img-failed[^{]*\{[^}]*justify-content:center/.test(css));
  assert.ok(css.includes(".change-card .change-thumb .thumb-img{width:40px}"),
    "small-thumb contexts size placeholder like the img");
});
