import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Thomas, 2026-12-19: card Near Mint prices are labelled "Raw", while
// the Market page/index/movers keep their aggregate-market names.
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("card NM price surfaces say Raw", () => {
  assert.match(app, /<small>Raw<\/small>\$\{money\(card\.market_usd\)\}/); // tiles
  assert.match(app, /raw-chip">Raw <b>/); // card detail
  assert.match(app, /scan-market-price"><span>Raw<\/span>/); // Scan matches
  assert.match(app, /market-word">Raw <\/span>/); // Insight rows
  assert.match(html, /data-sort-key="raw">Raw /); // sort
  assert.equal((html.match(/Min raw \(USD\)/g) || []).length, 2);
  assert.equal((html.match(/Max raw \(USD\)/g) || []).length, 2);
  assert.match(app, /'Raw USD'/); // CSV export header
  assert.match(html, /Raw prices are Near Mint/); // Info
  assert.equal((html.match(/% of Raw">/g) || []).length, 5); // condition aria
});

test("aggregate Market names are kept", () => {
  assert.match(html, /<span>Market<\/span>/); // nav
  assert.match(app, /<h2>Market Index<\/h2>/);
  assert.match(app, /<h2>Market Movers<\/h2>/);
  assert.match(app, /<h2>Market movers<\/h2>/);
  assert.match(app, /Market Value - /); // portfolio comparison total
});
