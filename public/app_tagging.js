// public/app_tagging.js
// ============================================================
// TAGGING ENGINE (Vercel build) — calls /api/tag, which holds the real
// Claude key server-side. No key handling in the browser at all.
//
// New in this version:
//   - Model choice (Haiku = cheap, Sonnet = more accurate)
//   - Source filter: All / E-com only / YouTube only
//   - Per-run cap (e.g. 500 comments) so cost stays under control
//   - E-com is still ALWAYS tagged before YouTube (priority order kept)
// ============================================================

let taggingInProgress = false;
let taggingProgress = { done: 0, total: 0 };

// User choices (kept in memory so re-render does not reset them)
let taggingOpts = { model: 'haiku', source: 'ecom', cap: 500, maxConf: 3 };   // maxConf: 'recheck' picks Haiku tags with confidence <= this

function isEcomSource(s) { return s === 'Amazon' || s === 'Flipkart'; }

// Returns untagged comments in priority order, after applying source filter + cap.
// P1: E-com of models with ZERO existing tags
// P2: E-com of models that already have some tags
// P3: YouTube of models with ZERO existing tags
// P4: YouTube of models that already have some tags
function getTaggingQueue(applyCap) {
  // RE-CHECK mode: comments already tagged by Haiku whose confidence is low -> tag again (with Sonnet)
  if (taggingOpts.source === 'recheck') {
    let q = STATE.comments.filter(c => c.tag && c.tag.tagged_by === 'haiku' && c.tag.confidence != null && c.tag.confidence <= Number(taggingOpts.maxConf));
    const cap = Number(taggingOpts.cap) || 0;
    if (applyCap && cap > 0) q = q.slice(0, cap);
    return q;
  }
  const allUntagged = STATE.comments.filter(c => !c.tag);
  const taggedModelIds = new Set(STATE.comments.filter(c => c.tag).map(c => c.model_id));
  const p1 = [], p2 = [], p3 = [], p4 = [];
  allUntagged.forEach(c => {
    const ecom = isEcomSource(c.source);
    if (taggingOpts.source === 'ecom' && !ecom) return;     // filter: e-com only
    if (taggingOpts.source === 'yt' && ecom) return;        // filter: YouTube only
    const has = taggedModelIds.has(c.model_id);
    if      (ecom  && !has) p1.push(c);
    else if (ecom  &&  has) p2.push(c);
    else if (!ecom && !has) p3.push(c);
    else                    p4.push(c);
  });
  let queue = [...p1, ...p2, ...p3, ...p4];
  const cap = Number(taggingOpts.cap) || 0;                 // 0 = no cap
  if (applyCap && cap > 0) queue = queue.slice(0, cap);
  return queue;
}

// Called by the dropdowns / input to update choices and refresh the button label.
function setTaggingOpt(key, value) {
  taggingOpts[key] = key === 'cap' ? Math.max(0, parseInt(value, 10) || 0) : value;
  renderTaggingView();
}

function renderTaggingView() {
  const el = document.getElementById('view-tagging');
  const untagged = STATE.comments.filter(c => !c.tag);
  const tagged = STATE.comments.filter(c => c.tag);
  const queueCount = getTaggingQueue(true).length;       // what the button will actually run

  el.innerHTML = `
    <div class="section-head">
      <div>
        <div class="section-title">Tagging Engine</div>
        <div class="section-sub">4-Layer Framework: Sentiment → Parameters → Narratives → Strategic Themes</div>
      </div>
    </div>
    <div class="grid-3" style="margin-bottom:18px;">
      <div class="kpi">
        <div class="kpi-label">Tagged</div>
        <div class="kpi-value">${tagged.length}</div>
        <div class="kpi-sub">stored permanently in Supabase</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Untagged</div>
        <div class="kpi-value">${untagged.length}</div>
        <div class="kpi-sub">waiting to be processed</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Source Breakdown (untagged)</div>
        <div class="kpi-value" style="font-size:14px; font-family:var(--sans); font-weight:500;">
          ${Object.entries(untagged.reduce((acc,c)=>{acc[c.source]=(acc[c.source]||0)+1; return acc;},{})).map(([s,n])=>`${s}: ${n}`).join(' · ') || '—'}
        </div>
      </div>
    </div>
    <div class="panel">
      <div class="panel-title">Run Tagging</div>
      <div class="notice">
        Comments are batched (25 at a time) and sent to <code>/api/tag</code>, which calls Claude server-side and writes results straight to Supabase. Running again only processes comments that don't already have a tag. E-com comments are always tagged before YouTube.
        ${!isAdminLoggedIn() ? '<br><span style="color:var(--neu);">Admin login required to run tagging.</span>' : ''}
      </div>

      <div style="display:flex; gap:14px; align-items:flex-end; flex-wrap:wrap; margin-top:12px;">
        <label style="font-size:12px; color:var(--text-dim);">Model<br>
          <select onchange="setTaggingOpt('model', this.value)" ${taggingInProgress?'disabled':''}>
            <option value="haiku"  ${taggingOpts.model==='haiku'?'selected':''}>Haiku 5.5 (cheapest, ~₹0.004 per comment)</option>
            <option value="sonnet" ${taggingOpts.model==='sonnet'?'selected':''}>Sonnet 5.5 (more accurate, ~₹0.06 per comment)</option>
          </select>
        </label>
        <label style="font-size:12px; color:var(--text-dim);">Source<br>
          <select onchange="setTaggingOpt('source', this.value)" ${taggingInProgress?'disabled':''}>
            <option value="ecom" ${taggingOpts.source==='ecom'?'selected':''}>E-com only (Amazon + Flipkart)</option>
            <option value="yt"   ${taggingOpts.source==='yt'?'selected':''}>YouTube only</option>
            <option value="all"  ${taggingOpts.source==='all'?'selected':''}>All (e-com first)</option>
            <option value="recheck" ${taggingOpts.source==='recheck'?'selected':''}>Re-check low-confidence Haiku tags (uses Sonnet)</option>
          </select>
        </label>
        <label style="font-size:12px; color:var(--text-dim);">Max per run (0 = no limit)<br>
          <input type="number" min="0" step="100" value="${taggingOpts.cap}" style="width:110px;"
                 onchange="setTaggingOpt('cap', this.value)" ${taggingInProgress?'disabled':''}>
        </label>
      </div>

      ${confidenceBoxHtml()}
      <div style="display:flex; gap:10px; align-items:center; margin-top:12px;">
        <button class="primary" onclick="${isAdminLoggedIn() ? 'runTagging()' : 'promptAdminLoginRedirect()'}" ${queueCount===0||taggingInProgress?'disabled':''} id="runTagBtn">
          ${taggingInProgress ? '<span class="spinner"></span> Tagging...' : (isAdminLoggedIn() ? `Tag ${queueCount} Comment${queueCount===1?'':'s'}` : 'Admin Login Required')}
        </button>
        ${queueCount===0 ? '<span style="font-size:12px; color:var(--text-faint);">Nothing to tag for this filter.</span>' : ''}
      </div>
      <div id="taggingProgressBox" style="display:${taggingInProgress?'block':'none'};">
        <div class="progress-track"><div class="progress-fill" id="taggingProgressFill" style="width:0%;"></div></div>
        <div style="font-size:11px; color:var(--text-faint); margin-top:5px;" id="taggingProgressLabel"></div>
      </div>
    </div>
    <div class="panel">
      <div class="panel-title">Recently Tagged</div>
      <div id="recentTaggedBox">${renderRecentTagged()}</div>
    </div>
  `;
}

// Shows how many Haiku tags fall at each confidence level; the re-check threshold is chosen here.
function confidenceBoxHtml() {
  const h = STATE.comments.filter(c => c.tag && c.tag.tagged_by === 'haiku' && c.tag.confidence != null);
  if (!h.length && taggingOpts.source !== 'recheck') return '';
  const n = [0,0,0,0,0,0]; h.forEach(c => { n[c.tag.confidence]++; });
  const low = h.filter(c => c.tag.confidence <= Number(taggingOpts.maxConf)).length;
  return `<div class="notice" style="margin-top:12px;">
    <b>Haiku confidence</b> (5 = fully understood, 1 = guessing) —
    ${[5,4,3,2,1].map(k => `${k}★: ${n[k]}`).join(' · ')}
    ${h.length ? `<br>Re-check threshold:
      <select onchange="setTaggingOpt('maxConf', this.value)" ${taggingInProgress?'disabled':''}>
        ${[1,2,3,4].map(k => `<option value="${k}" ${Number(taggingOpts.maxConf)===k?'selected':''}>confidence ≤ ${k}</option>`).join('')}
      </select>
      → ${low} comments would be re-tagged with Sonnet (choose Source: "Re-check low-confidence…").
      <br><button onclick="showConfReview()" style="margin-top:8px;">🔍 Show comments with their confidence (to check)</button>` : ''}
    <div id="confReview"></div>
  </div>`;
}

function renderRecentTagged() {
  const tagged = STATE.comments.filter(c => c.tag).slice(-12).reverse();
  if (!tagged.length) return `<div class="empty-state"><div class="title">Nothing tagged yet</div></div>`;
  return `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Model</th><th>Source</th><th>Comment</th><th>Sentiment</th><th>Narrative</th><th>Theme</th></tr></thead>
        <tbody>
          ${tagged.map(c => {
            const phone = STATE.phones.find(p => p.model_id === c.model_id);
            return `<tr>
              <td class="model-name">${phone ? phone.model : c.model_id}</td>
              <td><span class="src-badge ${c.source.toLowerCase()}">${c.source}</span></td>
              <td style="max-width:260px; white-space:normal; font-size:12px; color:var(--text-dim);">${c.comment_text ? escapeHtml(c.comment_text.slice(0,100)) + (c.comment_text.length>100?'…':'') : '–'}</td>
              <td>${sentBadge(c.tag.sentiment)}</td>
              <td style="font-size:12px; white-space:normal; max-width:160px;">${escapeHtml(c.tag.narrative||'–')}</td>
              <td style="font-size:11px; color:var(--text-faint);">${c.tag.strategic_theme ? c.tag.strategic_theme.replace(/_/g,' ') : '–'}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function sentBadge(s) {
  const cls = s === 'positive' ? 'pos' : s === 'negative' ? 'neg' : s === 'mixed' ? 'neu' : 'gray';
  return `<span class="badge ${cls}">${s||'?'}</span>`;
}

async function runTagging() {
  if (taggingInProgress) return;

  // Queue = filtered + priority-ordered + capped (see getTaggingQueue)
  const untagged = getTaggingQueue(true);
  if (untagged.length === 0) return;

  taggingInProgress = true;
  taggingProgress = { done: 0, total: untagged.length };
  document.getElementById('runTagBtn').disabled = true;
  document.getElementById('runTagBtn').innerHTML = '<span class="spinner"></span> Tagging...';
  document.getElementById('taggingProgressBox').style.display = 'block';

  const BATCH_SIZE = 25;
  const batches = [];
  for (let i = 0; i < untagged.length; i += BATCH_SIZE) batches.push(untagged.slice(i, i + BATCH_SIZE));

  let failedBatches = 0;
  for (const batch of batches) {
    try {
      // only ids go to the server; it loads the text + star rating from the database itself
      const result = await apiPost('/api/tag', {
        model: taggingOpts.source === 'recheck' ? 'sonnet' : taggingOpts.model,   // re-check always uses Sonnet
        comments: batch.map(c => ({ id: c.id })),
      });
      for (let i = 0; i < batch.length; i++) {
        batch[i].tag = result.tags[i];
        if (result.texts) batch[i].comment_text = result.texts[i];   // kept for this session so "Recently Tagged" can show it
      }
    } catch (e) {
      console.error('Batch tagging failed:', e);
      failedBatches++;
    }
    taggingProgress.done += batch.length;
    const pct = Math.round((taggingProgress.done / taggingProgress.total) * 100);
    const fill = document.getElementById('taggingProgressFill');
    const label = document.getElementById('taggingProgressLabel');
    if (fill) fill.style.width = pct + '%';
    if (label) label.textContent = `${taggingProgress.done} / ${taggingProgress.total} comments processed`;
  }

  taggingInProgress = false;
  renderTopbar();
  renderTaggingView();
  renderOverview();
  if (failedBatches > 0) {
    alert(`Tagging finished with ${failedBatches} batch(es) failed — those comments remain untagged. Click "Tag" again to retry just those.`);
  }
}


// ------------------------------------------------------------
// Lets you READ the comments next to Haiku's confidence, to judge whether the confidence score is trustworthy.
// Shows up to 25 low-confidence comments (<= threshold) + 10 high-confidence (5) ones for comparison.
// Comment texts are fetched per model on demand (same endpoint the Model Deep-Dive uses).
// ------------------------------------------------------------
async function showConfReview() {
  const box = document.getElementById('confReview');
  if (!box) return;
  const hk = STATE.comments.filter(c => c.tag && c.tag.tagged_by === 'haiku' && c.tag.confidence != null);
  const low  = hk.filter(c => c.tag.confidence <= Number(taggingOpts.maxConf)).slice(0, 25);
  const high = hk.filter(c => c.tag.confidence === 5).slice(0, 10);
  const rows = [...low, ...high];
  if (!rows.length) { box.innerHTML = '<div style="margin-top:8px;">No Haiku-tagged comments with confidence yet.</div>'; return; }
  box.innerHTML = '<div style="margin-top:8px;">Loading comment texts…</div>';
  // fetch texts of the models involved (cached in STATE.textCache)
  const modelIds = [...new Set(rows.map(c => c.model_id))];
  await Promise.all(modelIds.map(m => loadModelTexts(m)));
  const textOf = c => c.comment_text || (STATE.textCache[c.model_id] || {})[c.id] || '(text not found)';
  const row = c => {
    const ph = STATE.phones.find(p => p.model_id === c.model_id);
    return `<tr>
      <td style="white-space:nowrap;">${ph ? ph.model : c.model_id}</td>
      <td style="white-space:normal; max-width:420px; font-size:12px;">${escapeHtml(textOf(c).slice(0, 300))}</td>
      <td><b>${c.tag.confidence}★</b></td>
      <td>${sentBadge(c.tag.sentiment)}</td>
      <td style="white-space:normal; font-size:12px;">${escapeHtml(c.tag.narrative || '–')}</td>
    </tr>`;
  };
  const head = '<thead><tr><th>Model</th><th>Comment</th><th>Conf.</th><th>Sentiment</th><th>Narrative</th></tr></thead>';
  box.innerHTML = `
    <div style="margin-top:10px;"><b>Low confidence (≤ ${taggingOpts.maxConf})</b> — kya ye sach mein mushkil/confusing comments hain?</div>
    <div class="table-wrap"><table>${head}<tbody>${low.map(row).join('')}</tbody></table></div>
    <div style="margin-top:10px;"><b>High confidence (5)</b> — kya tag sahi hai?</div>
    <div class="table-wrap"><table>${head}<tbody>${high.map(row).join('')}</tbody></table></div>`;
}
