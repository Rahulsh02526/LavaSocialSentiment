// api/data.js
// GET /api/data
// Returns everything the frontend needs on load: models (joined with specs),
// comments (joined with tags), video_map, marketing_assets, fetch_progress summary.
// SPEED CHANGES (Dec 2026, ~1.7 lakh comments):
//   1. The comment TEXT is no longer sent here (it was most of the 61 MB). The dashboard only needs
//      id / model / source / date / rating / tag. Text is fetched per model on demand:
//        GET /api/data?mode=texts&model_id=12   → { texts: { <comment id>: "text", ... } }
//   2. Pages of 1000 rows are fetched in PARALLEL (8 at a time) instead of one after another,
//      and every paged query has an ORDER BY so pages never overlap or skip rows.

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
    const supabase = getSupabaseClient();

    const [modelsRes, specsRes, videoMapRes, assetsRes, progressRes] = await Promise.all([
      supabase.from('models').select('*').order('model_id'),
      supabase.from('specs').select('*'),
      supabase.from('model_videos').select('*'),   // new multi-video table
      supabase.from('marketing_assets').select('*'),
      supabase.from('fetch_progress').select('*'),
    ]);

    // comments and tags are far more than 1000 rows. Comments: WITHOUT comment_text (see header).
    // `rating` is kept (small) so the rating-based tagging shortcut and rating views can use it.
    const [commentsData, tagsData] = await Promise.all([
      fetchAllPages(supabase, 'comments', 'id, model_id, source, comment_date, rating', 'id'),
      fetchAllPages(supabase, 'tags', 'comment_id, sentiment, mentions, narrative, strategic_theme', 'comment_id'),
    ]);
    const commentsRes = { data: commentsData, error: null };
    const tagsRes = { data: tagsData, error: null };

    for (const [name, r] of [
      ['models', modelsRes], ['specs', specsRes],
      ['video_map', videoMapRes], ['marketing_assets', assetsRes],
      ['fetch_progress', progressRes],
    ]) {
      if (r.error) throw new Error(`${name} query failed: ${r.error.message}`);
    }

    // fold tags into comments by comment id, so the frontend gets the same
    // shape it expects (comment.tag = {...}) without a separate join step client-side
    const tagsByCommentId = {};
    tagsRes.data.forEach(t => { tagsByCommentId[t.comment_id] = t; });
    const comments = commentsRes.data.map(c => ({
      ...c,
      tag: tagsByCommentId[c.id] ? {
        sentiment: tagsByCommentId[c.id].sentiment,
        mentions: tagsByCommentId[c.id].mentions,
        narrative: tagsByCommentId[c.id].narrative,
        strategic_theme: tagsByCommentId[c.id].strategic_theme,
      } : null,
    }));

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
