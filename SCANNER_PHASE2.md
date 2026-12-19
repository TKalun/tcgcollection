# Scanner Phase 2 — evaluation + prototype (2026-12-17)

Trigger: Thomas's real-photo test — Phase 1 hash only consistent when
clear; sleeve/toploader misses. Goal unchanged: free, on-device in phone
browser, English, never auto-add, Market shown.

## Recommendation

**Build Phase 2 on opencollect's open models** (Grookey corner detector
+ `embed_v1_best` MobileNetV4/ArcFace embedder, both **Apache-2.0**,
public ONNX), with our own embedding index over the 28,153 catalogue
singles. Keep CardCorpus as the accuracy escalation if opencollect
misses Thomas's real-photo benchmark; keep self-trained DINOv2-Small
(Apache-2.0) as clean-licence fallback. Do not ship MobileCLIP
(research-only weights).

Why opencollect first: only candidate that is card-trained with
simulated sleeves/toploaders/glare/blur/perspective, browser-proven
(their web app runs ONNX Runtime WebGPU+WASM), Apache-2.0 weights,
small bundle, 256-d index. CardCorpus has stronger exact-print
evidence (98.1% vintage binder / 87.8% phone / 87.1% varied, author
measured, English+JA+ZH default) but: matcher under custom DINOv3
licence, Python/Swift only (ONNX export + 5-model port ourselves),
matcher 87 MB fp32 + picker 95 MB + detector 5.7 MB + readers ~8.4 MB
+ 512-d indexes (embeddings.npy 265 MB all languages) — English subset
+ fp16 plausibly 60–90 MB total vs opencollect ~31 MB + runtime.
CardCorpus print IDs also need a join to TCGplayer product IDs;
opencollect index we build ourselves keyed by product_id, no join.

## Measured prototype (local, 2026-12-17)

Downloaded embedder_web.onnx (17,555,737 B, sha256 verified vs
manifest) + detector.onnx (6,485,787 B, verified). Ran onnxruntime
CPU. Embedded **all 28,153** cached catalogue images; index built:
`data/scan-index-v2/embed-index.bin` **7,432,408 B** int8 per-row
scale (256-d), manifest alongside. Not deployed, not committed
(data/ excluded).

Full-gallery evaluation: 200 random cards, simulated transforms,
matched against all 28,153. Top-1 / top-5 exact product:

| transform | embedding | hash (Phase 1, 15 crops) |
|---|---|---|
| clean | 88.0 / 100 | 90.0 / 99.5 |
| sleeve (glare+border) | 89.0 / 100 | 85.5 / 99.5 |
| toploader (frame+glare+blur) | **86.0 / 100** | 56.0 / 80.5 |
| blur σ2.5 | 83.5 / 99.5 | 86.0 / 100 |
| low-res 56px | 85.5 / 100 | 85.0 / 99.5 |
| harsh (toploader+blur+dark+jpeg) | **79.5 / 98.0** | 56.5 / 79.0 |
| rotate 7° | **90.0 / 100** | 57.0 / 85.5 |

Reading: top-1 ceiling ~88–90% even clean = same-art reprint
ambiguity (exact-print), which top-5 + user confirm / number OCR
handles. Embedding wins exactly where Thomas fails (toploader,
harsh, rotation); hash is fine when clear. int8 index quantization:
top-1 within ±1.5 pts of fp32 — ship int8. Caveats: simulated
transforms, no detector/straighten in this loop (queries pre-cropped;
detector should help rotation/perspective further), real photos are
the verdict.

Speed (desktop CPU, batch 1): embedder 35.7 ms/card, detector
57.8 ms/frame. S20 FE estimate: WASM maybe 3–6× desktop single-core
(~150–350 ms embed, ~200–400 ms detect), WebGPU likely faster;
brute-force 28k×256 dot = 7.2M MACs, tens of ms. Acceptable for
tap-to-scan; continuous-frame scanning would need WebGPU + frame
skipping. Must measure on Thomas's phone in Chrome.

## Bundle estimate (one-time download, cached)

| piece | size |
|---|---|
| detector.onnx | 6.5 MB |
| embedder_web.onnx (fp16) | 17.6 MB |
| embedding index int8 | 7.4 MB |
| onnxruntime-web JS+WASM | ~13–26 MB depending WASM-only vs WebGPU/JSEP build (verify at build; lazy-load on Scan open, cache) |
| **total** | **~45–58 MB** |

Vs Phase 1: 1.7 MB. Mitigations: explicit opt-in download on Wi-Fi
with progress (scanner data), hash scanner stays as instant fallback
while downloading / if storage evicted, models+index versioned in
IndexedDB/Cache Storage like Phase 1. Possible shrink later: int8
embedder export (~9 MB) if accuracy holds in-browser (validate —
dynamic int8 has silently broken embeddings in other projects).

## Architecture

1. Capture (existing album/camera/upload unchanged).
2. Detector 480×480 letterbox → heatmap decode (centre+corner peaks,
   offsets, stride 4) → quad. **Largest integration unknown**: no
   open decoding code; implement peak extraction + corner association
   + NMS from manifest tensor contract, test against their web app
   behaviour. Fallback if detector fails: guide-crop (Phase 1 path).
3. Perspective warp quad → 224×320 upright (canvas/WebGL or JS warp).
4. Embedder → 256-d unit vector; brute-force int8 index (dequantize
   per-row scale) top 10; group same-art prints; confidence from
   absolute sim + margin over next different artwork (author: correct
   ~0.76, wrong usually 0.42–0.53).
5. Exact-print tiebreak within artwork group: collector-number OCR
   (Tesseract.js digits, bottom strip of straightened crop, only when
   top candidates disagree on number/set) and/or set-symbol region
   compare. Show shortlist when evidence weak; never auto-add.
6. Existing matches sheet/album/Add-all/condition flow unchanged;
   candidates carry product_id → Market price as today.
7. Hybrid: run hash first (instant, 1.7 MB); if hash confidence low
   or Phase 2 data downloaded, embedding result replaces/augments.
   Decide after benchmark — simpler: embedding primary once
   downloaded, hash fallback.

Licence notes: opencollect current Grookey detector + embed_v1_best
Apache-2.0 (avoid historical AGPL YOLO detectors); training/app code
not open — we write our own glue. Card imagery rights unchanged
(private launch). Attribution in Info page.

## Build steps / effort

| step | work | est |
|---|---|---|
| 2a | Index builder script (embed catalogue, int8 pack, manifest) — prototype done, productionize + incremental | 0.5 d |
| 2b | Browser runtime: lazy ORT-web load, model/index download+cache+version, WASM/WebGPU selection | 1 d |
| 2c | Detector decode + warp + embed + search in worker | 1–2 d |
| 2d | Sheet integration, confidence, OCR tiebreak, hybrid fallback, tests | 1 d |
| 2e | Benchmark on Thomas photos, thresholds, S20 FE latency | 0.5 d |

Total ~4–5 days effort, vs CardCorpus port 2–4 weeks.

## Benchmark protocol (Thomas photos)

Same set for hash vs embedding, originals, labelled set+number:
5 unsleeved straight-on, 3 penny sleeve, 3 toploader, 3 holo/reverse
glare, 2 full-art, 2 promo, 1 vintage, 2 angled/small, 1 same-art
reprint pair, plus any Phase 1 failures he already has. Metrics:
detector quad success, top-1/top-5 artwork, top-1/top-5 exact print,
auto-suggest precision, per-scan latency on S20 FE. Bar: top-5 exact
≥95% sleeved/toploader, top-1 ≥80%; below → CardCorpus evaluation
with his photos before committing to DINOv3 licence + port.

## Risks

- Detector decode is reverse-engineering a tensor contract (mitigate:
  guide-crop fallback; embedder alone already fixes toploader case).
- 45–58 MB download vs Phase 1 1.7 MB (opt-in, Wi-Fi, cached).
- fp16 embedder in WASM/WebGPU numeric differences (validate vs
  Python embeddings on phone).
- Exact-print ceiling without OCR/verifier (~88% top-1 clean).
- Upstream model updates change index compatibility (pin versions +
  sha256; rebuild index on model bump — ~11 min local embed).
- opencollect is one developer; weights Apache-2.0 and self-hosted
  by us after download, so disappearance doesn't break shipped app.

Sources: opencollect.app/docs/models, /models/index.json,
/blog/how-a-phone-recognises-a-card/, cardcorpus.com/docs/scanner,
github.com/cardcorpus/pokemon-card-scanner,
huggingface.co/cardcorpus/pokemon-card-scanner.
