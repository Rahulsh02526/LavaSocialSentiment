// lib/specs.js
// Shared code for VERIFIED SPECIFICATIONS.
//
// Idea: a spec value is shown on the dashboard ONLY if at least 2 independent sources agree on it.
//   - each source (GSMArena, Amazon, Flipkart, Gadgets360, 91mobiles, Beebom) is read separately; its page text is turned into
//     a fixed set of fields by Claude (Haiku) and saved in the table spec_sources (one row per model + source),
//   - verifyModel() compares the sources field by field (numbers with a small tolerance) when the dashboard asks,
//   - agree  -> status "verified"  (value + which sources + when)
//     differ -> "conflict"         (left blank, hover shows what each source said)
//     1 only -> "single"           (left blank, hover shows the one source)
//     none   -> "none"
//
// Nothing here talks to the database - it is pure logic + one Claude call, so it can be tested alone.

// ─── The fields ────────────────────────────────────────────────────────────────
// type: int | num | bool | enum | text | ints (set of integers, e.g. RAM variants) | list (ordered numbers, e.g. camera MPs) | tags (set of words, e.g. camera types)
// tol : allowed difference between two sources (absolute for int/num, as a fraction if tolPct)
const FIELDS = [
  // Performance
  { key: 'chipset',        label: 'Processor',          group: 'Performance',  type: 'text', hint: 'chipset name without the brand, e.g. "Dimensity 7300", "Snapdragon 6 Gen 1", "Unisoc T8200"' },
  { key: 'cpu_cores',      label: 'CPU cores',          group: 'Performance',  type: 'int', tol: 0, hint: 'number of CPU cores, e.g. 8' },
  { key: 'cpu_clock_ghz',  label: 'CPU max clock (GHz)', group: 'Performance', type: 'num', tol: 0.15, hint: 'highest CPU clock speed in GHz, e.g. 2.4' },
  { key: 'process_nm',     label: 'Chip process (nm)',  group: 'Performance',  type: 'int', tol: 0, hint: 'chip manufacturing process in nanometres, e.g. 4' },
  { key: 'gpu',            label: 'GPU',                group: 'Performance',  type: 'text', hint: 'e.g. "Mali-G615 MC2", "Adreno 710"' },
  { key: 'ram_gb',         label: 'RAM options (GB)',   group: 'Performance',  type: 'ints', hint: 'all RAM variants in GB, e.g. [6, 8]' },
  { key: 'storage_gb',     label: 'Storage options (GB)', group: 'Performance', type: 'ints', hint: 'all storage variants in GB, e.g. [128, 256]' },
  { key: 'storage_type',   label: 'Storage type',       group: 'Performance',  type: 'enum', values: ['eMMC', 'UFS 2.1', 'UFS 2.2', 'UFS 3.1', 'UFS 4.0'], hint: 'internal storage standard' },
  // Display
  { key: 'display_size_in', label: 'Display size (in)', group: 'Display',      type: 'num', tol: 0.06, hint: 'diagonal in inches, e.g. 6.67' },
  { key: 'display_type',   label: 'Display type',       group: 'Display',      type: 'enum', values: ['AMOLED', 'OLED', 'LCD'], hint: 'AMOLED (incl. Super/LTPO/Fluid AMOLED), OLED (incl. pOLED), LCD (IPS/TFT/LCD)' },
  { key: 'refresh_hz',     label: 'Refresh rate (Hz)',  group: 'Display',      type: 'int', tol: 0, hint: 'maximum refresh rate in Hz' },
  { key: 'resolution',     label: 'Resolution',         group: 'Display',      type: 'text', hint: 'pixels as WIDTHxHEIGHT of the longer side first, e.g. "2400x1080"; if only a name like FHD+ is given use null' },
  { key: 'peak_nits',      label: 'Peak brightness (nits)', group: 'Display',  type: 'int', tolPct: 0.1, hint: 'peak brightness in nits' },
  // Battery & charging
  { key: 'battery_mah',    label: 'Battery (mAh)',      group: 'Battery',      type: 'int', tolPct: 0.03, hint: 'capacity in mAh' },
  { key: 'charging_w',     label: 'Wired charging (W)', group: 'Battery',      type: 'int', tol: 0, hint: 'max wired charging power in watts' },
  { key: 'wireless_charging', label: 'Wireless charging', group: 'Battery',    type: 'bool' },
  // Camera
  { key: 'rear_main_mp',   label: 'Rear main camera (MP)', group: 'Camera',    type: 'int', tol: 0, hint: 'main (primary) rear sensor in MP' },
  { key: 'rear_cams_mp',   label: 'Rear cameras (MP)',  group: 'Camera',       type: 'list', hint: 'megapixels of EVERY rear camera, main first, e.g. [50, 8, 2]' },
  { key: 'rear_cam_types', label: 'Rear camera types',  group: 'Camera',       type: 'tags', hint: 'which rear cameras exist: any of "Main", "Ultra-wide", "Macro", "Depth", "Telephoto" (array of strings)' },
  { key: 'rear_cam_count', label: 'Rear cameras (count)', group: 'Camera',     type: 'int', tol: 0, hint: 'number of rear camera lenses (do not count flash or depth/macro 0.3MP dummies if the source says they are not real cameras)' },
  { key: 'front_mp',       label: 'Front camera (MP)',  group: 'Camera',       type: 'int', tol: 0, hint: 'selfie camera in MP' },
  { key: 'ois',            label: 'OIS (rear main)',    group: 'Camera',       type: 'bool' },
  // Build
  { key: 'ip_rating',      label: 'IP rating',          group: 'Build',        type: 'enum', values: ['None', 'IP52', 'IP54', 'IP64', 'IP65', 'IP66', 'IP67', 'IP68', 'IP69'], hint: 'dust/water rating like IP64 (use "None" only if the source clearly says there is no rating; "IP64+IP69" -> the first)' },
  { key: 'weight_g',       label: 'Weight (g)',         group: 'Build',        type: 'int', tol: 3, hint: 'weight in grams' },
  { key: 'thickness_mm',   label: 'Thickness (mm)',     group: 'Build',        type: 'num', tol: 0.25, hint: 'thickness in mm' },
  { key: 'back_material',  label: 'Back material',      group: 'Build',        type: 'enum', values: ['Glass', 'Plastic', 'Metal', 'Leather/Vegan leather'], hint: 'back panel material' },
  // Connectivity
  { key: 'five_g',         label: '5G',                 group: 'Connectivity', type: 'bool' },
  { key: 'wifi',           label: 'Wi-Fi',              group: 'Connectivity', type: 'enum', values: ['Wi-Fi 4', 'Wi-Fi 5', 'Wi-Fi 6', 'Wi-Fi 6E', 'Wi-Fi 7'], hint: 'highest Wi-Fi generation (802.11ac = Wi-Fi 5, ax = Wi-Fi 6, be = Wi-Fi 7)' },
  { key: 'bluetooth',      label: 'Bluetooth',          group: 'Connectivity', type: 'num', tol: 0, hint: 'version number, e.g. 5.3' },
  { key: 'nfc',            label: 'NFC',                group: 'Connectivity', type: 'bool' },
  { key: 'usb',            label: 'USB port',           group: 'Connectivity', type: 'enum', values: ['Type-C', 'Micro-USB'], hint: 'charging port' },
  { key: 'sim',            label: 'SIM',                group: 'Connectivity', type: 'enum', values: ['Dual SIM', 'Single SIM', 'SIM + eSIM'], hint: 'SIM configuration' },
  // Audio & sensors
  { key: 'stereo_speakers', label: 'Stereo speakers',   group: 'Audio & sensors', type: 'bool' },
  { key: 'headphone_jack', label: '3.5mm jack',         group: 'Audio & sensors', type: 'bool' },
  { key: 'fingerprint',    label: 'Fingerprint',        group: 'Audio & sensors', type: 'enum', values: ['In-display', 'Side-mounted', 'Rear-mounted', 'None'], hint: 'fingerprint sensor type' },
  // Software
  { key: 'android_version', label: 'Android (at launch)', group: 'Software',  type: 'int', tol: 0, hint: 'Android major version the phone launched with, e.g. 15' },
];
const FIELD_BY_KEY = Object.fromEntries(FIELDS.map(f => [f.key, f]));

// Preference order: first one listed wins when two agreeing sources format a value differently.
const SOURCE_ORDER = ['GSMArena', 'Amazon', 'Flipkart', 'Gadgets360', '91mobiles', 'Beebom'];

// ─── Normalisation: turns whatever a source/Claude gave into one comparable form ───────────────
const toNum = v => { const n = parseFloat(String(v).replace(/,/g, '').match(/-?\d+(\.\d+)?/)?.[0]); return Number.isFinite(n) ? n : null; };
function normalize(key, raw) {
  const f = FIELD_BY_KEY[key]; if (!f || raw === null || raw === undefined || raw === '') return null;
  switch (f.type) {
    case 'int': { const n = toNum(raw); return n === null ? null : Math.round(n); }
    case 'num': { const n = toNum(raw); return n === null ? null : Math.round(n * 100) / 100; }
    case 'bool': {
      if (typeof raw === 'boolean') return raw;
      const s = String(raw).toLowerCase().trim();
      if (['yes', 'true', 'y', '1', 'available', 'supported'].includes(s)) return true;
      if (['no', 'false', 'n', '0', 'not available', 'none', 'unsupported'].includes(s)) return false;
      return null;
    }
    case 'ints': {
      const a = (Array.isArray(raw) ? raw : String(raw).split(/[\/,|]/)).map(toNum).filter(n => n !== null).map(Math.round);
      return a.length ? [...new Set(a)].sort((x, y) => x - y) : null;
    }
    case 'list': {                       // ordered numbers, e.g. [50, 8, 2]
      const a = (Array.isArray(raw) ? raw : String(raw).split(/[\/,|+]/)).map(toNum).filter(n => n !== null && n > 0).map(Math.round);
      return a.length ? a : null;
    }
    case 'tags': {                       // which kinds of rear camera exist (order does not matter)
      const ORDER = ['Main', 'Ultra-wide', 'Macro', 'Depth', 'Telephoto'];
      const a = (Array.isArray(raw) ? raw : String(raw).split(/[,\/|+]/)).map(x => String(x).toLowerCase()).map(x =>
        /ultra/.test(x) ? 'Ultra-wide' : /(macro)/.test(x) ? 'Macro' : /(depth|bokeh|portrait)/.test(x) ? 'Depth' : /(tele|zoom|periscope)/.test(x) ? 'Telephoto' : /(main|primary|wide)/.test(x) ? 'Main' : null).filter(Boolean);
      const u = ORDER.filter(x => a.includes(x));
      return u.length ? u : null;
    }
    case 'enum': {
      const str = String(raw).toLowerCase();
      // sources word these differently ("Super AMOLED", "IP 64 rated", "802.11ax"), so a few fields get a small classifier first
      if (key === 'display_type') return /amoled/.test(str) ? 'AMOLED' : /oled/.test(str) ? 'OLED' : /(lcd|ips|tft)/.test(str) ? 'LCD' : null;
      if (key === 'ip_rating') { const m = str.match(/ip\s?-?(\d{2})/); return m ? ('IP' + m[1] in {IP52:1,IP54:1,IP64:1,IP65:1,IP66:1,IP67:1,IP68:1,IP69:1} ? 'IP' + m[1] : null) : (/no(ne)?\b|not rated/.test(str) ? 'None' : null); }
      if (key === 'wifi') { if (/7|802\.11be/.test(str)) return 'Wi-Fi 7'; if (/6e/.test(str)) return 'Wi-Fi 6E'; if (/6|802\.11ax/.test(str)) return 'Wi-Fi 6'; if (/5|802\.11ac/.test(str)) return 'Wi-Fi 5'; if (/4|802\.11n/.test(str)) return 'Wi-Fi 4'; return null; }
      if (key === 'back_material') return /glass/.test(str) ? 'Glass' : /(plastic|polycarbonate)/.test(str) ? 'Plastic' : /(metal|aluminium|aluminum)/.test(str) ? 'Metal' : /leather/.test(str) ? 'Leather/Vegan leather' : null;
      if (key === 'usb') return /(type[- ]?c|usb-c)/.test(str) ? 'Type-C' : /micro/.test(str) ? 'Micro-USB' : null;
      if (key === 'sim') return /esim/.test(str) ? 'SIM + eSIM' : /dual/.test(str) ? 'Dual SIM' : /single/.test(str) ? 'Single SIM' : null;
      if (key === 'fingerprint') return /(in-?display|under)/.test(str) ? 'In-display' : /side/.test(str) ? 'Side-mounted' : /rear|back/.test(str) ? 'Rear-mounted' : /none|no\b/.test(str) ? 'None' : null;
      const c = str.replace(/[\s\-_]+/g, '');
      return (f.values || []).find(v => v.toLowerCase().replace(/[\s\-_]+/g, '') === c) || null;
    }
    case 'text': {
      let s = String(raw).toLowerCase().replace(/[™®]/g, '').replace(/\s+/g, ' ').trim();
      if (key === 'chipset') s = s.replace(/\b(mediatek|qualcomm|snapdragon|unisoc|samsung|exynos|google|apple)\b/g, '').replace(/\b(octa[- ]?core|5g|soc|processor|chipset)\b/g, '').replace(/[^a-z0-9]+/g, '');
      else if (key === 'resolution') { const m = s.match(/(\d{3,4})\s*[x×*]\s*(\d{3,4})/); s = m ? Math.max(+m[1], +m[2]) + 'x' + Math.min(+m[1], +m[2]) : ''; }
      else s = s.replace(/[^a-z0-9]+/g, '');
      return s || null;
    }
  }
  return null;
}
// Human-readable form of a normalised value (what the dashboard shows)
function display(key, v) {
  const f = FIELD_BY_KEY[key]; if (v === null || v === undefined) return null;
  if (key === 'resolution') return String(v).replace('x', ' × ');
  if (f.type === 'bool') return v ? 'Yes' : 'No';
  if (f.type === 'ints') return v.join(' / ');
  if (f.type === 'list') return v.join(' + ') + ' MP';
  if (f.type === 'tags') return v.join(' · ');
  return String(v);
}
// Do two normalised values count as "the same"?
function same(key, a, b) {
  const f = FIELD_BY_KEY[key];
  if (a === null || b === null || a === undefined || b === undefined) return false;
  // RAM / storage variants: a shopping listing shows only ITS variant ([6]) while a spec site lists all ([4, 6]).
  // That is agreement, not a conflict: one list being inside the other counts as a match.
  if (f.type === 'ints') { const inside = (x, y) => x.length > 0 && x.every(v => y.includes(v)); return inside(a, b) || inside(b, a); }
  if (f.type === 'list' || f.type === 'tags') return a.length === b.length && a.every((x, i) => x === b[i]);   // list: same order; tags: both already in a fixed order
  if (f.type === 'int' || f.type === 'num') {
    const tol = f.tolPct ? Math.max(a, b) * f.tolPct : (f.tol || 0);
    return Math.abs(a - b) <= tol + 1e-9;
  }
  return a === b;
}

// ─── The 2-source rule ─────────────────────────────────────────────────────────────────────────
// rows: [{ source, url, fetched_at, fields: { key: rawValue } }]   ->   { key: { status, value, shown, sources:[...], note } }
function verifyModel(rows) {
  const out = {};
  const ordered = [...rows].sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source));
  for (const f of FIELDS) {
    const vals = ordered.map(r => ({ source: r.source, url: r.url, fetched_at: r.fetched_at, raw: r.fields && r.fields[f.key], value: normalize(f.key, r.fields && r.fields[f.key]) }))
                        .filter(v => v.value !== null);
    const res = { key: f.key, status: 'none', value: null, shown: null, sources: vals.map(v => ({ source: v.source, url: v.url, fetched_at: v.fetched_at, value: v.value, shown: f.type === 'text' && f.key !== 'resolution' ? String(v.raw) : display(f.key, v.value) })) };
    if (vals.length === 1) res.status = 'single';
    else if (vals.length >= 2) {
      // group the sources that agree with each other; the biggest group wins if it has >= 2 members and is a strict majority
      const groups = [];
      vals.forEach(v => { const g = groups.find(g => same(f.key, g[0].value, v.value)); if (g) g.push(v); else groups.push([v]); });
      groups.sort((a, b) => b.length - a.length);
      const best = groups[0];
      if (best.length >= 2 && (groups.length === 1 || best.length > groups[1].length)) {
        // for variant lists show the fullest one (e.g. [4, 6] rather than [6])
        const top = f.type === 'ints' ? best.slice().sort((x, y) => y.value.length - x.value.length)[0] : best[0];
        res.status = 'verified'; res.value = top.value; res.shown = f.type === 'text' && f.key !== 'resolution' ? String(top.raw) : display(f.key, top.value);
        res.agreeing = best.map(v => v.source);
        res.dissent = groups.slice(1).flat().map(v => v.source);
      } else res.status = 'conflict';
    }
    out[f.key] = res;
  }
  return out;
}

// ─── Claude: page text -> fields ───────────────────────────────────────────────────────────────
function schemaPrompt() {
  const lines = FIELDS.map(f => {
    const t = f.type === 'bool' ? 'true/false' : f.type === 'ints' || f.type === 'list' ? 'array of integers' : f.type === 'tags' ? 'array of strings' : f.type === 'enum' ? 'one of: ' + f.values.join(' | ') : f.type === 'int' ? 'integer' : f.type === 'num' ? 'number' : 'short text';
    return `- "${f.key}" (${t})${f.hint ? ' — ' + f.hint : ''}`;
  });
  return `You extract smartphone specifications from the text of ONE web page (a spec sheet or a shopping listing).
The page is about ONE phone model. Return ONLY a JSON object with exactly these keys:
${lines.join('\n')}

Rules:
- Use ONLY what the page text states. If the page does not state a field, or you are not sure, use null. NEVER guess or use your own knowledge.
- The page may list several variants/colours: for a single-value field give the value that applies to the main/base model; for RAM/storage give all variants.
- Convert units as asked (inches, mm, grams, MP, W, mAh). Return numbers, not strings with units.
- Ignore "similar products", "customers also bought", ads and other phones on the page.
Return the JSON object and nothing else.`;
}

async function extractSpecs(pageText, opts = {}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
  const text = String(pageText || '').slice(0, opts.maxChars || 24000);
  if (text.length < 200) throw new Error('page text too short to extract specs');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: opts.model || 'claude-haiku-5-5',
      max_tokens: 1500,
      system: schemaPrompt(),
      messages: [{ role: 'user', content: `Model we are looking for: ${opts.modelName || '(unknown)'}\nSource: ${opts.source || ''}\n\nPAGE TEXT:\n${text}` }],
    }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data?.error?.message || 'Claude API ' + r.status);
  const t = (data.content || []).find(b => b.type === 'text');
  const m = t && t.text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('no JSON in Claude reply');
  const obj = JSON.parse(m[0]);
  const fields = {};
  FIELDS.forEach(f => { if (obj[f.key] !== undefined && obj[f.key] !== null) fields[f.key] = obj[f.key]; });
  return fields;
}

module.exports = { FIELDS, FIELD_BY_KEY, SOURCE_ORDER, normalize, display, same, verifyModel, extractSpecs };
