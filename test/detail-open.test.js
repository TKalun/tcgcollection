import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Regression: card detail "not smooth on desktop" (2026-12-17).
// Root causes: openDetail awaited /api/cards + full render before
// showing the sheet (loading delayed everything), and desktop had no
// open animation at all (only phones had sheet-up). Fix: skeleton
// sheet opens immediately on both breakpoints, fetch in parallel,
// fill after the slide, graph/graded paint deferred to idle.
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

test("openDetail shows skeleton before fetching", () => {
  const fn = app.slice(app.indexOf("async function openDetail"),
    app.indexOf("function detailHeavyHtml"));
  assert.ok(fn.indexOf("detailSkeletonHtml(known)") < fn.indexOf("apiGet(`/api/cards/"),
    "skeleton must render before the fetch starts");
  assert.match(fn, /el\.hidden = false/);
  assert.match(fn, /detailBackdrop.*classList\.add\('open'\)/);
});

test("stale detail fetches are invalidated on close/reopen", () => {
  assert.match(app, /const seq = \+\+state\.detailSeq;/);
  assert.match(app, /if \(seq !== state\.detailSeq\) return;/);
  const close = app.slice(app.indexOf("function closeDetail"),
    app.indexOf("function gradedSection"));
  assert.match(close, /state\.detailSeq\+\+/);
});

test("fill waits out the slide-in; heavy sections deferred to idle", () => {
  assert.match(app, /340 - \(performance\.now\(\) - openedAt\)/);
  assert.match(app, /renderDetailBody\(\{ deferHeavy: true \}\)/);
  assert.match(app, /requestIdleCallback\(fill/);
  assert.match(app, /data-pending="1"/);
});

test("detail image is eager with async decode, tiles stay lazy", () => {
  assert.match(app, /thumbImg\(card, 'detail-img', true\)/);
  assert.match(app, /loading="eager" fetchpriority="high"/);
  assert.match(app, /decoding="async"/);
});

test("desktop slides in from right, phone still slides up", () => {
  assert.match(css, /\.detail\.open\{display:block; animation:sheet-in-right \.3s/);
  const mobile = css.slice(css.indexOf("Full-screen detail sheet that slides up"));
  assert.match(mobile, /\.detail\.open\{animation:sheet-up \.32s/);
  assert.match(mobile, /\.detail\.closing\{animation:none; transform:translateY\(100%\)/);
  // Mobile override must come after the desktop rule to win at <=640px.
  assert.ok(css.indexOf("animation:sheet-up") > css.indexOf("animation:sheet-in-right .3s"));
});

test("backdrop fades; animation is transform/opacity only", () => {
  assert.match(css, /\.detail-backdrop\.open\{display:block; animation:backdrop-in/);
  assert.match(css, /@keyframes backdrop-in\{from\{opacity:0\}to\{opacity:1\}\}/);
  assert.match(css, /@keyframes sheet-in-right\{from\{transform:translateX\(105%\)\}/);
});

test("current-portfolio section sits under price history, above graded", () => {
  const heavy = app.slice(app.indexOf("function detailHeavyHtml"),
    app.indexOf("function scheduleDetailHeavy"));
  assert.ok(heavy.indexOf("Price history") < heavy.indexOf("${detailPortfolioHtml()}"));
  assert.ok(heavy.indexOf("${detailPortfolioHtml()}") < heavy.indexOf("${gradedSection(data)}"));
  // Not rendered at the top of the sheet any more.
  const body = app.slice(app.indexOf("function renderDetailBody"),
    app.indexOf("/* ---------- Insight ---------- */"));
  assert.doesNotMatch(body, /detail-current-list/);
  assert.doesNotMatch(body, /\$\{header\}/);
  // Insight variant: no portfolio -> empty section.
  assert.match(app, /function detailPortfolioHtml\(\) \{[\s\S]*?if \(!p\) return '';/);
  // Section margins no longer clear the close button.
  assert.match(css, /\.detail-current-list\{margin:16px 0;/);
  assert.doesNotMatch(css, /\.detail-current-list\{margin:(0 58px|54px)/);
});

test("detail order: image, set/name/number, graph, Market/finishes, portfolio, graded", () => {
  const body = app.slice(app.indexOf("function renderDetailBody"),
    app.indexOf("/* ---------- Insight ---------- */"));
  assert.ok(body.indexOf("detail-img-wrap") < body.indexOf("detail-set"));
  assert.ok(body.indexOf("detail-set") < body.indexOf('id="detailTitle"'));
  assert.ok(body.indexOf('id="detailTitle"') < body.indexOf("${meta ?"));
  // Market/finish chips no longer at the top of the sheet.
  assert.doesNotMatch(body, /raw-chip/);
  assert.doesNotMatch(body, /finishChips/);
  const heavy = app.slice(app.indexOf("function detailHeavyHtml"),
    app.indexOf("function detailPortfolioHtml"));
  assert.ok(heavy.indexOf("Price history") < heavy.indexOf("${detailMarketHtml()}"));
  assert.ok(heavy.indexOf("${detailMarketHtml()}") < heavy.indexOf("${detailPortfolioHtml()}"));
  assert.ok(heavy.indexOf("${detailPortfolioHtml()}") < heavy.indexOf("${gradedSection(data)}"));
  // Market + finish chips render in detailMarketHtml.
  const market = app.slice(app.indexOf("function detailMarketHtml"),
    app.indexOf("function detailHeavyHtml"));
  assert.match(market, /raw-chip.*Market/);
  assert.match(market, /finish-chip-meta/);
  // Skeleton mirrors the new order (image first, no Market chip).
  const skel = app.slice(app.indexOf("function detailSkeletonHtml"),
    app.indexOf("async function openDetail"));
  assert.ok(skel.indexOf("detail-img-wrap") < skel.indexOf("detail-set"));
  assert.doesNotMatch(skel, /raw-chip/);
  // Image wrap clears the Close pill on both breakpoints.
  assert.match(css, /\.detail-img-wrap\{text-align:center; margin:30px 0 8px;/);
  assert.match(css, /\.detail-img-wrap\{margin-top:48px\}/);
});
