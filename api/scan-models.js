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
  const { maxNewSpecs = 5 } = options; // limit spec-fetch calls to stay under 60s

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

  // 3. Scrape GSMArena
  const scraped = await scrapeGSMArenaIndia(log);
  log.push(`Scraped: ${scraped.length} phones total`);

  // 4. Filter to tracked brands, ₹5K–₹50K, 5G, not already in DB or pending
  const candidates = scraped.filter(p => {
    const brand = detectBrand(p.name);
    if (!brand) return false;
    const lname = p.name.toLowerCase().trim();
    if (existingNames.has(lname) || pendingNames.has(lname)) return false;
    return true;
  });

  log.push(`New candidates (tracked brands, not in DB): ${candidates.length}`);

  // 5. Fetch specs for top N candidates
  const toEnrich = candidates.slice(0, maxNewSpecs);
  const enriched = [];
  for (const c of toEnrich) {
    const enrichedPhone = await fetchPhoneSpecs(c, log);
    // Filter: price ₹5K–₹50K if we got a price
    if (enrichedPhone.price && (enrichedPhone.price < 5000 || enrichedPhone.price > 50000)) {
      log.push(`Skipped ${c.name}: price ₹${enrichedPhone.price} out of range`);
      continue;
    }
    enriched.push(enrichedPhone);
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
      estimated_price: p.price || null,
      price_segment: deriveSegment(p.price),
      processor: p.processor || null,
      ram_variants: p.ram_variants || null,
      battery_mah: p.battery_mah || null,
      os: p.os || null,
      is_5g: p.is5G || p.name.includes('5G'),
      status: 'pending',
      scanned_at: today,
      notes: null,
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
  const remaining = candidates.slice(maxNewSpecs);
  for (const p of remaining) {
    const brand = detectBrand(p.name) || 'unknown';
    const { error: insErr } = await supabase.from('pending_models').upsert({
      model_name: p.name,
      brand,
      gsmarena_url: p.url,
      thumb_url: p.thumb || null,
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
  const needsEnrich = !p.processor && !p.battery_mah && !p.announced && p.gsmarena_url;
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
        estimated_price: enriched.price          || p.estimated_price,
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
    sentiment_frozen_at: addMonths(launchDate, 6),
    price_frozen_at: addMonths(launchDate, 12),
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
    if (!p.processor && !p.battery_mah && !p.announced && p.gsmarena_url) {
      try {
        const enriched = await fetchPhoneSpecs({ name: p.model_name, url: p.gsmarena_url, thumb: p.thumb_url }, []);
        p.announced       = enriched.announced      || p.announced;
        p.estimated_price = enriched.price          || p.estimated_price;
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
