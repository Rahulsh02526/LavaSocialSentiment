// api/data.js
// GET /api/data
// Returns everything the frontend needs on load: models (joined with specs),
// comments (joined with tags), video_map, marketing_assets, fetch_progress summary.
// SPEED CHANGES (Dec 2026, ~1.7 lakh comments):
//   1. The comment TEXT is no longer sent here (it was most of the 61 MB). The dashboard only needs
//      id / model / source / date / rating / tag. Text is fetched per model on demand:
//        GET /api/data?mode=texts&model_id=12   → { texts: { <comment id>: "text", ... } }
//   2. Comments are read MODEL BY MODEL (10 models at a time) with their tag joined in the same query,
//      instead of one giant OFFSET-paged scan of the whole table (which got slower with every page).
//      Every paged query has an ORDER BY so pages never overlap or skip rows.

const { getSupabaseClient } = require('../lib/supabase');
const { requireViewer } = require('../lib/auth');

// Reads a whole table in pages of 1000 rows (the Supabase per-request limit), several pages at the same time.
//   select  : columns to read          orderCol: unique column, so paging is stable
//   extra   : optional function adding filters, e.g. q => q.eq('model_id', 5)
async function fetchAllPages(supabase, table, select, orderCol, extra = q => q) {
  const PAGE = 1000, PARALLEL = 8;
  // 1) how many rows are there? (head request: no rows downloaded)
  const { count, error: cErr } = await extra(supabase.from(table).select(orderCol, { count: 'exact', head: true }));
  if (cErr) throw new Error(`${table} count failed: ${cErr.message}`);
  const pages = Math.ceil((count || 0) / PAGE);
  const results = new Array(pages);
  let next = 0;
  // 2) a few "workers" keep taking the next page number until none is left
  async function worker() {
    while (true) {
      const p = next++;
      if (p >= pages) return;
      const { data, error } = await extra(supabase.from(table).select(select)).order(orderCol).range(p * PAGE, p * PAGE + PAGE - 1);
      if (error) throw new Error(`${table} query failed: ${error.message}`);
      results[p] = data || [];
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, pages) }, worker));
  return [].concat(...results);
}

// Reads every comment of every model, with its tag, in small per-model pages. 10 models at a time.
// Returns the same shape the frontend always had: { id, model_id, source, comment_date, rating, tag: {...} | null }
async function fetchCommentsByModel(supabase, modelIds) {
  const PAGE = 1000, PARALLEL = 10;
  const perModel = new Array(modelIds.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= modelIds.length) return;
      const rows = [];
      for (let from = 0; ; from += PAGE) {
        // tags(...) = the tag row of each comment, joined by the database in the same query
        const { data, error } = await supabase.from('comments')
          .select('id, model_id, source, comment_date, rating, tags(sentiment, mentions, narrative, strategic_theme, confidence, tagged_by)')
          .eq('model_id', modelIds[i]).order('id').range(from, from + PAGE - 1);
        if (error) throw new Error(`comments query failed (model ${modelIds[i]}): ${error.message}`);
        rows.push(...(data || []));
        if (!data || data.length < PAGE) break;
      }
      perModel[i] = rows;
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, modelIds.length) }, worker));
  const out = [];
  for (const rows of perModel) {
    for (const r of rows) {
      const t = Array.isArray(r.tags) ? r.tags[0] : r.tags;       // one tag row (object) or a list, depending on the relation type
      const { tags, ...c } = r;
      out.push({ ...c, tag: t ? { sentiment: t.sentiment, mentions: t.mentions, narrative: t.narrative, strategic_theme: t.strategic_theme, confidence: t.confidence, tagged_by: t.tagged_by } : null });
    }
  }
  return out;
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!requireViewer(req, res)) return;

  // ?mode=status returns fetch progress + quota (replaces fetch-status.js)
  if (req.query.mode === 'status') {
    try {
      const supabase = getSupabaseClient();
      return await handleFetchStatus(req, res, supabase);
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ?mode=texts&model_id=12 returns the comment texts of ONE model (used by the Model Deep-Dive page)
  if (req.query.mode === 'texts') {
    try {
      const supabase = getSupabaseClient();
      const modelId = req.query.model_id;
      if (!modelId) return res.status(400).json({ error: 'model_id is required' });
      const rows = await fetchAllPages(supabase, 'comments', 'id, comment_text', 'id', q => q.eq('model_id', modelId));
      const texts = {};
      rows.forEach(r => { texts[r.id] = r.comment_text; });
      return res.status(200).json({ texts });
    } catch (e) {
      console.error('GET /api/data?mode=texts failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  try {
    const t0 = Date.now();                       // timing, shown in the browser's Network → data → Timing / Headers
    const supabase = getSupabaseClient();

    const [modelsRes, specsRes, videoMapRes, assetsRes, progressRes] = await Promise.all([
      supabase.from('models').select('*').order('model_id'),
      supabase.from('specs').select('*'),
      supabase.from('model_videos').select('*'),   // new multi-video table
      supabase.from('marketing_assets').select('*'),
      supabase.from('fetch_progress').select('*'),
    ]);

    const tSmall = Date.now() - t0;
    // Check the small queries first (we need the model list for the comment fetch below)
    for (const [name, r] of [
      ['models', modelsRes], ['specs', specsRes],
      ['video_map', videoMapRes], ['marketing_assets', assetsRes],
      ['fetch_progress', progressRes],
    ]) {
      if (r.error) throw new Error(`${name} query failed: ${r.error.message}`);
    }

    // Comments (WITHOUT comment_text, see header) with their tag attached, read MODEL BY MODEL.
    // Why per model: OFFSET paging over the whole table gets slower and slower (page 160 must skip 160,000 rows);
    // per model the offset stays small and the model_id index is used. Several models are read at the same time.
    const comments = await fetchCommentsByModel(supabase, modelsRes.data.map(m => m.model_id));
    const tComments = Date.now() - t0 - tSmall;

    // fold specs into a model_id-keyed map (matches the old STATE.specs shape)
    const specsByModelId = {};
    specsRes.data.forEach(s => { specsByModelId[s.model_id] = s; });

    // fold model_videos into model_id-keyed array (multiple videos per model now)
    const videoMap = {};
    (videoMapRes.data || []).forEach(v => {
      if (!videoMap[v.model_id]) videoMap[v.model_id] = [];
      videoMap[v.model_id].push({
        id: v.id, videoId: v.video_id, videoType: v.video_type,
        title: v.title, channel: v.channel,
        mappedAt: v.mapped_at, lastFetchedAt: v.last_fetched_at, newestCommentSeen: v.newest_comment_seen,
      });
    });

    const marketingAssets = {};
    assetsRes.data.forEach(a => {
      if (!marketingAssets[a.model_id]) marketingAssets[a.model_id] = [];
      marketingAssets[a.model_id].push({
        id: a.id, type: a.type, platform: a.platform, campaign_name: a.campaign_name,
        date: a.asset_date, url: a.url, tags: a.tags, notes: a.notes,
      });
    });

    // Version marker + server-side timing (visible in Chrome: Network → data → Headers). Safe to leave in.
    res.setHeader('X-Data-Version', 'per-model-v2');
    res.setHeader('Server-Timing', `small;dur=${tSmall}, comments;dur=${tComments}, total;dur=${Date.now() - t0}`);
    res.status(200).json({
      phones: modelsRes.data,
      specs: specsByModelId,
      comments,
      videoMap,
      marketingAssets,
      fetchProgress: progressRes.data,
    });
  } catch (e) {
    console.error('GET /api/data failed:', e);
    res.status(500).json({ error: e.message });
  }
};

// ── FETCH STATUS (merged from fetch-status.js) ──
// GET /api/data?mode=status
async function handleFetchStatus(req, res, supabase) {
  const today = new Date().toISOString().slice(0, 10);
  const [{ data: progress, error: progErr }, { data: quota, error: quotaErr }] = await Promise.all([
    supabase.from('fetch_progress').select('*'),
    supabase.from('quota_log').select('call_type, units_used').eq('log_date', today),
  ]);
  if (progErr) throw new Error(progErr.message);
  if (quotaErr) throw new Error(quotaErr.message);

  const counts = { pending: 0, searched: 0, fetched: 0, no_video_found: 0, error: 0 };
  (progress || []).forEach(p => { if (counts[p.status] !== undefined) counts[p.status]++; });

  let searchCallsToday = 0, unitsToday = 0;
  (quota || []).forEach(r => {
    unitsToday += r.units_used;
    if (r.call_type === 'search.list') searchCallsToday++;
  });

  res.status(200).json({
    total_models: (progress || []).length,
    status_counts: counts,
    fully_covered: counts.fetched,
    video_mapped: counts.searched + counts.fetched,
    pending_search: counts.pending,
    today: {
      search_calls_used: searchCallsToday,
      search_calls_cap: 90,
      units_used: unitsToday,
      units_cap: 9000,
    },
  });
}
