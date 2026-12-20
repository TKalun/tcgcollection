'use strict';
/* Kalun TCG Collection — live frontend. Plain JS, no build step.
   All portfolio data lives server-side behind /api/*; the only
   localStorage use is theme + currency preference only — scanner
   models/index live in the scanners' own on-device caches. */

const $ = (id) => document.getElementById(id);
const CONDITIONS = ['NM', 'LP', 'MP', 'HP', 'DMG'];
const CONDITION_FACTOR = { NM: 1, LP: 0.85, MP: 0.75, HP: 0.6, DMG: 0.4 };
const CONDITION_NAME = { NM: 'Near Mint', LP: 'Lightly Played', MP: 'Moderately Played', HP: 'Heavily Played', DMG: 'Damaged' };
const PSA_FEES = [[500, 39.99], [1000, 59.99], [1500, 79.99], [2500, 199], [5000, 349], [10000, 599]];
const TAG_FEES = [[250, 29.95], [500, 39.95], [1000, 59.95], [1500, 79.95], [2500, 149.95], [5000, 299.95]];
const RANGES = [['3D', 3], ['1W', 7], ['2W', 14], ['30D', 30], ['90D', 90], ['1Y', 365]];
const FALLBACK_FX = { rate: 1.4307, asOf: 'Dec 10, 2026', source: 'Frankfurter / ECB', fallback: true };

const state = {
  user: null,
  portfolios: [],
  currentId: null,
  cards: [],            // current portfolio cards
  history: [],          // current portfolio history
  selected: new Set(),  // selected product_ids on Portfolios page
  sortKey: 'name', sortDir: 1,
  fx: { ...FALLBACK_FX },
  currency: 'USD',
  catalogue: { mode: 'gallery', sets: [], setsLoadedFor: undefined, rarities: [], cards: [], total: 0, offset: 0, groupId: null, setInfo: null, loading: false, loadingMore: false, loadError: false, generation: 0, loaded: false, observer: null, sentinelVisible: false },
  insightIds: new Set(), insightTouched: false, insightStat: 'value', insightData: null, insightLoading: false,
  marketData: null, marketLoading: false,
  scan: [], scanSeq: 0, scanOpenId: null, scanResults: [],
  scanIndex: { status: 'unknown', index: null, manifest: null, error: null },
  scanIndexPromise: null, // single-flight auto-download; null when idle
  // Enhanced scanner (Phase 2, auto-download): idle = not started yet,
  // downloading (background, any page), downloaded (on device; heavy
  // start deferred until Scan opens), preparing (starting, Scan page),
  // ready (ScanEmbed.isReady()), paused (browser data saver on),
  // error (hash fallback; retried next Scan open).
  scanEmbed: { status: 'idle', manifest: null, error: null, got: 0, total: 0, downloaded: false },
  scanEmbedPromise: null, // single-flight download/start; null when idle
  scanEmbedActivateWanted: false, // Scan opened while downloading
  detail: null,         // {data, portfolioId}
  detailSeq: 0,         // invalidates stale detail fetches on close/reopen
  qtySheet: null,       // {portfolioId, productId, card, source}
  graphRange: {},       // key -> days
  editOrder: false,
  renameId: null, renameLocked: false,
  deleteId: null,
  import: { view: 'home', csvText: '', fileName: '', preview: null, source: 'collectr_csv', importId: null,
    showcaseUrl: '', showcase: null, showcaseSelected: new Set(), showcaseIncomplete: null, showcaseError: null },
  cameraStream: null,
  cameraTrack: null, cameraTorchOn: false, sharpnessTimer: null, cameraCapturing: false,
  cameraStarting: false, // a getUserMedia call is in flight (single-flight)
  cameraStartToken: null, // invalidated on stop/leave so a late stream is dropped
  cameraAutoOff: false, // Cancel/denied this Scan visit: no auto-reopen until re-entry
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

/* Multi-token search mirror of src/lib.js cardSearchSql: every token must
   match somewhere in fields, order-independent ('dragonite promo' =
   'promo dragonite'). Quoted text is a phrase; v/ex/gx match whole-word. */
const SEARCH_ALIASES = { promos: ['promo'], holo: ['holofoil'], holographic: ['holofoil'],
  foil: ['holofoil'], rh: ['reverse', 'holofoil'], first: ['1st'],
  sv: ['scarlet', 'violet'], swsh: ['sword', 'shield'], sm: ['sun', 'moon'] };
const SEARCH_WORD_TOKENS = new Set(['v', 'ex', 'gx', 'vmax', 'vstar', 'vunion']);
function parseSearchTokens(q) {
  const raw = String(q ?? '').trim().toLowerCase();
  if (!raw) return [];
  const tokens = [], re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) && tokens.length < 8) {
    const phrase = m[1] ?? m[2];
    if (phrase != null) {
      const p = phrase.trim().replace(/\s+/g, ' ');
      if (p) tokens.push({ text: p, phrase: true });
      continue;
    }
    for (const piece of m[3].split(/[^a-z0-9]+/).filter(Boolean)) {
      if (tokens.length >= 8) break;
      for (const a of (SEARCH_ALIASES[piece] || [piece])) {
        if (tokens.length < 8) tokens.push({ text: a, phrase: false });
      }
    }
  }
  return tokens;
}
function searchTokensMatch(q, fields) {
  const tokens = parseSearchTokens(q);
  if (!tokens.length) return true;
  const hay = fields.filter(Boolean).join(' ').toLowerCase();
  const padded = ` ${hay} `;
  return tokens.every((t) => (!t.phrase && SEARCH_WORD_TOKENS.has(t.text))
    ? padded.includes(` ${t.text} `) || padded.includes(` ${t.text}-`)
      || (t.text === 'vunion' && hay.includes('v-union'))
    : hay.includes(t.text));
}
function cardSearchFields(c) {
  return [c.name, c.set_name, c.number, c.rarity, c.variant,
    ...(c.finishes || []).map((f) => f.sub_type || f.finish)];
}

/* ---------- money ---------- */
function convert(usd) { return state.currency === 'CAD' ? usd * state.fx.rate : usd; }
function moneyText(usd) {
  if (usd == null || !Number.isFinite(Number(usd))) return 'N/A';
  const v = convert(Number(usd));
  const sign = v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${state.currency}`;
}
function money(usd) {
  if (usd == null || !Number.isFinite(Number(usd))) return '<span class="na-text">N/A</span>';
  const v = convert(Number(usd));
  const sign = v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} <span class="cur-code">${state.currency}</span>`;
}
function pctText(v) {
  if (v == null || !Number.isFinite(Number(v))) return 'N/A';
  const n = Number(v);
  return `${n > 0 ? '▲' : n < 0 ? '▼' : ''} ${Math.abs(n).toFixed(1)}%`.trim();
}
function pctClass(v) { const n = Number(v); return !Number.isFinite(n) || n === 0 ? 'flat' : n > 0 ? 'pos' : 'neg'; }

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401) { showAuthGate(); throw new Error((data && (data.error || data.message)) || 'Not signed in'); }
  if (!res.ok) {
    // Keep the typed error body (code/portfolios/fallback) for callers
    // that can do more than show the message — e.g. the Showcase picker.
    const e = new Error((data && (data.error || data.message)) || `Request failed (${res.status})`);
    e.status = res.status;
    e.code = (data && data.code) || null;
    e.data = data || null;
    throw e;
  }
  return data || {};
}
const apiGet = (p) => api(p);
const apiPost = (p, body) => api(p, { method: 'POST', body: body || {} });

function showAuthGate(msg) {
  $('authGate').hidden = false;
  $('appRoot').hidden = true;
  document.body.classList.remove('authed');
  if (msg) $('authStatus').textContent = msg;
}
function showApp() {
  $('authGate').hidden = true;
  $('appRoot').hidden = false;
  document.body.classList.add('authed');
}

/* ---------- holdings helpers ---------- */
/* Finish: holdings rows carry finish ('' = default finish, otherwise an
   exact prices sub_type like 'Reverse Holofoil'); card.finishes lists the
   available finishes with per-finish Market prices. Tile +/- act on the
   default finish only (+ adds NM default, - removes worst-condition-first
   within default); the qty sheet's finish selector edits other finishes. */
function holdingsMap(card, finish) {
  const m = Object.fromEntries(CONDITIONS.map((c) => [c, 0]));
  for (const h of card.holdings || []) {
    if (finish !== undefined && (h.finish || '') !== finish) continue;
    if (m[h.condition] != null) m[h.condition] += Number(h.qty) || 0;
  }
  return m;
}
function qtyOf(card) {
  if (card.holdings) return card.holdings.reduce((a, h) => a + (Number(h.qty) || 0), 0);
  return Number(card.qty) || 0;
}
function finishPrice(card, finish) {
  if (finish) {
    const hit = (card.finishes || []).find((f) => f.finish === finish);
    if (hit && hit.market_usd != null) return num(hit.market_usd);
  }
  return num(card.market_usd);
}
function finishLabel(card, finish) {
  if (finish) return finish;
  const def = (card.finishes || []).find((f) => f.is_default);
  return (def && def.sub_type) || card.variant || 'Default';
}
function setHoldings(card, map, finish = '') {
  const others = (card.holdings || []).filter((h) => (h.finish || '') !== finish);
  card.holdings = [...others,
    ...CONDITIONS.filter((c) => map[c] > 0).map((c) => ({ condition: c, finish, qty: map[c] }))];
  card.qty = qtyOf(card);
  card.total_usd = totalUsd(card);
}
function totalUsd(card) {
  let total = 0, priced = false;
  for (const h of card.holdings || []) {
    const m = finishPrice(card, h.finish || '');
    if (m == null) continue;
    priced = true;
    total += m * (CONDITION_FACTOR[h.condition] ?? 1) * (Number(h.qty) || 0);
  }
  if (!priced) return qtyOf(card) > 0 || num(card.market_usd) == null ? null : 0;
  return total;
}
function planAdjustLocal(map, delta) {
  const next = { ...map };
  if (delta > 0) next.NM += delta;
  else {
    let remove = -delta;
    for (const c of [...CONDITIONS].reverse()) {
      const take = Math.min(next[c], remove);
      next[c] -= take; remove -= take;
      if (!remove) break;
    }
    if (remove) throw new Error('Cannot remove more copies than held');
  }
  return next;
}
function conditionChip(card) {
  const map = holdingsMap(card);
  const present = CONDITIONS.filter((c) => map[c] > 0);
  if (!present.length || (present.length === 1 && present[0] === 'NM')) return '';
  const label = present.map((c) => `${c} ×${map[c]}`).join(' · ');
  return `<span class="condition-chip-slot"><span class="badge condition-chip" title="Copies by condition">${esc(label)}</span></span>`;
}
function finishChip(card) {
  const byFinish = new Map();
  for (const h of card.holdings || []) {
    if (!h.finish) continue;
    byFinish.set(h.finish, (byFinish.get(h.finish) || 0) + (Number(h.qty) || 0));
  }
  if (!byFinish.size) return '';
  const label = [...byFinish].map(([f, q]) => `${f} ×${q}`).join(' · ');
  return `<span class="condition-chip-slot"><span class="badge finish-chip" title="Copies by finish">${esc(label)}</span></span>`;
}
function setSymbol(url) {
  return url ? `<span class="set-symbol" aria-hidden="true"><img src="${esc(url)}" alt="" loading="lazy" onerror="this.parentNode.remove()"></span>` : '';
}
/* Generated fallback logo tile for sets with no official logo artwork
   (38/222 at audit 2026-12-19: Trainer Kits, promos, Deck Exclusives…).
   Site-styled black/yellow Blinker name tile — deliberately not fake
   official artwork. Deterministic: same set name, same tile. Also
   revealed if a real logo image fails to load. */
function setLogoTile(s, cls) {
  const fallback = `<span class="set-logo-fallback" aria-hidden="true">${setSymbol(s.symbol_url)}<strong>${esc(s.name)}</strong></span>`;
  return `<span class="${cls}${s.logo_url ? '' : ' logo-fallback'}">${s.logo_url
    ? `<img src="${esc(s.logo_url)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('logo-fallback');this.remove()">`
    : ''}${fallback}</span>`;
}
function thumbImg(card, cls, eager) {
  const alt = esc(card.name || 'Card');
  // Cards with no image anywhere (751 singles at 2026-12-19 audit,
  // mostly World Championship Decks / League & Championship promos
  // with TCGplayer imageCount 0) get a card-shaped placeholder tile
  // naming the card, not a collapsed broken img with alt text.
  const sub = [card.set_name, card.number ? `#${card.number}` : '']
    .filter(Boolean).join(' · ');
  const placeholder = `<span class="${cls || 'thumb-img'} img-failed" role="img" aria-label="${alt} (no image)"><strong>${alt}</strong>${sub ? `<small>${esc(sub)}</small>` : ''}<em>No image</em></span>`;
  if (!card.image_url) return placeholder;
  // Detail image: eager + async decode so it paints with the sheet
  // instead of popping in after the slide (same URL as the tile, so
  // it is normally already cached). alt is empty (the card name is
  // always adjacent) so a broken URL never flashes alt text; onerror
  // swaps in the same placeholder tile.
  const load = eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"';
  return `<img class="${cls || 'thumb-img'}" src="${esc(card.image_url)}" alt="" ${load} decoding="async" data-ph="${esc(placeholder)}" onerror="this.outerHTML=this.dataset.ph">`;
}
function currentPortfolio() { return state.portfolios.find((p) => p.id === state.currentId) || null; }

/* ---------- graphs ---------- */
function filterRange(points, days) {
  if (!points.length) return points;
  const last = new Date(points[points.length - 1].day + 'T00:00:00Z').getTime();
  const cutoff = last - (days - 1) * 86400000;
  return points.filter((p) => new Date(p.day + 'T00:00:00Z').getTime() >= cutoff);
}
function rangeButtons(key) {
  const active = state.graphRange[key] || 30;
  return `<div class="range-toggle" role="group" aria-label="Graph range">${RANGES.map(([label, days]) =>
    `<button type="button" data-action="graph-range" data-graph="${esc(key)}" data-days="${days}" aria-pressed="${days === active}">${label}</button>`).join('')}</div>`;
}
function chartSvg(points, valueKey) {
  const vals = points.map((p) => Number(p[valueKey]));
  let min = Math.min(...vals), max = Math.max(...vals);
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.08; min -= pad; max += pad;
  const W = 720, H = 240, L = 78, R = 12, T = 12, B = 30;
  const x = (i) => L + (points.length === 1 ? 0 : (i / (points.length - 1)) * (W - L - R));
  const y = (v) => T + (1 - (v - min) / (max - min)) * (H - T - B);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(Number(p[valueKey])).toFixed(1)}`).join(' ');
  const area = `${line} L${x(points.length - 1).toFixed(1)},${H - B} L${x(0).toFixed(1)},${H - B} Z`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = min + f * (max - min);
    return `<text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" font-size="12" fill="var(--faint)">${esc(moneyText(v))}</text>` +
      `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)" stroke-width="1"/>`;
  }).join('');
  return `<svg class="graph-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Value graph from ${esc(points[0].day)} to ${esc(points[points.length - 1].day)}">
    ${ticks}<path d="${area}" fill="var(--green)" opacity="0.14"/>
    <path d="${line}" fill="none" stroke="var(--green)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${x(points.length - 1)}" cy="${y(vals[vals.length - 1])}" r="4" fill="var(--green)"/>
    <text x="${L}" y="${H - 8}" font-size="12" fill="var(--faint)">${esc(points[0].day)}</text>
    <text x="${W - R}" y="${H - 8}" text-anchor="end" font-size="12" fill="var(--faint)">${esc(points[points.length - 1].day)}</text></svg>`;
}
function graphBlock(key, history, valueKey, collectingMsg) {
  const points = (history || [])
    .map((p) => p && { day: p.day, [valueKey]: p[valueKey] ?? p.value_usd ?? p.market_usd ?? p.value ?? p.level ?? p.index_value })
    .filter((p) => p && p.day && Number.isFinite(Number(p[valueKey])));
  if (points.length < 2) {
    return `<div class="collecting-state"><strong>Collecting data</strong>${esc(collectingMsg || 'History starts at go-live and builds one point per day — check back once a few days of prices have landed.')}</div>`;
  }
  const days = state.graphRange[key] || 30;
  const ranged = filterRange(points, days);
  const body = ranged.length < 2
    ? `<div class="collecting-state"><strong>Collecting data</strong>Not enough daily points in this range yet.</div>`
    : chartSvg(ranged, valueKey);
  return `${body}${rangeButtons(key)}`;
}

/* ---------- tiles ---------- */
function stepperHtml(card, context) {
  const qty = qtyOf(card);
  const noPortfolio = !state.currentId;
  return `<span class="qty-stepper">
    <button type="button" data-action="qty-minus" data-context="${context}" data-id="${card.product_id}" aria-label="Remove one ${esc(card.name)}" ${qty === 0 || noPortfolio ? 'disabled' : ''}>−</button>
    <button type="button" class="qty-stepper-value" data-action="qty-edit" data-context="${context}" data-id="${card.product_id}" aria-label="Qty by condition for ${esc(card.name)}" ${noPortfolio ? 'disabled' : ''}>${qty}</button>
    <button type="button" data-action="qty-plus" data-context="${context}" data-id="${card.product_id}" aria-label="Add one Near Mint ${esc(card.name)}" ${noPortfolio ? 'disabled' : ''}>+</button>
  </span>`;
}
function cardTile(card, context) {
  const total = totalUsd(card);
  const sub = [card.set_name, card.number ? `#${card.number}` : '', card.variant || ''].filter(Boolean).join(' · ');
  const checkbox = context === 'lists'
    ? `<label class="sel"><input type="checkbox" data-action-change="select-card" data-id="${card.product_id}" ${state.selected.has(card.product_id) ? 'checked' : ''} aria-label="Select ${esc(card.name)}"></label>` : '';
  return `<article class="card-row ${context === 'catalogue' ? 'catalogue-item' : ''}" data-product-id="${card.product_id}">
    ${checkbox}
    <button type="button" class="thumb-btn" data-action="open-detail" data-context="${context}" data-id="${card.product_id}" aria-label="Details for ${esc(card.name)}">${thumbImg(card)}</button>
    <div class="card-main">
      <button type="button" class="card-name" data-action="open-detail" data-context="${context}" data-id="${card.product_id}">${esc(card.name)}</button>
      <div class="card-sub">${setSymbol(card.symbol_url)}<span>${esc(sub)}</span></div>
      ${conditionChip(card)}${finishChip(card)}
      <div class="card-foot">
        <div class="card-prices">
          <span class="card-price raw-price"><small>Raw</small>${money(card.market_usd)}</span>
          <span class="card-price total-price"><small>Total</small>${money(total)}</span>
        </div>
        <span class="card-qty">${stepperHtml(card, context)}</span>
      </div>
    </div>
  </article>`;
}
function findCard(context, id) {
  if (context === 'catalogue') return state.catalogue.cards.find((c) => c.product_id === id);
  if (context === 'scan') { const e = state.scan.find((s) => s.card && s.card.product_id === id); return e && e.card; }
  return state.cards.find((c) => c.product_id === id) || state.catalogue.cards.find((c) => c.product_id === id);
}

/* ---------- portfolios page ---------- */
async function loadPortfolios() {
  const data = await apiGet('/api/portfolios');
  state.portfolios = data.portfolios || [];
  if (!state.portfolios.some((p) => p.id === state.currentId)) {
    state.currentId = state.portfolios.length ? state.portfolios[0].id : null;
  }
  if (!state.insightTouched) state.insightIds = new Set(state.portfolios.map((p) => p.id));
  renderDrawer();
  updateStickyStrip();
}
async function loadCurrentCards() {
  if (!state.currentId) { state.cards = []; state.history = []; renderLists(); return; }
  const data = await apiGet(`/api/portfolios/${state.currentId}/cards`);
  state.cards = data.cards || [];
  state.history = data.history || [];
  if (data.portfolio) {
    const i = state.portfolios.findIndex((p) => p.id === data.portfolio.id);
    if (i >= 0) state.portfolios[i] = { ...state.portfolios[i], ...data.portfolio };
  }
  populateListFilters();
  renderLists();
  renderDrawer();
  updateStickyStrip();
}
function populateListFilters() {
  const setSel = $('setFilter'), rarSel = $('rarityFilter');
  const curSet = setSel.value, curRar = rarSel.value;
  const sets = [...new Map(state.cards.filter((c) => c.set_name).map((c) => [c.set_name, c])).values()]
    .sort((a, b) => a.set_name.localeCompare(b.set_name));
  setSel.innerHTML = '<option value="">All sets</option>' + sets.map((c) =>
    `<option value="${esc(c.set_name)}" data-symbol="${esc(c.symbol_url || '')}">${esc(c.set_name)}</option>`).join('');
  setSel.value = [...setSel.options].some((o) => o.value === curSet) ? curSet : '';
  const rarities = [...new Set(state.cards.map((c) => c.rarity).filter(Boolean))].sort();
  rarSel.innerHTML = '<option value="">All rarities</option>' + rarities.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
  rarSel.value = rarities.includes(curRar) ? curRar : '';
  updateSetFilterSymbol();
}
function updateSetFilterSymbol() {
  const opt = $('setFilter').selectedOptions[0];
  const slot = $('setFilterSymbol');
  const url = opt && opt.dataset.symbol;
  slot.innerHTML = url ? `<img src="${esc(url)}" alt="" onerror="this.parentNode.classList.remove('has-symbol')">` : '';
  slot.classList.toggle('has-symbol', Boolean(url));
}
function inputUsd(id) {
  const v = parseFloat($(id).value);
  if (!Number.isFinite(v)) return null;
  return state.currency === 'CAD' ? v / state.fx.rate : v;
}
function filteredCards() {
  const q = $('q').value.trim();
  const set = $('setFilter').value, rarity = $('rarityFilter').value;
  const min = inputUsd('minRaw'), max = inputUsd('maxRaw');
  let out = state.cards.filter((c) => {
    if (q && !searchTokensMatch(q, cardSearchFields(c))) return false;
    if (set && c.set_name !== set) return false;
    if (rarity && c.rarity !== rarity) return false;
    const m = num(c.market_usd);
    if (min != null && (m == null || m < min)) return false;
    if (max != null && (m == null || m > max)) return false;
    return true;
  });
  const key = state.sortKey, dir = state.sortDir;
  out = [...out].sort((a, b) => {
    let cmp = 0;
    if (key === 'name') cmp = String(a.name).localeCompare(String(b.name));
    else if (key === 'qty') cmp = qtyOf(a) - qtyOf(b);
    else if (key === 'value') cmp = (totalUsd(a) ?? -1) - (totalUsd(b) ?? -1);
    else if (key === 'raw') cmp = (num(a.market_usd) ?? -1) - (num(b.market_usd) ?? -1);
    return cmp * dir || String(a.name).localeCompare(String(b.name));
  });
  return out;
}
function updateFilterBadge(prefix, count) {
  const badge = $(prefix + 'FilterBadge');
  badge.hidden = count === 0;
  badge.textContent = count || '';
}
function renderLists() {
  const graph = $('portfolioGraph');
  const cardsEl = $('cards');
  const p = currentPortfolio();
  document.querySelectorAll('.sort-head').forEach((b) => {
    const active = b.dataset.sortKey === state.sortKey;
    b.classList.toggle('active', active);
    b.querySelector('.sort-arrow').textContent = active ? (state.sortDir === 1 ? '↑' : '↓') : '↕';
  });
  updateFilterBadge('lists', [$('setFilter').value, $('rarityFilter').value, $('minRaw').value, $('maxRaw').value].filter(Boolean).length);

  if (!state.portfolios.length) {
    graph.innerHTML = '';
    cardsEl.innerHTML = `<div class="empty"><h2>No portfolios yet</h2>
      <p>Create your first portfolio, or import one from Collectr.</p>
      <div class="empty-state-actions">
        <button type="button" class="primary" data-action="focus-new-portfolio">Create a portfolio</button>
        <button type="button" data-action="open-import">Import from Collectr</button>
      </div></div>`;
    $('listTotals').textContent = '';
    $('moreRow').innerHTML = '';
    updateSelectionBar();
    return;
  }

  const totalValue = state.cards.reduce((s, c) => s + (totalUsd(c) || 0), 0);
  const hist = state.history.filter((h) => Number.isFinite(Number(h.value_usd)));
  let changeHtml = '';
  if (hist.length >= 2) {
    const prev = Number(hist[hist.length - 2].value_usd), last = Number(hist[hist.length - 1].value_usd);
    if (prev > 0) {
      const pct = ((last - prev) / prev) * 100;
      changeHtml = `<p class="portfolio-graph-change ${pctClass(pct)}">${pctText(pct)}</p>`;
    }
  }
  graph.innerHTML = `<div class="portfolio-graph-head"><div class="portfolio-graph-title">
      <h2 class="portfolio-graph-name" id="portfolioGraphHeading">${esc(p ? p.name : '')}</h2>
      <div class="portfolio-graph-total"><span class="current-list-total">${money(totalValue)}</span></div>
      ${changeHtml}</div></div>
    <div class="portfolio-graph-chart">${graphBlock('portfolio', hist, 'value_usd')}</div>`;

  const shown = filteredCards();
  if (!state.cards.length) {
    cardsEl.innerHTML = `<div class="empty"><h2>This portfolio is empty</h2>
      <p>Add cards from Explore, scan them, or import from Collectr.</p>
      <div class="empty-state-actions">
        <button type="button" class="primary" data-action="goto-catalogue">Explore the catalogue</button>
        <button type="button" data-action="open-import">Import from Collectr</button>
      </div></div>`;
  } else if (!shown.length) {
    cardsEl.innerHTML = '<div class="empty"><h2>No cards match</h2><p>Try clearing the search or filters.</p></div>';
  } else {
    cardsEl.innerHTML = shown.map((c) => cardTile(c, 'lists')).join('');
  }
  const totalQty = state.cards.reduce((s, c) => s + qtyOf(c), 0);
  $('listTotals').innerHTML = `<strong>${shown.length}</strong>/${state.cards.length} · Total <strong>${totalQty}</strong>`;
  $('moreRow').innerHTML = '';
  const allShownSelected = shown.length > 0 && shown.every((c) => state.selected.has(c.product_id));
  $('selectAll').checked = allShownSelected;
  $('selectAll').indeterminate = !allShownSelected && shown.some((c) => state.selected.has(c.product_id));
  updateSelectionBar();
}
function updateStickyStrip() {
  const p = currentPortfolio();
  const total = state.cards.reduce((s, c) => s + (totalUsd(c) || 0), 0);
  $('stickyCurrentList').innerHTML = p
    ? `<span class="sticky-current-prefix-full">Current portfolio:</span><span class="sticky-current-prefix-short">Current:</span>
       <strong class="sticky-current-name">${esc(p.name)}</strong>
       <span class="sticky-current-total">${money(total)}</span>`
    : '<span>No portfolio selected</span>';
  $('stickyCurrentList').title = p ? `${p.name} — ${moneyText(total)}` : '';
}
function updateSelectionBar() {
  const n = state.selected.size;
  document.body.classList.toggle('has-selection', n > 0);
  if (n) {
    const selValue = state.cards.filter((c) => state.selected.has(c.product_id))
      .reduce((s, c) => s + (totalUsd(c) || 0), 0);
    $('stickySelCount').innerHTML = `<strong>${n}</strong> selected · <span class="sel-value">${money(selValue)}</span>`;
  } else $('stickySelCount').textContent = '';
  const target = $('stickyBulkTarget');
  const cur = target.value;
  target.innerHTML = '<option value="">Move selected to…</option>' + state.portfolios
    .filter((p) => p.id !== state.currentId)
    .map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  if ([...target.options].some((o) => o.value === cur)) target.value = cur;
  updateStickyStrip();
}
function placeSelectionBar(page) {
  const bar = $('selectionBar');
  if (page === 'lists') { $('listsSelectionSlot').after(bar); bar.hidden = false; }
  else if (page === 'catalogue') { $('catalogueSelectionSlot').after(bar); bar.hidden = false; }
  else { $('selectionBarHome').after(bar); bar.hidden = true; }
}

/* ---------- drawer ---------- */
function renderDrawer() {
  const menu = $('drawerListMenu');
  $('listsDrawer').classList.toggle('editing-order', state.editOrder);
  $('drawerEditOrderBtn').setAttribute('aria-pressed', String(state.editOrder));
  $('drawerEditOrderBtn').textContent = state.editOrder ? 'Done' : 'Edit order';
  if (!state.portfolios.length) {
    menu.innerHTML = '<li class="note">No portfolios yet — add one below or import from Collectr.</li>';
    return;
  }
  menu.innerHTML = state.portfolios.map((p, i) => {
    const value = p.id === state.currentId
      ? state.cards.reduce((s, c) => s + (totalUsd(c) || 0), 0)
      : num(p.value_usd);
    const meta = `${p.unique_cards ?? 0} cards · Total: ${p.total_qty ?? 0}${value != null ? ` · ${moneyText(value)}` : ''}`;
    const actions = state.editOrder
      ? `<span class="reorder-btns">
           <button type="button" data-action="reorder" data-id="${p.id}" data-dir="-1" aria-label="Move ${esc(p.name)} up" ${i === 0 ? 'disabled' : ''}>↑</button>
           <button type="button" data-action="reorder" data-id="${p.id}" data-dir="1" aria-label="Move ${esc(p.name)} down" ${i === state.portfolios.length - 1 ? 'disabled' : ''}>↓</button>
         </span>`
      : `<button type="button" class="rename-list" data-action="rename-portfolio" data-id="${p.id}" aria-label="Rename ${esc(p.name)}">✎</button>
         ${p.locked ? '' : `<button type="button" class="del-list" data-action="delete-portfolio" data-id="${p.id}" aria-label="Delete ${esc(p.name)}">×</button>`}`;
    return `<li><button type="button" class="list-btn" data-action="pick-portfolio" data-id="${p.id}"
        aria-pressed="${p.id === state.currentId}" ${state.editOrder ? 'disabled' : ''}>
        <span class="list-btn-main"><span class="list-name">${esc(p.name)}${p.locked ? ' 🔒' : ''}</span><small>${esc(meta)}</small></span>
      </button>${actions}</li>`;
  }).join('');
}
function openDrawer() {
  $('listsDrawer').classList.add('open');
  $('listsDrawer').setAttribute('aria-hidden', 'false');
  $('drawerBackdrop').classList.add('open');
  $('listsTab').setAttribute('aria-expanded', 'true');
  document.body.classList.add('drawer-open');
}
function closeDrawer() {
  $('listsDrawer').classList.remove('open');
  $('listsDrawer').setAttribute('aria-hidden', 'true');
  $('drawerBackdrop').classList.remove('open');
  $('listsTab').setAttribute('aria-expanded', 'false');
  document.body.classList.remove('drawer-open');
}
async function pickPortfolio(id) {
  if (id === state.currentId) { closeDrawer(); return; }
  state.currentId = id;
  state.selected.clear();
  state.catalogue.setsLoadedFor = undefined;
  closeDrawer();
  try {
    await loadCurrentCards();
    if (document.body.dataset.page === 'catalogue') loadCatalogue(true);
  } catch (e) { setStatus(e.message); }
}
function setStatus(msg) { $('status').textContent = msg || ''; }

/* ---------- Explore ---------- */
async function loadSets() {
  if (state.catalogue.setsLoadedFor === state.currentId) return;
  const qs = state.currentId ? `?portfolioId=${state.currentId}` : '';
  const data = await apiGet(`/api/catalogue/sets${qs}`);
  state.catalogue.sets = data.sets || [];
  state.catalogue.setsLoadedFor = state.currentId;
}
async function loadRarities() {
  if (state.catalogue.rarities.length) return;
  try {
    const data = await apiGet('/api/catalogue/rarities');
    state.catalogue.rarities = data.rarities || [];
    $('catalogueRarity').innerHTML = '<option value="">All rarities</option>' +
      state.catalogue.rarities.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
  } catch { /* rarity filter stays empty rather than blocking Explore */ }
}
function catalogueFiltersActive() {
  return Boolean($('catalogueName').value.trim() || $('catalogueSet').value.trim() ||
    $('catalogueRarity').value ||
    $('catalogueMinRaw').value || $('catalogueMaxRaw').value || state.catalogue.groupId);
}
const CATALOGUE_PAGE_SIZE = 48;
function catalogueHasMore() {
  return state.catalogue.mode !== 'gallery' &&
    state.catalogue.offset < state.catalogue.total;
}
function renderCatalogueMore() {
  const row = $('catalogueMoreRow');
  if (!row) return;
  const cat = state.catalogue;
  if (cat.mode === 'gallery' || !catalogueHasMore()) {
    row.innerHTML = '';
    cat.sentinelVisible = false;
    return;
  }
  if (cat.loadingMore) {
    row.innerHTML = '<span class="catalogue-loading" role="status">Loading more cards…</span>' +
      '<span class="catalogue-sentinel" id="catalogueSentinel" aria-hidden="true"></span>';
  } else if (cat.loadError) {
    row.innerHTML = '<span>Couldn’t load more cards.</span>' +
      '<button type="button" data-action="catalogue-more">Try again</button>' +
      '<span class="catalogue-sentinel" id="catalogueSentinel" aria-hidden="true"></span>';
  } else if (typeof IntersectionObserver === 'undefined') {
    // Accessible fallback for browsers without IntersectionObserver.
    row.innerHTML = '<button type="button" data-action="catalogue-more">Show more</button>';
    return;
  } else {
    row.innerHTML = '<span class="catalogue-sentinel" id="catalogueSentinel" aria-hidden="true"></span>';
  }
  observeCatalogueSentinel();
}
function observeCatalogueSentinel() {
  const sentinel = $('catalogueSentinel');
  if (!sentinel || typeof IntersectionObserver === 'undefined') return;
  if (!state.catalogue.observer) {
    state.catalogue.observer = new IntersectionObserver((entries) => {
      state.catalogue.sentinelVisible = entries.some((e) => e.isIntersecting);
      if (state.catalogue.sentinelVisible) loadMoreCatalogue();
    }, { rootMargin: '700px 0px' });
  }
  // Re-observing after each append gives a fresh initial callback, so a
  // short page (or a page client-filtered to few cards) keeps filling
  // until the sentinel leaves the prefetch zone or results run out.
  state.catalogue.observer.disconnect();
  state.catalogue.observer.observe(sentinel);
}
function loadMoreCatalogue() {
  const cat = state.catalogue;
  if (cat.loading || cat.loadingMore || cat.loadError || !catalogueHasMore()) return;
  if (document.body.dataset.page !== 'catalogue') return;
  loadCataloguePage(false);
}
async function loadCatalogue(reset) {
  if (!reset) {
    // Entering Explore again: keep already-loaded cards and scroll state;
    // just re-arm the sentinel (it may immediately prefetch the next page).
    if (state.catalogue.loaded) { renderCatalogueMore(); return; }
    reset = true;
  }
  return loadCataloguePage(true);
}
async function loadCataloguePage(reset) {
  const cat = state.catalogue;
  if (!reset && (cat.loading || cat.loadingMore)) return;
  const generation = reset ? ++cat.generation : cat.generation;
  if (reset) {
    cat.offset = 0; cat.cards = []; cat.total = 0;
    cat.loadError = false; cat.loadingMore = false; cat.sentinelVisible = false;
  } else {
    cat.loadingMore = true;
    renderCatalogueMore();
  }
  cat.loading = true;
  try {
    await Promise.all([loadSets(), loadRarities()]);
    if (generation !== cat.generation) return;
    updateFilterBadge('catalogue', [$('catalogueSet').value,
      $('catalogueRarity').value, $('catalogueMinRaw').value, $('catalogueMaxRaw').value].filter(Boolean).length);
    if (!catalogueFiltersActive()) {
      cat.mode = 'gallery';
      cat.cards = []; cat.total = 0; cat.offset = 0; cat.loaded = true;
      renderSetGallery();
      return;
    }
    // Resolve the set text to a group where it clearly names one set.
    let groupId = cat.groupId;
    const setText = $('catalogueSet').value.trim().toLowerCase();
    if (!groupId && setText) {
      const matches = cat.sets.filter((s) => searchTokensMatch(setText, [s.name]));
      if (matches.length === 1) groupId = matches[0].group_id;
    }
    const params = new URLSearchParams();
    const q = $('catalogueName').value.trim();
    if (q) params.set('q', q);
    if (groupId != null) params.set('groupId', groupId);
    if ($('catalogueRarity').value) params.set('rarity', $('catalogueRarity').value);
    const min = inputUsd('catalogueMinRaw'), max = inputUsd('catalogueMaxRaw');
    if (min != null) params.set('min', min);
    if (max != null) params.set('max', max);
    if (state.currentId) params.set('portfolioId', state.currentId);
    params.set('limit', CATALOGUE_PAGE_SIZE);
    params.set('offset', cat.offset);
    const data = await apiGet(`/api/catalogue/search?${params}`);
    if (generation !== cat.generation) return;
    const rawCards = data.cards || [];
    let cards = rawCards;
    if (!groupId && setText) cards = cards.filter((c) => searchTokensMatch(setText, [c.set_name]));
    const previousCount = cat.cards.length;
    cat.cards = reset ? cards : [...cat.cards, ...cards];
    cat.total = data.total != null ? data.total : cat.offset + rawCards.length;
    // Advance by the raw page size, not the client-filtered count, and
    // only after success — a failed page is retried, never skipped.
    cat.offset += rawCards.length;
    if (!rawCards.length) cat.total = Math.min(cat.total, cat.offset);
    cat.mode = cat.groupId ? 'set' : 'search';
    cat.loaded = true;
    cat.loadError = false;
    renderCatalogueCards(reset ? null : cards, previousCount);
  } catch (e) {
    if (generation !== cat.generation) return;
    if (reset) $('catalogueStatus').textContent = e.message;
    else { cat.loadError = true; renderCatalogueMore(); }
  } finally {
    if (generation === cat.generation) {
      cat.loading = false;
      cat.loadingMore = false;
      if (!reset && !cat.loadError) renderCatalogueMore();
    }
  }
}
function renderSetGallery() {
  const el = $('catalogueResults');
  el.className = 'catalogue-results set-gallery';
  $('catalogueSetBackBar').hidden = true;
  $('catalogueSetHead').hidden = true;
  $('catalogueMoreRow').innerHTML = '';
  state.catalogue.sentinelVisible = false;
  if (state.catalogue.observer) state.catalogue.observer.disconnect();
  // Sets with no priced singles (set_value_usd null — e.g. Kids WB
  // Promos) are hidden from the gallery; their cards stay searchable
  // and the set view still opens from search/suggestions. They return
  // automatically if prices appear.
  const sets = state.catalogue.sets.filter((s) => s.set_value_usd != null);
  if (!sets.length) {
    el.innerHTML = '<div class="empty"><h2>No sets yet</h2><p>The catalogue has not been loaded yet — check back after the first sync.</p></div>';
    $('catalogueCount').textContent = '';
    return;
  }
  el.innerHTML = `<div class="set-gallery-head"><span>${sets.length} sets</span></div>` + sets.map((s) => `
    <button type="button" class="set-tile" data-action="open-set" data-id="${s.group_id}">
      ${setLogoTile(s, 'set-tile-logo')}
      <span class="set-tile-name">${setSymbol(s.symbol_url)}<span>${esc(s.name)}</span></span>
      ${s.published_on ? `<span class="set-tile-meta">${esc(String(s.published_on).slice(0, 4))}</span>` : ''}
      <span class="set-tile-count">Progress: ${s.owned_unique ?? 0}/${s.set_size ?? '?'}</span>
      <span class="set-tile-value">Set Value <b>${money(s.set_value_usd)}</b></span>
    </button>`).join('');
  $('catalogueCount').textContent = state.currentId ? '' : 'Create a portfolio to track set progress.';
  $('catalogueStatus').textContent = '';
}
function renderCatalogueCards(appendedCards, previousCount) {
  const el = $('catalogueResults');
  el.className = 'catalogue-results';
  const inSet = state.catalogue.mode === 'set' && state.catalogue.setInfo;
  $('catalogueSetBackBar').hidden = !inSet;
  const head = $('catalogueSetHead');
  if (inSet) {
    const s = state.catalogue.setInfo;
    head.hidden = false;
    head.innerHTML = `<div class="catalogue-set-head-main">
      ${setLogoTile(s, 'catalogue-set-head-logo')}
      <span class="catalogue-set-head-text"><h2>${setSymbol(s.symbol_url)}${esc(s.name)}</h2>
      <p class="catalogue-set-head-meta">Progress: <strong>${s.owned_unique ?? 0}/${s.set_size ?? '?'}</strong>${s.published_on ? ` · ${esc(String(s.published_on).slice(0, 4))}` : ''} · Set Value <b>${money(s.set_value_usd)}</b></p></span></div>`;
  } else head.hidden = true;

  if (!state.catalogue.cards.length) {
    el.innerHTML = '<div class="empty"><h2>No cards found</h2><p>Try a different name, set, number or filter.</p></div>';
  } else if (appendedCards && previousCount > 0 &&
      el.querySelectorAll('.catalogue-item').length === previousCount) {
    // Append only the new tiles: existing images/DOM stay put, so scroll
    // position and already-loaded thumbnails are untouched.
    if (appendedCards.length) {
      el.insertAdjacentHTML('beforeend', appendedCards.map((c) => cardTile(c, 'catalogue')).join(''));
    }
  } else {
    el.innerHTML = state.catalogue.cards.map((c) => cardTile(c, 'catalogue')).join('');
  }
  $('catalogueCount').textContent = state.catalogue.total
    ? `${state.catalogue.cards.length} of ${state.catalogue.total}` : '';
  renderCatalogueMore();
  $('catalogueStatus').textContent = state.currentId ? '' : 'No portfolio yet — create one from the Portfolios drawer to add cards.';
}
function openSet(groupId) {
  const s = state.catalogue.sets.find((x) => x.group_id === groupId);
  state.catalogue.groupId = groupId;
  state.catalogue.setInfo = s || null;
  $('catalogueName').value = '';
  loadCatalogue(true);
  window.scrollTo({ top: 0 });
}
async function backToSets() {
  state.catalogue.groupId = null;
  state.catalogue.setInfo = null;
  $('catalogueSet').value = '';
  await loadCatalogue(true);
  // Thomas: returning to all sets lands at the first set (page top),
  // not wherever the set's cards were scrolled to. Scrolling after the
  // gallery renders keeps the sticky search/header offset natural, so
  // the first set is fully visible on mobile and desktop.
  window.scrollTo({ top: 0 });
}
function renderSetSuggestions() {
  const box = $('catalogueSetSuggestions');
  const text = $('catalogueSet').value.trim().toLowerCase();
  const matches = state.catalogue.sets.filter((s) => searchTokensMatch(text, [s.name])).slice(0, 12);
  if (!matches.length) {
    box.innerHTML = '<div class="set-suggestion-empty">No sets match</div>';
  } else {
    box.innerHTML = matches.map((s) => `<button type="button" class="set-suggestion" role="option" data-action="pick-set-suggestion" data-id="${s.group_id}">
      ${setSymbol(s.symbol_url)}<span>${esc(s.name)}</span><small>${s.set_size ?? ''} cards</small></button>`).join('');
  }
  box.hidden = false;
  $('catalogueSet').setAttribute('aria-expanded', 'true');
}
function hideSetSuggestions() {
  $('catalogueSetSuggestions').hidden = true;
  $('catalogueSet').setAttribute('aria-expanded', 'false');
}

/* ---------- quantity changes ---------- */
async function adjustQty(context, productId, delta) {
  if (!state.currentId) { setStatus('Create a portfolio first.'); return; }
  const card = findCard(context, productId);
  if (!card) return;
  const before = holdingsMap(card, '');
  let next;
  try { next = planAdjustLocal(before, delta); } catch (e) {
    setStatus(qtyOf(card) > 0
      ? 'No default-finish copies to remove — tap the qty to edit other finishes.'
      : e.message);
    return;
  }
  setHoldings(card, next, '');
  syncCardEverywhere(card);
  rerenderAfterQty(context);
  try {
    const data = await apiPost('/api/holdings/adjust',
      { portfolioId: state.currentId, productId, delta, finish: '' });
    if (data.holdings) { card.holdings = data.holdings; card.qty = qtyOf(card); card.total_usd = totalUsd(card); syncCardEverywhere(card); rerenderAfterQty(context); }
    refreshPortfolioTotals();
  } catch (e) {
    setHoldings(card, before, ''); syncCardEverywhere(card); rerenderAfterQty(context);
    setStatus(e.message);
  }
}
function syncCardEverywhere(card) {
  for (const list of [state.cards, state.catalogue.cards]) {
    const other = list.find((c) => c.product_id === card.product_id);
    if (other && other !== card) { other.holdings = card.holdings; other.qty = card.qty; other.total_usd = card.total_usd; }
  }
  // A card stepped to 0 in the current portfolio leaves the portfolio list
  // on next load; keep it visible until then so + can undo a mistaken tap.
  if (state.detail && state.detail.data.card.product_id === card.product_id && state.currentId) {
    const others = (state.detail.data.holdings || []).filter((h) => h.portfolio_id !== state.currentId);
    state.detail.data.holdings = [...others,
      ...(card.holdings || []).map((h) => ({
        portfolio_id: state.currentId, condition: h.condition, finish: h.finish || '', qty: h.qty,
      }))];
  }
}
function rerenderAfterQty(context) {
  const y = window.scrollY;
  if (document.body.dataset.page === 'lists') renderLists();
  if (document.body.dataset.page === 'catalogue' && state.catalogue.mode !== 'gallery') renderCatalogueCards();
  if (state.detail && state.detail.data.card.product_id != null) renderDetailBody();
  window.scrollTo(0, y);
}
async function refreshPortfolioTotals() {
  try {
    const data = await apiGet('/api/portfolios');
    state.portfolios = data.portfolios || state.portfolios;
    renderDrawer(); updateStickyStrip();
  } catch { /* totals refresh is best-effort */ }
}

/* ---------- qty-by-condition sheet ---------- */
function openQtySheet(context, productId) {
  if (!state.currentId) { setStatus('Create a portfolio first.'); return; }
  const card = findCard(context, productId) ||
    (state.detail && state.detail.data.card.product_id === productId ? detailCardAsTile() : null);
  if (!card) return;
  // Start on the default finish, unless only one non-default finish is held.
  const heldFinishes = [...new Set((card.holdings || []).map((h) => h.finish || ''))];
  const finish = heldFinishes.length === 1 ? heldFinishes[0] : '';
  state.qtySheet = { portfolioId: state.currentId, productId, card, context, finish };
  renderQtySheet();
  $('qtyEditConfirm').hidden = false;
}
function detailCardAsTile() {
  const d = state.detail.data;
  const holdings = (d.holdings || []).filter((h) => h.portfolio_id === state.currentId)
    .map((h) => ({ condition: h.condition, finish: h.finish || '', qty: h.qty }));
  return {
    ...d.card, finishes: d.finishes || d.card.finishes || [],
    holdings, qty: holdings.reduce((s, h) => s + h.qty, 0),
  };
}
function renderQtySheet() {
  const { card, finish } = state.qtySheet;
  const map = holdingsMap(card, finish);
  const market = finishPrice(card, finish);
  $('qtyEditText').innerHTML = (card.finishes || []).length > 1
    ? `<strong>${esc(card.name)}</strong>${card.number ? ` #${esc(card.number)}` : ''} — Raw ${money(market)} · estimates`
    : `<strong>${esc(card.name)}</strong>${card.set_name ? ` · ${esc(card.set_name)}` : ''}${card.number ? ` #${esc(card.number)}` : ''} — ${esc(finishLabel(card, finish))} Raw ${money(market)} (Near Mint). Condition values are estimates.`;
  const finishes = card.finishes || [];
  $('finishSelector').innerHTML = finishes.length > 1
    ? `<span class="finish-selector-label" id="finishSelectorLabel">Finish</span>
       <div class="finish-chooser" role="radiogroup" aria-labelledby="finishSelectorLabel">${finishes.map((f) =>
        `<button type="button" role="radio" aria-checked="${(f.finish || '') === finish}"
          data-action="qty-finish" data-finish="${esc(f.finish || '')}">${esc(f.sub_type || 'Default')}<small>${money(f.market_usd)}</small></button>`).join('')}</div>`
    : '';
  $('finishSelector').hidden = finishes.length <= 1;
  $('conditionRows').innerHTML = CONDITIONS.map((c) => {
    const each = market == null ? null : market * CONDITION_FACTOR[c];
    const line = each == null ? null : each * map[c];
    return `<div class="condition-row"><div class="condition-row-main">
        <strong>${c}</strong> <span>${Math.round(CONDITION_FACTOR[c] * 100)}%</span>
        <small>${each == null ? 'N/A each' : `${money(each)} each`} · <b>${money(line)}</b></small></div>
      <span class="qty-stepper condition-stepper">
        <button type="button" data-action="condition-step" data-condition="${c}" data-delta="-1" aria-label="One fewer ${c}" ${map[c] === 0 ? 'disabled' : ''}>−</button>
        <span class="condition-qty">${map[c]}</span>
        <button type="button" data-action="condition-step" data-condition="${c}" data-delta="1" aria-label="One more ${c}">+</button>
      </span></div>`;
  }).join('');
  $('conditionSheetTotal').innerHTML = money(totalUsd(card));
}
async function stepCondition(condition, delta) {
  const sheet = state.qtySheet;
  if (!sheet) return;
  const map = holdingsMap(sheet.card, sheet.finish);
  map[condition] = Math.max(0, map[condition] + delta);
  setHoldings(sheet.card, map, sheet.finish);
  syncCardEverywhere(sheet.card);
  renderQtySheet();
  rerenderAfterQty(sheet.context);
  $('conditionSheetNote').textContent = 'Saving…';
  try {
    await apiPost('/api/holdings/adjust', {
      portfolioId: sheet.portfolioId, productId: sheet.productId,
      setConditionQty: map, finish: sheet.finish,
    });
    $('conditionSheetNote').textContent = 'Saved.';
    refreshPortfolioTotals();
  } catch (e) {
    $('conditionSheetNote').textContent = e.message;
    loadCurrentCards().catch(() => {});
  }
}

/* ---------- card detail ---------- */
function feeFor(grader, price) {
  const table = grader === 'TAG' ? TAG_FEES : PSA_FEES;
  for (const [cap, fee] of table) if (price <= cap) return fee;
  return grader === 'TAG' ? null : 999;
}
function gradeRank(grade) {
  if (/pristine/i.test(String(grade))) return 11;
  const n = parseFloat(grade);
  return Number.isFinite(n) ? n : 0;
}
function detailSkeletonHtml(known) {
  // Shown the instant a card is tapped, built from tile data we already
  // have, so the slide-in animation starts immediately instead of
  // waiting on /api/cards. Mirrors the real layout (image, then set,
  // title, number/rarity chips) so filling in the fetched data does
  // not jump. Market/finish chips live under the graph (heavy), so
  // the skeleton does not show them.
  const knownMeta = known ? [
    known.number ? `#${known.number}` : '', known.rarity || '',
  ].filter(Boolean).map((m) => `<span class="meta-chip">${esc(m)}</span>`).join('') : '';
  const head = known ? `
    <div class="detail-img-wrap">${thumbImg(known, 'detail-img', true)}</div>
    <div class="detail-set">${setSymbol(known.symbol_url)}<span>${esc(known.set_name || '')}</span></div>
    <h2 id="detailTitle">${esc(known.name)}</h2>
    ${knownMeta ? `<div class="detail-meta">${knownMeta}</div>` : ''}`
    : `
    <div class="detail-img-wrap"><div class="detail-img detail-skeleton-img" aria-hidden="true"></div></div>
    <h2 id="detailTitle">Loading…</h2>`;
  return `
    <button type="button" class="close-detail" data-action="close-detail" aria-label="Close details">×</button>
    ${head}
    <div class="detail-heavy-placeholder" aria-busy="true"><span>Loading price history and graded prices…</span></div>`;
}
async function openDetail(productId, context) {
  const withPortfolio = context === 'lists' || context === 'catalogue';
  const seq = ++state.detailSeq;
  const openedAt = performance.now();
  const known = findCard(context, productId)
    || (state.insightData?.topHoldings || []).find((c) => c.product_id === productId)
    || null;
  // Open first, fetch second: previously the sheet only appeared after
  // the fetch + full render, so desktop had no animation at all and
  // mobile animated a fully-painted sheet (dropped frames).
  const el = $('detail');
  el.className = `detail open${withPortfolio ? '' : ' detail-from-statistics'}`;
  el.innerHTML = detailSkeletonHtml(known);
  el.hidden = false;
  $('detailBackdrop').classList.add('open');
  el.scrollTop = 0;
  try {
    const data = await apiGet(`/api/cards/${productId}`);
    if (seq !== state.detailSeq) return; // closed or another card tapped
    state.detail = { data, portfolioId: withPortfolio ? state.currentId : null, context };
    // If the fetch beat the slide-in, hold the fill until it finishes
    // so DOM/paint work never competes with the animation.
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const wait = reduced ? 0 : Math.max(0, 340 - (performance.now() - openedAt));
    if (wait) await new Promise((r) => setTimeout(r, wait));
    if (seq !== state.detailSeq) return;
    renderDetailBody({ deferHeavy: true });
    scheduleDetailHeavy(seq);
  } catch (e) {
    if (seq !== state.detailSeq) return;
    closeDetail();
    setStatus(e.message); $('catalogueStatus').textContent = e.message;
  }
}
function detailMarketHtml() {
  const { data } = state.detail;
  const card = data.card;
  const finishes = data.finishes || card.finishes || [];
  const defaultIndex = Math.max(0, finishes.findIndex((f) => f.is_default));
  const defaultFinish = finishes[defaultIndex];
  const rawLabel = finishes.length > 1
    ? `Raw (${esc(defaultFinish?.sub_type || defaultFinish?.finish || card.variant || 'Default')})`
    : 'Raw';
  const finishChips = finishes.length > 1
    ? finishes.filter((_, i) => i !== defaultIndex)
      .map((f) => `<span class="meta-chip finish-chip-meta">${esc(f.sub_type || f.finish || 'Default')} <b>${money(f.market_usd)}</b></span>`).join('')
    : '';
  return `<div class="detail-meta detail-market-meta"><span class="meta-chip raw-chip">${rawLabel} <b>${money(card.market_usd)}</b></span>${finishChips}</div>`;
}
function detailHeavyHtml() {
  const { data } = state.detail;
  // Order (Thomas, 2026-12-19): price history, then Raw + finish
  // prices, then the current-portfolio section, graded tables last.
  return `<section class="history" aria-label="Price history">
      ${graphBlock('detail-' + data.card.product_id, data.history || [], 'market_usd',
        'Daily price history starts at go-live — this graph fills in as prices land.')}</section>
    ${detailMarketHtml()}
    ${detailPortfolioHtml()}
    ${gradedSection(data)}`;
}
function detailPortfolioHtml() {
  const { portfolioId } = state.detail;
  const tile = detailCardAsTile();
  const p = state.portfolios.find((x) => x.id === portfolioId);
  if (!p) return '';
  const condLines = (tile.holdings || []).map((h) => {
    const market = finishPrice(tile, h.finish || '');
    const each = market == null ? null : market * CONDITION_FACTOR[h.condition];
    const label = h.finish ? `${esc(h.finish)} · ` : '';
    return `<div class="condition-breakdown-row"><span class="cond-name">${label}<strong>${h.condition}</strong> ×${h.qty}</span>
      <span class="cond-each">${each == null || h.qty === 1 ? '' : `${money(each)} each`}</span>
      <span class="cond-line">${money(each == null ? null : each * h.qty)}</span></div>`;
  }).join('');
  return `<div class="detail-current-list">
      <div class="detail-current-list-top">
        <div class="detail-current-list-main"><strong>${esc(p.name)}</strong></div>
        <div class="detail-qty">${stepperHtml(tile, 'detail')}</div>
      </div>
      <div class="detail-current-list-bottom">
        <div class="detail-conditions">${condLines || '<div class="condition-breakdown-row"><span class="cond-name">Not in this portfolio yet</span></div>'}</div>
        <div class="detail-total"><span>Total</span><b>${money(totalUsd(tile))}</b></div>
      </div></div>`;
}
function scheduleDetailHeavy(seq) {
  // Graph SVG + graded grid are below the fold; paint them after the
  // slide-in settles instead of in the opening frame.
  const fill = () => {
    if (seq !== state.detailSeq || !state.detail) return;
    const slot = document.getElementById('detailHeavy');
    if (slot && slot.dataset.pending) { slot.innerHTML = detailHeavyHtml(); delete slot.dataset.pending; }
  };
  if (window.requestIdleCallback) requestIdleCallback(fill, { timeout: 600 });
  else setTimeout(fill, 60);
}
function closeDetail() {
  state.detailSeq++; // any in-flight openDetail fetch is now stale
  state.detail = null;
  $('detail').classList.remove('open');
  $('detail').hidden = true;
  $('detailBackdrop').classList.remove('open');
}
function gradedSection(data) {
  const graded = data.graded || [];
  const market = num(data.card.market_usd);
  if (!graded.length) {
    return `<h3><span class="sec-tag src-tag">Graded</span></h3>
      <p class="source">No graded PSA/TAG snapshot for this card yet.</p>`;
  }
  const byGrader = {};
  for (const g of graded) (byGrader[g.grader] = byGrader[g.grader] || []).push(g);
  let firstGreen = null;
  const sections = Object.keys(byGrader).sort().map((grader) => {
    const rows = [...byGrader[grader]].sort((a, b) => gradeRank(b.grade) - gradeRank(a.grade));
    const cells = rows.map((g) => {
      const price = num(g.price_usd);
      const fee = price == null ? null : feeFor(grader, price);
      const net = price == null || market == null || fee == null ? null : price - market - fee;
      if (net != null && net > 25) {
        const cand = { grader, grade: g.grade, rank: gradeRank(g.grade), net };
        if (!firstGreen || cand.rank < firstGreen.rank) firstGreen = cand;
      }
      const cls = net == null ? 'g-na' : net > 25 ? 'g-green' : net > 0 ? 'g-amber' : 'g-red';
      return `<div class="grade-cell ${cls}" aria-label="${esc(grader)} ${esc(g.grade)}"><span>${esc(g.grade)}</span><b>${money(price)}</b>
        <span>${net == null ? 'net N/A' : `net ${money(net)}`}</span></div>`;
    }).join('');
    return `<h3><span class="sec-tag ${grader === 'TAG' ? 'tag-tag' : 'psa-tag'}">${esc(grader)}</span></h3>
      <div class="grade-grid">${cells}</div>`;
  }).join('');
  const asOf = [...new Set(graded.map((g) => g.as_of).filter(Boolean))];
  const notes = [...new Set(graded.map((g) => g.source_notes).filter(Boolean))];
  return `${firstGreen ? `<p><span class="badge green">First green: ${esc(firstGreen.grader)} ${esc(firstGreen.grade)}</span></p>` : ''}
    ${sections}
    <div class="colour-key"><span><i class="key-green"></i>Net &gt; $25</span><span><i class="key-amber"></i>Net $0–$25</span><span><i class="key-red"></i>Net ≤ $0</span><span><i class="key-na"></i>No sale found</span></div>
    <p class="source">Net = graded price − Raw − grading fee (shipping excluded), worked out in USD.
    ${asOf.length ? `Snapshot as of ${esc(asOf.join(', '))}.` : ''}</p>
    ${notes.length ? `<p class="detail-source-notes">${notes.map(esc).join('<br>')}</p>` : ''}`;
}
function renderDetailBody(opts = {}) {
  if (!state.detail) return;
  const { data, portfolioId } = state.detail;
  const card = data.card;
  const p = state.portfolios.find((x) => x.id === portfolioId);
  // Number/rarity/variant chips sit with set + name under the image
  // (Thomas, 2026-12-19); Market + finish prices moved under the
  // price-history graph (detailMarketHtml, in the heavy section).
  const finishes = data.finishes || card.finishes || [];
  const variantChip = finishes.length > 1 ? '' : (card.variant || '');
  const meta = [
    card.number ? `#${card.number}` : '', card.rarity || '', variantChip,
  ].filter(Boolean).map((m) => `<span class="meta-chip">${esc(m)}</span>`).join('');
  $('detail').className = `detail open${p ? '' : ' detail-from-statistics'}`;
  $('detail').innerHTML = `
    <button type="button" class="close-detail" data-action="close-detail" aria-label="Close details">×</button>
    <div class="detail-img-wrap">${thumbImg(card, 'detail-img', true)}</div>
    <div class="detail-set">${setSymbol(card.symbol_url)}<span>${esc(card.set_name || '')}</span></div>
    <h2 id="detailTitle">${esc(card.name)}</h2>
    ${meta ? `<div class="detail-meta">${meta}</div>` : ''}
    ${opts.deferHeavy
      ? '<div id="detailHeavy" data-pending="1"><div class="detail-heavy-placeholder" aria-busy="true"><span>Loading price history and graded prices…</span></div></div>'
      : `<div id="detailHeavy">${detailHeavyHtml()}</div>`}`;
}

/* ---------- Insight ---------- */
const INSIGHT_STATS = [
  ['value', 'Value', 'Value'], ['movers', 'Market Movers', 'Movers'],
  ['comparison', 'Portfolio comparison', 'Compare'], ['top', 'Top holdings', 'Top'],
  ['sets', 'Sets', 'Sets'],
];
async function loadInsight() {
  renderInsight();
  if (!state.insightIds.size) return;
  if (state.insightLoading) { state.insightPending = true; return; }
  state.insightLoading = true;
  try {
    state.insightData = await apiGet(`/api/insight?ids=${[...state.insightIds].join(',')}`);
  } catch (e) {
    state.insightData = { error: e.message };
  } finally {
    state.insightLoading = false;
    if (state.insightPending) { state.insightPending = false; loadInsight(); return; }
    if (document.body.dataset.page === 'statistics') renderInsight();
  }
}
function insightPickerHtml() {
  const selected = state.portfolios.filter((p) => state.insightIds.has(p.id));
  const title = !selected.length ? 'No portfolios selected'
    : selected.length === state.portfolios.length ? 'All portfolios'
    : selected.map((p) => p.name).join(', ');
  const sub = selected.length
    ? `${selected.length} of ${state.portfolios.length} portfolios`
    : 'Tap Choose to pick portfolios for Insight';
  return `<div class="statistics-sticky">
    <div class="statistics-picker-row">
      <button type="button" class="statistics-picker-bar" data-action="open-scope-picker" aria-haspopup="dialog">
        <span class="statistics-picker-main"><strong title="${esc(title)}">${esc(title)}</strong><small>${esc(sub)}</small></span>
        <span class="statistics-picker-choose"><span class="choose-label">Choose</span><span class="chev">›</span></span>
      </button>
      <button type="button" class="statistics-picker-quick" data-action="insight-all"
        aria-pressed="${state.portfolios.length > 0 && selected.length === state.portfolios.length}">All</button>
      <button type="button" class="statistics-picker-quick" data-action="insight-clear"
        aria-pressed="${selected.length === 0}">Clear</button>
    </div>
    ${selected.length ? `<div class="statistics-stat-selector" role="group" aria-label="Insight statistic">
      ${INSIGHT_STATS.map(([key, full, short]) => `<button type="button" data-action="insight-stat" data-stat="${key}"
        class="${state.insightStat === key ? 'active' : ''}" aria-pressed="${state.insightStat === key}">
        <span class="stat-full">${full}</span><span class="stat-short">${short}</span></button>`).join('')}
    </div>` : ''}
  </div>`;
}
function moverPct(c, period) {
  for (const k of [`change_${period}_pct`, `pct_${period}`, `${period}_pct`, `change${period}Pct`, period === '1d' ? 'change_pct' : null]) {
    if (k && c[k] != null) return num(c[k]);
  }
  return null;
}
function topCardRow(c, i, rightHtml, extraClass) {
  return `<button type="button" class="top-card ${extraClass || ''}" data-action="open-detail" data-context="insight" data-id="${c.product_id}">
    <span class="change-thumb"><span class="rank">${i + 1}</span>${thumbImg(c, '')}</span>
    <span class="change-main"><strong>${esc(c.name)}</strong>
      <small class="change-set">${esc([c.set_name, c.number ? `#${c.number}` : ''].filter(Boolean).join(' · '))}</small>
      <span class="top-market"><span class="market-word">Raw </span><b>${money(c.market_usd)}</b></span></span>
    ${rightHtml}</button>`;
}
function renderInsight() {
  const el = $('statisticsContent');
  if (!state.portfolios.length) {
    el.innerHTML = `<div class="empty"><h2>No portfolios yet</h2><p>Create or import a portfolio to see Insight.</p>
      <div class="empty-state-actions"><button type="button" class="primary" data-action="focus-new-portfolio">Create a portfolio</button>
      <button type="button" data-action="open-import">Import from Collectr</button></div></div>`;
    return;
  }
  let body = '';
  if (state.insightIds.size) {
    const d = state.insightData;
    if (!d) body = '<section class="panel"><p class="statistics-empty">Loading…</p></section>';
    else if (d.error) body = `<section class="panel"><p class="statistics-empty">${esc(d.error)}</p></section>`;
    else body = insightStatHtml(d);
  }
  el.innerHTML = insightPickerHtml() + (body ? `<div class="statistics-grid">${body}</div>` : '');
}
function insightStatHtml(d) {
  const stat = state.insightStat;
  if (stat === 'value') {
    const portfolios = d.portfolios || [];
    const total = portfolios.reduce((s, p) => s + (num(p.value_usd ?? p.total_usd) || 0), 0);
    const history = Array.isArray(d.history) ? d.history : [];
    return `<section class="panel statistics-value-panel" aria-label="Value">
      <div class="statistics-value-total"><span class="current-list-total">${money(total)}</span></div>
      <div class="portfolio-graph-chart statistics-value-chart">${graphBlock('insight', history, 'value_usd')}</div></section>`;
  }
  if (stat === 'movers') {
    const movers = d.movers || {};
    const inc = movers.increases || [], dec = movers.decreases || [];
    if (!inc.length && !dec.length) {
      return `<section class="panel" aria-label="Market Movers">
        <div class="collecting-state"><strong>Collecting data</strong>Movers need at least two days of prices — check back once daily history has built up.</div></section>`;
    }
    const col = (title, rows, cls) => `<div class="change-column"><h3 class="${cls}">${title}</h3>${
      rows.length ? rows.map((c, i) => {
        const p1 = moverPct(c, '1d'), p7 = moverPct(c, '7d');
        return topCardRow(c, i, `<span class="change-pcts">
          <span class="change-pct ${pctClass(p1)}"><span class="change-period">1d</span> ${pctText(p1)}</span>
          ${p7 != null ? `<span class="change-pct-7d ${pctClass(p7)}"><span class="change-period">7d</span> ${pctText(p7)}</span>` : ''}
        </span>`, 'change-card');
      }).join('') : '<p class="statistics-empty">Nothing here yet.</p>'}</div>`;
    return `<section class="panel change-panel" aria-label="Market Movers">
      <div class="change-columns">${col('Increases', inc, 'pos')}${col('Decreases', dec, 'neg')}</div></section>`;
  }
  if (stat === 'comparison') {
    const rows = [...(d.portfolios || [])].sort((a, b) => (num(b.value_usd ?? b.total_usd) || 0) - (num(a.value_usd ?? a.total_usd) || 0));
    const total = rows.reduce((s, p) => s + (num(p.value_usd ?? p.total_usd) || 0), 0);
    if (!rows.length) return '<section class="panel" aria-label="Portfolio comparison"><p class="statistics-empty">Nothing to compare yet.</p></section>';
    return `<section class="panel" aria-label="Portfolio comparison">${rows.map((p) => {
      const v = num(p.value_usd ?? p.total_usd) || 0;
      const share = total > 0 ? (v / total) * 100 : 0;
      const top = p.top_holding || p.topHolding;
      return `<div class="bar-row"><div class="bar-head"><strong>${esc(p.name)}</strong><span>${share.toFixed(1)}%</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${share.toFixed(1)}%"></div></div>
        <p class="list-market-value"><span class="market-swatch"></span><span>Market Value </span><b>${money(v)}</b></p>
        <div class="list-stat-lines">
          <div><span>Unique </span><b>${p.unique_cards ?? '—'}</b><span> · Total </span><b>${p.total_qty ?? '—'}</b></div>
          ${top ? `<div><span>Top Holding </span><button type="button" class="top-holding-link" data-action="open-detail" data-context="insight" data-id="${top.product_id}"><span class="top-holding-name">${esc(top.name)}</span> · ${money(top.total_usd ?? top.market_usd)}</button></div>` : ''}
        </div></div>`;
    }).join('')}</section>`;
  }
  if (stat === 'top') {
    const rows = d.topHoldings || d.top_holdings || [];
    if (!rows.length) return '<section class="panel" aria-label="Top holdings"><p class="statistics-empty">No holdings in the selected portfolios yet.</p></section>';
    return `<section class="panel" aria-label="Top holdings">${rows.map((c, i) => {
      const p7 = moverPct(c, '7d');
      return topCardRow(c, i, `<span class="holding">${money(c.total_usd ?? c.value_usd ?? c.market_usd)}
        ${p7 != null ? `<span class="holding-change ${pctClass(p7)}"><span class="change-period">7d</span> ${pctText(p7)}</span>` : ''}
        <small>${c.qty != null ? `×${c.qty}` : ''}</small></span>`);
    }).join('')}</section>`;
  }
  // sets
  const rows = d.sets || [];
  if (!rows.length) return '<section class="panel" aria-label="Sets"><p class="statistics-empty">No sets represented in the selected portfolios yet.</p></section>';
  return `<section class="panel" aria-label="Sets">${rows.map((s) => `
    <div class="set-stat">${setSymbol(s.symbol_url)}<div><strong>${esc(s.name || s.set_name || '')}</strong>
      <small>${s.owned_unique ?? s.unique_cards ?? ''}${s.set_size ? `/${s.set_size}` : ''} cards</small></div>
      <b>${money(s.set_value_usd ?? s.value_usd)}</b></div>`).join('')}</section>`;
}
function renderScopePicker() {
  const q = $('scopePickerSearch').value.trim().toLowerCase();
  const rows = state.portfolios.filter((p) => searchTokensMatch(q, [p.name]));
  $('scopePickerCount').textContent = `${state.insightIds.size} of ${state.portfolios.length} selected`;
  $('scopePickerList').innerHTML = rows.length ? rows.map((p) => `
    <button type="button" class="scope-picker-row-btn" data-action="toggle-insight-portfolio" data-id="${p.id}"
      aria-pressed="${state.insightIds.has(p.id)}">
      <span class="scope-picker-row-main"><strong>${esc(p.name)}</strong>
      <small>${p.unique_cards ?? 0} cards · Total: ${p.total_qty ?? 0}</small></span>
      <span class="scope-picker-check">✓</span></button>`).join('')
    : '<p class="scope-picker-empty">No portfolios match.</p>';
}

/* ---------- Market ---------- */
async function loadMarket() {
  renderMarket();
  if (state.marketData || state.marketLoading) return;
  state.marketLoading = true;
  try { state.marketData = await apiGet('/api/market'); }
  catch (e) { state.marketData = { error: e.message }; }
  finally {
    state.marketLoading = false;
    if (document.body.dataset.page === 'market') renderMarket();
  }
}
function breadthHtml(b) {
  if (!b) return '';
  const up = Number(b.up ?? b.increases ?? 0), flat = Number(b.flat ?? b.unchanged ?? 0), down = Number(b.down ?? b.decreases ?? 0);
  const total = up + flat + down;
  if (!total) return '';
  const pc = (n) => ((n / total) * 100).toFixed(1);
  return `<section class="panel"><h2>Market breadth</h2>
    <div class="breadth-row"><div class="breadth-label"><small>${total} cards</small></div>
    <div class="breadth-bar"><i class="breadth-up" style="width:${pc(up)}%"></i><i class="breadth-flat" style="width:${pc(flat)}%"></i><i class="breadth-down" style="width:${pc(down)}%"></i></div>
    <div class="breadth-legend">
      <span><i class="breadth-up"></i>Up <b>${up}</b> (${pc(up)}%)</span>
      <span><i class="breadth-flat"></i>Flat <b>${flat}</b> (${pc(flat)}%)</span>
      <span><i class="breadth-down"></i>Down <b>${down}</b> (${pc(down)}%)</span>
    </div></div></section>`;
}
function marketSetColumn(title, rows, cls) {
  return `<div class="market-set-column"><h3 class="${cls}">${title}</h3>${
    (rows || []).length ? rows.map((s) => `
      <button type="button" class="market-set-row" data-action="market-open-set" data-id="${s.group_id ?? ''}" data-name="${esc(s.name || s.set_name || '')}">
        ${setSymbol(s.symbol_url)}
        <span class="market-set-main"><strong>${esc(s.name || s.set_name || '')}</strong>
        ${s.set_size ? `<small>${s.set_size} cards</small>` : ''}</span>
        <span class="market-pct ${pctClass(s.change_pct ?? s.pct)}">${pctText(s.change_pct ?? s.pct)}</span>
      </button>`).join('') : '<p class="statistics-empty">Nothing here yet.</p>'}</div>`;
}
function renderMarket() {
  const el = $('marketContent');
  const d = state.marketData;
  if (!d) { el.innerHTML = '<section class="panel"><p class="statistics-empty">Loading…</p></section>'; return; }
  if (d.error) { el.innerHTML = `<section class="panel"><p class="statistics-empty">${esc(d.error)}</p></section>`; return; }
  if (d.collecting || (d.days != null && d.days < 2)) {
    el.innerHTML = `<section class="panel market-index-panel"><h2>Market</h2>
      <div class="collecting-state"><strong>Collecting data</strong>
      Market history starts at go-live and builds one day at a time${d.days != null ? ` — ${d.days} day${d.days === 1 ? '' : 's'} so far` : ''}.
      Breadth, movers and hottest/coldest sets appear once there are at least two days of prices to compare.</div></section>`;
    return;
  }
  const movers = d.movers || {};
  const inc = movers.increases || [], dec = movers.decreases || [];
  const moverCol = (title, rows, cls) => `<div class="change-column"><h3 class="${cls}">${title}</h3>${
    rows.length ? rows.map((c, i) => {
      const p = moverPct(c, '7d') ?? moverPct(c, '1d');
      const amt = num(c.change_usd ?? c.amount_usd);
      return topCardRow(c, i, `<span class="change-pcts">
        <span class="change-pct ${pctClass(p)}">${pctText(p)}</span>
        ${amt != null ? `<span class="market-mover-amount ${pctClass(amt)}">${amt > 0 ? '+' : ''}${money(amt)}</span>` : ''}
      </span>`, 'change-card');
    }).join('') : '<p class="statistics-empty">Nothing here yet.</p>'}</div>`;
  el.innerHTML = `
    <section class="panel market-index-panel"><div class="market-index-head"><div>
      <h2>Market Index</h2>
      <p class="market-method">Singles $5+${d.days != null ? ` · ${d.days} days` : ''}</p></div></div>
      <div class="portfolio-graph-chart market-chart">${graphBlock('market', d.history || [], 'value_usd',
        'The index graph fills in as daily prices land.')}</div></section>
    ${breadthHtml(d.breadth)}
    <section class="panel" aria-label="Sets"><div class="market-set-columns">
      ${marketSetColumn('Hottest sets', d.sets && d.sets.hottest, 'pos')}
      ${marketSetColumn('Coldest sets', d.sets && d.sets.coldest, 'neg')}
    </div></section>
    <section class="panel change-panel" aria-label="Market movers">
      ${(inc.length || dec.length)
        ? `<div class="change-columns">${moverCol('Increases', inc, 'pos')}${moverCol('Decreases', dec, 'neg')}</div>`
        : '<div class="collecting-state"><strong>Collecting data</strong>Movers appear once there are at least two days of prices.</div>'}
    </section>`;
}

/* ---------- Scan (on-device matching + name-search fallback) ---------- */
function scanStatus(msg, isError) {
  const el = $('scanStatus');
  el.textContent = msg;
  el.classList.toggle('error', Boolean(isError));
}
/* Scanner data downloads itself: prefetched idle after sign-in and
   (re)checked whenever Scan opens. ensureIndex fetches the manifest,
   reuses the IndexedDB cache when the version matches, and downloads
   only when missing or newer — so updates are automatic too. No button. */
function scanIndexBar() {
  const bar = $('scanIndexBar');
  if (!bar) return;
  const si = state.scanIndex;
  if (si.status === 'ready') {
    bar.innerHTML = ''; // ready: no line (compact, Thomas 2026-12-19)
  } else if (si.status === 'preparing') {
    bar.innerHTML = `<span class="scan-index-preparing"><span class="scan-spinner" aria-hidden="true"></span>Preparing scanner… ${si.progress || ''}</span>`;
  } else if (si.status === 'error') {
    bar.innerHTML = '<span>Scanner unavailable right now — name search still works. It retries automatically next time you open Scan.</span>';
  } else {
    bar.innerHTML = '';
  }
}
function ensureScanIndex() {
  // Opening Scan also starts the enhanced scanner (download if needed,
  // then the heavy model start — deferred until here so other pages
  // never pay for it); a previous failure retries here.
  if (document.body.dataset.page === 'scan') { ensureScanEmbed(true); ensureScanOcr(true); }
  if (!window.ScanMatch || !state.user) return Promise.resolve();
  if (state.scanIndex.status === 'ready') { scanIndexBar(); return Promise.resolve(); }
  if (state.scanIndexPromise) return state.scanIndexPromise;
  state.scanIndex = { status: 'preparing', index: null, manifest: state.scanIndex.manifest, error: null, progress: '' };
  scanIndexBar();
  state.scanIndexPromise = (async () => {
    try {
      const r = await ScanMatch.ensureIndex({
        onProgress: (got, total) => {
          state.scanIndex.progress = total
            ? `${Math.round(100 * got / total)}%` : `${Math.round(got / 1048576)} MB`;
          scanIndexBar();
        },
      });
      state.scanIndex = { status: 'ready', index: r.index, manifest: r.manifest, error: null };
      scanIndexBar();
      // Photos taken while preparing were queued, never lost.
      for (const e of state.scan) {
        e.waitingForIndex = false;
        if (!e.card && !e.candidates) identifyScanEntry(e);
      }
      renderScanAlbum();
    } catch (e) {
      state.scanIndex = { status: 'error', index: null, manifest: null, error: e.message };
      for (const e of state.scan) {
        e.waitingForIndex = false;
        // Enhanced scanner alone can still match queued photos.
        if (!e.card && !e.candidates && scanEmbedReady()) identifyScanEntry(e);
      }
      scanIndexBar();
      renderScanAlbum();
      const open = state.scan.find((x) => x.id === state.scanOpenId);
      if (open) renderScanSheet(open);
    } finally {
      state.scanIndexPromise = null;
    }
  })();
  return state.scanIndexPromise;
}
function prefetchScanIndex() {
  // Least-intrusive warm-up: idle time after sign-in. The small hash
  // index goes first (instant fallback), then the enhanced scanner
  // DOWNLOADS behind it — download only, streamed to on-device cache.
  // The heavy start (runtime + models + index decode) waits until
  // Scan opens; running it here froze the site on mobile
  // (2026-12-18). Failure is silent here; opening Scan retries.
  const run = async () => { await ensureScanIndex(); await ensureScanEmbed(false); ensureScanOcr(false); };
  if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 5000 });
  else setTimeout(run, 1500);
}

/* Enhanced scanner (Phase 2, SCANNER_PHASE2.md): auto-downloads, like
   the hash scanner — Thomas asked for no Download button (2026-12-18).
   Two phases after the mobile freeze that evening: (1) download —
   idle after sign-in (behind the hash index) and on Scan open;
   sequential, streamed to cache, nothing executed or decoded, so
   other pages stay responsive. (2) start — only when Scan opens:
   runtime + model sessions + index decode, chunked/yielded in
   scan-embed.js. Cached files restore silently; only a
   missing/evicted/newer bundle actually transfers (~55 MB).
   One exception: if the browser's data saver is explicitly on
   (navigator.connection.saveData) the download pauses with a quiet
   note instead of spending metered data against that setting;
   turning it off and reopening Scan starts it. The Phase 1 hash
   scanner stays the instant default/fallback throughout: while
   downloading/preparing, on error, and on a weak enhanced match.
   There is no cancel, so the panel says the standard scanner keeps
   working meanwhile. */
// Prototype: correct matches ~0.76 similarity, wrong ones usually
// 0.42-0.53 — below this the hash result is shown instead.
const SCAN_EMBED_MIN_SIMILARITY = 0.55;
function scanEmbedDataSaverOn() {
  try { return Boolean(navigator.connection && navigator.connection.saveData); }
  catch { return false; }
}
function scanEmbedReady() {
  try { return Boolean(window.ScanEmbed && ScanEmbed.isReady && ScanEmbed.isReady()); }
  catch { return false; }
}
function scanMatcherReady() {
  return state.scanIndex.status === 'ready' || scanEmbedReady();
}
function renderScanEmbedPanel() {
  const panel = $('scanEmbedPanel');
  if (!panel) return;
  // Panel lives on the Scan page; while downloading in the background
  // on other pages, skip DOM writes entirely (state is rendered when
  // Scan opens). Progress renders are throttled in onScanEmbedProgress.
  if (document.body.dataset.page !== 'scan') return;
  const se = state.scanEmbed;
  if (se.status !== 'downloading' && se.status !== 'preparing' && scanEmbedReady()) se.status = 'ready';
  const ready = se.status === 'ready';
  const busy = se.status === 'downloading' || se.status === 'preparing';
  panel.classList.toggle('ready', ready);
  panel.hidden = ready; // ready: whole block goes (compact)
  $('scanEmbedTitle').hidden = ready;
  $('scanEmbedNote').hidden = ready;
  $('scanEmbedProgress').hidden = !busy;
  const status = $('scanEmbedStatus');
  status.classList.toggle('error', se.status === 'error');
  if (ready) {
    status.textContent = '';
  } else if (se.status === 'preparing') {
    $('scanEmbedProgressBar').removeAttribute('value'); // indeterminate
    $('scanEmbedProgressText').textContent =
      'Preparing enhanced scanner…';
    status.textContent = '';
  } else if (busy) {
    const bar = $('scanEmbedProgressBar');
    if (se.total > 0) bar.value = Math.min(100, Math.round(100 * se.got / se.total));
    else bar.removeAttribute('value'); // indeterminate until sizes known
    $('scanEmbedProgressText').textContent = se.total > 0
      ? `Downloading… ${Math.round(se.got / 1048576)} of ${Math.round(se.total / 1048576)} MB (${Math.min(100, Math.round(100 * se.got / se.total))}%)`
      : 'Downloading enhanced scanner…';
    status.textContent = '';
  } else if (se.status === 'downloaded') {
    status.textContent = 'Enhanced scanner downloaded — starts on Scan open.';
  } else if (se.status === 'paused') {
    status.textContent = 'Enhanced scanner paused — data saver is on, so the ~55 MB download is waiting. Turn data saver off and reopen Scan to download it.';
  } else if (se.status === 'error') {
    status.textContent = 'Enhanced scanner download didn’t finish. It retries automatically next time you open Scan (Wi-Fi is best).';
  } else {
    status.textContent = 'Preparing enhanced scanner…';
  }
}
let scanEmbedProgressRenderedAt = 0;
function onScanEmbedProgress(...args) {
  // scan-embed.js reports overall byte counts across all files
  // ({overallLoaded, overallTotal}); older per-file shapes still work.
  const se = state.scanEmbed;
  const first = args[0];
  if (first && typeof first === 'object') {
    const got = first.overallLoaded ?? first.loaded ?? first.got ?? first.downloaded ?? first.bytes;
    const total = first.overallTotal ?? first.total ?? first.totalBytes;
    if (Number.isFinite(total) && total > 0) se.total = total;
    if (Number.isFinite(got)) se.got = got;
    else if (Number.isFinite(first.fraction)) se.got = first.fraction * (se.total || 0);
    else if (Number.isFinite(first.percent)) se.got = first.percent / 100 * (se.total || 0);
  } else if (Number.isFinite(first)) {
    if (Number.isFinite(args[1]) && args[1] > 0) { se.got = first; se.total = args[1]; }
    else if (first <= 1) se.got = first * (se.total || 0);
    else se.got = first;
  }
  // Throttle DOM updates: at most ~4/second, plus the final 100%.
  const now = Date.now();
  const complete = se.total > 0 && se.got >= se.total;
  if (!complete && now - scanEmbedProgressRenderedAt < 250) return;
  scanEmbedProgressRenderedAt = now;
  renderScanEmbedPanel();
}
function ensureScanEmbed(activate) {
  // activate=false: background download only (idle after sign-in).
  // activate=true: Scan is open — download if needed, then start the
  // enhanced scanner (the heavy part, deferred until here).
  if (activate) state.scanEmbedActivateWanted = true;
  renderScanEmbedPanel();
  if (!state.user) return Promise.resolve();
  if (state.scanEmbedPromise) return state.scanEmbedPromise;
  if (scanEmbedReady()) {
    state.scanEmbed.status = 'ready';
    renderScanEmbedPanel();
    return Promise.resolve();
  }
  if (!activate && state.scanEmbed.downloaded) {
    if (state.scanEmbed.status !== 'ready') state.scanEmbed.status = 'downloaded';
    renderScanEmbedPanel();
    return Promise.resolve();
  }
  // Data saver pauses the download; an already-downloaded scanner
  // still starts on Scan open (no big transfer left to protect).
  if (scanEmbedDataSaverOn() && !state.scanEmbed.downloaded) {
    state.scanEmbed.status = 'paused';
    renderScanEmbedPanel();
    return Promise.resolve();
  }
  const wasDownloaded = state.scanEmbed.downloaded;
  state.scanEmbed = { status: wasDownloaded ? 'preparing' : 'downloading',
    manifest: state.scanEmbed.manifest, error: null,
    got: wasDownloaded ? state.scanEmbed.total : 0,
    total: state.scanEmbed.total, downloaded: wasDownloaded };
  renderScanEmbedPanel();
  state.scanEmbedPromise = (async () => {
    try {
      if (!window.ScanEmbed || !ScanEmbed.ensureDownloaded || !ScanEmbed.init)
        throw new Error('enhanced scanner module unavailable');
      const manifest = state.scanEmbed.manifest
        || await apiGet('/api/scan-embed/manifest');
      state.scanEmbed.manifest = manifest;
      state.scanEmbed.total = (manifest.totalBytes
        || Object.values(manifest.files || {}).reduce((s, f) => s + (f.bytes || 0), 0))
        + (ScanEmbed.ORT_RUNTIME_BYTES || 0);
      if (state.scanEmbed.downloaded) state.scanEmbed.got = state.scanEmbed.total;
      renderScanEmbedPanel();
      if (!state.scanEmbed.downloaded) {
        const result = await ScanEmbed.ensureDownloaded(manifest, onScanEmbedProgress);
        // deferred = no on-device cache; start phase fetches directly.
        state.scanEmbed.downloaded = Boolean(result && result.downloaded);
        state.scanEmbed.status = 'downloaded';
        renderScanEmbedPanel();
      }
      const wantStart = activate || state.scanEmbedActivateWanted
        || document.body.dataset.page === 'scan';
      if (!wantStart) return; // downloaded; starts when Scan opens
      state.scanEmbed.status = 'preparing';
      renderScanEmbedPanel();
      await ScanEmbed.init(manifest, onScanEmbedProgress);
      if (!scanEmbedReady())
        throw new Error('download finished but enhanced scanner did not start');
      state.scanEmbed.downloaded = true;
      state.scanEmbed.status = 'ready';
      renderScanEmbedPanel();
      // Photos queued while downloading/preparing match now.
      for (const e of state.scan) {
        e.waitingForIndex = false;
        if (!e.card && !e.candidates) identifyScanEntry(e);
      }
      renderScanAlbum();
    } catch (e) {
      state.scanEmbed.status = 'error';
      state.scanEmbed.error = e.message;
      renderScanEmbedPanel();
      renderScanAlbum();
    } finally {
      state.scanEmbedPromise = null;
      state.scanEmbedActivateWanted = false;
    }
  })();
  return state.scanEmbedPromise;
}
/* Number/symbol tie-breaker (scan-ocr.js): reads the card number
   (Tesseract worker) and set-symbol shape from the straightened card
   and re-ranks the scanner's top-5 only on a unique confident read.
   Downloads in the background behind the enhanced scanner (~7 MB,
   data-saver respected), worker starts on Scan open, matches sheet
   shows immediately and re-ranks when the read lands. Never
   auto-adds; weak/absent reads change no order, and the sheet footer
   reports each check on its own line (card number, then set
   symbol/code), so Thomas can see if only one failed to read. */
let scanOcrPromise = null;
function ensureScanOcr(activate) {
  if (!window.ScanOcr || !state.user) return Promise.resolve();
  if (ScanOcr.isReady()) return Promise.resolve();
  if (scanOcrPromise) return scanOcrPromise;
  if (scanEmbedDataSaverOn()) return Promise.resolve();
  scanOcrPromise = (activate ? ScanOcr.init() : ScanOcr.ensureDownloaded())
    .catch(() => { /* silent: tie-breaker is optional, Scan retries */ })
    .finally(() => { scanOcrPromise = null; });
  return scanOcrPromise;
}
async function tieBreakScanEntry(entry, cardCanvas) {
  if (!window.ScanOcr || !cardCanvas || !entry.candidates ||
      entry.candidates.length < 2 || entry.card) return;
  const distinct = new Set(entry.candidates.map((c) => `${c.number}|${c.set_name}`));
  if (distinct.size < 2) return;
  let before = null;
  let partial = null;
  try {
    await ensureScanOcr(true);
    if (!ScanOcr.isReady() || entry.card) return;
    before = entry.candidates;
    entry.tieBreak = 'checking';
    if (state.scanOpenId === entry.id) renderScanSheet(entry);
    const texts = await ScanOcr.readNumberTexts(cardCanvas, before);
    let result = ScanOcr.rerankCandidates(before, { ocrTexts: texts });
    let symbolScores = null;
    partial = ScanOcr.tieBreakReadout(before, { ocrTexts: texts }, result);
    /* Separate number and symbol/code lines (Thomas): the number
       check finishes with OCR, so show its result while the symbol
       check is still running. Symbol matching also runs when the
       number promoted but no set code was read, so the second line
       reports a check that actually happened. */
    if (result.promoted === null || !partial.setCode) {
      if (entry.candidates === before && !entry.card) {
        entry.tieBreak = { ...partial, symbolChecking: true };
        if (state.scanOpenId === entry.id) renderScanSheet(entry);
      }
      symbolScores = await ScanOcr.symbolScoresFor(cardCanvas, before);
      result = ScanOcr.rerankCandidates(before, { ocrTexts: texts, symbolScores });
    }
    if (entry.candidates !== before || entry.card) return; // superseded
    entry.tieBreak = ScanOcr.tieBreakReadout(before,
      { ocrTexts: texts, symbolScores }, result);
    if (result.promoted !== null) {
      entry.candidates = result.order.map((i) => before[i]);
      entry.scanBadges = new Map();
      result.badges.forEach((label, i) =>
        entry.scanBadges.set(before[i].product_id, label));
    }
    renderScanAlbum();
    if (state.scanOpenId === entry.id) renderScanSheet(entry);
  } catch {
    /* A failed read is reported as couldn't-read, not hidden. */
    if (before && entry.candidates === before && !entry.card) {
      entry.tieBreak = partial || { number: null, symbolSet: null,
        symbolUrl: null, setCode: null, setCodeSet: null };
      if (state.scanOpenId === entry.id) renderScanSheet(entry);
    }
  }
}
/* Footer readout under the matches: what the number/symbol check
   read, or that it could not. Enhanced-scanner path only (entry.
   tieBreak is only set there); cleared when a card is chosen. */
function scanTieBreakReadoutHtml(entry) {
  if (entry.card || !entry.tieBreak) return '';
  /* Two separate lines, one per check, so it is obvious when only
     one of number / symbol-or-code fails to read. */
  if (entry.tieBreak === 'checking')
    return '<div class="scan-tiebreak-readout" role="status">' +
      '<p>Card number: checking…</p>' +
      '<p>Set symbol/code: checking…</p></div>';
  const r = entry.tieBreak;
  const number = r.numberChecking
    ? 'Card number: checking…'
    : r.number ? `Card number: ${esc(r.number)}`
      : 'Card number: couldn’t read';
  const symbol = r.symbolChecking
    ? 'Set symbol/code: checking…'
    : r.symbolSet
      ? `Set symbol: ${r.symbolUrl ? `<img src="${esc(r.symbolUrl)}" alt=""> ` : ''}${esc(r.symbolSet)}`
      : r.setCode
        ? `Set code: ${esc(r.setCode)}${r.setCodeSet ? ` (${esc(r.setCodeSet)})` : ''}`
        : 'Set symbol/code: couldn’t read';
  const warning = !r.number && !r.symbolSet && !r.setCode &&
      !r.numberChecking && !r.symbolChecking
    ? '<p>Check the printing before adding.</p>' : '';
  return `<div class="scan-tiebreak-readout" role="status"><p>${number}</p><p>${symbol}</p>${warning}</div>`;
}
function addScanEntry(photoUrl, cropRect) {
  const entry = { id: ++state.scanSeq, photoUrl: photoUrl || null, cropRect: cropRect || null,
    card: null, condition: 'NM', finish: '', candidates: null, confidence: null, identifying: false,
    waitingForIndex: false };
  state.scan.push(entry);
  if (scanMatcherReady()) {
    renderScanAlbum();
    scanStatus(`Photo ${state.scan.length} added — matching on this device…`);
    identifyScanEntry(entry);
  } else {
    // Queue it: matching runs automatically once the index lands.
    entry.waitingForIndex = true;
    renderScanAlbum();
    scanStatus(`Photo ${state.scan.length} added — preparing scanner, matching will start automatically.`);
    ensureScanIndex();
  }
  return entry;
}
function hashScanMatches(img, cropRect) {
  if (!window.ScanMatch || state.scanIndex.status !== 'ready') return null;
  const gray = ScanMatch.photoToGray(img, cropRect);
  // Slim 1-variant index hashes 15 photo crops; augmented index keeps 9.
  const query = state.scanIndex.index.variants === 1
    ? ScanMatch.hashQueryVariants(gray, ScanMatch.CANON_W, ScanMatch.CANON_H)
    : ScanMatch.hashVariants(gray, ScanMatch.CANON_W, ScanMatch.CANON_H);
  const matches = ScanMatch.matchIndex(state.scanIndex.index, query, 5);
  return { matches, confidence: ScanMatch.confidenceFor(matches), source: 'hash' };
}
async function embedScanMatches(img, cropRect) {
  const raw = await ScanEmbed.identify(img, cropRect, { wantCardCanvas: true });
  const seen = new Set();
  const matches = (raw || []).filter((m) => m && Number.isInteger(m.product_id)
    && !seen.has(m.product_id) && seen.add(m.product_id)).slice(0, 5);
  let confidence = null;
  try { confidence = ScanEmbed.confidenceForEmbed(matches); } catch { /* fall through */ }
  if (!confidence || !confidence.label) {
    const top = matches.length ? matches[0].similarity : 0;
    confidence = !matches.length
      ? { level: 'none', label: 'No enhanced match — search by name' }
      : top >= 0.7 ? { level: 'best', label: 'Strong enhanced match' }
      : top >= SCAN_EMBED_MIN_SIMILARITY
        ? { level: 'likely', label: 'Possible enhanced match' }
        : { level: 'unsure', label: 'Not sure — check the matches against your card' };
  }
  return { matches, confidence, source: 'enhanced', cardCanvas: raw.cardCanvas || null };
}
async function identifyScanEntry(entry) {
  // Enhanced primary once downloaded; hash is the instant default and
  // the fallback on enhanced error or a weak similarity. Either way the
  // result is only candidates for the matches sheet — never auto-added,
  // condition/Add-all flow untouched.
  if (!entry.photoUrl || entry.identifying || !scanMatcherReady()) return;
  entry.identifying = true;
  entry.tieBreak = null;
  try {
    const img = window.ScanMatch && ScanMatch.loadPhotoImage
      ? await ScanMatch.loadPhotoImage(entry.photoUrl)
      : await new Promise((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = reject;
          im.src = entry.photoUrl;
        });
    let result = null;
    if (scanEmbedReady()) {
      try {
        const embed = await embedScanMatches(img, entry.cropRect);
        const top = embed.matches.length ? embed.matches[0].similarity : 0;
        const weak = !embed.matches.length || !(top >= SCAN_EMBED_MIN_SIMILARITY)
          || ['unsure', 'none', 'low'].includes(embed.confidence.level);
        result = weak ? (hashScanMatches(img, entry.cropRect)
          || (embed.matches.length ? embed : null)) : embed;
      } catch {
        result = hashScanMatches(img, entry.cropRect);
      }
    }
    if (!result) result = hashScanMatches(img, entry.cropRect);
    if (!result) throw new Error('no scanner available');
    entry.confidence = result.confidence;
    entry.scanSource = result.source;
    const data = await apiGet(`/api/catalogue/cards?ids=${result.matches.map((m) => m.product_id).join(',')}`);
    const score = new Map(result.matches.map((m) => [m.product_id, m]));
    entry.candidates = (data.cards || []).map((c) => ({ ...c,
      scanDistance: score.get(c.product_id)?.distance,
      scanSimilarity: score.get(c.product_id)?.similarity }));
    if (!entry.card && entry.candidates.length) {
      scanStatus(['unsure', 'none', 'low'].includes(entry.confidence?.level)
        ? 'Not sure about that one — check the matches, or retake: fill the yellow corners, tap the card to focus, wait for Sharp, and tilt slightly to kill sleeve glare.'
        : `Possible match: ${entry.candidates[0].name} — tap the scan, then tap the match to confirm.`);
      if (result.cardCanvas) tieBreakScanEntry(entry, result.cardCanvas);
    } else if (!entry.card) {
      scanStatus('No confident match — retake closer and sharper (fill the corners, tap to focus, wait for Sharp, tilt to avoid glare), or search by name.', true);
    }
  } catch (e) {
    entry.candidates = [];
    entry.confidence = { level: 'none', label: 'Scanner could not match this photo — search by name' };
  } finally {
    entry.identifying = false;
    renderScanAlbum();
    if (state.scanOpenId === entry.id) renderScanSheet(entry);
  }
}
/* Per-scan finish (Thomas 2026-12-19, approved mockup): chosen in the
   matches sheet like condition, default pre-selected, no last-used and
   no Add-all batch chooser. '' is the default finish; a named finish is
   the exact prices sub_type. The row only exists when the chosen card
   has more than one finish. */
function scanFinishOptions(card) {
  const finishes = (card && card.finishes) || [];
  return finishes.length > 1 ? finishes : [];
}
/* Finish hint on the match row itself (Thomas 2026-12-19 mockup), so a
   multi-finish card advertises its other finish(es) before it is chosen:
   exactly two finishes names the other one with its Raw price, three or
   more just counts them, single-finish rows show nothing. It is a span
   inside the whole-row choose button, never a separate control. */
function scanFinishHintHtml(card, currentFinish = '') {
  const finishes = scanFinishOptions(card);
  if (!finishes.length) return '';
  if (finishes.length > 2)
    return `<span class="scan-finish-hint">${finishes.length} finishes</span>`;
  const other = finishes.find((f) => (f.finish || '') !== (currentFinish || ''))
    || finishes.find((f) => !f.is_default) || finishes[1];
  const label = other.sub_type || other.finish || 'Default';
  return `<span class="scan-finish-hint">Also: ${esc(label)} ${money(other.market_usd)}</span>`;
}
function scanFinishShortLabel(finish) {
  return { 'Reverse Holofoil': 'Rev Holo', Holofoil: 'Holo' }[finish] || finish;
}
function chooseScanCard(entry, card) {
  // Re-picking a different printing resets finish to its default;
  // re-tapping the chosen card keeps the per-scan finish.
  if (!entry.card || entry.card.product_id !== card.product_id) entry.finish = '';
  entry.card = card;
  entry.tieBreak = null;
}
function scanEntryValue(e) {
  if (!e.card) return null;
  const raw = finishPrice(e.card, e.finish || '');
  return raw == null ? null : raw * CONDITION_FACTOR[e.condition];
}
/* Add-all groups: duplicates stack per product + finish, conditions
   counted inside each group. */
function scanAdditions(scan) {
  const additions = new Map();
  for (const e of scan) {
    const finish = e.finish || '';
    const key = `${e.card.product_id}|${finish}`;
    if (!additions.has(key)) additions.set(key, {
      productId: e.card.product_id, finish,
      counts: Object.fromEntries(CONDITIONS.map((c) => [c, 0])) });
    additions.get(key).counts[e.condition] += 1;
  }
  return [...additions.values()];
}
function scanSuggested(e) {
  return !e.card && e.candidates && e.candidates.length ? e.candidates[0] : null;
}
function renderScanAlbum() {
  const album = $('scanAlbum');
  if (!state.scan.length) {
    album.innerHTML = '<span class="scan-album-empty">Scanned cards land here. Tap one to check its match.</span>';
  } else {
    album.innerHTML = state.scan.map((e, i) => {
      const suggested = scanSuggested(e);
      const shown = e.card || suggested;
      return `<span class="scan-album-slot">
      <button type="button" class="scan-album-item ${state.scanOpenId === e.id ? 'selected' : ''} ${suggested ? 'suggested' : ''}"
        data-action="open-scan-entry" data-id="${e.id}"
        aria-label="Scan ${i + 1}: ${e.card ? esc(e.card.name) : suggested ? `possible match ${esc(suggested.name)} — tap to confirm` : 'unidentified — tap to identify'}">
        <span class="scan-album-num">${i + 1}</span>
        ${shown ? thumbImg(shown, '')
          : `<span class="scan-unidentified">${e.photoUrl ? `<img src="${esc(e.photoUrl)}" alt="">` : '?'}</span>`}
        ${suggested ? '<span class="scan-suggested-badge" title="Unconfirmed suggestion">?</span>' : ''}
        ${e.condition !== 'NM' ? `<span class="scan-album-condition">${e.condition}</span>` : ''}
        ${e.card && e.finish ? `<span class="scan-album-finish${e.condition !== 'NM' ? ' above-condition' : ''}" title="${esc(e.finish)}">${esc(scanFinishShortLabel(e.finish))}</span>` : ''}
        <span class="scan-album-price">${e.card ? money(scanEntryValue(e))
          : suggested ? `${money(suggested.market_usd * CONDITION_FACTOR[e.condition])} ?`
          : e.identifying ? 'Matching…' : e.waitingForIndex ? 'Preparing…' : 'Tap to identify'}</span>
      </button>
      <button type="button" class="scan-album-remove" data-action="remove-scan-entry" data-id="${e.id}"
        aria-label="Remove scan ${i + 1}"><span>×</span></button>
    </span>`;
    }).join('');
  }
  const total = state.scan.reduce((s, e) => s + (scanEntryValue(e) || 0), 0);
  $('scanTotal').innerHTML = `Total - <span class="scan-total-value">${money(total)}</span>`;
  $('scanResetBtn').disabled = !state.scan.length;
  $('scanAddAllBtn').disabled = !state.scan.length;
}
function openScanEntry(id) {
  const entry = state.scan.find((e) => e.id === id);
  if (!entry) return;
  state.scanOpenId = id;
  state.scanResults = entry.card ? [entry.card] : [];
  renderScanAlbum();
  renderScanSheet(entry);
  $('scanSheet').hidden = false;
  $('scanSheet').classList.add('open');
  $('scanSheetBackdrop').classList.add('open');
  if (!entry.card && !entry.candidates) {
    if (scanMatcherReady()) identifyScanEntry(entry);
    else { entry.waitingForIndex = true; renderScanAlbum(); renderScanSheet(entry); ensureScanIndex(); }
  }
}
function closeScanSheet() {
  state.scanOpenId = null;
  $('scanSheet').classList.remove('open');
  $('scanSheet').hidden = true;
  $('scanSheetBackdrop').classList.remove('open');
  renderScanAlbum();
}
function renderScanSheet(entry) {
  const idx = state.scan.indexOf(entry);
  $('scanMatchesHeading').textContent = `Scan ${idx + 1}`;
  $('scanConditionWrap').hidden = false;
  document.querySelectorAll('[data-scan-condition]').forEach((b) =>
    b.setAttribute('aria-checked', String(b.dataset.scanCondition === entry.condition)));
  const val = scanEntryValue(entry);
  $('scanConditionNote').textContent = entry.card && entry.condition !== 'NM'
    ? `${CONDITION_NAME[entry.condition]} estimate: ${moneyText(val)} (${Math.round(CONDITION_FACTOR[entry.condition] * 100)}% of ${entry.finish ? `${entry.finish} ` : ''}Raw).`
    : '';
  $('scanConditionNote').hidden = !$('scanConditionNote').textContent;
  // Finish row under Condition, only for a chosen multi-finish card.
  const finishOptions = scanFinishOptions(entry.card);
  if (entry.finish && !finishOptions.some((f) => (f.finish || '') === entry.finish))
    entry.finish = '';
  $('scanFinishWrap').hidden = !finishOptions.length;
  $('scanFinishChooser').innerHTML = finishOptions.map((f) => {
    const finish = f.finish || '';
    const label = f.sub_type || 'Default';
    return `<button type="button" role="radio" aria-checked="${finish === (entry.finish || '')}"
      data-action="scan-finish" data-finish="${esc(finish)}"
      aria-label="${esc(label)} finish, Raw ${moneyText(f.market_usd)}">${esc(label)} · ${money(f.market_usd)}</button>`;
  }).join('');
  const photo = $('scanEntryPhoto');
  if (entry.photoUrl) { photo.hidden = false; $('scanEntryPhotoImg').src = entry.photoUrl; }
  else photo.hidden = true;
  const candidates = entry.candidates || [];
  const candidateHtml = entry.identifying
    ? '<p class="statistics-empty">Matching on this device…</p>'
    : entry.waitingForIndex
      ? '<p class="statistics-empty">Preparing scanner… matching starts automatically. Name search below works meanwhile.</p>'
    : candidates.length
      ? scanResultsHtml(entry, candidates, true)
      : entry.candidates
        ? `<p class="statistics-empty">${esc(entry.confidence ? entry.confidence.label : 'No scanner match — search by name.')}</p>
           <p class="statistics-empty">Retake tips: fill the yellow corners, tap the card to focus, wait for the Sharp label, plain background, and tilt a sleeved/toploader card slightly so light does not bounce into the lens.</p>`
        : '';
  $('scanMatches').innerHTML = `
    <div id="scanCandidates">${candidateHtml}</div>
    <div class="scan-search-row">
      <input id="scanSearchInput" type="search" placeholder="Name, set, number — e.g. Dragonite promo" autocomplete="off"
        value="${entry.card ? esc(entry.card.name) : ''}" aria-label="Search catalogue by card name">
    </div>
    <div id="scanResults">${scanResultsHtml(entry, state.scanResults)}</div>
    ${scanTieBreakReadoutHtml(entry)}`;
  $('scanNone').hidden = !(state.scanResults.length || candidates.length);
  const input = $('scanSearchInput');
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); runScanSearch(); } });
}
function scanResultsHtml(entry, list, isCandidate) {
  if (!list || !list.length) return '';
  return list.map((c, i) => {
    const chosen = entry.card && entry.card.product_id === c.product_id;
    // The whole match row is the choose control (Thomas 2026-12-19);
    // "Use this" stays as the visual affordance inside it, as a span so
    // there is exactly one interactive element / one trigger per row.
    const shownRaw = chosen ? finishPrice(c, entry.finish || '') : c.market_usd;
    const shownVariant = chosen && entry.finish ? entry.finish : '';
    return `<button type="button" class="scan-match ${chosen ? 'chosen' : ''} ${chosen || (isCandidate && i === 0) ? 'best' : ''}"
        data-action="scan-use" data-id="${c.product_id}" aria-pressed="${chosen}"
        aria-label="${chosen ? 'Chosen' : 'Use'} ${esc(c.name)}${c.number ? ` number ${esc(c.number)}` : ''}${c.set_name ? ` from ${esc(c.set_name)}` : ''}">
      ${thumbImg(c)}
      <span class="scan-match-main"><span class="catalogue-name">${esc(c.name)}</span>
        <span class="catalogue-sub">${setSymbol(c.symbol_url)}<span>${esc([c.set_name, c.number ? `#${c.number}` : '', shownVariant || ''].filter(Boolean).join(' · '))}</span></span>
        <span class="scan-market-price"><span>Raw</span><strong>${money(shownRaw)}</strong></span>
        ${chosen ? '' : scanFinishHintHtml(c)}</span>
      <span class="scan-match-side">
        ${isCandidate && entry.scanBadges && entry.scanBadges.get(c.product_id) ? `<span class="scan-tiebreak-badge">${esc(entry.scanBadges.get(c.product_id))}</span>` : ''}
        ${isCandidate && i === 0 && entry.confidence ? `<span class="scan-confidence">${esc(entry.confidence.label)}</span>` : ''}
        <span class="scan-use-btn" aria-hidden="true">${chosen ? '✓ Chosen' : 'Use this'}</span>
      </span></button>`;
  }).join('');
}
async function runScanSearch() {
  const entry = state.scan.find((e) => e.id === state.scanOpenId);
  const q = $('scanSearchInput').value.trim();
  if (!entry || !q) { $('scanMatchStatus').textContent = 'Type the card name to search.'; return; }
  $('scanMatchStatus').textContent = 'Searching…';
  try {
    const params = new URLSearchParams({ q, limit: 24 });
    if (state.currentId) params.set('portfolioId', state.currentId);
    const data = await apiGet(`/api/catalogue/search?${params}`);
    state.scanResults = data.cards || [];
    $('scanResults').innerHTML = scanResultsHtml(entry, state.scanResults) ||
      '<p class="statistics-empty">No cards match that name — check the spelling on the card.</p>';
    $('scanNone').hidden = !(state.scanResults.length || (entry.candidates || []).length);
    $('scanMatchStatus').textContent = state.scanResults.length
      ? `${state.scanResults.length} possible match${state.scanResults.length === 1 ? '' : 'es'}.`
      : '';
  } catch (e) { $('scanMatchStatus').textContent = e.message; }
}
/* In-page camera: ask for a high-resolution rear stream and continuous
   autofocus where the browser exposes it (Chrome/Android does via
   MediaTrackCapabilities; Safari largely does not, hence graceful
   fallbacks everywhere). Thomas's first test was blurry because the old
   constraint set ({facingMode} only) often yields a 640x480 stream with
   no focus control at all. */
async function applyCameraFocus(track, mode, point) {
  if (!track || !track.applyConstraints) return false;
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const advanced = {};
  if (mode && Array.isArray(caps.focusMode) && caps.focusMode.includes(mode))
    advanced.focusMode = mode;
  if (point && caps.pointsOfInterest)
    advanced.pointsOfInterest = [point];
  if (!Object.keys(advanced).length) return false;
  try { await track.applyConstraints({ advanced: [advanced] }); return true; }
  catch { return false; }
}
function cameraFocusHint(track) {
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous'))
    return caps.pointsOfInterest
      ? 'Continuous focus on — tap the card to focus there.'
      : 'Continuous focus on.';
  if (caps.pointsOfInterest) return 'Tap the card to focus.';
  return 'If it looks blurry, move the phone back a little and hold steady — or use Use phone camera app, which focuses best.';
}
async function startCamera(opts = {}) {
  if (state.cameraStream || state.cameraStarting) return; // already on / starting
  if (opts.auto && state.cameraAutoOff) return; // cancelled/denied this visit
  if (!opts.auto) state.cameraAutoOff = false; // manual Open camera re-arms
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    state.cameraAutoOff = true;
    $('scanActions')?.classList.toggle('scan-fallback-large', true);
    scanStatus('In-page camera is not available here — use Use phone camera app or Upload a photo.', true);
    return;
  }
  const token = {};
  state.cameraStartToken = token;
  state.cameraStarting = true;
  const stale = () => state.cameraStartToken !== token
    || document.body.dataset.page !== 'scan';
  let stream = null;
  try {
    /* Resolution ladder (Thomas, 2026-12-19): ask for 4K first so the
       card — and its number/symbol text — gets as many pixels as the
       phone will give, then step down. `ideal` means the browser picks
       the closest mode it has, so most rungs only fire on rejection or
       on a stream that validates badly: too small, a wrong-aspect crop,
       or a frame rate so low the preview/burst would crawl. Permission
       denied never retries (would just re-prompt/fail). */
    const ladder = [
      { width: 3840, height: 2160 },
      { width: 2560, height: 1440 },
      { width: 1920, height: 1080 },
      null, // plain rear camera beats no camera
    ];
    const streamUsable = (candidate) => {
      const t = candidate.getVideoTracks()[0];
      const set = t && t.getSettings ? t.getSettings() : {};
      if (!set.width || !set.height) return true; // can't judge; accept
      const long = Math.max(set.width, set.height);
      const aspect = long / Math.min(set.width, set.height);
      if (long < 1280) return false;
      if (aspect < 1.2 || aspect > 2.1) return false; // odd crop
      if (set.frameRate && set.frameRate < 15) return false; // too slow
      return true;
    };
    let lastError = null;
    for (let i = 0; i < ladder.length && !stream; i++) {
      const rung = ladder[i];
      try {
        const candidate = await navigator.mediaDevices.getUserMedia({
          video: rung ? {
            facingMode: { ideal: 'environment' },
            width: { ideal: rung.width }, height: { ideal: rung.height },
            aspectRatio: { ideal: 16 / 9 },
            frameRate: { ideal: 30 },
          } : { facingMode: 'environment' },
          audio: false,
        });
        if (stale()) { candidate.getTracks().forEach((t) => t.stop()); return; }
        if (rung && i < ladder.length - 1 && !streamUsable(candidate)) {
          candidate.getTracks().forEach((t) => t.stop());
          continue;
        }
        stream = candidate;
      } catch (e) {
        if (stale() || (e && e.name === 'NotAllowedError')) throw e;
        lastError = e;
      }
    }
    if (!stream) throw lastError || new Error('camera unavailable');
    if (stale()) { // left Scan / cancelled while the prompt was up
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    $('scanActions')?.classList.toggle('scan-fallback-large', false);
    state.cameraStream = stream;
    const video = $('scanVideo');
    video.srcObject = stream;
    video.hidden = false;
    $('scanPlaceholder').hidden = true;
    $('scanStartCamera').hidden = true;
    $('scanCameraControls').hidden = false;
    const track = stream.getVideoTracks()[0] || null;
    state.cameraTrack = track;
    state.cameraTorchOn = false;
    const caps = track && track.getCapabilities ? track.getCapabilities() : {};
    // Continuous focus/exposure/white-balance where supported.
    const advanced = {};
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous'))
      advanced.focusMode = 'continuous';
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous'))
      advanced.exposureMode = 'continuous';
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous'))
      advanced.whiteBalanceMode = 'continuous';
    if (track && Object.keys(advanced).length) {
      try { await track.applyConstraints({ advanced: [advanced] }); } catch { /* keep defaults */ }
    }
    if (stale()) { stopCamera(); return; }
    const torchBtn = $('scanTorch');
    // Reserve the torch slot when unsupported so Take photo stays centred.
    torchBtn.classList.toggle('scan-btn-invisible', !caps.torch);
    torchBtn.disabled = !caps.torch;
    torchBtn.setAttribute('aria-pressed', 'false');
    await video.play().catch(() => {});
    if (stale()) { stopCamera(); return; }
    const settings = track && track.getSettings ? track.getSettings() : {};
    const res = settings.width && settings.height ? ` (${settings.width}×${settings.height})` : '';
    scanStatus(`Fill the yellow corners${res} · tap to focus · wait for Sharp.`);
    startSharpnessMeter();
  } catch (e) {
    if (!stale()) {
      // Denied/unavailable: plain error, manual buttons stay as fallback,
      // and auto-start does not retry until the next Scan entry.
      state.cameraAutoOff = true;
      $('scanStartCamera').hidden = false;
      $('scanActions')?.classList.toggle('scan-fallback-large', true);
      scanStatus('Camera could not be opened — use Use phone camera app or Upload a photo instead.', true);
    }
  } finally {
    if (state.cameraStartToken === token) {
      state.cameraStartToken = null;
      state.cameraStarting = false;
    }
  }
}
/* Auto-open on Scan entry (Thomas, 2026-12-18). First visit triggers the
   browser permission prompt; once granted it just opens. Cancel or a
   denial suppresses auto-open for the rest of that visit only. */
function autoStartCamera() {
  if (!state.user || document.body.dataset.page !== 'scan') return;
  startCamera({ auto: true });
}
function cancelCamera() {
  state.cameraAutoOff = true;
  stopCamera();
  scanStatus('Camera closed. Tap Open camera to reopen it.');
}
function leaveScanCamera() {
  stopCamera();
  state.cameraAutoOff = false; // next Scan entry auto-opens again
}
function stopCamera() {
  state.cameraStartToken = null; // drop any in-flight getUserMedia result
  state.cameraStarting = false;
  state.cameraCapturing = false;
  stopSharpnessMeter();
  if (state.cameraStream) state.cameraStream.getTracks().forEach((t) => t.stop());
  state.cameraStream = null;
  state.cameraTrack = null;
  state.cameraTorchOn = false;
  $('scanVideo').hidden = true;
  $('scanVideo').srcObject = null;
  $('scanPlaceholder').hidden = false;
  $('scanStartCamera').hidden = false;
  $('scanCameraControls').hidden = true;
  $('scanFocusRing').hidden = true;
}
/* Tap-to-focus: pointsOfInterest in normalized frame coordinates where
   supported; a single-shot focus there, then back to continuous. The
   ring shows where you tapped even when the browser can't act on it. */
async function tapToFocus(ev) {
  if (!state.cameraStream) return;
  const stage = $('scanStage').getBoundingClientRect();
  const x = (ev.clientX - stage.left) / stage.width;
  const y = (ev.clientY - stage.top) / stage.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  const ring = $('scanFocusRing');
  ring.style.left = `${x * 100}%`;
  ring.style.top = `${y * 100}%`;
  ring.hidden = false;
  ring.style.animation = 'none';
  void ring.offsetWidth; // restart pulse
  ring.style.animation = '';
  clearTimeout(ring._hideTimer);
  ring._hideTimer = setTimeout(() => { ring.hidden = true; }, 1200);
  const track = state.cameraTrack;
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  if (!caps.pointsOfInterest) return;
  const focused = await applyCameraFocus(track, 'single-shot', { x, y });
  if (focused) {
    scanStatus('Focusing there — hold steady until the label says Sharp.');
    setTimeout(() => { applyCameraFocus(track, 'continuous'); }, 900);
  }
}
async function toggleTorch() {
  const track = state.cameraTrack;
  if (!track) return;
  const next = !state.cameraTorchOn;
  try {
    await track.applyConstraints({ advanced: [{ torch: next }] });
    state.cameraTorchOn = next;
    $('scanTorch').setAttribute('aria-pressed', String(next));
    scanStatus(next
      ? 'Torch on — angle the card slightly so the light does not bounce straight back into the lens.'
      : 'Torch off.');
  } catch {
    scanStatus('Torch is not available in this browser.', true);
  }
}
/* Live sharpness meter: gradient energy inside the guide, sampled a few
   times a second on a 100x140 downscale (cheap). Tells Thomas when the
   card is actually in focus instead of guessing from the preview. */
function sharpnessScore(video) {
  const crop = guideCropRect(video);
  if (!crop || !window.ScanMatch) return null;
  const canvas = sharpnessScore._canvas || (sharpnessScore._canvas = document.createElement('canvas'));
  canvas.width = ScanMatch.CANON_W; canvas.height = ScanMatch.CANON_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height);
  const gray = ScanMatch.imageDataToGray(ctx.getImageData(0, 0, canvas.width, canvas.height));
  return ScanMatch.sharpness ? ScanMatch.sharpness(gray, canvas.width, canvas.height) : null;
}
function startSharpnessMeter() {
  stopSharpnessMeter();
  const el = $('scanSharpness');
  const tick = () => {
    const video = $('scanVideo');
    if (!state.cameraStream || video.hidden || !video.videoWidth) return;
    const score = sharpnessScore(video);
    if (score == null) { el.hidden = true; return; }
    el.hidden = false;
    if (score >= 10.5) {
      el.textContent = 'Sharp — take the photo';
      el.className = 'scan-sharpness sharp';
    } else if (score >= 7.5) {
      el.textContent = 'Almost — hold steady, tap the card to focus';
      el.className = 'scan-sharpness';
    } else {
      el.textContent = 'Blurry — tap the card, move back a little, add light';
      el.className = 'scan-sharpness blurry';
    }
  };
  tick();
  state.sharpnessTimer = setInterval(tick, 350);
}
function stopSharpnessMeter() {
  if (state.sharpnessTimer) clearInterval(state.sharpnessTimer);
  state.sharpnessTimer = null;
  const el = $('scanSharpness');
  if (el) el.hidden = true;
}
function guideCropRect(video) {
  // Map the yellow-corner guide (CSS pixels over the video element) into
  // video-frame pixels, accounting for object-fit: cover cropping.
  try {
    const guide = $('scanGuide').getBoundingClientRect();
    const box = video.getBoundingClientRect();
    const scale = Math.max(box.width / video.videoWidth, box.height / video.videoHeight);
    const offX = (box.width - video.videoWidth * scale) / 2;
    const offY = (box.height - video.videoHeight * scale) / 2;
    const x = (guide.left - box.left - offX) / scale;
    const y = (guide.top - box.top - offY) / scale;
    const w = guide.width / scale, h = guide.height / scale;
    if (!(w > 40 && h > 40)) return null;
    return { x: Math.max(0, x), y: Math.max(0, y),
      w: Math.min(w, video.videoWidth), h: Math.min(h, video.videoHeight) };
  } catch { return null; }
}
/* Sharpest-frame burst (Thomas, 2026-12-19): on Take photo, sample
   several video frames over ~0.5s, score each inside the guide on the
   cheap 100x140 downscale, and keep only the sharpest full-res frame.
   Memory-safe: at most two full-res canvases exist (best + current),
   losers are released immediately. Burst frames come from the video
   stream; at 1080p+ the guide crop already gives the card more pixels
   than the reader's 700px warp uses, so a single ImageCapture still
   (higher sensor res, but one unchosen instant, often with shutter
   lag) only wins when the stream itself is below 1080p. */
function pickSharpestFrameIndex(scores) {
  let best = -1;
  for (let i = 0; i < scores.length; i++) {
    if (scores[i] != null && (best < 0 || scores[i] > scores[best])) best = i;
  }
  return best;
}
function waitNextVideoFrame(video) {
  // ~90ms between burst frames (6 frames ≈ 0.5s), aligned to a fresh
  // video frame where the browser supports it; never hangs on a stall.
  const started = performance.now();
  return new Promise((resolve) => {
    const finish = () => {
      const wait = Math.max(0, 90 - (performance.now() - started));
      setTimeout(resolve, wait);
    };
    if (video.requestVideoFrameCallback) {
      let done = false;
      const once = () => { if (!done) { done = true; finish(); } };
      video.requestVideoFrameCallback(once);
      setTimeout(once, 160);
    } else {
      finish();
    }
  });
}
async function capturePhoto() {
  const video = $('scanVideo');
  if (!video.videoWidth) { scanStatus('Camera is still starting — try again in a moment.', true); return; }
  if (state.cameraCapturing) return;
  const crop = guideCropRect(video);
  const track = state.cameraTrack;
  const streamLong = Math.max(video.videoWidth, video.videoHeight);
  if (streamLong < 1920 && track && window.ImageCapture) {
    // Low-res stream: a full-sensor still is materially sharper.
    try {
      const blob = await new ImageCapture(track).takePhoto();
      const url = URL.createObjectURL(blob);
      const img = await ScanMatch.loadPhotoImage(url);
      const mapped = crop ? {
        x: crop.x / video.videoWidth * img.naturalWidth,
        y: crop.y / video.videoHeight * img.naturalHeight,
        w: crop.w / video.videoWidth * img.naturalWidth,
        h: crop.h / video.videoHeight * img.naturalHeight,
      } : null;
      addScanEntry(url, mapped);
      return;
    } catch { /* fall through to the burst */ }
  }
  state.cameraCapturing = true;
  const btn = $('scanCapture');
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  scanStatus('Capturing — hold steady…');
  let bestCanvas = null;
  const scores = [];
  try {
    const FRAMES = 6;
    for (let i = 0; i < FRAMES; i++) {
      if (!state.cameraStream || !video.videoWidth) break; // left/cancelled
      const score = sharpnessScore(video);
      scores.push(score);
      if (pickSharpestFrameIndex(scores) === i || !bestCanvas) {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth; canvas.height = video.videoHeight;
        canvas.getContext('2d').drawImage(video, 0, 0);
        if (bestCanvas) { bestCanvas.width = 0; bestCanvas.height = 0; }
        bestCanvas = canvas;
      }
      if (i < FRAMES - 1) await waitNextVideoFrame(video);
    }
  } finally {
    state.cameraCapturing = false;
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
  }
  if (!bestCanvas) { scanStatus('Camera closed before the photo was taken.', true); return; }
  addScanEntry(bestCanvas.toDataURL('image/jpeg', 0.92), crop);
  bestCanvas.width = 0; bestCanvas.height = 0;
}
function handleScanFile(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  addScanEntry(URL.createObjectURL(file));
}
function resetScan(message) {
  for (const e of state.scan) if (e.photoUrl && e.photoUrl.startsWith('blob:')) URL.revokeObjectURL(e.photoUrl);
  state.scan = [];
  state.scanResults = [];
  closeScanSheet();
  renderScanAlbum();
  if (message) scanStatus(message);
}
async function scanAddAll(portfolioId) {
  const unidentified = state.scan.filter((e) => !e.card);
  if (unidentified.length) {
    $('scanAddAllNote').textContent = `${unidentified.length} scan${unidentified.length === 1 ? ' is' : 's are'} still unconfirmed — tap each one in the album and tap its match before adding all. Scanner suggestions are never added automatically.`;
    return false;
  }
  // Aggregate additions per product/finish/condition, merge with the
  // existing holdings of that same finish, and write explicit
  // per-condition quantities. Other finishes stay untouched.
  const additions = scanAdditions(state.scan);
  const data = await apiGet(`/api/portfolios/${portfolioId}/cards`);
  const existingCards = new Map((data.cards || []).map((c) => [c.product_id, c]));
  for (const { productId, finish, counts } of additions) {
    const existingCard = existingCards.get(productId);
    const map = existingCard ? holdingsMap(existingCard, finish)
      : Object.fromEntries(CONDITIONS.map((c) => [c, 0]));
    for (const c of CONDITIONS) map[c] += counts[c];
    await apiPost('/api/holdings/adjust',
      { portfolioId, productId, setConditionQty: map, finish });
  }
  return true;
}

/* ---------- Import ---------- */
function openImport() {
  closeDrawer();
  state.import = { view: 'home', csvText: '', fileName: '', preview: null, source: 'collectr_csv', importId: null,
    showcaseUrl: '', showcase: null, showcaseSelected: new Set(), showcaseIncomplete: null, showcaseError: null };
  renderImport();
  $('importConfirm').hidden = false;
}
function closeImport() { $('importConfirm').hidden = true; }
function importButtons({ back, primary, primaryLabel, primaryDisabled, cancelLabel }) {
  $('importBack').hidden = !back;
  const p = $('importPrimary');
  p.hidden = !primary;
  if (primaryLabel) p.textContent = primaryLabel;
  p.disabled = Boolean(primaryDisabled);
  $('importCancel').textContent = cancelLabel || 'Cancel';
}
/* Showcase portfolio picker. The first POST /api/import/showcase (no
   portfolioIds) lists every public portfolio with counts; Continue
   re-calls with the ticked portfolioIds and only then renders the
   preview/confirm flow. A 502 showcase_incomplete on the first call
   still carries per-portfolio summaries, so the picker can show
   truncated portfolios disabled (read vs expected) while complete
   Pokemon portfolios stay importable; a 502 on the Continue re-call
   is terminal — incomplete view, CSV fallback, no confirm. */
function showcaseGames(p) {
  if (Array.isArray(p.games) && p.games.length) return p.games;
  return p.game && p.game !== 'Mixed' ? [p.game] : [];
}
function showcaseIsPokemon(p) {
  return showcaseGames(p).some((g) => /^pok[eé]mon$/i.test(String(g).trim()));
}
function showcaseImportable(p) {
  // Truncated Pokemon portfolios are importable too: Continue reads them
  // in full in the browser by query-slice union (showcase-slice.js),
  // gated on Collectr's expected total before any preview.
  return (Number(p.rowCount) || 0) > 0 && showcaseIsPokemon(p)
    && (!p.truncated || Number(p.expectedQty) > 0);
}
function showcaseCountsText(p) {
  const rows = Number(p.rowCount) || 0;
  const qty = Number(p.totalQty) || 0;
  let text = `${rows} row${rows === 1 ? '' : 's'} · Total: ${qty}`;
  if (p.expectedQty != null) text += ` · ${p.expectedQty} expected`;
  const totals = p.totals || {};
  const extras = [];
  if (Number(totals.graded) > 0) extras.push(`${totals.graded} graded`);
  if (Number(totals.sealed) > 0) extras.push(`${totals.sealed} sealed`);
  if (extras.length) text += ` (${extras.join(', ')} — unsupported)`;
  return text;
}
function showcaseSkipReason(p) {
  if (!(Number(p.rowCount) > 0)) return 'Skipped — empty portfolio, nothing to import.';
  if (!showcaseIsPokemon(p)) {
    const games = showcaseGames(p).join(', ') || p.game || 'unknown game';
    return `Skipped at launch — ${games} is not imported yet (Pokemon only).`;
  }
  if (p.truncated) {
    return 'Reads in full on Continue.';
  }
  return '';
}
function showcasePickerSummaryText() {
  const imp = state.import;
  const portfolios = (imp.showcase && imp.showcase.portfolios) || [];
  const importable = portfolios.filter(showcaseImportable);
  const selected = importable.filter((p) => imp.showcaseSelected.has(String(p.id)));
  const rows = selected.reduce((s, p) => s + (Number(p.rowCount) || 0), 0);
  const qty = selected.reduce((s, p) => s
    + (p.truncated && p.expectedQty != null ? Number(p.expectedQty) : Number(p.totalQty) || 0), 0);
  return `<strong>${selected.length} of ${importable.length}</strong> importable portfolio${importable.length === 1 ? '' : 's'} selected`
    + ` · ${rows} row${rows === 1 ? '' : 's'} · Total: ${qty}.`;
}
function showcaseWarningsHtml(warnings) {
  if (!warnings || !warnings.length) return '';
  return `<details class="import-details"><summary>Read details (${warnings.length})</summary>
    <ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>`;
}
function showcasePickerHtml() {
  const imp = state.import;
  const sc = imp.showcase || { portfolios: [] };
  const portfolios = sc.portfolios || [];
  const truncated = portfolios.filter((p) => p.truncated);
  const importable = portfolios.filter(showcaseImportable);
  const banner = sc.incomplete ? `
    <div class="import-note" role="alert">
      <strong>Collectr only allowed a partial server read</strong> — nothing has been imported yet.
      ${truncated.map((p) => `${esc(p.name)}: Total read ${Number(p.totalQty) || 0} of ${p.expectedQty ?? '?'} (${Number(p.rowCount) || 0} rows).`).join(' ')}
      Tick the Pokemon portfolios below and Continue: your browser reads the
      incomplete ones in full by search slices, and a portfolio only imports
      if the full total is found.
      <br><button type="button" class="import-download-btn" data-action="import-door" data-door="csv">Use Collectr PRO CSV instead</button>
    </div>` : '';
  const rows = portfolios.map((p) => {
    const ok = showcaseImportable(p);
    const games = showcaseGames(p);
    const mixed = ok && games.length > 1;
    const meta = [
      showcaseCountsText(p),
      p.default ? 'Default portfolio' : '',
      games.length ? games.join(', ') : '',
      mixed ? 'only Pokemon rows import; other games are reported as skipped' : '',
    ].filter(Boolean).join(' · ');
    const reason = showcaseSkipReason(p);
    return `<label class="${ok ? '' : 'is-disabled'}">
      <input type="checkbox" data-showcase-portfolio="${esc(p.id)}"
        ${ok && imp.showcaseSelected.has(String(p.id)) ? 'checked' : ''} ${ok ? '' : 'disabled'}
        aria-label="Import ${esc(p.name)}">
      <span class="import-portfolio-main"><strong>${esc(p.name)}</strong>
        <span>${esc(meta)}</span>
        ${reason ? `<span>${esc(reason)}</span>` : ''}</span>
    </label>`;
  }).join('');
  return `
    ${imp.pickerError ? `<div class="import-note" role="alert"><strong>Import didn't finish — nothing was imported.</strong> ${esc(imp.pickerError)}</div>` : ''}
    <p>Public portfolios${sc.username ? ` for <strong>@${esc(sc.username)}</strong>` : ''}.
      Tick the Pokemon portfolios to import — other games are shown as skipped, not hidden.</p>
    ${banner}
    <div class="import-picker-tools">
      <button type="button" data-action="showcase-select-all" ${importable.length ? '' : 'disabled'}>Select all</button>
      <button type="button" data-action="showcase-clear" ${importable.length ? '' : 'disabled'}>Clear</button>
    </div>
    <fieldset class="import-portfolio-picker" aria-label="Choose portfolios to import">
      ${rows || '<p class="import-hint">No public portfolios found on that Showcase.</p>'}
    </fieldset>
    <p class="import-picker-summary" id="showcasePickerSummary">${showcasePickerSummaryText()}</p>
    ${showcaseWarningsHtml(sc.warnings)}
    <p class="import-error" id="importError" role="alert"></p>`;
}
function showcaseIncompleteHtml() {
  const inc = state.import.showcaseIncomplete || {};
  const portfolios = inc.portfolios || [];
  const rows = portfolios.map((p) => `<li>
      <span class="import-row-main">${esc(p.name)}</span>
      <span class="import-row-meta">${p.truncated
        ? `Total read ${Number(p.totalQty) || 0} of ${p.expectedQty ?? '?'} (${Number(p.rowCount) || 0} rows) — incomplete`
        : `${showcaseCountsText(p)} — read completely`}</span></li>`).join('');
  return `
    <div class="import-note" role="alert">
      <strong>Showcase read incomplete — nothing was imported.</strong>
      ${esc(inc.message || 'Collectr blocked the full Showcase read, so the selected portfolios could only be read partially.')}
    </div>
    ${rows ? `<div class="import-section"><h3>Read vs expected</h3>
      <ul class="import-rows">${rows}</ul></div>` : ''}
    <p>Use the Collectr PRO CSV door instead for these portfolios, or go back and
      tick only portfolios that read completely. A partial read is never imported.</p>
    <button type="button" class="import-download-btn" data-action="import-door" data-door="csv">Use Collectr PRO CSV instead</button>
    ${showcaseWarningsHtml(inc.warnings)}
    <p class="import-error" id="importError" role="alert"></p>`;
}
function showcaseSlicingHtml() {
  const sl = state.import.slicing || {};
  return `
    <p>Reading <strong>${esc(sl.portfolioName || 'portfolio')}</strong> in full from your
      public Showcase page — Collectr only gives the server the first 30 rows,
      so your browser is collecting the rest by search slices.</p>
    <p class="import-picker-summary" id="showcaseSliceProgress">${esc(sl.progressText || 'Starting…')}</p>
    <p class="import-hint">This can take a minute for a large portfolio.</p>
    <button type="button" class="import-download-btn" data-action="showcase-slice-cancel">Stop reading</button>
    <p class="import-error" id="importError" role="alert"></p>`;
}
/* Query-slice union for the ticked truncated portfolios, then the rows
   go to /api/import/showcase/rows where the server re-checks them
   against a fresh authoritative read before any preview. */
async function runShowcaseSlicing(selected, incompleteData) {
  const imp = state.import;
  const truncated = selected.filter((p) => p.truncated);
  if (typeof ShowcaseSlice === 'undefined') {
    const e = new Error('The import reader did not load — hard-refresh this page '
      + '(Ctrl/Cmd+Shift+R) and try Continue again. Nothing was imported.');
    e.code = 'showcase_slice_missing';
    throw e;
  }
  const profileId = (imp.showcase && imp.showcase.profileId)
    || (incompleteData && incompleteData.profileId)
    || (imp.showcase && imp.showcase.username ? `@${imp.showcase.username}` : null);
  imp.slicing = { cancelled: false, portfolioName: '', progressText: 'Starting…' };
  imp.view = 'showcase-slicing';
  renderImport();
  const clientPortfolios = [];
  const results = [];
  for (const portfolio of truncated) {
    if (imp.slicing.cancelled) break;
    imp.slicing.portfolioName = portfolio.name;
    imp.slicing.progressText = `${portfolio.name}: starting…`;
    renderImport();
    let result;
    try {
      result = await ShowcaseSlice.slicePortfolio({
        profileId,
        portfolioId: portfolio.id,
        expectedQty: portfolio.expectedQty,
        isCancelled: () => imp.slicing.cancelled,
        onProgress: ({ slicesUsed, copiesFound, expectedQty }) => {
          const el = $('showcaseSliceProgress');
          if (el) {
            el.textContent = `${portfolio.name}: Total found ${copiesFound} of ${expectedQty}`
              + ` · ${slicesUsed} search slice${slicesUsed === 1 ? '' : 's'} read`;
          }
        },
      });
    } catch (e) {
      result = { rows: [], totalQty: 0, complete: false, slicesUsed: 0, error: e.message };
    }
    results.push({ portfolio, result });
    if (result.complete) clientPortfolios.push({ id: portfolio.id, rows: result.rows });
  }
  if (imp.slicing.cancelled) {
    imp.pickerError = 'Reading stopped before the full total was found, so nothing was imported. Tick portfolios and press Continue to try again.';
    imp.view = 'showcase-picker';
    renderImport();
    return;
  }
  const incomplete = results.filter(({ result }) => !result.complete);
  if (incomplete.length) {
    imp.showcaseIncomplete = {
      message: 'Your browser could not read '
        + incomplete.map(({ portfolio, result }) =>
          `"${portfolio.name}" in full (Total found ${result.totalQty} of ${portfolio.expectedQty}`
            + `${result.error ? `; reader error: ${result.error}` : ''})`).join(', ')
        + ', so nothing was imported. A partial read is never imported.',
      portfolios: selected.map((p) => {
        const found = results.find(({ portfolio }) => portfolio.id === p.id);
        return found
          ? { ...p, totalQty: found.result.totalQty, rowCount: found.result.rows.length, truncated: true }
          : p;
      }),
      warnings: (incompleteData && incompleteData.warnings) || [],
    };
    imp.view = 'showcase-incomplete';
    renderImport();
    return;
  }
  const data = await apiPost('/api/import/showcase/rows', {
    url: imp.showcaseUrl,
    portfolioIds: selected.map((p) => p.id),
    portfolios: clientPortfolios,
  });
  imp.preview = { counts: data.counts || {}, preview: data.preview || [],
    warnings: data.warnings || [], skippedPortfolios: data.skippedPortfolios || [] };
  imp.source = 'collectr_showcase';
  await enrichAmbiguousCandidates(imp.preview.preview);
  imp.view = 'preview';
  renderImport();
}
function renderImport() {
  const imp = state.import;
  const body = $('importBody');
  if (imp.view === 'home') {
    body.innerHTML = `<div class="import-source-options">
        <button type="button" class="import-source-btn" data-action="import-door" data-door="showcase">
          <strong>Collectr Showcase link</strong>
          <span>Paste your public Showcase profile link (no PRO needed) and choose which portfolios to import.</span></button>
        <button type="button" class="import-source-btn" data-action="import-door" data-door="csv">
          <strong>Collectr PRO CSV</strong>
          <span>Upload a CSV export. Graded and sealed rows are reported as unsupported, not imported.</span></button>
      </div>`;
    importButtons({ back: false, primary: false });
  } else if (imp.view === 'csv') {
    body.innerHTML = `<label class="import-field">Collectr PRO CSV file
        <input id="importCsvFile" type="file" accept=".csv,text/csv"></label>
      <p class="import-hint">${imp.fileName ? `Selected: ${esc(imp.fileName)}` : 'The file is read here and matched against the catalogue — nothing is imported yet.'}</p>
      <p class="import-error" id="importError" role="alert"></p>`;
    $('importCsvFile').addEventListener('change', async (ev) => {
      const file = ev.target.files[0];
      if (!file) return;
      imp.csvText = await file.text();
      imp.fileName = file.name;
      renderImport();
    });
    importButtons({ back: true, primary: true, primaryLabel: 'Preview import', primaryDisabled: !imp.csvText });
  } else if (imp.view === 'showcase') {
    body.innerHTML = `<label class="import-field">Collectr Showcase link or username
        <input id="importShowcaseUrl" type="text" placeholder="https://app.getcollectr.com/showcase/profile/@you" autocomplete="off" value="${esc(imp.showcaseUrl)}"></label>
      <p class="import-hint">Only public portfolios can be read. You'll choose which portfolios to import next;
        Pokémon portfolios import at launch, other games are shown as skipped.</p>
      <p class="import-error" id="importError" role="alert">${esc(imp.showcaseError ? imp.showcaseError.message : '')}</p>
      ${imp.showcaseError && imp.showcaseError.fallback === 'collectr_csv'
        ? '<button type="button" class="import-download-btn" data-action="import-door" data-door="csv">Use Collectr PRO CSV instead</button>' : ''}`;
    $('importShowcaseUrl').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); importPrimary(); }
    });
    importButtons({ back: true, primary: true, primaryLabel: 'Find portfolios' });
  } else if (imp.view === 'showcase-picker') {
    body.innerHTML = showcasePickerHtml();
    importButtons({ back: true, primary: true, primaryLabel: 'Continue',
      primaryDisabled: !imp.showcaseSelected.size });
  } else if (imp.view === 'showcase-slicing') {
    body.innerHTML = showcaseSlicingHtml();
    importButtons({ back: false, primary: false });
  } else if (imp.view === 'showcase-incomplete') {
    body.innerHTML = showcaseIncompleteHtml();
    // No primary button: a partial read can never be confirmed.
    importButtons({ back: true, primary: false });
  } else if (imp.view === 'preview') {
    body.innerHTML = importPreviewHtml();
    importButtons({ back: true, primary: true, primaryLabel: 'Confirm import' });
  } else if (imp.view === 'done') {
    body.innerHTML = `<p>${esc(imp.doneMessage || 'Import complete.')}</p>
      ${imp.importId != null ? `<div class="import-undo-row">
        <button type="button" data-action="import-undo">Undo this import</button>
        <span class="import-hint">Undo restores quantities to what they were before.</span></div>` : ''}
      <p class="import-error" id="importError" role="alert"></p>`;
    importButtons({ back: false, primary: false, cancelLabel: 'Close' });
  }
}
function importRowLabel(row) {
  return [row.name, row.set, row.number ? `#${row.number}` : '', row.variant || ''].filter(Boolean).join(' · ');
}
function importPreviewHtml() {
  const { counts, preview } = state.import.preview;
  const by = (s) => preview.filter((p) => p.status === s);
  const matched = by('matched'), ambiguous = by('ambiguous'),
    unmatched = by('unmatched'), unsupported = by('unsupported');
  const portfolios = [...new Set(preview.map((p) => p.row.portfolio || 'Imported portfolio'))];
  const list = (rows, meta) => rows.length
    ? `<ul class="import-rows">${rows.slice(0, 50).map((p) => `<li>
        <span class="import-row-main">${esc(importRowLabel(p.row))}</span>
        <span class="import-row-meta">${esc(meta(p))}</span></li>`).join('')}</ul>
       ${rows.length > 50 ? `<p class="import-hint">…and ${rows.length - 50} more.</p>` : ''}`
    : '<p class="import-hint">None.</p>';
  return `
    <div class="import-summary">
      <div><span>Matched</span><b>${counts.matched || 0}</b></div>
      <div><span>Needs a pick</span><b>${counts.ambiguous || 0}</b></div>
      <div><span>Unmatched</span><b>${counts.unmatched || 0}</b></div>
      <div><span>Unsupported</span><b>${counts.unsupported || 0}</b></div>
    </div>
    <p class="import-note">Check this preview before confirming — <strong>nothing has been written yet</strong>.
    ${portfolios.length ? `Portfolios keep their source names: ${portfolios.map(esc).join(', ')}.` : ''}</p>
    ${(state.import.preview.warnings || []).length
      ? `<div class="import-note" role="alert">${state.import.preview.warnings.map(esc).join('<br>')}</div>` : ''}
    ${(state.import.preview.skippedPortfolios || []).length
      ? `<div class="import-section"><h3>Skipped portfolios</h3>
        <ul class="import-rows">${state.import.preview.skippedPortfolios.map((p) => `<li>
          <span class="import-row-main">${esc(p.name)}</span>
          <span class="import-row-meta">${p.skippedRows} of ${p.rowCount} rows skipped at launch${p.game ? ` (${esc(p.game)})` : ''} — Pokemon only</span></li>`).join('')}</ul></div>` : ''}
    <fieldset class="import-choice"><legend>Destination</legend>
      <label><input type="radio" name="importMode" value="add" checked>
        <span><strong>Add</strong> to portfolios with those names (creating them if needed), keeping what is already there. Duplicates stack.</span></label>
      <label><input type="radio" name="importMode" value="replace">
        <span><strong>Replace</strong> portfolios with those names — their current cards are removed first.</span></label>
    </fieldset>
    ${ambiguous.length ? `<div class="import-section"><h3>Needs a pick (${ambiguous.length})</h3>
      <div class="import-ambiguous">${ambiguous.map((p) => {
        const idx = preview.indexOf(p);
        const options = (p.candidates || []).map((c) => {
          const id = typeof c === 'object' ? (c.product_id ?? c.productId) : c;
          const label = typeof c === 'object' && c.name
            ? [c.name, c.set_name || c.setName, c.number ? `#${c.number}` : '', c.variant || ''].filter(Boolean).join(' · ')
            : `Catalogue card #${id}`;
          return `<option value="${id}">${esc(label)}</option>`;
        }).join('');
        return `<div class="import-ambiguous-row"><p><strong>${esc(importRowLabel(p.row))}</strong>
          <span class="import-row-meta">×${p.row.qty || 1} · ${esc(p.row.condition || 'NM')}</span></p>
          <select data-ambiguous-index="${idx}" aria-label="Pick the matching card for ${esc(p.row.name)}">
            <option value="">Skip this row</option>${options}</select></div>`;
      }).join('')}</div></div>` : ''}
    <div class="import-section"><h3>Matched (${matched.length})</h3>
      ${list(matched, (p) => `×${p.row.qty || 1} · ${p.row.condition || 'NM'}${p.finish ? ` · ${p.finish}` : ''}${p.warning ? ` · ⚠ ${p.warning}` : ''} → ${p.row.portfolio || 'Imported portfolio'}`)}</div>
    ${unmatched.length ? `<div class="import-section"><h3>Unmatched (${unmatched.length})</h3>
      ${list(unmatched, () => 'not imported')}</div>` : ''}
    ${unsupported.length ? `<div class="import-section"><h3>Unsupported (${unsupported.length})</h3>
      ${list(unsupported, (p) => p.reason || 'not imported')}</div>` : ''}
    <p class="import-error" id="importError" role="alert"></p>`;
}
async function enrichAmbiguousCandidates(preview) {
  // Candidates may arrive as bare product ids; fetch names so picks are readable.
  const ids = new Set();
  for (const p of preview) for (const c of p.candidates || []) {
    if (typeof c !== 'object') ids.add(c);
  }
  const details = new Map();
  await Promise.all([...ids].slice(0, 60).map(async (id) => {
    try { const d = await apiGet(`/api/cards/${id}`); details.set(id, d.card); } catch { /* keep id label */ }
  }));
  for (const p of preview) {
    p.candidates = (p.candidates || []).map((c) =>
      typeof c === 'object' ? c : (details.get(c) || c));
  }
}
async function importPrimary() {
  const imp = state.import;
  const err = (m) => { const e = $('importError'); if (e) e.textContent = m; };
  try {
    if (imp.view === 'csv') {
      $('importPrimary').disabled = true;
      const data = await apiPost('/api/import/preview', { source: 'collectr_csv', csv: imp.csvText });
      imp.preview = { counts: data.counts || {}, preview: data.preview || [],
        warnings: data.warnings || [] };
      imp.source = 'collectr_csv';
      await enrichAmbiguousCandidates(imp.preview.preview);
      imp.view = 'preview';
      renderImport();
    } else if (imp.view === 'showcase') {
      // First call: list the public portfolios for the picker. The
      // preview in this response (all portfolios) is deliberately not
      // shown — Continue re-reads only the ticked portfolios.
      const url = $('importShowcaseUrl').value.trim();
      if (!url) { err('Paste your Showcase link or username first.'); return; }
      imp.showcaseUrl = url;
      imp.showcaseError = null;
      $('importPrimary').disabled = true;
      $('importPrimary').textContent = 'Reading Showcase…';
      try {
        const data = await apiPost('/api/import/showcase', { url });
        imp.showcase = { username: data.username, profileId: data.profileId, source: data.source,
          complete: data.complete !== false, incomplete: false,
          portfolios: data.portfolios || [], warnings: data.warnings || [] };
      } catch (e) {
        if (e.code === 'showcase_incomplete' && e.data && Array.isArray(e.data.portfolios)) {
          // Partial read: summaries still drive the picker — truncated
          // portfolios disabled with read/expected, complete Pokemon
          // portfolios tickable, CSV guidance in the banner.
          imp.showcase = { username: e.data.username, profileId: e.data.profileId, source: e.data.source,
            complete: false, incomplete: true, incompleteMessage: e.message,
            portfolios: e.data.portfolios, warnings: e.data.warnings || [] };
        } else {
          // Other typed errors, shown plainly (message already carries
          // the Collectr PRO CSV fallback guidance from the server).
          imp.showcaseError = { message: e.message, code: e.code || null,
            fallback: (e.data && e.data.fallback) || null };
          renderImport();
          return;
        }
      }
      imp.showcaseSelected = new Set(
        imp.showcase.portfolios.filter(showcaseImportable).map((p) => String(p.id)));
      imp.showcaseIncomplete = null;
      imp.pickerError = null;
      imp.view = 'showcase-picker';
      renderImport();
    } else if (imp.view === 'showcase-picker') {
      // Continue: re-call with only the ticked portfolios, then the
      // existing preview/confirm/undo flow takes over.
      const portfolioIds = ((imp.showcase && imp.showcase.portfolios) || [])
        .filter((p) => imp.showcaseSelected.has(String(p.id)))
        .map((p) => p.id);
      if (!portfolioIds.length) { err('Tick at least one portfolio to import.'); return; }
      imp.pickerError = null;
      $('importPrimary').disabled = true;
      $('importPrimary').textContent = 'Reading portfolios…';
      try {
        const data = await apiPost('/api/import/showcase',
          { url: imp.showcaseUrl, portfolioIds });
        imp.preview = { counts: data.counts || {}, preview: data.preview || [],
          warnings: data.warnings || [], skippedPortfolios: data.skippedPortfolios || [] };
        imp.source = 'collectr_showcase';
        await enrichAmbiguousCandidates(imp.preview.preview);
        imp.view = 'preview';
        renderImport();
      } catch (e) {
        if (e.code === 'showcase_incomplete') {
          // Server read truncated: read the ticked portfolios in full
          // in the browser by query-slice union (totals-gated).
          const selected = ((imp.showcase && imp.showcase.portfolios) || [])
            .filter((p) => imp.showcaseSelected.has(String(p.id)));
          try {
            await runShowcaseSlicing(selected, e.data || {});
          } catch (sliceError) {
            if (sliceError.code === 'showcase_incomplete') {
              imp.showcaseIncomplete = { message: sliceError.message,
                portfolios: (sliceError.data && sliceError.data.portfolios) || selected,
                warnings: (sliceError.data && sliceError.data.warnings) || [] };
              imp.view = 'showcase-incomplete';
              renderImport();
            } else {
              // Error banner at the TOP of the picker: err() writes to
              // #importError at the picker bottom, below the fold with
              // 12 portfolios — that read as a silent bounce-back.
              imp.pickerError = sliceError.message;
              imp.view = 'showcase-picker';
              renderImport();
              const body = $('importBody');
              if (body) body.scrollTop = 0;
            }
          }
        } else {
          err(e.message);
          $('importPrimary').disabled = !imp.showcaseSelected.size;
          $('importPrimary').textContent = 'Continue';
        }
      }
    } else if (imp.view === 'preview') {
      const mode = (document.querySelector('input[name="importMode"]:checked') || {}).value || 'add';
      const items = [];
      imp.preview.preview.forEach((p, idx) => {
        let productId = null;
        if (p.status === 'matched') productId = p.productId ?? p.product_id;
        else if (p.status === 'ambiguous') {
          const sel = document.querySelector(`select[data-ambiguous-index="${idx}"]`);
          productId = sel && sel.value ? Number(sel.value) : null;
        }
        if (productId == null) return;
        items.push({
          portfolioName: p.row.portfolio || 'Imported portfolio',
          productId: Number(productId),
          condition: p.row.condition || 'NM',
          finish: p.finish ?? p.row.finish ?? '',
          qty: p.row.qty || 1,
        });
      });
      if (!items.length) { err('Nothing to import — no matched rows, and no picks made.'); return; }
      $('importPrimary').disabled = true;
      const data = await apiPost('/api/import/confirm', { source: imp.source, mode, items });
      imp.importId = data.importId ?? data.id ?? null;
      imp.doneMessage = `Imported ${items.length} row${items.length === 1 ? '' : 's'} (${mode === 'replace' ? 'replacing' : 'adding to'} the named portfolios).`;
      imp.view = 'done';
      renderImport();
      state.catalogue.setsLoadedFor = undefined;
      state.insightData = null; state.marketData = null;
      await loadPortfolios();
      await loadCurrentCards();
    }
  } catch (e) {
    err(e.message);
    $('importPrimary').disabled = false;
  }
}

/* ---------- rename / delete dialogs ---------- */
const LOCK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
const UNLOCK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.8-1.3"/></svg>';
function renderLockButton() {
  const btn = $('renameListLock');
  btn.innerHTML = `${state.renameLocked ? LOCK_SVG : UNLOCK_SVG}<span>${state.renameLocked ? 'Locked' : 'Lock'}</span>`;
  btn.setAttribute('aria-pressed', String(state.renameLocked));
  btn.setAttribute('aria-label', state.renameLocked ? 'Unlock portfolio' : 'Lock portfolio');
  btn.title = state.renameLocked ? 'Unlock portfolio (shows delete)' : 'Lock portfolio (hides delete)';
}
function openRename(id) {
  const p = state.portfolios.find((x) => x.id === id);
  if (!p) return;
  state.renameId = id;
  state.renameLocked = Boolean(p.locked);
  $('renameListText').innerHTML = `Rename <strong>${esc(p.name)}</strong>.`;
  $('renameListName').value = p.name;
  $('renameListError').textContent = '';
  renderLockButton();
  $('renameListConfirm').hidden = false;
  $('renameListName').focus();
}
function openDelete(id) {
  const p = state.portfolios.find((x) => x.id === id);
  if (!p || p.locked) return;
  state.deleteId = id;
  const others = state.portfolios.filter((x) => x.id !== id);
  $('deleteListText').innerHTML = `Delete <strong>${esc(p.name)}</strong> (${p.unique_cards ?? 0} cards, Total: ${p.total_qty ?? 0})? This cannot be undone.`;
  $('deleteListChoice').hidden = !others.length;
  $('deleteListNote').hidden = Boolean(others.length);
  $('deleteListNote').textContent = others.length ? '' : 'Its cards will be removed from the collection.';
  $('deleteDestList').innerHTML = others.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
  $('deleteDestMove').checked = Boolean(others.length);
  $('deleteDestRemove').checked = !others.length;
  $('deleteListConfirm').hidden = false;
}

/* ---------- routing ---------- */
const PAGES = ['lists', 'catalogue', 'scan', 'statistics', 'market', 'info'];
function route() {
  let page = (location.hash || '#lists').replace('#', '');
  if (!PAGES.includes(page)) page = 'lists';
  document.body.dataset.page = page;
  for (const p of PAGES) $(p + 'Page').hidden = p !== page;
  document.querySelectorAll('[data-page-link]').forEach((a) => {
    if (a.dataset.pageLink === page) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  placeSelectionBar(page);
  if (page !== 'scan') leaveScanCamera();
  if (!state.user) return;
  if (page === 'catalogue') loadCatalogue(false);
  if (page === 'statistics') loadInsight();
  if (page === 'market') loadMarket();
  if (page === 'scan') { renderScanAlbum(); ensureScanIndex(); autoStartCamera(); }
}

/* ---------- preferences ---------- */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('kalun-theme', theme); } catch { /* private mode */ }
  $('themeToggle').setAttribute('aria-label', theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
  $('themeToggle').title = theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme';
}
function applyCurrency(currency) {
  state.currency = currency;
  try { localStorage.setItem('kalun-currency', currency); } catch { /* private mode */ }
  const btn = $('currencyToggle');
  btn.dataset.current = currency;
  $('currencyCode').textContent = currency;
  const other = currency === 'USD' ? 'CAD' : 'USD';
  const label = `Prices shown in ${currency}. Switch to ${other} (1 USD = ${state.fx.rate} CAD, ${state.fx.asOf}${state.fx.source ? `, ${state.fx.source}` : ''}${state.fx.fallback ? ' — fallback rate, live rate unavailable' : ''})`;
  btn.setAttribute('aria-label', label);
  btn.title = label;
  $('minRawLabel').textContent = `Min raw (${currency})`;
  $('maxRawLabel').textContent = `Max raw (${currency})`;
  $('catalogueMinRawLabel').textContent = `Min raw (${currency})`;
  $('catalogueMaxRawLabel').textContent = `Max raw (${currency})`;
  $('footerThreshold').innerHTML = money(25);
  $('fxRateText').textContent = `1 USD = ${state.fx.rate} CAD (${state.fx.asOf}${state.fx.source ? `, ${state.fx.source}` : ''})${state.fx.fallback ? ' — fallback rate; the live rate could not be loaded' : ''}`;
}
function rerenderAll() {
  renderLists();
  renderDrawer();
  if (state.catalogue.mode === 'gallery') renderSetGallery(); else if (state.catalogue.cards.length) renderCatalogueCards();
  renderScanAlbum();
  if (document.body.dataset.page === 'statistics') renderInsight();
  if (document.body.dataset.page === 'market') renderMarket();
  if (state.detail) renderDetailBody();
}

/* ---------- export ---------- */
function exportCsv() {
  const rows = filteredCards();
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Name', 'Set', 'Number', 'Variant', 'Rarity', 'Qty', 'Conditions', 'Finishes', 'Raw USD', 'Total USD'].join(',')];
  for (const c of rows) {
    const map = holdingsMap(c);
    const byFinish = new Map();
    for (const h of c.holdings || []) {
      const label = h.finish || finishLabel(c, '');
      byFinish.set(label, (byFinish.get(label) || 0) + (Number(h.qty) || 0));
    }
    lines.push([c.name, c.set_name, c.number, c.variant, c.rarity, qtyOf(c),
      CONDITIONS.filter((x) => map[x] > 0).map((x) => `${x} x${map[x]}`).join('; '),
      [...byFinish].map(([f, q]) => `${f} x${q}`).join('; '),
      c.market_usd ?? '', totalUsd(c)?.toFixed(2) ?? ''].map(cell).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(currentPortfolio()?.name || 'portfolio').replace(/[^\w-]+/g, '-')}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus(`Exported ${rows.length} cards.`);
}

/* ---------- events ---------- */
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
function bindEvents() {
  window.addEventListener('hashchange', route);
  window.addEventListener('scroll', () => {
    document.body.classList.toggle('show-back-to-top', window.scrollY > 600);
  }, { passive: true });
  $('backToTop').addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));

  $('themeToggle').addEventListener('click', () =>
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'));
  $('currencyToggle').addEventListener('click', () => {
    applyCurrency(state.currency === 'USD' ? 'CAD' : 'USD');
    rerenderAll();
  });
  $('logoutBtn').addEventListener('click', async () => {
    try { await apiPost('/api/auth/logout'); } catch { /* still show the gate */ }
    state.user = null;
    closeDrawer(); closeDetail(); closeScanSheet(); leaveScanCamera();
    showAuthGate();
  });

  // Drawer
  $('listsTab').addEventListener('click', openDrawer);
  $('closeDrawer').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);
  $('drawerEditOrderBtn').addEventListener('click', () => { state.editOrder = !state.editOrder; renderDrawer(); });
  $('drawerAddListBtn').addEventListener('click', addPortfolio);
  $('drawerNewListName').addEventListener('keydown', (e) => { if (e.key === 'Enter') addPortfolio(); });
  $('drawerImportBtn').addEventListener('click', openImport);

  // Rename / delete
  $('renameListLock').addEventListener('click', () => { state.renameLocked = !state.renameLocked; renderLockButton(); });
  $('renameListNo').addEventListener('click', () => { $('renameListConfirm').hidden = true; });
  $('renameListYes').addEventListener('click', async () => {
    const name = $('renameListName').value.trim();
    if (!name) { $('renameListError').textContent = 'Give the portfolio a name.'; return; }
    try {
      await api(`/api/portfolios/${state.renameId}`, { method: 'PATCH', body: { name, locked: state.renameLocked } });
      $('renameListConfirm').hidden = true;
      await loadPortfolios();
      renderLists();
    } catch (e) { $('renameListError').textContent = e.message; }
  });
  $('deleteListNo').addEventListener('click', () => { $('deleteListConfirm').hidden = true; });
  $('deleteListYes').addEventListener('click', async () => {
    const move = $('deleteDestMove').checked && !$('deleteListChoice').hidden;
    try {
      await api(`/api/portfolios/${state.deleteId}`, {
        method: 'DELETE',
        body: move ? { moveTo: Number($('deleteDestList').value) } : {},
      });
      $('deleteListConfirm').hidden = true;
      if (state.currentId === state.deleteId) state.currentId = null;
      state.selected.clear();
      state.catalogue.setsLoadedFor = undefined;
      await loadPortfolios();
      await loadCurrentCards();
    } catch (e) { $('deleteListText').textContent = e.message; }
  });

  // Portfolios filters / sort / selection
  const rerenderLists = debounce(renderLists, 120);
  $('q').addEventListener('input', rerenderLists);
  for (const id of ['setFilter', 'rarityFilter']) $(id).addEventListener('change', () => { updateSetFilterSymbol(); renderLists(); });
  for (const id of ['minRaw', 'maxRaw']) $(id).addEventListener('input', rerenderLists);
  $('listsFilterToggle').addEventListener('click', () => toggleGear('lists'));
  document.querySelectorAll('.sort-head').forEach((b) => b.addEventListener('click', () => {
    if (state.sortKey === b.dataset.sortKey) state.sortDir *= -1;
    else { state.sortKey = b.dataset.sortKey; state.sortDir = b.dataset.sortKey === 'name' ? 1 : -1; }
    renderLists();
  }));
  $('selectAll').addEventListener('change', (e) => {
    const shown = filteredCards();
    if (e.target.checked) shown.forEach((c) => state.selected.add(c.product_id));
    else shown.forEach((c) => state.selected.delete(c.product_id));
    renderLists();
  });
  $('stickyClearBtn').addEventListener('click', () => { state.selected.clear(); renderLists(); });
  $('stickyMoveBtn').addEventListener('click', async () => {
    const toId = Number($('stickyBulkTarget').value);
    if (!toId) { $('stickyBulkTarget').classList.add('needs-target'); $('stickyBulkTarget').focus(); return; }
    $('stickyBulkTarget').classList.remove('needs-target');
    try {
      await apiPost('/api/holdings/move', { fromId: state.currentId, toId, productIds: [...state.selected] });
      const dest = state.portfolios.find((p) => p.id === toId);
      setStatus(`Moved ${state.selected.size} cards to ${dest ? dest.name : 'the other portfolio'}.`);
      state.selected.clear();
      state.catalogue.setsLoadedFor = undefined;
      await loadPortfolios();
      await loadCurrentCards();
    } catch (e) { setStatus(e.message); }
  });
  $('exportBtn').addEventListener('click', exportCsv);

  // Explore
  const reloadCatalogue = debounce(() => loadCatalogue(true), 300);
  $('catalogueName').addEventListener('input', reloadCatalogue);
  for (const id of ['catalogueMinRaw', 'catalogueMaxRaw']) $(id).addEventListener('input', reloadCatalogue);
  $('catalogueRarity').addEventListener('change', () => loadCatalogue(true));
  $('catalogueSet').addEventListener('input', () => {
    state.catalogue.groupId = null; state.catalogue.setInfo = null;
    renderSetSuggestions(); reloadCatalogue();
  });
  $('catalogueSet').addEventListener('focus', async () => { await loadSets().catch(() => {}); renderSetSuggestions(); });
  $('catalogueSet').addEventListener('blur', () => setTimeout(hideSetSuggestions, 150));
  $('catalogueFilterToggle').addEventListener('click', () => toggleGear('catalogue'));
  $('catalogueSetBack').addEventListener('click', backToSets);

  // Scan
  renderScanEmbedPanel();
  $('scanStartCamera').addEventListener('click', () => startCamera());
  $('scanCapture').addEventListener('click', capturePhoto);
  $('scanTorch').addEventListener('click', toggleTorch);
  $('scanStage').addEventListener('click', tapToFocus);
  $('scanStopCamera').addEventListener('click', cancelCamera);
  $('scanCameraAppBtn').addEventListener('click', () => $('scanCaptureInput').click());
  $('scanUploadBtn').addEventListener('click', () => $('scanUploadInput').click());
  $('scanCaptureInput').addEventListener('change', (e) => handleScanFile(e.target));
  $('scanUploadInput').addEventListener('change', (e) => handleScanFile(e.target));
  $('scanSheetClose').addEventListener('click', closeScanSheet);
  $('scanSheetBackdrop').addEventListener('click', closeScanSheet);
  document.querySelectorAll('[data-scan-condition]').forEach((b) => b.addEventListener('click', () => {
    const entry = state.scan.find((e) => e.id === state.scanOpenId);
    if (!entry) return;
    entry.condition = b.dataset.scanCondition;
    const q = $('scanSearchInput') ? $('scanSearchInput').value : '';
    renderScanSheet(entry);
    if (q) $('scanSearchInput').value = q;
    renderScanAlbum();
  }));
  $('scanResetBtn').addEventListener('click', () => {
    $('scanResetText').textContent = `Clear all ${state.scan.length} scans from the album? Cards already added to a portfolio stay there.`;
    $('scanResetConfirm').hidden = false;
  });
  $('scanResetNo').addEventListener('click', () => { $('scanResetConfirm').hidden = true; });
  $('scanResetYes').addEventListener('click', () => {
    $('scanResetConfirm').hidden = true;
    resetScan('Album cleared.');
  });
  $('scanAddAllBtn').addEventListener('click', () => {
    if (!state.portfolios.length) { scanStatus('Create a portfolio first — open the Portfolios drawer.', true); return; }
    const total = state.scan.reduce((s, e) => s + (scanEntryValue(e) || 0), 0);
    const unidentified = state.scan.filter((e) => !e.card).length;
    $('scanAddAllText').innerHTML = `Add <strong>${state.scan.length} scanned card${state.scan.length === 1 ? '' : 's'}</strong> (Total ${money(total)}) to:`;
    $('scanAddAllList').innerHTML = state.portfolios.map((p) =>
      `<option value="${p.id}" ${p.id === state.currentId ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
    $('scanAddAllNote').textContent = unidentified
      ? `${unidentified} scan${unidentified === 1 ? ' is' : 's are'} still unidentified — identify every scan before adding all.`
      : 'Duplicates stack. Album clears after adding.';
    $('scanAddAllConfirm').hidden = false;
  });
  $('scanAddAllNo').addEventListener('click', () => { $('scanAddAllConfirm').hidden = true; });
  $('scanAddAllYes').addEventListener('click', async () => {
    const portfolioId = Number($('scanAddAllList').value);
    const count = state.scan.length;
    const dest = state.portfolios.find((p) => p.id === portfolioId);
    try {
      $('scanAddAllYes').disabled = true;
      const ok = await scanAddAll(portfolioId);
      if (!ok) return; // unidentified: note already shown, dialog stays open
      $('scanAddAllConfirm').hidden = true;
      resetScan(`Added ${count} card${count === 1 ? '' : 's'} to ${dest ? dest.name : 'the portfolio'}. Album cleared — scan the next batch whenever you're ready.`);
      state.catalogue.setsLoadedFor = undefined;
      await loadPortfolios();
      if (portfolioId === state.currentId) await loadCurrentCards();
    } catch (e) {
      $('scanAddAllNote').textContent = e.message;
    } finally { $('scanAddAllYes').disabled = false; }
  });

  // Qty sheet / detail
  $('qtyEditDone').addEventListener('click', () => { $('qtyEditConfirm').hidden = true; state.qtySheet = null; });
  $('detailBackdrop').addEventListener('click', closeDetail);

  // Insight picker
  $('scopePickerSearch').addEventListener('input', renderScopePicker);
  $('scopePickerAll').addEventListener('click', () => {
    state.insightTouched = true;
    state.insightIds = new Set(state.portfolios.map((p) => p.id));
    renderScopePicker(); loadInsight();
  });
  $('scopePickerClear').addEventListener('click', () => {
    state.insightTouched = true;
    state.insightIds.clear();
    renderScopePicker(); renderInsight();
  });
  $('scopePickerDone').addEventListener('click', () => { $('scopePicker').hidden = true; });

  // Import
  $('importCancel').addEventListener('click', closeImport);
  $('importBack').addEventListener('click', () => {
    const imp = state.import;
    imp.view = imp.view === 'preview'
      ? (imp.source === 'collectr_showcase' ? 'showcase-picker' : 'csv')
      : imp.view === 'showcase-picker' ? 'showcase'
      : imp.view === 'showcase-incomplete' ? 'showcase-picker'
      : imp.view === 'csv' && imp.csvReturn ? imp.csvReturn
      : 'home';
    renderImport();
  });
  $('importPrimary').addEventListener('click', importPrimary);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeDrawer(); closeDetail(); closeScanSheet();
    for (const id of ['deleteListConfirm', 'renameListConfirm', 'scanAddAllConfirm', 'scanResetConfirm', 'qtyEditConfirm', 'scopePicker', 'importConfirm']) $(id).hidden = true;
  });

  document.addEventListener('change', (e) => {
    const pickerBox = e.target.closest('[data-showcase-portfolio]');
    if (pickerBox) {
      const imp = state.import;
      if (pickerBox.checked) imp.showcaseSelected.add(pickerBox.dataset.showcasePortfolio);
      else imp.showcaseSelected.delete(pickerBox.dataset.showcasePortfolio);
      const summary = $('showcasePickerSummary');
      if (summary) summary.innerHTML = showcasePickerSummaryText();
      $('importPrimary').disabled = !imp.showcaseSelected.size;
      return;
    }
    const t = e.target.closest('[data-action-change="select-card"]');
    if (!t) return;
    const id = Number(t.dataset.id);
    if (t.checked) state.selected.add(id); else state.selected.delete(id);
    renderLists();
  });

  document.addEventListener('click', onActionClick);
}
function toggleGear(prefix) {
  const ext = $(prefix + 'FilterExtension');
  const btn = $(prefix + 'FilterToggle');
  ext.hidden = !ext.hidden;
  btn.setAttribute('aria-expanded', String(!ext.hidden));
  btn.setAttribute('aria-label', ext.hidden ? 'Show more filters' : 'Hide filters');
}
async function addPortfolio() {
  const input = $('drawerNewListName');
  const name = input.value.trim();
  if (!name) { $('drawerStatus').textContent = 'Give the portfolio a name first.'; input.focus(); return; }
  try {
    const data = await apiPost('/api/portfolios', { name });
    input.value = '';
    $('drawerStatus').textContent = `Created “${name}”.`;
    await loadPortfolios();
    if (data.id) await pickPortfolio(data.id);
  } catch (e) { $('drawerStatus').textContent = e.message; }
}
async function onActionClick(e) {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const action = t.dataset.action;
  const id = t.dataset.id != null && t.dataset.id !== '' ? Number(t.dataset.id) : null;
  switch (action) {
    case 'pick-portfolio': pickPortfolio(id); break;
    case 'rename-portfolio': openRename(id); break;
    case 'delete-portfolio': openDelete(id); break;
    case 'reorder': {
      const i = state.portfolios.findIndex((p) => p.id === id);
      const j = i + Number(t.dataset.dir);
      if (i < 0 || j < 0 || j >= state.portfolios.length) break;
      [state.portfolios[i], state.portfolios[j]] = [state.portfolios[j], state.portfolios[i]];
      renderDrawer();
      try { await apiPost('/api/portfolios/reorder', { ids: state.portfolios.map((p) => p.id) }); }
      catch (err) { $('drawerStatus').textContent = err.message; loadPortfolios(); }
      break;
    }
    case 'focus-new-portfolio': openDrawer(); $('drawerNewListName').focus(); break;
    case 'open-import': openImport(); break;
    case 'goto-catalogue': location.hash = '#catalogue'; break;
    case 'open-set': openSet(id); break;
    case 'pick-set-suggestion': {
      const s = state.catalogue.sets.find((x) => x.group_id === id);
      if (s) { $('catalogueSet').value = s.name; hideSetSuggestions(); openSet(id); }
      break;
    }
    case 'catalogue-more':
      // Retry after an error, or the no-IntersectionObserver fallback.
      state.catalogue.loadError = false;
      loadMoreCatalogue();
      break;
    case 'open-detail': openDetail(id, t.dataset.context); break;
    case 'close-detail': closeDetail(); break;
    case 'qty-plus': adjustQty(t.dataset.context, id, 1); break;
    case 'qty-minus': adjustQty(t.dataset.context, id, -1); break;
    case 'qty-edit': openQtySheet(t.dataset.context, id); break;
    case 'condition-step': stepCondition(t.dataset.condition, Number(t.dataset.delta)); break;
    case 'qty-finish': {
      if (state.qtySheet) { state.qtySheet.finish = t.dataset.finish || ''; renderQtySheet(); }
      break;
    }
    case 'graph-range': {
      const key = t.dataset.graph;
      state.graphRange[key] = Number(t.dataset.days);
      if (key === 'portfolio') renderLists();
      else if (key === 'insight') renderInsight();
      else if (key === 'market') renderMarket();
      else if (key.startsWith('detail-')) renderDetailBody();
      break;
    }
    case 'open-scope-picker':
      $('scopePickerSearch').value = '';
      renderScopePicker();
      $('scopePicker').hidden = false;
      break;
    case 'toggle-insight-portfolio': {
      state.insightTouched = true;
      if (state.insightIds.has(id)) state.insightIds.delete(id); else state.insightIds.add(id);
      renderScopePicker();
      if (state.insightIds.size) loadInsight(); else renderInsight();
      break;
    }
    case 'insight-all':
      state.insightTouched = true;
      state.insightIds = new Set(state.portfolios.map((p) => p.id));
      loadInsight();
      break;
    case 'insight-clear':
      state.insightTouched = true;
      state.insightIds.clear();
      renderInsight();
      break;
    case 'insight-stat':
      state.insightStat = t.dataset.stat;
      renderInsight();
      break;
    case 'market-open-set': {
      await loadSets().catch(() => {});
      const s = state.catalogue.sets.find((x) => x.group_id === id) ||
        state.catalogue.sets.find((x) => x.name === t.dataset.name);
      location.hash = '#catalogue';
      if (s) openSet(s.group_id);
      else { $('catalogueSet').value = t.dataset.name || ''; loadCatalogue(true); }
      break;
    }
    case 'open-scan-entry': openScanEntry(id); break;
    case 'remove-scan-entry': {
      const entry = state.scan.find((x) => x.id === id);
      if (entry && entry.photoUrl && entry.photoUrl.startsWith('blob:')) URL.revokeObjectURL(entry.photoUrl);
      state.scan = state.scan.filter((x) => x.id !== id);
      if (state.scanOpenId === id) closeScanSheet();
      renderScanAlbum();
      break;
    }
    case 'scan-search': runScanSearch(); break;
    case 'scan-finish': {
      const entry = state.scan.find((x) => x.id === state.scanOpenId);
      if (entry && entry.card) {
        entry.finish = t.dataset.finish || '';
        const q = $('scanSearchInput') ? $('scanSearchInput').value : '';
        renderScanSheet(entry);
        if (q) $('scanSearchInput').value = q;
        renderScanAlbum();
      }
      break;
    }
    case 'scan-use': {
      const entry = state.scan.find((x) => x.id === state.scanOpenId);
      const card = state.scanResults.find((c) => c.product_id === id)
        || (entry && (entry.candidates || []).find((c) => c.product_id === id));
      if (entry && card) {
        chooseScanCard(entry, card);
        renderScanSheet(entry);
        renderScanAlbum();
        $('scanMatchStatus').textContent = ''; // no identified-as line (Thomas 2026-12-19)
      }
      break;
    }
    case 'import-door':
      // CSV door reached from the picker/incomplete/error views backs
      // out to where the user was, not to the import home.
      state.import.csvReturn = t.dataset.door === 'csv'
        && ['showcase', 'showcase-picker', 'showcase-incomplete'].includes(state.import.view)
        ? state.import.view : null;
      state.import.view = t.dataset.door;
      renderImport();
      break;
    case 'showcase-select-all':
    case 'showcase-clear': {
      const imp = state.import;
      const importable = ((imp.showcase && imp.showcase.portfolios) || []).filter(showcaseImportable);
      imp.showcaseSelected = action === 'showcase-select-all'
        ? new Set(importable.map((p) => String(p.id))) : new Set();
      document.querySelectorAll('[data-showcase-portfolio]').forEach((box) => {
        if (!box.disabled) box.checked = imp.showcaseSelected.has(box.dataset.showcasePortfolio);
      });
      const summary = $('showcasePickerSummary');
      if (summary) summary.innerHTML = showcasePickerSummaryText();
      $('importPrimary').disabled = !imp.showcaseSelected.size;
      break;
    }
    case 'showcase-slice-cancel':
      if (state.import.slicing) state.import.slicing.cancelled = true;
      break;
    case 'import-undo': {
      try {
        await apiPost(`/api/import/${state.import.importId}/undo`);
        state.import.importId = null;
        state.import.doneMessage = 'Import undone — quantities are back to what they were before.';
        renderImport();
        state.catalogue.setsLoadedFor = undefined;
        await loadPortfolios();
        await loadCurrentCards();
      } catch (err) {
        const el = $('importError');
        if (el) el.textContent = err.message;
      }
      break;
    }
  }
}

/* ---------- boot ---------- */
async function boot() {
  let theme = 'dark', currency = 'USD';
  try {
    theme = localStorage.getItem('kalun-theme') || 'dark';
    currency = localStorage.getItem('kalun-currency') || 'USD';
  } catch { /* defaults */ }
  applyTheme(theme === 'light' ? 'light' : 'dark');
  applyCurrency(currency === 'CAD' ? 'CAD' : 'USD');
  bindEvents();
  route();
  renderScanAlbum();
  let me;
  try {
    me = await apiGet('/api/me');
  } catch {
    showAuthGate();
    return;
  }
  state.user = me.user || {};
  showApp();
  prefetchScanIndex();
  const [fx, prices] = await Promise.allSettled([apiGet('/api/fx'), apiGet('/api/prices-updated')]);
  if (fx.status === 'fulfilled' && fx.value.rate) {
    state.fx = { rate: Number(fx.value.rate), asOf: fx.value.asOf || '', source: fx.value.source || '', fallback: false };
  }
  applyCurrency(state.currency);
  if (prices.status === 'fulfilled' && prices.value.pricesUpdatedOn) {
    const raw = String(prices.value.pricesUpdatedOn);
    const parsed = /^\d{4}-\d{2}-\d{2}/.test(raw) ? new Date(raw.slice(0, 10) + 'T00:00:00Z') : null;
    $('pricesUpdated').textContent = 'Prices updated ' + (parsed && !isNaN(parsed)
      ? parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : raw);
  } else {
    $('pricesUpdated').textContent = 'Prices updated —';
  }
  try {
    await loadPortfolios();
    await loadCurrentCards();
  } catch (e) { setStatus(e.message); }
  route();
}
document.addEventListener('DOMContentLoaded', boot);
