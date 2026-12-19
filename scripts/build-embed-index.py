#!/usr/bin/env python3
"""Build the Phase 2 scanner embedding index (see SCANNER_PHASE2.md).

Embeds every catalogue card image in the Phase 1 image cache
(data/scan-index-cache/, populated by scripts/build-scan-index.py) with
opencollect's embed_v1_best embedder (Apache-2.0, fp16 web export),
quantizes to int8 with a per-row scale, and writes:

  data/scan-index-v2/embed-index.bin   KTE1 binary index (~7.4 MB)
  data/scan-index-v2/manifest.json     version/count/dim/bytes/sha256/model
  data/scan-index-v2/embed-cache.npz   incremental fp32 embedding cache
  data/scan-index-v2/failures.log      images that failed to decode/embed

Binary format (all little-endian):
  magic 'KTE1', u32 version (=1), u32 count, u16 dim (=256), u16 reserved (=0),
  u32 productIds[count]   (numeric ascending)
  f32 scales[count]       (dequantized value = int8 * scale; rows ~unit norm)
  int8 data[count*dim]    (row-major, aligned with productIds)

Incremental: embeddings are cached in embed-cache.npz keyed by
(product_id, sha256 of image bytes) plus model sha256 + preprocess id.
Re-runs only embed new/changed images; a model or preprocess change
invalidates the whole cache. The model is downloaded once to
data/scan-models/embedder_web.onnx and sha256-verified against the pin
below (opencollect.app/models/index.json, embedder_web entry); a present
but mismatching file is an error, never silently overwritten
(--force-download to replace it).

Converting the 2026-12-17 prototype index instead of re-embedding all
28k cards: the prototype bin already uses this exact format (its rows are
in sorted-cache-filename order, not numeric); seed the cache from it and
spot-verify against fresh embeddings before trusting the reuse:

  python3 scripts/build-embed-index.py \
      --seed-from-index data/scan-index-v2/embed-index.bin --verify-spot 64

Seeded rows are keyed by the *current* cache image hashes, so seeding is
only valid while data/scan-index-cache still holds the images the
prototype embedded -- --verify-spot (cosine > 0.99 on a random sample) is
the check; it fails the build if reuse looks wrong.

Usage:
  python3 scripts/build-embed-index.py [--limit N] [--batch 32]
      [--cache-dir DIR] [--out-dir DIR] [--model PATH] [--no-download]
      [--force-download] [--force] [--seed-from-index PATH]
      [--verify-spot N] [--catalogue-sql PATH]
Requires: Pillow, numpy, onnxruntime (e.g. in a venv:
  python3 -m venv --system-site-packages /tmp/ort-venv
  /tmp/ort-venv/bin/pip install onnxruntime).
"""
import argparse, concurrent.futures, hashlib, io, json, os, re, struct, sys, time
import urllib.request
import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

MODEL_ID = "opencollect embed_v1_best embedder_web.onnx (Apache-2.0)"
MODEL_URL = "https://cdn.opencollect.app/models/embed_v1_best/5850b4b539b9/embedder_web.onnx"
MODEL_SHA256 = "5850b4b539b98c6c28dec0cd9214a661614357a3e947fa2c749e76d98da398c3"
MODEL_BYTES = 17_555_737

IMG_W, IMG_H = 224, 320          # model input is NCHW [N,3,320,224]
DIM = 256
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)   # ImageNet
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
RESAMPLE = {"bilinear": Image.BILINEAR, "bicubic": Image.BICUBIC,
            "lanczos": Image.LANCZOS, "nearest": Image.NEAREST}
CACHE_FILE_RE = re.compile(r"^(\d+)_[0-9a-f]+\.img$")


def preprocess_id(resample, alpha):
    return f"rgb-{alpha}-resize{IMG_W}x{IMG_H}-{resample}-imagenet-v1"


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_model(path, download=True, force=False):
    """Return model path, downloading + sha256-verifying if needed."""
    if os.path.exists(path) and not force:
        digest = sha256_file(path)
        if digest != MODEL_SHA256:
            raise SystemExit(
                f"model at {path} has sha256 {digest}, expected {MODEL_SHA256}; "
                "refusing to overwrite (use --force-download to replace it)")
        return path
    if not download:
        raise SystemExit(f"model not found at {path} and --no-download given")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    print(f"downloading {MODEL_URL} -> {path}")
    req = urllib.request.Request(
        MODEL_URL, headers={"User-Agent": "KalunTCG-scanner-index/1.0"})
    tmp = path + ".tmp"
    with urllib.request.urlopen(req, timeout=120) as res, open(tmp, "wb") as f:
        while True:
            chunk = res.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    digest = sha256_file(tmp)
    if digest != MODEL_SHA256 or os.path.getsize(tmp) != MODEL_BYTES:
        os.remove(tmp)
        raise SystemExit(
            f"downloaded model failed verification: sha256 {digest} "
            f"({os.path.getsize(tmp) if os.path.exists(tmp) else 0} B), "
            f"expected {MODEL_SHA256} ({MODEL_BYTES} B)")
    os.replace(tmp, path)
    print(f"model verified: sha256 {digest[:16]}... {MODEL_BYTES} B")
    return path


def catalogue_image_paths(sql_path, cache_dir):
    """Authoritative pid -> cached image path, via the catalogue backup SQL
    (same source as build-scan-index.py). Images must already be cached."""
    import sqlite3
    con = sqlite3.connect(":memory:")
    with open(sql_path, encoding="utf-8") as f:
        con.executescript(f.read())
    rows = con.execute(
        "SELECT product_id, image_url FROM cards "
        "WHERE kind='single' AND image_url IS NOT NULL ORDER BY product_id").fetchall()
    out, missing = {}, []
    for pid, url in rows:
        key = hashlib.sha256(url.encode()).hexdigest()[:12]
        path = os.path.join(cache_dir, f"{pid}_{key}.img")
        if os.path.exists(path):
            out[pid] = path
        else:
            missing.append(pid)
    if missing:
        print(f"warning: {len(missing)} catalogue images not in cache "
              f"(run build-scan-index.py first); skipping them")
    return out


def scan_image_paths(cache_dir):
    """pid -> image path from cache filenames. A changed image URL leaves a
    second file for the same pid; newest mtime wins (use --catalogue-sql
    for an authoritative pick)."""
    by_pid = {}
    for name in os.listdir(cache_dir):
        m = CACHE_FILE_RE.match(name)
        if not m:
            continue
        pid = int(m.group(1))
        path = os.path.join(cache_dir, name)
        if pid not in by_pid or os.path.getmtime(path) > os.path.getmtime(by_pid[pid]):
            by_pid[pid] = path
    return by_pid


def load_image_rgb(path_or_bytes, alpha="drop"):
    if isinstance(path_or_bytes, (bytes, bytearray)):
        img = Image.open(io.BytesIO(bytes(path_or_bytes)))
    else:
        img = Image.open(path_or_bytes)
    img.load()
    if alpha in ("white", "black") and img.mode in ("RGBA", "LA", "P"):
        img = img.convert("RGBA")
        bg = Image.new("RGBA", img.size,
                       (255, 255, 255, 255) if alpha == "white" else (0, 0, 0, 255))
        img = Image.alpha_composite(bg, img)
    return img.convert("RGB")


def preprocess(img, resample="bilinear"):
    """PIL RGB image -> float32 CHW array, ImageNet-normalized."""
    resized = img.resize((IMG_W, IMG_H), RESAMPLE[resample])
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    arr = (arr - MEAN) / STD
    return np.ascontiguousarray(arr.transpose(2, 0, 1))


class Embedder:
    def __init__(self, model_path, resample="bilinear", alpha="drop", batch=32):
        import onnxruntime as ort
        opts = ort.SessionOptions()
        self.session = ort.InferenceSession(
            model_path, opts, providers=["CPUExecutionProvider"])
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        # Fixed batch dim in the export -> embed one at a time.
        self.batch = batch if not isinstance(inp.shape[0], int) else 1
        self.resample, self.alpha = resample, alpha

    def embed_images(self, images):
        """List of PIL RGB images -> (n, DIM) float32 L2-normalized."""
        out = []
        for i in range(0, len(images), self.batch):
            chunk = images[i:i + self.batch]
            x = np.stack([preprocess(im, self.resample) for im in chunk])
            y = self.session.run(None, {self.input_name: x})[0]
            out.append(np.asarray(y, dtype=np.float32).reshape(len(chunk), DIM))
        emb = np.concatenate(out) if out else np.zeros((0, DIM), np.float32)
        norms = np.linalg.norm(emb, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        return emb / norms

    def embed_paths(self, paths, concurrency=8):
        """Embed image files; returns (embeddings, failures[(path, err)]).
        Failed rows are NaN in the embedding matrix."""
        def load(path):
            try:
                return load_image_rgb(path, self.alpha), None
            except Exception as e:
                return None, f"{path}: {e}"
        with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as ex:
            loaded = list(ex.map(load, paths))
        emb = np.full((len(paths), DIM), np.nan, dtype=np.float32)
        ok_idx = [i for i, (im, _) in enumerate(loaded) if im is not None]
        if ok_idx:
            emb[ok_idx] = self.embed_images([loaded[i][0] for i in ok_idx])
        failures = [err for _, err in loaded if err]
        return emb, failures


def read_index(path):
    """Parse a KTE1 index -> (ids int64[n], embeddings float32[n,dim] dequantized)."""
    with open(path, "rb") as f:
        blob = f.read()
    if len(blob) < 16 or blob[:4] != b"KTE1":
        raise ValueError(f"{path}: not a KTE1 index")
    version, count, dim, reserved = struct.unpack_from("<IIHH", blob, 4)
    expected = 16 + count * 4 + count * 4 + count * dim
    if version != 1 or dim != DIM or reserved != 0 or len(blob) != expected:
        raise ValueError(
            f"{path}: unexpected header version={version} count={count} "
            f"dim={dim} reserved={reserved} bytes={len(blob)} (expected {expected})")
    ids = np.frombuffer(blob, dtype="<u4", count=count, offset=16).astype(np.int64)
    scales = np.frombuffer(blob, dtype="<f4", count=count, offset=16 + count * 4)
    data = np.frombuffer(blob, dtype=np.int8, count=count * dim,
                         offset=16 + count * 8).reshape(count, dim)
    emb = data.astype(np.float32) * scales[:, None]
    return ids, emb


def quantize(emb):
    """(n,DIM) unit rows -> (int8 data, float32 per-row scales)."""
    scales = np.max(np.abs(emb), axis=1) / 127.0
    scales[scales == 0] = 1.0
    q = np.clip(np.round(emb / scales[:, None]), -127, 127).astype(np.int8)
    return q, scales.astype(np.float32)


def write_index(out_dir, ids, emb):
    """Write embed-index.bin + manifest.json atomically; return manifest."""
    order = np.argsort(ids)
    ids, emb = ids[order], emb[order]
    q, scales = quantize(emb)
    header = b"KTE1" + struct.pack("<IIHH", 1, len(ids), DIM, 0)
    blob = (header + ids.astype("<u4").tobytes()
            + scales.astype("<f4").tobytes() + q.tobytes())
    sha = hashlib.sha256(blob).hexdigest()
    os.makedirs(out_dir, exist_ok=True)
    tmp = os.path.join(out_dir, "embed-index.bin.tmp")
    with open(tmp, "wb") as f:
        f.write(blob)
    os.replace(tmp, os.path.join(out_dir, "embed-index.bin"))
    manifest = {
        "version": f"v1-{time.strftime('%Y-%m-%d')}-{sha[:8]}",
        "count": int(len(ids)),
        "dim": DIM,
        "bytes": len(blob),
        "sha256": sha,
        "model": MODEL_ID,
        "modelSha256": MODEL_SHA256,
        "quant": "int8 per-row scale",
        "builtOn": time.strftime("%Y-%m-%d"),
    }
    with open(os.path.join(out_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    return manifest


class EmbedCache:
    """fp32 embeddings keyed by (pid, image sha256), pinned to model+preprocess."""

    def __init__(self, path, prep_id):
        self.path, self.prep_id = path, prep_id
        self.entries = {}   # pid -> (image_digest bytes, emb float32[DIM])
        if os.path.exists(path):
            try:
                with np.load(path, allow_pickle=False) as z:
                    meta = json.loads(str(z["meta"]))
                    if meta.get("modelSha256") != MODEL_SHA256 or \
                            meta.get("preprocess") != prep_id:
                        print("embed cache invalidated (model/preprocess changed)")
                    else:
                        ids, hashes, emb = z["ids"], z["hashes"], z["emb"]
                        for i, pid in enumerate(ids):
                            if hashes.dtype == np.uint8:
                                digest = hashes[i].tobytes()
                            else:  # legacy S32: numpy stripped trailing NULs
                                digest = hashes[i].tobytes().ljust(32, b"\0")
                            self.entries[int(pid)] = (digest, emb[i])
            except Exception as e:
                print(f"warning: ignoring unreadable embed cache {path}: {e}")
                self.entries = {}

    def get(self, pid, digest):
        hit = self.entries.get(pid)
        return hit[1] if hit and hit[0] == digest else None

    def put(self, pid, digest, emb):
        self.entries[pid] = (digest, np.asarray(emb, dtype=np.float32))

    def save(self, keep_pids=None):
        pids = sorted(p for p in self.entries
                      if keep_pids is None or p in keep_pids)
        meta = {"modelSha256": MODEL_SHA256, "preprocess": self.prep_id,
                "dim": DIM}
        tmp = self.path + ".tmp.npz"
        # Uncompressed: fp32 embeddings barely deflate, and compressing
        # 29 MB made no-op incremental runs take ~2 minutes.
        np.savez(
            tmp,
            ids=np.array(pids, dtype=np.int64),
            # uint8, not S32: numpy S-dtype strips trailing NUL bytes, so
            # digests ending in 0x00 (~1/256 of rows) would never match.
            hashes=np.frombuffer(b"".join(self.entries[p][0] for p in pids),
                                 dtype=np.uint8).reshape(-1, 32).copy()
                   if pids else np.zeros((0, 32), np.uint8),
            emb=np.stack([self.entries[p][1] for p in pids])
                if pids else np.zeros((0, DIM), np.float32),
            meta=np.array(json.dumps(meta)))
        os.replace(tmp, self.path)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--limit", type=int, default=0, help="only first N pids (smoke test)")
    ap.add_argument("--batch", type=int, default=32)
    ap.add_argument("--concurrency", type=int, default=16,
                    help="image hash/decode threads")
    ap.add_argument("--cache-dir", default=os.path.join(ROOT, "data/scan-index-cache"))
    ap.add_argument("--out-dir", default=os.path.join(ROOT, "data/scan-index-v2"))
    ap.add_argument("--embed-cache", default=None,
                    help="default: <out-dir>/embed-cache.npz")
    ap.add_argument("--model", default=os.path.join(ROOT, "data/scan-models/embedder_web.onnx"))
    ap.add_argument("--no-download", action="store_true")
    ap.add_argument("--force-download", action="store_true")
    ap.add_argument("--force", action="store_true", help="re-embed everything")
    ap.add_argument("--seed-from-index", default=None,
                    help="seed cache from an existing KTE1 index (prototype conversion)")
    ap.add_argument("--verify-spot", type=int, default=0,
                    help="re-embed N random reused rows; fail if cosine <= 0.99")
    ap.add_argument("--verify-seed", type=int, default=20261218)
    ap.add_argument("--catalogue-sql", default=None,
                    help="authoritative pid->image via catalogue backup SQL")
    ap.add_argument("--resample", choices=sorted(RESAMPLE), default="bilinear")
    ap.add_argument("--alpha", choices=["drop", "white", "black"], default="drop")
    args = ap.parse_args()
    t0 = time.time()

    paths = (catalogue_image_paths(args.catalogue_sql, args.cache_dir)
             if args.catalogue_sql else scan_image_paths(args.cache_dir))
    pids = sorted(paths)
    if args.limit:
        pids = pids[:args.limit]
    if not pids:
        raise SystemExit(f"no cached images found in {args.cache_dir}")
    print(f"catalogue images: {len(pids)}")

    def digest_of(pid):
        with open(paths[pid], "rb") as f:
            return pid, hashlib.sha256(f.read()).digest()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as ex:
        digests = dict(ex.map(digest_of, pids))

    prep_id = preprocess_id(args.resample, args.alpha)
    cache_path = args.embed_cache or os.path.join(args.out_dir, "embed-cache.npz")
    os.makedirs(args.out_dir, exist_ok=True)
    cache = EmbedCache(cache_path, prep_id)
    if args.force:
        cache.entries = {}

    seeded = 0
    if args.seed_from_index:
        seed_ids, seed_emb = read_index(args.seed_from_index)
        seed_by_pid = {int(pid): seed_emb[i] for i, pid in enumerate(seed_ids)}
        for pid in pids:
            if pid in seed_by_pid and cache.get(pid, digests[pid]) is None:
                emb = seed_by_pid[pid]
                norm = np.linalg.norm(emb)
                cache.put(pid, digests[pid], emb / norm if norm else emb)
                seeded += 1
        print(f"seeded {seeded} embeddings from {args.seed_from_index} "
              f"({len(seed_ids)} rows)")

    reused = [pid for pid in pids if cache.get(pid, digests[pid]) is not None]
    reused_set = set(reused)
    todo = [pid for pid in pids if pid not in reused_set]
    print(f"reused {len(reused)} cached, embedding {len(todo)} new/changed")

    embedder = None
    failures = []
    if todo or args.verify_spot:
        ensure_model(args.model, download=not args.no_download,
                     force=args.force_download)
        embedder = Embedder(args.model, args.resample, args.alpha, args.batch)
        print(f"model batch size: {embedder.batch}")

    if args.verify_spot and reused:
        rng = np.random.default_rng(args.verify_seed)
        sample = list(rng.choice(reused, size=min(args.verify_spot, len(reused)),
                                 replace=False))
        fresh, fails = embedder.embed_paths([paths[int(p)] for p in sample],
                                            args.concurrency)
        failures += fails
        cos = np.array([float(fresh[i] @ cache.get(int(pid), digests[int(pid)]))
                        for i, pid in enumerate(sample)])
        print(f"spot verify n={len(sample)}: cosine min={cos.min():.4f} "
              f"mean={cos.mean():.4f} (worst pid {int(sample[int(np.argmin(cos))])})")
        if cos.min() <= 0.99:
            raise SystemExit("spot verify FAILED: reused embeddings do not match "
                             "fresh embeddings (cosine <= 0.99); not writing index")

    if todo:
        # Embed in chunks so progress is visible and cache saves are periodic.
        for i in range(0, len(todo), 2000):
            chunk = todo[i:i + 2000]
            emb, fails = embedder.embed_paths([paths[p] for p in chunk],
                                              args.concurrency)
            failures += fails
            for j, pid in enumerate(chunk):
                if not np.isnan(emb[j]).any():
                    cache.put(pid, digests[pid], emb[j])
            cache.save(keep_pids=set(pids) | set(cache.entries))
            print(f"  embedded {min(i + 2000, len(todo))}/{len(todo)} "
                  f"({time.time() - t0:.0f}s)")

    final_pids = [pid for pid in pids if cache.get(pid, digests[pid]) is not None]
    if not final_pids:
        raise SystemExit("no embeddings produced; not writing index")
    emb = np.stack([cache.get(pid, digests[pid]) for pid in final_pids])
    manifest = write_index(args.out_dir, np.array(final_pids), emb)
    cache.save(keep_pids=set(final_pids))
    with open(os.path.join(args.out_dir, "failures.log"), "w") as f:
        f.write("\n".join(failures) + ("\n" if failures else ""))
    print(json.dumps(manifest, indent=2))
    print(f"seeded {seeded}, reused {len(reused)}, embedded {len(todo)}, "
          f"failures {len(failures)}; {time.time() - t0:.0f}s total")


if __name__ == "__main__":
    main()
