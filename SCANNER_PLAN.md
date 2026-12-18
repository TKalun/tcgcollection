# Real scanner plan (2026-12-16)

Thomas bumped the real scanner up the list. Decisions already made and kept:
runs in the phone browser, free, no per-scan API, English first, never
auto-add (candidates → user confirms), Market price shown. Current Scan is
beta: photo + manual name search in the matches sheet, per-scan condition,
album/Add-all auto-reset. This plan replaces only the identification step;
the album/sheet/Add-all UI stays.

## Recommendation in one paragraph

Ship in two phases. **Phase 1 (hash scanner):** a multi-hash fingerprint
index (full-card dHash + pHash + art-crop dHash + 256-bit dHash), built
offline from the catalogue images we already point at, augmented ×9
(scale/offset variants), downloaded once (~15 MB raw, less gzipped) and
cached in IndexedDB. Photo is cropped to the yellow-corner guide, hashed
on-device in plain JS (no WASM, no model), brute-force matched against
~260k augmented rows, top 5 shown in the existing matches sheet with a
confidence label; manual name search stays as fallback. Measured below:
96% top-1 / 100% top-5 on simulated phone photos against a 1,000-card
index. **Phase 2 (only if Phase 1 accuracy on Thomas's real photos is not
enough):** port CardCorpus's open-source scanner models to ONNX/Web —
English-only subset + int8 quantization — which brings a trained DINOv3
matcher, corner detector, collector-number reader and print picker
(vendor-measured 91.5% exact-print first-pick on phone photos, all
languages). Phase 2 is weeks of work and a 30–60 MB download; Phase 1 is
days and proves the pipeline, UI and benchmark first.

## 1. Image source for the fingerprint index

Catalogue state (verified in staging backup, 28,849 singles):

| source | singles covered | notes |
|---|---|---|
| TCGdex `low.webp` (245×337) | 22,937 (79.5%) | free, no key, no published rate limit; hotlink today |
| TCGplayer CDN 200w fallback | +5,216 → 28,153 (97.6%) | terms unverified, private-launch only |
| no image | 696 (2.4%) | mostly World Championship / League / trainer kits |
| CardCorpus AVIF 240/480/960 | unmeasured at product level; audit sampled gap sets at 100% picture presence | CC BY 4.0, variant-level images, static CDN |

For **hashing**, source barely matters: hashes are computed offline at
index-build time, so we never hotlink at scan time and licensing exposure
is the derived 56-byte fingerprint, not the image. Use the existing
`cards.image_url` (TCGdex → TCGplayer) exactly as stored — zero new join
work, coverage 97.6% on day one. The 696 no-image singles are simply
absent from the index (manual search still finds them); filling them via
CardCorpus is the already-queued separate audit, and any fill automatically
enters the index on next build.

Index freshness: rebuild is a script next to `scripts/ingest.mjs`. It reads
product_id + image_url for singles, downloads only new/changed images
(cache by product_id + URL hash), emits a versioned binary index +
manifest (catalogue date, card count, sha). New set = a few hundred
downloads, minutes. The phone checks the manifest when Scan opens and
re-downloads only if the version changed; daily price sync does **not**
touch the index. Serve the index as a static Pages asset (or R2 later);
it contains no user data, so it can be public/cacheable even though the
app is invite-only — decide at build time, default: behind the same auth
as the API to keep everything private.

CardCorpus as index source is the Phase 2 path (its embeddings index is
CC BY 4.0), not needed for Phase 1.

## 2. Fingerprint method — measured prototype

Prototype (2026-12-16, local): 1,000 singles sampled from the real
catalogue (822 TCGdex / 178 TCGplayer, matching the catalogue mix), images
fetched once (998 OK, 2× 404 — both TCGdex URLs; worth a catalogue
cleanup note), avg 19 KB. Hashes: dHash-64, pHash-64 (DCT), art-crop
dHash-64 (crop 7–93% × 10–55%), dHash-256. Queries: 499 cards under
simulated photo transforms. Top-1 / top-5 %:

| transform | d64 | p64 | d64+art | d256 | combo¹ |
|---|---|---|---|---|---|
| jpeg+downscale | 99.0/100 | 99.4/100 | 99.0/100 | 99.4/100 | 99.0/100 |
| brightness/contrast | 98.0/100 | 99.0/100 | 99.2/100 | 99.4/100 | **99.4/100** |
| dark | 99.0/100 | 99.0/100 | 99.2/100 | 99.8/100 | 99.6/100 |
| rotate 3° | 95.8/99.8 | 96.2/100 | 98.4/100 | 98.8/100 | 98.6/100 |
| rotate 8° | 44.3/69.7 | 29.7/51.7 | 73.9/92.0 | 38.7/64.9 | **86.4/96.2** |
| misframed (88% scale, offset, bg) | 27.3/48.3 | 31.5/54.9 | 65.5/90.8 | 23.2/41.7 | 80.0/94.8 |
| glare blob | 78.8/94.6 | 87.6/96.8 | 86.6/96.4 | 99.4/100 | 98.4/100 |
| blur | 99.2/100 | 99.6/100 | 98.8/100 | 99.6/100 | 99.2/100 |
| **photo (misframe+rot2.5°+bright+blur+jpeg)** | 22.8/41.9 | 30.1/52.7 | 69.1/89.6 | 20.4/39.1 | **81.0/95.2** |

¹ combo = d64 + p64 + art-d64 + 0.5·d256, distance = weighted mean
Hamming fraction. 56 bytes/card packed.

Geometry (framing/rotation) is the whole problem; light, glare, blur and
compression are nearly free. Two fixes, both cheap:

- **Guide crop**: the yellow corners already tell the user where to put
  the card; crop the photo to that rectangle before hashing. Most of the
  misframe/rotation error never reaches the hash.
- **Augmented index**: store each card at 3 scales × 3 offsets (×9 rows,
  504 bytes/card). Re-measured with augmentation:

| transform | combo | combo + augmented index |
|---|---|---|
| misframed | 80.0/94.8 | **98.0/100** |
| photo | 81.0/95.2 | **96.2/100** |
| rotate 8° | 86.4/96.2 | **92.0/99.6** |
| strong perspective warp | 2.0/6.4 | 1.0/4.4 |

Perspective is the one failure augmentation doesn't fix — that needs
corner detection + straightening (Phase 1.5, below), or the user shooting
straight-on as the guide asks. The warp simulated here is stronger than a
guided straight-on shot; Thomas's benchmark photos will tell us the real
number.

Caveats on these numbers: 1,000-card index, not 28,849 — more cards means
more near-neighbours (in the sample, 27/400 cards had a d64 neighbour
within 6 bits; same-art reprints are the hard core). Expect top-1 to drop
some points at full scale; top-5 is what the UI needs. Simulated
transforms are not real photos (no sleeve reflections, holo shimmer,
binder plastic). Hence the benchmark in §5 before calling it done.

### Sizes and speed at full scale (28,849 singles, 28,153 with images)

- Index: 56 B/card → **1.6 MB**; augmented ×9 → **14.5 MB** raw binary
  (product_id array + packed hashes; gzip/brotli over the wire likely
  60–75% of that — hashes are high-entropy, don't count on much).
  Options to shrink: drop p64 (48 B → 12.4 MB augmented) or augment ×6.
  14.5 MB one-time on Wi-Fi, cached in IndexedDB, is acceptable; make the
  download explicit ("Download scanner data, ~15 MB") with progress.
- Match: brute force 253k augmented rows × 7 uint64 XOR+popcount ≈ 1.8M
  ops — tens of ms in JS typed arrays on a phone; no WASM, no worker
  strictly needed (use one anyway to keep UI smooth). Measured in numpy
  desktop: 3.8 ms vs 998 cards for combo.
- Hash build: 3 ms/card → full catalogue ~90 s plus downloads, offline.

### Embeddings alternative (why not Phase 1)

- Generic CLIP via transformers.js: vision encoder ~90 MB quantized
  (ViT-B/16 q8) to ~340 MB fp32; 512-d index int8 = 512 B/card → 14.7 MB
  for 28.8k, similar to augmented hashes, but +90 MB model download and
  WASM/WebGPU inference variance across phones. CardCorpus measured
  off-the-shelf MobileCLIP at 74% right illustration / 44% right print
  under camera distortion — generic embeddings are not obviously better
  than hashes for exact-print work.
- CardCorpus's fine-tuned DINOv3 matcher is the real embedding option:
  models+index on Hugging Face are ~530 MB total for **all 16 languages**
  (matcher 87 MB fp32, picker 95 MB, detector 5.7 MB, readers ~4.2 MB
  each, embeddings index 265 MB for 214k prints, picker embeddings
  70 MB). English-only subset (~29k/214k rows) + int8 quantization +
  ONNX export plausibly lands at **30–60 MB** total download. Vendor
  numbers: 98.0% exact-print first-pick on vintage binder pages,
  91.5% on phone photos, 87% on deliberately hard photos; wrong picks
  usually flagged unsure. Code Apache-2.0, matcher under DINOv3 licence,
  index CC BY 4.0. Porting = export 5 models to ONNX, reimplement
  pipeline glue in JS/onnxruntime-web, subset+quantize index, map
  CardCorpus print IDs → TCGplayer product IDs (the join is the risk).
  That's the Phase 2 escalation if hashes disappoint on real photos.

### Same-art reprints and OCR

Hashes match the **painting + layout**; reprints sharing art (Base Set vs
Celebrations Charizard, reverse-holo variants, promos) will cluster in
the top 5 — which the UI already handles by user confirmation. To
re-rank within a cluster:

- **Collector number OCR**: crop bottom strip, Tesseract.js (WASM core
  ~2.9 MB + eng tessdata_fast ~2 MB gzipped, cached; digits-only
  whitelist). Adds ~5 MB download and 0.5–2 s/scan. Only run it when the
  top candidates disagree on number/set (cluster case), not every scan.
- **Set-symbol / corner template match**: compare the symbol region
  against candidate symbol images — no download, cheap, narrower.
- Phase 1 ships without OCR: show top 5 with set/number/finish and let
  Thomas tap. Add OCR re-rank in Phase 1.5 if benchmark shows reprint
  confusion is the main error.

## 3. Phone pipeline

1. **Capture** (exists): in-page camera with yellow corners / phone
   camera app / upload. Keep all three.
2. **Guide crop**: crop to the corner-guide rectangle (in-page camera)
   or full frame (upload/camera-app, where framing is unknown — rely on
   augmented index). Downscale to ~500px wide. Canvas 2D only.
3. **Hash + match**: combo hash in JS, brute-force augmented index from
   IndexedDB, top 5 distinct product_ids with distances.
4. **Confidence**: from absolute distance + margin to #2. Labels:
   "Best match" (clear), "Likely — check set/number" (close cluster),
   "Not sure — pick or search" (no close match). Never auto-add; the
   existing Use-this tap is the confirmation.
5. **Candidates → prices**: one API call with the 5 product_ids
   (new `GET /api/catalogue/cards?ids=…` or reuse search-by-id) returning
   name/set/number/variant/image/Market — same card shape the sheet
   already renders.
6. **Fallback**: manual name search stays in the sheet under the
   candidates, exactly as today.

Phase 1.5 straightening (if benchmark needs it): lightweight corner
detection on the downscaled frame (edge threshold + largest quad, custom
JS ~200 lines) or OpenCV.js (~8 MB WASM — heavy; custom first). Warp to
card aspect, then hash. This is the perspective fix.

Bundle/cache: scanner JS ~15–25 KB; index 14.5 MB in IndexedDB with
version manifest; no service worker required for Phase 1 (IndexedDB +
Cache Storage for the index file), add SW later if offline Scan matters.
Safari: IndexedDB + canvas fine; camera in-page needs HTTPS (pages.dev
OK) and user gesture; HEIC uploads from camera roll may fail decode in
some browsers — keep the existing plain-language error. Android Chrome:
all fine. Thomas's phone is a Galaxy S20 FE (Android) — primary target.

First-load UX: entering Scan first time shows "Scanner data not
downloaded yet (~15 MB) — Download / Use manual search". Never block the
album UI on it.

## 4. Integration with existing Scan UI

- `addScanEntry(photoUrl)` gains an async identify step: entry gets
  `candidates: [{product_id, distance}]`, `card` pre-filled with the
  best candidate **only as a suggestion** (album tile shows candidate
  thumb + Market with a "?" / amber ring until confirmed in the sheet —
  or keep unidentified until tap; decide with Thomas, recommend
  pre-fill-with-marker since album Total then means something).
- Matches sheet: candidate list replaces/augments search results, same
  row markup (`scanResultsHtml`), Best-match label + confidence line,
  condition selector unchanged, manual search below.
- Add-all: unchanged, but unconfirmed suggestions must not silently
  add — either require confirmation per scan (current unidentified
  block) or an explicit "Add all as suggested" confirm naming the count.
  Recommend: keep the block; confirmation is one tap per card in sheet.
- Finish: candidates are products; finish still defaults (existing
  limitation), sheet note stays.
- API: add `GET /api/catalogue/cards?ids=1,2,3` (auth, user-scoped
  holdings optional) returning the search card shape. Small Worker change.

## 5. Benchmark — what Thomas shoots

10–20 photos, phone camera, normal room light, cards as he actually
stores them. Exactly:

1. 5 plain singles, straight-on, filling the frame (control group).
2. 3 in penny sleeves, 2 in toploaders (glare/reflection).
3. 3 holo / reverse holo, 2 full-art or textured.
4. 2 promos, 1 vintage (pre-2010) card.
5. 2 deliberately imperfect: slight angle (~15°), card small in frame.
6. 1 same-art reprint pair if handy (e.g. two prints of one painting).

Send originals (not screenshots), note the exact card (set + number) for
each. Success bar for Phase 1: right card in top 5 on ≥90%, top-1 ≥75%
on the straight-on/sleeved set. Below that → Phase 1.5 straightening
and/or OCR re-rank; still below → Phase 2 CardCorpus port.

## 6. Phased build + effort

| phase | work | effort |
|---|---|---|
| 1a | Index builder script (download/cache/hash/augment/manifest) + full index build | 0.5 day |
| 1b | Browser matcher (guide crop, hash, brute force, IndexedDB cache, download UX) | 1 day |
| 1c | Sheet/album integration + candidates API + confidence labels + tests | 1 day |
| 1d | Benchmark on Thomas's photos, tune weights/augmentation | 0.5 day |
| 1.5 | Corner detect + straighten and/or OCR number re-rank (only if benchmark says so) | 1–2 days |
| 2 | CardCorpus ONNX port, English subset, int8, ID join (only if Phase 1 insufficient) | 2–4 weeks |

Risks: full-scale near-neighbour density (top-1 drop), real-photo glare/
sleeve effects absent from simulation, 696 no-image singles unscannable,
reprint clusters needing user disambiguation (by design), index download
size on mobile data (explicit opt-in), TCGdex URL rot (2/1000 sampled
404s — builder must skip+log, index manifest reports coverage).

Prototype artefacts (local, /tmp/scanner-proto): sample.json, 998 images,
proto.py — not committed; builder script in 1a supersedes it.
