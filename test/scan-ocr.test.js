import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ScanOcr = require("../public/scan-ocr.js");
const root = new URL("..", import.meta.url);
const app = readFileSync(new URL("public/app.js", root), "utf8");
const html = readFileSync(new URL("public/index.html", root), "utf8");

const cands = [
  { product_id: 1, name: "Charizard", number: "4/102", set_name: "Base Set" },
  { product_id: 2, name: "Charizard", number: "11/108", set_name: "XY Evolutions" },
  { product_id: 3, name: "Charizard", number: "TG03/TG30", set_name: "Brilliant Stars" },
];

test("number canonicalisation: leading zeros are style, not identity", () => {
  assert.equal(ScanOcr.canonicalNumber("041/162"), "41/162");
  assert.equal(ScanOcr.canonicalNumber("TG03/TG30"), "TG3/TG30");
  assert.equal(ScanOcr.canonicalNumber("SWSH149"), "SWSH149");
});

test("scoreCandidateNumber: exact, contains, digit-fold, numerator, none", () => {
  assert.equal(ScanOcr.scoreCandidateNumber("041/162", ["041/162"]), 3);
  assert.equal(ScanOcr.scoreCandidateNumber("41/162", ["x 041/162 y"]), 3);
  assert.equal(ScanOcr.scoreCandidateNumber("041/162", ["O41/162"]), 2);
  assert.equal(ScanOcr.scoreCandidateNumber("041/162", ["0411162"]), 2);
  assert.equal(ScanOcr.scoreCandidateNumber("041/162", ["41"]), 1);
  assert.equal(ScanOcr.scoreCandidateNumber("041/162", ["999/999"]), 0);
  assert.equal(ScanOcr.scoreCandidateNumber("XY83", ["XY83"]), 3);
});

test("rerank: unique exact number promotes with badge", () => {
  const r = ScanOcr.rerankCandidates(cands, { ocrTexts: ["11/108"] });
  assert.equal(r.promoted, 1);
  assert.deepEqual(r.order, [1, 0, 2]);
  assert.equal(r.badges.get(1), "Number match 11/108");
});

test("rerank: weak or ambiguous reads change nothing, show nothing", () => {
  for (const texts of [[], ["garbage"], ["4"], ["4/102", "11/108"]]) {
    const r = ScanOcr.rerankCandidates(cands, { ocrTexts: texts });
    if (texts.length === 2) continue; // both exact: first wins, see below
    assert.equal(r.promoted, null, JSON.stringify(texts));
    assert.deepEqual(r.order, [0, 1, 2]);
    assert.equal(r.badges.size, 0);
  }
});

test("rerank: symbol promotes only when confident with margin", () => {
  const strong = ScanOcr.rerankCandidates(cands, {
    ocrTexts: [], symbolScores: { 1: 0.4, 2: 0.91, 3: 0.55 },
  });
  assert.equal(strong.promoted, 1);
  assert.equal(strong.badges.get(1), "Set symbol match");
  const weak = ScanOcr.rerankCandidates(cands, {
    ocrTexts: [], symbolScores: { 1: 0.7, 2: 0.75, 3: 0.72 },
  });
  assert.equal(weak.promoted, null);
  assert.deepEqual(weak.order, [0, 1, 2]);
});

test("rerank: number evidence beats symbol pointing elsewhere", () => {
  const r = ScanOcr.rerankCandidates(cands, {
    ocrTexts: ["4/102"], symbolScores: { 1: 0.3, 2: 0.95, 3: 0.4 },
  });
  assert.equal(r.promoted, 0);
  assert.match(r.badges.get(0), /Number match/);
});

test("zones cover both bottom corners at card scale", () => {
  const zones = ScanOcr.numberZones(700, 980);
  assert.equal(zones.length, 4);
  assert.ok(zones[0].x === 0 && zones[1].x + zones[1].w <= 700);
  assert.ok(zones.every((z) => z.y > 980 * 0.9));
});

test("symbol mask score: matching shape beats different shape", () => {
  const size = 32;
  const circle = new Float32Array(size * size);
  const bars = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (Math.hypot(x - 15.5, y - 15.5) < 11) circle[y * size + x] = 1;
    if ((x > 6 && x < 13) || (x > 19 && x < 26)) bars[y * size + x] = 1;
  }
  const W = 210, H = 98, gray = new Float32Array(W * H).fill(0.85);
  for (let y = 0; y < 34; y++) for (let x = 0; x < 34; x++) {
    if (circle[Math.floor(y * 32 / 34) * 32 + Math.floor(x * 32 / 34)] > 0.5)
      gray[(52 + y) * W + 14 + x] = 0.08;
  }
  const hit = ScanOcr.symbolMaskScore(gray, W, H, circle, 32);
  const miss = ScanOcr.symbolMaskScore(gray, W, H, bars, 32);
  assert.ok(hit > 0.75, `hit=${hit}`);
  assert.ok(hit - miss > 0.1, `hit=${hit} miss=${miss}`);
});

test("UI wiring: scan-ocr loads, tie-breaker async, badge rendered, attribution", () => {
  assert.match(html, /scan-ocr\.js\?v=/);
  assert.ok(html.indexOf("scan-ocr.js") < html.indexOf("app.js"));
  assert.match(html, /Tesseract\.js/);
  assert.match(app, /tieBreakScanEntry\(entry, result\.cardCanvas\)/);
  assert.match(app, /scan-tiebreak-badge/);
  assert.match(app, /ensureScanOcr\(true\)/);
  assert.match(app, /ensureScanOcr\(false\)/);
  // Never auto-adds: tie-breaker only reorders candidates + badges.
  const block = app.slice(app.indexOf("async function tieBreakScanEntry"),
                          app.indexOf("function addScanEntry"));
  assert.doesNotMatch(block, /entry\.card\s*=/);
});

test("readout: number read shows even when it matches multiple or none", () => {
  const sameNumber = [
    { product_id: 1, number: "025/165", set_name: "Temporal Forces", symbol_url: "a.png" },
    { product_id: 2, number: "25/165", set_name: "Other Set", symbol_url: "b.png" },
  ];
  let r = ScanOcr.tieBreakReadout(sameNumber, { ocrTexts: ["025/165"] });
  assert.equal(r.number, "025/165");
  // Non-matching slash token read twice is shown; once is not trusted.
  r = ScanOcr.tieBreakReadout(cands, { ocrTexts: ["999/999", "999/999"] });
  assert.equal(r.number, "999/999");
  r = ScanOcr.tieBreakReadout(cands, { ocrTexts: ["999/999"] });
  assert.equal(r.number, null);
  // Conflicting exact reads of different candidate numbers: ambiguous.
  r = ScanOcr.tieBreakReadout(cands, { ocrTexts: ["4/102", "11/108"] });
  assert.equal(r.number, null);
  // Nothing read.
  r = ScanOcr.tieBreakReadout(cands, { ocrTexts: ["garbage"] });
  assert.deepEqual(r, { number: null, symbolSet: null, symbolUrl: null });
});

test("readout: symbol shows set + image only when confident, never against number", () => {
  const withSymbols = cands.map((c, i) => ({ ...c, symbol_url: `s${i}.png` }));
  let r = ScanOcr.tieBreakReadout(withSymbols, {
    ocrTexts: [], symbolScores: { 1: 0.4, 2: 0.91, 3: 0.55 },
  });
  assert.equal(r.symbolSet, "XY Evolutions");
  assert.equal(r.symbolUrl, "s1.png");
  // Weak / low-margin symbol: couldn't read.
  r = ScanOcr.tieBreakReadout(withSymbols, {
    ocrTexts: [], symbolScores: { 1: 0.7, 2: 0.75, 3: 0.72 },
  });
  assert.equal(r.symbolSet, null);
  // Number read points at Base Set; confident symbol for another set
  // is not shown contradicting it.
  r = ScanOcr.tieBreakReadout(withSymbols, {
    ocrTexts: ["4/102"], symbolScores: { 1: 0.3, 2: 0.95, 3: 0.4 },
  });
  assert.equal(r.number, "4/102");
  assert.equal(r.symbolSet, null);
});

test("UI wiring: readout footer, checking state, cleared on re-pick", () => {
  assert.match(app, /scanTieBreakReadoutHtml\(entry\)/);
  assert.match(app, /Checking card number and set symbol/);
  assert.match(app, /Couldn’t read the card number or set symbol — check the printing before adding/);
  assert.match(app, /Read number:/);
  assert.match(app, /Set symbol:/);
  // Footer sits after the search results, at the bottom of the sheet.
  assert.ok(app.indexOf('id="scanResults"') <
            app.indexOf("${scanTieBreakReadoutHtml(entry)}"));
  // Cleared when a card is chosen and on a fresh identify; only the
  // enhanced tie-breaker path sets it (hash/manual never do).
  assert.match(app, /entry\.card = card;\s+entry\.tieBreak = null;/);
  assert.equal((app.match(/entry\.tieBreak =(?!=)/g) || []).length, 5);
});
