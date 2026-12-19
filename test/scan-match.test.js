import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import worker from "../src/worker.js";

const require = createRequire(import.meta.url);
const SM = require("../public/scan-match.js");
const root = new URL("..", import.meta.url);

/* Synthetic card-like grayscale: border, art window with seed pattern,
   text lines. Distinct seeds must hash far apart; transforms of the same
   card must stay nearest. */
function synthCard(seed) {
  const W = SM.CANON_W, H = SM.CANON_H, g = new Float64Array(W * H);
  let s = seed * 2654435761 >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const blocks = Array.from({ length: 40 }, () => ({
    x: 8 + rnd() * 76, y: 16 + rnd() * 52, w: 6 + rnd() * 22, h: 5 + rnd() * 16,
    v: 30 + rnd() * 200,
  }));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 215; // card stock
    if (x < 5 || x >= W - 5 || y < 5 || y >= H - 5) v = 240; // border
    if (y >= 14 && y < 76 && x >= 8 && x < 92) v = 120; // art window
    for (const b of blocks)
      if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) v = b.v;
    if (y > 84 && y % 9 < 3 && x > 10 && x < 10 + ((seed * 37 + y) % 70)) v = 60; // text
    g[y * W + x] = v;
  }
  return g;
}
function transform(gray, { bright = 1, offset = 0, shiftX = 0, shiftY = 0, scale = 1 } = {}) {
  const W = SM.CANON_W, H = SM.CANON_H, out = new Float64Array(W * H).fill(90);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = Math.round((x - W / 2) / scale + W / 2 - shiftX);
    const sy = Math.round((y - H / 2) / scale + H / 2 - shiftY);
    if (sx >= 0 && sx < W && sy >= 0 && sy < H)
      out[y * W + x] = Math.max(0, Math.min(255, gray[sy * W + sx] * bright + offset));
  }
  return out;
}

test("hash: deterministic, 56 bytes, distinct cards far apart", () => {
  const a = SM.hashCard(synthCard(1), SM.CANON_W, SM.CANON_H);
  const a2 = SM.hashCard(synthCard(1), SM.CANON_W, SM.CANON_H);
  assert.equal(a.length, 56);
  assert.deepEqual([...a], [...a2]);
  assert.equal(SM.hashDistance(a, a, 0), 0);
  const idx = SM.parseIndex(SM.buildIndexBuffer([1], [SM.hashVariants(synthCard(1), 100, 140)]).buffer);
  const other = SM.hashCard(synthCard(2), 100, 140);
  assert.ok(SM.matchIndex(idx, other, 1)[0].distance > 0.15,
    "different cards should not hash close");
});

test("index round-trip + match: transforms stay top-1", () => {
  const ids = [], variants = [];
  for (let seed = 1; seed <= 60; seed++) {
    ids.push(1000 + seed);
    variants.push(SM.hashVariants(synthCard(seed), SM.CANON_W, SM.CANON_H));
  }
  const buf = SM.buildIndexBuffer(ids, variants);
  const index = SM.parseIndex(buf.buffer);
  assert.equal(index.count, 60);
  assert.equal(index.variants, 9);
  assert.equal(buf.length, 16 + 60 * 4 + 60 * 9 * 56);

  const cases = [
    ["identity", {}],
    ["brightness", { bright: 1.18, offset: 12 }],
    ["dark", { bright: 0.72, offset: -8 }],
    ["misframed small", { scale: 0.88, shiftX: 4, shiftY: -5 }],
    ["misframed large", { scale: 1.1, shiftX: -3, shiftY: 4 }],
  ];
  for (const [name, t] of cases) {
    let top1 = 0, top5 = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const q = SM.hashVariants(transform(synthCard(seed), t), SM.CANON_W, SM.CANON_H);
      const m = SM.matchIndex(index, q, 5);
      if (m[0].product_id === 1000 + seed) top1++;
      if (m.some((x) => x.product_id === 1000 + seed)) top5++;
    }
    assert.ok(top5 >= 57, `${name}: top5 ${top5}/60`);
    assert.ok(top1 >= 48, `${name}: top1 ${top1}/60`);
  }
});

test("confidence labels by distance and margin", () => {
  assert.equal(SM.confidenceFor([{ distance: 0.02 }, { distance: 0.2 }]).level, "best");
  assert.equal(SM.confidenceFor([{ distance: 0.05 }, { distance: 0.06 }]).level, "likely");
  assert.equal(SM.confidenceFor([{ distance: 0.3 }, { distance: 0.32 }]).level, "unsure");
  assert.equal(SM.confidenceFor([]).level, "none");
});

test("parseIndex rejects corrupt buffers", () => {
  assert.throws(() => SM.parseIndex(new Uint8Array(20).buffer), /corrupt/);
  const buf = SM.buildIndexBuffer([1], [SM.hashVariants(synthCard(3), 100, 140)]);
  assert.throws(() => SM.parseIndex(buf.slice(0, 100).buffer), /incomplete/);
});

/* ---------- worker endpoints ---------- */
function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("schema.sql", root), "utf8"));
  const token = "test-token";
  const hash = createHash("sha256").update(token).digest("base64url");
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sessions (id, user_id, expires_at) VALUES ('${hash}', 1, datetime('now', '+1 day'));
    INSERT INTO sets (group_id, name, published_on, symbol_url) VALUES (1, 'Base Set', '1999-01-09', 'sym.png');
    INSERT INTO cards (product_id, group_id, name, number, variant, kind, image_url)
      VALUES (11, 1, 'Charizard', '4', 'Holofoil', 'single', 'img11'),
             (12, 1, 'Pikachu', '58', 'Normal', 'single', 'img12'),
             (13, 1, 'Sealed Box', '', NULL, 'sealed', 'img13');
    INSERT INTO prices (product_id, sub_type, market_usd, updated_on)
      VALUES (11, 'Holofoil', 300.5, '2026-12-16'), (12, 'Normal', 5.25, '2026-12-16');`);
  const stmt = (sql, binds = []) => ({
    bind: (...args) => {
      if (args.length > 100) throw new Error("too many SQL variables");
      return stmt(sql, args.map((a) => (a === undefined ? null : a)));
    },
    first: async () => db.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    run: async () => {
      const info = db.prepare(sql).run(...binds);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    },
  });
  const DB = { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
  const kv = new Map([
    ["manifest", JSON.stringify({ version: "v1-test", count: 2, bytes: 4 })],
    ["index", new Uint8Array([1, 2, 3, 4]).buffer],
  ]);
  const SCAN_INDEX = {
    get: async (key, type) => {
      const v = kv.get(key);
      if (v == null) return null;
      return type === "arrayBuffer" ? v : String(v);
    },
  };
  const call = (path, { auth = true, env = {} } = {}) => worker.fetch(
    new Request(`http://localhost${path}`, {
      headers: auth ? { cookie: `kalun_session=${token}` } : {},
    }), { DB, SCAN_INDEX, ...env });
  return { call };
}

test("GET /api/catalogue/cards returns rank order, singles only, prices", async () => {
  const { call } = makeEnv();
  const res = await call("/api/catalogue/cards?ids=12,11,13,999");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.cards.map((c) => c.product_id), [12, 11]);
  assert.equal(data.cards[0].market_usd, 5.25);
  assert.equal(data.cards[1].set_name, "Base Set");
  assert.ok(Array.isArray(data.cards[1].finishes));
  const empty = await (await call("/api/catalogue/cards?ids=")).json();
  assert.deepEqual(empty.cards, []);
});

test("scan-index endpoints are auth-gated and serve KV manifest/index", async () => {
  const { call } = makeEnv();
  assert.equal((await call("/api/scan-index/manifest", { auth: false })).status, 401);
  assert.equal((await call("/api/scan-index/index", { auth: false })).status, 401);
  const manifest = await (await call("/api/scan-index/manifest")).json();
  assert.equal(manifest.version, "v1-test");
  const res = await call("/api/scan-index/index");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), "4");
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4]);
  const unconfigured = await call("/api/scan-index/manifest", { env: { SCAN_INDEX: undefined } });
  assert.equal(unconfigured.status, 503);
});

test("UI: unconfirmed suggestions cannot Add-all; candidates render first", () => {
  const app = readFileSync(new URL("public/app.js", root), "utf8");
  // Add-all blocks on !e.card; a suggestion lives in e.candidates, never e.card.
  assert.match(app, /const unidentified = state\.scan\.filter\(\(e\) => !e\.card\)/);
  assert.match(app, /Scanner suggestions are never added automatically/);
  assert.match(app, /scanResultsHtml\(entry, candidates, true\)/);
  const html = readFileSync(new URL("public/index.html", root), "utf8");
  assert.match(html, /scan-match\.js/);
  assert.match(html, /id="scanIndexBar"/);
});

test("UI: scanner data auto-downloads, no download button", () => {
  const app = readFileSync(new URL("public/app.js", root), "utf8");
  assert.doesNotMatch(app, /scan-index-download|Download scanner data|Retry download/);
  // Triggers: idle prefetch after sign-in + every Scan-page open (retry).
  assert.match(app, /prefetchScanIndex\(\);/);
  assert.match(app, /requestIdleCallback/);
  assert.match(app, /if \(page === 'scan'\) \{ renderScanAlbum\(\); ensureScanIndex\(\); autoStartCamera\(\); \}/);
  // Single-flight, quiet preparing/error states, no modal.
  assert.match(app, /state\.scanIndexPromise/);
  assert.match(app, /Preparing scanner…/);
  assert.match(app, /retries automatically next time you open Scan/);
  // Scan before ready: photo queued, matched when index lands.
  assert.match(app, /entry\.waitingForIndex = true/);
  assert.match(app, /e\.waitingForIndex \? 'Preparing…'/);
  assert.match(app, /matching starts automatically/);
});

/* ensureIndex against stubbed fetch + IndexedDB (browser globals). */
function stubBrowser({ manifest, cached, indexBuffer, failManifest = false }) {
  const calls = [];
  const store = new Map(cached ? [["current", cached]] : []);
  globalThis.indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          createObjectStore() {},
          transaction: () => ({
            objectStore: () => ({
              get: (key) => { const r = {}; queueMicrotask(() => { r.result = store.get(key); r.onsuccess(); }); return r; },
              put: (value, key) => { const r = {}; queueMicrotask(() => { store.set(key, value); r.onsuccess(); }); return r; },
            }),
          }),
        };
        if (req.onupgradeneeded) req.onupgradeneeded();
        req.onsuccess();
      });
      return req;
    },
  };
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url.endsWith("/manifest")) {
      if (failManifest) return { ok: false, status: 503 };
      return { ok: true, json: async () => manifest };
    }
    return { ok: true, headers: { get: () => String(indexBuffer.byteLength) },
      body: null, arrayBuffer: async () => indexBuffer };
  };
  return { calls, store };
}
function tinyIndex() {
  return SM.buildIndexBuffer([11], [[SM.hashCard(synthCard(1), 100, 140)]]).buffer;
}

test("ensureIndex: cached same version skips index download", async () => {
  const buf = tinyIndex();
  const { calls } = stubBrowser({
    manifest: { version: "v2", count: 1, bytes: buf.byteLength },
    cached: { version: "v2", buffer: buf }, indexBuffer: buf,
  });
  const r = await SM.ensureIndex({});
  assert.equal(r.fromCache, true);
  assert.equal(r.index.count, 1);
  assert.deepEqual(calls, ["/api/scan-index/manifest"]);
});

test("ensureIndex: missing/newer version downloads and caches", async () => {
  const buf = tinyIndex();
  for (const cached of [null, { version: "v1", buffer: buf }]) {
    const { calls, store } = stubBrowser({
      manifest: { version: "v2", count: 1, bytes: buf.byteLength },
      cached, indexBuffer: buf,
    });
    const r = await SM.ensureIndex({});
    assert.equal(r.fromCache, false);
    assert.deepEqual(calls, ["/api/scan-index/manifest", "/api/scan-index/index"]);
    assert.equal(store.get("current").version, "v2");
  }
});

test("ensureIndex: failure rejects so caller keeps manual search", async () => {
  stubBrowser({ manifest: null, cached: null, indexBuffer: null, failManifest: true });
  await assert.rejects(() => SM.ensureIndex({}), /unavailable \(503\)/);
});

test("slim 1-variant index: expanded query variants, full scan, transforms stay top-1", () => {
  assert.equal(SM.queryCrops().length, 20);
  const ids = [], variants = [];
  for (let seed = 1; seed <= 60; seed++) {
    ids.push(1000 + seed);
    variants.push([SM.hashCard(synthCard(seed), SM.CANON_W, SM.CANON_H)]);
  }
  const buf = SM.buildIndexBuffer(ids, variants);
  const index = SM.parseIndex(buf.buffer);
  assert.equal(index.variants, 1);
  assert.equal(buf.length, 16 + 60 * 4 + 60 * 56);
  const cases = [
    ["identity", {}],
    ["brightness", { bright: 1.18, offset: 12 }],
    ["misframed small", { scale: 0.88, shiftX: 4, shiftY: -5 }],
    ["misframed large", { scale: 1.1, shiftX: -3, shiftY: 4 }],
  ];
  for (const [name, t] of cases) {
    let top1 = 0, top5 = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const q = SM.hashQueryVariants(transform(synthCard(seed), t), SM.CANON_W, SM.CANON_H);
      assert.equal(q.length, 68);
      const m = SM.matchIndex(index, q, 5);
      if (m[0].product_id === 1000 + seed) top1++;
      if (m.some((x) => x.product_id === 1000 + seed)) top5++;
    }
    assert.ok(top5 >= 57, `slim ${name}: top5 ${top5}/60`);
    assert.ok(top1 >= 48, `slim ${name}: top1 ${top1}/60`);
  }
});

test("query preprocessing: glare clip, sharpen, clahe, rotate, sharpness", () => {
  const g = synthCard(7);
  const clipped = SM.clipNormalizeGray(g);
  assert.equal(clipped.length, g.length);
  assert.ok(Math.max(...clipped) <= 255);
  // Blown highlight is compressed, not left at 255 dominance.
  const glare = Float64Array.from(g); glare.fill(255, 0, 500);
  assert.ok(SM.clipNormalizeGray(glare)[0] < 255);
  for (const fn of [SM.sharpenGray, SM.claheGray]) {
    const out = fn(g, SM.CANON_W, SM.CANON_H);
    assert.equal(out.length, g.length);
    assert.ok([...out].every(Number.isFinite));
  }
  const rot = SM.rotateGray(g, SM.CANON_W, SM.CANON_H, 3);
  assert.equal(rot.length, g.length);
  assert.deepEqual([...SM.rotateGray(g, SM.CANON_W, SM.CANON_H, 0)], [...g]);
  // Sharpness: blurred version scores lower than the original.
  const blurred = SM.boxBlurGray ? SM.boxBlurGray(g, SM.CANON_W, SM.CANON_H, 2) : null;
  assert.ok(SM.sharpness(g, SM.CANON_W, SM.CANON_H) > 0);
  if (blurred) assert.ok(SM.sharpness(blurred, SM.CANON_W, SM.CANON_H)
    < SM.sharpness(g, SM.CANON_W, SM.CANON_H));
});

test("UI: camera requests hi-res + continuous focus, tap-to-focus, torch, sharpness", () => {
  const app = readFileSync(new URL("public/app.js", root), "utf8");
  const html = readFileSync(new URL("public/index.html", root), "utf8");
  assert.match(app, /\{ width: 3840, height: 2160 \}/); assert.match(app, /\{ width: 1920, height: 1080 \}/);
  assert.match(app, /focusMode = 'continuous'/);
  assert.match(app, /pointsOfInterest/);
  assert.match(app, /tapToFocus/);
  assert.match(app, /advanced: \[\{ torch: next \}\]/);
  assert.match(app, /startSharpnessMeter/);
  assert.match(app, /ImageCapture/);
  assert.match(html, /id="scanSharpness"/);
  assert.match(html, /id="scanTorch"/);
  assert.match(html, /id="scanFocusRing"/);
  // Phone camera app path unchanged.
  assert.match(html, /capture="environment"/);
});
