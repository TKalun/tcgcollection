import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");

test("app sign-in: browser OAuth returns one-time exchange code, never token in URL", () => {
  assert.match(worker, /searchParams\.get\("app"\) === "1"/);
  assert.match(worker, /kaluntcg:\/\/auth\?code=/);
  assert.doesNotMatch(worker, /kaluntcg:\/\/auth\?token=/);
  assert.match(worker, /\/api\/auth\/app-exchange/);
  assert.match(worker, /redirect_to = 'app-exchange'/);
  assert.match(worker, /-10 minutes/);
});

test("scan add-all: holdings adjust accepts chosen condition", () => {
  assert.match(worker, /condition: rawCondition/);
  assert.match(worker, /CONDITIONS\.includes\(rawCondition\)/);
});
