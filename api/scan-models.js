// api/scan-models.js
// Scan GSMArena India for newly launched phones and queue them for admin review.
//
// GET  /api/scan-models?action=status   — pending_models list (viewer)
// POST /api/scan-models?action=scan     — trigger scan (admin)
// POST /api/scan-models?action=approve  — approve + add model (admin) body: { id }
// POST /api/scan-models?action=reject   — reject pending model (admin) body: { id }
// POST /api/scan-models?action=bulk-approve — approve multiple at once body: { ids:[] }
// GET  /api/cron-scan-models (cron call) — same as action=scan

const { getSupabaseClient } = require('../lib/supabase');
const { requireAdmin, requireViewer } = require('../lib/auth');
const https = require('https');
const specs = require('../lib/specs');         // verified-specs logic (field list, Claude extraction, 2-source rule)

// ─── Helpers ────────────────────────────────────────────────────────────────

// Fetch a URL with redirect following (up to 5 hops) and realistic browser headers.
// GSMArena returns 302 → www.gsmarena.com when hit without a Host header or with
// a bare IP; following the redirect resolves it cleanly.
function fetchUrl(url, extraHeaders = {}, _redirects = 0) {
  return new Promise((resolve, reject) => {
    if (_redirects > 5) return reject(new Error('Too many redirects'));
    const parsed = new URL(url);
    const opts = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      headers: {
        // Realistic desktop Chrome UA — mobile UA sometimes triggers Cloudflare challenges
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,en-IN;q=0.8',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        ...extraHeaders,
      },
      timeout: 20000,
    };
    const req = https.get(opts, (res) => {
      // Follow 301/302/303/307/308 redirects
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : `https://${parsed.hostname}${res.headers.location}`;
        // Drain response before following
        res.resume();
        return resolve(fetchUrl(nextUrl, extraHeaders, _redirects + 1));
      }
      // Handle gzip/br compressed responses
      let stream = res;
      const encoding = res.headers['content-encoding'];
      if (encoding === 'gzip' || encoding === 'deflate') {
        const zlib = require('zlib');
        stream = res.pipe(zlib.createGunzip());
      } else if (encoding === 'br') {
        const zlib = require('zlib');
        stream = res.pipe(zlib.createBrotliDecompress());
      }
      let body = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => { body += chunk; });
      stream.on('end', () => resolve({ status: res.statusCode, body }));
      stream.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
  });
}

// ── Tracking windows (measured from each model's launch date) ─────────────────
// Sentiment: comments up to launch + SENTIMENT_WINDOW_MONTHS count in aggregate scores.
// Price    : price tracking continues until launch + PRICE_WINDOW_MONTHS.
// Change the numbers HERE only; existing models keep their stored dates, so also run
// sql/update_tracking_windows.sql once if you change them for models already in the DB.
const SENTIMENT_WINDOW_MONTHS = 18;
const PRICE_WINDOW_MONTHS     = 24;

// Known brands we track (lowercase)
const TRACKED_BRANDS = [
  'lava', 'samsung', 'realme', 'redmi', 'xiaomi', 'poco', 'iqoo', 'vivo',
  'oneplus', 'motorola', 'nokia', 'tecno', 'itel', 'infinix', 'oppo', 'hmd',
  'ai+', 'nothing', 'micromax',
];

// Extract brand from model name
function detectBrand(name) {
  const lower = name.toLowerCase();
  for (const b of TRACKED_BRANDS) {
    if (lower.startsWith(b + ' ') || lower.startsWith(b)) return b;
  }
  return null;
}


// ─── BEEBOM (India launch source) ────────────────────────────────────────────
// Beebom Gadgets lists phones launched in INDIA, newest first, with INR prices.
//   List page : https://gadgets.beebom.com/latest-mobile-phones?page=N
//   Detail    : https://gadgets.beebom.com/mobile/<slug>
// The list page embeds its data in an Astro "island" (<astro-island props="...">)
// as HTML-escaped JSON using Astro's tuple encoding: [0, value] = plain value,
// [1, array] = array. We decode that, so no browser/JS is needed.
const BEEBOM_BASE = 'https://gadgets.beebom.com';
const SCAN_PAGES  = 3;        // list pages scanned per run (newest ~20 phones each)
const MIN_PRICE   = 5000;     // India price band we track (INR)
const MAX_PRICE   = 50000;

// Decode HTML entities found inside the astro-island props attribute
function decodeEntities(s) {
  return String(s)
    .replace(/&quot;/g, '"').replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// Recursively unwrap Astro tuples: [0,v] -> v ; [1,[...]] -> [...] ; {k:[0,v]} -> {k:v}
function unwrapAstro(node) {
  if (Array.isArray(node)) {
    if (node.length === 2 && node[0] === 0) return unwrapAstro(node[1]);
    if (node.length === 2 && node[0] === 1 && Array.isArray(node[1])) return node[1].map(unwrapAstro);
    return node.map(unwrapAstro);
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const k of Object.keys(node)) out[k] = unwrapAstro(node[k]);
    return out;
  }
  return node;
}

// "₹1,34,999" -> 134999 (Indian digit grouping handled by stripping non-digits)
function parseInr(s) {
  if (s == null) return null;
  const n = parseInt(String(s).replace(/[^\d]/g, ''), 10);
  return isNaN(n) ? null : n;
}

// Parse the phone list out of one Beebom list page HTML. Returns [] on failure.
function parseBeebomList(html, log) {
  const phones = [];
  // Find the island carrying initialMobiles
  const islands = html.match(/<astro-island[^>]*>/g) || [];
  const tag = islands.find(t => t.includes('initialMobiles'));
  if (tag) {
    try {
      const pm = tag.match(/\sprops="([^"]*)"/);
      const props = unwrapAstro(JSON.parse(decodeEntities(pm[1])));
      const items = Array.isArray(props.initialMobiles) ? props.initialMobiles : [];
      for (const it of items) {
        if (!it || !it.name || !it.slug) continue;
        const specs = Array.isArray(it.keySpecs) ? it.keySpecs : [];
        const specText = t => {
          const s = specs.find(x => x && String(x.title).toLowerCase() === t);
          return s && Array.isArray(s.values) ? s.values.join(' ') : '';
        };
        const all = specs.map(s => (s && Array.isArray(s.values) ? s.values.join(' ') : '')).join(' | ');
        const bat = all.match(/(\d{4,5})\s*mAh/i);
        phones.push({
          name:  String(it.name).trim(),
          slug:  it.slug,
          url:   `${BEEBOM_BASE}/mobile/${it.slug}`,
          thumb: (it.titleImage && it.titleImage.url) || null,
          price: parseInr(it.price),
          tag:   it.tag || null,
          processor: specText('processor').slice(0, 80) || null,
          battery_mah: bat ? parseInt(bat[1], 10) : null,
          source: 'beebom',
        });
      }
    } catch (e) {
      log.push('Beebom island parse failed: ' + e.message);
    }
  }

  // Fallback: JSON-LD ItemList (names + urls only)
  if (!phones.length) {
    const blocks = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)];
    for (const b of blocks) {
      try {
        const j = JSON.parse(b[1]);
        const list = j.itemListElement || (j['@graph'] || []).flatMap(g => g.itemListElement || []);
        for (const li of list || []) {
          const item = li.item || li;
          const url = item.url || li.url;
          const m = url && url.match(/\/mobile\/([^/?#]+)/);
          if (m && item.name) {
            phones.push({ name: String(item.name).trim(), slug: m[1], url: `${BEEBOM_BASE}/mobile/${m[1]}`,
              thumb: Array.isArray(item.image) ? item.image[0] : (item.image || null), price: null, source: 'beebom' });
          }
        }
      } catch (_) { /* ignore non-list ld+json */ }
    }
    if (phones.length) log.push('Beebom: used JSON-LD fallback (island not parsed)');
  }
  return phones;
}

// Scan the first SCAN_PAGES list pages. Returns array of phone objects.
async function scrapeBeebomIndia(log) {
  const all = [];
  const seen = new Set();
  for (let page = 1; page <= SCAN_PAGES; page++) {
    const url = `${BEEBOM_BASE}/latest-mobile-phones${page > 1 ? '?page=' + page : ''}`;
    try {
      const { status, body } = await fetchUrl(url);
      if (status !== 200) { log.push(`Beebom page ${page}: HTTP ${status}`); continue; }
      const phones = parseBeebomList(body, log);
      log.push(`Beebom page ${page}: ${phones.length} phones`);
      for (const p of phones) if (!seen.has(p.slug)) { seen.add(p.slug); all.push(p); }
    } catch (e) {
      log.push(`Beebom page ${page} failed: ${e.message}`);
    }
  }
  return all;
}

// Normalise a name for duplicate checks: lowercase, only letters/digits
const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9+]/g, '');

// Spec/date enrichment from a Beebom detail page.
async function fetchPhoneSpecsBeebom(phone, log) {
  try {
    const { status, body } = await fetchUrl(phone.url);
    if (status !== 200 || body.length < 5000) return phone;

    // JSON-LD blocks
    let product = null; const faqText = [];
    for (const m of body.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
      try {
        const j = JSON.parse(m[1]);
        const nodes = Array.isArray(j) ? j : (j['@graph'] || [j]);
        for (const n of nodes) {
          if (n['@type'] === 'Product' && !product) product = n;
          if (n['@type'] === 'FAQPage') {
            for (const q of n.mainEntity || []) faqText.push(q.name || '', (q.acceptedAnswer && q.acceptedAnswer.text) || '');
          }
        }
      } catch (_) { /* skip */ }
    }

    // <meta name="description"> / og:description hold Beebom's one-line summary
    // ("... price and availability date have yet to be announced"); tag-stripping drops them.
    const metaDesc = [...body.matchAll(/<meta[^>]+(?:name|property)=["'](?:description|og:description|twitter:description)["'][^>]*>/gi)]
      .map(m => (m[0].match(/content=["']([^"']*)["']/i) || [])[1] || '').map(decodeEntities).join(' ');

    const props = {};
    if (product) {
      for (const ap of product.additionalProperty || []) if (ap && ap.name) props[String(ap.name).toLowerCase()] = String(ap.value);
      if (product.offers && product.offers.price) {
        const pr = parseInr(product.offers.price);
        if (pr) phone.price = pr;
      }
    }
    if (props['processor']) phone.processor = props['processor'].slice(0, 80);
    const bat = (props['battery'] || '').match(/(\d{4,5})\s*mAh/i);
    if (bat) phone.battery_mah = parseInt(bat[1], 10);
    if (props['os']) phone.os = props['os'].slice(0, 40);
    // "RAM/Storage" only gave RAM on the sample page (e.g. "4GB")
    const ramKey = Object.keys(props).find(k => k.includes('ram'));
    if (ramKey) {
      const rams = [...new Set((props[ramKey].match(/\d+\s*GB/gi) || []).map(r => r.replace(/\s+/g, '') + ' RAM'))];
      if (rams.length) phone.ram_variants = rams.join(', ');
    }

    // Restricted text used for 5G + USP detection. We deliberately do NOT use the
    // full page body: nav menus there mention "gaming", "5G", etc. -> false positives.
    const desc = (product && product.description) || '';
    const propText = Object.values(props).join(' ');
    const restricted = [desc, metaDesc, propText, faqText.join(' ')].join(' \n ');

    // Visible page text (tags stripped) -- the detail page has labelled fields:
    //   "Launched on: 07 Sep 2026", "Launch Price: ₹28,999", and a Network section
    //   listing "5G, GSM, LTE ...". These are far more reliable than prose.
    const text = body.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
                     .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

    // Launch date: labelled field first, prose second ("launched on 9 December, 2026")
    const MONTHS = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
    const toIso = (d, mon, y) => {
      const mi = MONTHS[String(mon).slice(0, 3).toLowerCase()];
      if (mi === undefined) return null;
      return new Date(Date.UTC(+y, mi, +d)).toISOString().slice(0, 10);
    };
    let dm = text.match(/Launched on\s*:?\s*(\d{1,2})\s+([A-Za-z]{3,9}),?\s+(\d{4})/i);
    if (!dm) dm = (restricted + ' ' + text).match(/launched\s+(?:in\s+India\s+)?on\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(\d{4})/i);
    if (dm) { const iso = toIso(dm[1], dm[2], dm[3]); if (iso) phone.announced = iso; }

    // Launch price (labelled) -- better than the list price, which is the CURRENT price
    const lp = text.match(/Launch Price\s*:?\s*₹\s*([\d,]+)/i);
    if (lp) { phone.launch_price = parseInr(lp[1]); }

    // ── Price cross-check ────────────────────────────────────────────────────
    // Beebom pages carry a price HISTORY (expected price, launch price, later drops,
    // offers). Counting every rupee amount flagged ~half of all phones for nothing.
    // So we only trust amounts that sit in a "launched/introduced/debuted at ₹X" sentence
    // and ignore sentences about expectations, leaks, drops, offers or sales.
    const launchMentions = new Set();
    const sentences = (restricted + ' . ' + text).split(/(?<=[.!?])\s+/);
    for (const sent of sentences) {
      if (sent.length > 400) continue;                                  // skip menu/blob text
      if (!/launch(?:ed|es)?|introduc(?:ed|es)|debut(?:ed|s)?|unveil(?:ed|s)?|official(?:ly)? (?:arrives?|priced)/i.test(sent)) continue;
      if (/expect|tipped|leak|rumou?r|drop|cut|hike|increase|reduc|now|sale|offer|effective|discount|bank|coupon|emi|since/i.test(sent)) continue;
      for (const m of sent.matchAll(/₹\s*([\d,]{4,8})/g)) {
        const v = parseInr(m[1]);
        if (v && v >= 3000 && v <= 300000) launchMentions.add(v);
      }
    }
    if (phone.launch_price) {
      const others = [...launchMentions].filter(v => v !== phone.launch_price);
      if (others.length && !launchMentions.has(phone.launch_price)) {
        phone.price_flag = `Beebom "Launch Price" ₹${phone.launch_price.toLocaleString('en-IN')} hai, par page launch ke baare mein ₹${others.slice(0,3).map(v => v.toLocaleString('en-IN')).join(' / ₹')} likhta hai`;
      }
    } else {
      phone.price_flag = 'Launch Price field nahi mila — list ki current price use hui';
    }

    // ── Unconfirmed-launch check ─────────────────────────────────────────────
    // Beebom keeps a page (and shows a "Launch Price") even for phones whose price /
    // date are only leaked or not announced yet. Look at the summary text near the
    // top of the page + description/FAQ (NOT the whole body: menus add noise).
    const topText = restricted + ' ' + text.slice(0, 2500);
    const unconfirmed = topText.match(/(?:price|pricing|availability|sale date|launch date)[^.]{0,80}(?:yet to be (?:announced|confirmed|revealed)|not (?:yet )?(?:been )?(?:announced|revealed|confirmed))|coming soon|teased to launch|not released in india|market status\s*:?\s*upcoming|(?:is an? )?upcoming (?:smartphone|phone)|based on (?:credible )?leaks/i);
    if (unconfirmed) {
      const msg = `Launch price/date official nahi lagti ("${unconfirmed[0].trim().slice(0, 60)}") — leak ya listing ho sakti hai`;
      phone.price_flag = phone.price_flag ? msg + ' | ' + phone.price_flag : msg;
    }

    // 5G: Network section is authoritative; name/slug are fallbacks. null = unknown.
    const net = text.match(/Network[^|]{0,200}?(5G,\s*GSM|5G bands?|\b5G\b[^.]{0,40}(?:LTE|GSM))/i);
    if (/-4g$/.test(phone.slug || '')) phone.is5G = false;
    else if (/5g/i.test(phone.name) || net) phone.is5G = true;
    else if (/\b4G\b/.test(text.slice(0, 4000)) && !/5G/.test(text.slice(0, 4000))) phone.is5G = false;
    else phone.is5G = undefined; // unknown -> admin decides, do not guess 4G

    phone.suggested_usps = detectNotableUSPs(restricted, phone.name);
    return phone;
  } catch (e) {
    log.push(`Beebom spec fetch failed for ${phone.name}: ${e.message}`);
    return phone;
  }
}

// Scrape GSMArena India launches page — returns array of { name, url, thumb, announced }
async function scrapeGSMArenaIndia(log) {
  // GSMArena search.php3 returns a Phone Finder FORM (not results) for GET requests —
  // results load via JavaScript/POST. Instead, use brand listing pages which return
  // static HTML with <div class="makers"><ul><li>... phone list directly.
  //
  // Strategy: fetch each tracked brand's GSMArena listing page, parse phones from there.
  // Brand page URL format: https://www.gsmarena.com/samsung-phones-9.php
  // These pages have static HTML phone lists — no JS needed.
  const BRAND_SLUGS = [
    { brand: 'samsung',   slug: 'samsung-phones-9'    },
    { brand: 'realme',    slug: 'realme-phones-80'     },
    { brand: 'xiaomi',    slug: 'xiaomi-phones-80'     },
    { brand: 'redmi',     slug: 'xiaomi-phones-80'     }, // Redmi is under Xiaomi on GSMArena
    { brand: 'poco',      slug: 'poco-phones-121'      },
    { brand: 'vivo',      slug: 'vivo-phones-98'       },
    { brand: 'iqoo',      slug: 'vivo-phones-98'       }, // iQOO under Vivo
    { brand: 'oneplus',   slug: 'oneplus-phones-95'    },
    { brand: 'motorola',  slug: 'motorola-phones-4'    },
    { brand: 'nokia',     slug: 'nokia-phones-1'       },
    { brand: 'tecno',     slug: 'tecno-phones-120'     },
    { brand: 'infinix',   slug: 'infinix-phones-119'   },
    { brand: 'oppo',      slug: 'oppo-phones-82'       },
    { brand: 'nothing',   slug: 'nothing-phones-124'   },
    { brand: 'lava',      slug: 'lava-phones-131'      },
  ];

  // Only fetch first 6 brands per run to stay within 60s Vercel timeout
  // Weekly cron rotates through all brands over time
  const toFetch = BRAND_SLUGS.slice(0, 6);
  const urls = toFetch.map(b => ({
    url: `https://www.gsmarena.com/${b.slug}.php`,
    brand: b.brand,
  }));

  const found = new Map(); // url → phone obj (deduplicate)

  for (const { url: pageUrl, brand: pageBrand } of urls) { // Fetch each brand page
    try {
      const { status, body } = await fetchUrl(pageUrl);
      log.push(`GSMArena fetch: HTTP ${status} (${body.length} bytes)`);
      if (status !== 200 || body.length < 1000) continue;

      // ── Parse GSMArena search results ───────────────────────────────────────
      // Actual HTML structure (confirmed from GSMArena source):
      //   <div class="makers">
      //     <ul>
      //       <li>
      //         <a href="samsung-galaxy-s25-12755.php">
      //           <img src="https://cdn2.gsmarena.com/vv/bigpic/samsung-galaxy-s25.jpg" .../>
      //           <strong><span>Samsung Galaxy S25</span></strong>
      //         </a>
      //       </li>
      //       ...
      //     </ul>
      //   </div>
      //
      // Strategy: find all <a href="...NNN.php"> links inside the makers section,
      // then grab the nearest <span> text. Using two separate simple regexes is
      // much more reliable than one complex multi-line pattern.

      // Step 1: Find the makers section
      const makersStart = body.indexOf('<div class="makers"');
      const makersEnd   = body.indexOf('</div>', makersStart > -1 ? makersStart : 0);
      const section     = makersStart > -1
        ? body.substring(makersStart, makersEnd > makersStart ? makersEnd + 100000 : body.length)
        : body; // fall back to full body

      // Step 2: Extract all anchor+span pairs — simple, non-greedy
      // Pattern: href="slug-DIGITS.php" ... <span>Name</span>
      // Each <li> block is typically < 400 chars so .{0,400} is safe
      const anchorRe = /href="([a-z0-9_][a-z0-9_-]+-\d+\.php)"[^>]*>((?:.|\n){0,500}?)<\/a>/g;
      let m;
      while ((m = anchorRe.exec(section)) !== null) {
        const path    = m[1];
        const inner   = m[2];

        // Skip nav/filter/pagination links (no span with phone name)
        const spanM   = /<span[^>]*>([^<]{3,80})<\/span>/.exec(inner);
        if (!spanM) continue;
        const rawName = spanM[1].replace(/&amp;/g, '&').trim();

        // Skip obviously non-phone spans (numbers only, very short, review counts etc.)
        if (!rawName || rawName.length < 4 || /^\d+$/.test(rawName)) continue;

        // Extract thumbnail if present
        const imgM    = /src="(https?:\/\/[^"]+)"/.exec(inner);
        const thumb   = imgM ? imgM[1] : null;

        const fullUrl = 'https://www.gsmarena.com/' + path;
        if (!found.has(fullUrl)) {
          found.set(fullUrl, { name: rawName, url: fullUrl, thumb, announced: null });
        }
      }

      log.push(`Parsed ${found.size} phones so far (after ${pageBrand} page)`);
    } catch (e) {
      log.push(`GSMArena fetch error (${pageBrand}): ${e.message}`);
    }
  }
  log.push(`Total parsed: ${found.size} phones from GSMArena brand pages`);

  return Array.from(found.values());
}

// Auto-detect notable / unusual USPs from raw GSMArena HTML
// Returns array of human-readable labels (empty if nothing notable found)
function detectNotableUSPs(body, phoneName = '') {
  const text = body.toLowerCase();
  const usps = [];

  // Helper: check if any pattern matches
  const has = (...patterns) => patterns.some(p =>
    typeof p === 'string' ? text.includes(p) : p.test(text)
  );

  // ── Display / Form Factor ────────────────────────────────────────────────
  if (has('dual screen', 'dual display', 'second screen', 'cover screen', 'outer display'))
    usps.push('Dual Screen');
  if (has('curved display', 'curved screen', 'curved edge', '3d curved'))
    usps.push('Curved Display');
  if (has('foldable', 'flip phone', 'clamshell', 'book-style'))
    usps.push('Foldable');
  if (has('rollable', 'extendable screen', 'expandable display'))
    usps.push('Rollable Display');
  if (has('under-display camera', 'under display camera', 'under-screen camera', 'udc'))
    usps.push('Under-Display Camera');
  if (has('under-display fingerprint', 'under-screen fingerprint', 'in-display fingerprint', 'in display fingerprint'))
    usps.push('Under-Display Fingerprint');
  if (has('aod', 'always-on display', 'always on display'))
    usps.push('Always-On Display');

  // ── Glass / Build ────────────────────────────────────────────────────────
  if (has('gorilla glass victus 2', 'victus2', 'victus 2'))
    usps.push('Gorilla Glass Victus 2');
  else if (has('gorilla glass victus+', 'victus+'))
    usps.push('Gorilla Glass Victus+');
  else if (has('gorilla glass victus'))
    usps.push('Gorilla Glass Victus');
  else if (has('gorilla glass 7i', 'gorilla 7i'))
    usps.push('Gorilla Glass 7i');
  else if (has('gorilla glass 7'))
    usps.push('Gorilla Glass 7');
  else if (has('gorilla glass 5'))
    usps.push('Gorilla Glass 5');
  if (has('titanium frame', 'titanium build', 'titanium alloy'))
    usps.push('Titanium Frame');
  if (has('ceramic back', 'ceramic body', 'ceramic build'))
    usps.push('Ceramic Build');
  if (has('vegan leather', 'eco leather'))
    usps.push('Vegan Leather Back');
  if (has('matte glass', 'frosted glass'))
    usps.push('Frosted Glass');

  // ── Water / Dust Resistance ──────────────────────────────────────────────
  if (has('ip68'))
    usps.push('IP68 Water Resistant');
  else if (has('ip67'))
    usps.push('IP67 Water Resistant');
  else if (has('ip65'))
    usps.push('IP65 Splash Resistant');
  else if (has(/ip5[0-9]/))
    usps.push('Water Resistant');
  if (has('mil-std-810', 'mil spec', 'military grade'))
    usps.push('MIL-STD-810 Rugged');

  // ── Camera ───────────────────────────────────────────────────────────────
  if (has('periscope', 'periscope telephoto', 'periscope zoom'))
    usps.push('Periscope Telephoto Camera');
  if (has('200mp', '200 mp', '200-megapixel'))
    usps.push('200MP Camera');
  if (has('1-inch sensor', '1 inch sensor', 'one-inch sensor', '1" sensor'))
    usps.push('1-Inch Camera Sensor');
  if (has('optical zoom 10x', '10x optical', '10x zoom'))
    usps.push('10x Optical Zoom');
  if (has('variable aperture'))
    usps.push('Variable Aperture');
  if (has('night mode', 'astrophotography'))
    usps.push('Advanced Night Mode');

  // ── Connectivity ─────────────────────────────────────────────────────────
  if (has('satellite connectivity', 'satellite communication', 'satellite sos', 'emergency sos via satellite'))
    usps.push('Satellite Connectivity');
  if (has('wi-fi 7', 'wifi 7', '802.11be'))
    usps.push('Wi-Fi 7');
  if (has('wi-fi 6e', 'wifi 6e', '6ghz wi-fi'))
    usps.push('Wi-Fi 6E');
  if (has('uwb', 'ultra-wideband', 'ultra wideband'))
    usps.push('UWB');

  // ── Stylus / Input ───────────────────────────────────────────────────────
  if (has('stylus', 's pen', 'moto pen', 'smart pen') && !has('bluetooth stylus (optional)'))
    usps.push('Stylus Support');

  // ── Charging / Battery ───────────────────────────────────────────────────
  if (has('reverse wireless charging', 'wireless power share', 'powershare'))
    usps.push('Reverse Wireless Charging');
  if (has('wireless charging') && !has('no wireless charging'))
    usps.push('Wireless Charging');
  if (has('200w charging', '200w fast charge'))
    usps.push('200W Ultra-Fast Charging');
  else if (has('120w charging', '120w fast charge'))
    usps.push('120W Super-Fast Charging');
  else if (has('100w charging', '100w fast charge'))
    usps.push('100W Fast Charging');
  if (has('silicon-carbon battery', 'si-c battery', 'silicon carbon'))
    usps.push('Silicon-Carbon Battery');

  // ── Cooling / Performance ────────────────────────────────────────────────
  if (has('vapor chamber', 'vapour chamber', 'vapor cooling'))
    usps.push('Vapor Chamber Cooling');

  // ── Other Notable ────────────────────────────────────────────────────────
  if (has('in-box earphones', 'bundled earphones', 'earphones in-box'))
    usps.push('Earphones In-Box');
  if (has('dual sim', 'dual-sim') && has('esim', 'e-sim'))
    usps.push('Dual SIM + eSIM');
  else if (has('esim', 'e-sim'))
    usps.push('eSIM Support');
  if (has('desktop mode', 'dex mode', 'pc mode', 'desktop experience'))
    usps.push('Desktop Mode');
  if (has('gaming mode', 'gaming triggers', 'shoulder triggers', 'gaming shoulder'))
    usps.push('Gaming Triggers');
  if (has('ir blaster', 'infrared blaster'))
    usps.push('IR Blaster');

  // Also flag phone name hints (e.g. "Rugged" / "Flip" in the name)
  const nameL = phoneName.toLowerCase();
  if (/\brugged\b/.test(nameL) && !usps.some(u => u.includes('Rugged')))
    usps.push('Rugged Build');
  if (/\bflip\b/.test(nameL) && !usps.some(u => u.includes('Foldable')))
    usps.push('Foldable');

  // De-duplicate
  return [...new Set(usps)];
}

// Quick spec extract from GSMArena phone page
async function fetchPhoneSpecs(phone, log) {
  // Beebom URLs use the new parser; anything else falls back to the GSMArena parser below.
  if (phone.url && phone.url.includes('beebom.com')) {
    if (!phone.slug) { const m = phone.url.match(/\/mobile\/([^/?#]+)/); if (m) phone.slug = m[1]; }
    return fetchPhoneSpecsBeebom(phone, log);
  }
  try {
    const { status, body } = await fetchUrl(phone.url);
    if (status !== 200 || body.length < 5000) return phone;

    // Launch date
    const dateM = body.match(/Announced\s*<\/td>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/);
    if (dateM) phone.announced = dateM[1].replace(/<[^>]+>/g, '').trim().split('.')[0].trim();

    // Launch price (India)
    const priceM = body.match(/(?:India|₹|INR)[^₹\d]*₹\s*([\d,]+)/i)
      || body.match(/(?:price|starting at)[^₹\d]*₹\s*([\d,]+)/i);
    if (priceM) phone.price = parseInt(priceM[1].replace(/,/g, ''));

    // Check if 5G
    phone.is5G = /\b5G\b/.test(body) || phone.name.includes('5G');

    // Processor
    const cpuM = body.match(/Chipset\s*<\/td>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/);
    if (cpuM) phone.processor = cpuM[1].replace(/<[^>]+>/g, '').trim().slice(0, 80);

    // RAM
    const ramM = body.match(/Internal\s*<\/td>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/);
    if (ramM) {
      const ramText = ramM[1].replace(/<[^>]+>/g, '');
      const rams = [...new Set((ramText.match(/\d+\s*GB\s*RAM/gi) || []).map(r => r.replace(/\s+/g, '')))];
      if (rams.length) phone.ram_variants = rams.join(', ');
    }

    // Battery
    const batM = body.match(/Battery\s*<\/td>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/);
    if (batM) {
      const batText = batM[1].replace(/<[^>]+>/g, '');
      const batNum = batText.match(/(\d{4,5})\s*mAh/i);
      if (batNum) phone.battery_mah = parseInt(batNum[1]);
    }

    // OS
    const osM = body.match(/OS\s*<\/td>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/);
    if (osM) phone.os = osM[1].replace(/<[^>]+>/g, '').trim().slice(0, 40);

    // Auto-detect notable USPs from page content
    phone.suggested_usps = detectNotableUSPs(body, phone.name);

    return phone;
  } catch (e) {
    log.push(`Spec fetch failed for ${phone.name}: ${e.message}`);
    return phone;
  }
}

function deriveSegment(price) {
  if (!price) return null;
  if (price < 10000) return 'budget';
  if (price < 15000) return 'entry_mid';
  if (price < 20000) return 'mid';
  if (price < 25000) return 'upper_mid';
  if (price < 35000) return 'premium_mid';
  return 'premium';
}

// ─── Main scan logic ─────────────────────────────────────────────────────────

async function runScan(supabase, log, options = {}) {
  // Detail pages are fetched in PARALLEL batches (see below), so ~30 fit well inside 60s.
  const { maxNewSpecs = 30 } = options;

  // 1. Get existing model names from DB (to diff)
  const { data: existing, error: exErr } = await supabase.from('models').select('model');
  if (exErr) throw new Error('DB read failed: ' + exErr.message);
  const existingNames = new Set((existing || []).map(m => m.model.toLowerCase().trim()));

  // 2. Get already-pending names (don't re-add)
  const { data: pending } = await supabase.from('pending_models').select('model_name, status');
  const pendingNames = new Set((pending || [])
    .filter(p => p.status === 'pending')
    .map(p => p.model_name.toLowerCase().trim()));

  log.push(`Existing models: ${existingNames.size}, Pending: ${pendingNames.size}`);

  // 3. Scrape Beebom (India launches, newest first)
  const scraped = await scrapeBeebomIndia(log);
  log.push(`Scraped: ${scraped.length} phones total`);

  // Normalised name sets for duplicate checks
  const existNorm = new Set([...existingNames].map(normName));
  const pendNorm  = new Set([...pendingNames].map(normName));
  const stripG    = s => s.replace(/5g$/, '');   // "p4r5g" -> "p4r"
  const existLoose = new Set([...existNorm].map(stripG));
  const pendLoose  = new Set([...pendNorm].map(stripG));

  // 4. Filter: tracked brand, price band (if known), not already in DB / pending
  const candidates = scraped.filter(p => {
    if (!detectBrand(p.name)) return false;
    if (p.price && (p.price < MIN_PRICE || p.price > MAX_PRICE)) return false;
    const n = normName(p.name);
    if (existNorm.has(n) || pendNorm.has(n)) return false;
    // Loose match ignores a trailing "5G" -- but never for explicit 4G siblings,
    // so "Lava Bold N4 Pro" (4G) is not hidden by "Lava Bold N4 Pro 5G" in DB.
    if (!/-4g$/.test(p.slug || '')) {
      const l = stripG(n);
      if (existLoose.has(l) || pendLoose.has(l)) return false;
    }
    return true;
  });

  log.push(`New candidates (tracked brands, in price band, not in DB): ${candidates.length}`);

  // 5. Fetch specs for top N candidates
  const toEnrich = candidates.slice(0, maxNewSpecs);
  const enriched = [];
  const leftover = [];                   // phones skipped by the time guard
  const BATCH = 6;                       // 6 detail pages at a time
  const t0 = Date.now();
  for (let i = 0; i < toEnrich.length; i += BATCH) {
    // Safety: stop enriching if we are close to the 60s serverless limit;
    // leftovers are still queued below (approve-time prefetch fills the rest).
    if (Date.now() - t0 > 35000) { log.push('Time guard: remaining phones queued without detail fetch'); 
      leftover.push(...toEnrich.slice(i)); break; }
    const batch = toEnrich.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(c => fetchPhoneSpecs(c, log)));
    for (const ep of results) {
      // Filter: price band, using Launch Price when we have it
      const pr = ep.launch_price || ep.price;
      if (pr && (pr < MIN_PRICE || pr > MAX_PRICE)) { log.push(`Skipped ${ep.name}: price ₹${pr} out of range`); continue; }
      enriched.push(ep);
    }
  }

  // 6. Insert into pending_models
  const inserted = [];
  const today = new Date().toISOString().slice(0, 10);

  for (const p of enriched) {
    const brand = detectBrand(p.name) || 'unknown';
    const row = {
      model_name: p.name,
      brand,
      gsmarena_url: p.url,
      thumb_url: p.thumb || null,
      announced: p.announced || null,
      estimated_price: p.launch_price || p.price || null, // Beebom 'Launch Price' field if present
      price_segment: deriveSegment(p.launch_price || p.price),
      processor: p.processor || null,
      ram_variants: p.ram_variants || null,
      battery_mah: p.battery_mah || null,
      os: p.os || null,
      is_5g: (p.is5G === undefined && !p.name.includes('5G')) ? null : !!(p.is5G || p.name.includes('5G')), // null = unknown
      status: 'pending',
      scanned_at: today,
      notes: p.price_flag ? '⚠ price verify karo: ' + p.price_flag : null,
      suggested_usps: (p.suggested_usps && p.suggested_usps.length) ? p.suggested_usps : null,
    };

    const { error: insErr } = await supabase.from('pending_models').upsert(row, {
      onConflict: 'model_name',
      ignoreDuplicates: false,
    });

    if (insErr) {
      log.push(`Insert failed for ${p.name}: ${insErr.message}`);
    } else {
      log.push(`✓ Queued: ${p.name}${p.price ? ' ₹' + p.price.toLocaleString() : ''}`);
      inserted.push(p.name);
    }
  }

  // Also queue non-enriched candidates (without specs) if any remain
  const remaining = [...leftover, ...candidates.slice(maxNewSpecs)];
  for (const p of remaining) {
    const brand = detectBrand(p.name) || 'unknown';
    const { error: insErr } = await supabase.from('pending_models').upsert({
      model_name: p.name,
      brand,
      gsmarena_url: p.url,
      thumb_url: p.thumb || null,
      estimated_price: p.price || null,          // from Beebom list
      price_segment: deriveSegment(p.price),
      processor: p.processor || null,            // from Beebom list keySpecs
      battery_mah: p.battery_mah || null,
      is_5g: p.name.includes('5G'),
      status: 'pending',
      scanned_at: today,
    }, { onConflict: 'model_name', ignoreDuplicates: true });

    if (!insErr) inserted.push(p.name + ' (no specs)');
  }

  return {
    total_scraped: scraped.length,
    new_candidates: candidates.length,
    queued: inserted.length,
    names: inserted,
  };
}

// ─── Approve: add model from pending_models to actual models table ────────────

async function approveModel(supabase, pendingId, approvedUsps, overrides = {}) {
  // 1. Get pending model
  const { data, error } = await supabase.from('pending_models').select('*').eq('id', pendingId).single();
  if (error || !data) throw new Error('Pending model not found');

  let p = data;

  // 1b. If specs are missing (scan stored the phone without enrichment),
  //     fetch them now from GSMArena — one HTTP call at approve time is fine.
  // List data already fills processor/battery, so key off the launch date (only detail pages have it)
  const needsEnrich = !p.announced && p.gsmarena_url;
  if (needsEnrich) {
    try {
      const enriched = await fetchPhoneSpecs({
        name: p.model_name,
        url:  p.gsmarena_url,
        thumb: p.thumb_url,
      }, []);
      // Merge fetched data back — only fill missing fields
      p = {
        ...p,
        announced:       enriched.announced      || p.announced,
        estimated_price: enriched.launch_price || enriched.price || p.estimated_price,
        processor:       enriched.processor      || p.processor,
        ram_variants:    enriched.ram_variants   || p.ram_variants,
        battery_mah:     enriched.battery_mah    || p.battery_mah,
        os:              enriched.os             || p.os,
        is_5g:           enriched.is5G           ?? p.is_5g,
        // Merge suggested USPs — combine scan-detected + approve-time detected
        suggested_usps: [
          ...(p.suggested_usps || []),
          ...(enriched.suggested_usps || []),
        ].filter((v, i, a) => a.indexOf(v) === i), // deduplicate
      };
      // Also update the pending_models row with the enriched data for audit trail
      await supabase.from('pending_models').update({
        processor:       p.processor    || null,
        ram_variants:    p.ram_variants || null,
        battery_mah:     p.battery_mah  || null,
        os:              p.os           || null,
        announced:       p.announced    || null,
        estimated_price: p.estimated_price || null,
        suggested_usps:  p.suggested_usps?.length ? p.suggested_usps : null,
        ...(enriched.price_flag ? { notes: '⚠ price verify karo: ' + enriched.price_flag } : {}),
      }).eq('id', pendingId);
    } catch (fetchErr) {
      // Non-fatal — proceed with whatever data we have
    }
  }

  // 2. Get max model_id
  const { data: maxData } = await supabase.from('models').select('model_id').order('model_id', { ascending: false }).limit(1);
  const nextId = ((maxData?.[0]?.model_id) || 0) + 1;

  // 3. Derive launch date — admin override > announced field > today
  const launchDate = overrides.launch_date
    ? overrides.launch_date  // admin typed a date in modal
    : p.announced
      ? (() => {
          const d = new Date(p.announced);
          if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
          return new Date().toISOString().slice(0, 10);
        })()
      : new Date().toISOString().slice(0, 10);

  // Admin override > pending row price > 0
  const price = overrides.launch_price || p.estimated_price || 0;
  const currentPrice = overrides.current_price || price || null;
  const deriveSegment = (pr) => {
    if (pr < 10000) return 'budget';
    if (pr < 15000) return 'entry_mid';
    if (pr < 20000) return 'mid';
    if (pr < 25000) return 'upper_mid';
    if (pr < 35000) return 'premium_mid';
    return 'premium';
  };

  function addMonths(dateStr, months) {
    const d = new Date(dateStr);
    d.setMonth(d.getMonth() + months);
    return d.toISOString().slice(0, 10);
  }

  // 4. Insert into models
  const { error: modelErr } = await supabase.from('models').insert({
    model_id: nextId,
    model: p.model_name,
    brand: p.brand,
    launch_date: launchDate,
    launch_price_inr:  price        || null,
    current_price_inr: currentPrice || null,
    amazon_available: 'No',
    flipkart_available: 'No',
    price_segment: p.price_segment || (price ? deriveSegment(price) : null),
    sentiment_frozen_at: addMonths(launchDate, SENTIMENT_WINDOW_MONTHS),
    price_frozen_at: addMonths(launchDate, PRICE_WINDOW_MONTHS),
    rank_original: `#${nextId}`,
  });
  if (modelErr) throw new Error('Model insert failed: ' + modelErr.message);

  // 5. Insert specs if available
  // approvedUsps: passed by admin (their curated selection); fallback to suggested_usps from scan
  const finalUsps = Array.isArray(approvedUsps) && approvedUsps.length
    ? approvedUsps
    : (Array.isArray(p.suggested_usps) && p.suggested_usps.length ? p.suggested_usps : null);

  if (p.processor || p.battery_mah || p.ram_variants || p.os || finalUsps) {
    const parseArr = (v) => v ? String(v).split(',').map(s => s.trim()).filter(Boolean) : [];
    await supabase.from('specs').insert({
      model_id: nextId,
      processor: p.processor || null,
      ram_variants: parseArr(p.ram_variants),
      battery_mah: p.battery_mah || null,
      os: p.os || null,
      key_usps: finalUsps || null,
      source_confidence: 'scan',
    });
  }

  // 6. Mark pending as approved
  await supabase.from('pending_models').update({ status: 'approved', approved_at: new Date().toISOString().slice(0, 10) }).eq('id', pendingId);

  return { model_id: nextId, model: p.model_name };
}


// ─── VERIFIED SPECS: server-side sources (GSMArena now; Gadgets360 / 91mobiles / Beebom by link) ───────────
// Page -> plain text lines (table cells joined as "label : value"), so Claude can read a spec sheet cheaply.
function htmlToSpecText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(td|th)>\s*<(td|th)/gi, ' : <$2')
    .replace(/<\/(tr|p|div|li|h\d|table|section|dt|dd)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&deg;/g, '°')
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n').trim();
}

// Beebom detail page -> text for Claude. Visible text PLUS the JSON-LD "Product" properties and the meta description
// (htmlToSpecText throws script blocks away, and Beebom keeps part of its spec data there).
function beebomSpecText(html) {
  const extra = [];
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1]);
      for (const n of (Array.isArray(j) ? j : (j['@graph'] || [j]))) {
        if (n['@type'] === 'Product') {
          if (n.name) extra.push('Product: ' + n.name);
          for (const ap of n.additionalProperty || []) if (ap && ap.name) extra.push(String(ap.name) + ': ' + String(ap.value));
        }
      }
    } catch (_) { /* skip bad block */ }
  }
  const meta = [...html.matchAll(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*>/gi)].map(m => (m[0].match(/content=["']([^"']*)["']/i) || [])[1] || '').join(' ');
  return (extra.join('\n') + '\n' + meta + '\n' + htmlToSpecText(html)).slice(0, 24000);
}
const SPEC_SOURCES = { gsmarena: 'GSMArena', gadgets360: 'Gadgets360', '91mobiles': '91mobiles', beebom: 'Beebom' };

// GSMArena: find the phone's spec page from its name (quick search). Returns a URL or null.
async function discoverGsmarenaUrl(name, debug) {
  const r = await fetchUrl('https://www.gsmarena.com/results.php3?sQuickSearch=yes&sName=' + encodeURIComponent(name));
  if (debug) { debug.status = r.status; debug.bytes = (r.body || '').length; debug.head = (r.body || '').replace(/\s+/g, ' ').slice(0, 300); }
  if (r.status !== 200) throw new Error('GSMArena search returned HTTP ' + r.status);
  const items = [...r.body.matchAll(/<li><a href="([a-z0-9_]+-\d+\.php)">[\s\S]{0,500}?<strong><span>([\s\S]*?)<\/span><\/strong>/gi)]
    .map(m => ({ href: m[1], title: m[2].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() }));
  if (debug) debug.titles = items.slice(0, 8).map(i => i.title);
  if (!items.length) return null;
  // Normalise: lower-case, drop spaces/symbols. "5G" is dropped too because GSMArena titles often omit it
  // ("Redmi Note 13 Pro 5G" is listed as "Xiaomi Redmi Note 13 Pro").
  const norm = t => t.toLowerCase().replace(/\b5g\b/g, '').replace(/[^a-z0-9]+/g, '');
  const want = norm(name);
  // 1) exact name; 2) title that contains our name (brand prefix like "Xiaomi"), shortest first so "X8" does not pick "X8 Pro";
  // 3) our name contains the title (we have extra words) but only if the title is long enough to be specific
  const hit = items.find(i => norm(i.title) === want)
    || items.filter(i => norm(i.title).endsWith(want)).sort((a, b) => norm(a.title).length - norm(b.title).length)[0];   // endsWith = brand prefix only; never a longer variant ("X8" must not pick "X8 Pro")
  return hit ? 'https://www.gsmarena.com/' + hit.href : null;      // no loose "first result" guess: a wrong phone would poison the check
}

// ─── Main handler ────────────────────────────────────────────────────────────

module.exports = async (req, res) => {
  const action = req.query.action || (req.method === 'GET' ? 'status' : 'scan');
  const supabase = getSupabaseClient();

  // Status — viewer can see pending list
  if (action === 'status') {
    if (!requireViewer(req, res)) return;
    const { data, error } = await supabase
      .from('pending_models')
      .select('*')
      .order('scanned_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ pending: data || [] });
  }

  // All other actions require admin
  if (!requireAdmin(req, res)) return;

  // ── VERIFIED SPECS ──────────────────────────────────────────────────────────
  // POST ?action=spec-fetch    body { model_id, source:'gsmarena'|'gadgets360'|'91mobiles'|'beebom', url? }
  //      reads ONE spec page, Claude extracts the fields, saved in spec_sources. GSMArena link is found automatically.
  // POST ?action=spec-set-url  body { model_id, source, url }   saves a link for a model (used by Gadgets360 / 91mobiles / Beebom)
  // GET  ?action=spec-probe&q=Redmi A7 Pro   tries GSMArena search from the server and says if it is reachable
  if (action === 'spec-set-url') {
    const { model_id, source, url } = req.body || {};
    if (!model_id || !SPEC_SOURCES[source] || !/^https?:\/\//.test(url || '')) return res.status(400).json({ error: 'model_id, source and a full url are required' });
    const { data: m } = await supabase.from('models').select('spec_urls').eq('model_id', model_id).single();
    const spec_urls = Object.assign({}, (m && m.spec_urls) || {}, { [source]: url });
    const { error } = await supabase.from('models').update({ spec_urls }).eq('model_id', model_id);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true });
  }
  if (action === 'spec-probe') {
    const q = req.query.q || 'Redmi A7 Pro';
    try { const dbg = {}; const url = await discoverGsmarenaUrl(q, dbg); return res.status(200).json({ ok: true, query: q, gsmarena_url: url, debug: dbg }); }
    catch (e) { return res.status(200).json({ ok: false, query: q, error: e.message }); }
  }

  // POST ?action=spec-beebom-links   body { from: 1, to: 10 }
  // Beebom has no search we can use, so we read its list pages (newest phones first, ~20 per page) and save the detail-page
  // link of every model of ours that appears there (models.spec_urls.beebom). Run it for page ranges 1-10, 11-20, 21-30 ...
  // until "pages_empty" is true. Only exact name matches (or the shortest title that contains our name) are linked.
  if (action === 'spec-beebom-links') {
    const from = Math.max(1, parseInt((req.body || {}).from, 10) || 1), to = Math.min(from + 14, parseInt((req.body || {}).to, 10) || from + 9);
    const log = [], phones = []; let emptyPages = 0, scanned = 0;
    for (let page = from; page <= to; page++) {
      try {
        const { status, body } = await fetchUrl(`${BEEBOM_BASE}/latest-mobile-phones${page > 1 ? '?page=' + page : ''}`);
        scanned++;
        const list = status === 200 ? parseBeebomList(body, log) : [];
        if (!list.length) { emptyPages++; if (emptyPages >= 2) break; continue; }
        phones.push(...list);
      } catch (e) { log.push('page ' + page + ': ' + e.message); }
    }
    const { data: models } = await supabase.from('models').select('model_id, model, spec_urls');
    const norm = t => String(t || '').toLowerCase().replace(/\b5g\b/g, '').replace(/[^a-z0-9]+/g, '');
    // MATCH RULE: exact name, or a title that is "<brand word(s)> + our name" (title ENDS with our name, e.g. "Xiaomi Redmi Note 13 Pro").
    // NOT "contains": "Oppo F33" must never pick "Oppo F33 Pro", nor "Redmi A7" pick "Redmi A7 Pro 5G" (a wrong phone would poison the check).
    const reset = !!(req.body || {}).reset;          // reset:true = recompute every model and remove links that no longer match
    let linked = 0, removed = 0; const linkedNames = [];
    for (const m of models || []) {
      const had = m.spec_urls && m.spec_urls.beebom;
      if (had && !reset) continue;
      const want = norm(m.model);
      const hit = want.length >= 4 ? (phones.find(ph => norm(ph.name) === want) || phones.filter(ph => norm(ph.name).endsWith(want)).sort((a, b) => norm(a.name).length - norm(b.name).length)[0]) : null;
      if (!hit && !(reset && had)) continue;
      if (!hit && reset && had && phones.length) {   // wrong old link: drop it (only when this run actually read pages)
        const su = Object.assign({}, m.spec_urls); delete su.beebom;
        await supabase.from('models').update({ spec_urls: su }).eq('model_id', m.model_id); removed++; continue;
      }
      if (hit && hit.url === had) continue;
      const { error } = await supabase.from('models').update({ spec_urls: Object.assign({}, m.spec_urls || {}, { beebom: hit.url }) }).eq('model_id', m.model_id);
      if (!error) { linked++; linkedNames.push(m.model + ' -> ' + hit.name); }
    }
    return res.status(200).json({ ok: true, pages_scanned: scanned, phones_seen: phones.length, linked, removed_wrong: removed, linked_names: linkedNames, pages_empty: emptyPages >= 2, next_from: to + 1, log: log.slice(0, 5) });
  }
  if (action === 'spec-fetch') {
    const { model_id, source } = req.body || {};
    if (!model_id || !SPEC_SOURCES[source]) return res.status(400).json({ error: 'model_id and source (gsmarena|gadgets360|91mobiles|beebom) required' });
    try {
      const { data: m, error: me } = await supabase.from('models').select('model, spec_urls').eq('model_id', model_id).single();
      if (me || !m) throw new Error('model not found');
      if (!req.body.force) {                       // already read from this source? skip (specs do not change daily); force:true reads again
        const { data: have } = await supabase.from('spec_sources').select('model_id').eq('model_id', model_id).eq('source', SPEC_SOURCES[source]).maybeSingle();
        if (have) return res.status(200).json({ ok: true, skipped: true, reason: 'already have ' + SPEC_SOURCES[source] });
      }
      let url = (req.body.url) || (m.spec_urls && m.spec_urls[source]) || null;
      if (!url && source === 'gsmarena') {
        url = await discoverGsmarenaUrl(m.model);
        if (!url) return res.status(200).json({ ok: false, skipped: true, reason: 'GSMArena has no exact match for "' + m.model + '" (set the link with spec-set-url)' });
        await supabase.from('models').update({ spec_urls: Object.assign({}, m.spec_urls || {}, { gsmarena: url }) }).eq('model_id', model_id);
      }
      if (!url) return res.status(200).json({ ok: false, skipped: true, reason: 'no link saved for ' + source + ' (use spec-set-url)' });
      const r = await fetchUrl(url);
      if (r.status !== 200) throw new Error('page returned HTTP ' + r.status);
      let html = r.body;
      const sl = html.indexOf('id="specs-list"'); if (source === 'gsmarena' && sl > 0) html = html.slice(sl);   // only the spec tables
      const text = source === 'beebom' ? beebomSpecText(html) : htmlToSpecText(html);
      const fields = await specs.extractSpecs(text, { modelName: m.model, source: SPEC_SOURCES[source] });
      const { error } = await supabase.from('spec_sources').upsert(
        { model_id, source: SPEC_SOURCES[source], url, fields, fetched_at: new Date().toISOString() }, { onConflict: 'model_id,source' });
      if (error) throw new Error(error.message);
      return res.status(200).json({ ok: true, model: m.model, url, fields_found: Object.keys(fields).length });
    } catch (e) {
      return res.status(200).json({ ok: false, error: e.message });      // 200 so a bulk loop keeps going; the error is in the body
    }
  }

  // Debug action — returns raw HTML snippet to diagnose GSMArena parsing issues
  // GET /api/scan-models?action=debug  (admin only)
  if (action === 'debug') {
    try {
      const { status, body } = await fetchUrl(
        'https://www.gsmarena.com/search.php3?chk5G=selected&chkIndia=selected&sortBy=0&fYearMin=2026&sOSes=2'
      );
      // Return first 8000 chars — enough to see the phone list structure
      return res.status(200).json({
        http_status: status,
        body_length: body.length,
        // Key structural markers
        has_makers_div: body.includes('<div class="makers"'),
        has_makers_ul:  body.includes('<ul class="makers"'),
        first_php_link: (body.match(/href="([a-z0-9_-]+-\d+\.php)"/) || [])[1] || null,
        // Raw snippet: first 5000 chars (enough to see structure)
        html_start: body.substring(0, 2000),
        html_mid:   body.substring(body.length / 2 | 0, (body.length / 2 | 0) + 3000),
      });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Debug action for the India launch-list source (Beebom).
  // Reports where launch date + price live in the RAW html (list page and one phone page),
  // so the parser is written against real structure, not a guess.
  // GET /api/scan-models?action=debug-india  (admin only)
  // GET /api/scan-models?action=debug-phone&slug=samsung-galaxy-f08
  // Runs the Beebom detail parser on ONE phone and returns every field + flag, so we can
  // see why a flag did/did not fire without doing a full scan.
  if (action === 'debug-phone') {
    try {
      const slug = (req.query && req.query.slug) || '';
      if (!slug) return res.status(400).json({ error: 'slug required' });
      const phone = { name: slug, slug, url: `${BEEBOM_BASE}/mobile/${slug}` };
      const out = await fetchPhoneSpecsBeebom(phone, []);
      return res.status(200).json(out);
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (action === 'debug-india') {
    try {
      const BASE = 'https://gadgets.beebom.com';
      const { status, body } = await fetchUrl(BASE + '/latest-mobile-phones');

      // Where does the first phone's name appear besides the JSON-LD block?
      const firstName = 'Lava Bold N4 Pro';
      const idxs = []; let from = 0;
      while (idxs.length < 6) { const i = body.indexOf(firstName, from); if (i < 0) break; idxs.push(i); from = i + 1; }

      // Any key/label that smells like launch date or price (sample)
      const hints = (txt) => [...new Set([...txt.matchAll(/(?:launch[a-z_ ]{0,20}|release[a-z_ ]{0,15}|price[a-z_ ]{0,15})["':= >]{1,6}[^<>"{}]{0,40}/gi)].map(m => m[0]))].slice(0, 12);

      // One phone detail page: what structured data does it carry?
      const detail = await fetchUrl(BASE + '/mobile/lava-bold-n4-5g');
      const ld = [...detail.body.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1].slice(0, 1800));

      return res.status(200).json({
        list: {
          http_status: status,
          body_length: body.length,
          name_occurrences: idxs.length,
          // 700 chars around the 2nd/3rd place the first phone appears (the visible card)
          card_sample_1: idxs[1] != null ? body.substring(Math.max(0, idxs[1] - 300), idxs[1] + 900) : null,
          card_sample_2: idxs[2] != null ? body.substring(Math.max(0, idxs[2] - 300), idxs[2] + 900) : null,
          launch_price_hints: hints(body),
        },
        detail_page: {
          http_status: detail.status,
          body_length: detail.body.length,
          ld_json_blocks: ld,
          launch_price_hints: hints(detail.body),
        },
      });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (action === 'scan') {
    const log = [];
    try {
      const result = await runScan(supabase, log);
      return res.status(200).json({
        ok: true,
        message: result.queued > 0
          ? `Found ${result.new_candidates} new models, queued ${result.queued} for review`
          : `Scan complete — no new models found (${result.total_scraped} checked)`,
        ...result,
        log,
      });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message, log });
    }
  }

  // Prefetch action — fetch live specs for a pending model WITHOUT approving it.
  // Used by admin UI to show a confirmation modal with editable fields before final approve.
  // POST /api/scan-models?action=prefetch  body: { id }
  if (action === 'prefetch') {
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id required' });
    const { data, error } = await supabase.from('pending_models').select('*').eq('id', id).single();
    if (error || !data) return res.status(404).json({ error: 'Not found' });

    let p = { ...data };
    // If specs missing, fetch live from GSMArena now
    if (!p.announced && p.gsmarena_url) {  // gsmarena_url column now holds the Beebom URL
      try {
        const enriched = await fetchPhoneSpecs({ name: p.model_name, url: p.gsmarena_url, thumb: p.thumb_url }, []);
        p.announced       = enriched.announced      || p.announced;
        p.estimated_price = enriched.launch_price || enriched.price || p.estimated_price;
        p.processor       = enriched.processor      || p.processor;
        p.ram_variants    = enriched.ram_variants   || p.ram_variants;
        p.battery_mah     = enriched.battery_mah    || p.battery_mah;
        p.os              = enriched.os             || p.os;
        p.is_5g           = enriched.is5G           ?? p.is_5g;
        p.suggested_usps  = [...new Set([...(p.suggested_usps||[]), ...(enriched.suggested_usps||[])])];
        // Save enriched data back to pending row
        await supabase.from('pending_models').update({
          processor: p.processor || null, ram_variants: p.ram_variants || null,
          battery_mah: p.battery_mah || null, os: p.os || null,
          announced: p.announced || null, estimated_price: p.estimated_price || null,
          suggested_usps: p.suggested_usps?.length ? p.suggested_usps : null,
          ...(enriched.price_flag ? { notes: '⚠ price verify karo: ' + enriched.price_flag } : {}),
        }).eq('id', id);
      } catch (_) { /* non-fatal */ }
    }
    return res.status(200).json({ ok: true, model: p });
  }

  if (action === 'approve') {
    const { id, approved_usps, launch_date, launch_price, current_price } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id required' });
    try {
      // approved_usps: optional string[] of USPs admin confirmed/curated before approving
      // launch_date, launch_price, current_price: admin-overridden values from modal
      const result = await approveModel(supabase, id, approved_usps || null, {
        launch_date, launch_price, current_price,
      });
      return res.status(200).json({ ok: true, message: `✓ Added "${result.model}" as model #${result.model_id}`, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  if (action === 'bulk-approve') {
    const { ids } = req.body || {};
    if (!ids?.length) return res.status(400).json({ error: 'ids[] required' });
    const results = [];
    const errors = [];
    for (const id of ids) {
      try {
        const r = await approveModel(supabase, id);
        results.push(r);
      } catch (e) {
        errors.push(`#${id}: ${e.message}`);
      }
    }
    return res.status(200).json({
      ok: true,
      message: `Added ${results.length} model(s)${errors.length ? `, ${errors.length} failed` : ''}`,
      added: results,
      errors,
    });
  }

  if (action === 'reject') {
    const { id, reason } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id required' });
    const { error } = await supabase.from('pending_models')
      .update({ status: 'rejected', notes: reason || null })
      .eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true, message: 'Rejected' });
  }

  return res.status(400).json({ error: `Unknown action: ${action}` });
};
