// Pure logic shared by the Worker and unit tests. No Cloudflare APIs here.

export const CONDITIONS = ["NM", "LP", "MP", "HP", "DMG"];
// Thomas's estimate factors (approved 2026-12-14). Estimates, not measured prices.
export const CONDITION_FACTOR = { NM: 1, LP: 0.85, MP: 0.75, HP: 0.6, DMG: 0.4 };

export function normalizeCondition(v) {
  if (!v) return "NM";
  const s = String(v).trim().toLowerCase();
  const map = {
    nm: "NM", "near mint": "NM",
    lp: "LP", "lightly played": "LP",
    mp: "MP", "moderately played": "MP",
    hp: "HP", "heavily played": "HP",
    dmg: "DMG", damaged: "DMG",
  };
  return map[s] || null; // null = unknown, caller decides (import counts as NM + note)
}

export function conditionValue(marketUsd, condition, qty = 1) {
  if (marketUsd == null) return null;
  const f = CONDITION_FACTOR[condition];
  if (f == null) throw new Error(`unknown condition ${condition}`);
  return Math.round(marketUsd * f * qty * 100) / 100;
}

// holdings: [{condition, qty}] for one card in one portfolio AND one finish
// (the caller scopes rows to the chosen finish; '' = default finish).
// + always adds NM; - removes worst condition first within that finish
// (Thomas, 2026-12-14; finish scoping 2026-12-15).
export function planAdjust(holdings, delta) {
  const by = Object.fromEntries(CONDITIONS.map((c) => [c, 0]));
  for (const h of holdings) by[h.condition] = (by[h.condition] || 0) + h.qty;
  if (delta > 0) by.NM += delta;
  else {
    let remove = -delta;
    for (const c of [...CONDITIONS].reverse()) {
      const take = Math.min(by[c], remove);
      by[c] -= take; remove -= take;
      if (!remove) break;
    }
    if (remove) throw new Error("cannot remove more copies than held");
  }
  return CONDITIONS.filter((c) => by[c] > 0).map((c) => ({ condition: c, qty: by[c] }));
}

export function isAllowlisted(email, allowlist) {
  if (!email) return false;
  const e = String(email).trim().toLowerCase();
  return allowlist.some((a) => String(a).trim().toLowerCase() === e);
}

// --- Import matching -------------------------------------------------------
export function normKey(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
export function normNumber(s) {
  // "088/198" -> "88", "SWSH085" -> "swsh85", "40" -> "40"
  const first = String(s ?? "").split("/")[0].trim().toLowerCase();
  const m = first.match(/^([a-z]*)0*(\d+)([a-z]*)$/);
  return m ? `${m[1]}${m[2]}${m[3]}` : normKey(first);
}

// --- Finish (prices.sub_type) mapping -------------------------------------
// holdings.finish is '' for the default finish (cards.variant when set, else
// the Normal -> Holofoil -> Reverse Holofoil -> alphabetical price row, the
// same order the Worker's marketSql uses) or an exact prices.sub_type name
// ('Reverse Holofoil', '1st Edition', ...) for a non-default finish. Storing
// '' instead of the default's name keeps one canonical row per copy type even
// if ingest later changes which sub_type is the default.
export const FINISH_SUB_TYPES = [
  "Normal", "Holofoil", "Reverse Holofoil",
  "1st Edition", "Unlimited", "1st Edition Holofoil", "Unlimited Holofoil",
];
const FINISH_ALIASES = {
  "": "", default: "", standard: "",
  normal: "Normal", regular: "Normal", "non holo": "Normal",
  "non holofoil": "Normal", "non holographic": "Normal",
  holo: "Holofoil", holofoil: "Holofoil", holographic: "Holofoil", foil: "Holofoil",
  "reverse holo": "Reverse Holofoil", "reverse holofoil": "Reverse Holofoil",
  "reverse holographic": "Reverse Holofoil", "reverse foil": "Reverse Holofoil",
  "rev holo": "Reverse Holofoil", "rev holofoil": "Reverse Holofoil", rh: "Reverse Holofoil",
  "1st edition": "1st Edition", "first edition": "1st Edition", "1st ed": "1st Edition",
  unlimited: "Unlimited",
  "1st edition holo": "1st Edition Holofoil",
  "1st edition holofoil": "1st Edition Holofoil",
  "first edition holofoil": "1st Edition Holofoil",
  "unlimited holo": "Unlimited Holofoil",
  "unlimited holofoil": "Unlimited Holofoil",
};
// Collectr Variance / product_sub_type (or an API finish value) -> canonical
// sub_type name, '' for an explicit default, or null when unrecognised
// (e.g. 'Shadowless', 'Cosmos Holo' have no prices.sub_type). Case, spacing
// and punctuation are folded: 'reverse-holo', 'Reverse  Holofoil' both map.
export function canonicalFinishName(raw) {
  if (raw == null) return "";
  const key = normKey(raw);
  return Object.prototype.hasOwnProperty.call(FINISH_ALIASES, key)
    ? FINISH_ALIASES[key] : null;
}
// Which prices row is the default finish for a card, mirroring marketSql.
export function defaultFinishSubType(variant, subTypes) {
  const subs = (subTypes || []).filter(Boolean);
  if (!subs.length) return variant || null;
  if (variant && subs.includes(variant)) return variant;
  for (const name of ["Normal", "Holofoil", "Reverse Holofoil"]) {
    if (subs.includes(name)) return name;
  }
  return [...subs].sort()[0];
}
// Resolve a raw variant/finish against one card's priced sub_types.
// Returns { finish, warning }: finish is '' (default) or an exact sub_type.
// An unrecognised variant, or a recognised finish with no price row for this
// card, falls back to the default finish WITH a warning — never silently,
// because the copy would otherwise be valued at the wrong finish's price.
export function resolveFinish(raw, subTypes, variant) {
  const subs = (subTypes || []).filter(Boolean);
  const canonical = canonicalFinishName(raw);
  if (canonical === "") return { finish: "", warning: null };
  if (canonical == null) {
    return { finish: "", warning: `unknown finish "${String(raw).trim()}" — treated as the default finish` };
  }
  if (canonical === defaultFinishSubType(variant, subs)) return { finish: "", warning: null };
  if (subs.includes(canonical)) return { finish: canonical, warning: null };
  return {
    finish: "",
    warning: `finish "${String(raw).trim()}" has no price for this card — treated as the default finish`,
  };
}

// catalogue: [{productId, name, setName, number, variant, subTypes?}]
// row: {name, set, number, variant, condition, qty, grade, sealed}
// Returns {status: matched|ambiguous|unmatched|unsupported, productId?,
//          candidates?, reason?, finish?, warning?}
// Finish is a holdings dimension, not a product dimension: a Reverse
// Holofoil row matches the base product and carries finish='Reverse
// Holofoil'. cards.variant (the default finish) only disambiguates when the
// catalogue genuinely has several products for the same set+number/name.
export function matchImportRow(row, catalogue) {
  if (row.grade) return { status: "unsupported", reason: "graded rows not imported at launch" };
  if (row.sealed) return { status: "unsupported", reason: "sealed rows not imported at launch" };
  const bySetNumber = catalogue.filter(
    (c) => normKey(c.setName) === normKey(row.set) && normNumber(c.number) === normNumber(row.number)
  );
  let pool = bySetNumber;
  if (!pool.length) {
    pool = catalogue.filter(
      (c) => normKey(c.name) === normKey(row.name) && normKey(c.setName) === normKey(row.set)
    );
  }
  if (!pool.length) return { status: "unmatched" };
  if (pool.length > 1 && row.variant) {
    const canonical = canonicalFinishName(row.variant);
    const v = pool.filter((c) =>
      normKey(c.variant) === normKey(row.variant)
      || (canonical && normKey(c.variant) === normKey(canonical)));
    if (v.length === 1) pool = v;
    else if (v.length > 1) pool = v;
    // No variant match among several products: stay ambiguous over the full
    // pool rather than guessing a product; finish resolves at confirm.
  }
  if (pool.length === 1) {
    const { finish, warning } = resolveFinish(row.variant, pool[0].subTypes, pool[0].variant);
    return { status: "matched", productId: pool[0].productId, finish, warning };
  }
  const canonical = canonicalFinishName(row.variant);
  return {
    status: "ambiguous",
    candidates: pool.map((c) => c.productId),
    // Canonical finish name (or '' default); confirm re-resolves it against
    // whichever candidate is picked.
    finish: canonical || "",
    warning: canonical == null && row.variant
      ? `unknown finish "${String(row.variant).trim()}" — treated as the default finish`
      : null,
  };
}

// Minimal CSV parser: quoted fields, commas/semicolons, CRLF.
export function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] || "";
  const delim = firstLine.includes(";") && !firstLine.includes(",") ? ";" : ",";
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? "").trim()])));
}

const HEADER_ALIASES = {
  portfolio: ["portfolio", "list", "binder"],
  name: ["product name", "card name", "name"],
  set: ["set", "set name", "expansion"],
  number: ["card number", "number", "collector number"],
  variant: ["variance", "variant", "printing", "finish"],
  condition: ["card condition", "condition"],
  qty: ["quantity", "qty", "count"],
  category: ["category", "game"],
  grade: ["grade", "grader"],
};
export function normalizeImportRow(raw) {
  const lower = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const pick = (field) => {
    for (const a of HEADER_ALIASES[field]) if (lower[a]) return lower[a];
    return "";
  };
  const condRaw = pick("condition");
  const condition = normalizeCondition(condRaw);
  return {
    portfolio: pick("portfolio"), name: pick("name"), set: pick("set"),
    number: pick("number"), variant: pick("variant"),
    condition: condition || "NM", conditionUnknown: Boolean(condRaw && !condition),
    qty: Math.max(1, parseInt(pick("qty"), 10) || 1),
    category: pick("category"), grade: pick("grade"),
    sealed: /sealed|booster|box|pack|tin|etb/i.test(pick("category")),
    // Preserve a supplied TCGplayer/Collectr product id so preview can
    // match directly (and load only those catalogue rows).
    collectrProductId: raw.collectrProductId ?? raw.productId ?? raw.product_id ?? null,
  };
}

export function round2(x) {
  return Math.round(x * 100) / 100;
}

// Condition-adjusted total for one card's holdings, valued per finish:
// a holding with finish='' uses marketUsd (the default-finish price), a
// named finish uses finishPrices[finish] (exact sub_type -> market_usd),
// falling back to marketUsd when that finish has no price row. An unpriced
// holding counts 0 (unlike conditionValue, which returns null per copy).
export function holdingsValueUsd(marketUsd, holdings, finishPrices) {
  return round2((holdings || []).reduce((sum, h) => {
    const price = h.finish && finishPrices && finishPrices[h.finish] != null
      ? finishPrices[h.finish] : marketUsd;
    return sum + (conditionValue(price, h.condition, h.qty) || 0);
  }, 0));
}

// Percent change, 2dp; null when either side is missing or baseline is 0
// (never invent a change from insufficient price history).
// --- Compact all-card price history (Thomas, 2026-12-15: stay free, daily
// history for every catalogue card, default finish only) -------------------
// price_history stores (product_id, day, cents): day = whole days since
// 1970-01-01 UTC, cents = market_usd * 100 rounded. With the composite PK
// in a WITHOUT ROWID table and no secondary index that is ~25-35 bytes/row,
// vs ~60+ for (product_id, 'YYYY-MM-DD', REAL) plus its PK index.
export function dayNumber(isoDay) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDay ?? ""));
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Number.isFinite(ms) ? Math.floor(ms / 86400000) : null;
}
export function isoDay(dayNum) {
  if (!Number.isInteger(dayNum)) return null;
  return new Date(dayNum * 86400000).toISOString().slice(0, 10);
}
export function priceToCents(usd) {
  if (usd == null || !Number.isFinite(Number(usd)) || Number(usd) < 0) return null;
  return Math.round(Number(usd) * 100);
}
export function centsToUsd(cents) {
  return cents == null ? null : cents / 100;
}
// One history row per product from its stored price rows, at the default
// finish (same selection as marketSql / defaultFinishSubType). A product
// whose default-finish row has no market price gets NO row that day —
// never another finish's price. priceRows: [{productId, subType,
// marketPrice}]; variantByProduct: Map productId -> cards.variant.
export function historyRowsForDay(priceRows, variantByProduct, isoDate) {
  const day = dayNumber(isoDate);
  if (day == null) throw new Error(`bad history date ${isoDate}`);
  const byProduct = new Map();
  for (const r of priceRows || []) {
    if (!byProduct.has(r.productId)) byProduct.set(r.productId, []);
    byProduct.get(r.productId).push(r);
  }
  const out = [];
  for (const [productId, rows] of byProduct) {
    const sub = defaultFinishSubType(variantByProduct?.get(productId), rows.map((r) => r.subType));
    const row = rows.find((r) => r.subType === sub);
    const cents = row ? priceToCents(row.marketPrice) : null;
    if (cents != null) out.push({ product_id: productId, day, cents });
  }
  return out.sort((a, b) => a.product_id - b.product_id);
}

// Explore Set Value: sum of every distinct catalogue single in the set,
// each once at its default-finish Raw price (NM), independent of any
// portfolio. Ingest precomputes this into sync_state set_values_json so
// the gallery never scans the catalogue per load. centsByProduct is the
// default-finish cents map ingest already builds for price history;
// unpriced singles contribute 0.
export function setValuesFromCatalogue(catalogue, centsByProduct) {
  const cents = {};
  for (const c of catalogue || []) {
    if (c.kind !== "single") continue;
    const v = centsByProduct?.get(c.productId);
    if (v != null) cents[c.groupId] = (cents[c.groupId] || 0) + v;
  }
  return Object.fromEntries(Object.entries(cents)
    .map(([gid, v]) => [gid, Math.round(v) / 100]));
}

// --- Set release dates -------------------------------------------------------
// TCGplayer/TCGCSV publishedOn is a real release date at midnight
// ("2025-11-14T00:00:00") for most groups, but for groups with no known
// release date it fills in the fetch timestamp instead (e.g.
// "2026-12-15T20:04:32.0872794Z" — POP Series 1-9, EX Trainer Kits,
// Blister Exclusives, First Partner Pack, Miscellaneous Cards & Products,
// found 2026-12-16). A non-midnight time component therefore means
// "unknown", never a release date: fall back to the joined TCGdex set's
// releaseDate, then CardCorpus's released date (clean/alias mapping or an
// explicit override below), else NULL (frontend shows no date, sorts after
// dated sets).
export function resolvePublishedOn(publishedOn, tcgdexReleaseDate, cardcorpusDate) {
  const real = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.0+)?Z?)?$/
    .exec(String(publishedOn ?? ""));
  if (real) return real[1];
  for (const fallback of [tcgdexReleaseDate, cardcorpusDate]) {
    const m = /^(\d{4}-\d{2}-\d{2})$/.exec(String(fallback ?? ""));
    if (m) return m[1];
  }
  return null;
}

export function pctChange(current, previous) {
  if (current == null || previous == null || previous === 0) return null;
  return round2(((current - previous) / previous) * 100);
}

export function escapeLike(s) {
  return String(s ?? "").replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// --- FX (USD->CAD, Frankfurter/ECB) ----------------------------------------
export const FX_FALLBACK = { rate: 1.4307, asOf: "2026-12-10", source: "Frankfurter / ECB (fallback)" };

// Cached value is JSON {rate, asOf, source, fetchedAt} in sync_state.
export function parseFxCache(value) {
  if (!value) return null;
  try {
    const c = typeof value === "string" ? JSON.parse(value) : value;
    if (!c || !Number.isFinite(c.rate) || c.rate <= 0 || !c.asOf) return null;
    return { rate: c.rate, asOf: c.asOf, source: c.source || "Frankfurter / ECB", fetchedAt: c.fetchedAt || null };
  } catch { return null; }
}

export function isFxCacheFresh(cached, nowMs = Date.now()) {
  if (!cached?.fetchedAt) return false;
  const t = Date.parse(cached.fetchedAt);
  return Number.isFinite(t) && nowMs - t >= 0 && nowMs - t < 24 * 60 * 60 * 1000;
}

// Chain-linked market index (100 on the first day) from real price_history
// rows [{day, product_id, market_usd}]: each step uses only products priced
// on both consecutive days, value-weighted, so catalogue composition changes
// do not fake a move. Days with no matched products carry the index flat.
export function computeMarketIndex(rows) {
  const byDay = new Map();
  for (const r of rows || []) {
    if (r.market_usd == null) continue;
    if (!byDay.has(r.day)) byDay.set(r.day, new Map());
    byDay.get(r.day).set(r.product_id, r.market_usd);
  }
  const days = [...byDay.keys()].sort();
  const out = [];
  let value = 100, prev = null;
  for (const day of days) {
    const cur = byDay.get(day);
    if (prev) {
      let curSum = 0, prevSum = 0;
      for (const [pid, price] of cur) {
        if (prev.has(pid)) { curSum += price; prevSum += prev.get(pid); }
      }
      if (prevSum > 0) value *= curSum / prevSum;
    }
    out.push({ day, value: round2(value) });
    prev = cur;
  }
  return out;
}

// Singles vs sealed classification for TCGCSV products (extendedData has no
// reliable type flag). Reviewed against the full 2026-12-15 catalogue:
// 1,282 code cards (rarity "Code Card", names often containing Pack/Box)
// are "other", not sealed; 586 unnumbered cards carry Card Type (World
// Championship / League / Battle Academy / trainer-kit cards) and are
// singles even though some names contain Pack/Deck; sealed kits, chests,
// stadiums and calendars have no card signals and need the wider keywords.
const SEALED_NAME = /booster|box|pack|tin|bundle|collection|deck|blister|case|display|stadium|chest|kit|calendar|toolkit|tool kit|battle academy|my first battle|trading card game classic|starter set|gift set|commemoration set/i;
export function classifyProduct(p) {
  const ext = Object.fromEntries((p.extendedData || []).map((e) => [e.name, e.value]));
  if (ext.Rarity === "Code Card" || /^code card\b/i.test(p.name)) return "other";
  if (ext.Number) return "single";
  if (ext["Card Type"] || ext.Rarity === "Unconfirmed") return "single";
  if (SEALED_NAME.test(p.name)) return "sealed";
  return "other";
}

// Card image fallback order: TCGdex -> TCGplayer (via TCGCSV) -> placeholder
// (NULL; the frontend renders a name tile, and onerror does the same if a
// stored URL later breaks). Every cached TCGCSV product carries an imageUrl
// of the form https://tcgplayer-cdn.tcgplayer.com/product/<productId>_200w.jpg
// (verified 2026-12-15: 33,123/33,123, id always matching), but imageCount
// is 0 for 1,191 of them — the URL is pattern-generated whether or not an
// image exists, so only imageCount >= 1 counts as a real fallback. The URL
// is re-validated against the pattern + productId so an upstream change
// stores NULL instead of junk. See IMAGE_AUDIT.md for coverage + caveats.
const TCGPLAYER_IMAGE = /^https:\/\/tcgplayer-cdn\.tcgplayer\.com\/product\/(\d+)_200w\.jpg$/;
export function tcgplayerImageUrl(p) {
  if (!p || !(Number(p.imageCount) >= 1)) return null;
  const m = TCGPLAYER_IMAGE.exec(String(p.imageUrl ?? ""));
  if (!m) return null;
  if (p.productId != null && Number(m[1]) !== Number(p.productId)) return null;
  return p.imageUrl;
}
export function pickCardImage(tcgdexUrl, product) {
  if (tcgdexUrl) return { url: tcgdexUrl, source: "tcgdex" };
  const fallback = tcgplayerImageUrl(product);
  if (fallback) return { url: fallback, source: "tcgplayer" };
  return { url: null, source: null };
}

// --- Set logos/symbols: TCGdex -> CardCorpus -> placeholder -----------------
// CardCorpus (cardcorpus.com, CC BY 4.0, static JSON, no key) is the second
// source for set artwork where TCGdex has none (Thomas approved the full
// recommendation 2026-12-16; see CARDCORPUS_AUDIT.md). Clean fills (same set,
// exact/alias name) + parent-set fallback for subsets (Shiny Vault, Galarian/
// Trainer Gallery, Classic Collection borrow the parent logo/symbol, matching
// the preview's subset behaviour). Ambiguous fills are SKIPPED: TCG Classic /
// Prize Pack / Burger King artwork differs per deck/series/year and trainer-kit
// symbols differ between kit halves, so those groups keep the name placeholder
// rather than showing a guessed piece of artwork.
// Alias table: TCGplayer group name -> CardCorpus set id (audit 2026-12-16).
// Groups not listed fall back to an exact normalized-name match against the
// CardCorpus English index (future sets), never a fuzzy guess.
export const CARDCORPUS_ALIASES = {
  // Clean fills (exact/alias)
  "ME06: Delta Reign": "english/delta-reign",
  "McDonald's Promos 2026": "english/mcdonald-s-collection-2026",
  "ME: 30th Celebration": "english/30th-celebration",
  "ME: Mega Evolution Promo": "english/me-black-star-promos",
  "McDonald's Promos 2024": "english/mcdonald-s-collection-2024",
  "SV: Prismatic Evolutions": "english/prismatic-evolutions",
  "SV08: Surging Sparks": "english/surging-sparks",
  "SV07: Stellar Crown": "english/stellar-crown",
  "Trick or Trade BOOster Bundle 2024": "english/2024-trick-or-trade-booster-bundle",
  "Battle Academy 2024": "english/battle-academy-2024",
  "SV05: Temporal Forces": "english/temporal-forces",
  "My First Battle": "english/my-first-battle",
  "McDonald's Promos 2023": "english/mcdonald-s-match-battle-2023",
  "Trick or Trade BOOster Bundle 2023": "english/2023-trick-or-trade-booster-bundle",
  "SV: Scarlet & Violet Promo Cards": "english/sv-black-star-promos",
  "SVE: Scarlet & Violet Energies": "english/scarlet-violet-energies",
  "Trick or Trade BOOster Bundle": "english/2022-trick-or-trade-booster-bundle",
  "McDonald's Promos 2022": "english/mcdonald-s-match-battle-2022",
  "Battle Academy 2022": "english/battle-academy-2022",
  "McDonald's 25th Anniversary Promos": "english/mcdonald-s-25th-anniversary-2021",
  "Battle Academy": "english/battle-academy-2020",
  "McDonald's Promos 2019": "english/mcdonald-s-collection-2019",
  "McDonald's Promos 2018": "english/mcdonald-s-collection-2018",
  "Dragon Majesty": "english/dragon-majesty",
  "McDonald's Promos 2017": "english/mcdonald-s-sun-moon-2017",
  "Shining Legends": "english/shining-legends",
  "McDonald's Promos 2016": "english/mcdonald-s-collection-2016",
  "McDonald's Promos 2015": "english/mcdonald-s-collection-2015",
  "McDonald's Promos 2014": "english/mcdonald-s-xy-2014",
  "McDonald's Promos 2012": "english/mcdonald-s-collection-2012",
  "McDonald's Promos 2011": "english/mcdonald-s-black-white-2011",
  "SM Base Set": "english/sun-moon",
  "Base Set": "english/base-set",
  "Base Set (Shadowless)": "english/base-set",
  "Pikachu World Collection Promos": "english/pikachu-world-collection",
  "First Partner Pack": "english/first-partner-pack",
  // Parent-set fallback (subset groups borrow parent artwork)
  "ME: 30th Celebration Classic Collection": "english/30th-celebration",
  "SWSH: Crown Zenith: Galarian Gallery": "english/crown-zenith",
  "SWSH12: Silver Tempest Trainer Gallery": "english/silver-tempest",
  "SWSH11: Lost Origin Trainer Gallery": "english/lost-origin",
  "SWSH10: Astral Radiance Trainer Gallery": "english/astral-radiance",
  "SWSH09: Brilliant Stars Trainer Gallery": "english/brilliant-stars",
  "Celebrations: Classic Collection": "english/celebrations",
  "Shining Fates: Shiny Vault": "english/shining-fates",
  "Hidden Fates: Shiny Vault": "english/hidden-fates",
};
export const CARDCORPUS_PARENT_FALLBACK = new Set([
  "ME: 30th Celebration Classic Collection",
  "SWSH: Crown Zenith: Galarian Gallery",
  "SWSH12: Silver Tempest Trainer Gallery",
  "SWSH11: Lost Origin Trainer Gallery",
  "SWSH10: Astral Radiance Trainer Gallery",
  "SWSH09: Brilliant Stars Trainer Gallery",
  "Celebrations: Classic Collection",
  "Shining Fates: Shiny Vault",
  "Hidden Fates: Shiny Vault",
]);
// Ambiguous: CardCorpus splits these into per-deck/series/year/halves sets
// with differing artwork — never fill logo/symbol for them (audit 2026-12-16).
export const CARDCORPUS_AMBIGUOUS = new Set([
  "Trading Card Game Classic",
  "Prize Pack Series Cards",
  "Burger King Promos",
  "SM Trainer Kit: Alolan Sandslash & Alolan Ninetales",
  "SM Trainer Kit: Lycanroc & Alolan Raichu",
  "XY Trainer Kit: Pikachu Libre & Suicune",
  "XY Trainer Kit: Latias & Latios",
  "XY Trainer Kit: Bisharp & Wigglytuff",
  "XY Trainer Kit: Sylveon & Noivern",
  "BW Trainer Kit: Excadrill & Zoroark",
  "HGSS Trainer Kit: Gyarados & Raichu",
  "DP Trainer Kit: Manaphy & Lucario",
  "EX Trainer Kit 1: Latias & Latios",
  "EX Trainer Kit 2: Plusle & Minun",
]);
// Real release dates from CardCorpus for fake-timestamp groups whose artwork
// mapping is ambiguous/absent (dates verified against the cached English
// index 2026-12-16). Blister Exclusives / Miscellaneous stay NULL: no true
// date exists for those catch-alls.
export const CARDCORPUS_DATE_OVERRIDES = {
  "EX Trainer Kit 1: Latias & Latios": "2004-06-01",
  "EX Trainer Kit 2: Plusle & Minun": "2006-03-01",
  "First Partner Pack": "2021-03-05",
};
export function cardcorpusImageUrl(pictureId, width = 480) {
  return pictureId ? `https://img.cardcorpus.com/s1/${width}/${pictureId}.avif` : null;
}
// Map a TCGplayer group to its CardCorpus set. ccSets = English index rows
// ({id, name, logo, symbol, released:{date}}). Returns {set, kind} where
// kind is 'clean' | 'parent', or null (ambiguous / no mapping / not in index).
export function cardcorpusSetFor(groupName, ccSets) {
  if (!groupName || CARDCORPUS_AMBIGUOUS.has(groupName)) return null;
  const byId = new Map((ccSets || []).map((s) => [s.id, s]));
  const aliasId = CARDCORPUS_ALIASES[groupName];
  if (aliasId) {
    const set = byId.get(aliasId);
    return set ? { set, kind: CARDCORPUS_PARENT_FALLBACK.has(groupName) ? "parent" : "clean" } : null;
  }
  // Future sets: exact normalized-name match only (era code prefix stripped),
  // and only when unambiguous in the index.
  const key = normSetKey(groupName).replace(/^(?:sv|swsh|sm|xy|bw|hgss|dp|pl|me|sve|mee|mep|svp)\d*(?:\.\d+)?\s+/, "");
  const hits = (ccSets || []).filter((s) => normSetKey(s.name) === key);
  return hits.length === 1 ? { set: hits[0], kind: "clean" } : null;
}
// Custom set logos (Thomas, 2026-12-19): sets with no official logo
// artwork in TCGdex or CardCorpus get generated composites from
// public/set-logos/ (era logo or styled title + theme pill + fan of
// the set's own cards), built by scripts/build-energy-logos.py (SVE/
// MEE) and scripts/build-custom-set-logos.py (the rest). Future sets
// ME07: Flowing Fists and First Partner Collection 2026 are left
// unmapped so an official logo can land when they release. Keyed by
// TCGplayer group_id; the Worker overrides logo_url with these and
// ingest records them (logo_source='custom') on a full catalogue run.
export const CUSTOM_SET_LOGOS = {
  24382: "/set-logos/sve.svg?v=2", // SVE: Scarlet & Violet Energies
  24461: "/set-logos/mee.svg", // MEE: Mega Evolution Energies
  24529: "/set-logos/player-placement-trainer-promos.svg", // Player Placement Trainer Promos
  23323: "/set-logos/trading-card-game-classic.svg", // Trading Card Game Classic
  24864: "/set-logos/southeast-asia-exclusives.svg", // Southeast Asia Exclusives
  22880: "/set-logos/prize-pack-series-cards.svg", // Prize Pack Series Cards
  2776: "/set-logos/first-partner-pack.svg", // First Partner Pack
  2282: "/set-logos/world-championship-decks.svg", // World Championship Decks
  23095: "/set-logos/ash-vs-team-rocket-deck-kit.svg", // Ash vs Team Rocket Deck Kit (JP Exclusive)
  1938: "/set-logos/alternate-art-promos.svg", // Alternate Art Promos
  1840: "/set-logos/deck-exclusives.svg", // Deck Exclusives
  1539: "/set-logos/league-championship-cards.svg", // League & Championship Cards
  1536: "/set-logos/xy-trainer-kit-latias-latios.svg", // XY Trainer Kit: Latias & Latios
  1532: "/set-logos/xy-trainer-kit-sylveon-noivern.svg", // XY Trainer Kit: Sylveon & Noivern
  1538: "/set-logos/bw-trainer-kit-excadrill-zoroark.svg", // BW Trainer Kit: Excadrill & Zoroark
  1540: "/set-logos/hgss-trainer-kit-gyarados-raichu.svg", // HGSS Trainer Kit: Gyarados & Raichu
  1528: "/set-logos/jumbo-cards.svg", // Jumbo Cards
  2155: "/set-logos/countdown-calendar-promos.svg", // Countdown Calendar Promos
  2175: "/set-logos/burger-king-promos.svg", // Burger King Promos
  609: "/set-logos/dp-training-kit-1-blue.svg", // DP Training Kit 1 Blue
  610: "/set-logos/dp-training-kit-1-gold.svg", // DP Training Kit 1 Gold
  1541: "/set-logos/dp-trainer-kit-manaphy-lucario.svg", // DP Trainer Kit: Manaphy & Lucario
  1542: "/set-logos/ex-trainer-kit-2-plusle-minun.svg", // EX Trainer Kit 2: Plusle & Minun
  1853: "/set-logos/ex-battle-stadium.svg", // EX Battle Stadium
  2332: "/set-logos/professor-program-promos.svg", // Professor Program Promos
  2214: "/set-logos/kids-wb-promos.svg", // Kids WB Promos
  1543: "/set-logos/ex-trainer-kit-1-latias-latios.svg", // EX Trainer Kit 1: Latias & Latios
  1455: "/set-logos/best-of-promos.svg", // Best of Promos
  24493: "/set-logos/e-reader-sample-cards.svg", // e-Reader Sample Cards
  2205: "/set-logos/pikachu-world-collection-promos.svg", // Pikachu World Collection Promos
  2289: "/set-logos/blister-exclusives.svg", // Blister Exclusives
  2374: "/set-logos/miscellaneous-cards-products.svg", // Miscellaneous Cards & Products
  2208: "/set-logos/sm-trainer-kit-sandslash-ninetales.svg", // SM Trainer Kit: Alolan Sandslash & Alolan Ninetales
  2069: "/set-logos/sm-trainer-kit-lycanroc-raichu.svg", // SM Trainer Kit: Lycanroc & Alolan Raichu
  1796: "/set-logos/xy-trainer-kit-pikachu-libre-suicune.svg", // XY Trainer Kit: Pikachu Libre & Suicune
  1533: "/set-logos/xy-trainer-kit-bisharp-wigglytuff.svg", // XY Trainer Kit: Bisharp & Wigglytuff
};
// TCGdex first, CardCorpus fills only the missing piece, else placeholder.
export function pickSetArtwork(dexLogo, dexSymbol, ccSet) {
  const logo = dexLogo ? { url: dexLogo, source: "tcgdex" }
    : ccSet?.logo ? { url: cardcorpusImageUrl(ccSet.logo), source: "cardcorpus" }
    : { url: null, source: null };
  const symbol = dexSymbol ? { url: dexSymbol, source: "tcgdex" }
    : ccSet?.symbol ? { url: cardcorpusImageUrl(ccSet.symbol), source: "cardcorpus" }
    : { url: null, source: null };
  return { logo: logo.url, logoSource: logo.source,
           symbol: symbol.url, symbolSource: symbol.source };
}
// TCGdex logo/symbol fields are extensionless base URLs; ingest appends a
// format. A present field does NOT guarantee that format exists: Furious
// Fists (xy3) and Undaunted (hgss3) logo.webp 404 while logo.png serves
// (Thomas spotted both missing 2026-12-19; the broken .webp URL also
// blocked the CardCorpus fallback). Ingest HEAD-probes each format and
// passes the verdicts here: first format probing 200 wins; if every
// probed format misses, return null so CardCorpus/placeholder fills in.
// Unprobed (offline cache gap) keeps the preferred format, as before.
export function pickDexArtworkUrl(base, probes, formats) {
  if (!base) return null;
  let probed = false;
  for (const fmt of formats) {
    const url = `${base}.${fmt}`;
    if (probes && url in probes) {
      probed = true;
      if (probes[url] === 200) return url;
    }
  }
  return probed ? null : `${base}.${formats[0]}`;
}
// TCGdex join overrides where name variants misjoin: "SM Base Set" variants
// collapse to "base set" and uniquely name-match base1 (wrong logo, wrong
// cards); the real TCGdex set is sm1 "Sun & Moon" (logo+symbol both exist).
export const TCGDEX_JOIN_OVERRIDES = { "SM Base Set": "sm1" };

// --- Catalogue set/name joining (TCGCSV <-> TCGdex <-> Collectr/graded) ----
// TCGplayer group names carry era codes ("SV01: Scarlet & Violet Base Set",
// "SWSH07: Evolving Skies") that TCGdex/Collectr set names lack, and promo
// sets are named differently per source. normSetKey folds punctuation/&;
// setNameVariants yields the plausible keys for one name so joins can match
// on any shared variant (ambiguity is resolved by card overlap at ingest).
export function normSetKey(s) {
  return normKey(String(s ?? "").replace(/&/g, " and "));
}

const SET_CODE_PREFIX = /^(?:sv|swsh|sm|xy|bw|hgss|dp|pl|me|sve|mee|mep|svp)\d*(?:\.\d+)?\s+/;
// Era promo sets are named by era words on TCGplayer/Collectr and by code on
// TCGdex ("Sword & Shield Promo" vs "SWSH Black Star Promos").
const PROMO_ALIASES = [
  [/sword and shield promo/, "swsh promos"],
  [/scarlet and violet promo/, "svp promos"],
  [/mega evolution promo/, "mep promos"],
  [/black and white promo/, "bw promos"],
  [/sun and moon promo/, "sm promos"],
  [/diamond and pearl promo/, "dp promos"],
  [/heartgold (?:and|&) soulsilver promo/, "hgss promos"],
];
export function setNameVariants(name) {
  const full = normSetKey(name);
  const out = new Set([full]);
  const add = (v) => { if (v && v.length > 1) out.add(v.trim()); };
  add(full.replace(SET_CODE_PREFIX, ""));
  for (const v of [...out]) {
    add(v.replace(/\s+base set$/, ""));            // "scarlet and violet base set" -> "...violet"
    add(v.replace(/^pokemon\s+/, ""));
    add(v.replace(/\s+promo cards?$/, " promos")); // TCGplayer "... Promo Cards"
    add(v.replace(/\s+black star promos$/, " promos")); // TCGdex "... Black Star Promos"
    add(v.replace(/\s+promos$/, " promo"));
    add(v.replace(/\s+promo$/, " promos"));
    add(v.replace(/^ex\s+/, ""));                  // "EX Unseen Forces" vs "Unseen Forces"
    add(v.replace(/\benergies$/, "energy"));       // "... Energies" vs TCGdex "... Energy"
    add(v.replace(/^mcdonald s promos (\d{4})$/, "mcdonald s collection $1"));
    add(v.replace(/^mcdonald s collection (\d{4})$/, "mcdonald s promos $1"));
    if (/30th/.test(v) && /classic/.test(v)) add("30th classic collection");
    for (const [re, alias] of PROMO_ALIASES) if (re.test(v)) add(alias);
  }
  return [...out];
}

// TCGplayer product names often append the collector number and/or a variant
// parenthetical: "Charizard ex - 199/165", "Pikachu (Holofoil)". Strip those
// to compare against TCGdex/Collectr card names. A parenthetical that is part
// of the card's identity in other sources (e.g. "Unown (A)") is only stripped
// when it looks like a finish/variant word.
const VARIANT_PAREN = /\s*\((?:\d+|[^)]*\bholo\w*[^)]*|[^)]*\bpattern\b[^)]*|[^)]*\bball\b[^)]*|reverse holofoil|foil|normal|promo|secret|full art|alternate art|alt art|rainbow rare|gold|confetti|stamped|1st edition|unlimited|shadowless|30th celebration)\)\s*$/i;
export function baseCardName(name) {
  let n = String(name ?? "").trim();
  for (let i = 0; i < 3; i++) {
    const before = n;
    n = n.replace(/\s+-\s+[A-Za-z]{0,4}\d+[A-Za-z]?(?:\/[A-Za-z]{0,4}\d+)?\s*$/, "");
    n = n.replace(VARIANT_PAREN, "");
    if (n === before) break;
  }
  return n.trim();
}

// --- Multi-token card search (Thomas, 2026-12-17) --------------------------
// 'dragonite promo' and 'promo dragonite' both mean: every token must match
// somewhere across name / set name / set abbreviation / rarity / collector
// number / finish (variant + priced sub_types), order-independent.
// Quoted text is one phrase token. Partial tokens match as substrings
// (prefix-friendly: 'drag' finds Dragonite). Short suffix tokens that would
// substring-match everything (v, ex, gx) match as whole words in the name.
const SEARCH_ALIASES = {
  promos: ["promo"], promo: ["promo"],
  holo: ["holofoil"], holographic: ["holofoil"], foil: ["holofoil"],
  rh: ["reverse", "holofoil"],
  first: ["1st"], "1st": ["1st"],
  sv: ["scarlet", "violet"], swsh: ["sword", "shield"],
  sm: ["sun", "moon"], xy: ["xy"],
};
export const SEARCH_WORD_TOKENS = new Set(["v", "ex", "gx", "vmax", "vstar", "vunion"]);
const SEARCH_FINISH_TOKENS = new Set([
  "holofoil", "reverse", "normal", "unlimited", "1st", "edition", "promo",
]);

export function parseSearchQuery(q) {
  const raw = String(q ?? "").trim().toLowerCase();
  if (!raw) return [];
  const tokens = [];
  const re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) && tokens.length < 8) {
    const phrase = m[1] ?? m[2];
    if (phrase != null) {
      const p = phrase.trim().replace(/\s+/g, " ");
      if (p) tokens.push({ text: p, phrase: true });
      continue;
    }
    // Split punctuation-joined pieces: '088/198' -> 088, 198; 'v-union' -> v, union.
    for (const piece of m[3].split(/[^a-z0-9]+/).filter(Boolean)) {
      if (tokens.length >= 8) break;
      const alias = SEARCH_ALIASES[piece];
      if (alias && alias.length > 1) {
        for (const a of alias) if (tokens.length < 8) tokens.push({ text: a, phrase: false });
      } else {
        tokens.push({ text: alias ? alias[0] : piece, phrase: false });
      }
    }
  }
  return tokens;
}

// SQL fragment + binds for one token against cards c / sets s (the
// catalogueSearch join shape). Finish tokens also check priced sub_types.
function searchTokenSql(token) {
  const t = token.text;
  const like = `%${escapeLike(t)}%`;
  const parts = [];
  const binds = [];
  if (!token.phrase && SEARCH_WORD_TOKENS.has(t)) {
    // Whole-word in the name, padded so 'Dragonite V' / 'Pikachu V-UNION' hit
    // but 'Vaporeon' / 'Exeggcute' do not.
    parts.push("(' ' || lower(c.name) || ' ') LIKE ? ESCAPE '\\'");
    binds.push(`% ${escapeLike(t)} %`);
    parts.push("(' ' || lower(c.name) || ' ') LIKE ? ESCAPE '\\'");
    binds.push(`% ${escapeLike(t)}-%`);
    if (t === "vunion") {
      parts.push("lower(c.name) LIKE ? ESCAPE '\\'");
      binds.push("%v-union%");
    }
    return { sql: `(${parts.join(" OR ")})`, binds };
  }
  for (const col of ["c.name", "s.name", "s.abbreviation", "c.rarity", "c.number", "c.variant"]) {
    parts.push(`${col} LIKE ? ESCAPE '\\'`);
    binds.push(like);
  }
  if (!token.phrase && SEARCH_FINISH_TOKENS.has(t)) {
    parts.push(`EXISTS (SELECT 1 FROM prices sp WHERE sp.product_id = c.product_id
                         AND sp.sub_type LIKE ? ESCAPE '\\')`);
    binds.push(like);
  }
  return { sql: `(${parts.join(" OR ")})`, binds };
}

// { where, binds, order, orderBinds } for a query string; empty query ->
// all empty (caller keeps its default ordering, e.g. set collector order).
export function cardSearchSql(q) {
  const tokens = parseSearchQuery(q);
  if (!tokens.length) return { where: "", binds: [], order: "", orderBinds: [] };
  const wheres = [], binds = [];
  for (const token of tokens) {
    const frag = searchTokenSql(token);
    wheres.push(frag.sql);
    binds.push(...frag.binds);
  }
  // Ranking: exact name first, then name starting with a token, then all
  // tokens in the name, then newest set / collector number.
  const joined = tokens.map((t) => t.text).join(" ");
  const nameHits = tokens.map(() => "(c.name LIKE ? ESCAPE '\\')").join(" + ");
  const order = `CASE WHEN lower(c.name) = ? THEN 0
                      WHEN lower(c.name) LIKE ? ESCAPE '\\' THEN 1
                      ELSE 2 END,
                 (${nameHits}) DESC,
                 (s.published_on IS NULL), s.published_on DESC, c.number`;
  const orderBinds = [joined, `${escapeLike(tokens[0].text)}%`,
    ...tokens.map((t) => `%${escapeLike(t.text)}%`)];
  return { where: wheres.join(" AND "), binds, order, orderBinds };
}

// Client-side mirror for already-loaded lists (Portfolios tiles, set
// suggestions, Insight picker). fields: array of strings to match against.
export function searchTokensMatch(q, fields) {
  const tokens = parseSearchQuery(q);
  if (!tokens.length) return true;
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  const padded = ` ${hay} `;
  return tokens.every((token) => {
    if (!token.phrase && SEARCH_WORD_TOKENS.has(token.text)) {
      return padded.includes(` ${token.text} `) || padded.includes(` ${token.text}-`)
        || (token.text === "vunion" && hay.includes("v-union"));
    }
    return hay.includes(token.text);
  });
}

// --- Rows-read budget (2026-12-18: 35.6M rows read vs 5M free limit) -----
// Market aggregates are precomputed at ingest into market_daily (one row
// per day) and cached in KV by the Worker, so /api/market reads tens of
// rows instead of scanning price_history three times per load.
// matched rows: [{product_id,name,number,image_url,group_id,set_name,
// market_usd,prev_usd}] priced on both latest and previous day (singles).
export function marketAggregates(matched) {
  const breadth = { up: 0, flat: 0, down: 0, total: matched.length };
  const bySet = new Map();
  const moverRows = [];
  let curSum = 0, prevSum = 0;
  for (const r of matched) {
    if (r.market_usd > r.prev_usd) breadth.up++;
    else if (r.market_usd < r.prev_usd) breadth.down++;
    else breadth.flat++;
    curSum += r.market_usd; prevSum += r.prev_usd;
    if (!bySet.has(r.group_id)) {
      bySet.set(r.group_id, { group_id: r.group_id, name: r.set_name, cur: 0, prev: 0 });
    }
    const agg = bySet.get(r.group_id);
    agg.cur += r.market_usd; agg.prev += r.prev_usd;
    if (r.market_usd >= 5) { // movers: $5+ cards only
      moverRows.push({
        product_id: r.product_id, name: r.name, set_name: r.set_name,
        number: r.number, image_url: r.image_url, market_usd: r.market_usd,
        change_pct: pctChange(r.market_usd, r.prev_usd),
        change_usd: round2(r.market_usd - r.prev_usd),
      });
    }
  }
  const movers = {
    increases: moverRows.filter((r) => r.change_pct > 0)
      .sort((a, b) => b.change_pct - a.change_pct).slice(0, 10),
    decreases: moverRows.filter((r) => r.change_pct < 0)
      .sort((a, b) => a.change_pct - b.change_pct).slice(0, 10),
  };
  const setRows = [...bySet.values()]
    .map((s) => ({ group_id: s.group_id, name: s.name, change_pct: pctChange(s.cur, s.prev) }))
    .filter((s) => s.change_pct != null);
  const sets = {
    hottest: setRows.filter((s) => s.change_pct > 0)
      .sort((a, b) => b.change_pct - a.change_pct).slice(0, 5),
    coldest: setRows.filter((s) => s.change_pct < 0)
      .sort((a, b) => a.change_pct - b.change_pct).slice(0, 5),
  };
  // Chain-link step for the index history: worker multiplies ratios from
  // 100 on the first day, so ingest never needs the previous index value.
  return { breadth, movers, sets, stepRatio: prevSum > 0 ? curSum / prevSum : 1 };
}

// One lowercase haystack per card for FTS5-trigram / LIKE search: every
// field multi-token search matches across, incl. priced sub_types so
// finish tokens ('reverse holofoil') hit. Stored in cards.search_text,
// indexed by cards_fts (migration 005), maintained by ingest.
export function buildSearchText({ name, setName, abbreviation, rarity, number, variant, subTypes }) {
  return [name, setName, abbreviation, rarity, number, variant, ...(subTypes || [])]
    .filter(Boolean).join(" ").toLowerCase();
}

// FTS5 trigram MATCH for a query: tokens >= 3 chars become quoted phrases
// (substring match); shorter tokens (v, ex, xy, 21) cannot trigram-match
// and are returned for a LIKE filter over the FTS candidate set instead.
// Returns null when no token is long enough (caller falls back to LIKE).
export function searchFtsQuery(q) {
  const tokens = parseSearchQuery(q);
  if (!tokens.length) return null;
  const long = tokens.filter((t) => t.text.length >= 3);
  const short = tokens.filter((t) => t.text.length < 3);
  if (!long.length) return null;
  const match = long
    .map((t) => `"${t.text.replace(/"/g, '""')}"`).join(" AND ");
  return { match, shortTokens: short, tokens };
}
