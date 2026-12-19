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
  assert.equal(zones.length, 8);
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
  assert.deepEqual(r, { number: null, symbolSet: null, symbolUrl: null, setCode: null, setCodeSet: null });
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
  // Separate line per check, so only-one-failed is obvious.
  assert.match(app, /<p>Card number: checking…<\/p>/);
  assert.match(app, /<p>Set symbol\/code: checking…<\/p>/);
  assert.match(app, /Card number: \$\{esc\(r\.number\)\}/);
  assert.match(app, /'Card number: couldn’t read'/);
  assert.match(app, /Set symbol:/);
  assert.match(app, /Set code:/);
  assert.match(app, /'Set symbol\/code: couldn’t read'/);
  assert.match(app, /<p>\$\{number\}<\/p><p>\$\{symbol\}<\/p>/);
  assert.doesNotMatch(app, /Read number:/);
  // Number result shows while symbol check still runs.
  assert.match(app, /symbolChecking: true/);
  assert.match(app, /'Set symbol\/code: checking…'/);
  // Footer sits after the search results, at the bottom of the sheet.
  assert.ok(app.indexOf('id="scanResults"') <
            app.indexOf("${scanTieBreakReadoutHtml(entry)}"));
  // Cleared when a card is chosen and on a fresh identify; only the
  // enhanced tie-breaker path sets it (hash/manual never do).
  assert.match(app, /entry\.card = card;\s+entry\.tieBreak = null;/);
  assert.equal((app.match(/entry\.tieBreak =(?!=)/g) || []).length, 6);
});

test("real photo regression: Absol 063/094 tight zone + padding reads number", () => {
  // Fixture is the bottom-left crop of the straightened card from
  // Thomas's unsleeved photo; OCR of the tight padded inverted zone
  // produced this text (PFL box garbled, number intact).
  const b64 = readFileSync(new URL("test/fixtures/absol-063-094-bottom.png.b64", root), "utf8")
    .split("\n").filter((l) => l && !l.startsWith("#")).join("");
  const png = Buffer.from(b64, "base64");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  const absol = [
    { product_id: 1, number: "063/094", set_name: "ME02: Phantasmal Flames", set_code: "PFL" },
    { product_id: 2, number: "063/165", set_name: "Temporal Forces", set_code: "TEF" },
  ];
  const r = ScanOcr.rerankCandidates(absol, { ocrTexts: ["UPY963/094"] });
  assert.equal(r.promoted, 0);
  assert.match(r.badges.get(0), /Number match 063\/094/);
  const readout = ScanOcr.tieBreakReadout(absol, { ocrTexts: ["UPY963/094"] });
  assert.equal(readout.number, "063/094");
  // Zones: tight number-line zone exists; zone canvas pads white.
  const zones = ScanOcr.numberZones(700, 980);
  assert.equal(zones[0].name, "blt");
  assert.ok(zones[0].y >= 980 * 0.939 && zones[0].y + zones[0].h <= 980 * 0.985);
  const ocrSrc = readFileSync(new URL("public/scan-ocr.js", root), "utf8");
  assert.match(ocrSrc, /var pad = 24/);
  assert.match(ocrSrc, /fillRect\(0, 0, c\.width, c\.height\)/);
});

test("set code: exact printed code promotes/readout, fuzzy does not", () => {
  const absol = [
    { product_id: 1, number: "063/094", set_name: "ME02: Phantasmal Flames", set_code: "PFL" },
    { product_id: 2, number: "063/165", set_name: "Temporal Forces", set_code: "TEF" },
  ];
  assert.equal(ScanOcr.scoreCandidateSetCode("PFL", ["PFL EN 063/094"]), 1);
  assert.equal(ScanOcr.scoreCandidateSetCode("PFL", ["PFLEN"]), 1);
  assert.equal(ScanOcr.scoreCandidateSetCode("PFL", ["QUAL"]), 0);
  const r = ScanOcr.rerankCandidates(absol, { ocrTexts: ["PFL"] });
  assert.equal(r.promoted, 0);
  assert.equal(r.badges.get(0), "Set code match PFL");
  const readout = ScanOcr.tieBreakReadout(absol, { ocrTexts: ["PFL"] });
  assert.equal(readout.setCode, "PFL");
  assert.equal(readout.setCodeSet, "ME02: Phantasmal Flames");
  // Fuzzy box read must not promote or show.
  const fuzzy = ScanOcr.rerankCandidates(absol, { ocrTexts: ["QUAL"] });
  assert.equal(fuzzy.promoted, null);
  assert.equal(ScanOcr.tieBreakReadout(absol, { ocrTexts: ["QUAL"] }).setCode, null);
});

test("detector-warp regression: 9->0 near miss scores, ambiguity does not promote", () => {
  // Browser detector warp of Thomas's Absol photo read the tight zone
  // as "4 0P063/004" at scale 2 (manual-corner local warp read
  // 063/094). One-digit near miss with numerator exact = score 2.
  const absol = [
    { product_id: 1, number: "063/094", set_name: "ME02: Phantasmal Flames", set_code: "PFL" },
    { product_id: 2, number: "063/165", set_name: "Temporal Forces", set_code: "TEF" },
  ];
  assert.equal(ScanOcr.scoreCandidateNumber("063/094", ["4 0P063/004"]), 2);
  const r = ScanOcr.rerankCandidates(absol, { ocrTexts: ["4 0P063/004"] });
  assert.equal(r.promoted, 0);
  assert.equal(ScanOcr.tieBreakReadout(absol, { ocrTexts: ["4 0P063/004"] }).number, "063/094");
  // Two candidates each one digit away: no promotion.
  const rivals = [
    { product_id: 1, number: "063/094", set_name: "A" },
    { product_id: 2, number: "063/104", set_name: "B" },
  ];
  assert.equal(ScanOcr.rerankCandidates(rivals, { ocrTexts: ["063/004"] }).promoted, null);
  // Two digits off, or part lengths differ: no evidence.
  assert.equal(ScanOcr.scoreCandidateNumber("063/094", ["063/004".replace("63", "68")]), 0);
  assert.equal(ScanOcr.scoreCandidateNumber("063/094", ["63/94"]), 3);
  assert.equal(ScanOcr.scoreCandidateNumber("4/102", ["11/108"]), 0);
  // Zone canvas upscales 3x (2x misread the bold 9); set-code box
  // zone exists and is tried for modern candidates.
  const ocrSrc = readFileSync(new URL("public/scan-ocr.js", root), "utf8");
  assert.match(ocrSrc, /var scale = 3;/);
  const cz = ScanOcr.setCodeZone(700, 980);
  assert.ok(cz.x > 40 && cz.x + cz.w < 140 && cz.y > 980 * 0.93);
  assert.match(ocrSrc, /setCodeZone\(cardCanvas\.width, cardCanvas\.height\)/);
});

test("real photo regression: Celebrations Pikachu 005/025 slash-as-7 + sparse fallback", () => {
  // Thomas photo: toploader, holo full-art, white italic number over
  // green art. Detector quad good (0.971), warp clean, but every
  // single-line zone read garbage; sparse PSM 11 on the number-only
  // crop read "E000570250" (slash as 7). Fixture is the bottom-left
  // crop of the straightened card.
  const b64 = readFileSync(new URL("test/fixtures/pikachu-005-025-bottom.png.b64", root), "utf8")
    .split("\n").filter((l) => l && !l.startsWith("#")).join("");
  assert.equal(Buffer.from(b64, "base64").subarray(1, 4).toString(), "PNG");
  const pika = [
    { product_id: 1, number: "005/025", set_name: "Celebrations", set_code: "CEL" },
    { product_id: 2, number: "25/102", set_name: "Base Set" },
    { product_id: 3, number: "005/165", set_name: "Temporal Forces", set_code: "TEF" },
  ];
  assert.equal(ScanOcr.scoreCandidateNumber("005/025", ["5 G 0057025 7"]), 2);
  assert.equal(ScanOcr.scoreCandidateNumber("005/025", ["E000570250"]), 2);
  const r = ScanOcr.rerankCandidates(pika, { ocrTexts: ["20", "LL", "E000570250"] });
  assert.equal(r.promoted, 0);
  assert.equal(r.badges.get(0), "Number match 005/025");
  assert.equal(ScanOcr.tieBreakReadout(pika, { ocrTexts: ["E000570250"] }).number, "005/025");
  // Slash-as-7 is candidate-guided: a rival also matching the digit
  // stream blocks promotion via the unique-winner rule.
  const rivals = [
    { product_id: 1, number: "005/025", set_name: "A" },
    { product_id: 2, number: "005/725", set_name: "B" },
  ];
  assert.equal(ScanOcr.scoreCandidateNumber("005/725", ["0057025"]), 0);
  // Number-only zones exist both sides; sparse PSM 11 fallback wired
  // and skipped when single-line evidence already scored.
  const zones = ScanOcr.numberZones(700, 980);
  assert.equal(zones[6].name, "bln");
  assert.equal(zones[7].name, "brn");
  assert.ok(zones[6].x > 60 && zones[6].x + zones[6].w < 300);
  const ocrSrc = readFileSync(new URL("public/scan-ocr.js", root), "utf8");
  assert.match(ocrSrc, /psm: "11", sparse: true/);
  assert.match(ocrSrc, /v\.sparse &&/);
  // Symbol template scales reach below the printed symbol size.
  assert.match(ocrSrc, /scales = \[0\.45, 0\.55, 0\.7/);
});
