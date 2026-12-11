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
// Auth for (2) and (3): EITHER the admin token (x-auth-token) OR "Authorization: Bearer <SCRAPER_TOKEN>"
//   (SCRAPER_TOKEN = a new env var on Vercel; CRON_SECRET also works). So the scraper never needs your admin password.
// CORS is enabled for these two actions for amazon.in / flipkart.com only (browser-only collector).
// ────────────────────────────────────────────────────────────────────────────

const { getSupabaseClient } = require('../lib/supabase');
const { requireAdmin } = require('../lib/auth');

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
const ALLOWED_ORIGINS = ['https://www.amazon.in', 'https://amazon.in', 'https://www.flipkart.com', 'https://flipkart.com'];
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
      const targets = (data || []).filter(m => !m.sentiment_frozen_at || m.sentiment_frozen_at >= today);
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
