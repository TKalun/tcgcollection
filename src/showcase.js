// Collectr Showcase reader (public profiles only, no login / no PRO).
//
// How Collectr loads a Showcase (verified live 2026-12-15 against the public
// @kalun profile; see README "Collectr Showcase" section for evidence):
//   - The web client calls GET https://api-v2.getcollectr.com/data/showcase/
//     {profileId}?offset=&limit=30&id={collectionId}&unstackedView=true
//     &username={anonUsername}, where {anonUsername} is replaced with the
//     all-zero UUID for signed-out visitors and id is the portfolio
//     ("collection") id; "" id means the default portfolio. Pagination is
//     offset-based in steps of 30 until a short/empty page. The response
//     carries `collections` (all public portfolios: id/name/default),
//     `products` (one page of rows), and total_cards/total_sealed/
//     total_graded for the selected portfolio.
//   - The profile page https://app.getcollectr.com/showcase/profile/@handle
//     is server-rendered (Next.js) with that same response dehydrated into
//     the HTML, first page (30 rows) only. ?collection={id} switches the
//     portfolio in the SSR payload; offset/sort/search params do not change
//     the SSR products.
//   - Direct api-v2 calls from this project's VM were 403-blocked by
//     CloudFront (2026-12-15), while the SSR page loaded fine. So: try the
//     JSON API first (full pagination); if it is blocked/unreachable, fall
//     back to SSR first pages and mark any portfolio that does not provably
//     fit in one page as `truncated` — never present a partial read as
//     complete. No bot-protection circumvention: no WAF token, no captcha
//     solving, no credentials, just the public anonymous contract above.
//
// Result: { username, profileId, source: "api"|"ssr", complete,
//   portfolios: [{ id, name, default, game, games, rowCount, totalQty,
//                  expectedQty, totals, truncated, rows }],
//   availablePortfolios?, warnings: [] }
// Row: { name, set, number, variant, condition, qty, game, graded, sealed,
//        collectrProductId, rarity, gradeId }

export class ShowcaseError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ShowcaseError";
    this.code = code; // showcase_invalid_input | showcase_not_found_or_private |
    // showcase_blocked | showcase_rate_limited | showcase_upstream |
    // showcase_parse_error | showcase_pagination_loop | showcase_invalid_selection
    this.details = details;
  }
}

const API_BASE = "https://api-v2.getcollectr.com";
const PAGE_BASE = "https://app.getcollectr.com";
const ANON_USERNAME = "00000000-0000-0000-0000-000000000000";
const RAW_GRADE_ID = "52"; // Collectr sentinel for raw/ungraded
// Only the grade ids Collectr's own web bundle labels; anything else stays
// "grade_id N" rather than guessing a grader/grade.
const GRADE_LABELS = {
  9: "PSA 8", 11: "PSA 9", 12: "PSA 10",
  29: "BGS 9", 31: "BGS 10", 32: "BGS BL10",
  49: "CGC 9", 51: "CGC Gem Mint 10", 53: "CGC Pristine 10",
};
const HANDLE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Accepts a Showcase URL, "@handle", "handle", a profile UUID, or
// { url } / { username } / { handle }. A ?collection= in the URL is kept as
// a preselected portfolio id.
export function parseShowcaseInput(input) {
  const raw = typeof input === "string" ? input
    : input?.url || input?.username || input?.handle || input?.profileId || "";
  const text = String(raw).trim();
  if (!text) {
    throw new ShowcaseError("showcase_invalid_input",
      "Paste a Collectr Showcase link (https://app.getcollectr.com/showcase/profile/@you) or a username.");
  }
  let profileId = text, collectionId = null;
  if (/^https?:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch {
      throw new ShowcaseError("showcase_invalid_input", "That Showcase link could not be parsed.");
    }
    if (!/(^|\.)getcollectr\.com$/i.test(url.hostname)) {
      throw new ShowcaseError("showcase_invalid_input", "That link is not a Collectr Showcase link.");
    }
    const m = url.pathname.match(/^\/showcase\/profile\/([^/]+)\/?$/);
    if (!m) {
      throw new ShowcaseError("showcase_invalid_input",
        "That Collectr link is not a Showcase profile link (/showcase/profile/@you).");
    }
    profileId = decodeURIComponent(m[1]);
    collectionId = url.searchParams.get("collection") || null;
  }
  if (UUID_RE.test(profileId)) return { profileId, username: profileId, collectionId };
  const handle = profileId.replace(/^@/, "");
  if (!HANDLE_RE.test(handle)) {
    throw new ShowcaseError("showcase_invalid_input", "That Showcase username could not be parsed.");
  }
  return { profileId: `@${handle}`, username: handle, collectionId };
}

export function mapShowcaseProduct(p) {
  const gradeId = p?.grade_id == null ? null : String(p.grade_id);
  const graded = gradeId && gradeId !== RAW_GRADE_ID
    ? (p.grade_company && !GRADE_LABELS[gradeId]
        ? `${p.grade_company} (grade_id ${gradeId})`
        : GRADE_LABELS[gradeId] || `grade_id ${gradeId}`)
    : false;
  const qty = parseInt(p?.quantity, 10);
  return {
    name: String(p?.product_name || "").trim().replace(/\s+/g, " "),
    set: String(p?.catalog_group || "").trim(),
    number: p?.card_number == null ? "" : String(p.card_number).trim(),
    variant: String(p?.product_sub_type || "").trim(),
    condition: p?.card_condition ? String(p.card_condition).trim() : null,
    qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
    game: String(p?.catalog_category_name || "").trim() || null,
    graded,
    sealed: p?.is_card === false,
    collectrProductId: p?.product_id == null ? null : String(p.product_id),
    rarity: p?.rarity ? String(p.rarity).trim() : null,
    gradeId,
  };
}

const intOrNull = (v) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
};

// Validate + normalize one API/SSR page object for one portfolio.
export function parseShowcasePage(page) {
  if (!page || typeof page !== "object" || !Array.isArray(page.collections) || !Array.isArray(page.products)) {
    throw new ShowcaseError("showcase_parse_error",
      "Collectr returned a Showcase response in an unexpected shape.");
  }
  if (page.showcaseEnabled === false) {
    throw new ShowcaseError("showcase_not_found_or_private",
      "That Showcase is not public (showcaseEnabled is false).");
  }
  const totals = {
    cards: intOrNull(page.total_cards),
    sealed: intOrNull(page.total_sealed),
    graded: intOrNull(page.total_graded),
  };
  const expectedQty = [totals.cards, totals.sealed, totals.graded].every((n) => n != null)
    ? totals.cards + totals.sealed + totals.graded : null;
  return {
    handle: page.handle || null,
    collections: page.collections.map((c) => ({
      id: String(c.id), name: String(c.name || ""), default: Boolean(c.default),
    })),
    rows: page.products.map(mapShowcaseProduct),
    totals, expectedQty,
  };
}

// Extract the dehydrated Showcase page object from SSR HTML: the Next.js
// flight payload (self.__next_f.push([1, "..."]) string chunks) contains
// the React Query state with data.pages[0] = the API response object.
export function extractShowcasePageFromHtml(html) {
  const text = String(html || "");
  let flight = "";
  const marker = "self.__next_f.push([1,";
  for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) {
    let i = at + marker.length;
    if (text[i] !== '"') continue;
    // Scan the JSON string literal, respecting escapes.
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === "\\") j += 2;
      else if (text[j] === '"') break;
      else j++;
    }
    try { flight += JSON.parse(text.slice(i, j + 1)); } catch { /* skip chunk */ }
  }
  const collMatch = flight.match(/"collections":\s*\[/);
  if (!collMatch) return null;
  const collAt = collMatch.index;
  // The page object is data.pages[0]; anchor there, else on its first keys.
  const pagesAt = flight.lastIndexOf('"pages":[', collAt);
  let start = pagesAt !== -1 ? flight.indexOf("{", pagesAt) : -1;
  if (start === -1 || start > collAt) {
    start = Math.max(flight.lastIndexOf('{"user":', collAt),
      flight.lastIndexOf('{"handle":', collAt));
  }
  if (start === -1) return null;
  // Balanced-object extraction (string-aware).
  let depth = 0, inStr = false, esc = false;
  for (let k = start; k < flight.length; k++) {
    const ch = flight[k];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try { return JSON.parse(flight.slice(start, k + 1)); } catch { return null; }
    }
  }
  return null;
}

function classifyHttpError(status, bodyText, endpoint) {
  const blockedBody = /cloudfront|request blocked|aws.?waf|captcha/i.test(bodyText || "");
  const details = { status, endpoint, ...(blockedBody ? { botProtection: true } : {}) };
  if (status === 429) return new ShowcaseError("showcase_rate_limited",
    "Collectr rate-limited the Showcase read (HTTP 429). Wait a bit and try again, or use Collectr PRO CSV.", details);
  if (status === 404) return new ShowcaseError("showcase_not_found_or_private",
    "That Showcase was not found, or it is not public.", details);
  if (status === 403 || status === 405) return new ShowcaseError("showcase_blocked",
    `Collectr blocked the automated Showcase read (HTTP ${status}${blockedBody ? ", CloudFront/WAF" : ""}).`, details);
  return new ShowcaseError("showcase_upstream",
    `Collectr returned HTTP ${status} for the Showcase read.`, details);
}

async function fetchText(fetchImpl, url, headers, timeoutMs) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller && timeoutMs
    ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, { headers, signal: controller?.signal });
    return { status: res.status, ok: res.ok, text: await res.text() };
  } catch (e) {
    throw new ShowcaseError("showcase_upstream",
      `Could not reach Collectr (${e?.name === "AbortError" ? "timed out" : e?.message || "network error"}).`,
      { endpoint: new URL(url).pathname, network: true });
  } finally { if (timer) clearTimeout(timer); }
}

async function apiPage(fetchImpl, profileId, { id = "", offset = 0, limit = 30, timeoutMs }) {
  const params = new URLSearchParams({
    offset: String(offset), limit: String(limit), id,
    unstackedView: "true", username: ANON_USERNAME,
  });
  const url = `${API_BASE}/data/showcase/${encodeURIComponent(profileId)}?${params}`;
  const { status, ok, text } = await fetchText(fetchImpl, url, {
    accept: "application/json",
    "x-collectr-username": ANON_USERNAME,
    "user-agent": "KalunTCG-ShowcaseImport/1.0 (+https://kaluntcgcollection.pages.dev)",
  }, timeoutMs);
  if (!ok) throw classifyHttpError(status, text, `/data/showcase/${profileId}`);
  let page;
  try { page = JSON.parse(text); } catch {
    throw new ShowcaseError("showcase_parse_error",
      "Collectr's Showcase API returned non-JSON.", { status, endpoint: `/data/showcase/${profileId}` });
  }
  return parseShowcasePage(page);
}

async function ssrPage(fetchImpl, profileId, collectionId, timeoutMs) {
  const url = `${PAGE_BASE}/showcase/profile/${encodeURIComponent(profileId)}`
    + (collectionId ? `?collection=${encodeURIComponent(collectionId)}` : "");
  const { status, ok, text } = await fetchText(fetchImpl, url, {
    accept: "text/html",
    "user-agent": "KalunTCG-ShowcaseImport/1.0 (+https://kaluntcgcollection.pages.dev)",
  }, timeoutMs);
  if (!ok) throw classifyHttpError(status, text, `/showcase/profile/${profileId}`);
  const page = extractShowcasePageFromHtml(text);
  if (!page) {
    throw new ShowcaseError("showcase_not_found_or_private",
      "That Showcase was not found, or it is not public (no portfolio data in the public page).",
      { status, endpoint: `/showcase/profile/${profileId}` });
  }
  return parseShowcasePage(page);
}

function summarize(collection, rows, totals, expectedQty, truncated) {
  const games = [...new Set(rows.map((r) => r.game).filter(Boolean))];
  return {
    id: collection.id, name: collection.name, default: collection.default,
    game: games.length === 1 ? games[0] : games.length ? "Mixed" : null,
    games,
    rowCount: rows.length,
    totalQty: rows.reduce((sum, r) => sum + r.qty, 0),
    expectedQty, totals, truncated, rows,
  };
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

function selectCollections(collections, wantedIds) {
  if (!collections.length) {
    throw new ShowcaseError("showcase_not_found_or_private",
      "That Showcase has no public portfolios, or it is not public.");
  }
  if (!wantedIds?.length) return collections;
  const wanted = wantedIds.map(String);
  const selected = collections.filter((c) => wanted.includes(c.id));
  if (!selected.length) {
    throw new ShowcaseError("showcase_invalid_selection",
      "None of the selected Showcase portfolios exist on that profile.",
      { wantedIds: wanted, availableIds: collections.map((c) => c.id) });
  }
  return selected;
}

async function fetchViaApi(fetchImpl, profileId, opts) {
  const { pageSize, maxPages, timeoutMs, portfolioIds } = opts;
  const first = await apiPage(fetchImpl, profileId, { limit: pageSize, timeoutMs });
  const selected = selectCollections(first.collections, portfolioIds);
  const warnings = [];
  const portfolios = await mapPool(selected, 4, async (collection) => {
    // The id="" response already is the default portfolio's first page.
    let rows = [], totals = null, expectedQty = null, offset = 0, truncated = false;
    if (collection.default) {
      rows = [...first.rows]; totals = first.totals; expectedQty = first.expectedQty;
      offset = pageSize;
      if (first.rows.length < pageSize) {
        return summarize(collection, rows, totals, expectedQty, false);
      }
    }
    const seenPages = new Set();
    for (let pageNo = 0; ; pageNo++) {
      if (pageNo >= maxPages) { truncated = true; break; }
      const page = await apiPage(fetchImpl, profileId,
        { id: collection.id, offset, limit: pageSize, timeoutMs });
      if (totals == null) { totals = page.totals; expectedQty = page.expectedQty; }
      const signature = page.rows.map((r) =>
        `${r.collectrProductId}|${r.condition}|${r.gradeId}|${r.qty}`).join(";");
      if (page.rows.length && seenPages.has(signature)) {
        throw new ShowcaseError("showcase_pagination_loop",
          `Collectr returned the same page twice for portfolio "${collection.name}" (offset ${offset}); stopping rather than looping.`,
          { portfolioId: collection.id, offset });
      }
      seenPages.add(signature);
      rows.push(...page.rows);
      if (page.rows.length < pageSize) break; // short/empty page = exhausted
      offset += pageSize;
    }
    if (truncated) {
      warnings.push(`Portfolio "${collection.name}" hit the ${maxPages}-page safety cap and may be incomplete.`);
    }
    return summarize(collection, rows, totals, expectedQty, truncated);
  });
  return { collections: first.collections, portfolios, warnings };
}

async function fetchViaSsr(fetchImpl, profileId, opts, apiError) {
  const { timeoutMs, portfolioIds } = opts;
  const first = await ssrPage(fetchImpl, profileId, null, timeoutMs);
  const selected = selectCollections(first.collections, portfolioIds);
  const portfolios = await mapPool(selected, 3, async (collection) => {
    const page = collection.default ? first
      : await ssrPage(fetchImpl, profileId, collection.id, timeoutMs);
    const totalQty = page.rows.reduce((sum, r) => sum + r.qty, 0);
    // SSR gives only the first 30 rows. It is provably complete only when
    // the copies returned add up to Collectr's own totals for the
    // portfolio (or, with no totals, the page came back short).
    const truncated = page.expectedQty != null
      ? totalQty < page.expectedQty
      : page.rows.length >= 30;
    return summarize(collection, page.rows, page.totals, page.expectedQty, truncated);
  });
  const warnings = [
    `Collectr's JSON API could not be read (${apiError.message}) Fell back to the public profile page, which only exposes the first 30 rows per portfolio.`,
  ];
  for (const p of portfolios.filter((p) => p.truncated)) {
    warnings.push(`Portfolio "${p.name}" is truncated: ${p.rowCount} rows / Total read ${p.totalQty} of ${p.expectedQty ?? "unknown"}.`);
  }
  return { collections: first.collections, portfolios, warnings };
}

// opts: { fetchImpl, portfolioIds, pageSize=30, maxPages=100, timeoutMs=15000,
//         allowSsrFallback=true }
export async function fetchShowcase(input, opts = {}) {
  const { profileId, username, collectionId } = parseShowcaseInput(input);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (!fetchImpl) throw new ShowcaseError("showcase_upstream", "No fetch implementation available.");
  const normalized = {
    pageSize: Math.max(1, Math.min(100, opts.pageSize || 30)),
    maxPages: Math.max(1, opts.maxPages || 100),
    timeoutMs: opts.timeoutMs ?? 15000,
    portfolioIds: opts.portfolioIds?.length ? opts.portfolioIds
      : collectionId ? [collectionId] : null,
  };
  let source = "api", result;
  try {
    result = await fetchViaApi(fetchImpl, profileId, normalized);
  } catch (e) {
    const fallbackable = e instanceof ShowcaseError
      && ["showcase_blocked", "showcase_upstream", "showcase_parse_error"].includes(e.code);
    if (!fallbackable || opts.allowSsrFallback === false) throw e;
    source = "ssr";
    try {
      result = await fetchViaSsr(fetchImpl, profileId, normalized, e);
    } catch (ssrError) {
      if (ssrError instanceof ShowcaseError) {
        ssrError.details = { ...ssrError.details, apiError: { code: e.code, ...e.details } };
      }
      throw ssrError;
    }
  }
  const complete = result.portfolios.every((p) => !p.truncated);
  const out = {
    username, profileId, source, complete,
    portfolios: result.portfolios, warnings: result.warnings,
  };
  if (normalized.portfolioIds) {
    out.availablePortfolios = result.collections.map((c) => ({ ...c }));
  }
  return out;
}

// Validate browser-sliced rows (query-slice union fallback; see
// SHOWCASE_ALTERNATIVES.md) against a fresh authoritative server read.
// The client supplies rows only for portfolios the server read truncated;
// expectedQty, names and completeness always come from the server read,
// never from the client. A portfolio the server read completely uses the
// server rows and ignores any client rows for it. Throws ShowcaseError
// (showcase_incomplete_rows) unless every truncated portfolio's client
// rows are well-formed, deduplicated, and sum exactly to expectedQty.
export function validateClientShowcaseRows(authoritative, clientPortfolios) {
  const clientById = new Map();
  for (const p of Array.isArray(clientPortfolios) ? clientPortfolios : []) {
    if (p && p.id != null) clientById.set(String(p.id), p);
  }
  const bad = (message, details = {}) =>
    new ShowcaseError("showcase_incomplete_rows", message, details);
  return authoritative.map((portfolio) => {
    if (!portfolio.truncated) return portfolio;
    const client = clientById.get(String(portfolio.id));
    const rows = client && Array.isArray(client.rows) ? client.rows : null;
    if (!rows || !rows.length || rows.length > 5000) {
      throw bad(`Portfolio "${portfolio.name}" was not read completely in the browser.`,
        { portfolioId: portfolio.id, expectedQty: portfolio.expectedQty });
    }
    const seen = new Set();
    const clean = rows.map((r, i) => {
      const qty = Number(r?.qty);
      const name = String(r?.name || "").trim();
      if (!name || name.length > 300 || !Number.isInteger(qty) || qty < 1 || qty > 100000) {
        throw bad(`Portfolio "${portfolio.name}" row ${i + 1} from the browser read is malformed.`,
          { portfolioId: portfolio.id });
      }
      const collectrProductId = r.collectrProductId == null
        ? null : String(r.collectrProductId);
      if (collectrProductId != null && !/^\d{1,12}$/.test(collectrProductId)) {
        throw bad(`Portfolio "${portfolio.name}" row ${i + 1} has an invalid product id.`,
          { portfolioId: portfolio.id });
      }
      const row = {
        name,
        set: String(r.set || "").trim().slice(0, 300),
        number: String(r.number || "").trim().slice(0, 64),
        variant: String(r.variant || "").trim().slice(0, 128),
        condition: r.condition ? String(r.condition).trim().slice(0, 64) : null,
        qty,
        game: r.game ? String(r.game).trim().slice(0, 64) : null,
        graded: r.graded ? String(r.graded).slice(0, 64) : false,
        sealed: r.sealed === true,
        collectrProductId,
        rarity: r.rarity ? String(r.rarity).trim().slice(0, 64) : null,
        gradeId: r.gradeId == null ? null : String(r.gradeId).slice(0, 16),
      };
      const key = [row.collectrProductId || "", row.name, row.set, row.number,
        row.variant, row.condition || "", row.gradeId || "",
        row.sealed ? "sealed" : "card"].join("|");
      if (seen.has(key)) {
        throw bad(`Portfolio "${portfolio.name}" browser read contains a duplicate row (${name}).`,
          { portfolioId: portfolio.id });
      }
      seen.add(key);
      return row;
    });
    const totalQty = clean.reduce((sum, r) => sum + r.qty, 0);
    if (portfolio.expectedQty == null || totalQty !== portfolio.expectedQty) {
      throw bad(
        `Portfolio "${portfolio.name}" browser read found ${totalQty} of `
        + `${portfolio.expectedQty ?? "unknown"} in total, so it is still incomplete.`,
        { portfolioId: portfolio.id, totalQty, expectedQty: portfolio.expectedQty });
    }
    const games = [...new Set(clean.map((r) => r.game).filter(Boolean))];
    return {
      ...portfolio, rows: clean, rowCount: clean.length, totalQty,
      truncated: false,
      game: games.length === 1 ? games[0] : games.length ? "Mixed" : portfolio.game,
      games,
    };
  });
}

// Flat rows in the import-preview shape (portfolio name on every row).
export function toImportRows(showcase) {
  const portfolios = Array.isArray(showcase) ? showcase : showcase.portfolios;
  return portfolios.flatMap((p) => p.rows.map((row) => ({
    portfolio: p.name, portfolioId: p.id, ...row,
  })));
}
