#!/usr/bin/env python3
"""Build custom Energies set logos (Thomas, 2026-12-19).

Only two Energies groups exist in the catalogue (SVE 24382, MEE 24461)
and neither has official logo artwork (TCGdex sve/mee logo=null;
CardCorpus fills only the SVE symbol). Each custom logo composites the
era logo (TCGdex sv01/me01) over a fan of that set's own basic energy
cards (TCGplayer product images) on the site's black/yellow tile, with
an ENERGIES label so it cannot be mistaken for the era base set.

Output is SVG with the composite embedded as base64 JPEG: a text file,
so it pushes through the GitHub snapshot route (binary cannot) and
serves as a normal static asset from public/set-logos/.

Deterministic: same source URLs -> same layout. Re-run to regenerate.
"""
import base64
import io
import os
import urllib.request
from xml.sax.saxutils import quoteattr

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "public", "set-logos")
W, H = 1200, 675

SETS = [
    {
        "file": "sve.svg",
        "label": "SVE: Scarlet & Violet Energies custom logo",
        "era_logo": "https://assets.tcgdex.net/en/sv/sv01/logo.webp",
        # Basic Grass..Metal Energy 001-008 (TCGplayer product ids)
        "cards": [475425, 475426, 475427, 475428, 475429, 475430, 475431, 475432],
    },
    {
        "file": "mee.svg",
        "label": "MEE: Mega Evolution Energies custom logo",
        "era_logo": "https://assets.tcgdex.net/en/me/me01/logo.webp",
        "cards": [656263, 656264, 656265, 656266, 656267, 656268, 656269, 656270],
    },
]


def fetch_image(url):
    req = urllib.request.Request(url, headers={"User-Agent": "KalunTCG/0.1 (personal site asset build)"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return Image.open(io.BytesIO(r.read())).convert("RGBA")


def font(size):
    for path in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ):
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def background():
    img = Image.new("RGB", (W, H), (10, 10, 8))
    px = img.load()
    for y in range(H):
        for x in range(0, W, 4):
            # Diagonal black -> warm charcoal, yellow glow top-left.
            t = (x / W * 0.55 + y / H * 0.45)
            glow = max(0.0, 1.0 - ((x / W) ** 2 + (y / H) ** 2) ** 0.5)
            r = int(10 + 26 * t + 90 * glow ** 2)
            g = int(10 + 20 * t + 70 * glow ** 2)
            b = int(8 + 6 * t)
            for dx in range(4):
                if x + dx < W:
                    px[x + dx, y] = (r, g, b)
    return img.convert("RGBA")


def rounded_card(card, w):
    h = round(w * card.height / card.width)
    card = card.resize((w, h), Image.LANCZOS)
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], radius=18, fill=255)
    card.putalpha(mask)
    return card


def composite(spec):
    img = background()
    cards = [fetch_image(f"https://tcgplayer-cdn.tcgplayer.com/product/{pid}_200w.jpg")
             for pid in spec["cards"]]
    # Fan of the 8 basic energies along the bottom, centre cards on top.
    order = [0, 7, 1, 6, 2, 5, 3, 4]
    angles = [-16, -11.5, -7, -2.5, 2.5, 7, 11.5, 16]
    for slot in order:
        card = rounded_card(cards[slot], 300)
        shadow = Image.new("RGBA", card.size, (0, 0, 0, 160))
        shadow.putalpha(card.getchannel("A").point(lambda a: int(a * 0.55)))
        rot = -angles[slot]
        card_r = card.rotate(rot, expand=True, resample=Image.BICUBIC)
        shadow_r = shadow.rotate(rot, expand=True, resample=Image.BICUBIC).filter(
            ImageFilter.GaussianBlur(10))
        cx = 150 + slot * (W - 300) / 7
        cy = 565 - abs(slot - 3.5) * 16
        img.alpha_composite(shadow_r, (int(cx - shadow_r.width / 2), int(cy - shadow_r.height / 2) + 14))
        img.alpha_composite(card_r, (int(cx - card_r.width / 2), int(cy - card_r.height / 2)))
    # Darken the top band so the era logo reads over the cards.
    band = Image.new("RGBA", (W, 330), (0, 0, 0, 0))
    bd = ImageDraw.Draw(band)
    for y in range(330):
        bd.line([(0, y), (W, y)], fill=(5, 5, 4, int(215 * (1 - y / 330) ** 1.4)))
    img.alpha_composite(band, (0, 0))
    # Era logo, centred, with a soft shadow.
    logo = fetch_image(spec["era_logo"])
    lw = 840
    logo = logo.resize((lw, round(lw * logo.height / logo.width)), Image.LANCZOS)
    lx, ly = (W - lw) // 2, 26
    shadow = Image.new("RGBA", logo.size, (0, 0, 0, 0))
    shadow.putalpha(logo.getchannel("A").point(lambda a: int(a * 0.65)))
    img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(8)), (lx, ly + 7))
    img.alpha_composite(logo, (lx, ly))
    # ENERGIES pill under the era logo.
    draw = ImageDraw.Draw(img)
    text = "E N E R G I E S"
    f = font(46)
    tw = draw.textlength(text, font=f)
    pw, ph = tw + 72, 76
    px0, py0 = (W - pw) / 2, ly + logo.height + 18
    draw.rounded_rectangle([px0, py0, px0 + pw, py0 + ph], radius=ph / 2,
                           fill=(255, 212, 0, 255), outline=(10, 10, 8, 255), width=4)
    draw.text(((W - tw) / 2, py0 + (ph - 46) / 2 - 4), text, font=f, fill=(10, 10, 8, 255))
    return img.convert("RGB")


def main():
    os.makedirs(OUT, exist_ok=True)
    for spec in SETS:
        img = composite(spec)
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=86, optimize=True)
        b64 = base64.b64encode(buf.getvalue()).decode()
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" '
            f'viewBox="0 0 {W} {H}" role="img" aria-label={quoteattr(spec["label"])}>'
            f'<image width="{W}" height="{H}" href="data:image/jpeg;base64,{b64}"/></svg>\n'
        )
        path = os.path.join(OUT, spec["file"])
        with open(path, "w") as fh:
            fh.write(svg)
        print(path, len(svg), "bytes")


if __name__ == "__main__":
    main()
