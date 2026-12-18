'use strict';
/* Collectr Showcase query-slice union (browser-side import fallback).
 *
 * Collectr blocks server-side reads of its JSON API, and the public SSR
 * profile page only dehydrates the first 30 rows per portfolio — but it
 * honours ?collection={id}&query={text}, returning the first 30 rows
 * matching the search (name/set/number), and sends
 * Access-Control-Allow-Origin: *. So the browser slices a truncated
 * portfolio by search terms and unions the rows, stopping as soon as
 * the union copies equal Collectr's own expected total. Proven live
 * 2026-12-16 on @kalun Pokemon Singles 1-5 (116 rows / 157 copies exact);
 * see SHOWCASE_ALTERNATIVES.md. A union that never reaches the expected
 * total is reported incomplete — never imported partially.
 *
 * Plain script (no build step): defines global ShowcaseSlice. The same
 * file is loaded by tests via vm so the shipped logic is the tested logic.
 * Parser/mapper mirror src/showcase.js (server side). */
const ShowcaseSlice = (() => {
  const PAGE_BASE = 'https://app.getcollectr.com';
  const RAW_GRADE_ID = '52';
  const GRADE_LABELS = {
    9: 'PSA 8', 11: 'PSA 9', 12: 'PSA 10',
    29: 'BGS 9', 31: 'BGS 10', 32: 'BGS BL10',
    49: 'CGC 9', 51: 'CGC Gem Mint 10', 53: 'CGC Pristine 10',
  };
  const CHAR_QUERIES = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');

  function mapProduct(p) {
    const gradeId = p && p.grade_id != null ? String(p.grade_id) : null;
    const graded = gradeId && gradeId !== RAW_GRADE_ID
      ? (p.grade_company && !GRADE_LABELS[gradeId]
          ? `${p.grade_company} (grade_id ${gradeId})`
          : GRADE_LABELS[gradeId] || `grade_id ${gradeId}`)
      : false;
    const qty = parseInt(p && p.quantity, 10);
    return {
      name: String((p && p.product_name) || '').trim().replace(/\s+/g, ' '),
      set: String((p && p.catalog_group) || '').trim(),
      number: !p || p.card_number == null ? '' : String(p.card_number).trim(),
      variant: String((p && p.product_sub_type) || '').trim(),
      condition: p && p.card_condition ? String(p.card_condition).trim() : null,
      qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
      game: String((p && p.catalog_category_name) || '').trim() || null,
      graded,
      sealed: Boolean(p) && p.is_card === false,
      collectrProductId: !p || p.product_id == null ? null : String(p.product_id),
      rarity: p && p.rarity ? String(p.rarity).trim() : null,
      gradeId,
    };
  }

  // Extract the dehydrated Showcase page object from SSR HTML (Next.js
  // flight payload). Same extraction as src/showcase.js.
  function extractPageFromHtml(html) {
    const text = String(html || '');
    let flight = '';
    const marker = 'self.__next_f.push([1,';
    for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) {
      const i = at + marker.length;
      if (text[i] !== '"') continue;
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\') j += 2;
        else if (text[j] === '"') break;
        else j++;
      }
      try { flight += JSON.parse(text.slice(i, j + 1)); } catch { /* skip chunk */ }
    }
    const collMatch = flight.match(/"collections":\s*\[/);
    if (!collMatch) return null;
    const collAt = collMatch.index;
    const pagesAt = flight.lastIndexOf('"pages":[', collAt);
    let start = pagesAt !== -1 ? flight.indexOf('{', pagesAt) : -1;
    if (start === -1 || start > collAt) {
      start = Math.max(flight.lastIndexOf('{"user":', collAt),
        flight.lastIndexOf('{"handle":', collAt));
    }
    if (start === -1) return null;
    let depth = 0, inStr = false, esc = false;
    for (let k = start; k < flight.length; k++) {
      const ch = flight[k];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try { return JSON.parse(flight.slice(start, k + 1)); } catch { return null; }
      }
    }
    return null;
  }

  const intOrNull = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  };

  function parsePage(page) {
    if (!page || typeof page !== 'object'
        || !Array.isArray(page.collections) || !Array.isArray(page.products)) return null;
    const totals = {
      cards: intOrNull(page.total_cards),
      sealed: intOrNull(page.total_sealed),
      graded: intOrNull(page.total_graded),
    };
    const expectedQty = [totals.cards, totals.sealed, totals.graded].every((n) => n != null)
      ? totals.cards + totals.sealed + totals.graded : null;
    return { rows: page.products.map(mapProduct), totals, expectedQty };
  }

  // Row identity for dedupe across slices: same product in same
  // condition/grade/variant is the same holding row wherever it appears.
  function rowKey(r) {
    return [r.collectrProductId || '', r.name, r.set, r.number, r.variant || '',
      r.condition || '', r.gradeId || '', r.sealed ? 'sealed' : 'card'].join('|');
  }

  function sliceUrl(profileId, portfolioId, query) {
    const params = new URLSearchParams({ collection: portfolioId });
    if (query) params.set('query', query);
    return `${PAGE_BASE}/showcase/profile/${encodeURIComponent(profileId)}?${params}`;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* Slice one truncated portfolio until the union copies reach
   * expectedQty (early stop) or queries run out.
   * opts: { fetchImpl, profileId, portfolioId, expectedQty,
   *         concurrency=4, delayMs=150, onProgress, isCancelled }
   * Resolves { rows, totalQty, complete, cancelled, slicesUsed, failures }.
   * Throws only when even the seed page cannot be read/parsed. */
  async function slicePortfolio(opts) {
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const concurrency = Math.max(1, Math.min(8, opts.concurrency || 4));
    const delayMs = opts.delayMs ?? 150;
    const expectedQty = opts.expectedQty;
    const union = new Map();
    let slicesUsed = 0;
    let failures = 0;
    const totalQty = () => {
      let n = 0;
      for (const r of union.values()) n += r.qty;
      return n;
    };
    const done = () => expectedQty != null && totalQty() >= expectedQty;
    const cancelled = () => Boolean(opts.isCancelled && opts.isCancelled());
    const progress = (phase) => {
      if (opts.onProgress) {
        opts.onProgress({
          phase, slicesUsed, rowsFound: union.size,
          copiesFound: totalQty(), expectedQty,
        });
      }
    };

    async function fetchSlice(query) {
      const url = sliceUrl(opts.profileId, opts.portfolioId, query);
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt++) { // retry once
        try {
          const res = await fetchImpl(url, { headers: { accept: 'text/html' } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const page = parsePage(extractPageFromHtml(await res.text()));
          if (!page) throw new Error('no portfolio data in page');
          return page;
        } catch (e) {
          lastError = e;
          if (attempt === 0 && delayMs) await sleep(delayMs * 2);
        }
      }
      throw lastError || new Error('slice failed');
    }

    function absorb(page) {
      for (const row of page.rows) {
        const key = rowKey(row);
        const prev = union.get(key);
        // Same row seen via several slices: keep the larger qty reading
        // (identical in practice; guards a mid-read quantity change).
        if (!prev || row.qty > prev.qty) union.set(key, row);
      }
    }

    async function runQueries(queries, phase) {
      let next = 0;
      async function worker() {
        while (next < queries.length && !done() && !cancelled()) {
          const query = queries[next++];
          if (delayMs) await sleep(delayMs);
          if (done() || cancelled()) break;
          try {
            absorb(await fetchSlice(query));
          } catch {
            failures++; // one bad slice must not sink the union
          }
          slicesUsed++;
          progress(phase);
        }
      }
      await Promise.all(Array.from(
        { length: Math.min(concurrency, queries.length) }, worker));
    }

    // Seed: the plain collection page (first 30 rows, same as server read).
    absorb(await fetchSlice(''));
    slicesUsed++;
    progress('seed');
    if (!done() && !cancelled()) await runQueries(CHAR_QUERIES, 'characters');
    if (!done() && !cancelled()) {
      // Set-name refinement: search matches set names, which surfaces
      // rows whose name/number contain none of the sliced characters
      // in a matchable token (proven necessary for the last 2 rows).
      const sets = [...new Set([...union.values()].map((r) => r.set).filter(Boolean))];
      await runQueries(sets, 'sets');
    }
    const copies = totalQty();
    return {
      rows: [...union.values()],
      totalQty: copies,
      complete: expectedQty != null && copies === expectedQty,
      cancelled: cancelled(),
      slicesUsed,
      failures,
    };
  }

  return {
    CHAR_QUERIES, mapProduct, extractPageFromHtml, parsePage,
    rowKey, sliceUrl, slicePortfolio,
  };
})();
