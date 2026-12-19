import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("..", import.meta.url);
const app = readFileSync(new URL("public/app.js", root), "utf8");
const css = readFileSync(new URL("public/styles.css", root), "utf8");
const scanMatch = readFileSync(new URL("public/scan-match.js", root), "utf8");

test("scan match: no check set/number/finish wording in scan flow", () => {
  assert.doesNotMatch(app, /check set, number and finish/i);
  assert.doesNotMatch(scanMatch, /check set and number/i);
  assert.match(app, /label: 'Strong enhanced match'/);
  assert.match(app, /label: 'Possible enhanced match'/);
  assert.match(scanMatch, /label: "Likely match"/);
  assert.doesNotMatch(app, /Identified as/);
});

test("scan match: whole row is the single choose button", () => {
  // Row itself carries the action; Use this is a visual span inside it,
  // so a tap anywhere (thumb, name, price, Use this) triggers once.
  assert.match(app, /<button type="button" class="scan-match \$\{chosen \? 'chosen' : ''\}/);
  assert.match(app, /data-action="scan-use" data-id="\$\{c\.product_id\}" aria-pressed="\$\{chosen\}"/);
  assert.match(app, /<span class="scan-use-btn" aria-hidden="true">\$\{chosen \? '✓ Chosen' : 'Use this'\}<\/span>/);
  assert.doesNotMatch(app, /<button type="button" class="scan-use-btn"/);
  // Native button = keyboard Enter/Space; chosen state clear in CSS.
  assert.match(css, /\.scan-match\.chosen\{border-color:var\(--green\)/);
  assert.match(css, /\.scan-match\.chosen \.scan-use-btn\{color:var\(--green\)/);
});

test("scan match: sheet note line removed entirely", () => {
  assert.doesNotMatch(app, /Check the match against your card/);
  assert.doesNotMatch(app, /Scanner matches are suggestions: tap a match to confirm/);
  assert.doesNotMatch(app, /Nothing is added until you confirm every scan/);
  assert.doesNotMatch(app, /class="scan-note"/);
  assert.doesNotMatch(css, /\.scan-note\{/);
  // Finish selector row and readout footer stay.
  assert.match(app, /scanFinishChooser/);
  assert.match(app, /scanTieBreakReadoutHtml\(entry\)/);
});
