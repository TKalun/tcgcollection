#!/usr/bin/env python3
"""Build the Phase 1 scanner fingerprint index (see SCANNER_PLAN.md).

Reads singles + image_url from a catalogue source (default: the staging
backup SQL), downloads each card image once into a local cache
(data/scan-index-cache/, never committed), hashes 1 variant per card (slim index;
the matcher hashes 15 query crops at scan time) with the identical math as public/scan-match.js, and writes:
  data/scan-index/scan-index.bin      versioned binary index (~1.7 MB slim)
  data/scan-index/manifest.json       version/count/bytes/sha256/coverage

Upload both to the SCAN_INDEX KV namespace (keys "index" / "manifest");
the Worker serves them auth-gated at /api/scan-index/*. Rebuild when the
catalogue gains sets: cached images are reused, only new/changed URLs
download. Daily price sync does not touch the index.

Usage:
  python3 scripts/build-scan-index.py [--limit N] [--concurrency 8]
                                      [--catalogue-sql PATH]
Requires: Pillow, numpy.
"""
import argparse, concurrent.futures, hashlib, io, json, os, sqlite3, struct, sys, time
import urllib.request, urllib.error
import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CANON_W, CANON_H = 100, 140
HASH_BYTES = 56
AUG_SCALES = [1.0, 0.9, 0.8]
AUG_OFFSETS = [(0.0, 0.0), (0.05, 0.035), (-0.05, -0.035)]


def augment_crops():
    crops = []
    for scale in AUG_SCALES:
        for dx, dy in AUG_OFFSETS:
            x0 = (1 - scale) / 2 + dx
            y0 = (1 - scale) / 2 + dy
            crops.append((x0, y0, x0 + scale, y0 + scale))
    return crops


_WEIGHT_CACHE = {}


def resize_gray(src, dw, dh, crop=(0.0, 0.0, 1.0, 1.0)):
    """Box-average resize, identical math to scan-match.js resizeGray."""
    h, w = src.shape
    sx0, sy0, sx1, sy1 = crop[0] * w, crop[1] * h, crop[2] * w, crop[3] * h

    def weights(d, s0, s1, n):
        m = np.zeros((d, n))
        for i in range(d):
            r0 = s0 + (s1 - s0) * i / d
            r1 = s0 + (s1 - s0) * (i + 1) / d
            for j in range(max(0, int(np.floor(r0))), min(n, int(np.ceil(r1)))):
                m[i, j] = max(0.0, min(r1, j + 1) - max(r0, j))
            total = m[i].sum()
            if total:
                m[i] /= total
        return m

    key = (dw, dh, crop, w, h)
    if key not in _WEIGHT_CACHE:
        _WEIGHT_CACHE[key] = (weights(dh, sy0, sy1, h), weights(dw, sx0, sx1, w))
    wy, wx = _WEIGHT_CACHE[key]
    return wy @ src @ wx.T


def pack_bits(bits):
    out = bytearray((len(bits) + 7) // 8)
    for i, b in enumerate(bits):
        if b:
            out[i >> 3] |= 1 << (7 - (i & 7))
    return bytes(out)


def dhash_bits(gray, cols, rows, crop):
    small = resize_gray(gray, cols + 1, rows, crop)
    return (small[:, :-1] > small[:, 1:]).ravel()


_DCT = np.array([[np.cos((2 * x + 1) * u * np.pi / 64) for x in range(32)]
                 for u in range(8)])


def phash_bits(gray, crop):
    small = resize_gray(gray, 32, 32, crop)
    coeff = (_DCT @ small @ _DCT.T).ravel()
    median = np.median(coeff[1:])
    return coeff > median


def hash_card(gray, crop=(0.0, 0.0, 1.0, 1.0)):
    x0, y0, x1, y1 = crop
    art = (x0 + 0.07 * (x1 - x0), y0 + 0.10 * (y1 - y0),
           x0 + 0.93 * (x1 - x0), y0 + 0.55 * (y1 - y0))
    return (pack_bits(dhash_bits(gray, 8, 8, crop))
            + pack_bits(phash_bits(gray, crop))
            + pack_bits(dhash_bits(gray, 8, 8, art))
            + pack_bits(dhash_bits(gray, 16, 16, crop)))


def catalogue_rows(sql_path):
    con = sqlite3.connect(":memory:")
    with open(sql_path, encoding="utf-8") as f:
        con.executescript(f.read())
    rows = con.execute(
        "SELECT product_id, name, image_url FROM cards "
        "WHERE kind='single' AND image_url IS NOT NULL ORDER BY product_id").fetchall()
    total = con.execute(
        "SELECT COUNT(*) FROM cards WHERE kind='single'").fetchone()[0]
    return rows, total


def tcgplayer_fallbacks():
    """product_id -> TCGplayer imageUrl from cached TCGCSV products, for
    TCGdex URLs that 404 (110 at first build)."""
    import glob
    out = {}
    for path in glob.glob(os.path.join(ROOT, "data/20*/tcgcsv/products/*.json")):
        try:
            with open(path) as f:
                data = json.load(f)
        except Exception:
            continue
        for prod in data.get("results", []):
            if prod.get("imageCount", 0) >= 1 and prod.get("imageUrl"):
                out[prod["productId"]] = prod["imageUrl"]
    return out


FALLBACKS = {}


def fetch_image(pid, url, cache_dir):
    key = hashlib.sha256(url.encode()).hexdigest()[:12]
    path = os.path.join(cache_dir, f"{pid}_{key}.img")
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path, True
    headers = {"User-Agent": "KalunTCG-scanner-index/1.0 (private collection tracker; cached once)"}
    try:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=30) as res:
            data = res.read()
    except urllib.error.HTTPError:
        fallback = FALLBACKS.get(pid)
        if not fallback or fallback == url:
            raise
        req = urllib.request.Request(fallback, headers=headers)
        with urllib.request.urlopen(req, timeout=30) as res:
            data = res.read()
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)
    return path, False


def hash_image(path, variants=1):
    with Image.open(path) as img:
        gray = np.asarray(
            img.convert("L").resize((CANON_W, CANON_H), Image.BILINEAR),
            dtype=np.float64)
    if variants == 1:
        return hash_card(gray)
    return b"".join(hash_card(gray, crop) for crop in augment_crops())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--variants", type=int, choices=[1, 9], default=1,
                    help="1 = slim index (default), 9 = legacy augmented")
    ap.add_argument("--concurrency", type=int, default=8)
    ap.add_argument("--catalogue-sql",
                    default=os.path.join(ROOT, "backups/backup-2026-12-16-pre-migration-002.sql"))
    ap.add_argument("--out-dir", default=os.path.join(ROOT, "data/scan-index"))
    args = ap.parse_args()

    global FALLBACKS
    FALLBACKS = tcgplayer_fallbacks()
    rows, total_singles = catalogue_rows(args.catalogue_sql)
    if args.limit:
        rows = rows[:args.limit]
    cache_dir = os.path.join(ROOT, "data/scan-index-cache")
    os.makedirs(cache_dir, exist_ok=True)
    os.makedirs(args.out_dir, exist_ok=True)
    print(f"singles with images: {len(rows)} of {total_singles}")

    results, failures, downloaded = {}, [], 0
    t0 = time.time()

    def work(row):
        pid, name, url = row
        try:
            path, cached = fetch_image(pid, url, cache_dir)
            return pid, hash_image(path, args.variants), cached, None
        except Exception as e:  # 404s, decode errors: skip + log, never fatal
            return pid, None, False, f"{pid} {name}: {e}"

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as ex:
        for i, (pid, hashes, cached, err) in enumerate(ex.map(work, rows), 1):
            if err:
                failures.append(err)
            else:
                results[pid] = hashes
                downloaded += 0 if cached else 1
            if i % 2000 == 0:
                print(f"  {i}/{len(rows)} ({time.time()-t0:.0f}s, {len(failures)} failed)")

    ids = sorted(results)
    header = b"KTS1" + struct.pack("<IIBBH", 1, len(ids), args.variants, HASH_BYTES, 0)
    body = b"".join(struct.pack("<I", pid) for pid in ids)
    body += b"".join(results[pid] for pid in ids)
    blob = header + body
    sha = hashlib.sha256(blob).hexdigest()
    version = f"v2-{time.strftime('%Y-%m-%d')}-{sha[:8]}"
    index_path = os.path.join(args.out_dir, "scan-index.bin")
    with open(index_path, "wb") as f:
        f.write(blob)
    manifest = {
        "version": version,
        "count": len(ids),
        "variants": args.variants,
        "hashBytes": HASH_BYTES,
        "bytes": len(blob),
        "sha256": sha,
        "singlesTotal": total_singles,
        "coveragePct": round(100 * len(ids) / total_singles, 2) if total_singles else 0,
        "builtOn": time.strftime("%Y-%m-%d"),
        "failures": len(failures),
    }
    with open(os.path.join(args.out_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    with open(os.path.join(args.out_dir, "failures.log"), "w") as f:
        f.write("\n".join(failures))
    print(json.dumps(manifest, indent=2))
    print(f"downloaded {downloaded} new images; {len(failures)} failures "
          f"(see failures.log); {time.time()-t0:.0f}s total")


if __name__ == "__main__":
    main()
