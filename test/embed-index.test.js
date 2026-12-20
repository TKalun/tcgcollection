import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

/* Phase 2 embedding index format contract (scripts/build-embed-index.py):
   magic 'KTE1', u32 version, u32 count, u16 dim, u16 reserved,
   u32 productIds[count] (numeric ascending), f32 scales[count],
   int8 data[count*dim]. data/ is not committed, so skip when absent. */
const binUrl = new URL("../data/scan-index-v2/embed-index.bin", import.meta.url);
const manifestUrl = new URL("../data/scan-index-v2/manifest.json", import.meta.url);
const present = existsSync(binUrl) && existsSync(manifestUrl);

test("embed index header, layout and manifest agree", { skip: !present }, () => {
  const buf = readFileSync(binUrl);
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));

  assert.equal(buf.toString("ascii", 0, 4), "KTE1");
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt32LE(8);
  const dim = buf.readUInt16LE(12);
  const reserved = buf.readUInt16LE(14);
  assert.equal(version, 1);
  assert.equal(dim, 256);
  assert.equal(reserved, 0);
  assert.ok(count > 0);
  assert.equal(buf.length, 16 + count * 4 + count * 4 + count * dim);

  assert.equal(manifest.count, count);
  assert.equal(manifest.dim, dim);
  assert.equal(manifest.bytes, buf.length);
  assert.equal(manifest.sha256, createHash("sha256").update(buf).digest("hex"));
  assert.ok(manifest.version);
  assert.ok(manifest.model);

  let prev = -1;
  for (let i = 0; i < count; i++) {
    const pid = buf.readUInt32LE(16 + i * 4);
    assert.ok(pid > prev, `productIds not strictly ascending at row ${i}`);
    prev = pid;
    const scale = buf.readFloatLE(16 + count * 4 + i * 4);
    assert.ok(Number.isFinite(scale) && scale > 0, `bad scale at row ${i}`);
  }

  // Dequantized rows are ~unit norm (embeddings are L2-normalized).
  const dataOff = 16 + count * 8;
  for (let i = 0; i < count; i += Math.max(1, Math.floor(count / 200))) {
    const scale = buf.readFloatLE(16 + count * 4 + i * 4);
    let norm2 = 0;
    for (let j = 0; j < dim; j++) {
      const v = buf.readInt8(dataOff + i * dim + j) * scale;
      norm2 += v * v;
    }
    assert.ok(Math.abs(Math.sqrt(norm2) - 1) < 0.01, `row ${i} norm off`);
  }
});
