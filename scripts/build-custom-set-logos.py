#!/usr/bin/env python3
"""Build custom logos for sets with no official logo artwork.

Thomas liked the custom Energies logos (2026-12-19) and asked for the
same treatment for every set without a logo, design at Jarvis's
discretion. Audit (Dec 19 cache): 38/222 groups have no logo from
TCGdex or CardCorpus; SVE/MEE already have custom Energies logos.
This script covers the other 36 minus two future sets left on the
generated name tile on purpose:

  - ME07: Flowing Fists (24955, 2027) and First Partner Collection
    2026 (24584) have no singles yet; a custom logo in
    CUSTOM_SET_LOGOS would override the official logo when it lands.

Design, consistent with build-energy-logos.py: black/yellow tile,
era logo where one fits (else a styled set-name title), a yellow
pill naming the distinguishing theme, and a fan of the set's own
representative cards (mascots first for Trainer Kits, then highest
Raw price, name-diverse) from TCGplayer product images. Sets with
no card images (Player Placement, DP Training Kits, Ash vs Team
Rocket, e-Reader Sample) get the title/pill treatment without a fan.

Output is SVG with the composite embedded as base64 JPEG: a text
file, so it pushes through the GitHub snapshot route (binary cannot)
and serves as a normal static asset from public/set-logos/.
Aria-labels are quoteattr-escaped (a raw & invalidates the SVG).

Deterministic given the pinned Dec 19, 2026 TCGCSV cache under
data/2026-12-19/ (products + prices pick the fan cards); downloaded
images cache under data/custom-logo-cache/. Re-run to regenerate.
Optional: --contact-sheet=<path.jpg> writes a labelled contact sheet.
"""
import base64
import io
import json
import math
import os
import sys
import urllib.request
from xml.sax.saxutils import quoteattr

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "public", "set-logos")
CACHE = os.path.join(ROOT, "data", "2026-12-19", "tcgcsv")
IMG_CACHE = os.path.join(ROOT, "data", "custom-logo-cache")
W, H = 1200, 675

ERA = {
    "base": "https://assets.tcgdex.net/en/base/base1/logo.webp",
    "ecard": "https://assets.tcgdex.net/en/ecard/ecard1/logo.webp",
    "ex": "https://assets.tcgdex.net/en/ex/ex1/logo.webp",
    "dp": "https://assets.tcgdex.net/en/dp/dp1/logo.webp",
    "hgss": "https://assets.tcgdex.net/en/hgss/hgss1/logo.webp",
    "bw": "https://assets.tcgdex.net/en/bw/bw1/logo.webp",
    "xy": "https://assets.tcgdex.net/en/xy/xy1/logo.webp",
    "sm": "https://assets.tcgdex.net/en/sm/sm1/logo.webp",
    "swsh": "https://assets.tcgdex.net/en/swsh/swsh1/logo.webp",
    "sv": "https://assets.tcgdex.net/en/sv/sv01/logo.webp",
}

# gid: file, name, era (key into ERA or None for styled title),
# pill, subtitle, prefer (name substrings, in order), accent, extra
# product ids forced into the fan (sealed kit box when singles have
# no images).
SPECS = [
    dict(gid=24529, file="player-placement-trainer-promos", name="Player Placement Trainer Promos",
         era=None, title=["PLAYER PLACEMENT", "TRAINER PROMOS"], pill="TROPHY PROMOS"),
    dict(gid=23323, file="trading-card-game-classic", name="Trading Card Game Classic",
         era="base", pill="TRADING CARD GAME CLASSIC",
         prefer=["Charizard", "Blastoise", "Venusaur", "Pikachu", "Mewtwo"]),
    dict(gid=24864, file="southeast-asia-exclusives", name="Southeast Asia Exclusives",
         era="sv", pill="SOUTHEAST ASIA EXCLUSIVES"),
    dict(gid=22880, file="prize-pack-series-cards", name="Prize Pack Series Cards",
         era="swsh", pill="PRIZE PACK SERIES"),
    dict(gid=2776, file="first-partner-pack", name="First Partner Pack",
         era="swsh", pill="FIRST PARTNER PACK",
         prefer=["Bulbasaur", "Charmander", "Squirtle", "Pikachu", "Grookey", "Scorbunny", "Sobble"]),
    dict(gid=2282, file="world-championship-decks", name="World Championship Decks",
         era=None, title=["WORLD CHAMPIONSHIP", "DECKS"], pill="WORLDS DECK REPRINTS"),
    dict(gid=2208, file="sm-trainer-kit-sandslash-ninetales",
         name="SM Trainer Kit: Alolan Sandslash & Alolan Ninetales",
         era="sm", pill="TRAINER KIT", subtitle="ALOLAN SANDSLASH & ALOLAN NINETALES",
         prefer=["Alolan Ninetales", "Alolan Sandslash", "Alolan Vulpix", "Alolan Sandshrew"]),
    dict(gid=2069, file="sm-trainer-kit-lycanroc-raichu",
         name="SM Trainer Kit: Lycanroc & Alolan Raichu",
         era="sm", pill="TRAINER KIT", subtitle="LYCANROC & ALOLAN RAICHU",
         prefer=["Lycanroc", "Alolan Raichu", "Rockruff"], exclude=[152868]),  # Pikachu image is a placeholder
    dict(gid=23095, file="ash-vs-team-rocket-deck-kit", name="Ash vs Team Rocket Deck Kit (JP Exclusive)",
         era="sm", pill="ASH vs TEAM ROCKET", subtitle="JP EXCLUSIVE DECK KIT"),
    dict(gid=1938, file="alternate-art-promos", name="Alternate Art Promos",
         era="xy", pill="ALTERNATE ART PROMOS"),
    dict(gid=1840, file="deck-exclusives", name="Deck Exclusives",
         era=None, title=["DECK", "EXCLUSIVES"], pill="THEME DECK EXCLUSIVES"),
    dict(gid=1539, file="league-championship-cards", name="League & Championship Cards",
         era=None, title=["LEAGUE &", "CHAMPIONSHIP CARDS"], pill="PLAY! POKEMON PRIZES"),
    dict(gid=1796, file="xy-trainer-kit-pikachu-libre-suicune",
         name="XY Trainer Kit: Pikachu Libre & Suicune",
         era="xy", pill="TRAINER KIT", subtitle="PIKACHU LIBRE & SUICUNE",
         prefer=["Pikachu Libre", "Suicune", "Eevee"]),
    dict(gid=1536, file="xy-trainer-kit-latias-latios", name="XY Trainer Kit: Latias & Latios",
         era="xy", pill="TRAINER KIT", subtitle="LATIAS & LATIOS",
         prefer=["Latias", "Latios"]),
    dict(gid=1533, file="xy-trainer-kit-bisharp-wigglytuff",
         name="XY Trainer Kit: Bisharp & Wigglytuff",
         era="xy", pill="TRAINER KIT", subtitle="BISHARP & WIGGLYTUFF",
         extra=[97792], prefer=["Trevor"]),
    dict(gid=1532, file="xy-trainer-kit-sylveon-noivern", name="XY Trainer Kit: Sylveon & Noivern",
         era="xy", pill="TRAINER KIT", subtitle="SYLVEON & NOIVERN",
         prefer=["Sylveon", "Noivern", "Eevee", "Noibat"]),
    dict(gid=1538, file="bw-trainer-kit-excadrill-zoroark", name="BW Trainer Kit: Excadrill & Zoroark",
         era="bw", pill="TRAINER KIT", subtitle="EXCADRILL & ZOROARK",
         prefer=["Excadrill", "Zoroark", "Minccino", "Lillipup"]),
    dict(gid=1540, file="hgss-trainer-kit-gyarados-raichu", name="HGSS Trainer Kit: Gyarados & Raichu",
         era="hgss", pill="TRAINER KIT", subtitle="GYARADOS & RAICHU",
         prefer=["Gyarados", "Raichu", "Pikachu", "Magikarp"]),
    dict(gid=1528, file="jumbo-cards", name="Jumbo Cards",
         era=None, title=["JUMBO", "CARDS"], pill="OVERSIZED PROMOS",
         prefer=["Charizard", "Shadow Lugia", "Mewtwo", "Alakazam"]),
    dict(gid=2155, file="countdown-calendar-promos", name="Countdown Calendar Promos",
         era="dp", pill="COUNTDOWN CALENDAR PROMOS"),
    dict(gid=2175, file="burger-king-promos", name="Burger King Promos",
         era="dp", pill="BURGER KING PROMOS"),
    dict(gid=609, file="dp-training-kit-1-blue", name="DP Training Kit 1 Blue",
         era="dp", pill="TRAINING KIT 1", subtitle="BLUE", accent=(64, 140, 255)),
    dict(gid=610, file="dp-training-kit-1-gold", name="DP Training Kit 1 Gold",
         era="dp", pill="TRAINING KIT 1", subtitle="GOLD", accent=(255, 190, 40)),
    dict(gid=1541, file="dp-trainer-kit-manaphy-lucario", name="DP Trainer Kit: Manaphy & Lucario",
         era="dp", pill="TRAINER KIT", subtitle="MANAPHY & LUCARIO",
         prefer=["Lucario", "Manaphy", "Piplup", "Totodile"]),
    dict(gid=1542, file="ex-trainer-kit-2-plusle-minun", name="EX Trainer Kit 2: Plusle & Minun",
         era="ex", pill="TRAINER KIT 2", subtitle="PLUSLE & MINUN",
         prefer=["Plusle", "Minun", "Arcanine", "Charmander"]),
    dict(gid=1853, file="ex-battle-stadium", name="EX Battle Stadium",
         era="ex", pill="BATTLE STADIUM", prefer=["Blaziken", "Gardevoir", "Eevee"]),
    dict(gid=2332, file="professor-program-promos", name="Professor Program Promos",
         era=None, title=["PROFESSOR PROGRAM", "PROMOS"], pill="PROFESSOR REWARDS"),
    dict(gid=2214, file="kids-wb-promos", name="Kids WB Promos",
         era="ex", pill="KIDS WB PROMOS",
         prefer=["Pikachu", "Torchic", "Treecko", "Mudkip", "Wurmple"]),
    dict(gid=1543, file="ex-trainer-kit-1-latias-latios", name="EX Trainer Kit 1: Latias & Latios",
         era="ex", pill="TRAINER KIT 1", subtitle="LATIAS & LATIOS",
         prefer=["Latias", "Latios", "Pikachu"]),
    dict(gid=1455, file="best-of-promos", name="Best of Promos",
         era="ecard", pill="BEST OF PROMOS"),
    dict(gid=24493, file="e-reader-sample-cards", name="e-Reader Sample Cards",
         era="ecard", pill="E-READER SAMPLE CARDS"),
    dict(gid=2205, file="pikachu-world-collection-promos", name="Pikachu World Collection Promos",
         era=None, title=["PIKACHU WORLD", "COLLECTION"], pill="WORLD COLLECTION PROMOS"),
    dict(gid=2289, file="blister-exclusives", name="Blister Exclusives",
         era=None, title=["BLISTER", "EXCLUSIVES"], pill="BLISTER PACK PROMOS"),
    dict(gid=2374, file="miscellaneous-cards-products", name="Miscellaneous Cards & Products",
         era=None, title=["MISCELLANEOUS", "CARDS & PRODUCTS"], pill="SPECIAL RELEASES",
         prefer=["Ancient Mew", "Ditto", "Charmander", "Charizard", "Rayquaza"]),
]


def fetch_image(url, cache_name):
    path = os.path.join(IMG_CACHE, cache_name)
    if not os.path.exists(path):
        req = urllib.request.Request(
            url, headers={"User-Agent": "KalunTCG/0.1 (personal site asset build)"})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
        os.makedirs(IMG_CACHE, exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(data)
    return Image.open(path).convert("RGBA")


def font(size):
    for path in ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                 "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"):
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def fit_font(draw, text, max_w, start):
    size = start
    while size > 20 and draw.textlength(text, font=font(size)) > max_w:
        size -= 4
    return font(size), size


def background(accent=None):
    small_w, small_h = W // 4, H // 4
    img = Image.new("RGB", (small_w, small_h), (10, 10, 8))
    px = img.load()
    ar, ag, ab = accent or (255, 212, 0)
    for sy in range(small_h):
        for sx in range(small_w):
            x, y = sx * 4, sy * 4
            t = x / W * 0.55 + y / H * 0.45
            glow = max(0.0, 1.0 - ((x / W) ** 2 + (y / H) ** 2) ** 0.5)
            r = int(10 + 26 * t + ar * 0.35 * glow ** 2)
            g = int(10 + 20 * t + ag * 0.35 * glow ** 2)
            b = int(8 + 6 * t + ab * 0.35 * glow ** 2)
            px[sx, sy] = (min(r, 255), min(g, 255), min(b, 255))
    return img.resize((W, H), Image.BILINEAR).convert("RGBA")


def rounded_card(card, w):
    h = round(w * card.height / card.width)
    card = card.resize((w, h), Image.LANCZOS)
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], radius=18, fill=255)
    card.putalpha(mask)
    return card


def fan_cards(spec):
    """Representative product ids: mascots first, then Raw price,
    one per base name, up to 7."""
    with open(os.path.join(CACHE, "products", f"{spec['gid']}.json")) as fh:
        products = json.load(fh)["results"]
    with open(os.path.join(CACHE, "prices", f"{spec['gid']}.json")) as fh:
        prices = json.load(fh)["results"]
    price = {}
    for p in prices:
        if p.get("marketPrice"):
            price[p["productId"]] = max(price.get(p["productId"], 0), p["marketPrice"])
    prefer = spec.get("prefer", [])

    def pref_rank(name):
        for i, token in enumerate(prefer):
            if name.lower().startswith(token.lower()):
                return i
        return len(prefer)

    cands = []
    for p in products:
        ext = {e["name"] for e in p.get("extendedData", [])}
        if not ext & {"Number", "Rarity"}:
            continue
        if p.get("imageCount", 0) < 1 or "code card" in p["name"].lower() \
                or p["productId"] in spec.get("exclude", []):
            continue
        cands.append(p)
    cands.sort(key=lambda p: (pref_rank(p["name"]),
                              -math.log10(1 + price.get(p["productId"], 0)),
                              p["productId"]))
    picked, seen = [], set()
    for pid in spec.get("extra", []):
        picked.append(pid)
    for p in cands:
        base = p["name"].split(" - ")[0].split(" (")[0].strip().lower()
        if base in seen:
            continue
        seen.add(base)
        picked.append(p["productId"])
        if len(picked) >= 7:
            break
    if len(picked) < 5:  # e.g. Pikachu World: same base name, many languages
        for p in cands:
            if p["productId"] in picked:
                continue
            picked.append(p["productId"])
            if len(picked) >= 7:
                break
    if not picked:
        return []
    # Best pick centre stage, next picks alternating right/left.
    slots = [None] * len(picked)
    centre = len(picked) // 2
    order = [centre]
    for d in range(1, len(picked)):
        if centre + d < len(picked):
            order.append(centre + d)
        if centre - d >= 0:
            order.append(centre - d)
    for rank, slot in enumerate(order):
        slots[slot] = picked[rank]
    return slots


def draw_fan(img, pids):
    if not pids:
        return
    cards = []
    for pid in pids:
        try:
            cards.append(fetch_image(
                f"https://tcgplayer-cdn.tcgplayer.com/product/{pid}_200w.jpg",
                f"product-{pid}.jpg"))
        except Exception as exc:  # a 403 image just drops from the fan
            print(f"  skip product {pid}: {exc}")
    n = len(cards)
    if not n:
        return
    width = 300 if n >= 6 else 340 if n >= 4 else 380
    # Centre card (best pick) on top: draw edges first.
    order = sorted(range(n), key=lambda i: -abs(i - (n - 1) / 2))
    for slot in order:
        card = rounded_card(cards[slot], width)
        shadow = Image.new("RGBA", card.size, (0, 0, 0, 160))
        shadow.putalpha(card.getchannel("A").point(lambda a: int(a * 0.55)))
        angle = 0 if n == 1 else -16 + 32 * slot / (n - 1)
        rot = -angle
        card_r = card.rotate(rot, expand=True, resample=Image.BICUBIC)
        shadow_r = shadow.rotate(rot, expand=True, resample=Image.BICUBIC).filter(
            ImageFilter.GaussianBlur(10))
        cx = W / 2 if n == 1 else 170 + slot * (W - 340) / (n - 1)
        cy = 585 - abs(slot - (n - 1) / 2) * 18
        img.alpha_composite(shadow_r, (int(cx - shadow_r.width / 2),
                                       int(cy - shadow_r.height / 2) + 14))
        img.alpha_composite(card_r, (int(cx - card_r.width / 2),
                                     int(cy - card_r.height / 2)))


def composite(spec):
    img = background(spec.get("accent"))
    pids = fan_cards(spec)
    print(spec["gid"], spec["name"], "fan:", pids)
    draw_fan(img, pids)
    # Darken the top band so the logo/title reads over the cards.
    band_h = 360 if pids else H
    band = Image.new("RGBA", (W, band_h), (0, 0, 0, 0))
    bd = ImageDraw.Draw(band)
    for y in range(band_h):
        alpha = 215 if not pids else int(225 * (1 - y / band_h) ** 1.3)
        bd.line([(0, y), (W, y)], fill=(5, 5, 4, alpha))
    img.alpha_composite(band, (0, 0))
    draw = ImageDraw.Draw(img)
    y = 30 if pids else 120
    if spec.get("era"):
        logo = fetch_image(ERA[spec["era"]], f"era-{spec['era']}.webp")
        lw = 820
        lh = round(lw * logo.height / logo.width)
        if lh > 215:
            lh = 215
            lw = round(lh * logo.width / logo.height)
        logo = logo.resize((lw, lh), Image.LANCZOS)
        lx = (W - lw) // 2
        shadow = Image.new("RGBA", logo.size, (0, 0, 0, 0))
        shadow.putalpha(logo.getchannel("A").point(lambda a: int(a * 0.65)))
        img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(8)), (lx, y + 7))
        img.alpha_composite(logo, (lx, y))
        y += lh + 20
    else:
        for i, line in enumerate(spec["title"]):
            f, size = fit_font(draw, line, 1040, 118)
            tw = draw.textlength(line, font=f)
            fill = (255, 212, 0, 255) if i == 0 else (245, 242, 230, 255)
            draw.text(((W - tw) / 2 + 3, y + 4), line, font=f, fill=(0, 0, 0, 200))
            draw.text(((W - tw) / 2, y), line, font=f, fill=fill)
            y += size + 14
        y += 10
    # Yellow pill naming the distinguishing theme.
    text = " ".join(spec["pill"]) if len(spec["pill"]) <= 22 else spec["pill"]
    f, size = fit_font(draw, text, 980, 46)
    tw = draw.textlength(text, font=f)
    pw, ph = tw + 72, size + 32
    px0 = (W - pw) / 2
    draw.rounded_rectangle([px0, y, px0 + pw, y + ph], radius=ph / 2,
                           fill=(255, 212, 0, 255), outline=(10, 10, 8, 255), width=4)
    draw.text(((W - tw) / 2, y + (ph - size) / 2 - 4), text, font=f, fill=(10, 10, 8, 255))
    y += ph + 16
    if spec.get("subtitle"):
        f, size = fit_font(draw, spec["subtitle"], 1000, 42)
        tw = draw.textlength(spec["subtitle"], font=f)
        # Dark backing so the subtitle reads over the card fan.
        draw.rounded_rectangle([(W - tw) / 2 - 26, y - 8, (W + tw) / 2 + 26, y + size + 14],
                               radius=18, fill=(5, 5, 4, 205))
        draw.text(((W - tw) / 2, y), spec["subtitle"], font=f, fill=(245, 242, 230, 255))
    return img.convert("RGB")


def main():
    os.makedirs(OUT, exist_ok=True)
    sheet_path = None
    for arg in sys.argv[1:]:
        if arg.startswith("--contact-sheet="):
            sheet_path = arg.split("=", 1)[1]
    thumbs = []
    for spec in SPECS:
        img = composite(spec)
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=80, optimize=True)
        b64 = base64.b64encode(buf.getvalue()).decode()
        label = f"{spec['name']} custom logo"
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" '
            f'viewBox="0 0 {W} {H}" role="img" aria-label={quoteattr(label)}>'
            f'<image width="{W}" height="{H}" href="data:image/jpeg;base64,{b64}"/></svg>\n'
        )
        path = os.path.join(OUT, spec["file"] + ".svg")
        with open(path, "w") as fh:
            fh.write(svg)
        print(path, len(svg), "bytes")
        thumbs.append((spec["name"], img.resize((400, 225), Image.LANCZOS)))
    if sheet_path:
        cols = 4
        rows = math.ceil(len(thumbs) / cols)
        sheet = Image.new("RGB", (cols * 400, rows * 255), (20, 20, 20))
        d = ImageDraw.Draw(sheet)
        for i, (name, thumb) in enumerate(thumbs):
            x, y = (i % cols) * 400, (i // cols) * 255
            sheet.paste(thumb, (x, y))
            d.text((x + 8, y + 230), name[:52], font=font(17), fill=(255, 212, 0))
        sheet.save(sheet_path, "JPEG", quality=85)
        print("contact sheet", sheet_path, sheet.size)


if __name__ == "__main__":
    main()
