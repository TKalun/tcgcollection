import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";

const root = new URL("..", import.meta.url);
const app = readFileSync(new URL("public/app.js", root), "utf8");
const html = readFileSync(new URL("public/index.html", root), "utf8");
const css = readFileSync(new URL("public/styles.css", root), "utf8");

/* ---------- worker endpoints ---------- */
const MANIFEST = {
  version: "embed-v1-test",
  totalBytes: 12,
  files: {
    detector: { url: "/api/scan-embed/detector", bytes: 3 },
    embedder: { url: "/api/scan-embed/embedder", bytes: 4 },
    index: { url: "/api/scan-embed/index", bytes: 5 },
  },
};
function makeEnv(kvEntries) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("schema.sql", root), "utf8"));
  const token = "test-token";
  const hash = createHash("sha256").update(token).digest("base64url");
  db.exec(`INSERT INTO users (id, email) VALUES (1, 't@example.com');
    INSERT INTO sessions (id, user_id, expires_at) VALUES ('${hash}', 1, datetime('now', '+1 day'));`);
  const stmt = (sql, binds = []) => ({
    bind: (...args) => stmt(sql, args.map((a) => (a === undefined ? null : a))),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    run: async () => {
      const info = db.prepare(sql).run(...binds);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    },
  });
  const DB = { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
  const kv = new Map(kvEntries ?? [
    ["embed-manifest", JSON.stringify(MANIFEST)],
    ["embed-detector", new Uint8Array([1, 2, 3]).buffer],
    ["embed-embedder", new Uint8Array([4, 5, 6, 7]).buffer],
    ["embed-index", new Uint8Array([8, 9, 10, 11, 12]).buffer],
  ]);
  const SCAN_INDEX = {
    get: async (key, type) => {
      const v = kv.get(key);
      if (v == null) return null;
      return type === "arrayBuffer" ? v : String(v);
    },
  };
  const call = (path, { auth = true, env = {}, method = "GET" } = {}) => worker.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: auth ? { cookie: `kalun_session=${token}` } : {},
    }), { DB, SCAN_INDEX, ...env });
  return { call };
}

test("scan-embed endpoints are auth-gated like scan-index", async () => {
  const { call } = makeEnv();
  for (const path of ["/api/scan-embed/manifest", "/api/scan-embed/detector",
    "/api/scan-embed/embedder", "/api/scan-embed/index"])
    assert.equal((await call(path, { auth: false })).status, 401, path);
});

test("GET /api/scan-embed/manifest serves the KV manifest verbatim, private no-cache", async () => {
  const { call } = makeEnv();
  const res = await call("/api/scan-embed/manifest");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control"), /private/);
  assert.match(res.headers.get("cache-control"), /no-cache/);
  assert.deepEqual(await res.json(), MANIFEST);
});

test("GET /api/scan-embed/{detector,embedder,index} serve embed-* KV bytes", async () => {
  const { call } = makeEnv();
  const expected = { detector: [1, 2, 3], embedder: [4, 5, 6, 7], index: [8, 9, 10, 11, 12] };
  for (const [name, bytes] of Object.entries(expected)) {
    const res = await call(`/api/scan-embed/${name}`);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get("content-length"), String(bytes.length), name);
    assert.match(res.headers.get("cache-control"), /private/, name);
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], bytes, name);
  }
  // Generic handler is an allowlist, not a KV key passthrough.
  assert.equal((await call("/api/scan-embed/manifest2")).status, 404);
  assert.equal((await call("/api/scan-embed/embed-detector")).status, 404);
  assert.equal((await call("/api/scan-embed/index", { method: "POST" })).status, 404);
});

test("scan-embed: built-in manifest without KV; missing KV file is 503", async () => {
  const { call } = makeEnv();
  const res = await call("/api/scan-embed/manifest",
    { env: { SCAN_INDEX: undefined } });
  assert.equal(res.status, 200);
  const manifest = await res.json();
  assert.match(manifest.files.detector.url, /cdn\.opencollect\.app/);
  assert.equal(manifest.files.index.encoding, "gzip-base64");
  assert.equal((await call("/api/scan-embed/detector",
    { env: { SCAN_INDEX: undefined } })).status, 503);
  const empty = makeEnv([]);
  assert.equal((await empty.call("/api/scan-embed/manifest")).status, 200);
  assert.equal((await empty.call("/api/scan-embed/index")).status, 503);
});

/* ---------- Scan page auto-download panel ---------- */
test("UI: auto-download panel copy, progress bar, no download button/cancel", () => {
  assert.match(html, /id="scanEmbedPanel"/);
  assert.match(html, /Enhanced scanner — downloads automatically once \(~55 MB, best on Wi-Fi\), then stays cached on this device\. Better on sleeved\/toploader cards, and checks the card number and set symbol/);
  // Thomas 2026-12-18: auto download — no tap-to-download gate.
  assert.doesNotMatch(html, /scanEmbedDownload/);
  assert.doesNotMatch(html, /Download enhanced scanner/);
  assert.doesNotMatch(app, /scanEmbedDownload/);
  assert.match(html, /<progress id="scanEmbedProgressBar"/);
  assert.match(html, /id="scanEmbedProgressText"/);
  // Standard scanner works regardless; photos stay on-device.
  assert.match(html, /standard scanner works right away either way/);
  assert.match(html, /photos are still never uploaded/);
  // ScanEmbed API has no abort, so no cancel control is offered.
  assert.doesNotMatch(html, /scanEmbedCancel/);
  assert.match(css, /\.scan-embed-panel\{/);
  assert.match(css, /\.scan-embed-progress progress\{/);
  assert.match(css, /\.scan-embed-panel\.ready \.scan-embed-status\{/);
  // Thomas 2026-12-18: no beta tags for the scanner, and the scanner
  // download text sits at the bottom — below the camera panel/status,
  // above the sticky album bar.
  assert.doesNotMatch(html, /beta/i);
  assert.doesNotMatch(app, /beta/i);
  // Thomas 2026-12-18: Scan page heading + match note removed altogether;
  // camera stage sits at the panel top with no leftover gap.
  assert.doesNotMatch(html, /Scan cards/);
  assert.doesNotMatch(html, /Matches are suggestions to verify against your card/);
  assert.doesNotMatch(html, /scanHeading/);
  assert.match(css, /\.scan-stage\{[^}]*margin:0 auto;/);
  const order = ['id="scanStatus"', 'class="scan-download-bottom"',
    'id="scanIndexBar"', 'id="scanEmbedPanel"', 'class="scan-reset-bar"']
    .map((s) => html.indexOf(s));
  assert.ok(order.every((i) => i > -1), order.join(","));
  assert.ok(order.every((v, i) => i === 0 || order[i - 1] < v), order.join(","));
});

test("UI: scan-embed.js loads before app.js, one cache-bust version for all", () => {
  const versions = [...html.matchAll(/\?v=([\w-]+)/g)].map((m) => m[1]);
  assert.ok(versions.length >= 5);
  assert.equal(new Set(versions).size, 1, versions.join(","));
  assert.notEqual(versions[0], "2026-12-18a");
  const order = ["scan-match.js", "scan-embed.js", "app.js"]
    .map((f) => html.indexOf(f));
  assert.ok(order[0] > -1 && order[0] < order[1] && order[1] < order[2], order.join(","));
});

test("Info page: opencollect Apache-2.0 + onnxruntime-web MIT, auto-download, on-device", () => {
  assert.match(html, /opencollect/);
  assert.match(html, /Apache License 2\.0/);
  assert.match(html, /ONNX Runtime Web/);
  assert.match(html, /MIT License/);
  assert.match(html, /downloads automatically once after sign-in — ~55 MB including the card-number reader, best on Wi-Fi — and is cached on your device/);
  assert.match(html, /matching still runs entirely on-device and photos are never uploaded/);
  assert.doesNotMatch(html, /optional enhanced scanner/i);
});

/* ---------- app.js state flow ---------- */
test("flow: auto-downloads idle after sign-in (hash first) and on Scan open", () => {
  // No opt-in flag anymore; localStorage is theme/currency only.
  assert.doesNotMatch(app, /SCAN_EMBED_OPTIN|kalun-scan-embed-optin|scanEmbedOptedIn/);
  const setItems = [...app.matchAll(/localStorage\.setItem\(([^;]*)\)/g)].map((m) => m[1]);
  assert.ok(setItems.every((s) => /kalun-theme|kalun-currency/.test(s)),
    setItems.join(" | "));
  // Idle prefetch after sign-in: hash index first, then enhanced.
  assert.match(app, /const run = async \(\) => \{ await ensureScanIndex\(\); await ensureScanEmbed\(false\); ensureScanOcr\(false\); \};/);
  assert.match(app, /requestIdleCallback\(run, \{ timeout: 5000 \}\)/);
  assert.match(app, /prefetchScanIndex\(\);/);
  // Opening Scan starts it (download if needed, then heavy start) —
  // cached restore, or retry after failure. Idle prefetch must NOT
  // activate: that froze mobile (2026-12-18).
  assert.match(app, /if \(document\.body\.dataset\.page === 'scan'\) \{ ensureScanEmbed\(true\); ensureScanOcr\(true\); \}/);
  assert.doesNotMatch(app, /ensureScanEmbed\(\);/);
  assert.match(app, /if \(page === 'scan'\) \{ renderScanAlbum\(\); ensureScanIndex\(\); autoStartCamera\(\); \}/);
});

test("flow: browser data saver pauses the auto-download with a quiet note", () => {
  assert.match(app, /navigator\.connection && navigator\.connection\.saveData/);
  assert.match(app, /if \(scanEmbedDataSaverOn\(\) && !state\.scanEmbed\.downloaded\) \{\s*\n\s*state\.scanEmbed\.status = 'paused';/);
  assert.match(app, /data saver is on, so the ~55 MB download is waiting/);
  assert.match(app, /turn data saver off and reopen Scan/);
});

test("flow: download fetches manifest, single-flight, progress + ready/error states", () => {
  assert.match(app, /if \(state\.scanEmbedPromise\) return state\.scanEmbedPromise;/);
  assert.match(app, /await apiGet\('\/api\/scan-embed\/manifest'\)/);
  // Download phase first; heavy start (init) only when Scan wants it.
  assert.match(app, /await ScanEmbed\.ensureDownloaded\(manifest, onScanEmbedProgress\)/);
  assert.match(app, /state\.scanEmbed\.status = 'downloaded';/);
  assert.match(app, /if \(!wantStart\) return; \/\/ downloaded; starts when Scan opens/);
  assert.match(app, /await ScanEmbed\.init\(manifest, onScanEmbedProgress\)/);
  assert.match(app, /Preparing enhanced scanner… standard scanner still works meanwhile/);
  assert.match(app, /manifest\.totalBytes/);
  assert.match(app, /Downloading… \$\{Math\.round\(se\.got \/ 1048576\)\} of/);
  assert.match(app, /standard scanner still works meanwhile/);
  assert.match(app, /status\.textContent = 'Enhanced scanner ready'/);
  assert.match(app, /status\.textContent = 'Preparing enhanced scanner…'/);
  // Failure is a quiet line + automatic retry next Scan open, no button.
  assert.match(app, /It retries automatically next time you open Scan/);
  assert.doesNotMatch(app, /Try download again/);
  // A resolve that never becomes ready is an error, not a false ready.
  assert.match(app, /if \(!scanEmbedReady\(\)\)\s*\n?\s*throw new Error\('download finished but enhanced scanner did not start'\)/);
});

test("identify: enhanced primary, hash fallback on error/weak similarity", () => {
  assert.match(app, /const SCAN_EMBED_MIN_SIMILARITY = 0\.55/);
  assert.match(app, /if \(scanEmbedReady\(\)\) \{[\s\S]*?embedScanMatches\(img, entry\.cropRect\)/);
  assert.match(app, /ScanEmbed\.identify\(img, cropRect, \{ wantCardCanvas: true \}\)/);
  assert.match(app, /ScanEmbed\.confidenceForEmbed\(matches\)/);
  // Weak (empty / low similarity / unsure level) falls back to hash,
  // keeping the enhanced candidates only when hash is unavailable.
  assert.match(app, /const weak = !embed\.matches\.length \|\| !\(top >= SCAN_EMBED_MIN_SIMILARITY\)/);
  assert.match(app, /result = weak \? \(hashScanMatches\(img, entry\.cropRect\)/);
  // Enhanced throwing also falls back to hash.
  assert.match(app, /\} catch \{\s*\n\s*result = hashScanMatches\(img, entry\.cropRect\);/);
  // Hash path itself is the unchanged Phase 1 matcher.
  assert.match(app, /ScanMatch\.matchIndex\(state\.scanIndex\.index, query, 5\)/);
  // Either matcher alone can identify (hash instant default, enhanced
  // primary once ready); queued photos match when a matcher lands.
  assert.match(app, /function scanMatcherReady\(\) \{\s*\n\s*return state\.scanIndex\.status === 'ready' \|\| scanEmbedReady\(\);/);
  assert.match(app, /if \(scanMatcherReady\(\)\) \{/);
});

test("identify: candidates only — never auto-add, condition/Add-all unchanged", () => {
  // Suggestions land in entry.candidates, never entry.card.
  assert.match(app, /entry\.candidates = \(data\.cards \|\| \[\]\)\.map/);
  assert.doesNotMatch(app, /entry\.card = .*candidates\[0\]/);
  assert.match(app, /const unidentified = state\.scan\.filter\(\(e\) => !e\.card\)/);
  assert.match(app, /Scanner suggestions are never added automatically/);
  // Same sheet flow and per-scan condition default.
  assert.match(app, /scanResultsHtml\(entry, candidates, true\)/);
  assert.match(app, /card: null, condition: 'NM', finish: '', candidates: null/);
  assert.match(html, /data-scan-condition="NM"/);
});

test("freeze regression: download/start split, WASM only, chunked decode, throttled progress", () => {
  const embed = readFileSync(new URL("public/scan-embed.js", root), "utf8");
  // No WebGPU bundle/session, no synchronous atob loop over the index.
  assert.doesNotMatch(embed, /ort\.webgpu|executionProviders: \["webgpu"/);
  assert.doesNotMatch(embed, /atob\(/);
  assert.match(embed, /ort\.wasm\.min\.js/);
  assert.match(embed, /executionProviders: \["wasm"\]/);
  // ensureDownloaded is download-only: no session creation inside it.
  const dl = embed.slice(embed.indexOf("function ensureDownloaded"),
    embed.indexOf("function readFileBuffer"));
  assert.doesNotMatch(dl, /createSession|loadOrt|parseEmbedIndex|decodeBase64Chunked/);
  // Sequential downloads, streamed to cache as Blob (no concat/slice copies).
  assert.doesNotMatch(embed, /Promise\.all\(\[\s*\n?\s*fetchCached|buf\.slice\(0\)/);
  assert.match(embed, /new Blob\(chunks\)/);
  // Progress throttled both sides; panel DOM skipped off the Scan page.
  assert.match(embed, /now - lastEmit < 200/);
  assert.match(app, /now - scanEmbedProgressRenderedAt < 250/);
  assert.match(app, /if \(document\.body\.dataset\.page !== 'scan'\) return;/);
  assert.match(app, /first\.overallLoaded/);
  // Decoded index cached so later Scan opens skip base64+gzip;
  // partial/corrupt cache evicted and re-downloaded once.
  assert.match(embed, /decodedIndexKey/);
  assert.match(embed, /size .* != expected/);
});
