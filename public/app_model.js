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
      ${phone.amazon_price ? `<div class="kpi"><div class="kpi-label">Amazon ₹</div><div class="kpi-value" style="color:${Math.round(phone.amazon_price) < Math.round(phone.launch_price_inr||0) ? 'var(--pos)' : Math.round(phone.amazon_price) > Math.round(phone.launch_price_inr||0) ? 'var(--neg)' : 'var(--text)'};">₹${Math.round(phone.amazon_price).toLocaleString('en-IN')}</div><div class="kpi-sub">${[phone.launch_price_inr && Math.round(phone.amazon_price) !== Math.round(phone.launch_price_inr) ? (phone.amazon_price < phone.launch_price_inr ? '–' : '+')+'₹'+Math.abs(Math.round(phone.amazon_price)-Math.round(phone.launch_price_inr)).toLocaleString('en-IN')+' vs launch' : '', phone.price_last_updated ? 'Updated '+phone.price_last_updated : ''].filter(Boolean).join(' · ')}</div></div>` : ''}
      ${phone.flipkart_price ? `<div class="kpi"><div class="kpi-label">Flipkart ₹</div><div class="kpi-value" style="color:${Math.round(phone.flipkart_price) < Math.round(phone.launch_price_inr||0) ? 'var(--pos)' : Math.round(phone.flipkart_price) > Math.round(phone.launch_price_inr||0) ? 'var(--neg)' : 'var(--text)'};">₹${Math.round(phone.flipkart_price).toLocaleString('en-IN')}</div><div class="kpi-sub">${[phone.launch_price_inr && Math.round(phone.flipkart_price) !== Math.round(phone.launch_price_inr) ? (phone.flipkart_price < phone.launch_price_inr ? '–' : '+')+'₹'+Math.abs(Math.round(phone.flipkart_price)-Math.round(phone.launch_price_inr)).toLocaleString('en-IN')+' vs launch' : '', phone.price_last_updated ? 'Updated '+phone.price_last_updated : ''].filter(Boolean).join(' · ')}</div></div>` : ''}
      ${!phone.amazon_price && !phone.flipkart_price && phone.current_price_inr ? `<div class="kpi"><div class="kpi-label">${phone.price_source ? phone.price_source.charAt(0).toUpperCase()+phone.price_source.slice(1)+' ₹' : 'Current Price'}</div><div class="kpi-value" style="color:${phone.current_price_inr < (phone.launch_price_inr||Infinity) ? 'var(--pos)' : phone.current_price_inr > (phone.launch_price_inr||0) ? 'var(--neg)' : 'var(--text)'};">₹${Math.round(phone.current_price_inr).toLocaleString('en-IN')}</div><div class="kpi-sub">${[phone.launch_price_inr && Math.round(phone.current_price_inr) !== Math.round(phone.launch_price_inr) ? (phone.current_price_inr < phone.launch_price_inr ? '–' : '+')+'₹'+Math.abs(Math.round(phone.current_price_inr)-Math.round(phone.launch_price_inr)).toLocaleString('en-IN')+' vs launch' : '', phone.price_last_updated ? 'Updated '+phone.price_last_updated : ''].filter(Boolean).join(' · ')}</div></div>` : ''}
      <div class="kpi"><div class="kpi-label">Lifecycle Status</div><div class="kpi-value" style="font-size:16px;">${lifecycleBadge(status)}</div><div class="kpi-sub">sentiment freeze: ${phone.sentiment_frozen_at||'–'} · price freeze: ${phone.price_frozen_at||'–'}</div></div>
      <div class="kpi"><div class="kpi-label">Brand / Tier</div><div class="kpi-value" style="font-size:16px; text-transform:capitalize;">${phone.brand||'–'}</div><div class="kpi-sub">${phone.brand_tier ? 'Tier '+phone.brand_tier : 'Ad-hoc / untiered'}</div></div>
      <div class="kpi"><div class="kpi-label">Comments</div><div class="kpi-value">${comments.length}</div><div class="kpi-sub">E-com: ${taggedEcom.length} tagged · YT: ${taggedYT.length} tagged</div></div>
    </div>

    <div id="ratingBox"></div>

    ${spec || phone.image_url ? `
    <div class="panel">
      <div style="display:flex; gap:24px; align-items:flex-start;">
        ${phone.image_url ? `
        <div style="flex-shrink:0; text-align:center;">
          <img src="${escapeHtml(phone.image_url)}"
            alt="${escapeHtml(phone.model)}"
            style="width:180px; height:260px; object-fit:contain; border-radius:8px; background:var(--panel-2); padding:12px;"
            onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
          <div style="display:none; width:180px; height:260px; background:var(--panel-2); border-radius:8px; align-items:center; justify-content:center; color:var(--text-faint); font-size:12px; flex-direction:column; gap:6px;">
            <span style="font-size:32px;">📱</span>
            <span>No image</span>
          </div>
        </div>` : ''}
        ${spec ? `
        <div style="flex:1;">
          <div class="panel-title">Full Specifications</div>
          <div class="grid-4">
            <div><label>RAM</label><div style="font-size:13px;">${(spec.ram_variants||[]).join(' / ')}</div></div>
            <div><label>Storage</label><div style="font-size:13px;">${(spec.storage_variants||[]).join(' / ')}</div></div>
            <div><label>Display</label><div style="font-size:13px;">${spec.display||'–'}</div></div>
            <div><label>Battery</label><div style="font-size:13px;">${spec.battery_mah?spec.battery_mah+' mAh':'–'}${spec.fast_charging_w?', '+spec.fast_charging_w+'W charging':''}</div></div>
            <div><label>Rear Camera</label><div style="font-size:13px;">${spec.rear_camera||'–'}</div></div>
            <div><label>Front Camera</label><div style="font-size:13px;">${spec.front_camera||'–'}</div></div>
            <div><label>OS</label><div style="font-size:13px;">${spec.os||'–'}</div></div>
            <div><label>Weight</label><div style="font-size:13px;">${spec.weight_g?spec.weight_g+'g':'–'}</div></div>
          </div>
        </div>` : ''}
      </div>
    </div>` : ''}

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
            <tr><th>Variant</th><th class="num">Launch Price</th><th class="num">Current Price</th><th class="num">Difference</th><th class="num">vs Base</th></tr>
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
