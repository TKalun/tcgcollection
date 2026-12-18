/* Kalun TCG Phase 1 hash scanner — shared matcher (browser + Node tests).
   Multi-hash fingerprint: full dHash-64 + pHash-64 + art-crop dHash-64 +
   dHash-256 = 56 bytes/card. Two index shapes are supported: 9 augmented
   variants per card (3 scales x 3 offsets), or the slim 1-variant index
   where 15 crops of the photo are hashed at query time instead (smaller
   download, better simulated accuracy — see scanner-slim FINDINGS).
   Brute-force matched on-device. No model, no WASM, no per-scan cost.
   See SCANNER_PLAN.md. Plain script: window.ScanMatch in the browser,
   module.exports under Node (tests + index builder cross-checks). */
(function (global) {
  "use strict";

  var HASH_BYTES = 56;
  var VARIANTS = 9;
  var CANON_W = 100, CANON_H = 140; // canonical card-aspect grayscale
  // Augmentation: crop window = scale fraction of the card, shifted by
  // offset fractions. Simulates misframing so the query hash (one crop)
  // still lands near a stored variant.
  var AUG_SCALES = [1, 0.9, 0.8];
  var AUG_OFFSETS = [[0, 0], [0.05, 0.035], [-0.05, -0.035]];

  function augmentCrops() {
    var crops = [];
    for (var s = 0; s < AUG_SCALES.length; s++) {
      for (var o = 0; o < AUG_OFFSETS.length; o++) {
        var scale = AUG_SCALES[s], dx = AUG_OFFSETS[o][0], dy = AUG_OFFSETS[o][1];
        var x0 = (1 - scale) / 2 + dx, y0 = (1 - scale) / 2 + dy;
        crops.push({ x0: x0, y0: y0, x1: x0 + scale, y1: y0 + scale });
      }
    }
    return crops;
  }

  /* Box-average resize of a grayscale plane. src: array-like length w*h,
     crop in fractions (default full). Returns Float64Array dw*dh.
     The Python index builder implements the identical math. */
  function resizeGray(src, w, h, dw, dh, crop) {
    crop = crop || { x0: 0, y0: 0, x1: 1, y1: 1 };
    var sx0 = crop.x0 * w, sx1 = crop.x1 * w, sy0 = crop.y0 * h, sy1 = crop.y1 * h;
    var out = new Float64Array(dw * dh);
    for (var y = 0; y < dh; y++) {
      var ry0 = sy0 + (sy1 - sy0) * y / dh, ry1 = sy0 + (sy1 - sy0) * (y + 1) / dh;
      var iy0 = Math.max(0, Math.floor(ry0)), iy1 = Math.min(h, Math.ceil(ry1));
      for (var x = 0; x < dw; x++) {
        var rx0 = sx0 + (sx1 - sx0) * x / dw, rx1 = sx0 + (sx1 - sx0) * (x + 1) / dw;
        var ix0 = Math.max(0, Math.floor(rx0)), ix1 = Math.min(w, Math.ceil(rx1));
        var sum = 0, area = 0;
        for (var iy = iy0; iy < iy1; iy++) {
          var wy = Math.min(ry1, iy + 1) - Math.max(ry0, iy);
          if (wy <= 0) continue;
          var row = iy * w;
          for (var ix = ix0; ix < ix1; ix++) {
            var wx = Math.min(rx1, ix + 1) - Math.max(rx0, ix);
            if (wx <= 0) continue;
            sum += src[row + ix] * wx * wy;
            area += wx * wy;
          }
        }
        out[y * dw + x] = area ? sum / area : 0;
      }
    }
    return out;
  }

  function packBits(bits, out, offset) {
    for (var i = 0; i < bits.length; i++)
      if (bits[i]) out[offset + (i >> 3)] |= 1 << (7 - (i & 7));
  }

  function dHashBits(gray, w, h, cols, rows, crop) {
    var small = resizeGray(gray, w, h, cols + 1, rows, crop);
    var bits = new Uint8Array(cols * rows);
    for (var y = 0; y < rows; y++)
      for (var x = 0; x < cols; x++)
        bits[y * cols + x] = small[y * (cols + 1) + x] > small[y * (cols + 1) + x + 1] ? 1 : 0;
    return bits;
  }

  var DCT_COS = null;
  function pHashBits(gray, w, h, crop) {
    var N = 32, small = resizeGray(gray, w, h, N, N, crop);
    if (!DCT_COS) {
      DCT_COS = [];
      for (var u = 0; u < 8; u++) {
        DCT_COS.push(new Float64Array(N));
        for (var x = 0; x < N; x++)
          DCT_COS[u][x] = Math.cos((2 * x + 1) * u * Math.PI / (2 * N));
      }
    }
    var coeff = new Float64Array(64);
    for (var v = 0; v < 8; v++)
      for (var u2 = 0; u2 < 8; u2++) {
        var sum = 0;
        for (var y = 0; y < N; y++) {
          var cy = DCT_COS[v][y], row = y * N;
          for (var x2 = 0; x2 < N; x2++) sum += small[row + x2] * DCT_COS[u2][x2] * cy;
        }
        coeff[v * 8 + u2] = sum;
      }
    var ac = Array.prototype.slice.call(coeff, 1).sort(function (a, b) { return a - b; });
    var median = ac[Math.floor(ac.length / 2)];
    var bits = new Uint8Array(64);
    for (var i = 0; i < 64; i++) bits[i] = coeff[i] > median ? 1 : 0;
    return bits;
  }

  /* Hash one crop of a canonical grayscale card -> 56 bytes. */
  function hashCard(gray, w, h, crop) {
    crop = crop || { x0: 0, y0: 0, x1: 1, y1: 1 };
    var out = new Uint8Array(HASH_BYTES);
    packBits(dHashBits(gray, w, h, 8, 8, crop), out, 0);
    packBits(pHashBits(gray, w, h, crop), out, 8);
    var art = {
      x0: crop.x0 + 0.07 * (crop.x1 - crop.x0),
      x1: crop.x0 + 0.93 * (crop.x1 - crop.x0),
      y0: crop.y0 + 0.10 * (crop.y1 - crop.y0),
      y1: crop.y0 + 0.55 * (crop.y1 - crop.y0),
    };
    packBits(dHashBits(gray, w, h, 8, 8, art), out, 16);
    packBits(dHashBits(gray, w, h, 16, 16, crop), out, 24);
    return out;
  }

  function hashVariants(gray, w, h) {
    return augmentCrops().map(function (crop) { return hashCard(gray, w, h, crop); });
  }

  // Slim-index query grid. Base crops: scales down to 0.76 so a card
  // sitting smaller than the guide inside a sleeve/toploader frame still
  // gets a tight crop (Thomas's sleeved/toploader test, 2026-12-17).
  var QUERY_SCALES = [1, 0.92, 0.84, 0.76];
  var QUERY_OFFSETS = [[0, 0], [0.05, 0.035], [-0.05, -0.035], [0.05, -0.035], [-0.05, 0.035]];
  function cropsFor(scales, offsets) {
    var crops = [];
    for (var s = 0; s < scales.length; s++) {
      for (var o = 0; o < offsets.length; o++) {
        var scale = scales[s], dx = offsets[o][0], dy = offsets[o][1];
        var x0 = (1 - scale) / 2 + dx, y0 = (1 - scale) / 2 + dy;
        crops.push({ x0: x0, y0: y0, x1: x0 + scale, y1: y0 + scale });
      }
    }
    return crops;
  }
  function queryCrops() { return cropsFor(QUERY_SCALES, QUERY_OFFSETS); }

  /* Glare/haze normalisation: soft-clip blown highlights (sleeve/toploader
     reflections) and stretch the compressed contrast plastic adds. A
     monotonic remap alone cannot change dHash bits; the soft clip is the
     part that matters — it stops a white glare band from dominating
     neighbour comparisons. */
  function clipNormalizeGray(gray) {
    var out = new Float64Array(gray.length);
    for (var i = 0; i < gray.length; i++) {
      var v = gray[i] > 185 ? 185 + (gray[i] - 185) * 0.25 : gray[i];
      out[i] = Math.max(0, Math.min(255, (v - 18) * 255 / 220));
    }
    return out;
  }
  function boxBlurGray(gray, w, h, radius) {
    var tmp = new Float64Array(gray.length), out = new Float64Array(gray.length);
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var sum = 0, n = 0;
      for (var dx = -radius; dx <= radius; dx++) {
        var xx = Math.min(w - 1, Math.max(0, x + dx));
        sum += gray[y * w + xx]; n++;
      }
      tmp[y * w + x] = sum / n;
    }
    for (var y2 = 0; y2 < h; y2++) for (var x2 = 0; x2 < w; x2++) {
      var sum2 = 0, n2 = 0;
      for (var dy = -radius; dy <= radius; dy++) {
        var yy = Math.min(h - 1, Math.max(0, y2 + dy));
        sum2 += tmp[yy * w + x2]; n2++;
      }
      out[y2 * w + x2] = sum2 / n2;
    }
    return out;
  }
  /* Unsharp mask: partially undoes plastic/blur softening before hashing. */
  function sharpenGray(gray, w, h) {
    var blur = boxBlurGray(gray, w, h, 2);
    var out = new Float64Array(gray.length);
    for (var i = 0; i < gray.length; i++)
      out[i] = Math.max(0, Math.min(255, gray[i] + 1.1 * (gray[i] - blur[i])));
    return out;
  }
  /* Local contrast (CLAHE-lite): per-tile histogram equalisation blended
     50% with the original. Helps when one side of the card is hazed by
     plastic and the other is not. */
  function claheGray(gray, w, h) {
    var out = new Float64Array(gray.length), tilesX = 4, tilesY = 6;
    for (var ty = 0; ty < tilesY; ty++) for (var tx = 0; tx < tilesX; tx++) {
      var x0 = Math.floor(tx * w / tilesX), x1 = Math.floor((tx + 1) * w / tilesX);
      var y0 = Math.floor(ty * h / tilesY), y1 = Math.floor((ty + 1) * h / tilesY);
      var hist = new Float64Array(256), total = 0;
      for (var y = y0; y < y1; y++) for (var x = x0; x < x1; x++) {
        hist[Math.max(0, Math.min(255, Math.round(gray[y * w + x])))]++; total++;
      }
      var cdf = new Float64Array(256), run = 0;
      for (var b = 0; b < 256; b++) { run += hist[b]; cdf[b] = total ? run / total : 0; }
      for (var y2 = y0; y2 < y1; y2++) for (var x2 = x0; x2 < x1; x2++) {
        var v = gray[y2 * w + x2];
        out[y2 * w + x2] = 0.5 * v + 0.5 * cdf[Math.max(0, Math.min(255, Math.round(v)))] * 255;
      }
    }
    return out;
  }
  function rotateGray(gray, w, h, degrees) {
    var rad = degrees * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
    var cx = (w - 1) / 2, cy = (h - 1) / 2;
    var out = new Float64Array(gray.length);
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var dx = x - cx, dy = y - cy;
      var sx = cx + dx * cos + dy * sin, sy = cy - dx * sin + dy * cos;
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) { out[y * w + x] = 90; continue; }
      var ix = Math.floor(sx), iy = Math.floor(sy);
      var fx = sx - ix, fy = sy - iy;
      var ix1 = Math.min(w - 1, ix + 1), iy1 = Math.min(h - 1, iy + 1);
      out[y * w + x] =
        gray[iy * w + ix] * (1 - fx) * (1 - fy) + gray[iy * w + ix1] * fx * (1 - fy) +
        gray[iy1 * w + ix] * (1 - fx) * fy + gray[iy1 * w + ix1] * fx * fy;
    }
    return out;
  }
  /* Mean gradient magnitude: a cheap focus score for the live meter.
     Sharp card text/art edges score high; blur/plastic haze score low. */
  function sharpness(gray, w, h) {
    var sum = 0, n = 0;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      if (x + 1 < w) { sum += Math.abs(gray[y * w + x + 1] - gray[y * w + x]); n++; }
      if (y + 1 < h) { sum += Math.abs(gray[(y + 1) * w + x] - gray[y * w + x]); n++; }
    }
    return n ? sum / n : 0;
  }
  /* Full query set for the slim index: base crops + glare-clipped +
     sharpened + small rotations. ~68 hashes; full scan is a few hundred
     ms on a phone, paid once per photo (not per frame). */
  function hashQueryVariants(gray, w, h) {
    var out = [];
    function add(g, crops) {
      for (var i = 0; i < crops.length; i++) out.push(hashCard(g, w, h, crops[i]));
    }
    var subCrops = cropsFor([1, 0.88, 0.76], QUERY_OFFSETS);
    var rotCrops = cropsFor([1, 0.88, 0.76],
      [[0, 0], [0.04, 0.03], [-0.04, -0.03]]);
    add(gray, queryCrops());
    add(clipNormalizeGray(gray), subCrops);
    add(sharpenGray(gray, w, h), subCrops);
    add(rotateGray(gray, w, h, 3), rotCrops);
    add(rotateGray(gray, w, h, -3), rotCrops);
    return out;
  }

  var POPCOUNT = new Uint8Array(256);
  for (var i = 0; i < 256; i++) POPCOUNT[i] = (i & 1) + POPCOUNT[i >> 1];

  function hamming(a, b, aOff, bOff, len) {
    var d = 0;
    for (var i = 0; i < len; i++) d += POPCOUNT[a[aOff + i] ^ b[bOff + i]];
    return d;
  }

  /* Weighted mean Hamming fraction: 0.25*(d64 + p64 + art-d64) + 3*d256.
     The 256-bit hash carries the most detail and proved far more
     discriminative under sleeve/toploader simulation than the 64-bit
     segments (2026-12-17, n=60/transform, full 28,153 index: sleeve
     top1/top5 30/51 -> 45/59, toploader 11/23 -> 39/56 vs the original
     15-crop + 0.5-weight matcher; clear unchanged 48/59 -> ~49/59).
     No index rebuild needed: weights live query-side only. */
  function hashDistance(query, indexBytes, offset) {
    var d = 0.25 * (hamming(query, indexBytes, 0, offset, 8) / 64
      + hamming(query, indexBytes, 8, offset + 8, 8) / 64
      + hamming(query, indexBytes, 16, offset + 16, 8) / 64)
      + 3 * hamming(query, indexBytes, 24, offset + 24, 32) / 256;
    return d / 3.75;
  }

  /* Index format (little-endian):
     magic "KTS1" | u32 version | u32 cardCount | u8 variants | u8 hashBytes
     | u16 reserved | u32 productIds[cardCount]
     | hashes[cardCount * variants * hashBytes] (variant-major per card) */
  var HEADER_BYTES = 16;
  function parseIndex(buffer) {
    var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length < HEADER_BYTES || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "KTS1")
      throw new Error("scanner index is corrupt (bad header)");
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var version = view.getUint32(4, true);
    var count = view.getUint32(8, true);
    var variants = bytes[12], hashBytes = bytes[13];
    var expected = HEADER_BYTES + count * 4 + count * variants * hashBytes;
    if (bytes.length < expected) throw new Error("scanner index is incomplete");
    var ids = new Uint32Array(count);
    for (var i = 0; i < count; i++) ids[i] = view.getUint32(HEADER_BYTES + i * 4, true);
    return {
      version: version, count: count, variants: variants, hashBytes: hashBytes,
      ids: ids, hashes: bytes.subarray(HEADER_BYTES + count * 4, expected),
    };
  }

  function buildIndexBuffer(ids, variantHashes) {
    // variantHashes: array per card of N Uint8Array(HASH_BYTES); N is 9 for
    // the augmented index, 1 for the slim index.
    var count = ids.length;
    var variants = count && variantHashes[0] ? variantHashes[0].length : VARIANTS;
    var buf = new Uint8Array(HEADER_BYTES + count * 4 + count * variants * HASH_BYTES);
    buf.set([0x4b, 0x54, 0x53, 0x31], 0); // KTS1
    var view = new DataView(buf.buffer);
    view.setUint32(4, 1, true);
    view.setUint32(8, count, true);
    buf[12] = variants; buf[13] = HASH_BYTES;
    for (var i = 0; i < count; i++) view.setUint32(HEADER_BYTES + i * 4, ids[i], true);
    var off = HEADER_BYTES + count * 4;
    for (var c = 0; c < count; c++)
      for (var v = 0; v < variants; v++) { buf.set(variantHashes[c][v], off); off += HASH_BYTES; }
    return buf;
  }

  /* Top-N distinct cards for a query hash. Returns
     [{product_id, distance}] sorted ascending. */
  function matchIndex(index, queryHash, topN) {
    // queryHash: one 56-byte hash, or an array of crop-variant hashes
    // (hashVariants of the photo). Two stages for speed: the full-frame
    // query hash scans every augmented index row keeping the best 40
    // cards, then all query variants re-rank those 40 (covers cards
    // photographed smaller than the guide without 81 distances/card).
    var queries = Array.isArray(queryHash) ? queryHash : [queryHash];
    topN = topN || 5;
    var rowBytes = index.variants * index.hashBytes;
    function scan(qs, candidates, keep) {
      var best = [];
      var n = candidates ? candidates.length : index.count;
      for (var i = 0; i < n; i++) {
        var c = candidates ? candidates[i].cardIndex : i;
        var base = c * rowBytes, dMin = Infinity;
        for (var v = 0; v < index.variants && dMin !== 0; v++)
          for (var q = 0; q < qs.length; q++) {
            var d = hashDistance(qs[q], index.hashes, base + v * index.hashBytes);
            if (d < dMin) dMin = d;
            if (dMin === 0) break;
          }
        if (best.length < keep || dMin < best[best.length - 1].distance) {
          var entry = { product_id: index.ids[c], distance: dMin, cardIndex: c };
          var pos = best.length;
          while (pos > 0 && best[pos - 1].distance > dMin) pos--;
          best.splice(pos, 0, entry);
          if (best.length > keep) best.length = keep;
        }
      }
      return best;
    }
    // Slim index (1 stored variant): no top-40 gate — the gate was the
    // misframed-small failure mode. Full scan with every query crop:
    // ~68 x count distances, same order as the augmented scan.
    if (index.variants === 1) {
      return scan(queries, null, topN).map(function (e) {
        return { product_id: e.product_id, distance: e.distance };
      });
    }
    var stage1 = scan([queries[0]], null, queries.length > 1 ? Math.max(40, topN) : topN);
    var ranked = queries.length > 1 ? scan(queries, stage1, topN) : stage1;
    return ranked.map(function (e) {
      return { product_id: e.product_id, distance: e.distance };
    });
  }

  /* Confidence from absolute distance + margin to runner-up.
     Thresholds are starting points; tune on Thomas's benchmark photos. */
  function confidenceFor(matches) {
    if (!matches.length) return { level: "none", label: "No match — search by name" };
    var d1 = matches[0].distance;
    var margin = matches.length > 1 ? matches[1].distance - d1 : 1;
    if (d1 <= 0.08 && margin >= 0.02)
      return { level: "best", label: "Best match" };
    if (d1 <= 0.16)
      return { level: "likely", label: "Likely — check set and number" };
    return { level: "unsure", label: "Not sure — pick or search by name" };
  }

  /* ---------- browser-only: photo -> canonical grayscale ---------- */
  function imageDataToGray(imageData) {
    var d = imageData.data, gray = new Float64Array(imageData.width * imageData.height);
    for (var i = 0, p = 0; i < gray.length; i++, p += 4)
      gray[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    return gray;
  }

  /* Draw an image source (HTMLImageElement / canvas / video frame bitmap)
     cropped to cropRect {x,y,w,h} in source pixels (null = full frame),
     resized to canonical card aspect, return grayscale plane. */
  function photoToGray(source, cropRect) {
    var sw = source.naturalWidth || source.videoWidth || source.width;
    var sh = source.naturalHeight || source.videoHeight || source.height;
    var crop = cropRect || { x: 0, y: 0, w: sw, h: sh };
    var canvas = document.createElement("canvas");
    canvas.width = CANON_W; canvas.height = CANON_H;
    var ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, CANON_W, CANON_H);
    return imageDataToGray(ctx.getImageData(0, 0, CANON_W, CANON_H));
  }

  function loadPhotoImage(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error("photo could not be read")); };
      img.src = url;
    });
  }

  /* ---------- browser-only: IndexedDB index cache ---------- */
  var DB_NAME = "kalun-scan", STORE = "index";
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idbGet(key) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = db.transaction(STORE).objectStore(STORE).get(key);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }
  function idbPut(key, value) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = db.transaction(STORE, "readwrite").objectStore(STORE).put(value, key);
        req.onsuccess = function () { resolve(); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  /* Fetch manifest, reuse cached index when version matches, else download
     with progress (onProgress(received, total)). Returns parsed index.
     Throws on network/manifest failure; caller keeps manual search. */
  function ensureIndex(opts) {
    opts = opts || {};
    var manifestUrl = opts.manifestUrl || "/api/scan-index/manifest";
    var indexUrl = opts.indexUrl || "/api/scan-index/index";
    return fetch(manifestUrl, { credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error("scanner data unavailable (" + res.status + ")");
        return res.json();
      })
      .then(function (manifest) {
        return idbGet("current").catch(function () { return null; }).then(function (cached) {
          if (cached && cached.version === manifest.version && cached.buffer)
            return { index: parseIndex(cached.buffer), manifest: manifest, fromCache: true };
          if (opts.download === false)
            return { index: null, manifest: manifest, needsDownload: true };
          return downloadIndex(indexUrl, manifest, opts.onProgress).then(function (buffer) {
            var index = parseIndex(buffer);
            if (index.count !== manifest.count)
              throw new Error("scanner data mismatch — try downloading again");
            return idbPut("current", { version: manifest.version, buffer: buffer })
              .catch(function () { /* cache is best-effort */ })
              .then(function () { return { index: index, manifest: manifest, fromCache: false }; });
          });
        });
      });
  }

  function downloadIndex(url, manifest, onProgress) {
    return fetch(url, { credentials: "same-origin" }).then(function (res) {
      if (!res.ok) throw new Error("scanner download failed (" + res.status + ")");
      var total = manifest.bytes || Number(res.headers.get("content-length")) || 0;
      if (!res.body || !res.body.getReader) return res.arrayBuffer();
      var reader = res.body.getReader(), chunks = [], received = 0;
      function pump() {
        return reader.read().then(function (step) {
          if (step.done) {
            var buf = new Uint8Array(received), off = 0;
            chunks.forEach(function (ch) { buf.set(ch, off); off += ch.length; });
            return buf.buffer;
          }
          chunks.push(step.value); received += step.value.length;
          if (onProgress) onProgress(received, total);
          return pump();
        });
      }
      return pump();
    });
  }

  var api = {
    HASH_BYTES: HASH_BYTES, VARIANTS: VARIANTS, CANON_W: CANON_W, CANON_H: CANON_H,
    augmentCrops: augmentCrops, resizeGray: resizeGray, hashCard: hashCard,
    hashVariants: hashVariants, queryCrops: queryCrops,
    hashQueryVariants: hashQueryVariants, hashDistance: hashDistance,
    clipNormalizeGray: clipNormalizeGray, sharpenGray: sharpenGray,
    claheGray: claheGray, rotateGray: rotateGray, sharpness: sharpness,
    boxBlurGray: boxBlurGray,
    parseIndex: parseIndex, buildIndexBuffer: buildIndexBuffer,
    matchIndex: matchIndex, confidenceFor: confidenceFor,
    imageDataToGray: imageDataToGray, photoToGray: photoToGray,
    loadPhotoImage: loadPhotoImage, ensureIndex: ensureIndex,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.ScanMatch = api;
})(typeof window !== "undefined" ? window : globalThis);
