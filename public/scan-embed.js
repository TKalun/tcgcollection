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
     Lazy: nothing downloads until init(manifest) is called (auto-download, on
     Scan open). Models + index are cached in Cache Storage under a
     versioned name; ORT itself is a pinned jsdelivr script + wasmPaths
     on the same CDN (browser HTTP cache). WebGPU when available, WASM
     otherwise, with a WASM retry if WebGPU session creation fails. */

  var runtime = { ready: false, ort: null, detector: null, embedder: null,
                  index: null, provider: null, manifest: null };

  function loadOrt() {
    if (runtime.ort) return Promise.resolve(runtime.ort);
    if (typeof document === "undefined")
      return Promise.reject(new Error("ScanEmbed runtime needs a browser"));
    var useWebGpu = typeof navigator !== "undefined" && !!navigator.gpu;
    var bundle = useWebGpu ? "ort.webgpu.min.js" : "ort.wasm.min.js";
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = ORT_CDN + bundle;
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

  /* Fetch with progress, served from / stored to Cache Storage when
     available. onProgress({file, loaded, total, fromCache}). */
  function fetchCached(cacheName, file, spec, onProgress) {
    function report(loaded, fromCache) {
      if (onProgress) onProgress({ file: file, loaded: loaded,
        total: spec.bytes || 0, fromCache: !!fromCache });
    }
    function download() {
      return fetch(spec.url).then(function (res) {
        if (!res.ok) throw new Error(file + ": HTTP " + res.status);
        if (!res.body || !res.body.getReader) {
          return res.arrayBuffer().then(function (buf) { report(buf.byteLength); return buf; });
        }
        var reader = res.body.getReader(), chunks = [], loaded = 0;
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) {
              var buf = new Uint8Array(loaded), at = 0;
              chunks.forEach(function (c) { buf.set(c, at); at += c.byteLength; });
              report(loaded);
              return buf.buffer;
            }
            chunks.push(r.value); loaded += r.value.byteLength; report(loaded);
            return pump();
          });
        }
        return pump();
      });
    }
    if (typeof caches === "undefined") return download();
    return caches.open(cacheName).then(function (cache) {
      return cache.match(spec.url).then(function (hit) {
        if (hit) return hit.arrayBuffer().then(function (buf) {
          report(buf.byteLength, true); return buf;
        });
        return download().then(function (buf) {
          // Store a copy; a quota failure must not fail the download.
          return cache.put(spec.url, new Response(buf.slice(0)))
            .catch(function () {}).then(function () { return buf; });
        });
      });
    }).catch(function () { return download(); });
  }

  /* Index may ship gzip+base64 as a static text asset (Pages/KV upload
     limits); decode to the raw KTE1 buffer. */
  function decodeMaybe(buffer, spec) {
    if (!spec || spec.encoding !== "gzip-base64") return Promise.resolve(buffer);
    var text = new TextDecoder().decode(buffer).replace(/\s+/g, "");
    var bin = atob(text), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var stream = new Blob([bytes]).stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).arrayBuffer();
  }

  /* Index asset may be split into parts (push-size limits); fetch in
     order with cumulative progress, concatenate. */
  function fetchIndexParts(cacheName, spec, progress) {
    if (!spec.parts || !spec.parts.length)
      return fetchCached(cacheName, "index", spec, progress);
    var bufs = [], done = 0;
    function next(i) {
      if (i >= spec.parts.length) {
        var totalLen = bufs.reduce(function (a, b) { return a + b.byteLength; }, 0);
        var out = new Uint8Array(totalLen), at = 0;
        bufs.forEach(function (b) { out.set(new Uint8Array(b), at); at += b.byteLength; });
        return Promise.resolve(out.buffer);
      }
      var partSpec = { url: spec.parts[i], bytes: spec.bytes };
      return fetchCached(cacheName, "index", partSpec, function (p) {
        progress({ file: "index", loaded: done + p.loaded,
          total: spec.bytes, fromCache: p.fromCache });
      }).then(function (buf) {
        bufs.push(buf); done += buf.byteLength;
        return next(i + 1);
      });
    }
    return next(0);
  }

  function createSession(ort, buffer) {
    var providers = navigator.gpu ? ["webgpu", "wasm"] : ["wasm"];
    return ort.InferenceSession.create(buffer, { executionProviders: providers })
      .then(function (session) {
        runtime.provider = providers[0];
        return session;
      })
      .catch(function (err) {
        if (providers.length < 2) throw err;
        runtime.provider = "wasm";
        return ort.InferenceSession.create(buffer, { executionProviders: ["wasm"] });
      });
  }

  /* manifest: {version, files:{detector:{url,bytes}, embedder:{url,bytes},
     index:{url,bytes}}}. onProgress({file, loaded, total, fromCache,
     overallLoaded, overallTotal}). Resolves when identify() can run. */
  function init(manifest, onProgress) {
    if (runtime.ready && runtime.manifest === manifest) return Promise.resolve(runtime);
    var files = manifest.files;
    var total = (files.detector.bytes || 0) + (files.embedder.bytes || 0) + (files.index.bytes || 0);
    var loadedBy = {};
    function progress(p) {
      loadedBy[p.file] = p.loaded;
      var overall = 0;
      for (var k in loadedBy) overall += loadedBy[k];
      if (onProgress) onProgress({ file: p.file, loaded: p.loaded, total: p.total,
        fromCache: p.fromCache, overallLoaded: overall, overallTotal: total });
    }
    var cacheName = "kalun-scan-embed-" + manifest.version;
    return loadOrt().then(function (ort) {
      return Promise.all([
        fetchCached(cacheName, "detector", files.detector, progress),
        fetchCached(cacheName, "embedder", files.embedder, progress),
        fetchIndexParts(cacheName, files.index, progress)
      ]).then(function (bufs) {
        return decodeMaybe(bufs[2], files.index).then(function (indexBuf) {
          bufs[2] = indexBuf;
          runtime.index = parseEmbedIndex(indexBuf);
          return bufs;
        });
      }).then(function (bufs) {
        return Promise.all([createSession(ort, bufs[0]), createSession(ort, bufs[1])]);
      }).then(function (sessions) {
        runtime.detector = sessions[0];
        runtime.embedder = sessions[1];
        runtime.manifest = manifest;
        runtime.ready = true;
        return runtime;
      });
    });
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
        var card, source;
        if (det) { card = warpQuad(img, det.quad); source = "detector"; }
        else if (cropRect) {
          card = resizeImageData(cropImageData(img, cropRect), EMBED_W, EMBED_H);
          source = "guide-crop";
        } else {
          card = resizeImageData(
            cropImageData(img, centreCardRect(img.width, img.height)), EMBED_W, EMBED_H);
          source = "centre-crop";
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
    init: init, ensureDownloaded: init, isReady: isReady,
    clearCache: clearCache, identify: identify
  };
  global.ScanEmbed = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
