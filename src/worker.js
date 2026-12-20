// Kalun TCG API Worker (plain JS, no build step).
// Bindings: DB (D1). Secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET.
// Vars: APP_ORIGIN (https://kaluntcgcollection.pages.dev), ALLOWED_EMAILS (comma list, bootstrap).
// Every data query is scoped to the session user. Invite-only: allowlist table
// plus ALLOWED_EMAILS bootstrap; a valid Google login alone grants nothing.
import {
  planAdjust, isAllowlisted, matchImportRow, parseCsv, normalizeImportRow, CONDITIONS,
  holdingsValueUsd, pctChange, round2, normalizeCondition,
  FX_FALLBACK, parseFxCache, isFxCacheFresh, computeMarketIndex,
  canonicalFinishName, defaultFinishSubType, resolveFinish,
  isoDay, centsToUsd, cardSearchSql, marketAggregates, searchFtsQuery,
  escapeLike, SEARCH_WORD_TOKENS, CUSTOM_SET_LOGOS,
} from "./lib.js";
import {
  fetchShowcase, toImportRows, ShowcaseError, validateClientShowcaseRows,
} from "./showcase.js";
import { holdingValueSql, cronScheduled } from "./cron.js";

// One market price per product. prices is keyed (product_id, sub_type), so a
// plain JOIN can duplicate a card/holding once per sub-type; a scalar
// subquery picks one deterministic sub-type instead. `alias` is always an
// internal table alias, never user input.
const marketSql = (alias) =>
  `(SELECT pp.market_usd FROM prices pp WHERE pp.product_id = ${alias}.product_id
    ORDER BY CASE WHEN pp.sub_type = (SELECT variant FROM cards WHERE product_id = pp.product_id)
                  THEN 0
                  WHEN pp.sub_type = 'Normal' THEN 1 WHEN pp.sub_type = 'Holofoil' THEN 2
                  WHEN pp.sub_type = 'Reverse Holofoil' THEN 3 ELSE 4 END,
             pp.sub_type LIMIT 1)`;
// Available finishes per card, from prices sub_types. Each entry is
// {finish, sub_type, market_usd, is_default}: the default finish is
// finish='' with sub_type naming which price row it resolves to (null when
// the card has no price rows at all); other finishes carry their exact
// sub_type as finish. Default first, then alphabetical.
async function finishesForProducts(env, productIds) {
  const out = new Map();
  const ids = [...new Set(productIds)];
  if (!ids.length) return out;
  const { results } = await env.DB.prepare(
    `SELECT c.product_id, c.variant, pp.sub_type, pp.market_usd
     FROM cards c LEFT JOIN prices pp ON pp.product_id = c.product_id
     WHERE c.product_id IN ${IN_JSON}
     ORDER BY c.product_id, pp.sub_type`).bind(inJson(ids)).all();
  const byProduct = new Map();
  for (const r of results) {
    if (!byProduct.has(r.product_id)) byProduct.set(r.product_id, { variant: r.variant, rows: [] });
    if (r.sub_type) byProduct.get(r.product_id).rows.push(r);
  }
  for (const [productId, { variant, rows }] of byProduct) {
    const subTypes = rows.map((r) => r.sub_type);
    const def = defaultFinishSubType(variant, subTypes);
    const finishes = [{
      finish: "", sub_type: def, is_default: true,
      market_usd: rows.find((r) => r.sub_type === def)?.market_usd ?? null,
    }];
    for (const r of rows) {
      if (r.sub_type !== def) {
        finishes.push({ finish: r.sub_type, sub_type: r.sub_type, market_usd: r.market_usd, is_default: false });
      }
    }
    out.set(productId, finishes);
  }
  return out;
}
// finish -> market_usd map for holdingsValueUsd (named finishes only).
const finishPriceMap = (finishes) => Object.fromEntries(
  (finishes || []).filter((f) => f.finish).map((f) => [f.finish, f.market_usd]));
// Validate a client-supplied finish against a card's priced sub_types.
// Returns {finish} canonical ('' default, incl. naming the default's
// sub_type explicitly, and aliases like 'Reverse Holo'), or {error}.
function validateFinish(raw, finishes) {
  if (raw == null || raw === "") return { finish: "" };
  const canonical = canonicalFinishName(raw);
  if (canonical === "") return { finish: "" };
  if (canonical == null) return { error: `unknown finish "${raw}"` };
  const hit = (finishes || []).find((f) => f.sub_type === canonical);
  if (!hit) {
    const available = (finishes || []).map((f) => f.sub_type).filter(Boolean);
    return { error: `finish "${raw}" is not available for this card`
      + (available.length ? ` (available: ${available.join(", ")})` : " (no priced finishes)") };
  }
  return { finish: hit.finish }; // '' when the named finish is the default
}
// D1 caps bound parameters at 100 per query, so IN-lists bind as ONE
// JSON parameter expanded by json_each (Cloudflare's documented recipe).
// A 240-card import preview binding 240 ids died on staging with
// "too many SQL variables" and bounced the UI back to the picker.
const IN_JSON = "(SELECT value FROM json_each(?))";
const inJson = (values) => JSON.stringify(values);

// Rows-read budget (2026-12-18): KV cache for day-keyed aggregates.
// Reuses the SCAN_INDEX namespace (already bound on Pages) under cache:
// keys; a dedicated CACHE binding, if ever added, wins. All cache access
// is best-effort — a KV failure falls through to the D1 path.
const cacheStore = (env) => env.CACHE || env.SCAN_INDEX || null;
async function kvGetJson(env, key) {
  const kv = cacheStore(env);
  if (!kv) return null;
  try { const v = await kv.get(key, "text"); return v ? JSON.parse(v) : null; }
  catch { return null; }
}
async function kvPutJson(env, key, value, ttl = 172800) {
  const kv = cacheStore(env);
  if (!kv) return;
  try { await kv.put(key, JSON.stringify(value), { expirationTtl: ttl }); } catch { /* best-effort */ }
}
async function pricesUpdatedOn(env) {
  const row = await env.DB.prepare(
    "SELECT value FROM sync_state WHERE key = 'prices_updated_on'").first();
  return row ? row.value : null;
}

const SESSION_COOKIE = "kalun_session";
const SESSION_DAYS = 30;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
const err = (status, message) => json({ error: message }, status);

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256(text) {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
function randomToken() { return b64url(crypto.getRandomValues(new Uint8Array(32))); }

function cookieValue(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|; )${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

async function currentUser(req, env) {
  const token = cookieValue(req, SESSION_COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > datetime('now')`
  ).bind(await sha256(token)).first();
  return row || null;
}

async function allowlisted(env, email) {
  const bootstrap = (env.ALLOWED_EMAILS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (isAllowlisted(email, bootstrap)) return true;
  const row = await env.DB.prepare("SELECT email FROM allowlist WHERE email = ?")
    .bind(email.toLowerCase()).first();
  return Boolean(row);
}

// --- Google OAuth (authorization code + PKCE + state) -----------------------
// OAuth redirect_uri origin: derive from the request so any Pages
// deployment URL / branch alias works, as long as that exact callback
// is registered in the Google client (Google rejects unregistered
// redirect URIs, so a spoofed Host cannot redirect elsewhere).
// APP_ORIGIN remains the documented canonical origin / fallback.
function appOrigin(req, env) {
  try { return new URL(req.url).origin; } catch { return env.APP_ORIGIN; }
}

async function authStart(req, env) {
  const state = randomToken();
  const verifier = randomToken() + randomToken();
  const challenge = await sha256(verifier);
  const app = new URL(req.url).searchParams.get("app") === "1";
  await env.DB.prepare("INSERT INTO oauth_states (state, code_verifier, redirect_to) VALUES (?, ?, ?)")
    .bind(state, verifier, app ? "app" : "/").run();
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", `${appOrigin(req, env)}/api/auth/callback`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return Response.redirect(url.toString(), 302);
}

async function authCallback(req, env) {
  const params = new URL(req.url).searchParams;
  const code = params.get("code"), state = params.get("state");
  if (!code || !state) return err(400, "missing code/state");
  const saved = await env.DB.prepare("SELECT code_verifier, redirect_to FROM oauth_states WHERE state = ?")
    .bind(state).first();
  if (!saved) return err(400, "unknown or expired state");
  await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${appOrigin(req, env)}/api/auth/callback`,
      grant_type: "authorization_code", code_verifier: saved.code_verifier,
    }),
  });
  if (!tokenRes.ok) return err(502, "Google token exchange failed");
  const { id_token } = await tokenRes.json();
  // Verify signature/audience/expiry via Google's tokeninfo (simple + correct
  // for this scale; swap to JWKS verification if login volume grows).
  const info = await (await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(id_token)}`)).json();
  if (info.aud !== env.GOOGLE_CLIENT_ID || info.email_verified !== "true") return err(401, "unverified Google identity");
  const email = info.email.toLowerCase();
  if (!(await allowlisted(env, email))) return err(403, "This account is not on the invite list.");

  let identity = await env.DB.prepare(
    "SELECT user_id FROM identities WHERE provider = 'google' AND subject = ?").bind(info.sub).first();
  let userId;
  if (identity) userId = identity.user_id;
  else {
    // Link by verified email so a later magic-link identity lands on the same user.
    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    userId = existing ? existing.id
      : (await env.DB.prepare("INSERT INTO users (email, display_name) VALUES (?, ?)")
          .bind(email, info.name || null).run()).meta.last_row_id;
    await env.DB.prepare("INSERT INTO identities (user_id, provider, subject, email) VALUES (?, 'google', ?, ?)")
      .bind(userId, info.sub, email).run();
  }
  const token = randomToken();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, datetime('now', ?))")
    .bind(await sha256(token), userId, `+${SESSION_DAYS} days`).run();
  if (saved.redirect_to === "app") {
    // Android app: Google blocks OAuth in embedded WebViews, so sign-in
    // happens in the browser and returns via a one-time exchange code
    // (hashed at rest, session token never stored or put in the URL).
    const code = randomToken();
    await env.DB.prepare(
      "INSERT INTO oauth_states (state, code_verifier, redirect_to) VALUES (?, ?, 'app-exchange')")
      .bind(await sha256(code), await sha256(token)).run();
    return Response.redirect(`kaluntcg://auth?code=${encodeURIComponent(code)}`, 302);
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: "/",
      "set-cookie": `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`,
    },
  });
}

async function authAppExchange(req, env) {
  const { code } = await req.json().catch(() => ({}));
  if (!code) return err(400, "code required");
  const row = await env.DB.prepare(
    "SELECT code_verifier FROM oauth_states WHERE state = ? AND redirect_to = 'app-exchange' AND created_at > datetime('now', '-10 minutes')")
    .bind(await sha256(code)).first();
  if (!row) return err(401, "invalid or expired code");
  await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(await sha256(code)).run();
  // Rotate: the session id stored during callback is replaced so the
  // token the app receives was never persisted anywhere.
  const token = randomToken();
  const r = await env.DB.prepare(
    "UPDATE sessions SET id = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > datetime('now')")
    .bind(await sha256(token), row.code_verifier).run();
  if (!r.meta.changes) return err(401, "session expired");
  return json({ ok: true }, 200, {
    "set-cookie": `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`,
  });
}

// --- Route handlers (user = session user, always scoped) --------------------
async function portfoliosList(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.name, p.sort_order, p.locked,
            COALESCE(SUM(h.qty),0) AS total_qty, COUNT(DISTINCT h.product_id) AS unique_cards,
            ROUND(COALESCE(SUM(${holdingValueSql()}),0),2) AS value_usd
     FROM portfolios p LEFT JOIN holdings h ON h.portfolio_id = p.id
     WHERE p.user_id = ? GROUP BY p.id ORDER BY p.sort_order, p.id`).bind(user.id).all();
  return json({ portfolios: results });
}

async function portfolioCreate(req, env, user) {
  const { name } = await req.json().catch(() => ({}));
  if (!name?.trim()) return err(400, "name required");
  const max = await env.DB.prepare("SELECT COALESCE(MAX(sort_order),-1)+1 AS n FROM portfolios WHERE user_id = ?")
    .bind(user.id).first();
  try {
    const r = await env.DB.prepare(
      "INSERT INTO portfolios (user_id, name, sort_order, locked) VALUES (?, ?, ?, 0)")
      .bind(user.id, name.trim(), max.n).run();
    return json({ id: r.meta.last_row_id }, 201);
  } catch { return err(409, "portfolio name already exists"); }
}

async function portfolioPatch(req, env, user, id) {
  const body = await req.json().catch(() => ({}));
  const owned = await env.DB.prepare("SELECT id FROM portfolios WHERE id = ? AND user_id = ?")
    .bind(id, user.id).first();
  if (!owned) return err(404, "portfolio not found");
  if (body.name?.trim()) {
    try {
      await env.DB.prepare("UPDATE portfolios SET name = ? WHERE id = ? AND user_id = ?")
        .bind(body.name.trim(), id, user.id).run();
    } catch { return err(409, "portfolio name already exists"); }
  }
  if (typeof body.locked === "boolean") {
    await env.DB.prepare("UPDATE portfolios SET locked = ? WHERE id = ? AND user_id = ?")
      .bind(body.locked ? 1 : 0, id, user.id).run();
  }
  return json({ ok: true });
}

async function portfolioDelete(req, env, user, id) {
  const body = await req.json().catch(() => ({})); // {moveTo?: portfolioId}
  const p = await env.DB.prepare("SELECT locked FROM portfolios WHERE id = ? AND user_id = ?")
    .bind(id, user.id).first();
  if (!p) return err(404, "portfolio not found");
  if (p.locked) return err(409, "portfolio is locked");
  const stmts = [];
  if (body.moveTo) {
    const dest = await env.DB.prepare("SELECT id FROM portfolios WHERE id = ? AND user_id = ?")
      .bind(body.moveTo, user.id).first();
    if (!dest) return err(404, "destination portfolio not found");
    stmts.push(env.DB.prepare(
      `INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty)
       SELECT ?, product_id, condition, finish, qty FROM holdings WHERE portfolio_id = ?
       ON CONFLICT(portfolio_id, product_id, condition, finish) DO UPDATE SET qty = qty + excluded.qty`)
      .bind(body.moveTo, id));
  }
  stmts.push(env.DB.prepare("DELETE FROM holdings WHERE portfolio_id = ?").bind(id));
  stmts.push(env.DB.prepare("DELETE FROM portfolios WHERE id = ? AND user_id = ?").bind(id, user.id));
  await env.DB.batch(stmts);
  return json({ ok: true });
}

async function portfoliosReorder(req, env, user) {
  const { ids } = await req.json().catch(() => ({}));
  if (!Array.isArray(ids)) return err(400, "ids array required");
  await env.DB.batch(ids.map((id, i) =>
    env.DB.prepare("UPDATE portfolios SET sort_order = ? WHERE id = ? AND user_id = ?")
      .bind(i, id, user.id)));
  return json({ ok: true });
}

// Finish semantics (2026-12-15): finish is optional; omitted/'' is the
// default finish. delta > 0 adds Near Mint copies of the chosen finish;
// delta < 0 removes worst-condition-first WITHIN the chosen finish only —
// it never eats into another finish's copies, and errors if that finish
// holds too few. setConditionQty sets explicit per-condition quantities
// for the chosen finish only, leaving other finishes untouched. The
// response carries ALL holdings for the card (every finish) so the client
// can re-sync its tile/detail in one step.
async function holdingsAdjust(req, env, user) {
  const { portfolioId, productId, delta, setConditionQty, condition: rawCondition, finish: rawFinish } =
    await req.json().catch(() => ({}));
  const owned = await env.DB.prepare("SELECT id FROM portfolios WHERE id = ? AND user_id = ?")
    .bind(portfolioId, user.id).first();
  if (!owned) return err(404, "portfolio not found");
  const finishes = (await finishesForProducts(env, [productId])).get(productId);
  if (!finishes) return err(404, "card not found");
  const { finish, error } = validateFinish(rawFinish, finishes);
  if (error) return err(400, error);
  let next;
  if (setConditionQty) { // Qty-by-condition sheet: explicit quantities, one finish
    next = [];
    for (const c of CONDITIONS) {
      const qty = setConditionQty[c] || 0;
      if (!Number.isInteger(qty) || qty < 0) return err(400, `invalid quantity for ${c}`);
      if (qty > 0) next.push({ condition: c, qty });
    }
  } else if (rawCondition) { // Scan Add-all: add delta copies at a chosen condition
    if (!CONDITIONS.includes(rawCondition)) return err(400, `invalid condition ${rawCondition}`);
    if (!Number.isInteger(delta) || delta <= 0) return err(400, "delta must be a positive integer");
    const { results } = await env.DB.prepare(
      "SELECT condition, qty FROM holdings WHERE portfolio_id = ? AND product_id = ? AND finish = ?")
      .bind(portfolioId, productId, finish).all();
    const by = Object.fromEntries(results.map((h) => [h.condition, h.qty]));
    by[rawCondition] = (by[rawCondition] || 0) + delta;
    next = CONDITIONS.filter((c) => by[c] > 0).map((c) => ({ condition: c, qty: by[c] }));
  } else {
    if (!Number.isInteger(delta) || delta === 0) return err(400, "delta must be a non-zero integer");
    const { results } = await env.DB.prepare(
      "SELECT condition, qty FROM holdings WHERE portfolio_id = ? AND product_id = ? AND finish = ?")
      .bind(portfolioId, productId, finish).all();
    try { next = planAdjust(results, delta); } catch (e) {
      return err(400, finish
        ? `cannot remove more ${finish} copies than held`
        : "cannot remove more default-finish copies than held");
    }
  }
  const stmts = [env.DB.prepare(
    "DELETE FROM holdings WHERE portfolio_id = ? AND product_id = ? AND finish = ?")
    .bind(portfolioId, productId, finish)];
  for (const h of next) stmts.push(env.DB.prepare(
    "INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty) VALUES (?, ?, ?, ?, ?)")
    .bind(portfolioId, productId, h.condition, finish, h.qty));
  await env.DB.batch(stmts);
  const { results: all } = await env.DB.prepare(
    `SELECT condition, finish, qty FROM holdings
     WHERE portfolio_id = ? AND product_id = ?
     ORDER BY finish, CASE condition WHEN 'NM' THEN 0 WHEN 'LP' THEN 1
              WHEN 'MP' THEN 2 WHEN 'HP' THEN 3 ELSE 4 END`)
    .bind(portfolioId, productId).all();
  return json({ holdings: all, finish });
}

// Move semantics: without finish, every copy of each product moves (all
// finishes and conditions, as before). With finish, only that finish's
// copies move; the finish is canonicalised per product (naming the default
// finish's sub_type moves the '' rows), and a finish a product does not
// have simply moves nothing for that product.
async function holdingsMove(req, env, user) {
  const { fromId, toId, productIds, finish: rawFinish } = await req.json().catch(() => ({}));
  for (const pid of [fromId, toId]) {
    const owned = await env.DB.prepare("SELECT id FROM portfolios WHERE id = ? AND user_id = ?")
      .bind(pid, user.id).first();
    if (!owned) return err(404, "portfolio not found");
  }
  const ids = [...new Set((productIds || []).map(Number).filter(Number.isInteger))];
  if (!ids.length) return json({ ok: true });
  let finishByProduct = null;
  if (rawFinish != null && rawFinish !== "") {
    if (canonicalFinishName(rawFinish) == null) return err(400, `unknown finish "${rawFinish}"`);
    const finishes = await finishesForProducts(env, ids);
    // Unavailable on a product (validateFinish error): null = move nothing.
    finishByProduct = new Map(ids.map((id) => {
      const { finish, error } = validateFinish(rawFinish, finishes.get(id) || []);
      return [id, error ? null : finish];
    }));
  }
  const stmts = [];
  for (const productId of ids) {
    const finish = finishByProduct ? finishByProduct.get(productId) : undefined;
    if (finish === null) continue;
    const scope = finish === undefined ? "" : " AND finish = ?";
    const binds = finish === undefined ? [toId, fromId, productId] : [toId, fromId, productId, finish];
    stmts.push(env.DB.prepare(
      `INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty)
       SELECT ?, product_id, condition, finish, qty FROM holdings
       WHERE portfolio_id = ? AND product_id = ?${scope}
       ON CONFLICT(portfolio_id, product_id, condition, finish) DO UPDATE SET qty = qty + excluded.qty`)
      .bind(...binds));
    stmts.push(env.DB.prepare(
      `DELETE FROM holdings WHERE portfolio_id = ? AND product_id = ?${scope}`)
      .bind(...binds.slice(1)));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true });
}

// Full-catalogue Set Value per group_id, USD. Primary source is the
// ingest-precomputed sync_state row for the current price day; fallback
// is a once-per-price-day aggregate, KV-cached (same pattern as set
// sizes / market aggregates). Default finish = marketSql order.
async function catalogueSetValues(env) {
  const { results } = await env.DB.prepare(
    `SELECT key, value FROM sync_state
     WHERE key IN ('prices_updated_on', 'set_values_json')`).all();
  const state = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const date = state.prices_updated_on || "unknown";
  if (state.set_values_json) {
    try {
      const parsed = JSON.parse(state.set_values_json);
      if (parsed && parsed.date === date && parsed.values) return parsed.values;
    } catch { /* fall through to compute */ }
  }
  const key = `cache:set-values:v2:${date}`;
  let values = await kvGetJson(env, key);
  if (!values) {
    const { results: rows } = await env.DB.prepare(
      `/* set-values aggregate: once per price day, KV-cached */
       SELECT group_id, SUM(COALESCE(market_usd, 0)) AS total_usd,
         COUNT(market_usd) AS priced_count FROM (
         SELECT c.group_id, pp.market_usd,
           ROW_NUMBER() OVER (PARTITION BY c.product_id ORDER BY
             CASE WHEN pp.sub_type = c.variant THEN 0
                  WHEN pp.sub_type = 'Normal' THEN 1
                  WHEN pp.sub_type = 'Holofoil' THEN 2
                  WHEN pp.sub_type = 'Reverse Holofoil' THEN 3 ELSE 4 END,
             pp.sub_type) AS rn
         FROM cards c LEFT JOIN prices pp ON pp.product_id = c.product_id
         WHERE c.kind = 'single')
       WHERE rn = 1 GROUP BY group_id`).all();
    // Null (not 0) when no single in the set has a price: the gallery
    // hides those sets, and a set head reached directly shows N/A.
    values = Object.fromEntries(rows.map((r) =>
      [r.group_id, r.priced_count > 0
        ? Math.round((r.total_usd || 0) * 100) / 100 : null]));
    await kvPutJson(env, key, values);
  }
  return values;
}

async function catalogueSets(env, user, url) {
  const rawPortfolioId = parseInt(url.searchParams.get("portfolioId") || "", 10);
  const portfolioId = Number.isInteger(rawPortfolioId) ? rawPortfolioId : null;
  // Rows-read budget: set_size is stored on sets (migration 004, ingest
  // maintains it), so the gallery reads 222 set rows + the portfolio's
  // owned cards only — not a join over all 33k cards. Before 004 lands,
  // set_size is missing/null and sizes come from a KV cache computed
  // once per price day (one grouped scan/day, not per load).
  let sets;
  try {
    ({ results: sets } = await env.DB.prepare(
      `SELECT group_id, name, published_on, logo_url, symbol_url, set_size
       FROM sets ORDER BY (published_on IS NULL), published_on DESC, name`).all());
  } catch {
    ({ results: sets } = await env.DB.prepare(
      `SELECT group_id, name, published_on, logo_url, symbol_url, NULL AS set_size
       FROM sets ORDER BY (published_on IS NULL), published_on DESC, name`).all());
  }
  // Only sets with singles belong in the gallery (old JOIN semantics).
  if (sets.some((x) => x.set_size == null)) {
    const date = await pricesUpdatedOn(env);
    const key = `cache:set-sizes:v1:${date || "unknown"}`;
    let sizes = await kvGetJson(env, key);
    if (!sizes) {
      const { results } = await env.DB.prepare(
        `SELECT group_id, COUNT(*) AS n FROM cards
         WHERE kind = 'single' GROUP BY group_id`).all();
      sizes = Object.fromEntries(results.map((r) => [r.group_id, r.n]));
      await kvPutJson(env, key, sizes);
    }
    for (const x of sets) if (x.set_size == null) x.set_size = sizes[x.group_id] || 0;
  }
  sets = sets.filter((x) => x.set_size > 0);
  // Custom Energies logos override the (null) stored logo_url; no D1
  // write needed and ingest records the same paths on a full run.
  for (const x of sets) if (CUSTOM_SET_LOGOS[x.group_id]) x.logo_url = CUSTOM_SET_LOGOS[x.group_id];
  // Progress: owned distinct cards for this portfolio only.
  const ownedByGroup = new Map();
  if (portfolioId != null) {
    const { results } = await env.DB.prepare(
      `SELECT c.group_id, COUNT(*) AS owned_unique
       FROM (SELECT DISTINCT h.product_id FROM holdings h
             JOIN portfolios p ON p.id = h.portfolio_id
             WHERE h.portfolio_id = ? AND p.user_id = ?) owned
       JOIN cards c ON c.product_id = owned.product_id AND c.kind = 'single'
       GROUP BY c.group_id`)
      .bind(portfolioId, user.id).all();
    for (const r of results) ownedByGroup.set(r.group_id, r.owned_unique);
  }
  // Set Value (Thomas, 2026-12-19): sum of ALL distinct catalogue
  // singles in the set, each once at its default-finish Raw price —
  // independent of the current portfolio. Ingest precomputes it into
  // sync_state set_values_json (one row read here); before that lands
  // for the current price day, compute once and KV-cache per price day
  // — never an aggregate scan per gallery load (rows-read budget).
  const setValues = await catalogueSetValues(env);
  for (const x of sets) {
    x.owned_unique = ownedByGroup.get(x.group_id) || 0;
    // Absent/null = no priced singles (ingest omits those groups from
    // set_values_json). The API still returns the set so search, set
    // suggestions and a direct set view keep working; the gallery
    // render hides it until prices appear.
    x.set_value_usd = setValues[x.group_id] ?? null;
  }
  return json({ sets });
}

async function catalogueSearch(env, user, url) {
  const params = url.searchParams;
  const limit = Math.max(1, Math.min(100, parseInt(params.get("limit") || "48", 10) || 48));
  const offset = Math.max(0, parseInt(params.get("offset") || "0", 10) || 0);
  const q = params.get("q") || "";
  const groupIdRaw = parseInt(params.get("groupId") || "", 10);
  const groupId = Number.isInteger(groupIdRaw) ? groupIdRaw : null;
  const rarity = (params.get("rarity") || "").trim();
  const minRaw = parseFloat(params.get("min") || "");
  const maxRaw = parseFloat(params.get("max") || "");
  const min = Number.isFinite(minRaw) ? minRaw : null;
  const max = Number.isFinite(maxRaw) ? maxRaw : null;

  // Rows-read budget: resolve candidate ids + total in ONE query (window
  // COUNT, no separate COUNT scan), then fetch details for the page only.
  // With a query, FTS5 trigram (migration 005) narrows candidates via
  // the index; before 005 lands — or for all-short-token queries — a
  // single LIKE scan runs once per unique query per price day and the
  // candidate ids are KV-cached (holdings are never cached).
  const search = cardSearchSql(q);
  const filterWhere = ["c.kind = 'single'"];
  const filterBinds = [];
  if (groupId != null) { filterWhere.push("c.group_id = ?"); filterBinds.push(groupId); }
  if (rarity) { filterWhere.push("c.rarity = ?"); filterBinds.push(rarity); }
  if (min != null) { filterWhere.push(`${marketSql("c")} >= ?`); filterBinds.push(min); }
  if (max != null) { filterWhere.push(`${marketSql("c")} <= ?`); filterBinds.push(max); }
  const orderSql = search.order || "(s.published_on IS NULL), s.published_on DESC, c.number";
  const candidateSql = (extraWhere) =>
    `SELECT c.product_id, COUNT(*) OVER () AS total
     FROM cards c JOIN sets s ON s.group_id = c.group_id
     WHERE ${[...filterWhere, ...extraWhere].join(" AND ")}
     ORDER BY ${orderSql} LIMIT ? OFFSET ?`;

  let page = null; // {ids, total}
  const fts = searchFtsQuery(q);
  if (fts) {
    try {
      // Whole-word suffixes (v/ex/gx) filter on the padded name only —
      // a substring filter would match every card containing the letter.
      // Other short tokens (xy, 21) substring-match the haystack.
      const shortWhere = fts.shortTokens.map((t) => SEARCH_WORD_TOKENS.has(t.text)
        ? "((' ' || lower(c.name) || ' ') LIKE ? ESCAPE '\\'"
          + " OR (' ' || lower(c.name) || ' ') LIKE ? ESCAPE '\\')"
        : "c.search_text LIKE ? ESCAPE '\\'");
      const shortBinds = fts.shortTokens.flatMap((t) => SEARCH_WORD_TOKENS.has(t.text)
        ? [`% ${escapeLike(t.text)} %`, `% ${escapeLike(t.text)}-%`]
        : [`%${escapeLike(t.text)}%`]);
      const { results } = await env.DB.prepare(
        `SELECT c.product_id, COUNT(*) OVER () AS total
         FROM cards_fts f JOIN cards c ON c.product_id = f.rowid
         JOIN sets s ON s.group_id = c.group_id
         WHERE f.search_text MATCH ? AND ${[...filterWhere, ...shortWhere].join(" AND ")}
         ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
        .bind(fts.match, ...filterBinds, ...shortBinds,
          ...search.orderBinds, limit, offset).all();
      page = { ids: results.map((r) => r.product_id),
               total: results.length ? results[0].total : 0 };
      // Empty page past the end still needs the real total.
      if (!results.length && offset > 0) {
        const row = await env.DB.prepare(
          `SELECT COUNT(*) AS total FROM cards_fts f
           JOIN cards c ON c.product_id = f.rowid
           JOIN sets s ON s.group_id = c.group_id
           WHERE f.search_text MATCH ? AND ${[...filterWhere, ...shortWhere].join(" AND ")}`)
          .bind(fts.match, ...filterBinds, ...shortBinds).first();
        page.total = row ? row.total : 0;
      }
    } catch { page = null; /* cards_fts not applied yet: LIKE fallback */ }
  }
  if (!page) {
    const date = await pricesUpdatedOn(env);
    const cacheKey = "cache:search:v1:" + (date || "unknown") + ":"
      + [q.trim().toLowerCase(), groupId ?? "", rarity, min ?? "", max ?? "",
         limit, offset].join("|");
    page = await kvGetJson(env, cacheKey);
    if (!page) {
      const extra = search.where ? [search.where] : [];
      const { results } = await env.DB.prepare(candidateSql(extra))
        .bind(...filterBinds, ...search.binds, ...search.orderBinds, limit, offset).all();
      page = { ids: results.map((r) => r.product_id),
               total: results.length ? results[0].total : 0 };
      if (!results.length && offset > 0) {
        const row = await env.DB.prepare(
          `SELECT COUNT(*) AS total FROM cards c
           JOIN sets s ON s.group_id = c.group_id
           WHERE ${[...filterWhere, ...extra].join(" AND ")}`)
          .bind(...filterBinds, ...search.binds).first();
        page.total = row ? row.total : 0;
      }
      await kvPutJson(env, cacheKey, page, 86400);
    }
  }

  let cards = [];
  if (page.ids.length) {
    const { results } = await env.DB.prepare(
      `SELECT c.product_id, c.name, c.number, c.rarity, c.variant, c.image_url,
              s.name AS set_name, s.abbreviation AS set_code, s.symbol_url, ${marketSql("c")} AS market_usd
       FROM cards c JOIN sets s ON s.group_id = c.group_id
       WHERE c.product_id IN ${IN_JSON}`)
      .bind(inJson(page.ids)).all();
    const byId = new Map(results.map((c) => [c.product_id, c]));
    cards = page.ids.map((id) => byId.get(id)).filter(Boolean);
  }

  // Holdings for the requested portfolio only, and only if the user owns it;
  // otherwise every card reports qty 0 / no holdings.
  const rawPortfolioId = parseInt(params.get("portfolioId") || "", 10);
  let holdingsByProduct = new Map();
  if (Number.isInteger(rawPortfolioId) && cards.length) {
    const owned = await env.DB.prepare("SELECT id FROM portfolios WHERE id = ? AND user_id = ?")
      .bind(rawPortfolioId, user.id).first();
    if (owned) {
      const { results } = await env.DB.prepare(
        `SELECT product_id, condition, finish, qty FROM holdings
         WHERE portfolio_id = ? AND product_id IN ${IN_JSON}
         ORDER BY finish, CASE condition WHEN 'NM' THEN 0 WHEN 'LP' THEN 1
                  WHEN 'MP' THEN 2 WHEN 'HP' THEN 3 ELSE 4 END`)
        .bind(rawPortfolioId, inJson(cards.map((c) => c.product_id))).all();
      for (const h of results) {
        if (!holdingsByProduct.has(h.product_id)) holdingsByProduct.set(h.product_id, []);
        holdingsByProduct.get(h.product_id)
          .push({ condition: h.condition, finish: h.finish, qty: h.qty });
      }
    }
  }
  const finishesByProduct = await finishesForProducts(env, cards.map((c) => c.product_id));
  for (const card of cards) {
    card.holdings = holdingsByProduct.get(card.product_id) || [];
    card.finishes = finishesByProduct.get(card.product_id) || [];
    card.qty = card.holdings.reduce((sum, h) => sum + h.qty, 0);
    card.total_usd = holdingsValueUsd(
      card.market_usd, card.holdings, finishPriceMap(card.finishes));
  }
  return json({ cards, total: page.total });
}

// Scanner candidates: card/price lookup by product id, same card shape as
// catalogue search, returned in the requested (rank) order.
async function catalogueCardsByIds(env, url) {
  const ids = [...new Set((url.searchParams.get("ids") || "")
    .split(",").map((s) => parseInt(s, 10)).filter(Number.isInteger))].slice(0, 24);
  if (!ids.length) return json({ cards: [] });
  const { results } = await env.DB.prepare(
    `SELECT c.product_id, c.name, c.number, c.rarity, c.variant, c.image_url,
            s.name AS set_name, s.abbreviation AS set_code, s.symbol_url, ${marketSql("c")} AS market_usd
     FROM cards c JOIN sets s ON s.group_id = c.group_id
     WHERE c.kind = 'single' AND c.product_id IN ${IN_JSON}`)
    .bind(inJson(ids)).all();
  const byId = new Map(results.map((c) => [c.product_id, c]));
  const finishes = await finishesForProducts(env, ids);
  const cards = ids.map((id) => byId.get(id)).filter(Boolean);
  for (const card of cards) {
    card.holdings = [];
    card.finishes = finishes.get(card.product_id) || [];
    card.qty = 0;
    card.total_usd = 0;
  }
  return json({ cards });
}

// Phase 1 scanner index (SCANNER_PLAN.md): versioned binary fingerprint
// index + manifest in the SCAN_INDEX KV namespace, served auth-gated so
// the invite-only site stays private. Rebuilt by
// scripts/build-scan-index.py when the catalogue gains sets; the phone
// caches it in IndexedDB keyed by manifest version.
async function scanIndexManifest(env) {
  if (!env.SCAN_INDEX) return err(503, "scanner data not configured");
  const manifest = await env.SCAN_INDEX.get("manifest", "text");
  if (!manifest) return err(503, "scanner data not uploaded yet");
  return new Response(manifest, {
    headers: { "content-type": "application/json", "cache-control": "private, no-cache" },
  });
}
async function scanIndexFile(env) {
  if (!env.SCAN_INDEX) return err(503, "scanner data not configured");
  const buf = await env.SCAN_INDEX.get("index", "arrayBuffer");
  if (!buf) return err(503, "scanner data not uploaded yet");
  return new Response(buf, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(buf.byteLength),
      "cache-control": "private, max-age=86400",
    },
  });
}

// Phase 2 enhanced scanner (SCANNER_PHASE2.md): opt-in ~45-58 MB bundle
// (opencollect detector + embedder + our embedding index) in the same
// SCAN_INDEX KV namespace under embed-* keys. Manifest shape:
// {version,totalBytes,files:{detector:{url,bytes},embedder:{url,bytes},
// index:{url,bytes}}} with file urls /api/scan-embed/{detector,embedder,
// index}. Auth-gated by the router like scan-index; the phone caches the
// files keyed by manifest version, so files get a private day cache and
// the manifest itself is revalidated every time.
const SCAN_EMBED_KEYS = {
  detector: "embed-detector",
  embedder: "embed-embedder",
  index: "embed-index",
};
async function scanEmbedManifest(env) {
  // KV manifest overrides when present (future model bumps without a
  // deploy); otherwise the built-in manifest: models download direct
  // from opencollect's CDN (CORS *, immutable, sha-pinned paths), the
  // embedding index ships as a gzip+base64 static Pages asset. This
  // avoids ~90 chunked KV-upload approvals for 31 MB of binaries.
  if (env.SCAN_INDEX) {
    const manifest = await env.SCAN_INDEX.get("embed-manifest", "text");
    if (manifest) return new Response(manifest, {
      headers: { "content-type": "application/json", "cache-control": "private, no-cache" },
    });
  }
  return json({
    version: "v1-2026-12-19-c08fb533",
    totalBytes: 6485787 + 17555737 + 9019736,
    files: {
      detector: { url: "https://cdn.opencollect.app/models/detector-v9-card-backs/48acfe6660c9/detector.onnx", bytes: 6485787 },
      embedder: { url: "https://cdn.opencollect.app/models/embed_v1_best/5850b4b539b9/embedder_web.onnx", bytes: 17555737 },
      index: { url: "/scan-embed-index.b64.part00", bytes: 9019736, encoding: "gzip-base64",
        parts: [0, 1, 2, 3, 4, 5].map((i) => `/scan-embed-index.b64.part0${i}`) },
    },
  });
}
async function scanEmbedFile(env, name) {
  const key = SCAN_EMBED_KEYS[name];
  if (!key) return err(404, "not found");
  if (!env.SCAN_INDEX) return err(503, "enhanced scanner data not configured");
  const buf = await env.SCAN_INDEX.get(key, "arrayBuffer");
  if (!buf) return err(503, "enhanced scanner data not uploaded yet");
  return new Response(buf, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(buf.byteLength),
      "cache-control": "private, max-age=86400",
    },
  });
}

async function catalogueRarities(env) {
  // Rows-read budget: ingest stores the rarity list in sync_state
  // (1 row read). Fallbacks: KV cache per price day, then one DISTINCT
  // scan per day — never a 33k scan per Explore load.
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM sync_state WHERE key = 'rarities_json'").first();
    if (row) return json({ rarities: JSON.parse(row.value) });
  } catch { /* fall through */ }
  const date = await pricesUpdatedOn(env);
  const key = `cache:rarities:v1:${date || "unknown"}`;
  const cached = await kvGetJson(env, key);
  if (cached) return json({ rarities: cached });
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT rarity FROM cards
     WHERE kind = 'single' AND rarity IS NOT NULL AND rarity <> '' ORDER BY rarity`).all();
  const rarities = results.map((r) => r.rarity);
  await kvPutJson(env, key, rarities);
  return json({ rarities });
}

async function cardDetail(env, user, productId) {
  const card = await env.DB.prepare(
    `SELECT c.*, s.name AS set_name, ${marketSql("c")} AS market_usd,
            (SELECT pp.updated_on FROM prices pp WHERE pp.product_id = c.product_id
             ORDER BY CASE WHEN pp.sub_type = c.variant THEN 0
                           WHEN pp.sub_type = 'Normal' THEN 1 WHEN pp.sub_type = 'Holofoil' THEN 2
                           WHEN pp.sub_type = 'Reverse Holofoil' THEN 3 ELSE 4 END,
                      pp.sub_type LIMIT 1) AS price_updated_on
     FROM cards c JOIN sets s ON s.group_id = c.group_id
     WHERE c.product_id = ?`)
    .bind(productId).first();
  if (!card) return err(404, "card not found");
  // Compact history (day-number + cents) decoded to the API shape the
  // frontend graphs: [{day: 'YYYY-MM-DD', market_usd}]. <2 points renders
  // the "Collecting data" state client-side.
  const history = await env.DB.prepare(
    "SELECT day, cents FROM price_history WHERE product_id = ? ORDER BY day")
    .bind(productId).all();
  const graded = await env.DB.prepare(
    "SELECT grader, grade, price_usd, as_of, source_notes FROM graded_snapshot WHERE product_id = ? ORDER BY grader, grade")
    .bind(productId).all();
  const held = await env.DB.prepare(
    `SELECT h.portfolio_id, h.condition, h.finish, h.qty FROM holdings h
     JOIN portfolios p ON p.id = h.portfolio_id
     WHERE h.product_id = ? AND p.user_id = ?
     ORDER BY h.finish, CASE h.condition WHEN 'NM' THEN 0 WHEN 'LP' THEN 1
              WHEN 'MP' THEN 2 WHEN 'HP' THEN 3 ELSE 4 END`)
    .bind(productId, user.id).all();
  const finishes = (await finishesForProducts(env, [productId])).get(productId) || [];
  card.finishes = finishes;
  return json({
    card, finishes,
    history: history.results.map((h) => ({ day: isoDay(h.day), market_usd: centsToUsd(h.cents) })),
    graded: graded.results, holdings: held.results,
  });
}

async function portfolioCards(env, user, id) {
  const portfolio = await env.DB.prepare(
    `SELECT p.id, p.name, p.locked,
            COALESCE(SUM(h.qty),0) AS total_qty,
            COUNT(DISTINCT h.product_id) AS unique_cards,
            ROUND(COALESCE(SUM(${holdingValueSql()}),0),2) AS value_usd
     FROM portfolios p LEFT JOIN holdings h ON h.portfolio_id = p.id
     WHERE p.id = ? AND p.user_id = ? GROUP BY p.id`).bind(id, user.id).first();
  if (!portfolio) return err(404, "portfolio not found");
  const { results: cards } = await env.DB.prepare(
    `SELECT c.product_id, c.name, c.number, c.rarity, c.variant, c.image_url,
            s.name AS set_name, s.abbreviation AS set_code, s.symbol_url, ${marketSql("c")} AS market_usd,
            SUM(h.qty) AS qty,
            ROUND(SUM(${holdingValueSql()}),2) AS total_usd
     FROM holdings h JOIN cards c ON c.product_id = h.product_id
     JOIN sets s ON s.group_id = c.group_id
     WHERE h.portfolio_id = ?
     GROUP BY c.product_id ORDER BY total_usd DESC, c.name`).bind(id).all();
  const { results: holdingRows } = await env.DB.prepare(
    `SELECT product_id, condition, finish, qty FROM holdings WHERE portfolio_id = ?
     ORDER BY finish, CASE condition WHEN 'NM' THEN 0 WHEN 'LP' THEN 1
              WHEN 'MP' THEN 2 WHEN 'HP' THEN 3 ELSE 4 END`).bind(id).all();
  const byProduct = new Map();
  for (const h of holdingRows) {
    if (!byProduct.has(h.product_id)) byProduct.set(h.product_id, []);
    byProduct.get(h.product_id).push({ condition: h.condition, finish: h.finish, qty: h.qty });
  }
  const finishesByProduct = await finishesForProducts(env, cards.map((c) => c.product_id));
  for (const card of cards) {
    card.holdings = byProduct.get(card.product_id) || [];
    card.finishes = finishesByProduct.get(card.product_id) || [];
  }
  const { results: history } = await env.DB.prepare(
    "SELECT day, value_usd FROM portfolio_value_history WHERE portfolio_id = ? ORDER BY day")
    .bind(id).all();
  return json({ portfolio, cards, history });
}

// USD->CAD from Frankfurter (ECB reference rate), cached a day in sync_state.
// On fetch failure: stale cache if any, else the dated fallback — the source
// field always says which, so the UI never presents a fallback as live.
async function fxRate(env) {
  const row = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'fx_usd_cad'").first();
  const cached = parseFxCache(row ? row.value : null);
  if (isFxCacheFresh(cached)) {
    return json({ base: "USD", quote: "CAD", rate: cached.rate, asOf: cached.asOf, source: cached.source });
  }
  try {
    const res = await fetch("https://api.frankfurter.dev/v1/latest?base=USD&symbols=CAD");
    if (!res.ok) throw new Error(`Frankfurter ${res.status}`);
    const data = await res.json();
    const rate = data?.rates?.CAD;
    if (!Number.isFinite(rate) || rate <= 0 || !data.date) throw new Error("bad Frankfurter payload");
    const fresh = { rate, asOf: data.date, source: "Frankfurter / ECB", fetchedAt: new Date().toISOString() };
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value) VALUES ('fx_usd_cad', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`)
      .bind(JSON.stringify(fresh)).run();
    return json({ base: "USD", quote: "CAD", rate: fresh.rate, asOf: fresh.asOf, source: fresh.source });
  } catch {
    if (cached) {
      return json({ base: "USD", quote: "CAD", rate: cached.rate, asOf: cached.asOf, source: cached.source });
    }
    return json({ base: "USD", quote: "CAD", ...FX_FALLBACK });
  }
}

// Per-product change from real price_history only: latest priced day vs the
// previous priced day (1d), and vs the most recent priced day at least 7
// days before the latest (7d). Nulls when that history does not exist.
async function productPriceChanges(env, productIds) {
  const out = new Map();
  if (!productIds.length) return out;
  const idsJson = inJson(productIds);
  const { results } = await env.DB.prepare(
    `WITH ranked AS (
       SELECT product_id, day, cents / 100.0 AS market_usd,
              ROW_NUMBER() OVER (PARTITION BY product_id ORDER BY day DESC) AS rn
       FROM price_history
       WHERE product_id IN ${IN_JSON}
     )
     SELECT c.product_id, c.name, c.number, c.image_url, s.name AS set_name,
            latest.market_usd AS latest_usd, prev.market_usd AS prev_usd,
            (SELECT ph.cents / 100.0 FROM price_history ph
             WHERE ph.product_id = c.product_id
               AND ph.day <= latest.day - 7
             ORDER BY ph.day DESC LIMIT 1) AS usd_7d_ago
     FROM cards c JOIN sets s ON s.group_id = c.group_id
     JOIN ranked latest ON latest.product_id = c.product_id AND latest.rn = 1
     LEFT JOIN ranked prev ON prev.product_id = c.product_id AND prev.rn = 2
     WHERE c.product_id IN ${IN_JSON}`)
    .bind(idsJson, idsJson).all();
  for (const r of results) {
    out.set(r.product_id, {
      product_id: r.product_id, name: r.name, set_name: r.set_name,
      number: r.number, image_url: r.image_url, market_usd: r.latest_usd,
      change_1d_pct: pctChange(r.latest_usd, r.prev_usd),
      change_7d_pct: pctChange(r.latest_usd, r.usd_7d_ago),
    });
  }
  return out;
}

async function insight(env, user, url) {
  // No ids param = all the user's portfolios; ids present (even empty) =
  // exactly those, filtered to ones the user owns.
  let selectedIds = null;
  if (url.searchParams.has("ids")) {
    selectedIds = [...new Set((url.searchParams.get("ids") || "")
      .split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0))];
  }
  const empty = {
    portfolios: [], history: [], topHoldings: [], sets: [],
    movers: { increases: [], decreases: [] },
  };
  if (selectedIds && !selectedIds.length) return json(empty);
  const scopeSql = selectedIds ? `AND p.id IN ${IN_JSON}` : "";
  const scopeBinds = selectedIds ? [inJson(selectedIds)] : [];

  const { results: portfolios } = await env.DB.prepare(
    `SELECT p.id, p.name,
            COALESCE(SUM(h.qty),0) AS total_qty,
            COUNT(DISTINCT h.product_id) AS unique_cards,
            ROUND(COALESCE(SUM(${holdingValueSql()}),0),2) AS value_usd
     FROM portfolios p LEFT JOIN holdings h ON h.portfolio_id = p.id
     WHERE p.user_id = ? ${scopeSql}
     GROUP BY p.id ORDER BY p.sort_order, p.id`).bind(user.id, ...scopeBinds).all();
  if (!portfolios.length) return json(empty);
  const ids = portfolios.map((p) => p.id);
  const idsSql = IN_JSON;
  const idsJson = inJson(ids);

  // Top holding per portfolio (condition-adjusted total, one card).
  const { results: perCard } = await env.DB.prepare(
    `SELECT h.portfolio_id, c.product_id, c.name,
            ROUND(SUM(${holdingValueSql()}),2) AS total_usd
     FROM holdings h JOIN cards c ON c.product_id = h.product_id
     WHERE h.portfolio_id IN ${idsSql}
     GROUP BY h.portfolio_id, c.product_id ORDER BY total_usd DESC, c.name`)
    .bind(idsJson).all();
  const topByPortfolio = new Map();
  for (const r of perCard) {
    if (!topByPortfolio.has(r.portfolio_id)) {
      topByPortfolio.set(r.portfolio_id,
        { product_id: r.product_id, name: r.name, total_usd: r.total_usd });
    }
  }
  for (const p of portfolios) p.top_holding = topByPortfolio.get(p.id) || null;

  const { results: history } = await env.DB.prepare(
    `SELECT day, ROUND(SUM(value_usd),2) AS value_usd
     FROM portfolio_value_history WHERE portfolio_id IN ${idsSql}
     GROUP BY day ORDER BY day`).bind(idsJson).all();

  const { results: topHoldings } = await env.DB.prepare(
    `SELECT c.product_id, c.name, s.name AS set_name, c.number, c.image_url,
            ${marketSql("c")} AS market_usd, SUM(h.qty) AS qty,
            ROUND(SUM(${holdingValueSql()}),2) AS total_usd
     FROM holdings h JOIN cards c ON c.product_id = h.product_id
     JOIN sets s ON s.group_id = c.group_id
     WHERE h.portfolio_id IN ${idsSql}
     GROUP BY c.product_id ORDER BY total_usd DESC, c.name LIMIT 20`)
    .bind(idsJson).all();

  const { results: sets } = await env.DB.prepare(
    `SELECT s.name AS set_name, COUNT(DISTINCT h.product_id) AS unique_cards,
            SUM(h.qty) AS total_qty,
            ROUND(SUM(${holdingValueSql()}),2) AS value_usd
     FROM holdings h JOIN cards c ON c.product_id = h.product_id
     JOIN sets s ON s.group_id = c.group_id
     WHERE h.portfolio_id IN ${idsSql}
     GROUP BY s.group_id ORDER BY value_usd DESC, s.name LIMIT 20`)
    .bind(idsJson).all();

  // Movers + 7d change come only from price_history; with <2 priced days a
  // card has no 1d change and simply does not appear as a mover.
  const { results: heldIds } = await env.DB.prepare(
    `SELECT DISTINCT product_id FROM holdings WHERE portfolio_id IN ${idsSql}`)
    .bind(idsJson).all();
  const changes = await productPriceChanges(env, heldIds.map((r) => r.product_id));
  // Top holdings carry their holdings (aggregated over the selected
  // portfolios) with finish, plus available finishes, like portfolio cards.
  if (topHoldings.length) {
    const topIds = topHoldings.map((t) => t.product_id);
    const { results: topHoldingRows } = await env.DB.prepare(
      `SELECT product_id, condition, finish, SUM(qty) AS qty FROM holdings
       WHERE portfolio_id IN ${idsSql} AND product_id IN ${IN_JSON}
       GROUP BY product_id, condition, finish
       ORDER BY finish, CASE condition WHEN 'NM' THEN 0 WHEN 'LP' THEN 1
                WHEN 'MP' THEN 2 WHEN 'HP' THEN 3 ELSE 4 END`)
      .bind(idsJson, inJson(topIds)).all();
    const finishesByProduct = await finishesForProducts(env, topIds);
    for (const t of topHoldings) {
      t.holdings = topHoldingRows.filter((h) => h.product_id === t.product_id)
        .map((h) => ({ condition: h.condition, finish: h.finish, qty: h.qty }));
      t.finishes = finishesByProduct.get(t.product_id) || [];
    }
  }
  for (const t of topHoldings) {
    t.change_7d_pct = changes.get(t.product_id)?.change_7d_pct ?? null;
  }
  const moverRows = [...changes.values()].filter((r) => r.change_1d_pct != null);
  const movers = {
    increases: moverRows.filter((r) => r.change_1d_pct > 0)
      .sort((a, b) => b.change_1d_pct - a.change_1d_pct).slice(0, 10),
    decreases: moverRows.filter((r) => r.change_1d_pct < 0)
      .sort((a, b) => a.change_1d_pct - b.change_1d_pct).slice(0, 10),
  };
  return json({ portfolios, history, topHoldings, sets, movers });
}

// Market-wide aggregates. Rows-read budget (2026-12-18): the old handler
// scanned price_history three times per load (~250k rows at 2 days of
// history, growing daily) and helped blow the 5M/day free read limit.
// Now, in order: (1) KV cache keyed by prices_updated_on — one compute
// per price day max; (2) market_daily aggregates precomputed at ingest
// (one row/day, tens of rows read); (3) compute fallback, cached to KV.
// Until two priced days exist: collecting=true, no sample data.
async function market(env) {
  const date = await pricesUpdatedOn(env);
  const cacheKey = `cache:market:v1:${date || "unknown"}`;
  const cached = await kvGetJson(env, cacheKey);
  if (cached) return json(cached);

  let payload = null;
  try {
    const { results } = await env.DB.prepare(
      "SELECT day, step_ratio, payload FROM market_daily ORDER BY day").all();
    if (results.length && (!date || isoDay(results[results.length - 1].day) === date)) {
      const latest = JSON.parse(results[results.length - 1].payload);
      let value = 100;
      const history = results.map((r) => {
        value *= r.step_ratio || 1;
        return { day: isoDay(r.day), value: Math.round(value * 100) / 100 };
      });
      payload = { ...latest, days: results.length, history };
    }
  } catch { /* market_daily not applied yet (migration 004) */ }

  if (!payload) payload = await computeMarketPayload(env);
  await kvPutJson(env, cacheKey, payload);
  return json(payload);
}

// Expensive path, at most once per price day thanks to the KV cache
// above (concurrent first loads of a day may duplicate it — bounded,
// and ingest aggregates make it unreachable in steady state).
async function computeMarketPayload(env) {
  const { results: dayRows } = await env.DB.prepare(
    `SELECT DISTINCT ph.day FROM price_history ph
     JOIN cards c ON c.product_id = ph.product_id AND c.kind = 'single'
     ORDER BY ph.day`).all();
  const days = dayRows.length;
  if (days < 2) {
    return {
      collecting: true, days, breadth: null,
      movers: { increases: [], decreases: [] },
      sets: { hottest: [], coldest: [] }, history: [],
    };
  }
  const latestDay = dayRows[days - 1].day;
  const prevDay = dayRows[days - 2].day;
  const { results: matched } = await env.DB.prepare(
    `SELECT c.product_id, c.name, c.number, c.image_url,
            s.group_id, s.name AS set_name,
            cur.cents / 100.0 AS market_usd, prev.cents / 100.0 AS prev_usd
     FROM price_history cur
     JOIN price_history prev ON prev.product_id = cur.product_id AND prev.day = ?
     JOIN cards c ON c.product_id = cur.product_id AND c.kind = 'single'
     JOIN sets s ON s.group_id = c.group_id
     WHERE cur.day = ?`)
    .bind(prevDay, latestDay).all();
  const { breadth, movers, sets } = marketAggregates(matched);
  const { results: historyRows } = await env.DB.prepare(
    `SELECT ph.day, ph.product_id, ph.cents / 100.0 AS market_usd FROM price_history ph
     JOIN cards c ON c.product_id = ph.product_id AND c.kind = 'single'
     ORDER BY ph.day, ph.product_id`).all();
  for (const r of historyRows) r.day = isoDay(r.day);
  return {
    collecting: false, days, breadth, movers, sets,
    history: computeMarketIndex(historyRows), // index, 100 = first priced day
  };
}

// --- Import: preview (no writes) / confirm (transaction + undo record) / undo
// entries: [{ row, forced?: {status, reason} }] — forced marks rows that must
// not be matched at all (e.g. non-Pokemon Showcase rows skipped at launch).
// A Showcase row whose Collectr product_id is in the catalogue matches
// directly (Collectr product ids are TCGplayer product ids, the catalogue
// key); everything else goes through name/set/number matching.
async function buildImportPreview(env, entries) {
  // Lean catalogue load: rows carrying a Collectr product id (the whole
  // Showcase path) only need those products. Loading all ~29k singles +
  // ~46k price rows per preview blew the free Worker CPU budget and the
  // rows endpoint died as a non-JSON "Request failed". Full catalogue
  // only when some row must match by name/set/number (CSV door).
  const wantedIds = [...new Set(entries
    .filter(({ row, forced }) => !forced && !row.grade && !row.sealed && row.collectrProductId)
    .map(({ row }) => Number(row.collectrProductId)).filter(Number.isInteger))];
  const needsCatalogue = entries.some(({ row, forced }) =>
    !forced && !row.grade && !row.sealed && !row.collectrProductId);
  const catalogueSql = `SELECT c.product_id AS productId, c.name, s.name AS setName, c.number, c.variant
     FROM cards c JOIN sets s ON s.group_id = c.group_id WHERE c.kind = 'single'`;
  const { results: catalogue } = needsCatalogue || !wantedIds.length
    ? await env.DB.prepare(catalogueSql).all()
    : await env.DB.prepare(
      `${catalogueSql} AND c.product_id IN ${IN_JSON}`)
      .bind(inJson(wantedIds)).all();
  // Priced sub_types per product, so a row's Collectr Variance /
  // product_sub_type resolves to a holdings finish against the matched
  // base product (Reverse Holofoil copies match the base product; the
  // finish is not a separate catalogue product).
  const { results: priceRows } = needsCatalogue || !wantedIds.length
    ? await env.DB.prepare("SELECT product_id, sub_type FROM prices").all()
    : await env.DB.prepare(
      `SELECT product_id, sub_type FROM prices WHERE product_id IN ${IN_JSON}`)
      .bind(inJson(wantedIds)).all();
  const subTypesByProduct = new Map();
  for (const r of priceRows) {
    if (!subTypesByProduct.has(r.product_id)) subTypesByProduct.set(r.product_id, []);
    subTypesByProduct.get(r.product_id).push(r.sub_type);
  }
  for (const c of catalogue) c.subTypes = subTypesByProduct.get(c.productId) || [];
  const byProductId = new Map(catalogue.map((c) => [String(c.productId), c]));
  const preview = entries.map(({ row, forced }) => {
    if (forced) return { row, ...forced };
    if (!row.grade && !row.sealed && row.collectrProductId
        && byProductId.has(String(row.collectrProductId))) {
      const card = byProductId.get(String(row.collectrProductId));
      const { finish, warning } = resolveFinish(row.variant, card.subTypes, card.variant);
      return { row: { ...row, finish }, status: "matched", productId: card.productId, finish, warning };
    }
    const result = matchImportRow(row, catalogue);
    return { row: { ...row, finish: result.finish ?? "" }, ...result };
  });
  const counts = {};
  for (const p of preview) counts[p.status] = (counts[p.status] || 0) + 1;
  // Finish fallbacks (unknown/unpriced variant -> default finish) are
  // surfaced, never silent: per-row `warning` plus this aggregate list.
  const warnings = preview.filter((p) => p.warning)
    .map((p) => `${p.row.name || "Card"}: ${p.warning}`);
  return { counts, preview, warnings };
}

async function importPreview(req, env) {
  const body = await req.json().catch(() => ({}));
  let rows;
  if (body.source === "collectr_csv") rows = parseCsv(body.csv || "").map(normalizeImportRow);
  else if (body.source === "collectr_showcase") rows = (body.rows || []).map(normalizeImportRow);
  else return err(400, "source must be collectr_csv or collectr_showcase");
  return json(await buildImportPreview(env, rows.map((row) => ({ row }))));
}

// POST /api/import/showcase { url | username, portfolioIds? }
// Reads the public Showcase (see src/showcase.js), then returns the same
// { counts, preview } shape as /api/import/preview — which is what
// public/app.js renders — plus username/source/complete, the portfolio
// list with rows (for a future picker; pass portfolioIds to read only the
// picked ones), warnings, and skippedPortfolios. Non-Pokemon rows are in
// the preview as unsupported/skipped, never silently dropped. A partial
// read (Collectr blocked the JSON API and a portfolio exceeds the SSR
// first page) is a 502 showcase_incomplete with per-portfolio counts —
// no preview, so a truncated import can never be confirmed by accident.
function showcaseErrorResponse(e) {
  const status = e.code === "showcase_invalid_input" || e.code === "showcase_invalid_selection" ? 400
    : e.code === "showcase_not_found_or_private" ? 404
    : e.code === "showcase_rate_limited" ? 429 : 502;
  return json({
    error: `${e.message} You can still import with a Collectr PRO CSV.`,
    code: e.code, details: e.details, fallback: "collectr_csv",
  }, status);
}

async function showcasePreviewResponse(env, showcase, portfolios, source) {
  const entries = toImportRows(portfolios).map((r) => {
    const condition = normalizeCondition(r.condition);
    const row = {
      portfolio: r.portfolio, portfolioId: r.portfolioId,
      name: r.name, set: r.set, number: r.number, variant: r.variant,
      condition: condition || "NM",
      conditionUnknown: Boolean(r.condition && !condition),
      qty: r.qty, category: r.game || "", game: r.game,
      grade: r.graded || "", sealed: r.sealed,
      collectrProductId: r.collectrProductId,
    };
    const forced = r.game !== "Pokemon"
      ? { status: "unsupported", reason: `skipped at launch: ${r.game || "unknown game"} is not imported yet (Pokemon only)` }
      : null;
    return { row, forced };
  });
  const { counts, preview, warnings: finishWarnings } = await buildImportPreview(env, entries);
  const skippedPortfolios = portfolios
    .map((p) => ({
      id: p.id, name: p.name, game: p.game,
      skippedRows: p.rows.filter((r) => r.game !== "Pokemon").length,
      rowCount: p.rowCount, totalQty: p.totalQty,
    }))
    .filter((p) => p.skippedRows > 0);
  return json({
    username: showcase.username, profileId: showcase.profileId,
    source, complete: true,
    portfolios,
    ...(showcase.availablePortfolios ? { availablePortfolios: showcase.availablePortfolios } : {}),
    warnings: [...showcase.warnings, ...finishWarnings], skippedPortfolios, counts, preview,
  });
}

async function importShowcase(req, env) {
  const body = await req.json().catch(() => ({}));
  let showcase;
  try {
    showcase = await fetchShowcase(body.url || body.username || body.handle || "",
      { portfolioIds: body.portfolioIds || body.selectedPortfolioIds || null });
  } catch (e) {
    if (e instanceof ShowcaseError) return showcaseErrorResponse(e);
    throw e;
  }
  if (!showcase.complete) {
    const truncated = showcase.portfolios.filter((p) => p.truncated)
      .map((p) => `"${p.name}" (${p.totalQty}/${p.expectedQty ?? "?"} total)`);
    return json({
      error: `Collectr blocked the full Showcase read, and ${truncated.join(", ")} `
        + "could only be read partially (first 30 rows each) from the server, so nothing was imported yet. "
        + "Your browser can read them in full by search slices, or import with a Collectr PRO CSV.",
      code: "showcase_incomplete",
      username: showcase.username, profileId: showcase.profileId,
      source: showcase.source, complete: false,
      portfolios: showcase.portfolios.map(({ rows, ...rest }) => rest),
      warnings: showcase.warnings, fallback: "collectr_csv",
    }, 502);
  }
  return showcasePreviewResponse(env, showcase, showcase.portfolios, showcase.source);
}

// POST /api/import/showcase/rows { url | username, portfolioIds,
//   portfolios: [{ id, rows }] }
// Browser query-slice union fallback: the client sliced truncated
// portfolios directly from Collectr's public page (CORS *). Rows are
// never trusted blindly — the server re-reads the Showcase for
// authoritative names/totals and validateClientShowcaseRows requires
// each truncated portfolio's rows to sum exactly to Collectr's expected
// total. Portfolios the server reads completely use server rows.
async function importShowcaseRows(req, env) {
  const body = await req.json().catch(() => ({}));
  let showcase;
  try {
    showcase = await fetchShowcase(body.url || body.username || body.handle || "",
      { portfolioIds: body.portfolioIds || body.selectedPortfolioIds || null });
  } catch (e) {
    if (e instanceof ShowcaseError) return showcaseErrorResponse(e);
    throw e;
  }
  let portfolios;
  try {
    portfolios = validateClientShowcaseRows(showcase.portfolios, body.portfolios);
  } catch (e) {
    if (e instanceof ShowcaseError) {
      return json({
        error: `${e.message} Nothing was imported. You can still import with a Collectr PRO CSV.`,
        code: "showcase_incomplete",
        username: showcase.username, profileId: showcase.profileId,
        source: showcase.source, complete: false,
        portfolios: showcase.portfolios.map(({ rows, ...rest }) => rest),
        warnings: showcase.warnings, fallback: "collectr_csv",
      }, 502);
    }
    throw e;
  }
  return showcasePreviewResponse(env, showcase, portfolios, "ssr-slice");
}

async function importConfirm(req, env, user) {
  const { source, items, mode } = await req.json().catch(() => ({}));
  // items: [{portfolioName, productId, condition, finish?, qty}] already
  // matched/confirmed in UI; finish ''/omitted = default finish. A finish
  // that does not resolve against the product's priced sub_types (e.g. an
  // ambiguous row picked onto a candidate without that finish) falls back
  // to the default finish and is reported in `warnings`, never silently.
  if (!Array.isArray(items) || !items.length) return err(400, "items required");
  const finishesByProduct = await finishesForProducts(
    env, items.map((i) => i.productId).filter((id) => Number.isInteger(id)));
  const warnings = [];
  // Aggregate duplicate rows for the same holding first, so import_items
  // holds one before/after per holding and undo restores it exactly.
  const aggregated = new Map();
  for (const item of items) {
    const condition = CONDITIONS.includes(item.condition) ? item.condition : "NM";
    const finishes = finishesByProduct.get(item.productId) || [];
    const subTypes = finishes.map((f) => f.sub_type).filter(Boolean);
    const variant = finishes.find((f) => f.is_default)?.sub_type;
    const { finish, warning } = resolveFinish(
      item.finish ?? item.variant ?? "", subTypes, variant);
    if (warning) warnings.push(`Card #${item.productId}: ${warning}`);
    const key = [item.portfolioName, item.productId, condition, finish].join("\u0000");
    if (!aggregated.has(key)) {
      aggregated.set(key, { ...item, condition, finish, qty: 0 });
    }
    aggregated.get(key).qty += Math.max(0, parseInt(item.qty, 10) || 0);
  }
  const rows = [...aggregated.values()].filter((i) => i.qty > 0);
  if (!rows.length) return err(400, "items required");
  const imp = await env.DB.prepare(
    "INSERT INTO imports (user_id, source, summary) VALUES (?, ?, ?)")
    .bind(user.id, source || "collectr_csv", JSON.stringify({ items: rows.length, mode: mode || "add" })).run();
  const importId = imp.meta.last_row_id;
  // Batched writes: the old per-row select+batch loop issued ~3 D1
  // queries per card (~720 for a 240-card import), far over the free
  // plan's 50-queries-per-invocation limit — confirm died mid-import.
  // Now: one portfolio lookup, one holdings lookup, then chunked
  // DB.batch writes (a batch counts as one query).
  const names = [...new Set(rows.map((i) => i.portfolioName))];
  const { results: existingPortfolios } = await env.DB.prepare(
    `SELECT id, name FROM portfolios WHERE user_id = ? AND name IN ${IN_JSON}`)
    .bind(user.id, inJson(names)).all();
  const portfolioIds = {};
  for (const p of existingPortfolios) portfolioIds[p.name] = p.id;
  for (const name of names) {
    if (!portfolioIds[name]) {
      portfolioIds[name] = (await env.DB.prepare(
        `INSERT INTO portfolios (user_id, name, sort_order, locked)
         VALUES (?, ?, (SELECT COALESCE(MAX(sort_order),-1)+1 FROM portfolios WHERE user_id = ?), 0)`)
        .bind(user.id, name, user.id).run()).meta.last_row_id;
    }
  }
  const pids = names.map((n) => portfolioIds[n]);
  if (mode === "replace") {
    await env.DB.batch(pids.map((pid) => env.DB.prepare(
      "DELETE FROM holdings WHERE portfolio_id = ?").bind(pid)));
  }
  const { results: existingHoldings } = mode === "replace" ? { results: [] }
    : await env.DB.prepare(
      `SELECT portfolio_id, product_id, condition, finish, qty FROM holdings
       WHERE portfolio_id IN ${IN_JSON}`).bind(inJson(pids)).all();
  const beforeByKey = new Map(existingHoldings.map((h) => [
    [h.portfolio_id, h.product_id, h.condition, h.finish].join("\u0000"), h.qty]));
  const stmts = [];
  for (const item of rows) {
    const pid = portfolioIds[item.portfolioName];
    const condition = CONDITIONS.includes(item.condition) ? item.condition : "NM";
    const qtyBefore = beforeByKey.get(
      [pid, item.productId, condition, item.finish].join("\u0000")) || 0;
    const qtyAfter = qtyBefore + item.qty;
    stmts.push(env.DB.prepare(
      `INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(portfolio_id, product_id, condition, finish) DO UPDATE SET qty = excluded.qty`)
      .bind(pid, item.productId, condition, item.finish, qtyAfter));
    stmts.push(env.DB.prepare(
      "INSERT INTO import_items (import_id, portfolio_id, product_id, condition, finish, qty_before, qty_after) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(importId, pid, item.productId, condition, item.finish, qtyBefore, qtyAfter));
  }
  for (let i = 0; i < stmts.length; i += 200) {
    await env.DB.batch(stmts.slice(i, i + 200));
  }
  return json({ importId, portfolios: portfolioIds, warnings });
}

async function importUndo(env, user, importId) {
  const imp = await env.DB.prepare(
    "SELECT id, undone_at FROM imports WHERE id = ? AND user_id = ?").bind(importId, user.id).first();
  if (!imp) return err(404, "import not found");
  if (imp.undone_at) return err(409, "import already undone");
  const { results } = await env.DB.prepare(
    "SELECT * FROM import_items WHERE import_id = ?").bind(importId).all();
  const stmts = [];
  for (const it of results) {
    const finish = it.finish || ""; // pre-migration rows read as default finish
    if (it.qty_before > 0) stmts.push(env.DB.prepare(
      `INSERT INTO holdings (portfolio_id, product_id, condition, finish, qty) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(portfolio_id, product_id, condition, finish) DO UPDATE SET qty = excluded.qty`)
      .bind(it.portfolio_id, it.product_id, it.condition, finish, it.qty_before));
    else stmts.push(env.DB.prepare(
      "DELETE FROM holdings WHERE portfolio_id = ? AND product_id = ? AND condition = ? AND finish = ?")
      .bind(it.portfolio_id, it.product_id, it.condition, finish));
  }
  stmts.push(env.DB.prepare("UPDATE imports SET undone_at = datetime('now') WHERE id = ?").bind(importId));
  await env.DB.batch(stmts);
  return json({ ok: true });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/api/auth/google") return authStart(req, env);
      if (path === "/api/auth/callback") return authCallback(req, env);
      if (path === "/api/auth/app-exchange" && req.method === "POST") return authAppExchange(req, env);
      if (!path.startsWith("/api/")) return err(404, "not found"); // Pages serves the frontend
      const user = await currentUser(req, env);
      if (path === "/api/me") return user ? json({ user }) : err(401, "not signed in");
      if (!user) return err(401, "not signed in");
      if (path === "/api/auth/logout" && req.method === "POST") {
        const token = cookieValue(req, SESSION_COOKIE);
        if (token) await env.DB.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE id = ?")
          .bind(await sha256(token)).run();
        return json({ ok: true }, 200, { "set-cookie": `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0` });
      }
      if (path === "/api/prices-updated") {
        const row = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'prices_updated_on'").first();
        return json({ pricesUpdatedOn: row ? row.value : null });
      }
      if (path === "/api/portfolios" && req.method === "GET") return portfoliosList(env, user);
      if (path === "/api/portfolios" && req.method === "POST") return portfolioCreate(req, env, user);
      if (path === "/api/portfolios/reorder" && req.method === "POST") return portfoliosReorder(req, env, user);
      const pm = path.match(/^\/api\/portfolios\/(\d+)$/);
      if (pm && req.method === "PATCH") return portfolioPatch(req, env, user, +pm[1]);
      if (pm && req.method === "DELETE") return portfolioDelete(req, env, user, +pm[1]);
      const pcm = path.match(/^\/api\/portfolios\/(\d+)\/cards$/);
      if (pcm && req.method === "GET") return portfolioCards(env, user, +pcm[1]);
      if (path === "/api/holdings/adjust" && req.method === "POST") return holdingsAdjust(req, env, user);
      if (path === "/api/holdings/move" && req.method === "POST") return holdingsMove(req, env, user);
      if (path === "/api/catalogue/sets") return catalogueSets(env, user, url);
      if (path === "/api/catalogue/search") return catalogueSearch(env, user, url);
      if (path === "/api/catalogue/rarities" && req.method === "GET") return catalogueRarities(env);
      if (path === "/api/catalogue/cards" && req.method === "GET") return catalogueCardsByIds(env, url);
      if (path === "/api/scan-index/manifest" && req.method === "GET") return scanIndexManifest(env);
      if (path === "/api/scan-index/index" && req.method === "GET") return scanIndexFile(env);
      if (path === "/api/scan-embed/manifest" && req.method === "GET") return scanEmbedManifest(env);
      const sem = path.match(/^\/api\/scan-embed\/(detector|embedder|index)$/);
      if (sem && req.method === "GET") return scanEmbedFile(env, sem[1]);
      if (path === "/api/fx" && req.method === "GET") return fxRate(env);
      if (path === "/api/insight" && req.method === "GET") return insight(env, user, url);
      if (path === "/api/market" && req.method === "GET") return market(env);
      const cm = path.match(/^\/api\/cards\/(\d+)$/);
      if (cm) return cardDetail(env, user, +cm[1]);
      if (path === "/api/import/showcase" && req.method === "POST") return importShowcase(req, env);
      if (path === "/api/import/showcase/rows" && req.method === "POST") return importShowcaseRows(req, env);
      if (path === "/api/import/preview" && req.method === "POST") return importPreview(req, env);
      if (path === "/api/import/confirm" && req.method === "POST") return importConfirm(req, env, user);
      const im = path.match(/^\/api\/import\/(\d+)\/undo$/);
      if (im && req.method === "POST") return importUndo(env, user, +im[1]);
      return err(404, "not found");
    } catch (e) {
      return err(500, `internal error: ${e.message}`);
    }
  },
  // Cron handler lives in src/cron.js (standalone cron Worker entry).
  scheduled: cronScheduled,
};
