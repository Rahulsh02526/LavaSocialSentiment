// ============================================================
// MODEL DEEP-DIVE VIEW
// ============================================================

function renderModelView() {
  const el = document.getElementById('view-model');
  if (!STATE.selectedModelId) STATE.selectedModelId = STATE.phones[0]?.model_id;

  el.innerHTML = `
    <div class="section-head">
      <div>
        <div class="section-title">Model Deep-Dive</div>
        <div class="section-sub">Per-model specs, sentiment, parameter breakdown, and raw comment feed</div>
      </div>
      <div style="width:280px;">
        <select id="modelDeepDiveSelect" onchange="onModelDeepDiveChange()">
          ${STATE.phones.map(p => `<option value="${p.model_id}" ${p.model_id===STATE.selectedModelId?'selected':''}>${p.model}</option>`).join('')}
        </select>
      </div>
    </div>
    <div id="modelDeepDiveBody"></div>
  `;
  renderModelDeepDiveBody();
}

function onModelDeepDiveChange() {
  STATE.selectedModelId = parseInt(document.getElementById('modelDeepDiveSelect').value);
  renderModelDeepDiveBody();
}

function renderModelDeepDiveBody() {
  const body = document.getElementById('modelDeepDiveBody');
  const phone = STATE.phones.find(p => p.model_id === STATE.selectedModelId);
  if (!phone) { body.innerHTML = ''; return; }
  const spec = STATE.specs[phone.model_id];

  const comments = STATE.comments.filter(c => c.model_id === phone.model_id);
  const inWindowComments = comments.filter(c => isWithinWindow(phone, c.comment_date));
  const tagged = inWindowComments.filter(c => c.tag);
  const taggedEcom = tagged.filter(c => c.source === 'Amazon' || c.source === 'Flipkart');
  const taggedYT = tagged.filter(c => c.source === 'YouTube');
  const status = getLifecycleStatus(phone);

  function sentCount(arr) {
    const s = { positive:0, negative:0, mixed:0, neutral:0 };
    arr.forEach(c => { const v=(c.tag.sentiment||'neutral').toLowerCase(); if(s[v]!==undefined) s[v]++; else s.neutral++; });
    return s;
  }
  const sentCounts = sentCount(tagged);
  const sentCountsEcom = sentCount(taggedEcom);
  const sentCountsYT = sentCount(taggedYT);

  const paramAgg = {};
  PARAMS.forEach(p => paramAgg[p] = { pos:0, neg:0, mixed:0, n:0 });
  tagged.forEach(c => {
    (c.tag.mentions||[]).forEach(m => {
      const key = m.parameter;
      if (paramAgg[key]) {
        paramAgg[key].n++;
        if (m.sentiment === 'positive') paramAgg[key].pos++;
        else if (m.sentiment === 'negative') paramAgg[key].neg++;
        else paramAgg[key].mixed++;
      }
    });
  });

  const themeCounts = {};
  tagged.forEach(c => { if (c.tag.strategic_theme) themeCounts[c.tag.strategic_theme] = (themeCounts[c.tag.strategic_theme]||0)+1; });
  const untaggedThemeCount = tagged.filter(c => !c.tag.strategic_theme).length;

  const videoMappings = STATE.videoMap[phone.model_id] || [];
  const officialVideo = Array.isArray(videoMappings) ? videoMappings.find(v => v.videoType === 'official') : null;
  const reviewerVideoCount = Array.isArray(videoMappings) ? videoMappings.filter(v => v.videoType === 'reviewer').length : 0;

  body.innerHTML = `
    <div class="grid-4" style="margin-bottom:18px;">
      <div class="kpi"><div class="kpi-label">Launch Price</div><div class="kpi-value">${phone.launch_price_inr ? '₹'+Math.round(phone.launch_price_inr).toLocaleString('en-IN') : '–'}</div><div class="kpi-sub">${phone.launch_date||''} · ${PRICE_SEGMENT_LABELS[phone.price_segment]||phone.price_segment||''}</div></div>
      ${phone.amazon_price ? `<div class="kpi"><div class="kpi-label">Amazon ₹</div><div class="kpi-value" style="color:${Math.round(phone.amazon_price) < Math.round(phone.launch_price_inr||0) ? 'var(--pos)' : Math.round(phone.amazon_price) > Math.round(phone.launch_price_inr||0) ? 'var(--neg)' : 'var(--text)'};">₹${Math.round(phone.amazon_price).toLocaleString('en-IN')}</div><div class="kpi-sub">${[phone.launch_price_inr && Math.round(phone.amazon_price) !== Math.round(phone.launch_price_inr) ? (phone.amazon_price < phone.launch_price_inr ? '–' : '+')+'₹'+Math.abs(Math.round(phone.amazon_price)-Math.round(phone.launch_price_inr)).toLocaleString('en-IN')+' vs launch' : '', (phone.amazon_price_on || phone.price_last_updated) ? 'Updated '+(phone.amazon_price_on || phone.price_last_updated) : ''].filter(Boolean).join(' · ')}</div></div>` : ''}
      ${phone.flipkart_price ? `<div class="kpi"><div class="kpi-label">Flipkart ₹</div><div class="kpi-value" style="color:${Math.round(phone.flipkart_price) < Math.round(phone.launch_price_inr||0) ? 'var(--pos)' : Math.round(phone.flipkart_price) > Math.round(phone.launch_price_inr||0) ? 'var(--neg)' : 'var(--text)'};">₹${Math.round(phone.flipkart_price).toLocaleString('en-IN')}</div><div class="kpi-sub">${[phone.launch_price_inr && Math.round(phone.flipkart_price) !== Math.round(phone.launch_price_inr) ? (phone.flipkart_price < phone.launch_price_inr ? '–' : '+')+'₹'+Math.abs(Math.round(phone.flipkart_price)-Math.round(phone.launch_price_inr)).toLocaleString('en-IN')+' vs launch' : '', (phone.flipkart_price_on || phone.price_last_updated) ? 'Updated '+(phone.flipkart_price_on || phone.price_last_updated) : ''].filter(Boolean).join(' · ')}</div></div>` : ''}
      ${!phone.amazon_price && !phone.flipkart_price && phone.current_price_inr ? `<div class="kpi"><div class="kpi-label">${phone.price_source ? phone.price_source.charAt(0).toUpperCase()+phone.price_source.slice(1)+' ₹' : 'Current Price'}</div><div class="kpi-value" style="color:${phone.current_price_inr < (phone.launch_price_inr||Infinity) ? 'var(--pos)' : phone.current_price_inr > (phone.launch_price_inr||0) ? 'var(--neg)' : 'var(--text)'};">₹${Math.round(phone.current_price_inr).toLocaleString('en-IN')}</div><div class="kpi-sub">${[phone.launch_price_inr && Math.round(phone.current_price_inr) !== Math.round(phone.launch_price_inr) ? (phone.current_price_inr < phone.launch_price_inr ? '–' : '+')+'₹'+Math.abs(Math.round(phone.current_price_inr)-Math.round(phone.launch_price_inr)).toLocaleString('en-IN')+' vs launch' : '', phone.price_last_updated ? 'Updated '+phone.price_last_updated : ''].filter(Boolean).join(' · ')}</div></div>` : ''}
      <div class="kpi"><div class="kpi-label">Lifecycle Status</div><div class="kpi-value" style="font-size:16px;">${lifecycleBadge(status)}</div><div class="kpi-sub">sentiment freeze: ${phone.sentiment_frozen_at||'–'} · price freeze: ${phone.price_frozen_at||'–'}</div></div>
      <div class="kpi"><div class="kpi-label">Brand / Tier</div><div class="kpi-value" style="font-size:16px; text-transform:capitalize;">${phone.brand||'–'}</div><div class="kpi-sub">${phone.brand_tier ? 'Tier '+phone.brand_tier : 'Ad-hoc / untiered'}</div></div>
      <div class="kpi"><div class="kpi-label">Comments</div><div class="kpi-value">${comments.length}</div><div class="kpi-sub">E-com: ${taggedEcom.length} tagged · YT: ${taggedYT.length} tagged</div></div>
    </div>

    <div id="ratingBox"></div>
    <div id="offerBox"></div>
    <div id="priceTrendBox"></div>
    <div id="specBox"></div>

    <div class="panel">
      ${(phone.kv_usp || phone.kv_positioning) ? `
      <div class="panel" style="margin-bottom:16px; border-color:rgba(212,168,71,0.3);">
        <div class="panel-title" style="margin-bottom:10px; color:var(--gold);">🎯 Brand Positioning (from KV Analysis)</div>
        <div style="display:grid; grid-template-columns:1fr 1fr 1fr 1fr; gap:12px;">
          ${phone.kv_usp ? `<div><div style="font-size:10px; color:var(--text-faint); text-transform:uppercase; letter-spacing:0.1em; margin-bottom:4px;">USP</div><div style="font-size:12px; font-weight:600;">${escapeHtml(phone.kv_usp)}</div></div>` : ''}
          ${phone.kv_positioning ? `<div><div style="font-size:10px; color:var(--text-faint); text-transform:uppercase; letter-spacing:0.1em; margin-bottom:4px;">Positioning</div><div style="font-size:12px; font-weight:600; color:var(--gold);">${escapeHtml(phone.kv_positioning)}</div></div>` : ''}
          ${phone.kv_hero_message ? `<div><div style="font-size:10px; color:var(--text-faint); text-transform:uppercase; letter-spacing:0.1em; margin-bottom:4px;">Hero Message</div><div style="font-size:12px; font-style:italic;">"${escapeHtml(phone.kv_hero_message)}"</div></div>` : ''}
          ${phone.kv_target_audience ? `<div><div style="font-size:10px; color:var(--text-faint); text-transform:uppercase; letter-spacing:0.1em; margin-bottom:4px;">Target Audience</div><div style="font-size:12px;">${escapeHtml(phone.kv_target_audience)}</div></div>` : ''}
        </div>
        ${phone.kv_analyzed_at ? `<div style="font-size:10px; color:var(--text-faint); margin-top:8px;">Analysed from KV · ${phone.kv_analyzed_at}</div>` : ''}
      </div>` : ''}
      <div class="panel-title">Marketing Assets</div>
      <div id="marketingAssetsBox"></div>
    </div>

    ${phone.variant_prices && Object.keys(phone.variant_prices).length > 0 ? `
    <div class="panel">
      <div class="panel-title" style="margin-bottom:12px;">📦 Variant Prices</div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Variant</th><th class="num" style="text-align:right;">Launch Price</th><th class="num" style="text-align:right;">Current Price</th><th class="num" style="text-align:right;">Difference</th><th class="num" style="text-align:right;">vs Base</th></tr>
          </thead>
          <tbody>
            ${Object.entries(phone.variant_prices).sort((a,b) => (a[1].launch||0)-(b[1].launch||0)).map(([label, prices]) => {
              const isBase = label === phone.base_variant;
              // Variant price takes priority — it's more granular and recent
              // Fall back to current_price_inr only if variant has no current price
              const currentPrice = prices.current || (isBase ? phone.current_price_inr : null);
              const diff = prices.launch && currentPrice ? currentPrice - prices.launch : null;
              const diffColor = diff === null ? 'var(--text-faint)' : diff > 0 ? 'var(--neg)' : diff < 0 ? 'var(--pos)' : 'var(--text-faint)';
              const diffText = diff === null ? '–' : (diff > 0 ? '+' : '') + diff.toLocaleString('en-IN');
              const vsDiff = prices.launch && phone.launch_price_inr ? prices.launch - phone.launch_price_inr : null;
              const vsColor = vsDiff === null || vsDiff === 0 ? 'var(--text-faint)' : vsDiff > 0 ? 'var(--neu)' : 'var(--pos)';
              const vsText = vsDiff === null || vsDiff === 0 ? '–' : (vsDiff > 0 ? '+' : '') + vsDiff.toLocaleString('en-IN');
              return `<tr style="${isBase ? 'background:rgba(34,197,94,0.05);' : ''}">
                <td style="font-weight:600;">${escapeHtml(label)}${isBase ? ' <span style="font-size:9px;color:var(--pos);font-weight:700;">BASE</span>' : ''}</td>
                <td class="num">${prices.launch ? '₹'+prices.launch.toLocaleString('en-IN') : '–'}</td>
                <td class="num" style="color:var(--text);">${currentPrice ? '₹'+currentPrice.toLocaleString('en-IN') : '–'}</td>
                <td class="num" style="color:${diffColor}; font-weight:600;">${diffText}</td>
                <td class="num" style="color:${vsColor};">${vsText}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
      <div style="margin-top:8px; font-size:10px; color:var(--text-faint);">Difference = Current − Launch · vs Base = Launch price vs base variant</div>
    </div>` : ''}

    ${status === 'frozen' ? `<div class="notice warn">This model's sentiment and price tracking are both frozen (past 12 months). Data shown is preserved for historical/temporal analysis only.</div>` :
      status === 'semi_active' ? `<div class="notice warn">Sentiment tracking is frozen for this model (past 6 months) — only price updates continue. Comment data below reflects what was captured before the freeze.</div>` : ''}

    ${videoMappings.length > 0 ? `
    <div class="notice">
      ${officialVideo ? `Official: <b>${escapeHtml(officialVideo.title)}</b> (${escapeHtml(officialVideo.channel)}) — <a href="https://youtube.com/watch?v=${officialVideo.videoId}" target="_blank">view ↗</a> · ` : 'No official video · '}
      ${reviewerVideoCount} reviewer video${reviewerVideoCount===1?'':'s'} mapped
    </div>` : `
    <div class="notice warn">No YouTube videos mapped for this model yet. Go to the YouTube tab to run a fetch.</div>
    `}

    <div class="grid-3">
      <div class="panel">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div class="panel-title" style="margin:0;">Sentiment</div>
          <div style="display:flex; gap:4px;">
            <span class="pill active" id="sentTab_all" onclick="setSentTab('all',${phone.model_id})" style="font-size:10px; padding:2px 8px;">All (${tagged.length})</span>
            <span class="pill" id="sentTab_ecom" onclick="setSentTab('ecom',${phone.model_id})" style="font-size:10px; padding:2px 8px;">E-com (${taggedEcom.length})</span>
            <span class="pill" id="sentTab_yt" onclick="setSentTab('yt',${phone.model_id})" style="font-size:10px; padding:2px 8px;">YT (${taggedYT.length})</span>
          </div>
        </div>
        <div id="sentPanel_all">
          ${tagged.length===0 ? `<div class="empty-state" style="padding:14px;"><div class="desc">No tagged comments yet</div></div>` : `
          <div style="display:flex; flex-direction:column; gap:10px;">
            ${renderSentBar('Positive', sentCounts.positive, tagged.length, 'pos')}
            ${renderSentBar('Negative', sentCounts.negative, tagged.length, 'neg')}
            ${renderSentBar('Mixed', sentCounts.mixed, tagged.length, 'neu')}
            ${renderSentBar('Neutral', sentCounts.neutral, tagged.length, 'gray')}
          </div>`}
        </div>
        <div id="sentPanel_ecom" style="display:none;">
          ${taggedEcom.length===0 ? `<div style="font-size:12px; color:var(--text-faint); padding:10px 0;">No tagged E-com comments for this model</div>` : `
          <div style="display:flex; flex-direction:column; gap:10px;">
            ${renderSentBar('Positive', sentCountsEcom.positive, taggedEcom.length, 'pos')}
            ${renderSentBar('Negative', sentCountsEcom.negative, taggedEcom.length, 'neg')}
            ${renderSentBar('Mixed', sentCountsEcom.mixed, taggedEcom.length, 'neu')}
            ${renderSentBar('Neutral', sentCountsEcom.neutral, taggedEcom.length, 'gray')}
          </div>`}
        </div>
        <div id="sentPanel_yt" style="display:none;">
          ${taggedYT.length===0 ? `<div style="font-size:12px; color:var(--text-faint); padding:10px 0;">No tagged YouTube comments for this model</div>` : `
          <div style="display:flex; flex-direction:column; gap:10px;">
            ${renderSentBar('Positive', sentCountsYT.positive, taggedYT.length, 'pos')}
            ${renderSentBar('Negative', sentCountsYT.negative, taggedYT.length, 'neg')}
            ${renderSentBar('Mixed', sentCountsYT.mixed, taggedYT.length, 'neu')}
            ${renderSentBar('Neutral', sentCountsYT.neutral, taggedYT.length, 'gray')}
          </div>`}
        </div>
      </div>

      <div class="panel">
        <div class="panel-title">Parameters Mentioned</div>
        ${Object.values(paramAgg).every(a=>a.n===0) ? `<div class="empty-state" style="padding:14px;"><div class="desc">No parameter mentions tagged yet</div></div>` : `
        <div style="display:flex; flex-direction:column; gap:8px; max-height:280px; overflow-y:auto;">
          ${PARAMS.map(p => {
            const a = paramAgg[p];
            if (a.n === 0) return '';
            const posPct = Math.round((a.pos/a.n)*100);
            return `<div>
              <div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:3px;">
                <span style="color:var(--text-dim);">${PARAM_LABELS[p]}</span>
                <span style="color:var(--text-faint); font-family:var(--mono);">${a.n} mentions</span>
              </div>
              <div class="score-bar-track"><div class="score-bar-fill" style="width:${posPct}%; background:var(--pos);"></div></div>
            </div>`;
          }).join('')}
        </div>`}
      </div>

      <div class="panel">
        <div class="panel-title">Strategic Themes</div>
        ${Object.keys(themeCounts).length===0 ? `<div class="empty-state" style="padding:14px;"><div class="desc">No themes assigned yet</div></div>` : `
        <div class="pill-row">
          ${Object.entries(themeCounts).sort((a,b)=>b[1]-a[1]).map(([t,n]) => `<span class="pill active">${t.replace(/_/g,' ')} · ${n}</span>`).join('')}
        </div>
        ${untaggedThemeCount > 0 ? `<div style="font-size:11px; color:var(--text-faint); margin-top:8px;">${untaggedThemeCount} tagged comments had no clear strategic theme (null)</div>` : ''}
        `}
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">All Comments (${comments.length}) ${comments.length > inWindowComments.length ? `<span style="font-weight:400; color:var(--text-faint); font-size:11px;">— ${comments.length - inWindowComments.length} outside the sentiment window, excluded from charts above</span>` : ''}</div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Source</th><th>Window</th><th>Comment</th><th>Sentiment</th><th>Narrative</th></tr></thead>
          <tbody>
            ${comments.length === 0 ? `<tr><td colspan="5" style="text-align:center; color:var(--text-faint); padding:20px;">No comments captured for this model yet</td></tr>` :
            comments.map(c => {
              const inWindow = isWithinWindow(phone, c.comment_date);
              return `
              <tr>
                <td><span class="src-badge ${c.source.toLowerCase()}">${c.source}</span></td>
                <td>${inWindow ? '<span class="badge pos">In</span>' : '<span class="badge gray">Out</span>'}</td>
                <td class="cmt-text" data-cid="${escapeHtml(c.id)}" style="max-width:380px; white-space:normal; font-size:12.5px;">${(STATE.textCache && STATE.textCache[phone.model_id]) ? escapeHtml(STATE.textCache[phone.model_id][c.id] || '') : '<span style="color:var(--text-faint);">loading…</span>'}</td>
                <td>${c.tag ? sentBadge(c.tag.sentiment) : '<span class="badge gray">untagged</span>'}</td>
                <td style="font-size:12px; white-space:normal; max-width:160px; color:var(--text-dim);">${c.tag ? escapeHtml(c.tag.narrative||'–') : '–'}</td>
              </tr>
            `;}).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
  renderMarketingAssetsBox(phone.model_id);
  loadModelTexts(phone.model_id);          // comment texts are NOT in the main data load any more; fetch this model's now
  loadEcomRatings().then(() => renderRatingBox(phone.model_id));   // Amazon / Flipkart rating summary
  loadOffers().then(() => renderOfferBox(phone.model_id));         // card / bank offers + discount
  loadPriceTrend(phone.model_id);                                  // price trend chart
  loadVerifiedSpecs(phone.model_id);                               // 2-source verified specifications
}

// ============================================================
// E-COM RATINGS (Amazon + Flipkart): average stars, how many people rated, star-wise split
// Data comes from the `ecom_ratings` table (filled by the review collector), latest row per model + source.
// ============================================================

// Loads all rating rows once per session (a few hundred small rows) and keeps them in STATE.ecomRatings.
async function loadEcomRatings() {
  if (STATE.ecomRatings) return;
  try {
    const r = await apiGet('/api/comments?action=ecom-ratings');
    STATE.ecomRatings = r.ratings || [];
  } catch (e) {
    console.warn('Could not load e-com ratings:', e.message);
    STATE.ecomRatings = [];                      // show "not captured yet" instead of breaking the page
  }
}

// HTML for ONE source (Amazon or Flipkart). `row` = the ecom_ratings row, or undefined if nothing captured yet.
function ratingCardHtml(source, row) {
  const title = `<div class="kpi-label" style="margin-bottom:8px;">${source}</div>`;
  if (!row || row.rating_avg == null) {
    return `<div class="kpi">${title}<div style="font-size:12px; color:var(--text-faint);">Rating not captured yet</div></div>`;
  }
  const n = row.rating_count;
  const lowSample = n != null && n < 30;          // a rating from a handful of people says little
  const stars = [5, 4, 3, 2, 1].map(k => ({ k, c: row['star_' + k] }));
  const starTotal = stars.reduce((a, x) => a + (x.c || 0), 0);
  const bars = starTotal > 0 ? stars.map(x => {
    const pct = Math.round((x.c || 0) / starTotal * 100);
    return `<div style="display:flex; align-items:center; gap:8px; font-size:11px; margin-top:4px;">
      <span style="width:22px; color:var(--text-dim);">${x.k}★</span>
      <div class="score-bar-track" style="flex:1;"><div class="score-bar-fill" style="width:${pct}%; background:${x.k >= 4 ? 'var(--pos)' : x.k === 3 ? 'var(--neu)' : 'var(--neg)'};"></div></div>
      <span style="width:34px; text-align:right; color:var(--text-faint); font-family:var(--mono);">${pct}%</span>
    </div>`;
  }).join('') : '';
  return `<div class="kpi">
    ${title}
    <div style="display:flex; align-items:baseline; gap:8px;">
      <span class="kpi-value" style="color:${row.rating_avg >= 4 ? 'var(--pos)' : row.rating_avg >= 3 ? 'var(--neu)' : 'var(--neg)'};">${Number(row.rating_avg).toFixed(2)}</span>
      <span style="font-size:13px; color:var(--text-dim);">★ out of 5</span>
    </div>
    <div class="kpi-sub">${n != null ? n.toLocaleString('en-IN') + (n === 1 ? ' rating' : ' ratings') : ''}${row.review_count != null ? ' · ' + row.review_count.toLocaleString('en-IN') + ' written reviews' : ''}</div>
    ${lowSample ? `<div style="font-size:11px; color:var(--neu); margin-top:6px;">⚠ Very few ratings (${n}) — treat the average with caution${source === 'Amazon' ? '; this may be a reseller listing' : ''}</div>` : ''}
    ${bars}
    <div style="font-size:10.5px; color:var(--text-faint); margin-top:8px;">Captured ${row.captured_on}${source === 'Amazon' ? ' · star split is approximate (Amazon shows only %)' : ''}</div>
  </div>`;
}

// Fills the "Ratings" panel on the Model Deep-Dive page for one model.
function renderRatingBox(modelId) {
  const box = document.getElementById('ratingBox');
  if (!box || STATE.selectedModelId !== modelId) return;       // user moved to another model/page meanwhile
  const rows = (STATE.ecomRatings || []).filter(r => String(r.model_id) === String(modelId));
  const amazon = rows.find(r => r.source === 'Amazon');
  const flipkart = rows.find(r => r.source === 'Flipkart');
  box.innerHTML = `
    <div class="panel" style="margin-bottom:18px;">
      <div class="panel-title">⭐ E-com Ratings <span style="font-weight:400; color:var(--text-faint); font-size:11px;">— what buyers rated the product (all-time, not limited to the sentiment window)</span></div>
      <div class="grid-4" style="grid-template-columns:repeat(2, minmax(0, 1fr));">
        ${ratingCardHtml('Flipkart', flipkart)}
        ${ratingCardHtml('Amazon', amazon)}
      </div>
    </div>`;
}

// Fetches the comment texts of ONE model (cached for the session) and fills the "Comment" cells of the table.
async function loadModelTexts(modelId) {
  STATE.textCache = STATE.textCache || {};
  if (!STATE.textCache[modelId]) {
    try {
      const r = await apiGet('/api/data?mode=texts&model_id=' + encodeURIComponent(modelId));
      STATE.textCache[modelId] = r.texts || {};
    } catch (e) {
      document.querySelectorAll('#view-model td.cmt-text').forEach(td => { td.textContent = '(could not load text: ' + e.message + ')'; });
      return;
    }
  }
  const texts = STATE.textCache[modelId];
  // only fill the table if the user is still looking at this model
  document.querySelectorAll('#view-model td.cmt-text').forEach(td => { td.textContent = texts[td.getAttribute('data-cid')] || ''; });
}

// ============================================================
// MARKETING ASSETS — per-model campaign images/videos (URL-based)
// ============================================================

function assetTypeIcon(type) {
  if (type === 'video') return '▶';
  return '🖼';
}

function renderMarketingAssetsBox(modelId) {
  const box = document.getElementById('marketingAssetsBox');
  if (!box) return;
  const assets = getAssetsForModel(modelId);

  box.innerHTML = `
    <div class="notice" style="margin-bottom:12px;">
      Assets are stored as links only (image/video URLs) — nothing is uploaded or hosted here. Paste a URL from wherever the asset already lives (Drive, YouTube, Instagram, a CDN, etc.).
    </div>
    ${assets.length === 0 ? `<div class="empty-state" style="padding:16px;"><div class="desc">No marketing assets added for this model yet</div></div>` : `

    ${/* KV images grid */ assets.filter(a => a.type === 'kv' || /\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(a.url||'')).length > 0 ? `
    <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(200px, 1fr)); gap:12px; margin-bottom:16px;">
      ${assets.filter(a => a.type === 'kv' || /\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(a.url||'')).map(a => `
        <div style="position:relative;">
          <div style="font-size:10px; font-weight:600; color:var(--text-faint); margin-bottom:4px; text-transform:uppercase; letter-spacing:0.08em;">${escapeHtml(a.campaign_name||'KV')}</div>
          <a href="${escapeHtml(a.url)}" target="_blank">
            <img src="${escapeHtml(a.url)}" alt="${escapeHtml(a.campaign_name||'KV')}"
              style="width:100%; height:140px; object-fit:cover; border-radius:8px; border:1px solid var(--border); background:var(--panel-2);"
              onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
            <div style="display:none; width:100%; height:140px; border-radius:8px; border:1px solid var(--border); background:var(--panel-2); align-items:center; justify-content:center; font-size:11px; color:var(--text-faint);">Could not load</div>
          </a>
          <div style="display:flex; gap:6px; margin-top:6px;">
            <a href="${escapeHtml(a.url)}" target="_blank" style="flex:1; text-align:center; font-size:10px; padding:4px; background:var(--panel-2); border-radius:4px; color:var(--text-dim); text-decoration:none;">↗ Open</a>
            <a href="${escapeHtml(a.url)}" download="${escapeHtml(a.campaign_name||'kv')}.png" style="flex:1; text-align:center; font-size:10px; padding:4px; background:var(--panel-2); border-radius:4px; color:var(--accent); text-decoration:none;">⬇ Download</a>
          </div>
        </div>
      `).join('')}
    </div>` : ''}

    ${/* Links: website, youtube, social */ assets.filter(a => a.type !== 'kv' && !/\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(a.url||'')).length > 0 ? `
    <div style="display:flex; flex-direction:column; gap:6px; margin-bottom:12px;">
      ${assets.filter(a => a.type !== 'kv' && !/\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(a.url||'')).map(a => {
        const ytId = a.url ? (a.url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/) || [])[1] : null;
        const ytThumb = ytId ? `https://img.youtube.com/vi/${ytId}/mqdefault.jpg` : null;
        return `
        <div style="display:flex; align-items:center; gap:10px; padding:8px 12px; background:var(--panel-2); border-radius:6px;">
          ${ytThumb ? `
            <a href="${escapeHtml(a.url)}" target="_blank" style="flex-shrink:0;">
              <img src="${ytThumb}" alt="thumbnail"
                style="width:80px; height:45px; object-fit:cover; border-radius:4px; border:1px solid var(--border);"
                onerror="this.style.display='none';">
            </a>` : `<span style="font-size:18px; flex-shrink:0;">${assetTypeIcon(a.type)}</span>`}
          <div style="flex:1; min-width:0;">
            <span style="font-size:12px; font-weight:600; color:var(--text);">${escapeHtml(a.campaign_name||'Link')}</span>
            <span class="src-badge" style="margin-left:6px; font-size:9px;">${escapeHtml(a.platform||'')}</span>
            <div><a href="${escapeHtml(a.url)}" target="_blank" style="font-size:11px; color:var(--accent); word-break:break-all;">${escapeHtml(a.url)}</a></div>
          </div>
          ${isAdminLoggedIn() ? `<button class="small danger" onclick="removeMarketingAsset(${modelId}, '${a.id}')">Remove</button>` : ''}
        </div>`;
      }).join('')}
    </div>` : ''}
    `}

    <button class="small" onclick="${isAdminLoggedIn() ? `toggleAddAssetForm(${modelId})` : 'promptAdminLoginRedirect()'}">${isAdminLoggedIn() ? '+ Add Asset' : 'Admin Login Required'}</button>
    <div id="addAssetForm_${modelId}" style="display:none; margin-top:12px;">
      <div class="grid-4">
        <div class="field">
          <label>Type</label>
          <select id="assetType_${modelId}">
            <option value="image">Image</option>
            <option value="video">Video</option>
          </select>
        </div>
        <div class="field">
          <label>Platform</label>
          <select id="assetPlatform_${modelId}">
            <option value="YouTube">YouTube</option>
            <option value="Instagram">Instagram</option>
            <option value="Other">Other / Hosted</option>
          </select>
        </div>
        <div class="field">
          <label>Campaign Name</label>
          <input type="text" id="assetCampaign_${modelId}" placeholder="e.g. Launch Film">
        </div>
        <div class="field">
          <label>Date</label>
          <input type="date" id="assetDate_${modelId}">
        </div>
      </div>
      <div class="field">
        <label>URL</label>
        <input type="text" id="assetUrl_${modelId}" placeholder="https://...">
      </div>
      <div class="field">
        <label>Tags (comma separated)</label>
        <input type="text" id="assetTags_${modelId}" placeholder="e.g. battery, hero shot, festive">
      </div>
      <div class="field">
        <label>Notes</label>
        <input type="text" id="assetNotes_${modelId}" placeholder="optional">
      </div>
      <div style="display:flex; gap:8px;">
        <button class="primary small" onclick="submitMarketingAsset(${modelId})">Save Asset</button>
        <button class="ghost small" onclick="toggleAddAssetForm(${modelId})">Cancel</button>
      </div>
    </div>
  `;
}

function toggleAddAssetForm(modelId) {
  const form = document.getElementById('addAssetForm_' + modelId);
  if (form) form.style.display = form.style.display === 'none' ? 'block' : 'none';
}

async function submitMarketingAsset(modelId) {
  const url = document.getElementById('assetUrl_' + modelId).value.trim();
  if (!url) { alert('A URL is required.'); return; }
  const payload = {
    model_id: modelId,
    type: document.getElementById('assetType_' + modelId).value,
    platform: document.getElementById('assetPlatform_' + modelId).value,
    campaign_name: document.getElementById('assetCampaign_' + modelId).value.trim(),
    date: document.getElementById('assetDate_' + modelId).value || null,
    url,
    tags: document.getElementById('assetTags_' + modelId).value.split(',').map(t=>t.trim()).filter(Boolean),
    notes: document.getElementById('assetNotes_' + modelId).value.trim(),
  };
  try {
    const result = await apiPost('/api/assets', payload);
    if (!STATE.marketingAssets[modelId]) STATE.marketingAssets[modelId] = [];
    STATE.marketingAssets[modelId].push({
      id: result.asset.id, type: result.asset.type, platform: result.asset.platform,
      campaign_name: result.asset.campaign_name, date: result.asset.asset_date,
      url: result.asset.url, tags: result.asset.tags, notes: result.asset.notes,
    });
    renderMarketingAssetsBox(modelId);
  } catch (e) {
    alert('Failed to save asset: ' + e.message);
  }
}

async function removeMarketingAsset(modelId, assetId) {
  if (!STATE.marketingAssets[modelId]) return;
  try {
    await apiDelete('/api/assets?id=' + encodeURIComponent(assetId));
    STATE.marketingAssets[modelId] = STATE.marketingAssets[modelId].filter(a => a.id !== assetId);
    renderMarketingAssetsBox(modelId);
  } catch (e) {
    alert('Failed to remove asset: ' + e.message);
  }
}

function setSentTab(tab, modelId) {
  ['all','ecom','yt'].forEach(t => {
    const panel = document.getElementById('sentPanel_' + t);
    const btn = document.getElementById('sentTab_' + t);
    if (panel) panel.style.display = t === tab ? 'block' : 'none';
    if (btn) btn.classList.toggle('active', t === tab);
  });
}


// ============================================================
// OFFERS & DISCOUNTS (Amazon + Flipkart): selling price, MRP, % off, bank/card offers, cashback, EMI, exchange
// Data comes from the `ecom_offers` table (filled by the daily review collector), latest row per model + source.
// ============================================================
async function loadOffers() {
  if (STATE.ecomOffers) return;
  try {
    const r = await apiGet('/api/comments?action=ecom-offers');
    STATE.ecomOffers = r.offers || [];
    STATE.ecomVariants = r.variants || [];            // latest day's price of every RAM/storage variant (table ecom_variants)
  } catch (e) { STATE.ecomOffers = []; console.warn('offers not loaded:', e.message); }
}
const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');
const OFFER_COLORS = { 'Bank Offer': '#2874f0', 'Cashback': '#1a9e6e', 'Special Price': '#e8870e', 'No Cost EMI': '#7a4fd0', 'No cost EMI': '#7a4fd0', 'EMI Offer': '#7a4fd0', 'Exchange': '#c2410c', 'Exchange Offer': '#c2410c', 'Partner Offer': '#6b7a99', 'Coupon': '#d94040', 'Instant Discount': '#2874f0' };

// "All variants": the price of every RAM/storage variant the collector found on the platform (6/128, 8/256 ...).
// The big price above is the variant of the saved product link (the "default" one); this list shows the others too.
function variantsListHtml(variants, row) {
  const vs = (variants || []).filter(v => v.price).slice().sort((a, b) => Number(a.price) - Number(b.price));
  if (vs.length < 2) return '';
  return `<div style="margin:0 0 10px; border:1px solid var(--border); border-radius:6px; padding:6px 10px; background:var(--bg-soft, #f7f8fb);">
    <div style="font-size:10px; color:var(--text-faint); margin-bottom:3px;">ALL VARIANTS · ${vs[0].captured_on || ''}</div>
    ${vs.map(v => `<div style="display:flex; justify-content:space-between; gap:10px; font-size:12px; padding:1px 0;">
        <span>${escapeHtml(v.variant || 'Variant')}${row && row.variant && v.variant === row.variant ? ' <span style="color:var(--text-faint); font-size:10px;">(default link)</span>' : ''}</span>
        <span><b>${inr(v.price)}</b>${v.mrp && Number(v.mrp) > Number(v.price) ? ` <span style="color:var(--text-faint); text-decoration:line-through; font-size:11px;">${inr(v.mrp)}</span>` : ''}${v.deal_price ? ` <span style="color:var(--pos); font-size:11px;">· ${inr(v.deal_price)} with offer</span>` : ''}</span>
      </div>`).join('')}
  </div>`;
}

function offerCardHtml(source, row0, variants) {
  // Headline = the BASE variant (smallest RAM, then smallest storage) captured the same day — the page opens on its default
  // variant, usually the highest spec. Works for old rows too. "With offer" price is dropped then (it was for the page's variant).
  let row = row0;
  if (row0 && row0.price && Array.isArray(variants)) {
    const rk = v => { const m = String(v.variant || '').match(/(\d+)\s*GB\s*RAM\D+(\d+)\s*(GB|TB)/i); return m ? [Number(m[1]), Number(m[2]) * (/TB/i.test(m[3]) ? 1024 : 1)] : [1e9, 1e9]; };
    const vs = variants.filter(v => v.price && (!row0.captured_on || String(v.captured_on) === String(row0.captured_on)))
      .slice().sort((a, b) => { const x = rk(a), y = rk(b); return x[0] - y[0] || x[1] - y[1] || Number(a.price) - Number(b.price); });
    if (vs.length >= 2 && vs[0].variant !== row0.variant && Number(vs[0].price) !== Number(row0.price)) {
      const lo = vs[0];
      row = Object.assign({}, row0, { price: lo.price, mrp: lo.mrp || null, discount_pct: lo.mrp ? (1 - lo.price / lo.mrp) * 100 : null, variant: lo.variant, deal_price: null });
    }
  }
  const head = `<div style="font-weight:700; margin-bottom:6px;">${source}${row && row.variant ? ` <span style="font-weight:400; font-size:11px; color:var(--text-faint);">· price for ${escapeHtml(row.variant)}</span>` : ''}</div>`;
  if (!row) return `<div style="border:1px solid var(--border); border-radius:8px; padding:12px 14px;">${head}<div style="color:var(--text-faint); font-size:12px;">Not captured yet (the daily collector captures offers together with reviews).</div></div>`;
  const seenO = new Set();
  const offers = (Array.isArray(row.offers) ? row.offers : []).filter(o => { const k = (o.type || '') + '|' + (o.text || ''); if (seenO.has(k)) return false; seenO.add(k); return true; });
  return `<div style="border:1px solid var(--border); border-radius:8px; padding:12px 14px;">
    ${head}
    <div style="display:flex; align-items:baseline; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
      <span style="font-size:22px; font-weight:700;">${row.price ? inr(row.price) : '–'}</span>
      ${row.mrp ? `<span style="color:var(--text-faint); text-decoration:line-through;">${inr(row.mrp)}</span>` : ''}
      ${row.discount_pct ? `<span class="badge pos">${Math.round(row.discount_pct)}% off</span>` : ''}
    </div>
    ${variantsListHtml(variants, row0)}
    ${row.deal_price && row.price && row.deal_price < row.price ? `<div style="margin:-2px 0 8px; font-size:13px;">With best bank offer: <b style="color:var(--pos);">${inr(row.deal_price)}</b> <span style="color:var(--text-faint);">(–${inr(row.price - row.deal_price)})</span></div>` : (row.deal_price ? `<div style="margin:-2px 0 8px; font-size:13px;">With best bank offer: <b>${inr(row.deal_price)}</b></div>` : '')}
    ${offers.length ? offers.map(o => `
      <div style="display:flex; gap:8px; margin:5px 0; font-size:12px; line-height:1.4;">
        <span style="flex:0 0 auto; align-self:flex-start; color:#fff; background:${OFFER_COLORS[o.type] || '#6b7a99'}; border-radius:4px; padding:1px 6px; font-size:10px; white-space:nowrap;">${escapeHtml(o.type)}</span>
        <span>${escapeHtml(o.text)}</span>
      </div>`).join('') : '<div style="color:var(--text-faint); font-size:12px;">No offers listed on the page that day.</div>'}
    <div style="margin-top:8px; font-size:10px; color:var(--text-faint);">Captured ${row.captured_on || ''} · offers change often — check the platform before quoting</div>
  </div>`;
}

function renderOfferBox(modelId) {
  const box = document.getElementById('offerBox');
  if (!box || STATE.selectedModelId !== modelId) return;
  const rows = (STATE.ecomOffers || []).filter(r => String(r.model_id) === String(modelId));
  box.innerHTML = `
    <div class="panel" style="margin-bottom:18px;">
      <div class="panel-title">🏷️ Offers &amp; Discounts <span style="font-weight:400; color:var(--text-faint); font-size:11px;">— price, MRP and card/bank offers as seen on the product page</span></div>
      <div class="grid-4" style="grid-template-columns:repeat(2, minmax(0, 1fr));">
        ${offerCardHtml('Flipkart', rows.find(r => r.source === 'Flipkart'), (STATE.ecomVariants || []).filter(v => String(v.model_id) === String(modelId) && v.source === 'Flipkart'))}
        ${offerCardHtml('Amazon', rows.find(r => r.source === 'Amazon'), (STATE.ecomVariants || []).filter(v => String(v.model_id) === String(modelId) && v.source === 'Amazon'))}
      </div>
      ${offerHistoryHtml(modelId)}
    </div>`;
}

// "Offer history": every captured day, newest first, with what changed since the previous capture of the same platform.
function offerHistoryHtml(modelId) {
  const d = STATE.priceTrend && STATE.priceTrend[modelId];
  const rows = d && d.offers_history ? d.offers_history : [];
  if (rows.length < 1) return '';
  const key = o => (o.type + '|' + o.text).toLowerCase();
  const lastBySource = {}, lines = [];
  rows.forEach(r => {                                                      // oldest -> newest, so "previous" is known
    const prev = lastBySource[r.source], cur = Array.isArray(r.offers) ? r.offers : [];
    let changes = '';
    if (prev) {
      const pk = new Set(prev.map(key)), ck = new Set(cur.map(key));
      const added = cur.filter(o => !pk.has(key(o))), gone = prev.filter(o => !ck.has(key(o)));
      changes = [...added.slice(0, 3).map(o => `<span style="color:var(--pos);">+ ${escapeHtml(o.text.slice(0, 70))}</span>`),
                 ...gone.slice(0, 3).map(o => `<span style="color:var(--neg);">– ${escapeHtml(o.text.slice(0, 70))}</span>`)].join('<br>') + ((added.length > 3 || gone.length > 3) ? '<br>…' : '');
    } else changes = `<span style="color:var(--text-faint);">first capture</span>`;
    lastBySource[r.source] = cur;
    lines.push({ r, cur, changes });
  });
  lines.reverse();
  return `<details style="margin-top:12px;"><summary style="cursor:pointer; font-size:12px;">📅 Offer history (${rows.length} captures) — price, deal price and what changed</summary>
    <div class="table-wrap" style="margin-top:8px;"><table>
      <thead><tr><th>Date</th><th>Platform</th><th>Price</th><th>MRP</th><th>With bank offer</th><th>Offers</th><th>Changes since previous</th></tr></thead>
      <tbody>${lines.slice(0, 60).map(({ r, cur, changes }) => `<tr>
        <td>${r.captured_on}</td><td>${r.source}</td>
        <td class="num">${r.price ? inr(r.price) : '–'}</td><td class="num">${r.mrp ? inr(r.mrp) : '–'}</td>
        <td class="num">${r.deal_price ? inr(r.deal_price) : '–'}</td><td class="num">${cur.length}</td>
        <td style="white-space:normal; font-size:11px;">${changes}</td></tr>`).join('')}</tbody>
    </table></div></details>`;
}

// ============================================================
// PRICE TREND: line chart (plain SVG, no library) from /api/prices?action=history
//   Amazon / Flipkart lines = daily snapshots (start when the daily price job began saving them)
//   Grey step line = best price of the two, recorded whenever it changed (older history)
//   Dashed line = launch price
// ============================================================
// STATE.priceTrend[modelId] = fetched history (cache), STATE.priceRange = '3' | '6' | '12' | 'all' (months) - both created lazily below

async function loadPriceTrend(modelId) {
  const box = document.getElementById('priceTrendBox');
  if (box) box.innerHTML = '<div class="panel" style="margin-bottom:18px;"><div class="panel-title">📈 Price Trend</div><div style="color:var(--text-faint); font-size:12px;">Loading…</div></div>';
  STATE.priceTrend = STATE.priceTrend || {};
  if (!STATE.priceTrend[modelId]) {
    try { STATE.priceTrend[modelId] = await apiGet('/api/prices?action=history&model_id=' + encodeURIComponent(modelId)); }
    catch (e) { if (box && STATE.selectedModelId === modelId) box.innerHTML = '<div class="panel" style="margin-bottom:18px;"><div class="panel-title">📈 Price Trend</div><div class="notice warn">Could not load price history: ' + escapeHtml(e.message) + '</div></div>'; return; }
  }
  renderPriceTrend(modelId);
  renderOfferBox(modelId);                       // adds the offer-history section now that the data is here
}

function setTrendVariant(v) { STATE.trendVariant = v; if (STATE.selectedModelId) renderPriceTrend(STATE.selectedModelId); }
function setPriceRange(r) { STATE.priceRange = r; if (STATE.selectedModelId) renderPriceTrend(STATE.selectedModelId); }

function renderPriceTrend(modelId) {
  const box = document.getElementById('priceTrendBox');
  const d = STATE.priceTrend[modelId];
  if (!box || !d || STATE.selectedModelId !== modelId) return;
  const DAY = 86400000, t = s => new Date(s + 'T00:00:00').getTime();
  // The trend starts on 1 Dec 2026 - the day regular daily capture began. Older rows (one-off bulk uploads, scattered
  // "best price" points) are left out on purpose, so the chart only shows prices captured the same way every day.
  const TREND_START = '2026-12-01';
  const range = STATE.priceRange || 'all';                       // '7' | '30' (days) | 'all'
  const cutoff = range === 'all' ? 0 : Date.now() - Number(range) * DAY;
  const keep = p => p.price > 0 && p.date >= TREND_START && t(p.date) >= cutoff;
  const best = [];                                  // old 'best price when changed' history is no longer drawn (see TREND_START)
  // per-platform daily price: the daily price job (price_daily) + the price the collector read on the product page (ecom_offers).
  // If both exist for the same day the price job's value is used.
  // Variant filter: '' = the saved-link (default) variant as before; otherwise the chosen RAM/storage variant from ecom_variants.
  const vsel = STATE.trendVariant || '';
  const vh = (d.variants_history || []);
  const vkeys = [...new Set(vh.map(r => r.variant_key))].sort();
  const dailyOf = src => {
    if (vsel) return vh.filter(r => r.source === src && r.variant_key === vsel && r.price).map(r => ({ date: r.captured_on, price: Number(r.price) })).filter(keep).map(p => ({ x: t(p.date), y: p.price, d: p.date, tip: src + ' · ' + vsel }));
    const m = {};
    (d.offers_history || []).filter(o => o.source === src && o.price).forEach(o => { m[o.captured_on] = Number(o.price); });
    (d.daily || []).filter(p => p.source === src).forEach(p => { m[p.date] = p.price; });
    return Object.keys(m).sort().map(dt => ({ date: dt, price: m[dt] })).filter(keep).map(p => ({ x: t(p.date), y: p.price, d: p.date, tip: src }));
  };
  const am = dailyOf('Amazon'), fk = dailyOf('Flipkart');
  // "deal price" = price after the best bank-card offer (from the collector)
  const dealOf = src => (vsel ? vh.filter(r => r.source === src && r.variant_key === vsel && r.deal_price).map(r => ({ captured_on: r.captured_on, deal_price: r.deal_price }))
                              : (d.offers_history || []).filter(o => o.source === src && o.deal_price))
    .filter(o => keep({ price: 1, date: o.captured_on }))
    .map(o => ({ x: t(o.captured_on), y: Number(o.deal_price), d: o.captured_on, tip: src + ' with best bank offer' }));
  const amDeal = dealOf('Amazon'), fkDeal = dealOf('Flipkart');
  const all = [...best, ...am, ...fk, ...amDeal, ...fkDeal];
  const listing = [...best, ...am, ...fk];            // stats use real listing prices only (not offer prices)
  const rangeBtns = [['7', '7D'], ['30', '30D'], ['all', 'All']].map(([v, l]) =>
    `<button onclick="setPriceRange('${v}')" style="padding:3px 10px; ${range === v ? 'background:var(--accent); color:#fff; border-color:var(--accent);' : ''}">${l}</button>`).join(' ');
  const head = `<div class="panel-title" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
      <span>📈 Price Trend <span style="font-weight:400; color:var(--text-faint); font-size:11px;">— Amazon vs Flipkart, daily since 1 Dec 2026</span></span><span>${vkeys.length >= 2 ? `<select onchange="setTrendVariant(this.value)" style="margin-right:8px; padding:3px 6px;"><option value="">Default variant</option>${vkeys.map(k => `<option value="${escapeHtml(k)}" ${k === vsel ? 'selected' : ''}>${escapeHtml(k)}</option>`).join('')}</select>` : ''}${rangeBtns}</span></div>`;
  if (!all.length) { box.innerHTML = `<div class="panel" style="margin-bottom:18px;">${head}<div class="empty-state"><div class="title">No price history in this period</div></div></div>`; return; }

  // ---- scales ----
  const W = 860, H = 280, L = 62, R = 16, T = 14, B = 34;
  const launch = d.launch_price ? Number(d.launch_price) : null;
  const ys = all.map(p => p.y).concat(launch ? [launch] : []);
  let y0 = Math.min(...ys), y1 = Math.max(...ys); const pad = Math.max((y1 - y0) * 0.1, y1 * 0.02); y0 -= pad; y1 += pad;
  let x0 = Math.min(...all.map(p => p.x)), x1 = Math.max(...all.map(p => p.x), Date.now());
  if (x1 === x0) x1 = x0 + DAY;
  const X = x => L + (x - x0) / (x1 - x0) * (W - L - R), Y = y => T + (1 - (y - y0) / (y1 - y0)) * (H - T - B);
  // ---- axes ----
  let grid = '';
  for (let i = 0; i <= 4; i++) { const v = y0 + (y1 - y0) * i / 4; grid += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--border)" stroke-width="1"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="10" fill="var(--text-faint)">${inr(v)}</text>`; }
  for (let i = 0; i <= 4; i++) { const xv = x0 + (x1 - x0) * i / 4; grid += `<text x="${X(xv)}" y="${H - 10}" text-anchor="middle" font-size="10" fill="var(--text-faint)">${new Date(xv).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</text>`; }
  // ---- series ----
  const step = pts => { let out = ''; pts.forEach((p, i) => { out += (i ? `H${X(p.x)}V${Y(p.y)}` : `M${X(p.x)},${Y(p.y)}`); }); return out + (pts.length ? `H${X(x1)}` : ''); };   // step line: price holds until it changes
  const line = pts => pts.map((p, i) => (i ? 'L' : 'M') + X(p.x) + ',' + Y(p.y)).join('');
  const dots = (pts, c) => pts.map(p => `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="3" fill="${c}"><title>${p.tip}: ${inr(p.y)} on ${p.d}</title></circle>`).join('');
  const C = { am: '#e8870e', fk: '#2874f0', best: '#6b7a99' };
  const svg = `<svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:320px;">
    ${grid}
    ${launch ? `<line x1="${L}" x2="${W - R}" y1="${Y(launch)}" y2="${Y(launch)}" stroke="var(--text-faint)" stroke-dasharray="5 4"/><text x="${W - R}" y="${Y(launch) - 4}" text-anchor="end" font-size="10" fill="var(--text-faint)">Launch ${inr(launch)}</text>` : ''}
    ${best.length ? `<path d="${step(best)}" fill="none" stroke="${C.best}" stroke-width="2"/>${dots(best, C.best)}` : ''}
    ${am.length ? `<path d="${line(am)}" fill="none" stroke="${C.am}" stroke-width="2"/>${dots(am, C.am)}` : ''}
    ${fk.length ? `<path d="${line(fk)}" fill="none" stroke="${C.fk}" stroke-width="2"/>${dots(fk, C.fk)}` : ''}
    ${amDeal.length ? `<path d="${line(amDeal)}" fill="none" stroke="${C.am}" stroke-width="2" stroke-dasharray="4 3"/>${dots(amDeal, C.am)}` : ''}
    ${fkDeal.length ? `<path d="${line(fkDeal)}" fill="none" stroke="${C.fk}" stroke-width="2" stroke-dasharray="4 3"/>${dots(fkDeal, C.fk)}` : ''}
  </svg>`;
  // ---- quick stats over the visible period ----
  const S = listing.length ? listing : all;
  const lo = S.reduce((a, b) => (b.y < a.y ? b : a)), hi = S.reduce((a, b) => (b.y > a.y ? b : a));
  // "Change in period" is measured on ONE platform's own line (the one with more daily points), never across Amazon and Flipkart:
  // mixing the two would show a fake jump between the platforms.
  const chgSeries = (fk.length > am.length ? fk : am).length ? (fk.length > am.length ? fk : am) : S;
  const chgName = chgSeries === fk ? 'Flipkart' : chgSeries === am ? 'Amazon' : '';
  const latest = chgSeries.reduce((a, b) => (b.x >= a.x ? b : a));
  const first = chgSeries.reduce((a, b) => (b.x < a.x ? b : a));
  const chg = latest.y - first.y;
  const stat = (l, v, sub) => `<div class="kpi"><div class="kpi-label">${l}</div><div class="kpi-value" style="font-size:18px;">${v}</div><div class="kpi-sub">${sub || ''}</div></div>`;
  const legend = [[best.length, C.best, 'Best price (when changed)'], [am.length, C.am, 'Amazon (daily)'], [fk.length, C.fk, 'Flipkart (daily)'], [amDeal.length, C.am, 'Amazon with bank offer (dashed)'], [fkDeal.length, C.fk, 'Flipkart with bank offer (dashed)']].filter(x => x[0])
    .map(x => `<span style="margin-right:14px; font-size:11px;"><span style="display:inline-block; width:10px; height:10px; background:${x[1]}; border-radius:50%; margin-right:4px;"></span>${x[2]}</span>`).join('');
  box.innerHTML = `<div class="panel" style="margin-bottom:18px;">${head}
    <div class="grid-3" style="margin-bottom:10px;">
      ${stat('Lowest', inr(lo.y), lo.tip + ' · ' + lo.d)}
      ${stat('Highest', inr(hi.y), hi.tip + ' · ' + hi.d)}
      ${stat('Change in period', (chg < 0 ? '–' : '+') + inr(Math.abs(chg)), (chgName ? chgName + ' · ' : '') + first.d + ' → ' + latest.d)}
    </div>
    ${svg}
    <div style="margin-top:6px;">${legend}</div>
    <div style="margin-top:6px; font-size:10px; color:var(--text-faint);">Amazon / Flipkart lines are daily snapshots and start from the day daily saving began. The grey line holds the best of the two prices, recorded on the days it changed. Dashed lines = price after the best bank-card offer. Hover a dot for the exact value.</div>
  </div>`;
}


// ============================================================
// VERIFIED SPECIFICATIONS
// A value is shown only when 2+ independent sources agree (GSMArena, Amazon, Flipkart, Gadgets360, 91mobiles, Beebom).
// Otherwise the cell stays EMPTY ("—") and hovering tells why: which source says what, and when it was read.
// Data: GET /api/comments?action=spec-verified&model_id=X  (computed on the server from table spec_sources)
// ============================================================
STATE.specVerified = STATE.specVerified || {};
async function loadVerifiedSpecs(modelId) {
  const box = document.getElementById('specBox');
  if (box) box.innerHTML = '<div class="panel" style="margin-bottom:18px;"><div class="panel-title">✅ Verified Specifications</div><div style="color:var(--text-faint); font-size:12px;">Loading…</div></div>';
  if (!STATE.specVerified[modelId]) {
    try { STATE.specVerified[modelId] = await apiGet('/api/comments?action=spec-verified&model_id=' + encodeURIComponent(modelId)); }
    catch (e) { if (box && STATE.selectedModelId === modelId) box.innerHTML = '<div class="panel" style="margin-bottom:18px;"><div class="panel-title">✅ Verified Specifications</div><div class="notice warn">Could not load: ' + escapeHtml(e.message) + '</div></div>'; return; }
  }
  renderVerifiedSpecs(modelId);
}

// Text shown on hover for one field
function specTipText(v) {
  const dt = s => s ? new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const line = s => `${s.source}: ${s.shown} (read ${dt(s.fetched_at)})`;
  if (v.status === 'verified') {
    const agree = v.sources.filter(s => (v.agreeing || []).includes(s.source));
    const other = v.sources.filter(s => (v.dissent || []).includes(s.source));
    return '✓ Verified by ' + agree.map(s => s.source).join(' + ') + '\n' + agree.map(line).join('\n') + (other.length ? '\nDisagrees: ' + other.map(line).join('; ') : '');
  }
  if (v.status === 'conflict') return '✗ Sources disagree — not shown\n' + v.sources.map(line).join('\n');
  if (v.status === 'single') return 'Only 1 source so far — not shown until a second source agrees\n' + v.sources.map(line).join('\n');
  return 'No source has this yet';
}

// ONE specifications block: phone photo on the left, grouped tiles on the right.
// Every value is shown only if 2+ sources agree (green dot); hover a value for the sources and read dates. Blank = not verified.
const SPEC_TILES = [
  { title: 'Processor',          icon: '⚙️', keys: ['chipset', 'cpu_cores', 'cpu_clock_ghz', 'process_nm', 'gpu'] },
  { title: 'Memory & Storage',   icon: '🧠', keys: ['ram_gb', 'storage_gb', 'storage_type'] },
  { title: 'Display',            icon: '🖥️', keys: ['display_size_in', 'display_type', 'resolution', 'refresh_hz', 'peak_nits'] },
  { title: 'Rear Camera',        icon: '📷', keys: ['rear_main_mp', 'rear_cam_count', 'rear_cams_mp', 'rear_cam_types', 'ois'] },
  { title: 'Front Camera',       icon: '🤳', keys: ['front_mp'] },
  { title: 'Battery & Charging', icon: '🔋', keys: ['battery_mah', 'charging_w', 'wireless_charging'] },
  { title: 'Build',              icon: '🛡️', keys: ['ip_rating', 'weight_g', 'thickness_mm', 'back_material'] },
  { title: 'Connectivity',       icon: '📡', keys: ['five_g', 'wifi', 'bluetooth', 'nfc', 'usb', 'sim'] },
  { title: 'Audio & Sensors',    icon: '🔊', keys: ['stereo_speakers', 'headphone_jack', 'fingerprint'] },
  { title: 'Software',           icon: '🤖', keys: ['android_version'] },
];
// units added on screen (the stored value is a plain number)
const SPEC_UNITS = { display_size_in: ' in', refresh_hz: ' Hz', peak_nits: ' nits', battery_mah: ' mAh', charging_w: ' W', rear_main_mp: ' MP', front_mp: ' MP',
  weight_g: ' g', thickness_mm: ' mm', cpu_clock_ghz: ' GHz', process_nm: ' nm', ram_gb: ' GB', storage_gb: ' GB', android_version: '' };
function renderVerifiedSpecs(modelId) {
  const box = document.getElementById('specBox'), d = STATE.specVerified[modelId];
  if (!box || !d || STATE.selectedModelId !== modelId) return;
  const phone = (STATE.phones || []).find(p => String(p.model_id) === String(modelId)) || {};
  const label = Object.fromEntries(d.fields.map(f => [f.key, f.label]));
  const total = d.fields.length, ok = d.fields.filter(f => d.verified[f.key].status === 'verified').length;
  const dt = s => new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  const esc = t => String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  // one line inside a tile: small label + value (or a dash when not verified); first line of a tile is the big one
  const row = (key, big) => {
    const v = d.verified[key]; if (!v) return '';
    const good = v.status === 'verified';
    const tip = esc(specTipText(v)).replace(/\n/g, '&#10;');
    const short = (label[key] || key).replace(/\s*\([^)]*\)\s*$/, '');          // "Battery (mAh)" -> "Battery"
    return `<div class="sv-cell" data-tip="${tip}" style="${big ? 'margin-bottom:6px;' : 'display:flex; justify-content:space-between; gap:8px; padding:2px 0;'}">
      ${big ? '' : `<span style="font-size:11px; color:var(--text-faint);">${escapeHtml(short)}</span>`}
      <span style="${big ? 'font-size:19px; font-weight:700;' : 'font-size:12.5px; text-align:right;'} ${good ? '' : 'color:var(--text-faint); font-weight:400;'}">${good ? '<span style="color:var(--pos); font-size:9px; vertical-align:middle;">●</span> ' + escapeHtml(v.shown) + (SPEC_UNITS[key] || '') : '—'}</span>
    </div>`;
  };
  const tile = t => {
    const have = t.keys.filter(k => d.verified[k]);
    if (!have.length) return '';
    const n = have.filter(k => d.verified[k].status === 'verified').length;
    const [first, ...rest] = have;
    return `<div style="border:1px solid var(--border); border-radius:10px; padding:12px 14px; background:var(--panel);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
        <span style="font-size:11px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; color:var(--text-faint);">${t.icon} ${escapeHtml(t.title)}</span>
        <span style="font-size:10px; color:var(--text-faint);">${n}/${have.length}</span>
      </div>
      ${t.keys.length > 1 ? `<div style="font-size:11px; color:var(--text-faint); margin-bottom:1px;">${escapeHtml((label[first] || first).replace(/\s*\([^)]*\)\s*$/, ''))}</div>` : ''}
      ${row(first, true)}
      ${rest.map(k => row(k, false)).join('')}
    </div>`;
  };
  const photo = phone.image_url ? `
      <img src="${escapeHtml(phone.image_url)}" alt="${escapeHtml(phone.model || '')}" style="width:100%; height:250px; object-fit:contain; border-radius:8px; background:var(--panel-2); padding:10px; box-sizing:border-box;"
        onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
      <div style="display:none; width:100%; height:250px; background:var(--panel-2); border-radius:8px; align-items:center; justify-content:center; flex-direction:column; color:var(--text-faint); font-size:12px;"><span style="font-size:32px;">📱</span>No image</div>`
    : `<div style="display:flex; width:100%; height:250px; background:var(--panel-2); border-radius:8px; align-items:center; justify-content:center; flex-direction:column; color:var(--text-faint); font-size:12px;"><span style="font-size:32px;">📱</span>No image</div>`;
  box.innerHTML = `
    <style>
      .sv-cell { position:relative; cursor:help; }
      .sv-cell:hover::after { content:attr(data-tip); position:absolute; left:0; bottom:100%; z-index:50; width:max-content; max-width:340px; white-space:pre-line; text-align:left;
        background:#1f2937; color:#fff; font-size:11px; line-height:1.45; padding:8px 10px; border-radius:6px; box-shadow:0 4px 14px rgba(0,0,0,.25); pointer-events:none; font-weight:400; }
    </style>
    <div class="panel" style="margin-bottom:18px;">
      <div class="panel-title">✅ Specifications <span style="font-weight:400; color:var(--text-faint); font-size:11px;">— a value is shown only when 2+ sources agree · hover a value for sources and date</span></div>
      <div style="display:flex; gap:20px; align-items:flex-start; flex-wrap:wrap;">
        <div style="flex:0 0 210px; max-width:100%;">
          ${photo}
          <div style="font-weight:700; margin-top:8px;">${escapeHtml(phone.model || '')}</div>
          <div style="font-size:12px; margin-top:2px;"><b>${ok} / ${total}</b> verified</div>
          <div style="font-size:11px; color:var(--text-faint); margin-top:4px; line-height:1.5;">Sources read: ${d.sources.length ? d.sources.map(s => `${escapeHtml(s.source)} (${dt(s.fetched_at)})`).join(', ') : 'none yet'}</div>
          ${d.sources.length < 2 ? '<div style="font-size:11px; color:var(--neg); margin-top:4px;">Needs at least 2 sources before anything can be verified.</div>' : ''}
        </div>
        <div style="flex:1 1 520px; min-width:0; display:grid; grid-template-columns:repeat(auto-fill, minmax(240px, 1fr)); gap:12px;">
          ${SPEC_TILES.map(tile).join('')}
        </div>
      </div>
    </div>`;
}
