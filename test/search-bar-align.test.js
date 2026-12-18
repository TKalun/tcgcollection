import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Regression: search bar positions differed between Portfolios and
// Explore (Thomas, 2026-12-17). Explore's bar sat inside a .panel
// (border + 16px padding), insetting it ~17px per side vs the
// full-content-width Portfolios bar, with margin overrides on the
// shell and the current-portfolio strip. Both pages now share one
// spec: same .search-shell, same strip margins, no panel chrome.
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

test("both search shells use the identical shared class", () => {
  assert.match(html, /<section class="search-shell" id="listsSearchShell" /);
  assert.match(html, /<div class="search-shell" id="catalogueSearchShell">/);
  assert.ok(!html.includes("search-shell--catalogue"));
  assert.ok(!css.includes(".search-shell--catalogue"));
});

test("Explore container has no panel inset", () => {
  assert.match(css, /\.panel\.add-card\{background:transparent; border:0; border-radius:0;\s*padding:0; margin:0\}/);
});

test("no per-page margin override on the selection strip", () => {
  assert.ok(!css.includes('body[data-page="catalogue"] .selection-bar'));
  // Shared stack: shell margin-bottom gap, strip margin 0 0 gap.
  assert.match(css, /\.search-shell\{[^}]*margin-bottom:var\(--sticky-stack-gap\)/);
  assert.match(css, /\.selection-bar\{[^}]*margin:0 0 var\(--sticky-stack-gap\)/);
});
