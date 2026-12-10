/* Prototype v1 — Kalun TCG Collection.
 * Client-side only: loads the seeded JSON in data/, keeps list membership in
 * localStorage, and computes worth-grading nets locally.
 * NO API keys in this file. Do not add one. The old pokemontcg.io key was
 * removed in prototype-v1 (pokemontcg.io is deprecated, shuts down 2027-03-01).
 * Grading fees (Dec 2026, shipping excluded — Thomas's rule):
 *   PSA: $39.99 <=$500, $59.99 <=$1,000, $79.99 <=$1,500, $199 <=$2,500,
 *        $349 <=$5,000, $599 <=$10,000, $999 above. Tier is set by the graded price.
 *   TAG: $29.95 <=$250, $39.95 <=$500, $59.95 <=$1,000, $79.95 <=$1,500,
 *        $149.95 <=$2,500, $299.95 <=$5,000. (No TAG tier was published above
 *        $5,000 in the Dec 2026 table; no seed card has a TAG price above it.)
 * Net = graded price - raw price - grading fee. Colour (PSA 9 baseline):
 *   green net > $25, amber $0.01-$25, red net <= $0, grey = no PSA 9 price.
 */
"use strict";

const DATA_FILES = ["data/cards-1-5.json", "data/cards-5-10.json", "data/cards-10-50.json", "data/cards-50-plus.json"];
const SEED_UPDATED = "Dec 8–9, 2026";
const LS_LISTS = "tcg-lists-v1";
const LS_PRICE_STATUS = "tcg-price-status-v1";
const DEFAULT_LISTS = ["Pokemon Singles 1-5", "Pokemon Singles 5-10", "Pokemon Singles 10-50", "Pokemon Singles 50+"];

function psaFee(v) {
  if (v == null) return null;
  for (const [lim, fee] of [[500, 39.99], [1000, 59.99], [1500, 79.99], [2500, 199], [5000, 349], [10000, 599]]) if (v <= lim) return fee;
  return 999;
}
function tagFee(v) {
  if (v == null) return null;
  for (const [lim, fee] of [[250, 29.95], [500, 39.95], [1000, 59.95], [1500, 79.95], [2500, 149.95], [5000, 299.95]]) if (v <= lim) return fee;
  return null; // no published tier above $5,000
}
function net(card, company, grade) {
  const arr = company === "PSA" ? card.psa : card.tag;
  const price = arr[grade - 1];
  if (price == null) return null;
  const fee = company === "PSA" ? psaFee(price) : tagFee(price);
  if (fee == null) return null;
  return Math.round((price - card.raw - fee) * 100) / 100;
}
function psa9Net(card) { return net(card, "PSA", 9); }
function colour(card) {
  const n = psa9Net(card);
  if (n == null) return "na";
  if (n > 25) return "green";
  if (n > 0) return "amber";
  return "red";
}
const COLOUR_LABEL = { green: "Green", amber: "Amber", red: "Red", na: "No PSA 9" };
function money(v) { return v == null ? "N/A" : "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

/* ---------- state ---------- */
let CARDS = [];
let lists = [];          // [{id, name, isDefault}]
let membership = {};     // cardId -> listId
let activeList = "all";
let selected = new Set();

function seedLists() {
  lists = DEFAULT_LISTS.map((name, i) => ({ id: "seed-" + (i + 1), name, isDefault: true }));
  membership = {};
  for (const c of CARDS) {
    const li = lists.find(l => l.name === c.portfolio);
    if (li) membership[c.id] = li.id;
  }
}
function saveLists() { localStorage.setItem(LS_LISTS, JSON.stringify({ lists, membership })); }
function loadLists() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_LISTS) || "null");
    if (raw && Array.isArray(raw.lists) && raw.membership) {
      lists = raw.lists; membership = raw.membership;
      // drop memberships pointing at deleted lists; drop unknown cards
      for (const id of Object.keys(membership)) if (!lists.some(l => l.id === membership[id])) delete membership[id];
      for (const c of CARDS) if (!membership[c.id]) {
        const li = lists.find(l => l.name === c.portfolio) || lists[0];
        if (li) membership[c.id] = li.id;
      }
      return;
    }
  } catch (e) { /* fall through to seed */ }
  seedLists(); saveLists();
}

/* ---------- data loading ---------- */
async function loadCards() {
  // Try the Worker first (D1, when deployed); fall back to the seeded JSON.
  try {
    const res = await fetch("/api/cards", { headers: { Authorization: "Bearer " + (localStorage.getItem("token") || "") } });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.cards) && data.cards.length) { CARDS = data.cards; return; }
    }
  } catch (e) { /* Worker not deployed / offline — use seed files */ }
  const parts = await Promise.all(DATA_FILES.map(f => fetch(f).then(r => { if (!r.ok) throw new Error("Could not load " + f); return r.json(); })));
  CARDS = parts.flat().sort((a, b) => a.id - b.id);
}

/* ---------- filtering / sorting ---------- */
function filtered() {
  const q = document.getElementById("q").value.trim().toLowerCase();
  const setF = document.getElementById("setFilter").value;
  const rarF = document.getElementById("rarityFilter").value;
  const minRaw = parseFloat(document.getElementById("minRaw").value);
  const maxRaw = parseFloat(document.getElementById("maxRaw").value);
  const colF = document.getElementById("colourFilter").value;
  const sort = document.getElementById("sortBy").value;
  let out = CARDS.filter(c => {
    if (activeList !== "all" && membership[c.id] !== activeList) return false;
    if (q && !(c.name + " " + c.set + " " + c.number).toLowerCase().includes(q)) return false;
    if (setF && c.set !== setF) return false;
    if (rarF && c.rarity !== rarF) return false;
    if (!isNaN(minRaw) && c.raw < minRaw) return false;
    if (!isNaN(maxRaw) && c.raw > maxRaw) return false;
    if (colF && colour(c) !== colF) return false;
    return true;
  });
  const by = {
    "name": (a, b) => a.name.localeCompare(b.name),
    "raw-desc": (a, b) => b.raw - a.raw,
    "raw-asc": (a, b) => a.raw - b.raw,
    "psa9net-desc": (a, b) => (psa9Net(b) ?? -Infinity) - (psa9Net(a) ?? -Infinity),
    "psa10net-desc": (a, b) => (net(b, "PSA", 10) ?? -Infinity) - (net(a, "PSA", 10) ?? -Infinity),
    "value-desc": (a, b) => b.raw * b.qty - a.raw * a.qty,
  };
  return out.sort(by[sort] || by.name);
}

/* ---------- rendering ---------- */
function listTotals(listId) {
  const cards = CARDS.filter(c => membership[c.id] === listId);
  return { count: cards.length, qty: cards.reduce((s, c) => s + c.qty, 0), raw: cards.reduce((s, c) => s + c.raw * c.qty, 0) };
}
function renderLists() {
  const ul = document.getElementById("listMenu");
  const total = { count: CARDS.length, qty: CARDS.reduce((s, c) => s + c.qty, 0), raw: CARDS.reduce((s, c) => s + c.raw * c.qty, 0) };
  let html = `<li data-list="all" class="${activeList === "all" ? "active" : ""}"><span>All cards</span><small>${total.count} · ${money(total.raw)}</small></li>`;
  for (const l of lists) {
    const t = listTotals(l.id);
    html += `<li data-list="${l.id}" class="${activeList === l.id ? "active" : ""}"><span>${esc(l.name)}</span><small>${t.count} · ${money(t.raw)}</small>${l.isDefault ? "" : ` <span class="x" data-del="${l.id}" title="Delete list (cards return to their portfolio list)">✕</span>`}</li>`;
  }
  ul.innerHTML = html;
  ul.querySelectorAll("li[data-list]").forEach(li => li.addEventListener("click", e => {
    if (e.target.dataset.del) return;
    activeList = li.dataset.list; render();
  }));
  ul.querySelectorAll("[data-del]").forEach(x => x.addEventListener("click", () => deleteList(x.dataset.del)));
  const opts = lists.map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
  document.getElementById("bulkTarget").innerHTML = `<option value="">Move selected to…</option>` + opts;
}
function renderStats(rows) {
  const qty = rows.reduce((s, c) => s + c.qty, 0);
  const raw = rows.reduce((s, c) => s + c.raw * c.qty, 0);
  const green = rows.filter(c => colour(c) === "green").length;
  document.getElementById("stats").innerHTML =
    `<span><b>${rows.length}</b> cards shown</span>` +
    `<span><b>${qty}</b> by quantity</span>` +
    `<span><b>${money(raw)}</b> raw value (shown)</span>` +
    `<span><b>${green}</b> green at PSA 9</span>` +
    `<span>Seed total (all 240): <b>$3,511.77</b> · 315 by quantity</span>`;
}
function renderTable(rows) {
  const wrap = document.getElementById("tableWrap");
  if (!rows.length) { wrap.innerHTML = `<div class="panel">No cards match these filters.</div>`; return; }
  wrap.innerHTML = `<table><thead><tr><th></th><th>Card</th><th>Set</th><th>No.</th><th>Rarity</th><th class="num">Qty</th><th class="num">Raw</th><th class="num">PSA 9</th><th class="num">PSA 9 net</th><th class="num">PSA 10</th><th class="num">TAG 10</th><th>Worth-grading</th><th>List</th></tr></thead><tbody>` +
    rows.map(c => {
      const n9 = psa9Net(c), n10 = net(c, "PSA", 10), col = colour(c);
      const list = lists.find(l => l.id === membership[c.id]);
      return `<tr>
        <td><input type="checkbox" data-sel="${c.id}" ${selected.has(c.id) ? "checked" : ""} /></td>
        <td><a href="#" data-detail="${c.id}">${esc(c.name)}</a></td>
        <td>${esc(c.set)}</td><td>${esc(c.number)}</td><td>${esc(c.rarity)}</td>
        <td class="num">${c.qty}</td><td class="num">${money(c.raw)}</td>
        <td class="num">${money(c.psa[8])}</td>
        <td class="num ${n9 == null ? "" : n9 > 0 ? "net-pos" : "net-neg"}">${n9 == null ? "N/A" : (n9 > 0 ? "+" : "") + money(n9).replace("$", "$")}</td>
        <td class="num">${money(c.psa[9])}</td><td class="num">${money(c.tag[9])}</td>
        <td><span class="badge ${col}">${COLOUR_LABEL[col]}</span></td>
        <td><select data-move="${c.id}">${lists.map(l => `<option value="${l.id}" ${l.id === membership[c.id] ? "selected" : ""}>${esc(l.name)}</option>`).join("")}</select></td>
      </tr>`;
    }).join("") + `</tbody></table><p class="muted" style="color:#cdd9ea;">Nets are graded price − raw price − grading fee (shipping excluded). PSA 9 is the realistic baseline; PSA 10 is upside. PSA 7–9 are any-grader sold averages, not PSA-only.</p>`;
  wrap.querySelectorAll("[data-sel]").forEach(cb => cb.addEventListener("change", () => {
    const id = +cb.dataset.sel;
    if (cb.checked) selected.add(id); else selected.delete(id);
    updateSelCount();
  }));
  wrap.querySelectorAll("[data-move]").forEach(sel => sel.addEventListener("change", () => {
    membership[+sel.dataset.move] = sel.value; saveLists(); render();
  }));
  wrap.querySelectorAll("[data-detail]").forEach(a => a.addEventListener("click", e => { e.preventDefault(); showDetail(+a.dataset.detail); }));
}
function updateSelCount() { document.getElementById("selCount").textContent = selected.size + " selected"; }
function showDetail(id) {
  const c = CARDS.find(x => x.id === id);
  if (!c) return;
  const n8 = net(c, "PSA", 8), n9 = psa9Net(c), n10 = net(c, "PSA", 10);
  const gradeRow = (company, arr) => arr.map((v, i) => `<td class="num">${money(v)}</td>`).join("");
  const netRow = (company) => [8, 9, 10].map(g => { const n = net(c, company, g); return `<td class="num">${n == null ? "N/A" : money(n)}</td>`; }).join("");
  let warn = "";
  if (n9 != null && n9 > 25 && n8 != null && n8 <= 0) warn = `<p><strong>PSA 8 downside:</strong> this card is green at PSA 9 (${money(n9)} net) but goes to ${money(n8)} net at PSA 8. A 9 is the plan; an 8 erases the gain — check condition before submitting.</p>`;
  else if (n8 != null && n9 != null) warn = `<p>PSA 8 net ${money(n8)} vs PSA 9 net ${money(n9)} — the 8 is the downside case to accept before submitting.</p>`;
  document.getElementById("detail").innerHTML = `<div class="detail">
    <h3>${esc(c.name)} — ${esc(c.set)} ${esc(c.number)}</h3>
    <p>${esc(c.rarity)} · Qty ${c.qty} · Raw ${money(c.raw)} · List: ${esc((lists.find(l => l.id === membership[c.id]) || {}).name || "—")}</p>
    <table><thead><tr><th>Grade</th>${[1,2,3,4,5,6,7,8,9,10].map(g => `<th class="num">${g}</th>`).join("")}</tr></thead><tbody>
      <tr><th>PSA $</th>${gradeRow("PSA", c.psa)}</tr>
      <tr><th>TAG $</th>${gradeRow("TAG", c.tag)}</tr>
    </tbody></table>
    <p><strong>Nets after grading fee (shipping excluded):</strong> PSA 8 ${money(n8)} · PSA 9 ${money(n9)} · PSA 10 ${money(n10)} · TAG 9 ${money(net(c, "TAG", 9))} · TAG 10 ${money(net(c, "TAG", 10))}</p>
    ${warn}
    <p class="muted"><strong>Source notes:</strong> ${esc(c.notes || "—")}</p>
    <p class="muted">PSA 7–9 are any-grader sold averages, not PSA-only; only PSA 10 is PSA-specific. Low PSA grades are not comparable across portfolios (see README). Some PSA 10 prices are volatile / single-sale driven — flagged in the source notes.</p>
  </div>`;
  document.getElementById("detail").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function render() {
  const rows = filtered();
  renderLists(); renderStats(rows); renderTable(rows); updateSelCount();
  document.getElementById("selectAll").checked = rows.length > 0 && rows.every(c => selected.has(c.id));
}
function deleteList(id) {
  const l = lists.find(x => x.id === id);
  if (!l || l.isDefault) return;
  if (!confirm(`Delete list "${l.name}"? Its cards return to their portfolio lists.`)) return;
  for (const c of CARDS) if (membership[c.id] === id) membership[c.id] = (lists.find(x => x.name === c.portfolio) || lists[0]).id;
  lists = lists.filter(x => x.id !== id);
  if (activeList === id) activeList = "all";
  saveLists(); render();
}

/* ---------- price update (free only, graceful fallback) ---------- */
async function updatePrices() {
  const btn = document.getElementById("updateBtn");
  const status = document.getElementById("status");
  btn.disabled = true;
  status.textContent = "Trying the free TCGCSV daily file (TCGplayer raw prices, no key needed)…";
  const started = Date.now();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    // TCGCSV publishes a daily TCGplayer mirror. The groups endpoint is a
    // lightweight reachability check; it carries no graded prices, and raw
    // prices need a TCGplayer product-id match that v1 has not mapped yet.
    const res = await fetch("https://tcgcsv.com/tcgplayer/3/groups", { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error("TCGCSV returned HTTP " + res.status);
    await res.json();
    const note = `TCGCSV reachable (${((Date.now() - started) / 1000).toFixed(1)}s), but it only carries raw TCGplayer prices — no graded PSA/TAG data — and v1 has no TCGplayer product-id mapping for these 240 cards yet. Kept the cached seed (last updated ${SEED_UPDATED}); no prices were changed. Raw-price mapping is a v2 job.`;
    status.textContent = note;
    localStorage.setItem(LS_PRICE_STATUS, JSON.stringify({ at: new Date().toISOString(), note }));
  } catch (e) {
    const note = `Price update could not reach TCGCSV (${e.name === "AbortError" ? "timed out after 8s" : e.message}). Kept the cached seed (last updated ${SEED_UPDATED}); no prices were changed. Check your connection and try again — the seed is still shown.`;
    status.textContent = note;
    localStorage.setItem(LS_PRICE_STATUS, JSON.stringify({ at: new Date().toISOString(), note }));
  }
  btn.disabled = false;
}

/* ---------- boot ---------- */
document.addEventListener("DOMContentLoaded", async () => {
  const token = localStorage.getItem("token");
  if (!token) { window.location.href = "index.html"; return; }
  document.getElementById("who").textContent = "Signed in (demo) — data is stored in this browser for prototype v1.";
  const saved = localStorage.getItem(LS_PRICE_STATUS);
  if (saved) { try { document.getElementById("status").textContent = JSON.parse(saved).note; } catch (e) {} }
  try {
    await loadCards();
  } catch (e) {
    document.getElementById("tableWrap").innerHTML = `<div class="panel">Could not load the card data: ${esc(e.message)}</div>`;
    return;
  }
  // populate set / rarity filters
  const sets = [...new Set(CARDS.map(c => c.set))].sort();
  const rars = [...new Set(CARDS.map(c => c.rarity))].sort();
  document.getElementById("setFilter").innerHTML = `<option value="">All sets</option>` + sets.map(s => `<option>${esc(s)}</option>`).join("");
  document.getElementById("rarityFilter").innerHTML = `<option value="">All rarities</option>` + rars.map(s => `<option>${esc(s)}</option>`).join("");
  loadLists();
  for (const id of ["q", "setFilter", "rarityFilter", "minRaw", "maxRaw", "colourFilter", "sortBy"]) {
    document.getElementById(id).addEventListener("input", render);
    document.getElementById(id).addEventListener("change", render);
  }
  document.getElementById("updateBtn").addEventListener("click", updatePrices);
  document.getElementById("logoutBtn").addEventListener("click", () => { localStorage.removeItem("token"); window.location.href = "index.html"; });
  document.getElementById("resetBtn").addEventListener("click", () => {
    if (!confirm("Reset all lists to the four seed portfolios? Custom lists will be deleted.")) return;
    localStorage.removeItem(LS_LISTS); seedLists(); saveLists(); selected.clear(); activeList = "all"; render();
  });
  document.getElementById("exportBtn").addEventListener("click", () => {
    const rows = filtered();
    const head = ["Card Name", "Set", "Card Number", "Rarity", "Qty", "Raw", "PSA 9", "PSA 9 net", "PSA 10", "TAG 9", "TAG 10", "Colour", "List"];
    const csv = [head.join(",")].concat(rows.map(c => {
      const l = lists.find(x => x.id === membership[c.id]);
      const cells = [c.name, c.set, c.number, c.rarity, c.qty, c.raw, c.psa[8] ?? "", psa9Net(c) ?? "", c.psa[9] ?? "", c.tag[8] ?? "", c.tag[9] ?? "", colour(c), l ? l.name : ""];
      return cells.map(v => `"${String(v).replace(/"/g, '""')}"`).join(",");
    })).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "kalun-collection-export.csv"; a.click();
  });
  document.getElementById("addListBtn").addEventListener("click", () => {
    const name = document.getElementById("newListName").value.trim();
    if (!name) return;
    if (lists.some(l => l.name.toLowerCase() === name.toLowerCase())) { alert("A list with that name already exists."); return; }
    lists.push({ id: "custom-" + Date.now(), name, isDefault: false });
    document.getElementById("newListName").value = "";
    saveLists(); render();
  });
  document.getElementById("bulkMoveBtn").addEventListener("click", () => {
    const target = document.getElementById("bulkTarget").value;
    if (!target) { alert("Choose a list to move the selected cards to."); return; }
    if (!selected.size) { alert("No cards selected."); return; }
    for (const id of selected) membership[id] = target;
    selected.clear(); saveLists(); render();
  });
  document.getElementById("clearSelBtn").addEventListener("click", () => { selected.clear(); render(); });
  document.getElementById("selectAll").addEventListener("change", e => {
    const rows = filtered();
    if (e.target.checked) rows.forEach(c => selected.add(c.id)); else rows.forEach(c => selected.delete(c.id));
    render();
  });
  render();
});
