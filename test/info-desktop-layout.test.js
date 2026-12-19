"use strict";
/* Desktop Info layout (Thomas screenshot, 2026-12-19): panels were a
   92ch column hugging the left of the 1240px wrap, empty right side.
   Desktop gets two panel columns; narrower widths center the column. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const css = fs.readFileSync(path.join(__dirname, "../public/styles.css"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");

test("info desktop: two columns, centered below, hidden still wins", () => {
  assert.match(css, /\.info-notes\{max-width:92ch; margin-inline:auto\}/);
  assert.match(css, /@media \(min-width:981px\)\{\s*#infoPage\{display:grid; grid-template-columns:repeat\(2,minmax\(0,1fr\)\); gap:16px; align-items:start\}\s*#infoPage \.info-notes\{max-width:none; margin:0\}\s*\}/);
  assert.match(css, /\.page\[hidden\]\{display:none!important\}/);
  assert.equal((html.match(/class="panel info-notes"/g) || []).length, 4);
});
