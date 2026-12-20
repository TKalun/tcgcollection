import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const root = new URL("..", import.meta.url);
const app = readFileSync(new URL("public/app.js", root), "utf8");
const html = readFileSync(new URL("public/index.html", root), "utf8");
const css = readFileSync(new URL("public/styles.css", root), "utf8");
// Thomas 2026-12-19: scanning is solely in the Android app.
test("website has no Scan page, nav, camera, album or scanner downloads", () => {
  assert.doesNotMatch(html, /data-page-link="scan"|id="scanPage"|scan-(match|embed|ocr)\.js/);
  assert.doesNotMatch(app, /prefetchScanIndex|ensureScanIndex|renderScanAlbum|autoStartCamera/);
  assert.match(app, /const PAGES = \['lists', 'catalogue', 'statistics', 'market', 'info'\]/);
  assert.match(css, /\.page-nav\{[^}]*grid-template-columns:repeat\(5,/);
  assert.equal((html.match(/data-page-link=/g) || []).length, 5);
  assert.match(html, /Scanning<\/strong> lives in the Kalun TCG Android app/);
});
