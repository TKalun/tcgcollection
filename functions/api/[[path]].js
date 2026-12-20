// Pages Functions adapter: serves /api/* on the pages.dev origin by
// delegating to the same handler as the standalone Worker (src/worker.js).
// Worker routes cannot attach to a *.pages.dev subdomain (not our zone),
// so Pages Functions is how the API shares the site's origin — which also
// keeps the session cookie and Google OAuth callback same-origin.
// Bindings (DB), vars (APP_ORIGIN, ALLOWED_EMAILS) and secrets
// (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET) are configured on the Pages
// project; see README deploy runbook. Cron lives in wrangler.cron.toml.
import worker from "../../src/worker.js";

export async function onRequest(context) {
  return worker.fetch(context.request, context.env, context);
}
