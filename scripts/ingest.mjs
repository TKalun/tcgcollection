// Catalogue/price ingestion — LOCAL script, run once per day max (TCGCSV guidance).
// Why local, not in the Worker: Workers Free allows 10ms CPU/request and D1
// 100k row-writes/day; the English Pokemon catalogue + prices is ~90k rows,
// which fits D1 writes only if chunked, and JSON parsing of 222 group files
// would blow Worker CPU. So: this script downloads once, caches every raw
// file under data/<date>/ (never refetches a cached file), joins TCGdex
// images/logos/symbols (TCGplayer imageUrl as fallback where TCGdex has
// none and TCGCSV imageCount >= 1; see IMAGE_AUDIT.md; set logos/symbols
// fall back TCGdex -> CardCorpus clean/parent fills, ambiguous skipped,
// see CARDCORPUS_AUDIT.md), seeds the graded
// snapshot, and emits chunked SQL
// (<=5,000 rows/file) under data/sql/ for `wrangler d1 execute --file`.
// The Worker cron only records sync state / portfolio value snapshots.
// Daily price history for EVERY catalogue card (default finish, compact
// day-number + cents rows in price_history; Thomas 2026-12-15, stay free)
// is appended here alongside the price upserts — one row per priced card
// per day (~31k), idempotent on same-day rerun. History starts at
// go-live, no backfill.
//
// Usage: node scripts/ingest.mjs [--date=YYYY-MM-DD] [--offline]
//        [--changed-only --prev-date=YYYY-MM-DD]  (daily sync: emit only
//        price rows whose values changed vs the previous day's cache, plus
//        one price_history row per priced card (default finish) and
//        sync_state. Daily writes ≈ 31k history + changed prices only, well
//        inside D1's 100k writes/day. New products/sets need a full run.)
//        [--graded-dir=../pokemon-singles-graded] [--concurrency=4]
// --date defaults to today (UTC); it labels the cache dir + prices.updated_on.
// --offline: fail instead of fetching anything not already cached.
// Prices: every TCGCSV subType row is kept in `prices` (product_id, sub_type).
// cards.variant is set when a product has exactly one priced subType, or
// to Unlimited/Unlimited Holofoil when both 1st Edition and Unlimited are
// priced (933 vintage products; otherwise the Worker's alphabetical
// fallback would price raw copies as 1st Edition). Otherwise it stays NULL
// and the Worker picks Normal -> Holofoil -> Reverse Holofoil. All-null
// price rows are skipped (no price information, saves D1 writes).
import { mkdir, readFile, writeFile, rename, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyProduct, normKey, normNumber, normSetKey, setNameVariants,
  baseCardName, parseCsv, pickCardImage, historyRowsForDay,
  resolvePublishedOn, cardcorpusSetFor, pickSetArtwork, pickDexArtworkUrl,
  buildSearchText, marketAggregates, dayNumber, setValuesFromCatalogue,
  CARDCORPUS_DATE_OVERRIDES, TCGDEX_JOIN_OVERRIDES, CUSTOM_SET_LOGOS,
} from "../src/lib.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/); return m ? [m[1], m[2] ?? true] : [a, true];
}));
const DATE = args.date || new Date().toISOString().slice(0, 10);
const OFFLINE = Boolean(args.offline);
const CONCURRENCY = Math.max(1, Math.min(8, parseInt(args.concurrency, 10) || 4));
const GRADED_DIR = path.resolve(ROOT, args["graded-dir"] || "../pokemon-singles-graded");
const CACHE = path.join(ROOT, "data", DATE);
const CHANGED_ONLY = Boolean(args["changed-only"]);
const PREV_DATE = args["prev-date"] || null;
// --known-ids=<file>: one catalogue product_id per line (daily-sync
// workflow reads them from D1). In changed-only runs, price/history
// rows for products not yet in the catalogue are held (counted in
// report.heldNewProducts) instead of FK-failing the whole apply;
// a full catalogue run picks them up.
const knownIds = args["known-ids"]
  ? new Set((await readFile(args["known-ids"], "utf8")).split(/\s+/).filter(Boolean).map(Number))
  : null;
if (CHANGED_ONLY && !PREV_DATE) throw new Error("--changed-only needs --prev-date=YYYY-MM-DD");
// Previous day's prices, for changed-only daily sync. If the previous
// day's cache is missing (first GitHub Actions run, cache eviction),
// fall back to emitting every price row: the upsert WHERE write-guards
// still prevent unchanged rows being rewritten in D1, so the write
// budget holds — only the SQL payload grows.
const prevPrices = new Map();
let prevCacheMissing = false;
if (CHANGED_ONLY) {
  const prevDir = path.join(ROOT, "data", PREV_DATE, "tcgcsv", "prices");
  let prevFiles = [];
  try { prevFiles = await readdir(prevDir); }
  catch { prevCacheMissing = true; console.log(`prev cache ${PREV_DATE} missing: emitting all price rows (write-guarded)`); }
  for (const f of prevFiles) {
    if (!f.endsWith(".json")) continue;
    const body = JSON.parse(await readFile(path.join(prevDir, f), "utf8"));
    for (const pr of body.results || [])
      prevPrices.set(`${pr.productId}|${pr.subTypeName || "Normal"}`,
        [pr.marketPrice, pr.lowPrice, pr.midPrice, pr.highPrice].join("|"));
  }
  console.log(`changed-only vs ${PREV_DATE}: ${prevPrices.size} previous price rows`);
}
const SQL_DIR = path.join(ROOT, "data", "sql");
const UA = "KalunTCG/0.1 (personal TCG collection site; once-daily catalogue sync)";
const CATEGORY = 3; // Pokemon (English), verified 2026-12-15; Japan = 85
const TCGCSV = "https://tcgcsv.com/tcgplayer";
const TCGDEX = "https://api.tcgdex.net/v2/en";
const CARDCORPUS = "https://pokemon.cardcorpus.com/v1";

const stats = { fetched: 0, cacheHits: 0, fetchErrors: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJsonCached(url, cacheFile) {
  if (existsSync(cacheFile)) {
    stats.cacheHits++;
    return JSON.parse(await readFile(cacheFile, "utf8"));
  }
  if (OFFLINE) throw new Error(`offline and not cached: ${cacheFile} (${url})`);
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" } });
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      if (!r.ok) { // 4xx: cache the miss so we never refetch it today
        const miss = { __miss: r.status, url };
        await mkdir(path.dirname(cacheFile), { recursive: true });
        await writeFile(cacheFile, JSON.stringify(miss));
        stats.fetched++;
        return miss;
      }
      const body = await r.json();
      await mkdir(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.tmp-${process.pid}`;
      await writeFile(tmp, JSON.stringify(body));
      await rename(tmp, cacheFile);
      stats.fetched++;
      return body;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await sleep([2000, 5000, 10000][attempt]);
    }
  }
  stats.fetchErrors.push(`${url}: ${lastErr.message}`);
  throw new Error(`${url} failed after retries: ${lastErr.message}`);
}

// Polite bounded-parallel map: fixed workers, small pause after each fetch.
async function mapPool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      const before = stats.fetched;
      out[i] = await fn(items[i], i);
      if (stats.fetched > before) await sleep(120);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return out;
}

const esc = (s) => (s == null || s === "" ? "NULL" : `'${String(s).replace(/'/g, "''")}'`);
const num = (n) => (n == null || !Number.isFinite(Number(n)) ? "NULL" : String(Number(n)));

// Chunked SQL writer: <=5,000 rows per file, batched multi-row INSERTs.
class SqlChunks {
  constructor() { this.files = []; this.rows = []; this.seq = 0; }
  add(table, columns, valuesSql, onConflict) {
    this.rows.push({ table, columns, valuesSql, onConflict });
  }
  async flushAll() {
    await mkdir(SQL_DIR, { recursive: true });
    for (const f of await readdir(SQL_DIR)) if (f.endsWith(".sql")) await rm(path.join(SQL_DIR, f));
    // Emit table by table (sets -> cards -> prices -> graded -> sync) so
    // chunks apply in FK order and a prices-only refresh is a subset.
    if (CHANGED_ONLY) this.rows = this.rows.filter(
      (r) => r.table === "prices" || r.table === "price_history"
        || r.table === "market_daily" || r.table === "sync_state");
    const rank = { sets: 0, cards: 1, prices: 2, price_history: 3, graded_snapshot: 4, market_daily: 5, sync_state: 6 };
    this.rows.sort((a, b) => (rank[a.table] ?? 9) - (rank[b.table] ?? 9));
    let i = 0;
    while (i < this.rows.length) {
      const slice = this.rows.slice(i, i + 5000);
      i += slice.length;
      const tables = [...new Set(slice.map((r) => r.table))];
      const name = `${String(++this.seq).padStart(3, "0")}-${tables.join("-")}.sql`;
      const lines = [`-- Kalun TCG ingest ${DATE}: ${slice.length} rows (${tables.join(", ")})`];
      for (let j = 0; j < slice.length;) {
        const first = slice[j];
        const batch = [];
        while (j < slice.length && batch.length < 100 &&
               slice[j].table === first.table && slice[j].columns === first.columns &&
               slice[j].onConflict === first.onConflict) batch.push(slice[j++].valuesSql);
        lines.push(`INSERT INTO ${first.table} (${first.columns}) VALUES\n${batch.join(",\n")}\n${first.onConflict};`);
      }
      const file = path.join(SQL_DIR, name);
      await writeFile(file, lines.join("\n") + "\n");
      this.files.push({ file: path.relative(ROOT, file), rows: slice.length, bytes: Buffer.byteLength(lines.join("\n")) });
    }
    this.rows = [];
  }
}

// --- Fetch (once; cached) ---------------------------------------------------
console.log(`ingest date=${DATE} cache=data/${DATE} concurrency=${CONCURRENCY}${OFFLINE ? " offline" : ""}`);
const groupsBody = await getJsonCached(`${TCGCSV}/${CATEGORY}/groups`,
  path.join(CACHE, "tcgcsv", "groups.json"));
const groups = groupsBody.results || [];
console.log(`groups=${groups.length}`);

const groupData = await mapPool(groups, async (g) => {
  const [products, prices] = await Promise.all([
    getJsonCached(`${TCGCSV}/${CATEGORY}/${g.groupId}/products`,
      path.join(CACHE, "tcgcsv", "products", `${g.groupId}.json`)),
    getJsonCached(`${TCGCSV}/${CATEGORY}/${g.groupId}/prices`,
      path.join(CACHE, "tcgcsv", "prices", `${g.groupId}.json`)),
  ]);
  return { group: g, products: products.results || [], prices: prices.results || [] };
});
console.log(`tcgcsv done fetched=${stats.fetched} cacheHits=${stats.cacheHits}`);

const tcgdexSetsBody = await getJsonCached(`${TCGDEX}/sets`,
  path.join(CACHE, "tcgdex", "sets.json"));
const tcgdexSets = Array.isArray(tcgdexSetsBody) ? tcgdexSetsBody : [];
console.log(`tcgdex sets=${tcgdexSets.length}`);
const tcgdexDetail = await mapPool(tcgdexSets, async (s) => {
  const body = await getJsonCached(`${TCGDEX}/sets/${encodeURIComponent(s.id)}`,
    path.join(CACHE, "tcgdex", "sets", `${s.id}.json`));
  return body && !body.__miss ? body : null;
});
console.log(`tcgdex done fetched=${stats.fetched} cacheHits=${stats.cacheHits}`);

// CardCorpus English set index (logo/symbol fallback + a few release dates).
// Cached per ingest date like everything else; an offline run without the
// cache proceeds without CardCorpus fills rather than failing the price sync
// (changed-only runs emit no sets rows anyway), but says so loudly.
let ccSets = [];
const ccCacheFile = path.join(CACHE, "cardcorpus", "english-sets.json");
if (OFFLINE && !existsSync(ccCacheFile)) {
  console.log("WARNING: offline and CardCorpus index not cached; set logo/symbol fallback unavailable this run");
} else {
  const ccBody = await getJsonCached(`${CARDCORPUS}/sets/english.json`, ccCacheFile);
  ccSets = Array.isArray(ccBody?.sets) ? ccBody.sets : [];
}
console.log(`cardcorpus sets=${ccSets.length}`);

// --- TCGdex set join ---------------------------------------------------------
// 1) unique set-name variant match; 2) card overlap (number+base name) score.
const dexById = new Map();
for (const d of tcgdexDetail) if (d?.id) dexById.set(d.id, d);
for (const s of tcgdexSets) if (!dexById.has(s.id)) dexById.set(s.id, { ...s, cards: [] });

const dexNameIndex = new Map(); // variant -> [setIds]
for (const s of dexById.values()) {
  for (const v of setNameVariants(s.name)) {
    if (!dexNameIndex.has(v)) dexNameIndex.set(v, []);
    if (!dexNameIndex.get(v).includes(s.id)) dexNameIndex.get(v).push(s.id);
  }
}
// dex card index per set: normNumber(localId) -> [{name, image}]
const dexCards = new Map();
for (const s of dexById.values()) {
  const byNumber = new Map();
  for (const c of s.cards || []) {
    const k = normNumber(c.localId);
    if (!byNumber.has(k)) byNumber.set(k, []);
    byNumber.get(k).push(c);
  }
  dexCards.set(s.id, byNumber);
}

function joinDexSet(group, products) {
  const override = TCGDEX_JOIN_OVERRIDES[group.name];
  if (override && dexById.has(override))
    return { id: override, method: "override", score: 1 };
  const nameHits = new Set();
  for (const v of setNameVariants(group.name)) {
    for (const id of dexNameIndex.get(v) || []) nameHits.add(id);
  }
  // Overlap scoring only over numbered singles: unnumbered products
  // (Player Placement Trainer promos) otherwise score a spurious 0.5
  // against any set sharing a blank number.
  const singles = products.filter((p) => classifyProduct(p) === "single" &&
    (p.extendedData || []).some((e) => e.name === "Number" && e.value));
  const score = (id) => {
    const byNumber = dexCards.get(id);
    if (!byNumber?.size || singles.length < 3) return 0;
    let hit = 0;
    for (const p of singles) {
      const ext = Object.fromEntries((p.extendedData || []).map((e) => [e.name, e.value]));
      const cands = byNumber.get(normNumber(ext.Number)) || [];
      if (cands.some((c) => normKey(c.name) === normKey(baseCardName(p.name)))) hit++;
      else if (cands.length) hit += 0.5;
    }
    return hit / singles.length;
  };
  if (nameHits.size === 1) {
    const id = [...nameHits][0];
    return { id, method: "name", score: score(id) };
  }
  // Ambiguous/no name match: overlap over name hits if any, else all dex sets.
  const pool = nameHits.size ? [...nameHits] : [...dexById.keys()];
  const scored = pool.map((id) => ({ id, s: score(id) })).sort((a, b) => b.s - a.s);
  const [best, second] = scored;
  if (best && best.s >= 0.5 && (!second || best.s - second.s >= 0.15 || best.s >= 0.9)) {
    return { id: best.id, method: nameHits.size ? "name+overlap" : "overlap", score: best.s };
  }
  return { id: null, method: "none", score: best?.s ?? 0,
           candidates: scored.slice(0, 3).map((x) => `${x.id}:${x.s.toFixed(2)}`) };
}

// --- TCGdex asset probes ------------------------------------------------------
// Some sets omit logo/symbol/image fields even though the asset exists at the
// standard pattern (and many genuinely 404, e.g. Trainer Gallery subsets).
// Probe each pattern once with HEAD, cache verdicts, never reprobe today.
// Verified patterns: logo <logo>.{webp,png}, symbol <symbol>.{png,webp},
// card <image>/low.webp. A present logo/symbol field does not guarantee
// every format exists (xy3/hgss3 logo.webp 404, logo.png serves), so both
// formats are probed for every joined set, field present or not.
const probeFile = path.join(CACHE, "tcgdex", "asset-probes.json");
let probes = {};
if (existsSync(probeFile)) probes = JSON.parse(await readFile(probeFile, "utf8"));
const dexAssetBase = (dex) => dex?.serie?.id
  ? { logo: `https://assets.tcgdex.net/en/${dex.serie.id}/${dex.id}/logo`,
      symbol: `https://assets.tcgdex.net/univ/${dex.serie.id}/${dex.id}/symbol`,
      card: (localId) => `https://assets.tcgdex.net/en/${dex.serie.id}/${dex.id}/${localId}/low.webp` }
  : null;
async function probeUrls(urls) {
  const todo = [...new Set(urls)].filter((u) => !(u in probes));
  if (todo.length && OFFLINE) throw new Error(`offline and ${todo.length} asset probes not cached`);
  await mapPool(todo, async (url) => {
    try {
      const r = await fetch(url, { method: "HEAD", headers: { "user-agent": UA } });
      probes[url] = r.status; stats.fetched++;
    } catch { probes[url] = 0; }
  });
  if (todo.length) {
    await mkdir(path.dirname(probeFile), { recursive: true });
    await writeFile(probeFile, JSON.stringify(probes, null, 1));
  }
  console.log(`asset probes: ${Object.keys(probes).length} cached, ${todo.length} new`);
}
// No global name+number image fallback: collector numbers repeat across
// sets (e.g. Pikachu 005/012 in McDonald's 2014 and 2017 vs Celebrations
// 005/025, all normalizing to "5"), so a unique name+number hit in another
// set can still be the wrong printing. Cards without a TCGdex image from
// their own joined set fall through to the TCGplayer product image, which
// is correct by productId, then to the placeholder.

// --- Build catalogue rows ----------------------------------------------------
const report = {
  date: DATE, groups: groups.length, products: 0, kinds: { single: 0, sealed: 0, other: 0 },
  prevCacheMissing, heldNewProducts: 0,
  priceRows: 0, priceRowsSkippedAllNull: 0, pricedProducts: 0, duplicateProductIds: [],
  orphanPrices: 0, subTypes: {}, extFields: {},
  dexJoin: { name: 0, "name+overlap": 0, overlap: 0, none: 0, override: 0 },
  imageCoverage: {}, logoCoverage: {}, symbolCoverage: {},
  imageGapExamples: [], logoGapExamples: [], symbolGapExamples: [],
  otherExamples: [], sealedExamples: [], graded: {}, imageMethods: {}, groupsDetail: [], variantDefaults: 0,
};
const sql = new SqlChunks();
const catalogue = []; // for graded matching
const seenProducts = new Set();
let singlesWithImage = 0, singlesWithTcgdex = 0, singlesWithTcgplayer = 0;
let numberedSingles = 0, numberedWithImage = 0, numberedWithTcgdex = 0;
const imageByKind = { single: { total: 0, tcgdex: 0, tcgplayer: 0, none: 0 },
                      sealed: { total: 0, tcgdex: 0, tcgplayer: 0, none: 0 },
                      other: { total: 0, tcgdex: 0, tcgplayer: 0, none: 0 } };
let groupsWithLogo = 0, groupsWithSymbol = 0;
let groupsWithSingles = 0, groupsWithSinglesLogo = 0, groupsWithSinglesSymbol = 0;
const pricedSet = new Set();
const variantByProduct = new Map(); // productId -> cards.variant (default finish)
const historyCentsByProduct = new Map(); // productId -> today's default-finish cents
const raritySet = new Set(); // singles rarities -> sync_state rarities_json
const joins = groupData.map(({ group, products }) => joinDexSet(group, products));
{
  const urls = [];
  for (const join of joins) {
    const dex = join.id ? dexById.get(join.id) : null;
    const base = dexAssetBase(dex);
    if (!base) continue;
    urls.push(`${base.logo}.webp`, `${base.logo}.png`,
              `${base.symbol}.png`, `${base.symbol}.webp`);
  }
  for (const dex of dexById.values()) {
    const base = dexAssetBase(dex);
    const missing = (dex.cards || []).find((c) => !c.image);
    if (base && missing) urls.push(base.card(missing.localId));
  }
  await probeUrls(urls);
}
const dexImagePatternOk = (dex) => {
  const base = dexAssetBase(dex);
  const missing = (dex?.cards || []).find((c) => !c.image);
  return Boolean(base && missing && probes[base.card(missing.localId)] === 200);
};

for (let gi = 0; gi < groupData.length; gi++) {
  const { group, products, prices } = groupData[gi];
  const join = joins[gi];
  report.dexJoin[join.method]++;
  const dex = join.id ? dexById.get(join.id) : null;
  const base = dexAssetBase(dex);
  const dexLogo = base ? pickDexArtworkUrl(base.logo, probes, ["webp", "png"]) : null;
  const dexSymbol = base ? pickDexArtworkUrl(base.symbol, probes, ["png", "webp"]) : null;
  // CardCorpus fills only what TCGdex lacks (clean + parent-subset artwork;
  // ambiguous groups map to null and keep the placeholder).
  const cc = cardcorpusSetFor(group.name, ccSets);
  let { logo, logoSource, symbol, symbolSource } =
    pickSetArtwork(dexLogo, dexSymbol, cc?.set);
  // Custom Energies logos (generated composites in public/set-logos/).
  if (CUSTOM_SET_LOGOS[group.groupId]) {
    logo = CUSTOM_SET_LOGOS[group.groupId];
    logoSource = "custom";
  }
  if (logoSource === "cardcorpus") report.logoCardcorpus = (report.logoCardcorpus || 0) + 1;
  if (symbolSource === "cardcorpus") report.symbolCardcorpus = (report.symbolCardcorpus || 0) + 1;
  const hasSingles = products.some((p) => classifyProduct(p) === "single");
  if (logo) groupsWithLogo++;
  if (symbol) groupsWithSymbol++;
  if (hasSingles) {
    groupsWithSingles++;
    if (logo) groupsWithSinglesLogo++;
    if (symbol) groupsWithSinglesSymbol++;
  }
  if (!logo && report.logoGapExamples.length < 15)
    report.logoGapExamples.push(`${group.groupId} ${group.name} (dex=${join.id ?? "none"})`);
  if (!symbol && report.symbolGapExamples.length < 15)
    report.symbolGapExamples.push(`${group.groupId} ${group.name} (dex=${join.id ?? "none"})`);
  if (join.method === "none" && hasSingles)
    (report.dexUnmatchedGroups ||= []).push(
      `${group.groupId} ${group.name} best=${join.candidates?.join(",")}`);

  // Fake fetch-timestamp publishedOn (non-midnight) -> TCGdex releaseDate
  // via the join, then CardCorpus (explicit override, else clean-mapping
  // date; parent subsets never lend their date), else NULL; never store
  // the timestamp as a release date.
  const ccDate = CARDCORPUS_DATE_OVERRIDES[group.name] ||
    (cc?.kind === "clean" ? cc.set.released?.date : null);
  const publishedOn = resolvePublishedOn(group.publishedOn, dex?.releaseDate, ccDate);
  if (publishedOn !== String(group.publishedOn ?? "").slice(0, 10))
    (report.releaseDateFixes ||= []).push(
      `${group.groupId} ${group.name}: ${group.publishedOn} -> ${publishedOn ?? "NULL"}`);
  const setSize = products.filter((x) => classifyProduct(x) === "single").length;
  sql.add("sets", "group_id,game,name,abbreviation,published_on,is_supplemental,logo_url,symbol_url,tcgdex_id,logo_source,symbol_source,cardcorpus_id,set_size",
    `(${group.groupId},'pokemon',${esc(group.name)},${esc(group.abbreviation)},${esc(publishedOn)},${group.isSupplemental ? 1 : 0},${esc(logo)},${esc(symbol)},${esc(join.id)},${esc(logoSource)},${esc(symbolSource)},${esc(cc?.set.id)},${setSize})`,
    "ON CONFLICT(group_id) DO UPDATE SET name=excluded.name,abbreviation=excluded.abbreviation," +
    "published_on=excluded.published_on,is_supplemental=excluded.is_supplemental," +
    "logo_url=excluded.logo_url,symbol_url=excluded.symbol_url,tcgdex_id=excluded.tcgdex_id," +
    "logo_source=excluded.logo_source,symbol_source=excluded.symbol_source,cardcorpus_id=excluded.cardcorpus_id," +
    "set_size=excluded.set_size");

  const detail = { groupId: group.groupId, name: group.name, dexId: join.id,
    joinMethod: join.method, joinScore: +join.score.toFixed(3),
    products: products.length, single: 0, sealed: 0, other: 0, images: 0, imagesTcgplayer: 0,
    logo: Boolean(logo), symbol: Boolean(symbol), logoSource, symbolSource,
    cardcorpusId: cc?.set.id ?? null, cardcorpusKind: cc?.kind ?? null };
  report.groupsDetail.push(detail);
  const subTypesByProduct = new Map();
  for (const pr of prices) {
    if (!subTypesByProduct.has(pr.productId)) subTypesByProduct.set(pr.productId, new Set());
    subTypesByProduct.get(pr.productId).add(pr.subTypeName || "Normal");
  }
  const dexByNumber = join.id ? dexCards.get(join.id) : null;

  for (const p of products) {
    report.products++;
    if (seenProducts.has(p.productId)) { report.duplicateProductIds.push(p.productId); continue; }
    seenProducts.add(p.productId);
    const ext = Object.fromEntries((p.extendedData || []).map((e) => [e.name, e.value]));
    for (const k of Object.keys(ext)) report.extFields[k] = (report.extFields[k] || 0) + 1;
    const kind = classifyProduct(p);
    report.kinds[kind]++; detail[kind]++;
    if (kind === "other" && report.otherExamples.length < 40)
      report.otherExamples.push(`${group.name}: ${p.name}`);
    if (kind === "sealed" && report.sealedExamples.length < 20)
      report.sealedExamples.push(`${group.name}: ${p.name}`);

    let dexImage = null, imageMethod = null;
    if (kind === "single" && ext.Number) {
      const cands = dexByNumber?.get(normNumber(ext.Number)) || [];
      const match = cands.find((c) => normKey(c.name) === normKey(baseCardName(p.name))) ||
                    (cands.length === 1 ? cands[0] : null);
      if (match?.image) { dexImage = `${match.image}/low.webp`; imageMethod = "set"; }
      else if (match && dexImagePatternOk(dex)) {
        dexImage = dexAssetBase(dex).card(match.localId); imageMethod = "set-pattern";
      }
    }
    // Fallback order TCGdex -> TCGplayer -> NULL placeholder. Sealed/other
    // never get a TCGdex image, so they take the TCGplayer one when real
    // (imageCount >= 1); nothing displays them yet, this future-proofs a
    // sealed portfolio at no extra fetch cost.
    const { url: image, source: imageSource } = pickCardImage(dexImage, p);
    imageByKind[kind].total++;
    imageByKind[kind][imageSource || "none"]++;
    if (kind === "single" && ext.Number) {
      numberedSingles++;
      if (image) numberedWithImage++;
      if (imageSource === "tcgdex") numberedWithTcgdex++;
    }
    if (kind === "single") {
      const method = imageMethod || (imageSource === "tcgplayer" ? "tcgplayer-fallback" : "none");
      report.imageMethods[method] = (report.imageMethods[method] || 0) + 1;
      if (imageSource === "tcgdex") singlesWithTcgdex++;
      if (imageSource === "tcgplayer") { singlesWithTcgplayer++; detail.imagesTcgplayer++; }
      if (image) { singlesWithImage++; detail.images++; }
      else if (report.imageGapExamples.length < 25)
        report.imageGapExamples.push(`${group.name}: ${p.name} #${ext.Number ?? "?"} (dex=${join.id ?? "none"}, tcgplayer imageCount=${p.imageCount ?? "?"})`);
    }
    const subs = [...(subTypesByProduct.get(p.productId) || [])];
    // Vintage products price both 1st Edition and Unlimited printings; the
    // Worker's alphabetical fallback would pick 1st Edition (2-3x). Default
    // the card to the Unlimited printing a raw copy most likely is.
    const unlimited = subs.find((x) => x === "Unlimited Holofoil") ||
                      subs.find((x) => x === "Unlimited");
    const variant = ext.Variant || (subs.length === 1 ? subs[0]
      : unlimited && subs.some((x) => x.startsWith("1st Edition")) ? unlimited : null);
    if (variant && subs.length > 1) report.variantDefaults++;
    variantByProduct.set(p.productId, variant);
    catalogue.push({ productId: p.productId, name: p.name, setName: group.name,
                     groupId: group.groupId, imageUrl: image,
                     number: ext.Number || "", rarity: ext.Rarity || "", variant: variant || "", kind });
    if (kind === "single" && ext.Rarity) raritySet.add(ext.Rarity);
    const searchText = buildSearchText({ name: p.name, setName: group.name,
      abbreviation: group.abbreviation, rarity: ext.Rarity, number: ext.Number,
      variant, subTypes: subs });
    sql.add("cards", "product_id,group_id,game,name,number,rarity,variant,kind,image_url,image_source,search_text,updated_at",
      `(${p.productId},${group.groupId},'pokemon',${esc(p.name)},${esc(ext.Number)},${esc(ext.Rarity)},${esc(variant)},${esc(kind)},${esc(image)},${esc(imageSource)},${esc(searchText)},${esc(DATE)})`,
      "ON CONFLICT(product_id) DO UPDATE SET group_id=excluded.group_id,name=excluded.name," +
      "number=excluded.number,rarity=excluded.rarity,variant=excluded.variant,kind=excluded.kind," +
      "image_url=excluded.image_url,image_source=excluded.image_source,search_text=excluded.search_text," +
      "updated_at=excluded.updated_at");
  }

  const storedPriceRows = []; // rows that land in `prices`, for history
  for (const pr of prices) {
    report.subTypes[pr.subTypeName || "Normal"] = (report.subTypes[pr.subTypeName || "Normal"] || 0) + 1;
    if (!seenProducts.has(pr.productId)) { report.orphanPrices++; continue; }
    if (CHANGED_ONLY && knownIds && !knownIds.has(pr.productId)) {
      report.heldNewProducts++; continue;
    }
    if (pr.marketPrice == null && pr.lowPrice == null && pr.midPrice == null && pr.highPrice == null) {
      report.priceRowsSkippedAllNull++; continue;
    }
    storedPriceRows.push({ productId: pr.productId,
      subType: pr.subTypeName || "Normal", marketPrice: pr.marketPrice });
    report.priceRows++;
    if (pr.marketPrice != null) pricedSet.add(pr.productId);
    if (CHANGED_ONLY &&
        prevPrices.get(`${pr.productId}|${pr.subTypeName || "Normal"}`) ===
          [pr.marketPrice, pr.lowPrice, pr.midPrice, pr.highPrice].join("|")) {
      report.priceRowsUnchangedSkipped = (report.priceRowsUnchangedSkipped || 0) + 1;
      continue;
    }
    sql.add("prices", "product_id,sub_type,market_usd,low_usd,mid_usd,high_usd,updated_on",
      `(${pr.productId},${esc(pr.subTypeName || "Normal")},${num(pr.marketPrice)},${num(pr.lowPrice)},${num(pr.midPrice)},${num(pr.highPrice)},${esc(DATE)})`,
      "ON CONFLICT(product_id,sub_type) DO UPDATE SET market_usd=excluded.market_usd," +
      "low_usd=excluded.low_usd,mid_usd=excluded.mid_usd,high_usd=excluded.high_usd,updated_on=excluded.updated_on" +
      // Write-guard: unchanged rows are not rewritten (D1 write budget).
      " WHERE prices.market_usd IS NOT excluded.market_usd OR prices.low_usd IS NOT excluded.low_usd" +
      " OR prices.mid_usd IS NOT excluded.mid_usd OR prices.high_usd IS NOT excluded.high_usd");
  }
  // All-card daily history: one compact row per priced card at its default
  // finish, appended even when the price did not change (the daily point is
  // the history). Same-day rerun is a no-op via the write-guard; a corrected
  // same-day price updates the row. Emitted in full and changed-only runs.
  for (const h of historyRowsForDay(storedPriceRows, variantByProduct, DATE)) {
    report.historyRows = (report.historyRows || 0) + 1;
    historyCentsByProduct.set(h.product_id, h.cents);
    sql.add("price_history", "product_id,day,cents",
      `(${h.product_id},${h.day},${h.cents})`,
      "ON CONFLICT(product_id,day) DO UPDATE SET cents=excluded.cents" +
      " WHERE price_history.cents IS NOT excluded.cents");
  }
}
report.pricedProducts = pricedSet.size;
report.pricedPct = report.products ? +(100 * pricedSet.size / seenProducts.size).toFixed(2) : 0;
const pct = (a, b) => (b ? +(100 * a / b).toFixed(2) : 0);
report.imageCoverage = { singlesWithImage, singles: report.kinds.single,
  pct: pct(singlesWithImage, report.kinds.single),
  singlesWithTcgdex, pctTcgdex: pct(singlesWithTcgdex, report.kinds.single),
  singlesWithTcgplayerFallback: singlesWithTcgplayer,
  singlesMissingImage: report.kinds.single - singlesWithImage,
  numberedSingles, numberedWithImage, pctNumbered: pct(numberedWithImage, numberedSingles),
  numberedWithTcgdex, pctNumberedTcgdex: pct(numberedWithTcgdex, numberedSingles) };
report.imageCoverageByKind = imageByKind;
report.logoCoverage = { groupsWithLogo, groups: groups.length, pct: pct(groupsWithLogo, groups.length),
  groupsWithSingles, groupsWithSinglesLogo, pctSinglesGroups: pct(groupsWithSinglesLogo, groupsWithSingles) };
report.symbolCoverage = { groupsWithSymbol, groups: groups.length, pct: pct(groupsWithSymbol, groups.length),
  groupsWithSingles, groupsWithSinglesSymbol, pctSinglesGroups: pct(groupsWithSinglesSymbol, groupsWithSingles) };

// --- Graded snapshot ---------------------------------------------------------
// Match by set-name variants + number + base name, rarity as tiebreak.
// Score: set 4, number 4, name 4, rarity 1. Accept a unique best >= 8
// (set+number, or number+name, etc.); ties/weak scores stay unmatched (NULL).
const catByNumberName = new Map(), catBySetNumber = new Map();
for (const c of catalogue) {
  if (c.kind !== "single") continue;
  const nn = `${normNumber(c.number)}|${normKey(baseCardName(c.name))}`;
  if (!catByNumberName.has(nn)) catByNumberName.set(nn, []);
  catByNumberName.get(nn).push(c);
  for (const v of setNameVariants(c.setName)) {
    const k = `${v}|${normNumber(c.number)}`;
    if (!catBySetNumber.has(k)) catBySetNumber.set(k, []);
    if (!catBySetNumber.get(k).includes(c)) catBySetNumber.get(k).push(c);
  }
}
function matchGraded(row) {
  const pool = new Map();
  for (const v of setNameVariants(row.Set))
    for (const c of catBySetNumber.get(`${v}|${normNumber(row["Card Number"])}`) || [])
      pool.set(c.productId, c);
  for (const c of catByNumberName.get(
      `${normNumber(row["Card Number"])}|${normKey(row["Card Name"])}`) || [])
    pool.set(c.productId, c);
  const scored = [...pool.values()].map((c) => {
    let s = 0; const why = [];
    if (setNameVariants(c.setName).some((v) => setNameVariants(row.Set).includes(v))) { s += 4; why.push("set"); }
    if (normNumber(c.number) === normNumber(row["Card Number"])) { s += 4; why.push("number"); }
    if (normKey(baseCardName(c.name)) === normKey(row["Card Name"])) { s += 4; why.push("name"); }
    if (row.Rarity && normKey(c.rarity) === normKey(row.Rarity)) { s += 1; why.push("rarity"); }
    // Variant parentheticals in the graded name ("Scraggy (Cosmos Holo)")
    // pick between same-number printings whose TCGplayer names carry them.
    for (const paren of row["Card Name"].matchAll(/\(([^)]+)\)/g)) {
      if (normKey(c.name).includes(normKey(paren[1]))) { s += 2; why.push(`paren:${paren[1]}`); }
    }
    return { c, s, why: why.join("+") };
  }).sort((a, b) => b.s - a.s || a.c.productId - b.c.productId);
  const [best, second] = scored;
  if (best && best.s >= 8 && (!second || best.s > second.s))
    return { productId: best.c.productId, score: best.s, why: best.why };
  return { productId: null, score: best?.s ?? 0,
           reason: !best ? "no set+number or number+name candidate"
             : best.s < 8 ? `best score ${best.s} (${best.why}) < 8: ${best.c.setName} ${best.c.name} #${best.c.number}`
             : `ambiguous tie at ${best.s}: ` + scored.filter((x) => x.s === best.s)
                 .slice(0, 4).map((x) => `${x.c.productId} ${x.c.setName} ${x.c.name} #${x.c.number} ${x.c.variant}`).join("; ") };
}

let gradedFiles = [];
try {
  gradedFiles = (await readdir(GRADED_DIR)).filter((f) => /^graded-singles-.*\.csv$/.test(f)).sort();
} catch { /* graded dir optional */ }
const gradedRows = [];
for (const f of gradedFiles) gradedRows.push(...parseCsv(await readFile(path.join(GRADED_DIR, f), "utf8")));
const unmatched = [];
let gradedMatched = 0, gradedPricedCells = 0, gradedId = 0;
for (const row of gradedRows) {
  const m = matchGraded(row);
  if (m.productId) gradedMatched++;
  else unmatched.push({ name: row["Card Name"], set: row.Set, number: row["Card Number"],
                        rarity: row.Rarity, reason: m.reason });
  for (const grader of ["PSA", "TAG"]) {
    for (let grade = 1; grade <= 10; grade++) {
      const raw = row[`${grader} ${grade}`];
      const price = raw && raw !== "N/A" ? Number(raw) : null;
      if (price != null && Number.isFinite(price)) gradedPricedCells++;
      // Deterministic ids: re-applying chunks upserts instead of duplicating
      // (graded_snapshot has no natural unique key in schema.sql).
      sql.add("graded_snapshot",
        "id,product_id,card_name,set_name,card_number,grader,grade,price_usd,as_of,source_notes",
        `(${++gradedId},${m.productId ?? "NULL"},${esc(row["Card Name"])},${esc(row.Set)},${esc(row["Card Number"])},'${grader}',${grade},${num(price)},'2026-12-09',${esc(row["Source Notes"])})`,
        "ON CONFLICT(id) DO UPDATE SET product_id=excluded.product_id,price_usd=excluded.price_usd," +
        "as_of=excluded.as_of,source_notes=excluded.source_notes");
    }
  }
}
report.graded = { files: gradedFiles, cards: gradedRows.length, matched: gradedMatched,
  unmatched: unmatched.length, pricedCells: gradedPricedCells,
  rows: gradedRows.length * 20, unmatchedExamples: unmatched.slice(0, 30) };
if (!unmatched.length) await rm(path.join(ROOT, "data", `graded-unmatched-${DATE}.csv`), { force: true });
if (unmatched.length) {
  const csv = ["Card Name,Set,Card Number,Rarity,Reason",
    ...unmatched.map((u) => [u.name, u.set, u.number, u.rarity, u.reason]
      .map((x) => `"${String(x ?? "").replace(/"/g, '""')}"`).join(","))].join("\n");
  await mkdir(path.join(ROOT, "data"), { recursive: true });
  await writeFile(path.join(ROOT, "data", `graded-unmatched-${DATE}.csv`), csv + "\n");
}

// Market aggregates precomputed here (rows-read budget, 2026-12-18):
// /api/market reads market_daily instead of scanning price_history.
// Needs the previous day's cache for matched breadth/movers/step ratio;
// without it the Worker's once-a-day KV-cached compute covers the day.
if (CHANGED_ONLY && PREV_DATE && !prevCacheMissing) {
  const prevRows = [...prevPrices.entries()].map(([k, v]) => {
    const [pid, subType] = k.split("|");
    const market = v.split("|")[0];
    return { productId: Number(pid), subType,
             marketPrice: market === "null" || market === "" ? null : Number(market) };
  });
  const prevCents = new Map(historyRowsForDay(prevRows, variantByProduct, PREV_DATE)
    .map((h) => [h.product_id, h.cents]));
  const matched = [];
  for (const c of catalogue) {
    if (c.kind !== "single") continue;
    const cur = historyCentsByProduct.get(c.productId);
    const prev = prevCents.get(c.productId);
    if (cur == null || prev == null) continue;
    matched.push({ product_id: c.productId, name: c.name, number: c.number,
      image_url: c.imageUrl, group_id: c.groupId, set_name: c.setName,
      market_usd: cur / 100, prev_usd: prev / 100 });
  }
  const { breadth, movers, sets, stepRatio } = marketAggregates(matched);
  const payload = JSON.stringify({ collecting: false, breadth, movers, sets });
  sql.add("market_daily", "day,step_ratio,payload",
    `(${dayNumber(DATE)},${stepRatio},${esc(payload)})`,
    "ON CONFLICT(day) DO UPDATE SET step_ratio=excluded.step_ratio,payload=excluded.payload");
  report.marketDaily = { matched: matched.length, stepRatio };
  console.log(`market_daily ${DATE}: matched=${matched.length} stepRatio=${stepRatio.toFixed(6)}`);
} else {
  report.marketDaily = null;
  console.log("market_daily skipped (needs --changed-only with prev cache); worker KV compute covers it");
}
// Explore Set Value precomputed here (full catalogue set total, default
// finish, once per distinct single) so /api/catalogue/sets reads one
// sync_state row instead of aggregating 28k+ cards per gallery load.
const setValues = setValuesFromCatalogue(catalogue, historyCentsByProduct);
report.setValues = { sets: Object.keys(setValues).length,
  totalUsd: Math.round(Object.values(setValues).reduce((a, b) => a + b, 0) * 100) / 100 };
sql.add("sync_state", "key,value,updated_at",
  `('set_values_json',${esc(JSON.stringify({ date: DATE, values: setValues }))},${esc(DATE)})`,
  "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at");
sql.add("sync_state", "key,value,updated_at",
  `('rarities_json',${esc(JSON.stringify([...raritySet].sort()))},${esc(DATE)})`,
  "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at");
sql.add("sync_state", "key,value,updated_at",
  `('prices_updated_on',${esc(DATE)},${esc(DATE)})`,
  "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at");
sql.add("sync_state", "key,value,updated_at",
  `('history_latest_on',${esc(DATE)},${esc(DATE)})`,
  "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at");
sql.add("sync_state", "key,value,updated_at",
  `('catalogue_ingested_on',${esc(DATE)},${esc(DATE)})`,
  "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at");

await sql.flushAll();
report.sqlChunks = sql.files;
report.sqlRows = sql.files.reduce((a, f) => a + f.rows, 0);
report.fetch = stats;
await writeFile(path.join(ROOT, "data", `report-${DATE}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, otherExamples: undefined, sealedExamples: undefined,
  imageGapExamples: undefined, logoGapExamples: undefined, symbolGapExamples: undefined,
  dexUnmatchedGroups: report.dexUnmatchedGroups?.length ?? 0,
  graded: { ...report.graded, unmatchedExamples: undefined },
  sqlChunks: `${sql.files.length} files` }, null, 2));
console.log(`Apply in order: for f in data/sql/*.sql; do wrangler d1 execute <db> --remote --file=$f; done`);
