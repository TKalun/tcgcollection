import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const SE = require("../public/scan-embed.js");

/* Build a KTE1 index buffer the way the index builder does: unit rows,
   per-row int8 scale = max|v|/127. */
function buildIndex(ids, rows) {
  const dim = rows[0].length, count = ids.length;
  const buf = new ArrayBuffer(16 + count * 8 + count * dim);
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  u8.set([0x4b, 0x54, 0x45, 0x31]); // KTE1
  dv.setUint32(4, 1, true); dv.setUint32(8, count, true); dv.setUint16(12, dim, true);
  rows.forEach((row, i) => {
    dv.setUint32(16 + i * 4, ids[i], true);
    const scale = Math.max(...row.map(Math.abs)) / 127;
    dv.setFloat32(16 + count * 4 + i * 4, scale, true);
    row.forEach((v, j) => { dv.setInt8(16 + count * 8 + i * dim + j, Math.round(v / scale)); });
  });
  return buf;
}
function unit(vec) {
  const n = Math.hypot(...vec);
  return vec.map((v) => v / n);
}

test("index parse + search: exact row wins, ordering, topN", () => {
  const dim = 256;
  const rows = [], ids = [];
  let s = 42;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5;
  for (let i = 0; i < 50; i++) {
    ids.push(100000 + i * 7);
    rows.push(unit(Array.from({ length: dim }, rnd)));
  }
  const idx = SE.parseEmbedIndex(buildIndex(ids, rows));
  assert.equal(idx.version, 1); assert.equal(idx.count, 50); assert.equal(idx.dim, dim);
  assert.equal(idx.productIds[3], ids[3]);

  const hits = SE.searchEmbedIndex(idx, rows[17], 5);
  assert.equal(hits.length, 5);
  assert.equal(hits[0].product_id, ids[17]);
  assert.ok(hits[0].similarity > 0.999, `self-sim ${hits[0].similarity}`);
  for (let i = 1; i < hits.length; i++)
    assert.ok(hits[i - 1].similarity >= hits[i].similarity, "descending");
  // Non-unit query scales away; zero query matches nothing.
  assert.equal(SE.searchEmbedIndex(idx, rows[2].map((v) => v * 9), 1)[0].product_id, ids[2]);
  assert.deepEqual(SE.searchEmbedIndex(idx, new Float32Array(dim), 5), []);
  assert.equal(SE.searchEmbedIndex(idx, rows[0], 999).length, 50);
  assert.throws(() => SE.parseEmbedIndex(new ArrayBuffer(8)), /too small/);
  const bad = new Uint8Array(buildIndex(ids, rows)); bad[0] = 0x58;
  assert.throws(() => SE.parseEmbedIndex(bad.buffer), /bad magic/);
  assert.throws(() => SE.parseEmbedIndex(buildIndex(ids, rows).slice(0, 100)), /truncated/);
});

/* Synthetic detector tensors for an 800x1000 photo, card quad
   (200,220)-(600,780). Letterbox: scale 0.48, offsetX 48, offsetY 0.
   Centre cell (60,60); corner cells TL(36,26.4) TR(84,26.4) BR(84,93.6)
   BL(36,93.6). reg priors are deliberately offset by a few cells so the
   khm refinement has to do the work. */
function synthDetector({ score = 0.9, khmPeak = 0.4, regShift = 3 } = {}) {
  const G = 120, plane = G * G;
  const hm = new Float32Array(2 * plane), reg = new Float32Array(10 * plane);
  const khm = new Float32Array(4 * plane), koff = new Float32Array(8 * plane);
  const peak = 60 * G + 60;
  hm[peak] = score;
  reg[peak] = 0; reg[plane + peak] = 0; // centre exactly (60,60)
  const corners = [[36, 26.4], [84, 26.4], [84, 93.6], [36, 93.6]];
  corners.forEach(([cx, cy], k) => {
    reg[(2 + 2 * k) * plane + peak] = cx - 60 + regShift;
    reg[(3 + 2 * k) * plane + peak] = cy - 60 - regShift;
    const bx = Math.floor(cx), by = Math.floor(cy);
    khm[k * plane + by * G + bx] = khmPeak;
    koff[(2 * k) * plane + by * G + bx] = cx - bx;
    koff[(2 * k + 1) * plane + by * G + bx] = cy - by;
  });
  return { hm, reg, khm, koff };
}

test("decodeDetector: khm refinement recovers the quad in source px", () => {
  const meta = SE.letterboxMeta(800, 1000);
  assert.deepEqual([meta.scale, meta.offsetX, meta.offsetY], [0.48, 48, 0]);
  const det = SE.decodeDetector(synthDetector(), meta);
  assert.ok(det); assert.ok(Math.abs(det.score - 0.9) < 1e-6);
  const gt = [[200, 220], [600, 220], [600, 780], [200, 780]];
  det.quad.forEach((p, i) => {
    assert.ok(Math.abs(p.x - gt[i][0]) < 0.01, `corner ${i} x ${p.x}`);
    assert.ok(Math.abs(p.y - gt[i][1]) < 0.01, `corner ${i} y ${p.y}`);
  });
  assert.deepEqual([det.centre.x, det.centre.y], [400, 500]);
  // ORT-tensor-shaped outputs ({data}) decode identically.
  const t = synthDetector();
  const wrapped = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, { data: v }]));
  assert.deepEqual(SE.decodeDetector(wrapped, meta).quad, det.quad);
});

test("decodeDetector: null below threshold, reg-only fallback, bad geometry", () => {
  const meta = SE.letterboxMeta(800, 1000);
  assert.equal(SE.decodeDetector(synthDetector({ score: 0.02 }), meta), null);
  assert.equal(SE.decodeDetector(synthDetector({ score: 0.29 }), meta), null);
  // khm silent -> reg prior used as-is (shifted 3 cells = 25 source px in x).
  const det = SE.decodeDetector(synthDetector({ khmPeak: 0 }), meta);
  assert.ok(det);
  assert.ok(Math.abs(det.quad[0].x - 225) < 0.01, `reg-only TL x ${det.quad[0].x}`);
  // Bow-tie quad (corners swapped) is rejected even at high score.
  const t = synthDetector({ khmPeak: 0, regShift: 0 });
  const plane = 120 * 120, peak = 60 * 120 + 60;
  t.reg[4 * plane + peak] = -24; t.reg[5 * plane + peak] = 33.6; // TR := BL position
  assert.equal(SE.decodeDetector(t, meta), null);
  // Missing/garbage tensors -> null, not a throw.
  assert.equal(SE.decodeDetector({}, meta), null);
  assert.equal(SE.decodeDetector({ hm: new Float32Array(4), reg: new Float32Array(4) }, meta), null);
});

function gradientImage(w, h) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    data[i] = Math.round(x / (w - 1) * 255);
    data[i + 1] = Math.round(y / (h - 1) * 255);
    data[i + 2] = 128; data[i + 3] = 255;
  }
  return { data, width: w, height: h };
}

test("warpQuad: identity quad reproduces the image, sub-quad maps corners", () => {
  const img = gradientImage(224, 320);
  const full = [{ x: 0, y: 0 }, { x: 224, y: 0 }, { x: 224, y: 320 }, { x: 0, y: 320 }];
  const out = SE.warpQuad(img, full);
  assert.deepEqual([out.width, out.height], [224, 320]);
  const px = (im, x, y) => [...im.data.subarray((y * im.width + x) * 4, (y * im.width + x) * 4 + 3)];
  assert.deepEqual(px(out, 0, 0), px(img, 0, 0));
  assert.deepEqual(px(out, 223, 319), px(img, 223, 319));
  assert.deepEqual(px(out, 100, 150), px(img, 100, 150));
  // Left-half quad stretched to full width: right edge becomes mid-gradient.
  const half = [{ x: 0, y: 0 }, { x: 112, y: 0 }, { x: 112, y: 320 }, { x: 0, y: 320 }];
  const stretched = SE.warpQuad(img, half);
  assert.ok(Math.abs(px(stretched, 223, 10)[0] - 128) <= 2, px(stretched, 223, 10));
  assert.throws(() => SE.warpQuad(img, [full[0], full[0], full[0], full[0]]), /degenerate/);
});

test("detectorTensor: letterbox padding and CHW 0..1 layout", () => {
  const img = gradientImage(800, 1000);
  const t = SE.detectorTensor(img);
  assert.deepEqual(t.dims, [1, 3, 480, 480]);
  assert.equal(t.data.length, 3 * 480 * 480);
  const plane = 480 * 480;
  assert.ok(Math.abs(t.data[0] - 114 / 255) < 1e-6, "left pad column");
  assert.ok(Math.abs(t.data[47] - 114 / 255) < 1e-6);
  // First image column at x=48: red ~0, green ~0 at top row.
  assert.ok(t.data[48] < 0.01 && t.data[plane + 48] < 0.01);
  assert.ok(Math.abs(t.data[2 * plane + 48] - 128 / 255) < 0.01, "blue channel");
  // Right edge of the image (x=48+384-1) is near-max red.
  assert.ok(t.data[431] > 0.98);
});

test("embedderTensor: ImageNet normalisation, resize when needed", () => {
  const solid = { data: new Uint8ClampedArray(224 * 320 * 4), width: 224, height: 320 };
  for (let i = 0; i < 224 * 320; i++) {
    solid.data[i * 4] = 255; solid.data[i * 4 + 1] = 0;
    solid.data[i * 4 + 2] = 128; solid.data[i * 4 + 3] = 255;
  }
  const t = SE.embedderTensor(solid);
  assert.deepEqual(t.dims, [1, 3, 320, 224]);
  const plane = 224 * 320;
  assert.ok(Math.abs(t.data[0] - (1 - 0.485) / 0.229) < 1e-5);
  assert.ok(Math.abs(t.data[plane] - (0 - 0.456) / 0.224) < 1e-5);
  assert.ok(Math.abs(t.data[2 * plane] - (128 / 255 - 0.406) / 0.225) < 1e-5);
  const small = SE.embedderTensor(gradientImage(50, 70));
  assert.equal(small.data.length, 3 * plane);
});

test("crop + centreCardRect geometry", () => {
  const img = gradientImage(100, 100);
  const crop = SE.cropImageData(img, { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual([crop.width, crop.height], [30, 40]);
  assert.equal(crop.data[0], img.data[(20 * 100 + 10) * 4]);
  assert.throws(() => SE.cropImageData(img, { x: 200, y: 0, width: 10, height: 10 }), /outside/);
  const r = SE.centreCardRect(900, 1200);
  assert.ok(Math.abs(r.width / r.height - 224 / 320) < 1e-9);
  assert.ok(Math.abs(r.x + r.width / 2 - 450) < 1e-9);
});

test("confidenceForEmbed: author-calibrated levels", () => {
  const m = (a, b) => [{ product_id: 1, similarity: a }, { product_id: 2, similarity: b }];
  assert.equal(SE.confidenceForEmbed(m(0.78, 0.55)).level, "high");
  assert.equal(SE.confidenceForEmbed(m(0.78, 0.75)).level, "medium"); // thin margin
  assert.equal(SE.confidenceForEmbed(m(0.63, 0.50)).level, "medium");
  assert.equal(SE.confidenceForEmbed(m(0.50, 0.47)).level, "low");
  assert.equal(SE.confidenceForEmbed([]).level, "none");
  const c = SE.confidenceForEmbed(m(0.85, 0.5));
  assert.ok(c.score > 0.9 && Math.abs(c.margin - 0.35) < 1e-9);
});

test("runtime guards: identify before init rejects, isReady false", async () => {
  assert.equal(SE.isReady(), false);
  await assert.rejects(() => SE.identify({}), /not initialised/);
});

test("chunked base64 decode: exact vs Buffer, whitespace/padding, yields", async () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (const n of [0, 1, 2, 3, 100, 100000]) {
    const raw = Buffer.from(Array.from({ length: n }, () => Math.floor(rnd() * 256)));
    const b64 = raw.toString("base64").replace(/(.{64})/g, "$1\n");
    const out = await SE.decodeBase64Chunked(new TextEncoder().encode(b64));
    assert.deepEqual(Buffer.from(out), raw, `n=${n}`);
  }
  // A multi-MB decode must let timers run between slices (no freeze).
  const raw = Buffer.alloc(3 * 1024 * 1024, 0x61);
  const b64 = new TextEncoder().encode(raw.toString("base64"));
  let timerFired = false;
  setTimeout(() => { timerFired = true; }, 0);
  const out = await SE.decodeBase64Chunked(b64);
  assert.equal(out.length, raw.length);
  assert.equal(timerFired, true);
});
