import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Regression: Explore search area must look exactly like Portfolios
// (Thomas, 2026-12-17, with screenshot). Explore previously sat in a
// panel wrapper, its Set field spanned 2 of 3 columns in a
// .catalogue-controls grid, Min/Max were not a shared row, and an
// extra Clear filters button sat below. Both pages now use identical
// components: section.search-shell > search-bar-row (field + gear),
// .filter-extension > .filters (Set | Rarity, .row2 Min | Max), then
// the shared current-portfolio strip. Explore keeps its set
// suggestions/open-set behaviour inside the same-looking Set field.
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("both search shells are identical section components", () => {
  assert.match(html, /<section class="search-shell" id="listsSearchShell" /);
  assert.match(html, /<section class="search-shell" id="catalogueSearchShell" /);
  assert.ok(!html.includes("add-card"));
  assert.ok(!css.includes(".panel.add-card"));
  assert.ok(!html.includes("search-shell--catalogue"));
});

test("both filter extensions use the shared .filters grid with .row2", () => {
  assert.equal((html.match(/<div class="filters">/g) || []).length, 2);
  assert.equal((html.match(/<div class="row2">/g) || []).length, 2);
  assert.ok(!html.includes("catalogue-controls"));
  assert.ok(!css.includes(".catalogue-controls"));
  assert.ok(!css.includes(".catalogue-actions"));
  assert.ok(!html.includes("catalogueClearFilters"));
  assert.ok(!app.includes("catalogueClearFilters"));
});

test("field order, labels and placeholders match the Portfolios screenshot", () => {
  for (const id of ["q", "catalogueName"]) {
    assert.match(html, new RegExp(`<input id="${id}" type="search" placeholder="Search — e\\.g\\. Dragonite promo"`));
  }
  // Set | Rarity, then Min | Max, on both pages.
  assert.match(html, /<label>Set[\s\S]*?id="setFilter"><option value="">All sets<\/option>[\s\S]*?<label>Rarity[\s\S]*?id="rarityFilter"><option value="">All rarities<\/option>[\s\S]*?<div class="row2">[\s\S]*?id="minRawLabel">Min market \(USD\)[\s\S]*?id="maxRawLabel">Max market \(USD\)/);
  assert.match(html, /<label>Set[\s\S]*?id="catalogueSet" type="search" placeholder="All sets"[\s\S]*?<label>Rarity[\s\S]*?id="catalogueRarity"><option value="">All rarities<\/option>[\s\S]*?<div class="row2">[\s\S]*?id="catalogueMinRawLabel">Min market \(USD\)[\s\S]*?id="catalogueMaxRawLabel">Max market \(USD\)/);
  // Currency label follows the toggle on both pages.
  assert.match(app, /\$\('minRawLabel'\)\.textContent = `Min market \(\$\{currency\}\)`/);
  assert.match(app, /\$\('catalogueMinRawLabel'\)\.textContent = `Min market \(\$\{currency\}\)`/);
  assert.match(app, /\$\('catalogueMaxRawLabel'\)\.textContent = `Max market \(\$\{currency\}\)`/);
});

test("Explore set suggestions behaviour kept inside the shared field", () => {
  assert.match(html, /id="catalogueSet"[^>]*role="combobox"[^>]*aria-controls="catalogueSetSuggestions"/);
  assert.match(html, /id="catalogueSetSuggestions" role="listbox"/);
  assert.match(app, /\$\('catalogueSet'\)\.addEventListener\('input'/);
});

test("no per-page margin override on the selection strip", () => {
  assert.ok(!css.includes('body[data-page="catalogue"] .selection-bar'));
  assert.match(css, /\.search-shell\{[^}]*margin-bottom:var\(--sticky-stack-gap\)/);
  assert.match(css, /\.selection-bar\{[^}]*margin:0 0 var\(--sticky-stack-gap\)/);
  // Mobile stacking is the shared .filters rule for both pages.
  assert.match(css, /\.filters\{grid-template-columns:1fr\}/);
  assert.match(css, /\.filters \.row2\{grid-template-columns:1fr 1fr\}/);
});
