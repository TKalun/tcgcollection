// Kalun TCG cron Worker: portfolio value snapshots + stale-sync flag.
// Standalone entry (wrangler.cron.toml main) so the cron deploy ships
// only this file, not the whole API. src/worker.js imports the shared
// valuation SQL + handler from here; Pages bundle inlines it.
// Condition estimate factors (Thomas, 2026-12-14); NULL market counts 0.
export const factorSql = (alias = "h") =>
  `(CASE ${alias}.condition WHEN 'LP' THEN 0.85 WHEN 'MP' THEN 0.75
         WHEN 'HP' THEN 0.60 WHEN 'DMG' THEN 0.40 ELSE 1 END)`;
// A holding is valued at its own finish's price row: finish='' is the
// default finish (marketSql ordering), a named finish matches its exact
// prices.sub_type. If a named finish's price row ever disappears, the
// ordering falls back to the default-finish price rather than valuing the
// copy at 0. Card-level market_usd stays the default-finish price.
export const holdingPriceSql = (alias = "h") =>
  `(SELECT pp.market_usd FROM prices pp WHERE pp.product_id = ${alias}.product_id
    ORDER BY CASE WHEN ${alias}.finish <> '' AND pp.sub_type = ${alias}.finish THEN 0
                  WHEN pp.sub_type = (SELECT variant FROM cards WHERE product_id = pp.product_id)
                  THEN 1
                  WHEN pp.sub_type = 'Normal' THEN 2 WHEN pp.sub_type = 'Holofoil' THEN 3
                  WHEN pp.sub_type = 'Reverse Holofoil' THEN 4 ELSE 5 END,
             pp.sub_type LIMIT 1)`;
export const holdingValueSql = (holdingsAlias = "h") =>
  `(COALESCE(${holdingPriceSql(holdingsAlias)}, 0) * ${factorSql(holdingsAlias)} * ${holdingsAlias}.qty)`;

// Cron Worker (wrangler.cron.toml, separate deploy — Pages Functions
// has no cron): portfolio value snapshots + stale-sync flag ONLY.
// The heavy daily price sync runs in GitHub Actions
// (.github/workflows/daily-sync.yml); Workers Free 10 ms CPU cannot
// fetch/parse TCGCSV's 222 group files. Runs 03:00 UTC (20:00 BC),
// after both the 23:30 UTC Actions sync and the interim ~19:25 BC
// staging sync. Snapshot day = sync_state prices_updated_on (the
// date of the prices actually in the DB), never the UTC run date —
// at 03:00 UTC the UTC date is already tomorrow in BC terms.
// Idempotent: same-day rerun overwrites the day's snapshot rows.
export async function cronScheduled(event, env, ctx) {
  ctx.waitUntil((async () => {
    const runDay = new Date(event?.scheduledTime || Date.now())
      .toISOString().slice(0, 10);
    // Expected fresh-prices date: BC date at 20:00 BC run time =
    // UTC run date minus one day (both sync routes label that date).
    const expected = new Date(Date.parse(runDay) - 86400000)
      .toISOString().slice(0, 10);
    const pricesOn = await env.DB.prepare(
      "SELECT value FROM sync_state WHERE key = 'prices_updated_on'").first();
    const day = /^\d{4}-\d{2}-\d{2}$/.test(pricesOn?.value || "")
      ? pricesOn.value : null;
    if (day) {
      // One INSERT..SELECT for every portfolio (condition-adjusted,
      // finish-priced — same valuation as portfoliosList).
      await env.DB.prepare(
        `INSERT INTO portfolio_value_history (portfolio_id, day, value_usd)
         SELECT p.id, ?, ROUND(COALESCE(SUM(${holdingValueSql()}),0),2)
         FROM portfolios p LEFT JOIN holdings h ON h.portfolio_id = p.id
         GROUP BY p.id
         ON CONFLICT(portfolio_id, day) DO UPDATE SET value_usd = excluded.value_usd`)
        .bind(day).run();
    }
    // Stale = freshest prices predate the expected date: a missed
    // sync is visible in-app instead of failing silently.
    const stale = !day || day < expected ? "1" : "0";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO sync_state (key, value, updated_at) VALUES ('last_cron_at', datetime('now'), datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"),
      env.DB.prepare(
        "INSERT INTO sync_state (key, value, updated_at) VALUES ('sync_stale', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(stale),
    ]);
  })());
}

export default { scheduled: cronScheduled };
