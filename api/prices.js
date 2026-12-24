// api/prices.js
// Merged: update-price + bulk-update-ratings + ecom-scrape
// POST /api/prices?action=update     — single price update
// POST /api/prices?action=ratings    — bulk ratings from Excel
// GET  /api/prices?action=scrape     — auto-fetch prices from Amazon/Flipkart (batch of 5)
// GET  /api/prices?action=scrape&force=true — re-fetch even if already done today
// GET  /api/prices?action=history&model_id=X — price trend data for the dashboard (viewer login)
// GET  /api/prices?action=dispatch-gh — (Vercel cron) start the daily GitHub Actions workflows

const { getSupabaseClient } = require('../lib/supabase');
const { requireAdmin, requireViewer } = require('../lib/auth');

// ---- E-com price scraping helpers ----------------------------------------

const SCRAPE_BATCH_SIZE = 2; // models per call — each model now fetches every known variant page; the workflow loops until nothing is pending

function extractPriceFromHtml(html, source) {
  // Try JSON-LD first (most reliable across both platforms)
  const jsonLdMatches = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of jsonLdMatches) {
    const inner = block.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
    try {
      const data = JSON.parse(inner);
      const objs = Array.isArray(data) ? data : [data];
      for (const obj of objs) {
        if (obj['@type'] === 'Product' || obj['@type'] === 'SoftwareApplication') {
          const offers = obj.offers || obj.Offers;
          if (offers) {
            const price = (Array.isArray(offers) ? offers[0] : offers).price;
            if (price && !isNaN(parseFloat(price))) return parseFloat(price);
          }
        }
      }
    } catch (_) { /* JSON parse failed — try next */ }
  }

  if (source === 'amazon') {
    let m = html.match(/data-asin-price="([0-9,]+(?:\.[0-9]+)?)"/);
    if (m) return parseFloat(m[1].replace(/,/g, ''));
    m = html.match(/"priceAmount"\s*:\s*"?([0-9,]+(?:\.[0-9]+)?)"?/);
    if (m) return parseFloat(m[1].replace(/,/g, ''));
    m = html.match(/<span[^>]+id="priceblock_ourprice"[^>]*>[\s\S]*?₹\s*([0-9,]+)/);
    if (m) return parseFloat(m[1].replace(/,/g, ''));
    const regexes = [
      /"buyingPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/,
      /"price"\s*:\s*"?([0-9]+(?:\.[0-9]+)?)"/,
      /class="a-price-whole">([0-9,]+)</,
    ];
    for (const re of regexes) {
      const match = html.match(re);
      if (match) { const p = parseFloat(match[1].replace(/,/g, '')); if (p > 1000 && p < 200000) return p; }
    }
  }

  if (source === 'flipkart') {
    let m = html.match(/"finalPrice"\s*:\s*([0-9]+)/);
    if (m) return parseFloat(m[1]);
    m = html.match(/"price"\s*:\s*([0-9]+)/);
    if (m) { const p = parseFloat(m[1]); if (p > 1000 && p < 200000) return p; }
    m = html.match(/class="Nx9bqj[^"]*">₹([0-9,]+)/);
    if (m) return parseFloat(m[1].replace(/,/g, ''));
    m = html.match(/₹\s*([0-9,]{4,8})/);
    if (m) { const p = parseFloat(m[1].replace(/,/g, '')); if (p > 1000 && p < 200000) return p; }
  }

  return null;
}

// Extract product image URL from HTML (Amazon/Flipkart)
function extractImageFromHtml(html, source) {
  if (source === 'amazon') {
    // Amazon: landingImageUrl or colorImages JSON blob
    let m = html.match(/"landingImageUrl"\s*:\s*"([^"]+)"/);
    if (m) return m[1].replace(/\\u0026/g, '&');

    m = html.match(/"hiRes"\s*:\s*"(https:\/\/m\.media-amazon\.com\/images\/[^"]+)"/);
    if (m) return m[1];

    m = html.match(/"large"\s*:\s*"(https:\/\/m\.media-amazon\.com\/images\/[^"]+)"/);
    if (m) return m[1];

    // JSON-LD Product image
    const jsonLdMatches = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi) || [];
    for (const block of jsonLdMatches) {
      try {
        const data = JSON.parse(block.replace(/<script[^>]*>/, '').replace(/<\/script>/, ''));
        const objs = Array.isArray(data) ? data : [data];
        for (const obj of objs) {
          if (obj['@type'] === 'Product' && obj.image) {
            const img = Array.isArray(obj.image) ? obj.image[0] : obj.image;
            if (typeof img === 'string' && img.startsWith('http')) return img;
          }
        }
      } catch (_) {}
    }
  }

  if (source === 'flipkart') {
    // Flipkart: "thumbnail":"https://..." in JSON blobs, or og:image
    let m = html.match(/"thumbnail"\s*:\s*"(https:\/\/rukminim[^"]+)"/);
    if (m) return m[1].replace(/\\u0026/g, '&');

    m = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/);
    if (m) return m[1];
  }

  return null;
}

// ---- Base-variant helpers ---------------------------------------------------------
// The daily server run can only read the page's DEFAULT variant (often the highest spec). To keep the price series
// like-for-like we only accept a server price when the page shows the model's BASE variant (smallest RAM, then storage),
// as learned from the browser collector's ecom_variants rows. Otherwise the last base-variant price is kept (its date is shown).
function variantKey(label) {           // "4 GB RAM · 64 GB" -> [4, 64];  "64 GB" (Amazon, no RAM shown) -> [null, 64]
  const t = String(label || '');
  let m = t.match(/(\d+)\s*GB\s*RAM\D+(\d+)\s*(GB|TB)/i);
  if (m) return [Number(m[1]), Number(m[2]) * (/TB/i.test(m[3]) ? 1024 : 1)];
  m = t.match(/(\d+)\s*(GB|TB)/i);
  return m ? [null, Number(m[1]) * (/TB/i.test(m[2]) ? 1024 : 1)] : null;
}
function pageVariantFromTitle(title) { // "(Shadow Black, 64 GB) (4 GB RAM)" or "4GB RAM, 64GB Storage" -> [4, 64]; storage-only titles -> [null, 64]
  let ram = null, rom = null;
  const re = /(\d+)\s*(GB|TB)(\s*RAM)?/gi; let m;
  while ((m = re.exec(String(title || '')))) {
    const n = Number(m[1]) * (/TB/i.test(m[2]) ? 1024 : 1);
    if (m[3]) { if (ram === null) ram = Number(m[1]); } else if (rom === null) rom = n;
  }
  return rom !== null ? [ram, rom] : null;
}
// same variant = same storage, and same RAM whenever both sides state one
function sameVariant(a, b) { return !!a && !!b && a[1] === b[1] && (a[0] === null || b[0] === null || a[0] === b[0]); }
function pickBase(labels) {
  let best = null;
  for (const l of labels) { const k = variantKey(l); if (k && (!best || (k[0] || 0) < (best.k[0] || 0) || ((k[0] || 0) === (best.k[0] || 0) && k[1] < best.k[1]))) best = { l, k }; }
  return best;
}

// Fetch every known variant page (urls learned by the browser collector) of one model on one platform, one after another.
// A page is accepted only if its title shows the SAME RAM/storage as the stored variant and the price is plausible
// (0.5x-1.6x of that variant's last price). Accepted prices are saved to ecom_variants for today; a row already saved
// today by the browser collector (it also has MRP / bank-offer price) is never overwritten.
async function fetchVariantPrices(supabase, modelId, source, vars, today, log) {
  const origin = source === 'Amazon' ? 'https://www.amazon.in' : 'https://www.flipkart.com';
  const todo = vars.filter(v => v.url).slice(0, 5);
  const got = [];
  for (const v of todo) {
    if (got.length) await new Promise(r => setTimeout(r, 1200));   // pause between pages: Flipkart answers HTTP 429 to bursts
    got.push(await (async () => {
    const url = /^https?:/i.test(v.url) ? v.url : origin + v.url;
    const r = await fetchPriceFromUrl(url, source.toLowerCase());
    const want = variantKey(v.variant), seen = pageVariantFromTitle(r.title);
    if (!r.price) return { v, why: r.error || 'no price' };
    if (!sameVariant(want, seen)) return { v, why: 'page variant ' + (seen ? (seen[0] || '-') + '/' + seen[1] : '?') + ' != ' + v.variant };
    if (v.price && (r.price > v.price * 1.6 || r.price < v.price * 0.5)) return { v, why: 'price ' + r.price + ' implausible vs last ' + v.price };
    return { v, price: r.price, url };
    })());
  }
  const ok = got.filter(g => g.price);
  got.filter(g => !g.price).forEach(g => log.push('   ' + source + ' ' + g.v.variant + ': skip (' + g.why + ')'));
  if (ok.length) {
    const rows = ok.map(g => ({ model_id: modelId, source, captured_on: today, variant_key: String(g.v.variant).trim().slice(0, 60), variant: g.v.variant, price: g.price, mrp: null, deal_price: null, url: g.url.slice(0, 300) }));
    try { await supabase.from('ecom_variants').upsert(rows, { onConflict: 'model_id,source,captured_on,variant_key', ignoreDuplicates: true }); } catch (_) {}
  }
  const base = pickBase(ok.map(g => g.v.variant));
  const basePrice = base ? ok.find(g => g.v.variant === base.l).price : null;
  return { basePrice, baseLabel: base ? base.l : null, count: ok.length, total: todo.length };
}

async function fetchPriceFromUrl(url, source) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-IN,en;q=0.9',
    'Cache-Control': 'no-cache',
    'Referer': source === 'amazon' ? 'https://www.amazon.in/' : 'https://www.flipkart.com/',
  };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    clearTimeout(timeoutId);
    if (!resp.ok) return { price: null, image: null, error: `HTTP ${resp.status}` };
    const html = await resp.text();
    const price = extractPriceFromHtml(html, source);
    const image = extractImageFromHtml(html, source);
    // page title / og:title carries the variant, e.g. "Infinix SMART 20 (Shadow Black, 64 GB) (4 GB RAM)"
    const title = ((html.match(/property=["']og:title["'][^>]*content=["']([^"']*)["']/i) || [])[1]
      || (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '').trim();
    return { price, image, title, error: price ? null : 'Price not found in page' };
  } catch (e) {
    clearTimeout(timeoutId);
    return { price: null, image: null, error: e.name === 'AbortError' ? 'Timeout (15s)' : e.message };
  }
}

// --------------------------------------------------------------------------

module.exports = async (req, res) => {
  // scrape action supports GET (cron) and POST (manual); everything else is POST-only
  const action = req.query.action || 'update';
  if (action === 'scrape' || action === 'dispatch-gh' || action === 'history') {
    if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  } else {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  }
  // ---- Vercel cron -> GitHub Actions trigger --------------------------------------
  // WHY: GitHub's own `schedule:` trigger is unreliable (late / skipped runs). Vercel's cron is
  // dependable, so Vercel calls this endpoint once a day and we ask GitHub to start the two
  // daily workflows through the API (workflow_dispatch -- never skipped like schedule).
  // Safe to repeat: both workflows finish in seconds when everything is already done today.
  //
  // Auth: Vercel cron sends `Authorization: Bearer <CRON_SECRET>`; an admin token also works
  //       (handy for testing: GET /api/prices?action=dispatch-gh with x-auth-token).
  // Needs env vars: GITHUB_DISPATCH_TOKEN (fine-grained PAT, Actions: read & write),
  //       CRON_SECRET. Optional: GITHUB_REPO (default Rahulsh02526/LavaSocialSentiment), GITHUB_REF (default main).
  if (action === 'dispatch-gh') {
    const cronSecret = process.env.CRON_SECRET;
    const isCron = !!cronSecret && req.headers.authorization === `Bearer ${cronSecret}`;
    if (!isCron && !requireAdmin(req, res)) return;   // requireAdmin already replied on failure

    const token = process.env.GITHUB_DISPATCH_TOKEN;
    if (!token) return res.status(500).json({ error: 'GITHUB_DISPATCH_TOKEN is not set in Vercel env vars.' });
    const repo = process.env.GITHUB_REPO || 'Rahulsh02526/LavaSocialSentiment';
    const ref  = process.env.GITHUB_REF  || 'main';

    // workflow file -> inputs (only send inputs a workflow actually declares, else GitHub returns 422)
    const targets = [
      { file: 'daily-prices.yml',  inputs: { force: 'false' } },
      { file: 'daily-youtube.yml', inputs: undefined },
    ];

    const results = [];
    for (const t of targets) {
      try {
        const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${t.file}/dispatches`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'lava-sip-cron',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(t.inputs ? { ref, inputs: t.inputs } : { ref }),
        });
        // GitHub answers 204 No Content when the run was queued
        results.push({ workflow: t.file, ok: r.status === 204, status: r.status,
                       detail: r.status === 204 ? 'queued' : (await r.text()).slice(0, 300) });
      } catch (e) {
        results.push({ workflow: t.file, ok: false, status: 0, detail: e.message });
      }
    }
    const allOk = results.every(x => x.ok);
    return res.status(allOk ? 200 : 502).json({ success: allOk, results });
  }

  // ---- Price trend for one model (dashboard, viewer login) -------------------------
  //  history : best-price change log (table price_history: one row each time the best price changed - oldest data)
  //  daily   : price per platform per day (table price_daily: filled by the daily price job, from now on)
  if (action === 'history') {
    if (!requireViewer(req, res)) return;
    const model_id = req.query.model_id;
    if (!model_id) return res.status(400).json({ error: 'model_id required' });
    try {
      const supabase = getSupabaseClient();
      const [h, d, m, o, v] = await Promise.all([
        supabase.from('price_history').select('price, source, noted_date').eq('model_id', model_id).order('noted_date', { ascending: true }).limit(2000),
        supabase.from('price_daily').select('source, price, captured_on').eq('model_id', model_id).order('captured_on', { ascending: true }).limit(2000),
        supabase.from('models').select('launch_price_inr, launch_date').eq('model_id', model_id).single(),
        supabase.from('ecom_offers').select('*').eq('model_id', model_id).order('captured_on', { ascending: true }).limit(1500),
        supabase.from('ecom_variants').select('source, captured_on, variant_key, variant, price, mrp, deal_price').eq('model_id', model_id).order('captured_on', { ascending: true }).limit(3000),
      ]);
      // price_daily may not exist yet (SQL not run) -> just return an empty list for it
      return res.status(200).json({
        history: (h.data || []).map(r => ({ date: r.noted_date, price: Number(r.price), source: r.source })),
        daily: d.error ? [] : (d.data || []).map(r => ({ date: r.captured_on, source: r.source, price: Number(r.price) })),
        offers_history: o.error ? [] : (o.data || []),     // one row per platform per captured day (price, MRP, deal price, offers list)
        variants_history: v.error ? [] : (v.data || []),    // price of every RAM/storage variant per platform per day
        launch_price: m.data ? m.data.launch_price_inr : null,
        launch_date: m.data ? m.data.launch_date : null,
      });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (!requireAdmin(req, res)) return;

  const supabase = getSupabaseClient();
  const today = new Date().toISOString().slice(0, 10);

  try {
    if (action === 'update') {
      const { model_id, new_price, source } = req.body || {};
      if (!model_id || !new_price) return res.status(400).json({ error: 'model_id and new_price required.' });
      const { data: model } = await supabase.from('models').select('model').eq('model_id', model_id).single();
      await supabase.from('models').update({ current_price_inr: new_price, price_last_updated: today }).eq('model_id', model_id);
      await supabase.from('price_history').insert({ model_id, price: new_price, source: source || 'manual', noted_date: today });
      return res.status(200).json({ success: true, message: `Price updated for "${model?.model}": ₹${new_price}` });
    }

    if (action === 'ratings') {
      const { rows } = req.body || {};
      if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'rows array required.' });
      const { data: models } = await supabase.from('models').select('model_id, model');
      const modelMap = {};
      (models || []).forEach(m => { modelMap[m.model.toLowerCase().trim()] = m.model_id; });
      const results = [], errors = [];
      for (const row of rows) {
        const modelName = String(row.model || '').trim();
        const source    = String(row.source || '').trim();
        const rating    = parseFloat(row.ecom_rating);
        if (!modelName || !source || isNaN(rating)) { errors.push(`Skipped: missing fields for "${modelName}"`); continue; }
        const model_id = modelMap[modelName.toLowerCase()];
        if (!model_id) { errors.push(`Skipped: model not found — "${modelName}"`); continue; }
        const srcLow = source.toLowerCase();
        const ratingField = srcLow.includes('amazon') ? 'amazon_rating' : srcLow.includes('flipkart') ? 'flipkart_rating' : null;
        const countField  = srcLow.includes('amazon') ? 'amazon_reviews' : srcLow.includes('flipkart') ? 'flipkart_reviews' : null;
        if (!ratingField) { errors.push(`Skipped: unknown source "${source}"`); continue; }
        const upd = { [ratingField]: rating, price_last_updated: today };
        if (row.num_reviews && countField) upd[countField] = parseInt(row.num_reviews);
        const { error } = await supabase.from('models').update(upd).eq('model_id', model_id);
        if (error) { errors.push(`Error updating "${modelName}": ${error.message}`); continue; }
        results.push({ model_id, model: modelName, source, rating });
      }
      return res.status(200).json({ success: true, updated: results.length, errors, message: `${results.length} rating(s) updated.` });
    }

    if (action === 'bulk-variants') {
      // POST /api/prices?action=bulk-variants
      // Body: { rows: [{model, variants: [{ram, rom, launch_price, current_price}]}] }
      const { rows } = req.body || {};
      if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'rows required.' });

      const { data: models } = await supabase.from('models').select('model_id, model, launch_price_inr');
      const modelMap = {};
      (models || []).forEach(m => { modelMap[m.model.toLowerCase().trim()] = m; });

      const results = [], errors = [];

      for (const row of rows) {
        const modelName = String(row.model || '').trim();
        const modelData = modelMap[modelName.toLowerCase()];
        if (!modelData) { errors.push(`Model not found: "${modelName}"`); continue; }

        const validVariants = (row.variants || []).filter(v => v.ram && v.rom && (v.launch_price || v.current_price));
        if (!validVariants.length) continue;

        // build variant_prices object
        const existing = {};
        const { data: curr } = await supabase.from('models').select('variant_prices, base_variant').eq('model_id', modelData.model_id).single();
        Object.assign(existing, curr?.variant_prices || {});

        validVariants.forEach(v => {
          const label = `${v.ram}/${v.rom}`;
          existing[label] = {
            launch: v.launch_price ? parseFloat(v.launch_price) : (existing[label]?.launch || null),
            current: v.current_price ? parseFloat(v.current_price) : (existing[label]?.current || null),
          };
        });

        // base = cheapest launch variant
        const sorted = Object.entries(existing).sort((a,b) => (a[1].launch||999999)-(b[1].launch||999999));
        const base_variant = curr?.base_variant || (sorted[0]?.[0] || null);
        const baseLaunch   = sorted[0]?.[1]?.launch;
        const baseCurrent  = sorted[0]?.[1]?.current;

        const updateData = { variant_prices: existing };
        if (!curr?.base_variant && base_variant) updateData.base_variant = base_variant;
        if (baseLaunch)  updateData.launch_price_inr  = baseLaunch;
        if (baseCurrent) updateData.current_price_inr = baseCurrent;

        await supabase.from('models').update(updateData).eq('model_id', modelData.model_id);

        // price history for current prices
        for (const [label, prices] of Object.entries(existing)) {
          if (prices.current) {
            await supabase.from('price_history').insert({
              model_id: modelData.model_id, price: prices.current,
              source: 'bulk_upload', noted_date: today,
            }).then(() => {}).catch(() => {});
          }
        }

        results.push({ model: modelName, variants: Object.keys(existing).length });
      }

      return res.status(200).json({
        success: true, updated: results.length, errors,
        message: `${results.length} model(s) updated with variant prices.${errors.length ? ` ${errors.length} skipped.` : ''}`,
      });
    }

    if (action === 'variant') {
      // POST /api/prices?action=variant
      // Body: { model_id, variant_label, launch_price, current_price }
      const { model_id, variant_label, launch_price, current_price } = req.body || {};
      if (!model_id || !variant_label) return res.status(400).json({ error: 'model_id and variant_label required.' });

      // get existing variant_prices
      const { data: model } = await supabase.from('models').select('model, variant_prices, base_variant').eq('model_id', model_id).single();
      const existing = model?.variant_prices || {};

      // add/update this variant
      existing[variant_label] = {
        launch: launch_price ? parseFloat(launch_price) : (existing[variant_label]?.launch || null),
        current: current_price ? parseFloat(current_price) : (existing[variant_label]?.current || null),
      };

      // update model — also set base_variant if it's the first/cheapest
      const variants = Object.entries(existing);
      const cheapest = variants.sort((a,b) => (a[1].launch||999999) - (b[1].launch||999999))[0];
      const base_variant = model?.base_variant || (cheapest ? cheapest[0] : null);
      // update launch_price_inr to match base variant if not set
      const basePrice = cheapest?.[1]?.launch;

      const updateData = { variant_prices: existing };
      if (!model?.base_variant && base_variant) updateData.base_variant = base_variant;
      if (basePrice) updateData.launch_price_inr = basePrice;

      await supabase.from('models').update(updateData).eq('model_id', model_id);

      return res.status(200).json({
        success: true,
        message: `Variant "${variant_label}" saved for "${model?.model}".`,
        variant_prices: existing,
      });
    }

    if (action === 'assets') {
      // POST /api/prices?action=assets
      // Body: { rows: [{model, official_website, kv1, kv2, kv3, youtube, x_twitter, instagram, facebook, notes}] }
      const { rows } = req.body || {};
      if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'rows array required.' });

      const { data: models } = await supabase.from('models').select('model_id, model');
      const modelMap = {};
      (models || []).forEach(m => { modelMap[m.model.toLowerCase().trim()] = m.model_id; });

      const results = [], errors = [];

      for (const row of rows) {
        const modelName = String(row.model || '').trim();
        const model_id = modelMap[modelName.toLowerCase()];
        if (!model_id) { errors.push(`Model not found: "${modelName}"`); continue; }

        const assetTypes = [
          { type: 'website',   platform: 'brand_site',  url: row.official_website, campaign_name: 'Official Website' },
          { type: 'kv',        platform: 'print_digital', url: row.kv1, campaign_name: 'KV 1' },
          { type: 'kv',        platform: 'print_digital', url: row.kv2, campaign_name: 'KV 2' },
          { type: 'kv',        platform: 'print_digital', url: row.kv3, campaign_name: 'KV 3' },
          { type: 'video',     platform: 'YouTube',       url: row.youtube, campaign_name: 'Official YouTube' },
          { type: 'post',      platform: 'X',             url: row.x_twitter, campaign_name: 'X / Twitter' },
          { type: 'post',      platform: 'Instagram',     url: row.instagram, campaign_name: 'Instagram' },
          { type: 'post',      platform: 'Facebook',      url: row.facebook, campaign_name: 'Facebook' },
        ].filter(a => a.url && String(a.url).trim().startsWith('http'));

        if (!assetTypes.length) { errors.push(`No valid URLs for "\${modelName}"`); continue; }

        const toInsert = assetTypes.map(a => ({
          model_id,
          type: a.type,
          platform: a.platform,
          campaign_name: a.campaign_name,
          url: String(a.url).trim(),
          notes: row.notes || null,
          tags: [],
          asset_date: null,
        }));

        // insert all assets in one batch — delete existing first to avoid duplicates
        await supabase.from('marketing_assets').delete().eq('model_id', model_id);
        if (toInsert.length > 0) {
          const { error: insertErr } = await supabase.from('marketing_assets').insert(toInsert);
          if (insertErr) { errors.push(`Insert failed for "${modelName}": ${insertErr.message}`); continue; }
        }

        results.push({ model: modelName, assets_added: toInsert.length });

        // Auto-analyze first KV image with Claude vision (optional — silent fail)
        try {
          const kvAsset = toInsert.find(a => a.type === 'kv' && a.url?.match(/\.(jpg|jpeg|png|webp)/i));
          if (kvAsset && process.env.ANTHROPIC_API_KEY) {
            const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
              body: JSON.stringify({
                model: 'claude-sonnet-4-6', max_tokens: 400,
                messages: [{ role: 'user', content: [
                  { type: 'image', source: { type: 'url', url: kvAsset.url } },
                  { type: 'text', text: 'Analyse this smartphone marketing creative. Return ONLY a JSON object: {"usp":"main benefit shown","positioning":"one-line strategy e.g. Battery Beast","hero_message":"tagline visible","target_audience":"who this targets"}. No explanation, only JSON.' }
                ]}]
              }),
            });
            if (aiRes.ok) {
              const aiData = await aiRes.json();
              const text = (aiData.content || []).find(b => b.type === 'text')?.text || '';
              try {
                const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());
                await supabase.from('models').update({
                  kv_usp: parsed.usp || null,
                  kv_positioning: parsed.positioning || null,
                  kv_hero_message: parsed.hero_message || null,
                  kv_target_audience: parsed.target_audience || null,
                  kv_analyzed_at: new Date().toISOString().slice(0, 10),
                }).eq('model_id', model_id);
              } catch(_) { /* JSON parse failed — skip */ }
            }
          }
        } catch(_) { /* KV analysis failed silently — upload still succeeds */ }
      }

      const totalAssets = results.reduce((s, r) => s + r.assets_added, 0);
      return res.status(200).json({
        success: true,
        processed: results.length,
        errors,
        message: `${totalAssets} assets added across ${results.length} models.`,
      });
    }

    // ---- Auto-scrape prices from Amazon / Flipkart -------------------------
    // GET /api/prices?action=scrape           — process oldest-updated batch
    // GET /api/prices?action=scrape&force=true — re-fetch even if done today
    if (action === 'scrape') {
      const force = req.query.force === 'true' || req.body?.force === true;
      const scrapeLog = [];

      // Fetch models that have at least one e-com URL, oldest-updated first
      const { data: models, error: fetchErr } = await supabase
        .from('models')
        .select('model_id, model, amazon_url, flipkart_url, current_price_inr, amazon_price, flipkart_price, price_last_updated, image_url')
        .or('amazon_url.not.is.null,flipkart_url.not.is.null')
        .order('price_last_updated', { ascending: true, nullsFirst: true });

      if (fetchErr) return res.status(500).json({ error: fetchErr.message });
      if (!models?.length) {
        return res.status(200).json({ success: true, message: 'No models with e-com URLs found.', log: [] });
      }

      // Skip models already updated today unless force=true
      // force=true walks through ALL models in a stable order (by model_id) using ?offset=N, because the usual
      // "already updated today" marker cannot drive a forced run (every model is already marked today).
      const offset = force ? Math.max(0, parseInt(req.query.offset, 10) || 0) : 0;
      const pending = force
        ? models.slice().sort((a, b) => String(a.model_id).localeCompare(String(b.model_id), undefined, { numeric: true })).slice(offset)
        : models.filter(m => !m.price_last_updated || m.price_last_updated < today);

      if (!pending.length) {
        return res.status(200).json({
          success: true,
          message: `All ${models.length} model(s) already updated today. Use force=true to re-scrape.`,
          log: [], pending: 0, total: models.length,
        });
      }

      const batch = pending.slice(0, SCRAPE_BATCH_SIZE);
      scrapeLog.push(`Processing ${batch.length} of ${pending.length} pending models (${models.length} total have URLs)`);

      const results = { updated: 0, failed: 0 };

      // Base variant per model + platform (from the latest browser capture in ecom_variants)
      const baseBy = {};   // 'modelId|Amazon' -> { l:label, k:[ram,rom] }
      const varsBy = {};   // 'modelId|Amazon' -> [{variant, url, price}] from the latest browser capture
      try {
        const ids = batch.map(b => b.model_id);
        const { data: vrows } = await supabase.from('ecom_variants').select('model_id, source, variant, captured_on, url, price').in('model_id', ids).order('captured_on', { ascending: false }).limit(4000);
        const latest = {};
        (vrows || []).forEach(r => { const k = r.model_id + '|' + r.source; if (!latest[k]) latest[k] = { on: r.captured_on, labels: [] };
          if (latest[k].on === r.captured_on) { latest[k].labels.push(r.variant); (varsBy[k] = varsBy[k] || []).push({ variant: r.variant, url: r.url, price: Number(r.price) || null }); } });
        Object.keys(latest).forEach(k => { const b = pickBase(latest[k].labels); if (b) baseBy[k] = b; });
      } catch (_) { /* ecom_variants missing -> behave as before */ }

      for (const model of batch) {
        const mLog = [`[${model.model}]`];
        let amazonPrice = null;
        let flipkartPrice = null;
        let imageUrl = model.image_url || null; // keep existing image if already set

        // Fetch Amazon price (+ image if not already set)
        // Trusted image domains — scraper won't overwrite these
        const TRUSTED_IMG_DOMAINS = ['m.media-amazon.com', 'rukminim', 'rukminim2', 'rukminim1'];
        const hasGoodImage = imageUrl && TRUSTED_IMG_DOMAINS.some(d => imageUrl.includes(d));

        // Fetch Amazon price (+ image if not already a trusted-domain image)
        if (model.amazon_url) {
          const { price, image, error, title } = await fetchPriceFromUrl(model.amazon_url, 'amazon');
          const base = baseBy[model.model_id + '|Amazon'], pv = pageVariantFromTitle(title);
          const vsA = varsBy[model.model_id + '|Amazon'];
          if (vsA && vsA.some(v => v.url)) {
            const r = await fetchVariantPrices(supabase, model.model_id, 'Amazon', vsA, today, mLog);
            if (r.basePrice) { amazonPrice = r.basePrice; mLog.push(`Amazon: ₹${r.basePrice.toLocaleString('en-IN')} (base ${r.baseLabel}; ${r.count}/${r.total} variants)`); }
            else mLog.push(`Amazon: base variant nahi padha (${r.count}/${r.total} variants) — purana price rakha`);
          } else
          if (price && base && !sameVariant(pv, base.k)) mLog.push(`Amazon: page variant ${pv ? pv[0] + '/' + pv[1] : '?'} ≠ base ${base.l} — skip, purana base price rakha`);
          else if (price) { amazonPrice = price; mLog.push(`Amazon: ₹${price.toLocaleString('en-IN')}` + (base ? ` (${base.l})` : ' (variant data nahi — page ka default)')); }
          else mLog.push(`Amazon: failed (${error})`);
          if (image && !hasGoodImage) { imageUrl = image; mLog.push(`Image: fetched from Amazon → ${image.slice(0,60)}...`); }
          else if (!image && !hasGoodImage) { mLog.push('Image: not found in Amazon HTML'); }
        }

        // Fetch Flipkart price independently (don't skip even if Amazon succeeded)
        if (model.flipkart_url) {
          const { price, image, error, title } = await fetchPriceFromUrl(model.flipkart_url, 'flipkart');
          const base = baseBy[model.model_id + '|Flipkart'], pv = pageVariantFromTitle(title);
          const vsF = varsBy[model.model_id + '|Flipkart'];
          if (vsF && vsF.some(v => v.url)) {
            const r = await fetchVariantPrices(supabase, model.model_id, 'Flipkart', vsF, today, mLog);
            if (r.basePrice) { flipkartPrice = r.basePrice; mLog.push(`Flipkart: ₹${r.basePrice.toLocaleString('en-IN')} (base ${r.baseLabel}; ${r.count}/${r.total} variants)`); }
            else mLog.push(`Flipkart: base variant nahi padha (${r.count}/${r.total} variants) — purana price rakha`);
          } else
          if (price && base && !sameVariant(pv, base.k)) mLog.push(`Flipkart: page variant ${pv ? pv[0] + '/' + pv[1] : '?'} ≠ base ${base.l} — skip, purana base price rakha`);
          else if (price) { flipkartPrice = price; mLog.push(`Flipkart: ₹${price.toLocaleString('en-IN')}` + (base ? ` (${base.l})` : ' (variant data nahi — page ka default)')); }
          else mLog.push(`Flipkart: failed (${error})`);
          // Use Flipkart image only if still no good image from Amazon
          const stillNoGoodImage = !imageUrl || !TRUSTED_IMG_DOMAINS.some(d => imageUrl.includes(d));
          if (image && stillNoGoodImage) { imageUrl = image; mLog.push(`Image: fetched from Flipkart → ${image.slice(0,60)}...`); }
        }

        if (!amazonPrice && !flipkartPrice) {
          mLog.push('→ No price extracted — skipped');
          scrapeLog.push(mLog.join(' '));
          results.failed++;
          // Mark as attempted today so we don't retry every few minutes
          await supabase.from('models').update({ price_last_updated: today }).eq('model_id', model.model_id);
          continue;
        }

        // current_price_inr = lowest available price (best deal for consumer)
        const newPrice = amazonPrice && flipkartPrice
          ? Math.min(amazonPrice, flipkartPrice)
          : (amazonPrice || flipkartPrice);

        const changed = model.current_price_inr && Math.abs(model.current_price_inr - newPrice) > 1;
        if (changed) mLog.push(`→ Best price changed: ₹${Math.round(model.current_price_inr).toLocaleString('en-IN')} → ₹${Math.round(newPrice).toLocaleString('en-IN')}`);
        else mLog.push(`→ Best price: ₹${Math.round(newPrice).toLocaleString('en-IN')} (no change)`);

        // Build update payload — save platform prices + best price + image (if newly fetched)
        const updatePayload = { price_last_updated: today, current_price_inr: newPrice };
        if (amazonPrice)   updatePayload.amazon_price   = amazonPrice;
        if (flipkartPrice) updatePayload.flipkart_price = flipkartPrice;
        // Save image if: newly fetched, OR existing one is from an untrusted domain (e.g. GSMArena — hotlink blocked)
        const existingIsUntrusted = model.image_url && !TRUSTED_IMG_DOMAINS.some(d => model.image_url.includes(d));
        if (imageUrl && (!model.image_url || existingIsUntrusted)) updatePayload.image_url = imageUrl;

        await supabase.from('models').update(updatePayload).eq('model_id', model.model_id);
        // per-platform "price as on" date, shown under each price (needs add_price_on.sql; failure is ignored)
        try {
          const on = {};
          if (amazonPrice) on.amazon_price_on = today;
          if (flipkartPrice) on.flipkart_price_on = today;
          if (Object.keys(on).length) await supabase.from('models').update(on).eq('model_id', model.model_id);
        } catch (_) {}

        // Daily per-platform price snapshot (one row per model + platform + day) -> feeds the price trend chart.
        // Errors are ignored on purpose (e.g. table not created yet): the price update above must never fail because of this.
        const dailyRows = [];
        if (amazonPrice)   dailyRows.push({ model_id: model.model_id, source: 'Amazon',   captured_on: today, price: amazonPrice });
        if (flipkartPrice) dailyRows.push({ model_id: model.model_id, source: 'Flipkart', captured_on: today, price: flipkartPrice });
        if (dailyRows.length) { try { await supabase.from('price_daily').upsert(dailyRows, { onConflict: 'model_id,source,captured_on' }); } catch (_) {} }

        // Record price history only on change (or first price)
        if (changed || !model.current_price_inr) {
          const priceSource = amazonPrice && flipkartPrice
            ? (amazonPrice <= flipkartPrice ? 'amazon' : 'flipkart')
            : (amazonPrice ? 'amazon' : 'flipkart');
          await supabase.from('price_history').insert({
            model_id: model.model_id, price: newPrice, source: priceSource, noted_date: today,
          });
        }

        scrapeLog.push(mLog.join(' '));
        results.updated++;
      }

      const stillPending = pending.length - batch.length;
      return res.status(200).json({
        success: true,
        message: `Batch done: ${results.updated} updated, ${results.failed} failed.${stillPending > 0 ? ` ${stillPending} more pending — run again.` : ' All done for today.'}`,
        log: scrapeLog,
        updated: results.updated,
        failed: results.failed,
        pending: stillPending,
        next_offset: force ? offset + batch.length : undefined,   // forced runs: the workflow passes this back as ?offset=
        total: models.length,
      });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (e) {
    console.error('prices.js failed:', e);
    return res.status(500).json({ error: e.message });
  }
};
