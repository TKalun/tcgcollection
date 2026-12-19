import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Thomas, 2026-12-19: card Near Mint prices are labelled "Raw", while
// the Market page/index/movers keep their aggregate-market names.
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("card NM price surfaces say Raw", () => {
  assert.match(app, /<small>Raw<\/small>\$\{money\(card\.market_usd\)\}/); // tiles
  assert.match(app, /raw-chip">\$\{rawLabel\} <b>/); // card detail
  assert.match(app, /scan-market-price"><span>Raw<\/span>/); // Scan matches
  assert.match(app, /market-word">Raw <\/span>/); // Insight rows
  assert.match(html, /data-sort-key="raw">Raw /); // sort
  assert.equal((html.match(/Min raw \(USD\)/g) || []).length, 2);
  assert.equal((html.match(/Max raw \(USD\)/g) || []).length, 2);
  assert.match(app, /'Raw USD'/); // CSV export header
  assert.match(html, /Raw<\/strong> is the Near Mint price/); // Info
  assert.equal((html.match(/% of Raw">/g) || []).length, 5); // condition aria
});

test("aggregate Market names are kept", () => {
  assert.match(html, /<span>Market<\/span>/); // nav
  assert.match(app, /<h2>Market Index<\/h2>/);
  assert.match(app, /aria-label=\"Market Movers\"/);
  assert.match(app, /aria-label=\"Market movers\"/);
  assert.match(app, /Market Value <\/span>/); // portfolio comparison total
});

test("card detail names Raw's default finish without duplicating its chip", () => {
  const start = app.indexOf("function detailMarketHtml()");
  const end = app.indexOf("function detailHeavyHtml()", start);
  const source = app.slice(start, end);
  const render = (finishes) => {
    const state = { detail: { data: { card: { market_usd: 4.58, variant: "Holofoil" }, finishes } } };
    const esc = (value) => String(value);
    const money = (value) => `$${Number(value).toFixed(2)} CAD`;
    return Function("state", "esc", "money", `${source}; return detailMarketHtml();`)(state, esc, money);
  };

  const holofoilDefault = render([
    { finish: "", sub_type: "Holofoil", is_default: true, market_usd: 4.58 },
    { finish: "Reverse Holofoil", sub_type: "Reverse Holofoil", is_default: false, market_usd: 9.15 },
  ]);
  assert.match(holofoilDefault, /Raw \(Holofoil\) <b>\$4\.58 CAD<\/b>/);
  assert.match(holofoilDefault, /Reverse Holofoil <b>\$9\.15 CAD<\/b>/);
  assert.equal((holofoilDefault.match(/\$4\.58 CAD/g) || []).length, 1);

  const normalDefault = render([
    { finish: "", sub_type: "Normal", is_default: true, market_usd: 4.58 },
    { finish: "Reverse Holofoil", sub_type: "Reverse Holofoil", is_default: false, market_usd: 9.15 },
  ]);
  assert.match(normalDefault, /Raw \(Normal\) <b>\$4\.58 CAD<\/b>/);

  const singleFinish = render([
    { finish: "", sub_type: "Holofoil", is_default: true, market_usd: 4.58 },
  ]);
  assert.match(singleFinish, /raw-chip">Raw <b>\$4\.58 CAD<\/b>/);
  assert.doesNotMatch(singleFinish, /Raw \(/);
  assert.doesNotMatch(singleFinish, /finish-chip-meta/);
});
