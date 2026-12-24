// api/comments.js
// ────────────────────────────────────────────────────────────────────────────
// 1) POST /api/comments                 — manually pasted comments (existing e-com paste workflow, UNCHANGED)
//    Body: { model_id, source, comment_date (optional), texts: ["line1", "line2", ...] }
//
// 2) GET  /api/comments?action=ecom-targets
//    → list of models (with Amazon/Flipkart URLs) whose sentiment window is still open.
//      Used by the local review-scraper to know WHAT to scrape.
//
// 3) POST /api/comments?action=ecom-ingest
//    Body: { model_id, source: 'Amazon'|'Flipkart',
//            reviews: [{ text, date (YYYY-MM-DD, optional), rating (1-5, optional), verified (bool, optional) }] }
//    → inserts only NEW reviews and replies { added, attempted }.
//      The scraper stops paging as soon as a page adds 0 new reviews (= it reached already-known reviews).
//
// 4) POST /api/comments?action=ecom-rating   (collector)  Body: { model_id, source, rating_avg, rating_count, review_count, stars:{1..5} }
//    → saves today's Amazon/Flipkart rating summary into `ecom_ratings` (one row per model+source+day).
// 6) POST /api/comments?action=ecom-offer    (collector)  Body: { model_id, source, price, mrp, discount_pct, offers:[{type,text}] }
// 7) GET  /api/comments?action=ecom-offers    (dashboard, viewer login) → latest offers row per model+source.
// 8) POST /api/comments?action=ecom-spec-text (collector) Body: { model_id, source:'Amazon'|'Flipkart', url, text } -> Claude extracts specs -> table spec_sources
// 9) GET  /api/comments?action=spec-verified&model_id=X (dashboard, viewer) -> verified specs of ONE model (2-source rule)
// 5) GET  /api/comments?action=ecom-ratings   (dashboard, viewer login) → latest rating row per model+source.
//
// Auth for (2), (3) and (4): EITHER the admin token (x-auth-token) OR "Authorization: Bearer <SCRAPER_TOKEN>"
//   (SCRAPER_TOKEN = a new env var on Vercel; CRON_SECRET also works). So the scraper never needs your admin password.
// CORS is enabled for these two actions for amazon.in / flipkart.com only (browser-only collector).
// ────────────────────────────────────────────────────────────────────────────

const specs = require('../lib/specs');
const { getSupabaseClient } = require('../lib/supabase');
const { requireAdmin, requireViewer } = require('../lib/auth');

// Same hashing as before, so scraped reviews dedupe against manually pasted ones with identical text.
function hashText(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return 'h' + (h >>> 0).toString(36);
}

// True if the caller sent a scraper secret (SCRAPER_TOKEN, or the existing CRON_SECRET);
// otherwise falls back to the normal admin check (requireAdmin writes the 401 itself when it fails).
function allowScraperOrAdmin(req, res) {
  const auth = req.headers['authorization'] || '';
  for (const secret of [process.env.SCRAPER_TOKEN, process.env.CRON_SECRET]) {
    if (secret && auth === `Bearer ${secret}`) return true;
  }
  return requireAdmin(req, res);
}

// CORS: lets the browser-only collector script (running inside an amazon.in / flipkart.com tab)
// talk to the two ecom-* actions. ONLY those sites are allowed, and every call still needs the token.
const ALLOWED_ORIGINS = ['https://www.amazon.in', 'https://amazon.in', 'https://www.flipkart.com', 'https://flipkart.com', 'https://www.gsmarena.com', 'https://gsmarena.com', 'https://www.91mobiles.com', 'https://91mobiles.com'];
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
}

module.exports = async (req, res) => {
  const action = req.query.action || '';

  // Browser pre-flight check for the scraper actions (answered before any auth)
  if (action.startsWith('ecom-')) {
    applyCors(req, res);
    if (req.method === 'OPTIONS') return res.status(204).end();
  }

  // ── Link finder, part 1: which models have NO Amazon / Flipkart link yet? (GET ?action=ecom-missing-links&source=Amazon|Flipkart[&all=1]) ──
  //    all=1 -> every open model (used by the "relink" option to re-check existing links).
  if (action === 'ecom-missing-links') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!allowScraperOrAdmin(req, res)) return;
    const source = req.query.source;
    if (!['Amazon', 'Flipkart'].includes(source)) return res.status(400).json({ error: 'source must be Amazon or Flipkart' });
    try {
      const supabase = getSupabaseClient();
      const col = source === 'Amazon' ? 'amazon_url' : 'flipkart_url';
      const { data, error } = await supabase.from('models').select('model_id, model, brand, amazon_url, flipkart_url, sentiment_frozen_at').order('model_id');
      if (error) throw new Error(error.message);
      const today = new Date().toISOString().slice(0, 10);
      const models = (data || [])
        .filter(m => !m.sentiment_frozen_at || m.sentiment_frozen_at >= today)          // only models still being tracked
        .filter(m => req.query.all === '1' || !m[col]);
      return res.status(200).json({ models });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // ── Link finder, part 2: save the link the collector picked (POST {model_id, source, url, force}) ──
  //    Only fills an EMPTY link, unless force:true (relink). The URL is cleaned: Amazon -> https://www.amazon.in/dp/<ASIN>; Flipkart -> product address (+ ?pid=).
  if (action === 'ecom-set-url') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!allowScraperOrAdmin(req, res)) return;
    const { model_id, source, url, force } = req.body || {};
    if (!model_id || !['Amazon', 'Flipkart'].includes(source) || !url) return res.status(400).json({ error: 'model_id, source (Amazon|Flipkart) and url are required.' });
    let clean = null;
    if (source === 'Amazon') {
      const a = String(url).match(/amazon\.in\/(?:[^/]+\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      if (a) clean = 'https://www.amazon.in/dp/' + a[1].toUpperCase();
    } else {
      const f = String(url).match(/^https:\/\/www\.flipkart\.com\/[a-z0-9-]+\/p\/itm[a-z0-9]+/i);
      const pid = String(url).match(/[?&]pid=([A-Z0-9]+)/);
      if (f) clean = f[0] + (pid ? '?pid=' + pid[1] : '');
    }
    if (!clean) return res.status(400).json({ error: 'That is not a valid ' + source + ' product link.' });
    try {
      const supabase = getSupabaseClient();
      const col = source === 'Amazon' ? 'amazon_url' : 'flipkart_url';
      const { data: cur, error: gErr } = await supabase.from('models').select(col).eq('model_id', model_id).single();
      if (gErr) throw new Error(gErr.message);
      if (cur && cur[col] && !force) return res.status(200).json({ saved: false, reason: 'already has a link' });
      const { error } = await supabase.from('models').update({ [col]: clean }).eq('model_id', model_id);
      if (error) throw new Error(error.message);
      return res.status(200).json({ saved: true, url: clean });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // ── (2) Which models should the scraper visit? ──
  if (action === 'ecom-targets') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!allowScraperOrAdmin(req, res)) return;
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase
        .from('models')
        .select('model_id, model, amazon_url, flipkart_url, sentiment_frozen_at')
        .or('amazon_url.not.is.null,flipkart_url.not.is.null')
        .order('model_id');
      if (error) throw new Error(error.message);
      const today = new Date().toISOString().slice(0, 10);
      // Only models whose sentiment window is still open (older ones would be ignored in scoring anyway)
      const open = (data || []).filter(m => !m.sentiment_frozen_at || m.sentiment_frozen_at >= today);

      // How many Amazon / Flipkart reviews are already saved per model. The collector uses it to SKIP models that
      // are already well covered (so a restarted backfill does not redo finished models). Read in pages of 1000.
      const have = {};
      for (let from = 0; ; from += 1000) {
        const { data: rows, error: cErr } = await supabase
          .from('comments').select('model_id, source').in('source', ['Amazon', 'Flipkart'])
          .order('id').range(from, from + 999);
        if (cErr) throw new Error(cErr.message);
        (rows || []).forEach(r => {
          const h = have[r.model_id] = have[r.model_id] || { Amazon: 0, Flipkart: 0 };
          h[r.source]++;
        });
        if (!rows || rows.length < 1000) break;
      }
      // Which models already have specs saved from Amazon / Flipkart (specs do not change daily -> collector reads them once)
      const haveSpec = {};
      try {
        const { data: sp } = await supabase.from('spec_sources').select('model_id, source').in('source', ['Amazon', 'Flipkart', 'GSMArena', '91mobiles']);
        (sp || []).forEach(r => { haveSpec[r.model_id + '|' + r.source] = true; });
      } catch (_) { /* table not created yet */ }
      const targets = open.map(m => ({
        ...m,
        have_spec_amazon: !!haveSpec[m.model_id + '|Amazon'],
        have_spec_flipkart: !!haveSpec[m.model_id + '|Flipkart'],
        have_spec_gsmarena: !!haveSpec[m.model_id + '|GSMArena'],
        have_spec_91mobiles: !!haveSpec[m.model_id + '|91mobiles'],
        have_amazon: (have[m.model_id] || {}).Amazon || 0,
        have_flipkart: (have[m.model_id] || {}).Flipkart || 0,
      }));
      return res.status(200).json({ targets });
    } catch (e) {
      console.error('ecom-targets failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (3) Receive scraped reviews ──
  if (action === 'ecom-ingest') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!allowScraperOrAdmin(req, res)) return;
    const { model_id, source, reviews } = req.body || {};
    if (!model_id || !['Amazon', 'Flipkart'].includes(source) || !Array.isArray(reviews)) {
      return res.status(400).json({ error: 'Body must include model_id, source (Amazon|Flipkart) and a reviews array.' });
    }
    try {
      const supabase = getSupabaseClient();
      const seen = new Set();
      const rows = [];
      for (const r of reviews) {
        const text = (r.text || '').trim();
        if (!text) continue;
        const id = `${source}_${model_id}_${hashText(text)}`;
        if (seen.has(id)) continue;           // same text twice in one batch
        seen.add(id);
        rows.push({
          id, model_id, source, comment_text: text,
          comment_date: /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') ? r.date : null,
          rating: Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5 ? r.rating : null,
          verified_purchase: typeof r.verified === 'boolean' ? r.verified : null,
        });
      }
      if (!rows.length) return res.status(200).json({ added: 0, attempted: 0 });
      // ignoreDuplicates → already-known reviews are skipped; .select() returns ONLY the newly inserted rows
      const { data, error } = await supabase.from('comments').upsert(rows, { onConflict: 'id', ignoreDuplicates: true }).select('id');
      if (error) throw new Error(error.message);
      return res.status(200).json({ added: (data || []).length, attempted: rows.length });
    } catch (e) {
      console.error('ecom-ingest failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (4) Rating summary from the collector: average stars + how many people rated + star-wise counts ──
  if (action === 'ecom-rating') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!allowScraperOrAdmin(req, res)) return;
    const { model_id, source, rating_avg, rating_count, review_count, stars } = req.body || {};
    if (!model_id || !['Amazon', 'Flipkart'].includes(source)) {
      return res.status(400).json({ error: 'Body must include model_id and source (Amazon|Flipkart).' });
    }
    const num = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
    const int = v => (num(v) === null ? null : Math.round(num(v)));
    try {
      const supabase = getSupabaseClient();
      const row = {
        model_id, source,
        captured_on: new Date().toISOString().slice(0, 10),
        rating_avg: num(rating_avg) !== null && num(rating_avg) >= 0 && num(rating_avg) <= 5 ? num(rating_avg) : null,
        rating_count: int(rating_count), review_count: int(review_count),
        star_1: int(stars && stars[1]), star_2: int(stars && stars[2]), star_3: int(stars && stars[3]),
        star_4: int(stars && stars[4]), star_5: int(stars && stars[5]),
      };
      const { error } = await supabase.from('ecom_ratings').upsert(row, { onConflict: 'model_id,source,captured_on' });
      if (error) throw new Error(error.message);
      return res.status(200).json({ saved: true });
    } catch (e) {
      console.error('ecom-rating failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (5) Dashboard read: latest rating row per model + source (newest day wins) ──
  if (action === 'ecom-ratings') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!requireViewer(req, res)) return;
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.from('ecom_ratings').select('*').order('captured_on', { ascending: false }).limit(5000);
      if (error) throw new Error(error.message);
      const latest = {};
      for (const r of data || []) { const k = r.model_id + '|' + r.source; if (!latest[k]) latest[k] = r; }
      return res.status(200).json({ ratings: Object.values(latest) });
    } catch (e) {
      console.error('ecom-ratings failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (6) Collector: today's price / MRP / discount and the list of bank-card + other offers ──
  if (action === 'ecom-offer') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!allowScraperOrAdmin(req, res)) return;
    const { model_id, source, price, mrp, discount_pct, deal_price, offers, variant, variants } = req.body || {};
    if (!model_id || !['Amazon', 'Flipkart'].includes(source)) {
      return res.status(400).json({ error: 'Body must include model_id and source (Amazon|Flipkart).' });
    }
    const num = v => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    // keep only well-formed offers, trimmed, max 20
    const cleanOffers = (Array.isArray(offers) ? offers : [])
      .map(o => ({ type: String((o && o.type) || 'Offer').slice(0, 40), text: String((o && o.text) || '').trim().slice(0, 400) }))
      .filter(o => o.text.length >= 8).slice(0, 20);
    try {
      const supabase = getSupabaseClient();
      // SAFETY: a price far away from the phone's launch price is a misread (e.g. "₹24,098.00" read as 2409800). Reject the capture.
      {
        const { data: lm } = await supabase.from('models').select('launch_price_inr').eq('model_id', model_id).single();
        const lp = lm && Number(lm.launch_price_inr);
        const p0 = num(price);
        if (lp > 0 && p0 && (p0 > lp * 3 || p0 < lp * 0.2)) {
          return res.status(200).json({ saved: false, rejected: 'price ₹' + p0 + ' vs launch ₹' + lp });
        }
        if (!lp && p0 && p0 > 150000) return res.status(200).json({ saved: false, rejected: 'price above ₹1,50,000' });
      }
      const row = {
        model_id, source,
        captured_on: new Date().toISOString().slice(0, 10),
        price: num(price), mrp: num(mrp), deal_price: num(deal_price),
        discount_pct: num(discount_pct) !== null && num(discount_pct) >= 0 && num(discount_pct) <= 90 ? num(discount_pct) : null,
        offers: cleanOffers,
        variant: variant ? String(variant).slice(0, 100) : null,      // e.g. "6 GB RAM · 128 GB" - which variant this price is for
      };
      let { error } = await supabase.from('ecom_offers').upsert(row, { onConflict: 'model_id,source,captured_on' });
      if (error && /deal_price|variant/i.test(error.message)) {    // a column is not added yet -> save without the optional ones
        const { deal_price: _d, variant: _v, ...plain } = row;
        if (!/deal_price/i.test(error.message)) plain.deal_price = row.deal_price;
        ({ error } = await supabase.from('ecom_offers').upsert(plain, { onConflict: 'model_id,source,captured_on' }));
      }
      if (error) throw new Error(error.message);
      // Every RAM/storage variant seen today (table ecom_variants; skipped quietly if the table is not created yet)
      let variantsSaved = 0;
      if (Array.isArray(variants) && variants.length) {
        const vrows = variants.slice(0, 12).map(v => ({
          model_id, source, captured_on: row.captured_on,
          variant_key: String((v && v.variant) || 'default').trim().slice(0, 60) || 'default',
          variant: v && v.variant ? String(v.variant).slice(0, 100) : null,
          price: num(v && v.price), mrp: num(v && v.mrp),
          deal_price: num(v && v.deal_price) && num(v.price) && num(v.deal_price) < num(v.price) ? num(v.deal_price) : null,
          url: v && v.url ? String(v.url).slice(0, 300) : null,
        })).filter(v => v.price && v.price >= 3000);
        if (vrows.length) {
          const { error: vErr } = await supabase.from('ecom_variants').upsert(vrows, { onConflict: 'model_id,source,captured_on,variant_key' });
          if (!vErr) variantsSaved = vrows.length; else console.warn('ecom_variants not saved:', vErr.message);
        }
      }
      // The price the collector read on the live product page is the freshest listing price we have: keep the model's
      // top-card price (Amazon ₹ / Flipkart ₹) in step with it, so the cards and the offers panel never disagree.
      // (A reading below 3000 is treated as a misread and ignored.)
      if (row.price && row.price >= 3000) {
        const col = source === 'Amazon' ? 'amazon_price' : 'flipkart_price';
        await supabase.from('models').update({ [col]: row.price, price_last_updated: row.captured_on }).eq('model_id', model_id);
        try { await supabase.from('models').update({ [col + '_on']: row.captured_on }).eq('model_id', model_id); } catch (_) {}   // per-platform date (add_price_on.sql)
      }
      return res.status(200).json({ saved: true, offers: cleanOffers.length, variants: variantsSaved });
    } catch (e) {
      console.error('ecom-offer failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (7) Dashboard read: latest offers row per model + source ──
  if (action === 'ecom-offers') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!requireViewer(req, res)) return;
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.from('ecom_offers').select('*').order('captured_on', { ascending: false }).limit(5000);
      if (error) throw new Error(error.message);
      const latest = {};
      for (const r of data || []) { const k = r.model_id + '|' + r.source; if (!latest[k]) latest[k] = r; }
      // latest day's variants per model + platform (empty list if the table does not exist yet)
      let variants = [];
      try {
        const { data: vd } = await supabase.from('ecom_variants').select('*').order('captured_on', { ascending: false }).limit(5000);
        const newest = {};
        for (const r of vd || []) { const k = r.model_id + '|' + r.source; if (!newest[k]) newest[k] = r.captured_on; }
        variants = (vd || []).filter(r => r.captured_on === newest[r.model_id + '|' + r.source]);
      } catch (_) { /* table not created yet */ }
      return res.status(200).json({ offers: Object.values(latest), variants });
    } catch (e) {
      console.error('ecom-offers failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (8) Collector: raw spec text of the product page (Amazon "Technical details" / Flipkart "Specifications") ──
  // The text is turned into fields by Claude (Haiku) and kept per model + source; verification happens when the dashboard reads.
  if (action === 'ecom-spec-text') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (!allowScraperOrAdmin(req, res)) return;
    const { model_id, source, url, text } = req.body || {};
    if (!model_id || !['Amazon', 'Flipkart', 'GSMArena', '91mobiles'].includes(source) || !text) {
      return res.status(400).json({ error: 'Body must include model_id, source (Amazon|Flipkart|GSMArena|91mobiles) and text.' });
    }
    try {
      const supabase = getSupabaseClient();
      const { data: m } = await supabase.from('models').select('model').eq('model_id', model_id).single();
      const fields = await specs.extractSpecs(text, { modelName: m && m.model, source });
      const { error } = await supabase.from('spec_sources').upsert(
        { model_id, source, url: url || null, fields, fetched_at: new Date().toISOString() }, { onConflict: 'model_id,source' });
      if (error) throw new Error(error.message);
      return res.status(200).json({ saved: true, fields_found: Object.keys(fields).length });
    } catch (e) {
      console.error('ecom-spec-text failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (9) Dashboard read: the verified specs of ONE model ──
  if (action === 'spec-verified') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    if (!requireViewer(req, res)) return;
    const model_id = req.query.model_id;
    if (!model_id) return res.status(400).json({ error: 'model_id required' });
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.from('spec_sources').select('*').eq('model_id', model_id);
      if (error) throw new Error(error.message);
      // RAM / storage options also come from the variant tiles the collector read on Amazon / Flipkart (ecom_variants, latest day per platform).
      // Those tiles list EVERY option (4/64, 4/128, 6/128, 6/256 ...), the single product page does not. Merged into that platform's spec row.
      const rows = (data || []).map(r => ({ ...r, fields: { ...(r.fields || {}) } }));
      try {
        const { data: vr } = await supabase.from('ecom_variants').select('source, captured_on, variant').eq('model_id', model_id).order('captured_on', { ascending: false }).limit(200);
        const latest = {};
        (vr || []).forEach(v => { if (!latest[v.source]) latest[v.source] = v.captured_on; });
        const bySrc = {};
        (vr || []).filter(v => v.captured_on === latest[v.source]).forEach(v => {
          const m = String(v.variant || '').match(/(\d{1,2})\s*GB RAM\s*·\s*(\d{1,4})\s*(GB|TB)/i);
          if (!m) return;
          const o = bySrc[v.source] = bySrc[v.source] || { ram: new Set(), sto: new Set() };
          o.ram.add(+m[1]); o.sto.add(/TB/i.test(m[3]) ? +m[2] * 1024 : +m[2]);
        });
        Object.keys(bySrc).forEach(src => {
          let row = rows.find(r => r.source === src);
          if (!row) { row = { model_id, source: src, url: null, fetched_at: latest[src], fields: {} }; rows.push(row); }
          const merge = (key, set) => { const old = Array.isArray(row.fields[key]) ? row.fields[key] : []; row.fields[key] = [...new Set([...old, ...set])].sort((a, b) => a - b); };
          merge('ram_gb', bySrc[src].ram); merge('storage_gb', bySrc[src].sto);
        });
      } catch (_) { /* ecom_variants not created yet: ignore */ }
      return res.status(200).json({
        fields: specs.FIELDS.map(f => ({ key: f.key, label: f.label, group: f.group })),
        sources: rows.map(r => ({ source: r.source, fetched_at: r.fetched_at, url: r.url })),
        verified: specs.verifyModel(rows),
      });
    } catch (e) {
      console.error('spec-verified failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  // ── (1) Original behaviour: manual paste ──
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAdmin(req, res)) return;

  const { model_id, source, comment_date, texts } = req.body || {};
  if (!model_id || !source || !Array.isArray(texts) || texts.length === 0) {
    return res.status(400).json({ error: 'Body must include model_id, source, and a non-empty texts array.' });
  }
  if (!['Amazon', 'Flipkart', 'YouTube'].includes(source)) {
    return res.status(400).json({ error: 'source must be Amazon, Flipkart, or YouTube.' });
  }

  try {
    const supabase = getSupabaseClient();
    const rows = texts.filter(t => t && t.trim()).map(t => ({
      id: `${source}_${model_id}_${hashText(t.trim())}`,
      model_id, source, comment_text: t.trim(), comment_date: comment_date || null,
    }));

    const { data, error } = await supabase.from('comments').upsert(rows, { onConflict: 'id', ignoreDuplicates: true }).select();
    if (error) throw new Error(error.message);

    res.status(200).json({ added: data.length, attempted: rows.length, comments: data });
  } catch (e) {
    console.error('POST /api/comments failed:', e);
    res.status(500).json({ error: e.message });
  }
};
