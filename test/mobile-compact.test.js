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

test("compact: scan match row, sheet header, download block", () => {
  assert.doesNotMatch(app, /scan-confidence-line/); // confidence once, on best row
  assert.match(app, /`Scan \$\{idx \+ 1\}`/);
  assert.match(html, />Condition<\/span>/);
  assert.doesNotMatch(html, /Your photo<\/figcaption>/);
  assert.doesNotMatch(app, /Scanner ready —/);
  assert.match(app, /panel\.hidden = ready/);
  assert.doesNotMatch(app, /data-action="scan-search"/); // Enter submits
  assert.match(html, /None right\? Search above or in/);
  assert.match(css, /\.scan-match\{grid-template-columns:56px minmax\(0,1fr\) auto;/);
  assert.match(app, /Fill the yellow corners\$\{res\} · tap to focus · wait for Sharp/);
  assert.match(html, />Reset<\/button>/);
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
  assert.match(app, /Duplicates stack\. Album clears after adding\./);
  // "nothing is written" only at the preview decision point
  assert.equal((app.match(/nothing has been written yet/g) || []).length, 1);
  assert.doesNotMatch(app, /Nothing is written until you check a preview/);
  assert.doesNotMatch(app, /Choose portfolios to import<\/legend>/);
  assert.doesNotMatch(html, /Your private card collection tracker/);
});

test("compact: settled decisions kept", () => {
  assert.match(app, /Card number: checking/); // readout footer
  assert.match(html, /Prices updated/);
  assert.match(app, /Also: \$\{esc\(label\)\}/); // finish hint wording
  assert.match(app, /\$\{chosen \? '' : scanFinishHintHtml\(c\)\}/); // chosen: no hint
  assert.match(html, /Also: Reverse Holofoil/); // Info matches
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
