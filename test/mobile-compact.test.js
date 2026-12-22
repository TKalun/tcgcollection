"use strict";
/* Mobile compactness pass (Thomas, 2026-12-19): every proposal in
   MOBILE_COMPACT_AUDIT.md applied, settled decisions kept. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/styles.css"), "utf8");

test("compact: no web Scan UI", () => {
  assert.doesNotMatch(html, /id="scanPage"|data-page-link="scan"/);
});

test("compact: tiles, explore, portfolios", () => {
  assert.match(css, /\.card-price small\{display:inline;/);
  assert.doesNotMatch(app, /card\.variant \|\| '', card\.rarity/); // rarity off tiles
  assert.doesNotMatch(app, /vs previous day/);
  assert.match(app, /\$\{shown\.length\}<\/strong>\/\$\{state\.cards\.length\} · Total/);
  assert.doesNotMatch(app, /<h2>Sets<\/h2><span>/);
  assert.doesNotMatch(app, /Progress and Set Value count the current portfolio/);
  assert.doesNotMatch(app, /quantities are in/);
  assert.match(css, /\.catalogue-set-head-logo\{flex:0 0 96px;/);
  assert.match(html, />Export CSV<\/button>/);
});

test("compact: insight, market, detail, drawer, dialogs, import", () => {
  assert.doesNotMatch(app, /<h2>Market Movers<\/h2>/);
  assert.doesNotMatch(app, /Biggest Increases/);
  assert.doesNotMatch(app, /Cards priced \$5\+<\/span>/);
  assert.match(app, /Singles \$5\+/);
  assert.match(css, /\.detail-img\{width:min\(240px,72vw\)\}/);
  assert.doesNotMatch(html, /drawerNote/);
  assert.doesNotMatch(html, /Insight combines every portfolio/);
  assert.doesNotMatch(app, /padlock locks the portfolio so its delete/);
  // "nothing is written" only at the preview decision point
  assert.equal((app.match(/nothing has been written yet/g) || []).length, 1);
  assert.doesNotMatch(app, /Nothing is written until you check a preview/);
  assert.doesNotMatch(app, /Choose portfolios to import<\/legend>/);
  assert.doesNotMatch(html, /Your private card collection tracker/);
});

test("compact: settled decisions kept", () => {
  assert.match(html, /Prices updated/);
  assert.match(html, /Android app/);
});

test("compact regression: Top holdings row grid not shifted by movers thumb rule", () => {
  // .change-thumb is display:contents so rank+thumb are separate grid
  // columns in Top holdings; only movers (.change-card) may un-dissolve
  // it into the rank-badge box. A bare mobile .change-thumb rule put
  // the name column into the 38px thumbnail track (Thomas screenshot).
  assert.match(css, /\.change-thumb\{display:contents\}/);
  assert.match(css, /\.change-card \.change-thumb\{display:block; position:relative; width:40px\}/);
  assert.doesNotMatch(css, /(^|\n)\s*\.change-thumb\{display:block/);
  assert.match(css, /\.top-card\{grid-template-columns:24px 38px minmax\(0,1fr\) auto;/);
  assert.match(css, /\.change-main\{min-width:0\}/);
  assert.match(css, /\.top-card \.top-market\{display:flex;/); // Raw label + amount inline
  assert.doesNotMatch(css, /\.top-card strong\{[^}]*overflow-wrap:anywhere/);
});


test("mobile page nav: five weighted columns, lighter icons and labels", () => {
  const mobile = css.slice(css.indexOf("@media (max-width:640px)"));
  assert.match(mobile, /\.page-nav\{gap:2px; padding:4px; grid-template-columns:1\.35fr 1fr \.95fr \.95fr \.62fr\}/);
  assert.doesNotMatch(mobile, /grid-template-columns:1\.35fr 1fr \.62fr \.95fr \.95fr \.62fr/);
  assert.match(mobile, /\.page-nav a\{[^}]*font-weight:600;/);
  assert.match(mobile, /\.page-nav-icon :is\(path,rect,circle\)\{stroke-width:1\}/);
  assert.match(mobile, /\.page-nav-icon path\[stroke-width="2\.8"\]\{stroke-width:1.4\}/);
  // Desktop keeps its larger, bolder treatment.
  assert.match(css, /\.page-nav a\{[^}]*font-size:15px; font-weight:700;/);
  assert.match(css, /\.page-nav-icon\{width:22px; height:22px;/);
});

test("mobile brand: logo shifted to left edge on drawer pages only", () => {
  const mobile = css.slice(css.indexOf("@media (max-width:640px)"));
  assert.match(mobile, /body\[data-page="lists"\] \.brand,\s*\n\s*body\[data-page="catalogue"\] \.brand\{transform:translateX\(-24px\)\}/);
  // Drawer inset for page content unchanged.
  assert.match(mobile, /padding-left:calc\(36px \+ env\(safe-area-inset-left,0px\)\)/);
});
