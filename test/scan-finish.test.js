import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("..", import.meta.url);
const app = readFileSync(new URL("public/app.js", root), "utf8");
const html = readFileSync(new URL("public/index.html", root), "utf8");
const css = readFileSync(new URL("public/styles.css", root), "utf8");

// Pull the pure scan-finish helpers out of app.js and run them for real.
function extract(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} exists`);
  let depth = 0;
  for (let i = app.indexOf("{", start); i < app.length; i++) {
    if (app[i] === "{") depth++;
    else if (app[i] === "}" && --depth === 0) return app.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
const helpers = new Function(`
  const CONDITIONS = ['NM', 'LP', 'MP', 'HP', 'DMG'];
  const CONDITION_FACTOR = { NM: 1, LP: 0.85, MP: 0.75, HP: 0.6, DMG: 0.4 };
  ${extract("num")}
  ${extract("finishPrice")}
  const esc = (v) => String(v ?? '');
  const money = (v) => '$' + Number(v).toFixed(2) + ' <span class="cur-code">CAD</span>';
  ${extract("scanFinishOptions")}
  ${extract("scanFinishHintHtml")}
  ${extract("chooseScanCard")}
  ${extract("scanEntryValue")}
  ${extract("scanAdditions")}
  return { scanFinishOptions, scanFinishHintHtml, chooseScanCard, scanEntryValue, scanAdditions };
`)();

const surskit = {
  product_id: 11, name: "Surskit", market_usd: 0.16,
  finishes: [
    { finish: "", sub_type: "Normal", market_usd: 0.16, is_default: true },
    { finish: "Reverse Holofoil", sub_type: "Reverse Holofoil", market_usd: 0.33, is_default: false },
  ],
};
const single = {
  product_id: 12, name: "Absol", market_usd: 1.2,
  finishes: [{ finish: "", sub_type: "Normal", market_usd: 1.2, is_default: true }],
};

test("scan finish: row only for multi-finish chosen card", () => {
  assert.equal(helpers.scanFinishOptions(surskit).length, 2);
  assert.deepEqual(helpers.scanFinishOptions(single), []);
  assert.deepEqual(helpers.scanFinishOptions(null), []);
  assert.match(html, /id="scanFinishWrap" hidden/);
  assert.match(app, /\$\('scanFinishWrap'\)\.hidden = !finishOptions\.length/);
  // Finish row sits under the condition selector in the sheet.
  assert.ok(html.indexOf('id="scanConditionWrap"') < html.indexOf('id="scanFinishWrap"'));
  assert.ok(html.indexOf('id="scanFinishWrap"') < html.indexOf('id="scanEntryPhoto"'));
});

test("scan finish: chips carry label + Raw price, default pre-selected", () => {
  assert.match(app, /data-action="scan-finish" data-finish="\$\{esc\(finish\)\}"/);
  assert.match(app, /aria-checked="\$\{finish === \(entry\.finish \|\| ''\)\}"/);
  assert.match(app, /\$\{esc\(label\)\} · \$\{money\(f\.market_usd\)\}/);
  assert.match(app, /finish: '', candidates: null/); // per-scan, default first
  assert.match(css, /\.scan-finish-chooser button\[aria-checked="true"\]\{background:var\(--accent\)/);
});

test("scan finish: value = finish Raw x condition factor", () => {
  const entry = { card: surskit, condition: "NM", finish: "" };
  assert.equal(helpers.scanEntryValue(entry), 0.16);
  entry.finish = "Reverse Holofoil";
  assert.equal(helpers.scanEntryValue(entry), 0.33);
  entry.condition = "LP";
  assert.ok(Math.abs(helpers.scanEntryValue(entry) - 0.33 * 0.85) < 1e-9);
  assert.equal(helpers.scanEntryValue({ card: null, condition: "NM", finish: "" }), null);
  // Album Total and Add-all dialog sum scanEntryValue, so they follow.
  assert.match(app, /const total = state\.scan\.reduce\(\(s, e\) => s \+ \(scanEntryValue\(e\) \|\| 0\), 0\)/);
});

test("scan finish: re-pick different card resets, same card keeps", () => {
  const entry = { card: surskit, condition: "NM", finish: "Reverse Holofoil", tieBreak: {} };
  helpers.chooseScanCard(entry, surskit);
  assert.equal(entry.finish, "Reverse Holofoil");
  helpers.chooseScanCard(entry, single);
  assert.equal(entry.finish, "");
  assert.equal(entry.card, single);
  assert.equal(entry.tieBreak, null);
  const fresh = { card: null, condition: "NM", finish: "", tieBreak: null };
  helpers.chooseScanCard(fresh, surskit);
  assert.equal(fresh.finish, "");
});

test("scan finish: Add-all groups duplicates by product + finish", () => {
  const scan = [
    { card: surskit, condition: "NM", finish: "Reverse Holofoil" },
    { card: surskit, condition: "LP", finish: "Reverse Holofoil" },
    { card: surskit, condition: "NM", finish: "" },
    { card: single, condition: "NM", finish: "" },
  ];
  assert.deepEqual(helpers.scanAdditions(scan), [
    { productId: 11, finish: "Reverse Holofoil",
      counts: { NM: 1, LP: 1, MP: 0, HP: 0, DMG: 0 } },
    { productId: 11, finish: "",
      counts: { NM: 1, LP: 0, MP: 0, HP: 0, DMG: 0 } },
    { productId: 12, finish: "",
      counts: { NM: 1, LP: 0, MP: 0, HP: 0, DMG: 0 } },
  ]);
  // Payload carries the finish; merge reads that finish's holdings only.
  assert.match(app, /\{ portfolioId, productId, setConditionQty: map, finish \}/);
  assert.match(app, /holdingsMap\(existingCard, finish\)/);
  assert.doesNotMatch(app, /no scan finish selector yet/);
});

test("scan finish: album chip + chosen match price follow finish", () => {
  assert.match(app, /class="scan-album-finish/);
  assert.match(app, /scanFinishShortLabel\(e\.finish\)/);
  assert.match(css, /\.scan-album-finish\{position:absolute/);
  assert.match(app, /const shownRaw = chosen \? finishPrice\(c, entry\.finish \|\| ''\) : c\.market_usd/);
  assert.match(app, /case 'scan-finish':/);
});

test("scan finish: hint chip on match row before choosing", () => {
  // Exactly two finishes: names the other finish with its Raw price.
  assert.equal(helpers.scanFinishHintHtml(surskit),
    '<span class="scan-finish-hint">+ Reverse Holofoil $0.33 <span class="cur-code">CAD</span></span>');
  // Chosen non-default finish: hint names the remaining finish instead.
  assert.match(helpers.scanFinishHintHtml(surskit, "Reverse Holofoil"), /\+ Normal \$0\.16/);
  // Three or more: count only. Single finish: no hint.
  const three = { ...surskit, finishes: [...surskit.finishes,
    { finish: "Holofoil", sub_type: "Holofoil", market_usd: 0.5, is_default: false }] };
  assert.equal(helpers.scanFinishHintHtml(three),
    '<span class="scan-finish-hint">3 finishes</span>');
  assert.equal(helpers.scanFinishHintHtml(single), "");
  assert.equal(helpers.scanFinishHintHtml(null), "");
  // Rendered under the price inside the whole-row choose button, as a
  // span (not a nested button), in candidate and search rows alike.
  assert.match(app, /scan-market-price[\s\S]*?\$\{scanFinishHintHtml\(c, chosen \? \(entry\.finish \|\| ''\) : ''\)\}<\/span>/);
  assert.doesNotMatch(app, /<button[^>]*scan-finish-hint/);
  assert.match(css, /\.scan-finish-hint\{display:inline-block; margin-top:7px; padding:3px 10px;/);
  assert.match(css, /\.scan-finish-hint\{[^}]*border:1px solid var\(--accent-border\); border-radius:999px;/);
});
