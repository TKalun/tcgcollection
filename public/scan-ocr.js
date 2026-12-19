/* Kalun TCG scanner tie-breaker: card-number OCR + set-symbol shape
   matching. Role is deliberately weak: the embedding/hash scanner
   produces the top-5, this module only re-ranks them when it reads a
   number that uniquely matches one candidate, a printed set code
   (Mega-era sets print e.g. "PFL" instead of a symbol icon) that
   uniquely matches one candidate's set, or a set symbol that
   clearly favours one candidate's set. It never auto-adds, never
   demotes on a weak/absent read; the sheet footer reports what
   was read (or that it could not be read).

   OCR: Tesseract.js (Apache-2.0) in a Web Worker, eng best_int data,
   digit/letter/slash whitelist, single-line PSM on tight bottom-corner
   zones of the straightened card. Simulated photo-scale benchmark
   (700x980 straightened card, sleeve/toploader glare): number string
   read in 97-100% of 70 cards across eras; catalogue-resolution
   (245px) images read far worse, which is why the runtime warps a
   high-resolution card image for this step. Downloads in the
   background like the enhanced scanner (~7 MB), worker starts on
   Scan open, data-saver respected by the caller.

   Symbol: candidate-guided template matching. The candidates' own
   set-symbol images (symbol_url) are reduced to 32x32 shape masks and
   correlated against edge maps of the bottom-corner regions at a few
   scales/positions. No all-sets index to ship; at most 5 small images
   fetched (CORS permitting — failures skip silently).

   Plain script: window.ScanOcr in the browser, module.exports in Node
   tests for the pure parts. */
(function (global) {
  "use strict";

  var TESS_VERSION = "6.0.1";
  var TESS_CORE_VERSION = "6.1.2";
  var TESS_CDN = "https://cdn.jsdelivr.net/npm/tesseract.js@" + TESS_VERSION + "/dist/";
  var TESS_CORE_CDN = "https://cdn.jsdelivr.net/npm/tesseract.js-core@" + TESS_CORE_VERSION + "/";
  var TESS_LANG_CDN = "https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int";
  /* Approximate one-time download: tesseract.min.js + worker.min.js +
     SIMD-LSTM core wasm.js + eng best_int traineddata.gz. */
  var OCR_DOWNLOAD_BYTES = 63000 + 111000 + 3955000 + 2953000;

  /* ---------------- number parsing / matching (pure) ---------------- */

  function normalizeNumber(s) {
    return String(s == null ? "" : s).toUpperCase().replace(/[^A-Z0-9/]/g, "");
  }
  /* Leading zeros are printing style, not identity: 041/162 == 41/162,
     TG05 == TG5. Strip them per numeric run. */
  function canonicalNumber(s) {
    return normalizeNumber(s).split("/").map(function (part) {
      return part.replace(/^([A-Z]*)0+(\d)/, "$1$2");
    }).join("/");
  }
  /* OCR confusions that are safe to fold when comparing against a known
     candidate list (never for open-ended reads): O/Q/D->0 in digit
     slots is handled by candidate-guided scoring below instead. */
  function extractNumberTokens(text) {
    var raw = String(text == null ? "" : text).toUpperCase();
    var tokens = [];
    var re = /[A-Z]{0,4}\d{1,3}(?:\/[A-Z]{0,4}\d{1,3})?/g;
    var m;
    while ((m = re.exec(raw)) !== null) {
      var t = normalizeNumber(m[0]);
      if (t && tokens.indexOf(t) === -1) tokens.push(t);
    }
    return tokens;
  }
  function digitFold(s) {
    return s.replace(/[OQD]/g, "0").replace(/[IL|]/g, "1")
      .replace(/S/g, "5").replace(/B/g, "8").replace(/Z/g, "2");
  }
  /* One-digit near miss, candidate-guided only: a slash token whose
     digit parts have the same lengths as the candidate's and differ
     in exactly one digit, with the other part exact (real photo:
     bold white-on-dark "063/094" read as "063/004" — 9 -> 0). Score
     2 like other fuzzy evidence, so rerank's unique-winner rule
     still guards it: if two candidates are each one digit away,
     neither promotes. */
  function nearMissNumber(candidateNumber, tok) {
    var cand = normalizeNumber(candidateNumber).split("/");
    var read = digitFold(normalizeNumber(tok)).split("/");
    if (cand.length !== 2 || read.length !== 2) return false;
    var diffs = 0, exactParts = 0;
    for (var p = 0; p < 2; p++) {
      var c = cand[p].replace(/^[A-Z]+/, ""), r = read[p].replace(/^[A-Z]+/, "");
      if (!/^\d+$/.test(c) || !/^\d+$/.test(r) || c.length !== r.length)
        return false;
      var partDiffs = 0;
      for (var i = 0; i < c.length; i++) if (c[i] !== r[i]) partDiffs++;
      if (partDiffs === 0) exactParts++;
      diffs += partDiffs;
    }
    return diffs === 1 && exactParts === 1;
  }
  /* Score one candidate number against OCR texts.
     3 = exact canonical token, 2 = token contains it (or digit-folded
     exact, or one-digit near miss), 1 = numerator-only exact (weak),
     0 = no evidence. */
  function scoreCandidateNumber(candidateNumber, ocrTexts) {
    var target = canonicalNumber(candidateNumber);
    if (!target) return 0;
    var numerator = target.split("/")[0];
    var best = 0;
    (ocrTexts || []).forEach(function (text) {
      extractNumberTokens(text).forEach(function (tok) {
        var canon = canonicalNumber(tok);
        if (canon === target) best = Math.max(best, 3);
        else if (canon.indexOf(target) !== -1 && target.indexOf("/") !== -1)
          best = Math.max(best, 2);
        else if (canonicalNumber(digitFold(tok)) === target)
          best = Math.max(best, 2);
        else if (nearMissNumber(candidateNumber, tok))
          best = Math.max(best, 2);
        else if (canon === numerator && numerator.length >= 2)
          best = Math.max(best, 1);
      });
      /* Slash sometimes reads as 1 or 7 or vanishes: 0411162 or
         0057025 for 041/162 / 005/025 (italic white-on-art numbers:
         the slash is a thin diagonal, Tesseract's favourite 7).
         Check the digit stream for numerator+denominator concatenated. */
      if (target.indexOf("/") !== -1 && best < 2) {
        var digits = String(text).replace(/\D/g, "");
        var rawParts = normalizeNumber(candidateNumber).split("/");
        var joined = rawParts[0].replace(/^[A-Z]+/, "") + rawParts[1].replace(/^[A-Z]+/, "");
        var canonParts = target.split("/");
        var joinedCanon = canonParts[0].replace(/^[A-Z]+/, "") + canonParts[1].replace(/^[A-Z]+/, "");
        var num = rawParts[0].replace(/^[A-Z]+/, ""), den = rawParts[1].replace(/^[A-Z]+/, "");
        if (joined.length >= 4 && (digits.indexOf(joined) !== -1 ||
            digits.indexOf(joinedCanon) !== -1 ||
            digits.indexOf(num + "1" + den) !== -1 ||
            digits.indexOf(num + "7" + den) !== -1))
          best = Math.max(best, 2);
      }
    });
    return best;
  }

  /* Printed set code (modern sets: "PFL EN" box bottom-left instead
     of a symbol icon). Candidate-guided exact token only: the code
     alone or code+EN as one OCR token. Fuzzy reads of the tiny
     condensed box text (PFL -> QUAL on a real photo) are NOT trusted
     for promotion/readout. Returns 1 on exact match, else 0. */
  function scoreCandidateSetCode(candidateCode, ocrTexts) {
    var code = normalizeNumber(candidateCode);
    if (!/^[A-Z]{2,5}$/.test(code)) return 0;
    var hit = 0;
    (ocrTexts || []).forEach(function (text) {
      String(text).toUpperCase().split(/[^A-Z0-9]+/).forEach(function (tok) {
        if (tok === code || tok === code + "EN") hit = 1;
      });
    });
    return hit;
  }

  /* ---------------- re-ranking (pure) ----------------
     candidates: [{product_id, number, set_name, ...}] in scanner order.
     evidence: {ocrTexts:[], symbolScores:Map|object product_id->0..1}
     Returns {order:[indices], promoted:index|null, badges:Map idx->label,
              numberScore:[], symbolScore:[]}
     Promotion rules (conservative):
       - number score 3 (exact) unique to one candidate -> promote.
       - number score 2 unique AND no other candidate scores >=2 -> promote.
       - symbol: top symbol score >= 0.78 and margin over runner-up
         candidate (different set) >= 0.10 -> promote if number evidence
         does not point elsewhere.
       - otherwise order unchanged, no badge. Weak evidence is silent. */
  function rerankCandidates(candidates, evidence) {
    evidence = evidence || {};
    var ocrTexts = evidence.ocrTexts || [];
    var symbolScores = evidence.symbolScores || {};
    function sym(i) {
      var id = candidates[i] && candidates[i].product_id;
      var v = symbolScores instanceof Map ? symbolScores.get(id) : symbolScores[id];
      return typeof v === "number" && isFinite(v) ? v : null;
    }
    var numberScore = candidates.map(function (c) {
      return scoreCandidateNumber(c && c.number, ocrTexts);
    });
    var symbolScore = candidates.map(function (_, i) { return sym(i); });
    var codeScore = candidates.map(function (c) {
      return scoreCandidateSetCode(c && c.set_code, ocrTexts);
    });
    var order = candidates.map(function (_, i) { return i; });
    var badges = new Map();
    var promoted = null;

    var bestNum = Math.max.apply(null, numberScore.concat([0]));
    if (bestNum >= 2) {
      var winners = order.filter(function (i) { return numberScore[i] === bestNum; });
      var rivals = order.filter(function (i) { return numberScore[i] >= 2 && numberScore[i] < bestNum; });
      if (winners.length === 1 && (bestNum === 3 || rivals.length === 0)) {
        promoted = winners[0];
        badges.set(promoted, "Number match " + candidates[promoted].number);
      }
    }
    if (promoted === null) {
      var codeWinners = order.filter(function (i) { return codeScore[i] === 1; });
      var codeSets = [];
      codeWinners.forEach(function (i) {
        if (codeSets.indexOf(candidates[i].set_name) === -1)
          codeSets.push(candidates[i].set_name);
      });
      var codeNumberElsewhere = bestNum >= 2 &&
        codeWinners.length && numberScore[codeWinners[0]] < bestNum;
      if (codeWinners.length === 1 && codeSets.length === 1 &&
          !codeNumberElsewhere) {
        promoted = codeWinners[0];
        badges.set(promoted,
          "Set code match " + normalizeNumber(candidates[promoted].set_code));
      }
    }
    if (promoted === null) {
      var scored = order.filter(function (i) { return symbolScore[i] !== null; })
        .sort(function (a, b) { return symbolScore[b] - symbolScore[a]; });
      if (scored.length) {
        var top = scored[0];
        var runner = scored.find(function (i) {
          return candidates[i].set_name !== candidates[top].set_name;
        });
        var margin = symbolScore[top] - (runner === undefined ? 0 : symbolScore[runner]);
        var numberPointsElsewhere = bestNum >= 2 &&
          numberScore[top] < bestNum;
        if (symbolScore[top] >= 0.78 && margin >= 0.10 && !numberPointsElsewhere) {
          promoted = top;
          badges.set(promoted, "Set symbol match");
        }
      }
    } else {
      if (codeScore[promoted] === 1 &&
          badges.get(promoted).indexOf("Set code") === -1)
        badges.set(promoted, badges.get(promoted) +
          " · Set code match " + normalizeNumber(candidates[promoted].set_code));
      if (symbolScore[promoted] !== null && symbolScore[promoted] >= 0.78)
        badges.set(promoted, badges.get(promoted) + " · Set symbol match");
    }
    if (promoted !== null && promoted !== 0) {
      order = [promoted].concat(order.filter(function (i) { return i !== promoted; }));
    }
    return { order: order, promoted: promoted, badges: badges,
             numberScore: numberScore, symbolScore: symbolScore,
             codeScore: codeScore };
  }


  /* Readout for the matches-sheet footer (pure): what the tie-breaker
     actually read, truthfully. Number: a unique candidate-matching
     read shows that candidate's printed number; a non-matching slash
     token shows only if it was read at least twice (one stray zone
     read is garbage-prone); conflicting exact reads of different
     numbers are ambiguous and show as unread. Symbol: only a
     confident score with margin over a different-set candidate, and
     only when it does not contradict a number read. Anything else
     is null = "couldn't read". */
  function tieBreakReadout(candidates, evidence, result) {
    evidence = evidence || {};
    result = result || rerankCandidates(candidates, evidence);
    var number = null, numberCanon = null;
    var bestNum = Math.max.apply(null, result.numberScore.concat([0]));
    if (bestNum >= 2) {
      var winners = candidates.filter(function (_, i) {
        return result.numberScore[i] === bestNum;
      });
      var canons = [];
      winners.forEach(function (c) {
        var cn = canonicalNumber(c.number);
        if (canons.indexOf(cn) === -1) canons.push(cn);
      });
      if (canons.length === 1) {
        numberCanon = canons[0];
        number = winners[0].number;
      }
    }
    if (!number) {
      var counts = {}, raw = {};
      (evidence.ocrTexts || []).forEach(function (text) {
        extractNumberTokens(text).forEach(function (tok) {
          var cn = canonicalNumber(tok);
          if (!/^\d{1,3}\/\d{1,3}$/.test(cn)) return;
          var parts = cn.split("/").map(Number);
          if (parts[1] < 10 || parts[0] > parts[1] * 2) return;
          counts[cn] = (counts[cn] || 0) + 1;
          if (!raw[cn]) raw[cn] = tok;
        });
      });
      var ranked = Object.keys(counts).sort(function (a, b) {
        return counts[b] - counts[a];
      });
      if (ranked.length && counts[ranked[0]] >= 2 &&
          (ranked.length === 1 || counts[ranked[1]] < counts[ranked[0]])) {
        numberCanon = ranked[0];
        number = raw[ranked[0]];
      }
    }
    var symbolSet = null, symbolUrl = null;
    var scored = candidates.map(function (_, i) { return i; })
      .filter(function (i) { return result.symbolScore[i] !== null; })
      .sort(function (a, b) { return result.symbolScore[b] - result.symbolScore[a]; });
    if (scored.length) {
      var top = scored[0];
      var runner = scored.find(function (i) {
        return candidates[i].set_name !== candidates[top].set_name;
      });
      var margin = result.symbolScore[top] -
        (runner === undefined ? 0 : result.symbolScore[runner]);
      var contradictsNumber = numberCanon &&
        canonicalNumber(candidates[top].number) !== numberCanon &&
        result.numberScore[top] < bestNum;
      if (result.symbolScore[top] >= 0.78 && margin >= 0.10 &&
          !contradictsNumber) {
        symbolSet = candidates[top].set_name;
        symbolUrl = candidates[top].symbol_url || null;
      }
    }
    var setCode = null, setCodeSet = null;
    var codeHits = candidates.filter(function (_, i) {
      return result.codeScore && result.codeScore[i] === 1;
    });
    var codeHitSets = [];
    codeHits.forEach(function (c) {
      if (codeHitSets.indexOf(c.set_name) === -1) codeHitSets.push(c.set_name);
    });
    if (codeHits.length && codeHitSets.length === 1 &&
        !(numberCanon && result.numberScore[candidates.indexOf(codeHits[0])] < bestNum)) {
      setCode = normalizeNumber(codeHits[0].set_code);
      setCodeSet = codeHits[0].set_name;
    }
    return { number: number, symbolSet: symbolSet, symbolUrl: symbolUrl,
             setCode: setCode, setCodeSet: setCodeSet };
  }

  /* ---------------- zones (pure geometry) ----------------
     Fractions of the straightened card. Number/symbol live in the
     bottom corners in every era (modern bottom-left, vintage/XY/BW
     bottom-right, promos either). Tight zones beat wide strips by a
     wide margin in simulation. */
  function numberZones(w, h) {
    /* Tight zones hug the number line only (y .940-.982): the wider
       zones also catch the illustrator line above and the silver
       border/copyright below, which under single-line PSM made a
       clear real photo (Absol 063/094, white-on-dark) read as
       nothing. Tight + white padding reads it; wide zones remain
       as fallback for eras with different number placement. */
    return [
      { name: "blt", x: 0, y: Math.round(h * 0.940), w: Math.round(w * 0.36), h: Math.round(h * 0.042) },
      { name: "brt", x: Math.round(w * 0.64), y: Math.round(h * 0.940), w: Math.round(w * 0.36), h: Math.round(h * 0.042) },
      { name: "bl", x: 0, y: Math.round(h * 0.925), w: Math.round(w * 0.36), h: Math.round(h * 0.075) },
      { name: "br", x: Math.round(w * 0.64), y: Math.round(h * 0.925), w: Math.round(w * 0.36), h: Math.round(h * 0.075) },
      { name: "blx", x: Math.round(w * 0.01), y: Math.round(h * 0.935), w: Math.round(w * 0.30), h: Math.round(h * 0.055) },
      { name: "brx", x: Math.round(w * 0.69), y: Math.round(h * 0.935), w: Math.round(w * 0.30), h: Math.round(h * 0.055) },
      /* Number-only zones, skipping the set symbol + regulation mark
         that precede the number bottom-left (and mirrored for
         bottom-right eras). Full-art white italic numbers over art
         (Celebrations Pikachu 005/025 in a toploader) read as
         garbage in the wide zones — symbol/reg/star clutter plus
         hollow outline digits — but sparse-text PSM on this crop
         reads them. Used by the sparse fallback variants only. */
      { name: "bln", x: Math.round(w * 0.125), y: Math.round(h * 0.925), w: Math.round(w * 0.26), h: Math.round(h * 0.05) },
      { name: "brn", x: Math.round(w * 0.615), y: Math.round(h * 0.925), w: Math.round(w * 0.26), h: Math.round(h * 0.05) },
    ];
  }
  /* Modern (SV/Mega-era) printed set-code box: regulation mark, then
     a small boxed code ("PFL EN") at bottom-left, number to its
     right. A tight crop of just the box reads the code where the
     wide number zone reads it as garbage ("QUAL"/"0P"). Fractions
     from a real Phantasmal Flames photo; layout is standardised
     across modern sets. Only tried when a candidate carries a
     set_code, and only an exact token match is trusted. */
  function setCodeZone(w, h) {
    return { name: "code", x: Math.round(w * 0.083),
             y: Math.round(h * 0.943), w: Math.round(w * 0.069),
             h: Math.round(h * 0.035) };
  }
  function symbolRegions(w, h) {
    return [
      { name: "bl", x: 0, y: Math.round(h * 0.90), w: Math.round(w * 0.30), h: Math.round(h * 0.10) },
      { name: "br", x: Math.round(w * 0.70), y: Math.round(h * 0.90), w: Math.round(w * 0.30), h: Math.round(h * 0.10) },
    ];
  }

  /* ---------------- symbol shape matching (pure) ----------------
     Masks are Float32Array(size*size) in 0..1 (1 = symbol ink). */
  function maskFromAlpha(data, w, h, size) {
    size = size || 32;
    var out = new Float32Array(size * size);
    var counts = new Float32Array(size * size);
    for (var y = 0; y < h; y++) {
      var oy = Math.min(size - 1, Math.floor(y * size / h));
      for (var x = 0; x < w; x++) {
        var ox = Math.min(size - 1, Math.floor(x * size / w));
        var a = data[(y * w + x) * 4 + 3] / 255;
        /* Opaque dark ink on transparent/white both count: use alpha
           when present, else darkness. Caller passes RGBA. */
        var lum = (data[(y * w + x) * 4] + data[(y * w + x) * 4 + 1] +
                   data[(y * w + x) * 4 + 2]) / 765;
        var ink = a < 0.98 ? a : (1 - lum);
        out[oy * size + ox] += ink;
        counts[oy * size + ox]++;
      }
    }
    for (var i = 0; i < out.length; i++)
      out[i] = counts[i] ? out[i] / counts[i] : 0;
    return trimMask(out, size);
  }
  function trimMask(mask, size) {
    var minX = size, minY = size, maxX = -1, maxY = -1;
    for (var y = 0; y < size; y++) for (var x = 0; x < size; x++) {
      if (mask[y * size + x] > 0.25) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    if (maxX < 0) return mask;
    var w = maxX - minX + 1, h = maxY - minY + 1;
    var out = new Float32Array(size * size);
    for (var oy = 0; oy < size; oy++) for (var ox = 0; ox < size; ox++) {
      var sx = minX + Math.floor(ox * w / size);
      var sy = minY + Math.floor(oy * h / size);
      out[oy * size + ox] = mask[sy * size + sx];
    }
    return out;
  }
  /* Edge map of a grayscale region (Float32Array 0..1, w x h). */
  function edgeMap(gray, w, h) {
    var out = new Float32Array(w * h);
    for (var y = 1; y < h - 1; y++) for (var x = 1; x < w - 1; x++) {
      var gx = gray[y * w + x + 1] - gray[y * w + x - 1];
      var gy = gray[(y + 1) * w + x] - gray[(y - 1) * w + x];
      out[y * w + x] = Math.min(1, Math.hypot(gx, gy) * 2.2);
    }
    return out;
  }
  function maskEdges(mask, size) {
    return edgeMap(mask, size, size);
  }
  /* Best normalized correlation of template edges over a region edge
     map, searching positions and a few template scales. Region and
     template are small (<= ~210x98, 32x32), so brute force is fine. */
  function symbolMatchScore(regionEdges, rw, rh, templateMask, size) {
    size = size || 32;
    var tEdges = maskEdges(templateMask, size);
    var best = 0;
    /* Small scales included: a printed symbol is ~35x25px on the
       700px warp, ~18x13 in the half-size region — the old 0.7
       floor (22px template) was already larger than the symbol. */
    var scales = [0.45, 0.55, 0.7, 0.9, 1.1, 1.35, 1.65];
    for (var s = 0; s < scales.length; s++) {
      var tw = Math.max(8, Math.round(size * scales[s]));
      var th = tw;
      if (tw >= rw || th >= rh) continue;
      /* Resample template edges to tw x th once per scale. */
      var t = new Float32Array(tw * th), tSum = 0, tSq = 0;
      for (var y = 0; y < th; y++) for (var x = 0; x < tw; x++) {
        var v = tEdges[Math.floor(y * size / th) * size + Math.floor(x * size / tw)];
        t[y * tw + x] = v; tSum += v; tSq += v * v;
      }
      var tMean = tSum / (tw * th);
      var tVar = tSq - (tw * th) * tMean * tMean;
      if (tVar <= 1e-6) continue;
      var step = 3;
      for (var oy = 0; oy + th < rh; oy += step) {
        for (var ox = 0; ox + tw < rw; ox += step) {
          var sum = 0, sq = 0, cross = 0;
          for (var yy = 0; yy < th; yy++) {
            var rBase = (oy + yy) * rw + ox, tBase = yy * tw;
            for (var xx = 0; xx < tw; xx++) {
              var rv = regionEdges[rBase + xx];
              sum += rv; sq += rv * rv; cross += rv * t[tBase + xx];
            }
          }
          var n = tw * th, mean = sum / n;
          var rVar = sq - n * mean * mean;
          if (rVar <= 1e-6) continue;
          var corr = (cross - n * mean * tMean) / Math.sqrt(rVar * tVar);
          if (corr > best) best = corr;
        }
      }
    }
    return Math.max(0, Math.min(1, best));
  }

  /* Mask correlation (both polarities: symbol may print black or
     white) over a grayscale region. Stronger than edge correlation
     for solid printed symbols; symbolMatchScore above remains for
     outline symbols. Returns 0..1. */
  function symbolMaskScore(regionGray, rw, rh, templateMask, size) {
    size = size || 32;
    var best = 0;
    var scales = [0.45, 0.55, 0.7, 0.9, 1.1, 1.35, 1.65];
    for (var s = 0; s < scales.length; s++) {
      var tw = Math.max(8, Math.round(size * scales[s])), th = tw;
      if (tw >= rw || th >= rh) continue;
      var t = new Float32Array(tw * th), tSum = 0, tSq = 0;
      for (var y = 0; y < th; y++) for (var x = 0; x < tw; x++) {
        /* 2x2 average = slight blur, tolerant of 1-2px misalignment */
        var sx = Math.floor(x * size / tw), sy = Math.floor(y * size / th);
        var v = (templateMask[sy * size + sx] +
                 templateMask[sy * size + Math.min(size - 1, sx + 1)] +
                 templateMask[Math.min(size - 1, sy + 1) * size + sx] +
                 templateMask[Math.min(size - 1, sy + 1) * size + Math.min(size - 1, sx + 1)]) / 4;
        t[y * tw + x] = v; tSum += v; tSq += v * v;
      }
      var n = tw * th, tMean = tSum / n;
      var tVar = tSq - n * tMean * tMean;
      if (tVar <= 1e-6) continue;
      for (var oy = 0; oy + th < rh; oy += 2) {
        for (var ox = 0; ox + tw < rw; ox += 2) {
          var sum = 0, sq = 0, cross = 0;
          for (var yy = 0; yy < th; yy++) {
            var rBase = (oy + yy) * rw + ox, tBase = yy * tw;
            for (var xx = 0; xx < tw; xx++) {
              var rv = regionGray[rBase + xx];
              sum += rv; sq += rv * rv; cross += rv * t[tBase + xx];
            }
          }
          var mean = sum / n, rVar = sq - n * mean * mean;
          if (rVar <= 1e-6) continue;
          var corr = Math.abs(cross - n * mean * tMean) / Math.sqrt(rVar * tVar);
          if (corr > best) best = corr;
        }
      }
    }
    return Math.max(0, Math.min(1, best));
  }

  /* ---------------- browser runtime ---------------- */
  var runtime = { worker: null, ready: false, initPromise: null,
                  downloadPromise: null, downloaded: false };

  function yieldToMain() {
    return new Promise(function (r) { setTimeout(r, 0); });
  }
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src; s.async = true;
      s.onload = resolve;
      s.onerror = function () { reject(new Error("failed to load " + src)); };
      document.head.appendChild(s);
    });
  }
  /* Background download: warm the HTTP cache for the OCR assets
     without starting the worker (mirrors the enhanced scanner's
     download/start split so nothing blocks the page). */
  function ensureDownloaded(onProgress) {
    if (runtime.downloaded) return Promise.resolve({ downloaded: true });
    if (runtime.downloadPromise) return runtime.downloadPromise;
    var files = [
      TESS_CDN + "tesseract.min.js",
      TESS_CDN + "worker.min.js",
      TESS_CORE_CDN + "tesseract-core-simd-lstm.wasm.js",
      TESS_LANG_CDN + "/eng.traineddata.gz",
    ];
    var done = 0;
    runtime.downloadPromise = files.reduce(function (chain, url) {
      return chain.then(function () {
        return fetch(url).then(function (res) {
          if (!res.ok) throw new Error(url + ": HTTP " + res.status);
          return res.arrayBuffer();
        }).then(function () {
          done++;
          if (onProgress) onProgress(done, files.length);
          return yieldToMain();
        });
      });
    }, Promise.resolve()).then(function () {
      runtime.downloaded = true;
      runtime.downloadPromise = null;
      return { downloaded: true };
    }, function (err) {
      runtime.downloadPromise = null;
      throw err;
    });
    return runtime.downloadPromise;
  }
  /* Start the OCR worker. Call on Scan open, not at sign-in. */
  function init() {
    if (runtime.ready) return Promise.resolve(runtime);
    if (runtime.initPromise) return runtime.initPromise;
    runtime.initPromise = ensureDownloaded()
      .then(function () { return yieldToMain(); })
      .then(function () {
        if (!global.Tesseract) return loadScript(TESS_CDN + "tesseract.min.js");
      })
      .then(function () {
        return global.Tesseract.createWorker("eng", 1, {
          workerPath: TESS_CDN + "worker.min.js",
          corePath: TESS_CORE_CDN,
          langPath: TESS_LANG_CDN,
          gzip: true,
          cacheMethod: "write",
        });
      })
      .then(function (worker) {
        runtime.worker = worker;
        return worker.setParameters({
          tessedit_char_whitelist: "0123456789/ABCDEFGHIJKLMNOPQRSTUVWXYZ",
          tessedit_pageseg_mode: "7",
        });
      })
      .then(function () {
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

  function zoneCanvas(cardCanvas, zone, invert) {
    /* Scale 3, not 2: at 2x the detector-warped Absol 063/094 zone
       read "063/004" (bold 9 -> 0); the same zone at 3x reads
       "063/094". Detector warp is slightly softer than a manual
       corner warp, which is why the local test passed at 2x. */
    var scale = 3;
    /* White padding is decisive: Tesseract's line finder fails when
       text touches the crop edge (real-photo regression: unpadded
       zones read nothing, padded read the number). */
    var pad = 24;
    var c = document.createElement("canvas");
    c.width = zone.w * scale + pad * 2; c.height = zone.h * scale + pad * 2;
    var ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(cardCanvas, zone.x, zone.y, zone.w, zone.h,
                  pad, pad, zone.w * scale, zone.h * scale);
    var img = ctx.getImageData(pad, pad, zone.w * scale, zone.h * scale);
    var d = img.data, min = 255, max = 0, i, v;
    var gray = new Float32Array(c.width * c.height);
    for (i = 0; i < gray.length; i++) {
      v = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
      gray[i] = v; if (v < min) min = v; if (v > max) max = v;
    }
    var range = Math.max(1, max - min);
    for (i = 0; i < gray.length; i++) {
      v = (gray[i] - min) * 255 / range;
      if (invert) v = 255 - v;
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, pad, pad);
    return c;
  }

  /* Read number texts from a straightened card canvas. Zones run
     sequentially with early exit once a candidate number matches
     exactly (score 3) — most scans stop after 1-3 zones. */
  function readNumberTexts(cardCanvas, candidates) {
    if (!runtime.ready) return Promise.reject(new Error("ScanOcr not initialised"));
    var zones = numberZones(cardCanvas.width, cardCanvas.height);
    /* Era hint: modern sets print bottom-left, older bottom-right.
       Order zones by whichever side the candidates suggest. */
    var modern = (candidates || []).some(function (c) {
      return /^(SV|SWSH|SM|ME)\d|Scarlet|Violet|Sword|Shield|Sun|Moon|Mega|Phantasmal|Prismatic|Crown Zenith|Pokemon GO|Celebrations/i
        .test(c.set_name || "") || !!c.set_code;
    });
    /* Era side first, tight zone before wide; normal+inverted per
       zone so white-on-dark modern numbers resolve early. */
    var sparseZones = modern ? [zones[6], zones[0]] : [zones[7], zones[1]];
    zones = modern
      ? [zones[0], zones[2], zones[4], zones[1], zones[3], zones[5]]
      : [zones[1], zones[3], zones[5], zones[0], zones[2], zones[4]];
    var variants = [];
    /* Set-code box first (modern candidates only): small crop, and
       running it before the number zones means an exact number
       early-exit cannot skip the code read. */
    if (modern && (candidates || []).some(function (c) { return c.set_code; })) {
      var cz = setCodeZone(cardCanvas.width, cardCanvas.height);
      variants.push({ zone: cz, invert: true });
      variants.push({ zone: cz, invert: false });
    }
    zones.forEach(function (z) {
      variants.push({ zone: z, invert: false });
      variants.push({ zone: z, invert: true });
    });
    /* Sparse-text (PSM 11) fallback, appended after the single-line
       variants and skipped when they already produced evidence
       (score >= 2): thin italic white-on-art numbers (full-art
       Celebrations Pikachu 005/025, toploader) read as garbage
       under single-line PSM in every zone, but sparse mode on the
       number-only crop reads "0005/02500" — exact token inside.
       Only runs on failure, so the common path pays nothing. */
    sparseZones.forEach(function (z) {
      variants.push({ zone: z, invert: true, psm: "11", sparse: true });
      variants.push({ zone: z, invert: false, psm: "11", sparse: true });
    });
    var texts = [];
    var chain = Promise.resolve();
    var stopped = false;
    var currentPsm = "7";
    variants.forEach(function (v) {
      chain = chain.then(function () {
        if (stopped) return;
        if (v.sparse && (candidates || []).some(function (c) {
          return scoreCandidateNumber(c.number, texts) >= 2;
        })) { stopped = true; return; }
        var psm = v.psm || "7";
        var setPsm = psm === currentPsm ? Promise.resolve()
          : runtime.worker.setParameters({ tessedit_pageseg_mode: psm })
              .then(function () { currentPsm = psm; });
        return setPsm.then(function () {
          var canvas = zoneCanvas(cardCanvas, v.zone, v.invert);
          return runtime.worker.recognize(canvas);
        }).then(function (res) {
          var text = (res && res.data && res.data.text) || "";
          if (text.trim()) texts.push(text);
          var exact = (candidates || []).some(function (c) {
            return scoreCandidateNumber(c.number, texts) >= 3;
          });
          if (exact) stopped = true;
        });
      });
    });
    return chain.then(function () {
      if (currentPsm === "7") return texts;
      return runtime.worker.setParameters({ tessedit_pageseg_mode: "7" })
        .then(function () { return texts; }, function () { return texts; });
    });
  }

  function loadImageCors(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () { resolve(img); };
      img.onerror = reject;
      img.src = url;
    });
  }
  /* Symbol scores per candidate product_id. Fetches each unique
     candidate set symbol once; any failure leaves that candidate
     unscored (silent). */
  function symbolScoresFor(cardCanvas, candidates) {
    var regions = symbolRegions(cardCanvas.width, cardCanvas.height)
      .map(function (r) {
        var c = document.createElement("canvas");
        c.width = Math.round(r.w / 2); c.height = Math.round(r.h / 2);
        var ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(cardCanvas, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
        var img = ctx.getImageData(0, 0, c.width, c.height);
        r = { w: c.width, h: c.height };
        var gray = new Float32Array(r.w * r.h);
        for (var i = 0; i < gray.length; i++)
          gray[i] = (0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] +
                     0.114 * img.data[i * 4 + 2]) / 255;
        return { edges: edgeMap(gray, r.w, r.h), gray: gray, w: r.w, h: r.h };
      });
    var byUrl = new Map();
    (candidates || []).forEach(function (c) {
      if (c.symbol_url) {
        if (!byUrl.has(c.symbol_url)) byUrl.set(c.symbol_url, []);
        byUrl.get(c.symbol_url).push(c);
      }
    });
    var scores = new Map();
    var jobs = Array.from(byUrl.entries()).map(function (entry) {
      var url = entry[0], cands = entry[1];
      return loadImageCors(url).then(function (img) {
        var c = document.createElement("canvas");
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        var ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        var data = ctx.getImageData(0, 0, c.width, c.height).data;
        var mask = maskFromAlpha(data, c.width, c.height, 32);
        var best = 0;
        regions.forEach(function (r) {
          best = Math.max(best, symbolMatchScore(r.edges, r.w, r.h, mask, 32),
            symbolMaskScore(r.gray, r.w, r.h, mask, 32));
        });
        cands.forEach(function (cand) { scores.set(cand.product_id, best); });
      }).catch(function () { /* unscored */ });
    });
    return Promise.all(jobs).then(function () { return scores; });
  }

  var api = {
    OCR_DOWNLOAD_BYTES: OCR_DOWNLOAD_BYTES,
    normalizeNumber: normalizeNumber,
    canonicalNumber: canonicalNumber,
    extractNumberTokens: extractNumberTokens,
    scoreCandidateNumber: scoreCandidateNumber,
    scoreCandidateSetCode: scoreCandidateSetCode,
    rerankCandidates: rerankCandidates,
    tieBreakReadout: tieBreakReadout,
    numberZones: numberZones,
    setCodeZone: setCodeZone,
    symbolRegions: symbolRegions,
    maskFromAlpha: maskFromAlpha,
    trimMask: trimMask,
    edgeMap: edgeMap,
    symbolMatchScore: symbolMatchScore,
    symbolMaskScore: symbolMaskScore,
    ensureDownloaded: ensureDownloaded,
    init: init, isReady: isReady,
    readNumberTexts: readNumberTexts,
    symbolScoresFor: symbolScoresFor,
  };
  global.ScanOcr = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
