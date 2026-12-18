import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Regression: slice-union import "bounced back to portfolio selections"
// silently (2026-12-16). The rows endpoint 500'd (D1 100-bind cap) and
// the catch wrote the error to #importError at the BOTTOM of a
// 12-portfolio picker, below the fold. Failures must render a named
// error banner at the top of the picker; cancel must say so too.
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("picker renders pickerError banner at top", () => {
  const picker = app.slice(app.indexOf("function showcasePickerHtml"),
    app.indexOf("function showcaseIncompleteHtml"));
  assert.match(picker, /imp\.pickerError/);
  assert.ok(picker.indexOf("pickerError") < picker.indexOf("Public portfolios"),
    "error banner must precede the portfolio list");
});

test("slice failure sets pickerError instead of bottom err()", () => {
  assert.match(app, /imp\.pickerError = sliceError\.message;/);
  assert.doesNotMatch(app, /err\(sliceError\.message\)/);
});

test("cancelled slicing shows a named message, not silent bounce", () => {
  assert.match(app, /imp\.pickerError = 'Reading stopped/);
});
