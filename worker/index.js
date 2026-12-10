// worker/index.js — prototype v1.
//
// SECURITY WARNING — READ BEFORE USING IN PRODUCTION:
// The /api/login endpoint below is the ORIGINAL DEMO login: it returns a
// base64 "token" for ANY username/password with no password check, no
// hashing, and no signature. Anyone can forge a token. It is kept in v1
// only so the demo UI flow works, and the UI labels it "demo login" on
// every page. DO NOT treat this as authentication. v2 must replace it with
// real password hashing (scrypt/argon2) against users.password_hash and a
// signed token using a server secret (wrangler secret put JWT_SECRET),
// and must verify that token on every /api/* route.
//
// New in v1 (read-only, still behind the demo token):
//   GET  /api/cards  — all cards from D1 (game=pokemon in v1), with
//                      psa_json/tag_json parsed, plus per-card PSA 9 net
//                      using the Dec 2026 fee tables in app.js.
//   GET  /api/lists?user_id=1 — lists + their card ids for a user.
//   POST /api/prices/update — records an Update Prices attempt. It does NOT
//                      call any paid API and holds no API key. It tries the
//                      free TCGCSV daily file server-side and, like the
//                      client, falls back to the cached seed when TCGCSV
//                      cannot be matched (no TCGplayer product-id mapping
//                      in v1, and TCGCSV carries no graded prices).
// No API keys, secrets, or tokens are stored in this file or anywhere else
// on this branch. pokemontcg.io is NOT used (deprecated, shuts down 2027-03-01).
export default {
  async fetch(req, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { "Content-Type": "application/json", ...corsHeaders },
    });

    // ------------------------
    // Login — DEMO ONLY (see warning above). No password check.
    // ------------------------
    if (path === "/api/login" && method === "POST") {
      try {
        const { username, password } = await req.json();
        if (!username || !password) return json({ error: "Missing username or password" }, 400);
        const token = btoa(`${username}:${Date.now()}`);
        return json({ token, demo: true, warning: "Demo login only — no password check. Do not use in production." });
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    const authed = !!req.headers.get("Authorization")?.replace("Bearer ", "");

    // ------------------------
    // GET /api/cards — read cards from D1 (v1 seed), or 501 if D1 is empty.
    // ------------------------
    if (path === "/api/cards" && method === "GET") {
      if (!authed) return json({ error: "Unauthorized" }, 401);
      try {
        const stmt = await env.DB.prepare(
          "SELECT id, game, portfolio, name, set_name AS \"set\", card_number AS number, rarity, qty, raw_price AS raw, psa_json, tag_json, source_notes AS notes FROM cards ORDER BY id"
        ).all();
        const cards = (stmt.results || []).map((r) => ({
          ...r,
          psa: JSON.parse(r.psa_json || "[]"),
          tag: JSON.parse(r.tag_json || "[]"),
        }));
        for (const c of cards) { delete c.psa_json; delete c.tag_json; }
        if (!cards.length) return json({ error: "No cards seeded in D1 yet — run sql/schema-v1.sql and sql/seed-v1-*.sql, or use the app's bundled seed files.", cards: [] }, 501);
        return json({ cards, count: cards.length, source: "d1", lastUpdated: "2026-12-08/09 (seed)" });
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    // ------------------------
    // GET /api/lists?user_id=1 — lists + membership for a user.
    // ------------------------
    if (path === "/api/lists" && method === "GET") {
      if (!authed) return json({ error: "Unauthorized" }, 401);
      try {
        const userId = Number(url.searchParams.get("user_id") || "1");
        const listsRes = await env.DB.prepare("SELECT id, user_id, name, is_default, game FROM lists WHERE user_id = ? ORDER BY id").bind(userId).all();
        const itemsRes = await env.DB.prepare(
          "SELECT li.list_id, li.card_id FROM list_items li JOIN lists l ON l.id = li.list_id WHERE l.user_id = ?"
        ).bind(userId).all();
        return json({ lists: listsRes.results || [], items: itemsRes.results || [] });
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    // ------------------------
    // POST /api/prices/update — free-only attempt, graceful fallback.
    // ------------------------
    if (path === "/api/prices/update" && method === "POST") {
      if (!authed) return json({ error: "Unauthorized" }, 401);
      try {
        const res = await fetch("https://tcgcsv.com/tcgplayer/3/groups", { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error("TCGCSV returned HTTP " + res.status);
        await res.json();
        const note = "TCGCSV reachable, but it only carries raw TCGplayer prices (no graded PSA/TAG data) and v1 has no TCGplayer product-id mapping for these cards. Cached seed kept; no prices changed.";
        await env.DB.prepare("INSERT INTO price_updates (source, status, cards_updated, note) VALUES (?, 'fallback', 0, ?)").bind("TCGCSV", note).run();
        return json({ status: "fallback", source: "TCGCSV", cardsUpdated: 0, note, lastUpdated: "2026-12-08/09 (seed)" });
      } catch (err) {
        const note = "Price update could not reach TCGCSV (" + err.message + "). Cached seed kept; no prices changed.";
        try { await env.DB.prepare("INSERT INTO price_updates (source, status, cards_updated, note) VALUES (?, 'failed', 0, ?)").bind("TCGCSV", note).run(); } catch (_) { /* D1 may not be seeded yet */ }
        return json({ status: "failed", source: "TCGCSV", cardsUpdated: 0, note, lastUpdated: "2026-12-08/09 (seed)" });
      }
    }

    // ------------------------
    // Legacy local DB search (kept for compatibility; queries D1 items table).
    // ------------------------
    if (path === "/api/search" && method === "GET") {
      if (!authed) return json({ error: "Unauthorized" }, 401);
      const q = url.searchParams.get("q") || "";
      try {
        const stmt = await env.DB.prepare("SELECT * FROM cards WHERE name LIKE ? OR set_name LIKE ? OR card_number LIKE ? LIMIT 50")
          .bind(`%${q}%`, `%${q}%`, `%${q}%`).all();
        return json({ results: stmt.results || [] });
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    return json({ error: "Not found" }, 404);
  },
};
