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

/* ---------- Scan page opt-in panel ---------- */
test("UI: opt-in panel copy, download button, progress bar, no fake cancel", () => {
  assert.match(html, /id="scanEmbedPanel"/);
  assert.match(html, /Enhanced scanner \(beta\) — ~46–61 MB one-time download, best on Wi-Fi\. Better on sleeved\/toploader cards\./);
  assert.match(html, /id="scanEmbedDownload">Download enhanced scanner</);
  assert.match(html, /<progress id="scanEmbedProgressBar"/);
  assert.match(html, /id="scanEmbedProgressText"/);
  // Standard scanner works regardless; photos stay on-device.
  assert.match(html, /standard scanner above works right away either way/);
  assert.match(html, /photos are still never uploaded/);
  // ScanEmbed API has no abort, so no cancel control is offered.
  assert.doesNotMatch(html, /scanEmbedCancel/);
  assert.match(css, /\.scan-embed-panel\{/);
  assert.match(css, /\.scan-embed-progress progress\{/);
  assert.match(css, /\.scan-embed-panel\.ready \.scan-embed-status\{/);
});

test("UI: scan-embed.js loads before app.js, one cache-bust version for all", () => {
  const versions = [...html.matchAll(/\?v=([\w-]+)/g)].map((m) => m[1]);
  assert.ok(versions.length >= 5);
  assert.equal(new Set(versions).size, 1, versions.join(","));
  assert.notEqual(versions[0], "2026-12-17h");
  const order = ["scan-match.js", "scan-embed.js", "app.js"]
    .map((f) => html.indexOf(f));
  assert.ok(order[0] > -1 && order[0] < order[1] && order[1] < order[2], order.join(","));
});

test("Info page: opencollect Apache-2.0 + onnxruntime-web MIT, size, on-device", () => {
  assert.match(html, /opencollect/);
  assert.match(html, /Apache License 2\.0/);
  assert.match(html, /ONNX Runtime Web/);
  assert.match(html, /MIT License/);
  assert.match(html, /~46–61 MB one-time download, best on Wi-Fi, cached on your device/);
  assert.match(html, /matching still runs entirely on-device and photos are never uploaded/);
});

/* ---------- app.js state flow ---------- */
test("flow: nothing downloads without opt-in; flag stores intent only", () => {
  assert.match(app, /const SCAN_EMBED_OPTIN_KEY = 'kalun-scan-embed-optin'/);
  // Only the flag value '1' is persisted — no model/index bytes in localStorage.
  assert.match(app, /localStorage\.setItem\(SCAN_EMBED_OPTIN_KEY, '1'\)/);
  const setItems = [...app.matchAll(/localStorage\.setItem\(([^;]*)\)/g)].map((m) => m[1]);
  assert.ok(setItems.every((s) => /kalun-theme|kalun-currency|SCAN_EMBED_OPTIN_KEY/.test(s)),
    setItems.join(" | "));
  // Auto-restore is gated on a previous opt-in and runs once per session.
  assert.match(app, /if \(!scanEmbedOptedIn\(\) \|\| state\.scanEmbedAutoTried\) return;/);
  assert.match(app, /state\.scanEmbedAutoTried = true;/);
  // Restore is hooked to opening Scan, not to sign-in prefetch.
  assert.match(app, /if \(document\.body\.dataset\.page === 'scan'\) maybeRestoreScanEmbed\(\);/);
  assert.doesNotMatch(app, /prefetchScanIndex[\s\S]{0,300}downloadScanEmbed/);
});

test("flow: download fetches manifest, single-flight, progress + ready/error states", () => {
  assert.match(app, /\$\('scanEmbedDownload'\)\.addEventListener\('click', \(\) => downloadScanEmbed\(false\)\)/);
  assert.match(app, /if \(state\.scanEmbedPromise\) return state\.scanEmbedPromise;/);
  assert.match(app, /const manifest = await apiGet\('\/api\/scan-embed\/manifest'\)/);
  assert.match(app, /await ScanEmbed\.ensureDownloaded\(manifest, onScanEmbedProgress\)/);
  assert.match(app, /manifest\.totalBytes/);
  assert.match(app, /Downloading… \$\{Math\.round\(se\.got \/ 1048576\)\} of/);
  assert.match(app, /standard scanner still works meanwhile/);
  assert.match(app, /status\.textContent = 'Enhanced scanner ready'/);
  assert.match(app, /'Try download again'/);
  assert.match(app, /the standard scanner still works\. Check your connection/);
  // A resolve that never becomes ready is an error, not a false ready.
  assert.match(app, /if \(!scanEmbedReady\(\)\)\s*\n?\s*throw new Error\('download finished but enhanced scanner did not start'\)/);
});

test("identify: enhanced primary, hash fallback on error/weak similarity", () => {
  assert.match(app, /const SCAN_EMBED_MIN_SIMILARITY = 0\.55/);
  assert.match(app, /if \(scanEmbedReady\(\)\) \{[\s\S]*?embedScanMatches\(img, entry\.cropRect\)/);
  assert.match(app, /ScanEmbed\.identify\(img, cropRect\)/);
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
  assert.match(app, /card: null, condition: 'NM', candidates: null/);
  assert.match(html, /data-scan-condition="NM"/);
});
