import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Regression (2026-12-19 production sign-in): Thomas landed on
// "Cannot read properties of undefined (reading 'portfolio')".
// state.graphRange was never initialised, so graphBlock('portfolio', …)
// read state.graphRange['portfolio'] on undefined. It only fired once
// portfolio history reached two points (Dec 18 + Dec 19 snapshots),
// which is why staging sign-in had looked fine before.
function loadFrontend() {
  const src = readFileSync(new URL("../public/app.js", import.meta.url), "utf8")
    + ";globalThis.__t = { state, graphBlock, rangeButtons };";
  const ctx = {
    console,
    document: { addEventListener() {} },
    localStorage: { getItem: () => null },
    location: { hash: "" },
    fetch: async () => { throw new Error("no network in test"); },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx.__t;
}

test("graphRange state is initialised", () => {
  const { state } = loadFrontend();
  assert.deepEqual({ ...state.graphRange }, {});
});

test("two-point portfolio graph renders with range buttons (sign-in landing)", () => {
  const { graphBlock } = loadFrontend();
  const html = graphBlock("portfolio", [
    { day: "2026-12-18", value_usd: 254.43 },
    { day: "2026-12-19", value_usd: 260.10 },
  ], "value_usd");
  assert.match(html, /graph-svg/);
  assert.match(html, /data-graph="portfolio"/);
  assert.match(html, /aria-pressed="true">30D</);
});

test("graph reads survive a missing graphRange object", () => {
  const { state, graphBlock, rangeButtons } = loadFrontend();
  delete state.graphRange;
  assert.match(rangeButtons("insight"), /data-graph="insight"/);
  assert.match(graphBlock("market", [
    { day: "2026-12-18", value_usd: 100 },
    { day: "2026-12-19", value_usd: 101 },
  ], "value_usd"), /graph-svg/);
});
