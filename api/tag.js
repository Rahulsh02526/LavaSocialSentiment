// api/tag.js
// POST /api/tag
// Body: { comments: [{ id }, ...], model?: 'haiku' | 'sonnet' }
// The browser no longer has the comment texts (too heavy), so the server loads text + rating from the DB by id.
// (If a comment_text is sent anyway it is used as is.)
// (max 30 comments per call; frontend sends 25)
//
// Changes vs old version:
//  1. Model is selectable ('haiku' default, 'sonnet' optional) - whitelist only.
//  2. Very short e-com reviews (<= 2 words) WITH a star rating are tagged locally
//     from the rating (no Claude call = zero cost).
//  3. JSON parsing is more forgiving (extracts the [...] array even if the model adds text).

const { getSupabaseClient } = require('../lib/supabase');
const { requireAdmin } = require('../lib/auth');

// Allowed models. Frontend sends the short key, never a raw model id.
// Prices per million tokens (input / output), from the Anthropic Console: Haiku 5.5 = $0.10 / $0.50,
// Sonnet 5.5 = $2 / $10 (the older Sonnet 4.6 was $3 / $15). Haiku is ~30x cheaper than the old Sonnet 4.6.
const MODELS = {
  haiku:  'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
};
const DEFAULT_MODEL = 'haiku';

const TAGGING_SYSTEM_PROMPT = `You are analyzing smartphone reviews for LAVA International's Social Intelligence Platform.

Given comments about a smartphone model, analyze each comment across 4 layers.
Comments may be in English, Hindi, Hinglish (Hindi in Roman script) or regional languages (Tamil, Telugu, etc.) - understand them all.

LAYER 1 — Overall sentiment: positive | negative | neutral | mixed

LAYER 2 — Parameter mentions (use only these):
battery, camera_back, camera_front, display, performance, processor, storage, memory, looks, heating, sound, software, value, charging, wifi, nfc, overall
A comment can mention multiple parameters, each with its own sentiment (positive/negative/mixed).

LAYER 3 — Narrative: Extract the core phrase that captures WHAT the person is saying (3-6 words max, in English). Examples: "battery drain after update", "camera king in segment", "heating issue during gaming", "best value for money". If no specific narrative, use null.

LAYER 4 — Strategic theme (assign ONE if clearly present, else null):
gaming_identity | value_seeking | camera_aspiration | social_signaling | trust_deficit | performance_seeker | design_conscious | reliability_concern

CONFIDENCE — also give "confidence": an integer 1-5 = how sure you are that you understood the comment correctly (language, Hinglish/regional words, slang, sarcasm, typos).
5 = fully clear, 4 = clear, 3 = some words/meaning uncertain, 2 = mostly guessing, 1 = could not really understand it. Be honest - do not default to 5.

RELEVANCE — also give "relevance": which phone is the comment about? Each comment is prefixed with the phone the page/video is about, e.g. "(about: Vivo T5 5G)".
"this_phone" = opinion, experience, complaint, praise or a question about THAT phone (a purchase/price/launch question about it counts).
"other_phone" = mainly about a different phone or brand (e.g. "Poco ka gpu powerful hai" under a Vivo video, or comparing/asking about another model).
"none" = not about any phone: greetings, festival wishes, "first comment", emoji only, spam, self-promotion, channel chatter, random talk.
IMPORTANT: if relevance is "other_phone" or "none", set sentiment "neutral", mentions [], narrative null, strategic_theme null.

Respond ONLY with a JSON array, one object per input comment, in the same order as input, with this exact shape:
{"sentiment": "positive|negative|neutral|mixed", "mentions": [{"parameter": "battery", "sentiment": "positive"}], "narrative": "short phrase or null", "strategic_theme": "one of the 8 themes or null", "confidence": 4, "relevance": "this_phone|other_phone|none"}

If a comment has no clear parameter, use [{"parameter": "overall", "sentiment": "..."}].
No preamble, no markdown fences, no explanation. Just the JSON array.`;

// ---- Local (free) tag for very short reviews that carry a star rating ----
// e.g. "Good" 5 stars, "Nice phone" 4 stars, "Waste" 1 star.
function shortcutTag(c) {
  const text = String(c.comment_text || '').trim();
  const rating = Number(c.rating);
  if (!text || !rating || rating < 1 || rating > 5) return null;
  if (text.split(/\s+/).length > 2) return null;   // only 1-2 word reviews
  const sentiment = rating >= 4 ? 'positive' : rating <= 2 ? 'negative' : 'neutral';
  return {
    sentiment,
    mentions: [{ parameter: 'overall', sentiment }],
    narrative: null,
    strategic_theme: null,
    confidence: 5,                 // rating-based, nothing to misunderstand
    relevance: 'this_phone',       // a star-rated review is about the phone it sits under
  };
}

// Pull the JSON array out of the model's reply, even if it added extra text/fences.
function parseJsonArray(text) {
  let t = String(text || '').trim()
    .replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch (_) { /* fall through */ }
  const a = t.indexOf('['), b = t.lastIndexOf(']');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('Model reply was not valid JSON');
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!requireAdmin(req, res)) return;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Server is missing ANTHROPIC_API_KEY. Add it in Vercel project settings.' });
  }

  const { comments, model } = req.body || {};
  if (!Array.isArray(comments) || comments.length === 0) {
    return res.status(400).json({ error: 'Body must include a non-empty "comments" array.' });
  }
  if (comments.length > 30) {
    return res.status(400).json({ error: 'Max 30 comments per call — batch on the client side.' });
  }

  const modelKey = MODELS[model] ? model : DEFAULT_MODEL;
  const modelId = MODELS[modelKey];

  try {
    // 0) Load text + star rating for comments the browser sent without text
    const supabase = getSupabaseClient();
    const needLoad = comments.filter(c => !c.comment_text || !c.model_id).map(c => c.id);
    if (needLoad.length) {
      const { data: found, error: loadErr } = await supabase.from('comments').select('id, comment_text, rating, model_id').in('id', needLoad);
      if (loadErr) throw new Error(`Could not load comments: ${loadErr.message}`);
      const byId = {};
      (found || []).forEach(r => { byId[r.id] = r; });
      comments.forEach(c => {
        const r = byId[c.id];
        if (!c.comment_text && (!r || !r.comment_text)) throw new Error(`Comment ${c.id} not found in database`);
        if (!c.comment_text) { c.comment_text = r.comment_text; c.rating = r.rating; }
        if (r) c.model_id = r.model_id;
      });
    }
    // Phone names (small table) so Claude knows WHICH phone each comment sits under -> can spot comments about other phones
    const names = {};
    const mids = [...new Set(comments.map(c => c.model_id).filter(Boolean))];
    if (mids.length) {
      const { data: ms } = await supabase.from('models').select('*').in('model_id', mids);
      (ms || []).forEach(m => {
        const mdl = m.model || m.model_id;
        names[m.model_id] = (m.brand && !String(mdl).toLowerCase().startsWith(String(m.brand).toLowerCase())) ? `${m.brand} ${mdl}` : mdl;
      });
    }
    const forClaude = c => names[c.model_id] ? `(about: ${names[c.model_id]}) ${c.comment_text}` : c.comment_text;

    // 1) Split: shortcut-able vs needs Claude. Keep original positions.
    const parsedTags = new Array(comments.length).fill(null);
    const needClaude = [];            // indexes into `comments`
    comments.forEach((c, i) => {
      const t = shortcutTag(c);
      if (t) parsedTags[i] = t; else needClaude.push(i);
    });

    // 2) Call Claude only for the rest.
    //    If a batch fails (reply cut off, bad JSON, wrong number of tags) it is split in two halves and each half
    //    is tried again - down to single comments - so one awkward comment cannot sink a whole batch of 25.
    async function tagTexts(texts) {
      const userContent = texts.map((t, n) => `[${n}] ${t}`).join('\n\n');
      const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: modelId,
          max_tokens: 8000,                       // was 4000: long comments could cut the JSON reply short
          system: TAGGING_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: `Tag these ${texts.length} comments:\n\n${userContent}` }],
        }),
      });
      const claudeData = await claudeRes.json();
      if (!claudeRes.ok) {
        const err = new Error(claudeData?.error?.message || `Claude API returned ${claudeRes.status}`);
        err.noSplit = true;                       // API-level problem (key, limit, overload): splitting will not help
        throw err;
      }
      const textBlock = (claudeData.content || []).find(b => b.type === 'text');
      if (!textBlock) throw new Error('No text content in Claude response');
      const arr = parseJsonArray(textBlock.text);
      if (!Array.isArray(arr) || arr.length !== texts.length) {
        throw new Error(`Expected ${texts.length} tags, got ${Array.isArray(arr) ? arr.length : 'non-array'}`);
      }
      return arr;
    }
    async function tagWithSplit(texts) {
      try { return await tagTexts(texts); }
      catch (e) {
        if (e.noSplit || texts.length <= 1) throw e;
        console.warn(`Tag batch of ${texts.length} failed (${e.message}) - retrying in two halves`);
        const mid = Math.ceil(texts.length / 2);
        return [...await tagWithSplit(texts.slice(0, mid)), ...await tagWithSplit(texts.slice(mid))];
      }
    }
    if (needClaude.length > 0) {
      const arr = await tagWithSplit(needClaude.map(idx => forClaude(comments[idx])));
      needClaude.forEach((idx, n) => { parsedTags[idx] = arr[n]; });
    }

    // 3) Save everything to Supabase
    //    confidence (1-5) and tagged_by ('haiku'|'sonnet'|'rating') let us re-run only the doubtful Haiku tags with Sonnet.
    //    Needs: ALTER TABLE tags ADD COLUMN confidence smallint, ADD COLUMN tagged_by text;  (see out/add_tag_confidence.sql)
    const rows = comments.map((c, i) => {
      const conf = Math.round(Number(parsedTags[i].confidence));
      parsedTags[i].confidence = (conf >= 1 && conf <= 5) ? conf : null;
      parsedTags[i].tagged_by = shortcutTag(c) ? 'rating' : modelKey;
      // relevance: validate; comments not about THIS phone must not count as opinions on it
      if (!['this_phone', 'other_phone', 'none'].includes(parsedTags[i].relevance)) parsedTags[i].relevance = 'this_phone';
      if (parsedTags[i].relevance !== 'this_phone') {
        Object.assign(parsedTags[i], { sentiment: 'neutral', mentions: [], narrative: null, strategic_theme: null });
      }
      return {
        comment_id: c.id,
        sentiment: parsedTags[i].sentiment,
        mentions: parsedTags[i].mentions,
        narrative: parsedTags[i].narrative,
        strategic_theme: parsedTags[i].strategic_theme,
        confidence: parsedTags[i].confidence,
        tagged_by: parsedTags[i].tagged_by,
        relevance: parsedTags[i].relevance,
      };
    });
    let { error: upsertError } = await supabase.from('tags').upsert(rows, { onConflict: 'comment_id' });
    if (upsertError && /confidence|tagged_by|relevance/i.test(upsertError.message)) {
      // columns not created yet -> save without them so tagging still works (run the SQL to enable confidence)
      console.warn('tags.confidence/tagged_by missing - saving without them');
      const plain = rows.map(({ confidence, tagged_by, relevance, ...r }) => r);
      ({ error: upsertError } = await supabase.from('tags').upsert(plain, { onConflict: 'comment_id' }));
    }
    if (upsertError) throw new Error(`Failed to save tags: ${upsertError.message}`);

    res.status(200).json({
      tags: parsedTags,
      comment_ids: comments.map(c => c.id),
      texts: comments.map(c => c.comment_text),     // so the browser can show "Recently Tagged" text
      model: modelId,
      shortcut_count: comments.length - needClaude.length,
    });
  } catch (e) {
    console.error('POST /api/tag failed:', e);
    res.status(500).json({ error: e.message });
  }
};
