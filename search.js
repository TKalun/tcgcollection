// search.js — REMOVED in prototype-v1.
// The old file called the deprecated pokemontcg.io API and contained a
// hardcoded API key in the client bundle. Both are gone: the key was removed
// and is not committed anywhere on this branch, and pokemontcg.io is not
// used (it is deprecated and shuts down 2027-03-01).
// The search-only page is replaced by app.html / app.js. This file is kept
// only so old links do not 404 with a stale script; it redirects to the app.
"use strict";
window.location.href = "app.html";
