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
test("website loads no scanner UI or data; backend endpoints remain for the app", () => {
  assert.doesNotMatch(html, /data-page-link="scan"|id="scanPage"|scan-(match|embed|ocr)\.js/);
  assert.doesNotMatch(app, /prefetchScanIndex|ensureScanIndex|renderScanAlbum/);
  assert.match(html, /website does not download scanner data/);
});
