/* Kalun TCG Phase 2 embedding scanner — browser runtime (browser + Node
   tests for the pure parts). opencollect Apache-2.0 models: Grookey corner
   detector (480x480 letterbox -> centre/corner heatmaps, stride 4) +
   embed_v1_best embedder (224x320 -> 256-d cosine embedding), matched
   brute-force against our own int8 embedding index keyed by TCGplayer
   product_id. See SCANNER_PHASE2.md. Plain script: window.ScanEmbed in the
   browser, module.exports under Node.

   Detector decode (validated 2026-12-18 against the real model on 48
   composited catalogue cards — rotation/perspective/sleeve glare/harsh):
   hm class 0 ("full") peak cell + reg[0..1] subcell offset = card centre
   in cell units; reg[2..9] = corner offsets from centre in cell units
   (TL,TR,BR,BL, following the card's own orientation). The reg corners are
   only a prior (mean error 3.8% of card width); refining each corner to the
   khm channel peak within 9 cells + koff subcell offset cuts that to mean
   1.5% / median 0.7% / p90 3.7% of card width. No-card scenes peak at
   hm <= 0.03 and half-out-of-frame cards fire class 1 ("partial") instead,
   so a 0.3 score threshold cleanly separates real detections (observed
   min 0.55). Anything below threshold, or a geometrically implausible
   quad, returns null and the caller falls back to the guide crop. */
(function (global) {
  "use strict";

  var ORT_VERSION = "1.31.1";
  var ORT_CDN = "https://cdn.jsdelivr.net/npm/onnxruntime-web@" + ORT_VERSION + "/dist/";
  var DETECTOR_SIZE = 480;          // letterbox square
  var DETECTOR_GRID = 120;          // 480 / stride 4
  var DETECTOR_STRIDE = 4;
  var EMBED_W = 224, EMBED_H = 320; // embedder input (W x H)
  var EMBED_DIM = 256;
  var INDEX_MAGIC = "KTE1";
  var SCORE_THRESHOLD = 0.3;
  var REFINE_RADIUS = 9;            // cells around the reg corner prior
  var IMAGENET_MEAN = [0.485, 0.456, 0.406];
  var IMAGENET_STD = [0.229, 0.224, 0.225];
  var CARD_ASPECT = 224 / 320;      // width / height

  /* ---------------- embedding index (pure) ----------------
     Format: magic 'KTE1', u32 version, u32 count, u16 dim, u16 reserved,
     u32 productIds[count], f32 scales[count], int8 data[count*dim]
     row-major (little-endian). Cosine = dot(unit query, int8 * scale);
     rows are stored pre-normalised, so dequantised row norm ~= 1. */
  function parseEmbedIndex(buffer) {
    var bytes = buffer instanceof Uint8Array ? buffer
      : new Uint8Array(buffer instanceof ArrayBuffer ? buffer : buffer.buffer,
          buffer.byteOffset || 0, buffer.byteLength);
    if (bytes.byteLength < 16) throw new Error("embed index: too small");
    var magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic !== INDEX_MAGIC) throw new Error("embed index: bad magic " + magic);
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var version = dv.getUint32(4, true);
    var count = dv.getUint32(8, true);
    var dim = dv.getUint16(12, true);
    var expected = 16 + count * 4 + count * 4 + count * dim;
    if (bytes.byteLength < expected)
      throw new Error("embed index: truncated (" + bytes.byteLength + " < " + expected + ")");
    // Copy out of the source buffer so alignment is guaranteed and the
    // (large) download buffer can be released.
    var idsOff = 16, scalesOff = idsOff + count * 4, dataOff = scalesOff + count * 4;
    var productIds = new Uint32Array(count);
    var scales = new Float32Array(count);
    for (var i = 0; i < count; i++) {
      productIds[i] = dv.getUint32(idsOff + i * 4, true);
      scales[i] = dv.getFloat32(scalesOff + i * 4, true);
    }
    var data = new Int8Array(count * dim);
    data.set(new Int8Array(bytes.buffer, bytes.byteOffset + dataOff, count * dim));
    return { version: version, count: count, dim: dim,
             productIds: productIds, scales: scales, data: data };
  }

  /* Top-N cosine matches. queryVec need not be unit length. Returns
     [{product_id, similarity}] sorted by similarity descending. */
  function searchEmbedIndex(index, queryVec, topN) {
    topN = Math.max(1, Math.min(topN || 5, index.count));
    var dim = index.dim, data = index.data, scales = index.scales;
    var q = new Float32Array(dim), norm = 0, i, j;
    for (j = 0; j < dim; j++) { q[j] = queryVec[j] || 0; norm += q[j] * q[j]; }
    norm = Math.sqrt(norm);
    if (!norm) return [];
    for (j = 0; j < dim; j++) q[j] /= norm;
    var best = []; // kept sorted desc, length <= topN
    for (i = 0; i < index.count; i++) {
      var base = i * dim, dot = 0;
      for (j = 0; j < dim; j++) dot += q[j] * data[base + j];
      var sim = dot * scales[i];
      if (best.length < topN || sim > best[best.length - 1].similarity) {
        var entry = { product_id: index.productIds[i], similarity: sim };
        var at = best.length;
        while (at > 0 && best[at - 1].similarity < sim) at--;
        best.splice(at, 0, entry);
        if (best.length > topN) best.length = topN;
      }
    }
    return best;
  }

  /* Confidence from absolute similarity + margin over the runner-up.
     Author-reported real-photo numbers: correct match ~0.76, wrong
     usually 0.42-0.53. Simulated queries score far higher (~0.98), so
     these thresholds are set for real photos, not the simulator. */
  function confidenceForEmbed(matches) {
    if (!matches || !matches.length)
      return { level: "none", score: 0, similarity: 0, margin: 0 };
    var sim = matches[0].similarity;
    var margin = matches.length > 1 ? sim - matches[1].similarity : sim;
    var level = sim >= 0.72 && margin >= 0.08 ? "high"
      : sim >= 0.60 ? "medium" : "low";
    var score = Math.max(0, Math.min(1, (sim - 0.45) / 0.4));
    return { level: level, score: score, similarity: sim, margin: margin };
  }

  /* ---------------- detector decode (pure) ---------------- */

  function letterboxMeta(srcW, srcH, size) {
    size = size || DETECTOR_SIZE;
    var scale = Math.min(size / srcW, size / srcH);
    return { scale: scale, size: size, srcW: srcW, srcH: srcH,
             offsetX: Math.floor((size - Math.round(srcW * scale)) / 2),
             offsetY: Math.floor((size - Math.round(srcH * scale)) / 2) };
  }

  // Accept ORT tensors ({data, dims}), {data}, or bare typed arrays.
  function tensorData(t) { return t && t.data ? t.data : t; }

  /* outputs: {hm, reg, khm, koff} with shapes [1,2,120,120],
     [1,10,120,120], [1,4,120,120], [1,8,120,120] (channel-major).
     meta: from letterboxMeta(). Returns {quad:[{x,y}x4 TL,TR,BR,BL in
     source px], score, centre:{x,y}} or null. */
  function decodeDetector(outputs, meta, opts) {
    opts = opts || {};
    var threshold = opts.scoreThreshold != null ? opts.scoreThreshold : SCORE_THRESHOLD;
    var radius = opts.refineRadius != null ? opts.refineRadius : REFINE_RADIUS;
    var G = DETECTOR_GRID, plane = G * G;
    var hm = tensorData(outputs.hm), reg = tensorData(outputs.reg);
    var khm = tensorData(outputs.khm), koff = tensorData(outputs.koff);
    if (!hm || !reg || hm.length < 2 * plane || reg.length < 10 * plane) return null;

    // Class 0 ("full") peak.
    var peak = -Infinity, peakIdx = -1;
    for (var i = 0; i < plane; i++) if (hm[i] > peak) { peak = hm[i]; peakIdx = i; }
    if (!(peak >= threshold)) return null;
    var cellX = peakIdx % G, cellY = (peakIdx / G) | 0;
    var cx = cellX + reg[peakIdx];              // centre, cell units
    var cy = cellY + reg[plane + peakIdx];

    var quad = [];
    for (var k = 0; k < 4; k++) {
      var px = cx + reg[(2 + 2 * k) * plane + peakIdx];
      var py = cy + reg[(3 + 2 * k) * plane + peakIdx];
      // Refine to the khm peak near the reg prior, + koff subcell offset.
      if (khm && koff && khm.length >= 4 * plane && koff.length >= 8 * plane) {
        var x0 = Math.max(0, Math.round(px) - radius), x1 = Math.min(G - 1, Math.round(px) + radius);
        var y0 = Math.max(0, Math.round(py) - radius), y1 = Math.min(G - 1, Math.round(py) + radius);
        var best = -Infinity, bx = -1, by = -1;
        for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) {
          var v = khm[k * plane + y * G + x];
          if (v > best) { best = v; bx = x; by = y; }
        }
        if (bx >= 0 && best > 0) {
          px = bx + koff[(2 * k) * plane + by * G + bx];
          py = by + koff[(2 * k + 1) * plane + by * G + bx];
        }
      }
      quad.push({ x: (px * DETECTOR_STRIDE - meta.offsetX) / meta.scale,
                  y: (py * DETECTOR_STRIDE - meta.offsetY) / meta.scale });
    }
    if (!quadIsPlausible(quad, meta)) return null;
    return { quad: quad, score: peak,
             centre: { x: (cx * DETECTOR_STRIDE - meta.offsetX) / meta.scale,
                       y: (cy * DETECTOR_STRIDE - meta.offsetY) / meta.scale } };
  }

  /* Reject garbage quads even at high score: convex, sane area, card-like
     aspect. Corners may sit slightly outside the frame (clamped later by
     the warp's edge sampling), but not wildly. */
  function quadIsPlausible(quad, meta) {
    var i, cross = 0;
    for (i = 0; i < 4; i++) {
      var a = quad[i], b = quad[(i + 1) % 4], c = quad[(i + 2) % 4];
      var z = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (z === 0) return false;
      if (cross === 0) cross = Math.sign(z);
      else if (Math.sign(z) !== cross) return false; // concave / bow-tie
      if (a.x < -0.25 * meta.srcW || a.x > 1.25 * meta.srcW ||
          a.y < -0.25 * meta.srcH || a.y > 1.25 * meta.srcH) return false;
    }
    var area = 0;
    for (i = 0; i < 4; i++) {
      var p = quad[i], q = quad[(i + 1) % 4];
      area += p.x * q.y - q.x * p.y;
    }
    area = Math.abs(area) / 2;
    var frame = meta.srcW * meta.srcH;
    if (area < 0.02 * frame || area > 1.05 * frame) return false;
    function edge(p, q) { return Math.hypot(q.x - p.x, q.y - p.y); }
    var w = (edge(quad[0], quad[1]) + edge(quad[3], quad[2])) / 2;
    var h = (edge(quad[1], quad[2]) + edge(quad[0], quad[3])) / 2;
    if (!w || !h) return false;
    var aspect = w / h;
    return aspect > 0.4 && aspect < 1.15;
  }

  /* ---------------- image helpers (pure, ImageData-shaped) ----------------
     All take/return {data: Uint8ClampedArray RGBA, width, height}. */

  function sampleBilinear(img, x, y, out, o) {
    var w = img.width, h = img.height, d = img.data;
    x = Math.max(0, Math.min(w - 1, x));
    y = Math.max(0, Math.min(h - 1, y));
    var x0 = Math.floor(x), y0 = Math.floor(y);
    var x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    var fx = x - x0, fy = y - y0;
    var i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
    var i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
    for (var c = 0; c < 3; c++) {
      out[o + c] = (d[i00 + c] * (1 - fx) + d[i10 + c] * fx) * (1 - fy)
                 + (d[i01 + c] * (1 - fx) + d[i11 + c] * fx) * fy;
    }
    out[o + 3] = 255;
  }

  function resizeImageData(img, dw, dh) {
    var out = new Uint8ClampedArray(dw * dh * 4);
    var sx = img.width / dw, sy = img.height / dh;
    for (var y = 0; y < dh; y++)
      for (var x = 0; x < dw; x++)
        sampleBilinear(img, (x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5, out, (y * dw + x) * 4);
    return { data: out, width: dw, height: dh };
  }

  function cropImageData(img, rect) {
    var rw = rect.width != null ? rect.width : rect.w;
    var rh = rect.height != null ? rect.height : rect.h;
    var x0 = Math.max(0, Math.floor(rect.x)), y0 = Math.max(0, Math.floor(rect.y));
    var x1 = Math.min(img.width, Math.ceil(rect.x + rw));
    var y1 = Math.min(img.height, Math.ceil(rect.y + rh));
    if (x1 <= x0 || y1 <= y0) throw new Error("crop outside image");
    var w = x1 - x0, h = y1 - y0, out = new Uint8ClampedArray(w * h * 4);
    for (var y = 0; y < h; y++)
      out.set(img.data.subarray(((y0 + y) * img.width + x0) * 4,
                                ((y0 + y) * img.width + x1) * 4), y * w * 4);
    return { data: out, width: w, height: h };
  }

  /* Homography mapping dst rect corners (0,0),(W,0),(W,H),(0,H) to the
     source quad. Solved as an 8x8 linear system (Gaussian elimination). */
  function homographyRectToQuad(quad, W, H) {
    var dst = [[0, 0], [W, 0], [W, H], [0, H]], A = [], b = [], i;
    for (i = 0; i < 4; i++) {
      var x = dst[i][0], y = dst[i][1], u = quad[i].x, v = quad[i].y;
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    for (var col = 0; col < 8; col++) {
      var piv = col;
      for (i = col + 1; i < 8; i++) if (Math.abs(A[i][col]) > Math.abs(A[piv][col])) piv = i;
      if (Math.abs(A[piv][col]) < 1e-12) return null;
      var t = A[col]; A[col] = A[piv]; A[piv] = t;
      var tb = b[col]; b[col] = b[piv]; b[piv] = tb;
      for (i = 0; i < 8; i++) {
        if (i === col) continue;
        var f = A[i][col] / A[col][col];
        for (var j = col; j < 8; j++) A[i][j] -= f * A[col][j];
        b[i] -= f * b[col];
      }
    }
    return A.map(function (row, i2) { return b[i2] / row[i2]; });
  }

  /* Perspective-warp the quad region to an upright outW x outH card image
     (default 224x320, the embedder input). Bilinear, edge-clamped. */
  function warpQuad(img, quad, outW, outH) {
    outW = outW || EMBED_W; outH = outH || EMBED_H;
    var m = homographyRectToQuad(quad, outW, outH);
    if (!m) throw new Error("warp: degenerate quad");
    var out = new Uint8ClampedArray(outW * outH * 4);
    for (var y = 0; y < outH; y++) for (var x = 0; x < outW; x++) {
      var px = x + 0.5, py = y + 0.5;
      var den = m[6] * px + m[7] * py + 1;
      var sx = (m[0] * px + m[1] * py + m[2]) / den;
      var sy = (m[3] * px + m[4] * py + m[5]) / den;
      sampleBilinear(img, sx - 0.5, sy - 0.5, out, (y * outW + x) * 4);
    }
    return { data: out, width: outW, height: outH };
  }

  /* Detector input tensor: letterboxed 480x480, RGB 0..1, CHW.
     Returns {data: Float32Array, dims:[1,3,480,480], meta}. */
  function detectorTensor(img) {
    var meta = letterboxMeta(img.width, img.height);
    var nw = Math.round(img.width * meta.scale), nh = Math.round(img.height * meta.scale);
    var small = resizeImageData(img, nw, nh);
    var size = DETECTOR_SIZE, plane = size * size;
    var data = new Float32Array(3 * plane);
    var pad = 114 / 255;
    data.fill(pad);
    for (var y = 0; y < nh; y++) for (var x = 0; x < nw; x++) {
      var s = (y * nw + x) * 4, d = (y + meta.offsetY) * size + (x + meta.offsetX);
      data[d] = small.data[s] / 255;
      data[plane + d] = small.data[s + 1] / 255;
      data[2 * plane + d] = small.data[s + 2] / 255;
    }
    return { data: data, dims: [1, 3, size, size], meta: meta };
  }

  /* Embedder input tensor: 224x320, RGB ImageNet-normalised, CHW.
     Resizes first if the input is not already 224x320. */
  function embedderTensor(img) {
    var card = (img.width === EMBED_W && img.height === EMBED_H)
      ? img : resizeImageData(img, EMBED_W, EMBED_H);
    var plane = EMBED_W * EMBED_H, data = new Float32Array(3 * plane);
    for (var i = 0; i < plane; i++) for (var c = 0; c < 3; c++)
      data[c * plane + i] = (card.data[i * 4 + c] / 255 - IMAGENET_MEAN[c]) / IMAGENET_STD[c];
    return { data: data, dims: [1, 3, EMBED_H, EMBED_W] };
  }

  /* Centre card-aspect crop rect (guide-crop fallback geometry). */
  function centreCardRect(w, h, fill) {
    fill = fill || 0.92;
    var cw = Math.min(w * fill, h * fill * CARD_ASPECT);
    var ch = cw / CARD_ASPECT;
    return { x: (w - cw) / 2, y: (h - ch) / 2, width: cw, height: ch };
  }

  /* ---------------- browser runtime ----------------
     Two phases, split after the 2026-12-18 mobile freeze: the old code
     ran EVERYTHING idle after sign-in on any page — ORT WebGPU bundle,
     33 MB of parallel downloads buffered + copied, a synchronous
     atob/charCode loop over the 9 MB base64 index, then both model
     sessions in parallel — and repeated the decode + session creation
     on every reload even when fully cached. On a phone that is a
     multi-second main-thread block plus a few hundred MB of transient
     copies: the site froze.
     Phase 1 ensureDownloaded(): background download ONLY. Sequential
     (one file at a time), streamed into Cache Storage as a Blob (no
     concat copy, no slice copy), progress throttled, buffers dropped
     as soon as each file lands. No script execution, no decode, no
     sessions — safe idle after sign-in on any page. A file is cached
     only once complete and size-checked, so a killed/frozen tab
     leaves at most one partial file to re-download; completed files
     are reused.
     Phase 2 init(): activation, called only when Scan opens. Loads
     ORT (WASM only — the WebGPU/JSEP build is ~29.5 MB and its shader
     compile can stall a phone GPU driver; WASM is ~14.9 MB and
     predictable), creates sessions one at a time releasing each model
     buffer before the next, and decodes the index in yielded chunks
     (then caches the decoded index so later Scan opens skip
     base64+gzip entirely). */

  var ORT_RUNTIME_FILES = [
    { name: "ort.wasm.min.js", bytes: 53796 },
    { name: "ort-wasm-simd-threaded.mjs", bytes: 24738 },
    { name: "ort-wasm-simd-threaded.wasm", bytes: 14848852 }
  ];
  var ORT_RUNTIME_BYTES = ORT_RUNTIME_FILES.reduce(function (a, f) { return a + f.bytes; }, 0);

  var runtime = { ready: false, ort: null, detector: null, embedder: null,
                  index: null, provider: null, manifest: null,
                  downloadedVersion: null, initPromise: null, downloadPromise: null };

  /* Yield to the main thread so taps/scroll/paint interleave with any
     chunked work. scheduler.yield where available, else a macrotask. */
  function yieldToMain() {
    if (typeof scheduler !== "undefined" && scheduler.yield) return scheduler.yield();
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }

  var B64_TABLE = null;
  function b64Table() {
    if (B64_TABLE) return B64_TABLE;
    var t = new Int8Array(256).fill(-1);
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (var i = 0; i < chars.length; i++) t[chars.charCodeAt(i)] = i;
    B64_TABLE = t;
    return t;
  }

  /* Base64-decode bytes (Uint8Array/ArrayBuffer of ASCII) in slices,
     yielding between slices so a 9 MB index never blocks the main
     thread in one synchronous loop (the old atob + charCodeAt loop
     did exactly that). Whitespace and padding tolerated. */
  function decodeBase64Chunked(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    var table = b64Table();
    var out = new Uint8Array(Math.ceil(bytes.length * 3 / 4) + 3);
    var o = 0, acc = 0, accBits = 0, i = 0;
    var SLICE = 1 << 18; // 256K input bytes per slice (~ms of work)
    function step() {
      var end = Math.min(bytes.length, i + SLICE);
      for (; i < end; i++) {
        var v = table[bytes[i]];
        if (v < 0) continue; // whitespace / padding / newline
        acc = (acc << 6) | v; accBits += 6;
        if (accBits >= 8) {
          accBits -= 8;
          out[o++] = (acc >> accBits) & 0xff;
        }
      }
      if (i < bytes.length) return yieldToMain().then(step);
      return out.subarray(0, o);
    }
    return Promise.resolve().then(step);
  }

  function loadOrt() {
    if (runtime.ort) return Promise.resolve(runtime.ort);
    if (typeof document === "undefined")
      return Promise.reject(new Error("ScanEmbed runtime needs a browser"));
    // WASM only, deliberately: no WebGPU bundle, no shader compile.
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = ORT_CDN + "ort.wasm.min.js";
      s.onload = function () {
        var ort = global.ort;
        if (!ort) return reject(new Error("onnxruntime-web failed to initialise"));
        ort.env.wasm.wasmPaths = ORT_CDN;
        ort.env.wasm.numThreads = global.crossOriginIsolated
          ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
        runtime.ort = ort;
        resolve(ort);
      };
      s.onerror = function () { reject(new Error("failed to load " + s.src)); };
      document.head.appendChild(s);
    });
  }

  /* Progress plumbing: overall byte counts across all files, emitted
     at most every 200 ms (plus a forced final emit) so download
     chunks never turn into a render-per-chunk storm. */
  function makeProgress(onProgress, overallTotal) {
    var loadedBy = {}, lastEmit = 0;
    function emit(file, fromCache, force) {
      var now = Date.now();
      if (!force && now - lastEmit < 200) return;
      lastEmit = now;
      var overall = 0;
      for (var k in loadedBy) overall += loadedBy[k];
      if (onProgress) onProgress({ file: file, loaded: loadedBy[file] || 0,
        total: overallTotal, fromCache: !!fromCache,
        overallLoaded: Math.min(overall, overallTotal), overallTotal: overallTotal });
    }
    return {
      update: function (file, loaded, fromCache) {
        loadedBy[file] = loaded; emit(file, fromCache, false);
      },
      done: function (file, loaded, fromCache) {
        loadedBy[file] = loaded; emit(file, fromCache, true);
      }
    };
  }

  function cacheNameFor(manifest) { return "kalun-scan-embed-" + manifest.version; }

  /* Stream a response body, reporting progress. keep=true collects
     chunks into a Blob (parts referenced, not concatenated/copied);
     keep=false discards chunks as they arrive (HTTP-cache warm-up). */
  function streamBody(res, keep, report) {
    if (!res.body || !res.body.getReader) {
      return res.arrayBuffer().then(function (buf) {
        report(buf.byteLength);
        return { bytes: buf.byteLength, blob: keep ? new Blob([buf]) : null };
      });
    }
    var reader = res.body.getReader(), chunks = keep ? [] : null, loaded = 0;
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) return { bytes: loaded, blob: keep ? new Blob(chunks) : null };
        if (keep) chunks.push(r.value);
        loaded += r.value.byteLength;
        report(loaded);
        return pump();
      });
    }
    return pump();
  }

  /* Download one file into Cache Storage (sequential caller). Cache
     hit = size check via Blob.size only, body never read into memory.
     A size-mismatched cached entry (partial/corrupt) is evicted and
     re-downloaded. The cache write happens only after the full body
     arrived and matched its expected size, so an interrupted download
     never poisons the cache. Resolves {bytes, fromCache, cached}. */
  function downloadToCache(cache, file, url, expectedBytes, progress) {
    function report(loaded, fromCache) { progress.update(file, loaded, fromCache); }
    return cache.match(url).then(function (hit) {
      if (hit) return hit.blob().then(function (blob) {
        if (!expectedBytes || blob.size === expectedBytes) {
          progress.done(file, blob.size, true);
          return { bytes: blob.size, fromCache: true, cached: true };
        }
        return cache.delete(url).then(function () { return download(); });
      });
      return download();
    });
    function download() {
      return fetch(url).then(function (res) {
        if (!res.ok) throw new Error(file + ": HTTP " + res.status);
        return streamBody(res, true, function (loaded) { report(loaded, false); });
      }).then(function (got) {
        if (expectedBytes && got.bytes !== expectedBytes)
          throw new Error(file + ": size " + got.bytes + " != expected " + expectedBytes);
        progress.done(file, got.bytes, false);
        return cache.put(url, new Response(got.blob, {
          headers: { "content-length": String(got.bytes),
                     "content-type": "application/octet-stream" }
        })).then(function () {
          return { bytes: got.bytes, fromCache: false, cached: true };
        }).catch(function () {
          // Quota etc.: download still counts; activation re-fetches.
          return { bytes: got.bytes, fromCache: false, cached: false };
        });
      });
    }
  }

  /* Warm the browser HTTP cache for the ORT runtime files without
     executing or retaining them (streamed and discarded). Best
     effort: a failure here just means activation downloads them. */
  function warmOrtRuntime(progress) {
    var doneBytes = 0;
    function next(i) {
      if (i >= ORT_RUNTIME_FILES.length) {
        progress.done("runtime", ORT_RUNTIME_BYTES, false);
        return Promise.resolve();
      }
      var f = ORT_RUNTIME_FILES[i];
      return fetch(ORT_CDN + f.name).then(function (res) {
        if (!res.ok) throw new Error("runtime: HTTP " + res.status);
        return streamBody(res, false, function (loaded) {
          progress.update("runtime", doneBytes + loaded, false);
        });
      }).then(function (got) {
        doneBytes += got.bytes;
        return yieldToMain().then(function () { return next(i + 1); });
      });
    }
    return next(0).catch(function () {
      progress.done("runtime", ORT_RUNTIME_BYTES, false);
    });
  }

  function manifestTotal(manifest) {
    var f = manifest.files;
    return (f.detector.bytes || 0) + (f.embedder.bytes || 0) +
           (f.index.bytes || 0) + ORT_RUNTIME_BYTES;
  }

  /* Phase 1: background download only. Sequential, streamed to Cache
     Storage, nothing executed/decoded/retained. Safe idle after
     sign-in. Resolves {downloaded:true} or {deferred:true} when Cache
     Storage is unavailable (activation then fetches directly, so we
     never download 48 MB just to throw it away). */
  function ensureDownloaded(manifest, onProgress) {
    if (runtime.downloadedVersion === manifest.version)
      return Promise.resolve({ downloaded: true, fromCache: true });
    if (runtime.downloadPromise) return runtime.downloadPromise;
    if (typeof caches === "undefined")
      return Promise.resolve({ deferred: true });
    var files = manifest.files;
    var progress = makeProgress(onProgress, manifestTotal(manifest));
    runtime.downloadPromise = caches.open(cacheNameFor(manifest)).then(function (cache) {
      var indexDone = 0;
      var parts = (files.index.parts && files.index.parts.length)
        ? files.index.parts : [files.index.url];
      function nextPart(i) {
        if (i >= parts.length) {
          if (files.index.bytes && indexDone !== files.index.bytes) {
            // Corrupt/partial index set: evict parts so the retry is clean.
            return Promise.all(parts.map(function (u) { return cache.delete(u); }))
              .then(function () {
                throw new Error("index: size " + indexDone +
                  " != expected " + files.index.bytes);
              });
          }
          progress.done("index", indexDone, false);
          return Promise.resolve();
        }
        // Per-part progress rolls into the cumulative index total.
        var partProgress = {
          update: function (file, loaded, fromCache) {
            progress.update("index", indexDone + loaded, fromCache);
          },
          done: function () {}
        };
        return downloadToCache(cache, "index", parts[i], 0, partProgress)
          .then(function (got) {
            indexDone += got.bytes;
            progress.update("index", indexDone, got.fromCache);
            return yieldToMain().then(function () { return nextPart(i + 1); });
          });
      }
      return downloadToCache(cache, "detector", files.detector.url,
          files.detector.bytes || 0, progress)
        .then(function () { return yieldToMain(); })
        .then(function () {
          return downloadToCache(cache, "embedder", files.embedder.url,
            files.embedder.bytes || 0, progress);
        })
        .then(function () { return yieldToMain(); })
        .then(function () { return nextPart(0); })
        .then(function () { return warmOrtRuntime(progress); })
        .then(function () {
          runtime.downloadedVersion = manifest.version;
          return { downloaded: true };
        });
    }).then(function (result) {
      runtime.downloadPromise = null;
      return result;
    }, function (err) {
      runtime.downloadPromise = null;
      throw err;
    });
    return runtime.downloadPromise;
  }

  /* Read one cached (or freshly fetched) file as an ArrayBuffer.
     Activation only — one file in memory at a time, caller drops it. */
  function readFileBuffer(cache, url) {
    function fromResponse(res) { return res.arrayBuffer(); }
    if (!cache) return fetch(url).then(function (res) {
      if (!res.ok) throw new Error(url + ": HTTP " + res.status);
      return fromResponse(res);
    });
    return cache.match(url).then(function (hit) {
      if (hit) return fromResponse(hit);
      return fetch(url).then(function (res) {
        if (!res.ok) throw new Error(url + ": HTTP " + res.status);
        var copy = res.clone();
        return fromResponse(res).then(function (buf) {
          return cache.put(url, copy).catch(function () {})
            .then(function () { return buf; });
        });
      });
    });
  }

  function decodedIndexKey(manifest) {
    return "/scan-embed-index.decoded-" + manifest.version;
  }

  /* Index buffer for activation: decoded cache if present; else read
     the base64 parts one at a time, decode in yielded chunks, gunzip,
     and cache the decoded bytes so the next Scan open skips all of
     that. A decode/parse failure evicts the cached parts + decoded
     copy and retries the download once (partial-download recovery). */
  function loadIndex(cache, manifest, progress, retried) {
    var spec = manifest.files.index;
    function parseAndKeep(buf) {
      var parsed = parseEmbedIndex(buf);
      return parsed;
    }
    function decodeFromParts() {
      if (spec.encoding !== "gzip-base64")
        return readFileBuffer(cache, spec.url).then(parseAndKeep);
      var parts = (spec.parts && spec.parts.length) ? spec.parts : [spec.url];
      var bufs = [], totalLen = 0;
      function nextPart(i) {
        if (i >= parts.length) return Promise.resolve();
        return readFileBuffer(cache, parts[i]).then(function (buf) {
          bufs.push(new Uint8Array(buf)); totalLen += buf.byteLength;
          return yieldToMain().then(function () { return nextPart(i + 1); });
        });
      }
      return nextPart(0).then(function () {
        // Join parts (9 MB) — the one unavoidable copy; parts dropped
        // immediately after, decode output is a separate 6.8 MB.
        var joined = new Uint8Array(totalLen), at = 0;
        bufs.forEach(function (b) { joined.set(b, at); at += b.byteLength; });
        bufs = null;
        return decodeBase64Chunked(joined).then(function (gz) {
          joined = null;
          var stream = new Blob([gz]).stream()
            .pipeThrough(new DecompressionStream("gzip"));
          return new Response(stream).arrayBuffer();
        });
      }).then(function (raw) {
        var parsed = parseAndKeep(raw);
        if (cache) {
          // Fire-and-forget decoded cache; quota failure is fine.
          cache.put(decodedIndexKey(manifest), new Response(raw, {
            headers: { "content-length": String(raw.byteLength),
                       "content-type": "application/octet-stream" }
          })).catch(function () {});
        }
        return parsed;
      });
    }
    var attempt = cache
      ? cache.match(decodedIndexKey(manifest)).then(function (hit) {
          if (!hit) return decodeFromParts();
          return hit.arrayBuffer().then(parseAndKeep);
        })
      : decodeFromParts();
    return attempt.catch(function (err) {
      if (retried || !cache) throw err;
      var parts = (spec.parts && spec.parts.length) ? spec.parts : [spec.url];
      runtime.downloadedVersion = null;
      return Promise.all(parts.concat([decodedIndexKey(manifest)])
          .map(function (u) { return cache.delete(u); }))
        .then(function () { return ensureDownloaded(manifest, progress); })
        .then(function () { return loadIndex(cache, manifest, progress, true); });
    });
  }

  function createSession(ort, buffer) {
    runtime.provider = "wasm";
    return ort.InferenceSession.create(buffer, { executionProviders: ["wasm"] });
  }

  /* Phase 2: activation. Call when Scan opens (not idle after
     sign-in). Downloads first if needed, then sequentially: ORT
     script, detector session, embedder session, index — yielding
     between steps and releasing each source buffer before the next,
     so peak memory and main-thread block stay bounded. */
  function init(manifest, onProgress) {
    if (runtime.ready && runtime.manifest === manifest) return Promise.resolve(runtime);
    if (runtime.initPromise) return runtime.initPromise;
    var files = manifest.files;
    runtime.initPromise = ensureDownloaded(manifest, onProgress)
      .then(function () { return yieldToMain(); })
      .then(function () { return loadOrt(); })
      .then(function (ort) {
        var openCache = typeof caches !== "undefined"
          ? caches.open(cacheNameFor(manifest)).catch(function () { return null; })
          : Promise.resolve(null);
        return openCache.then(function (cache) {
          return readFileBuffer(cache, files.detector.url)
            .then(function (buf) {
              return createSession(ort, buf).then(function (session) {
                runtime.detector = session; buf = null;
              });
            })
            .then(function () { return yieldToMain(); })
            .then(function () { return readFileBuffer(cache, files.embedder.url); })
            .then(function (buf) {
              return createSession(ort, buf).then(function (session) {
                runtime.embedder = session; buf = null;
              });
            })
            .then(function () { return yieldToMain(); })
            .then(function () { return loadIndex(cache, manifest, onProgress, false); })
            .then(function (index) { runtime.index = index; });
        });
      })
      .then(function () {
        runtime.manifest = manifest;
        runtime.ready = true;
        runtime.initPromise = null;
        return runtime;
      }, function (err) {
        runtime.initPromise = null;
        runtime.ready = false;
        throw err;
      });
    return runtime.initPromise;
  }

  function isReady() { return runtime.ready; }

  /* Drop cached scanner data for a manifest version (storage eviction /
     model bump). */
  function clearCache(version) {
    if (typeof caches === "undefined") return Promise.resolve(false);
    return caches.delete("kalun-scan-embed-" + version);
  }

  function toImageData(source) {
    if (source && source.data && source.width && source.height &&
        source.data.length === source.width * source.height * 4)
      return Promise.resolve(source); // already ImageData-shaped
    var MAX = 2048;
    function draw(bitmap) {
      var scale = Math.min(1, MAX / Math.max(bitmap.width, bitmap.height));
      var w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
      var canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      var ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0, w, h);
      return ctx.getImageData(0, 0, w, h);
    }
    if (typeof Blob !== "undefined" && source instanceof Blob)
      return createImageBitmap(source).then(draw);
    return Promise.resolve(draw(source)); // ImageBitmap / img / canvas
  }

  /* Warp helper for canvas-based callers: returns a 224x320 canvas. */
  function warpQuadToCanvas(source, quad, outW, outH) {
    return toImageData(source).then(function (img) {
      var warped = warpQuad(img, quad, outW, outH);
      var canvas = document.createElement("canvas");
      canvas.width = warped.width; canvas.height = warped.height;
      canvas.getContext("2d").putImageData(
        new ImageData(warped.data, warped.width, warped.height), 0, 0);
      return canvas;
    });
  }

  /* Identify a card photo. photoSource: Blob/File, ImageBitmap, img,
     canvas, or ImageData-shaped. cropRect (optional, source px
     {x,y,width,height}) is the on-screen guide rectangle: used only if
     the detector finds no card. Resolves {matches:[{product_id,
     similarity}] (topN, default 5), confidence, quad|null, detectorScore,
     source:"detector"|"guide-crop"|"centre-crop", provider, timings}.
     Rejects if init() has not completed or inference fails. Never
     auto-adds anything — matches are suggestions for the sheet. */
  function identify(photoSource, cropRect, opts) {
    opts = opts || {};
    if (!runtime.ready) return Promise.reject(new Error("ScanEmbed not initialised"));
    var ort = runtime.ort, t0 = performance.now(), timings = {};
    return toImageData(photoSource).then(function (img) {
      var dt = detectorTensor(img);
      var feeds = {};
      feeds[runtime.detector.inputNames[0]] =
        new ort.Tensor("float32", dt.data, dt.dims);
      return runtime.detector.run(feeds).then(function (out) {
        timings.detectMs = performance.now() - t0;
        var names = runtime.detector.outputNames;
        var outputs = {};
        names.forEach(function (n) { outputs[n] = out[n]; });
        var det = decodeDetector(outputs, dt.meta, opts);
        var card, source, cardHi = null;
        if (det) {
          card = warpQuad(img, det.quad); source = "detector";
          /* High-res straightened card for the OCR/symbol tie-breaker
             (number text is ~8px at embedder size, unreadable). */
          if (opts.wantCardCanvas) cardHi = warpQuad(img, det.quad, 700, 980);
        }
        else if (cropRect) {
          card = resizeImageData(cropImageData(img, cropRect), EMBED_W, EMBED_H);
          source = "guide-crop";
          if (opts.wantCardCanvas)
            cardHi = resizeImageData(cropImageData(img, cropRect), 700, 980);
        } else {
          card = resizeImageData(
            cropImageData(img, centreCardRect(img.width, img.height)), EMBED_W, EMBED_H);
          source = "centre-crop";
          if (opts.wantCardCanvas)
            cardHi = resizeImageData(
              cropImageData(img, centreCardRect(img.width, img.height)), 700, 980);
        }
        var et = embedderTensor(card);
        var efeeds = {};
        efeeds[runtime.embedder.inputNames[0]] =
          new ort.Tensor("float32", et.data, et.dims);
        var t1 = performance.now();
        return runtime.embedder.run(efeeds).then(function (eout) {
          timings.embedMs = performance.now() - t1;
          var vec = eout[runtime.embedder.outputNames[0]].data;
          var t2 = performance.now();
          var matches = searchEmbedIndex(runtime.index, vec, opts.topN || 5);
          timings.searchMs = performance.now() - t2;
          timings.totalMs = performance.now() - t0;
          // App contract: resolves the matches array; diagnostics ride
          // along as properties so callers can log quad/source/timings.
          matches.confidence = confidenceForEmbed(matches);
          matches.quad = det ? det.quad : null;
          matches.detectorScore = det ? det.score : 0;
          matches.source = source;
          matches.provider = runtime.provider;
          matches.timings = timings;
          if (cardHi && typeof document !== "undefined") {
            var cc = document.createElement("canvas");
            cc.width = cardHi.width; cc.height = cardHi.height;
            cc.getContext("2d").putImageData(
              new ImageData(cardHi.data, cardHi.width, cardHi.height), 0, 0);
            matches.cardCanvas = cc;
          }
          return matches;
        });
      });
    });
  }

  var api = {
    ORT_VERSION: ORT_VERSION, ORT_CDN: ORT_CDN,
    DETECTOR_SIZE: DETECTOR_SIZE, EMBED_W: EMBED_W, EMBED_H: EMBED_H,
    EMBED_DIM: EMBED_DIM, SCORE_THRESHOLD: SCORE_THRESHOLD,
    parseEmbedIndex: parseEmbedIndex,
    searchEmbedIndex: searchEmbedIndex,
    confidenceForEmbed: confidenceForEmbed,
    letterboxMeta: letterboxMeta,
    decodeDetector: decodeDetector,
    warpQuad: warpQuad,
    warpQuadToCanvas: warpQuadToCanvas,
    detectorTensor: detectorTensor,
    embedderTensor: embedderTensor,
    resizeImageData: resizeImageData,
    cropImageData: cropImageData,
    centreCardRect: centreCardRect,
    init: init, ensureDownloaded: ensureDownloaded, isReady: isReady,
    decodeBase64Chunked: decodeBase64Chunked, yieldToMain: yieldToMain,
    ORT_RUNTIME_BYTES: ORT_RUNTIME_BYTES,
    clearCache: clearCache, identify: identify
  };
  global.ScanEmbed = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
