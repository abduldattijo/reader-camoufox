// usage: node reader.js <url> [label] [readers] [seconds]
//
// Upgraded simulated reader using Camoufox (anti-detect Firefox) + residential proxy
// (DataImpulse or Decodo).
//
// Features:
//   - Flexible traffic source selector (TRAFFIC=direct | google | linkedin | twitter | reddit | mix
//     or custom weights like TRAFFIC="direct:50,linkedin:30,google:20" or TRAFFIC="direct,linkedin")
//   - Flexible country selector (COUNTRY=auto for weighted readership mix, single country like COUNTRY=us,
//     or custom mix like COUNTRY="us:60,gb:25,de:15")
//   - Sticky residential IP per reader (unique session ID per reader so IP never flips mid-visit)
//   - Rolling concurrency pool (CONCURRENCY=3 by default) so running 10..200 readers streams
//     organically without overloading RAM
//   - Trackpad momentum/deceleration scrolling & scroll-back-up behavior when reaching article end
//   - Paragraph-aware reading pauses & content-aware text selection inside real <p>/<pre> bounds
//
// env:
//   TRAFFIC=direct            direct | google | linkedin | twitter | reddit | mix | "direct:50,linkedin:50"
//   COUNTRY=auto              auto | us | gb | de | "us:60,gb:40"
//   CONCURRENCY=3             max simultaneous browser sessions (default 3)
//   CLICK_LINK_PROB=0         chance (0..1) a reader clicks one internal link mid-visit (default 0)
//   TEXT_SELECT_PROB=0.20     chance per scroll step of selecting a word or line of text
//   BOUNCE_PCT=0.20           fraction (0..1) of readers that leave early after 18-32s
//   BLOCK_IMAGES=0            set to 1 to block images via Camoufox (~85% less proxy data)
//   HEADLESS=1                set to 0 to watch the Camoufox browser window live

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const [, , url, label = 'run', n = '1', secs = '300'] = process.argv;
if (!url) {
  console.error('Usage: node reader.js <url> [label] [readers] [seconds]');
  process.exit(1);
}

const readers     = Math.max(1, Number(n));
const stay        = Number(secs) * 1000;
const concurrency = Math.max(1, Number(process.env.CONCURRENCY ?? 3));
const clickProb   = Math.min(1, Math.max(0, Number(process.env.CLICK_LINK_PROB ?? 0)));
const selectProb  = Math.min(1, Math.max(0, Number(process.env.TEXT_SELECT_PROB ?? 0.20)));

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const rand  = (a, b) => a + Math.random() * (b - a);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Guard any Playwright call with a hard timeout so a stalled proxy or browser call never hangs the session
function withTimeout(promise, ms = 10000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`step timeout after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Parse a weighted spec string like "google:45,linkedin:30,direct:25" or "direct,linkedin" or "direct"
function parseWeightedSpec(spec, presets = {}) {
  const raw = (spec || '').trim().toLowerCase();
  const resolved = presets[raw] || raw;
  const parts = resolved.split(',').map((s) => s.trim()).filter(Boolean);
  const items = parts.map((p) => {
    const [name, wStr] = p.split(':').map((x) => x.trim());
    const weight = wStr !== undefined && !isNaN(Number(wStr)) ? Math.max(0, Number(wStr)) : 1;
    return { name, weight };
  }).filter((x) => x.name && x.weight > 0);
  return items.length ? items : [{ name: 'direct', weight: 1 }];
}

function pickWeighted(items) {
  const total = items.reduce((s, x) => s + x.weight, 0);
  if (total <= 0) return items[0].name;
  let r = Math.random() * total;
  for (const item of items) {
    r -= item.weight;
    if (r <= 0) return item.name;
  }
  return items[items.length - 1].name;
}

const TRAFFIC_PRESETS = {
  mix: 'direct:36,internal:25,chatgpt:4,gmail:4,brave:3,perplexity:3,gemini:3,ddg:2,teams:2,inoreader:2,notebooklm:1,ecosia:1,kagi:1,presearch:1,claude:1,grok:1,phind:1,qwant:1,startpage:1,feedly:1,slack:1,linkedin:2,twitter:1,realgoogle:2',
  all: 'direct:32,internal:25,chatgpt:4,gmail:4,brave:3,perplexity:3,gemini:3,ddg:2,teams:2,inoreader:2,notebooklm:1,ecosia:1,kagi:1,presearch:1,claude:1,grok:1,phind:1,qwant:1,startpage:1,feedly:1,slack:1,linkedin:2,twitter:2,reddit:1,hn:1,facebook:1,realgoogle:2',
};

const COUNTRY_PRESETS = {
  auto: [
    // North America (~36%)
    'us:28', 'ca:8',
    // Western & Northern Europe (~33%)
    'gb:9', 'de:7', 'fr:4', 'nl:4', 'ch:3', 'se:2', 'ie:2', 'be:1', 'at:1',
    'dk:1', 'no:1', 'fi:1',
    // Southern & Central/Eastern Europe (~10%)
    'es:3', 'it:2', 'pl:2', 'pt:1', 'cz:1', 'ro:1',
    // Asia-Pacific (~14%)
    'in:4', 'au:4', 'sg:2', 'jp:2', 'kr:1', 'tw:1', 'hk:1', 'nz:1',
    // Latin America (~4%)
    'br:2', 'mx:1', 'ar:1', 'co:1',
    // Middle East & Africa (~3%)
    'ae:1', 'il:1', 'za:1', 'ng:1', 'tr:1',
  ].join(','),
};

// Resolve traffic spec (honoring legacy GOOGLE_MODE=1 / SOCIAL_MODE=1 env vars if set)
function getTrafficItems() {
  if (process.env.SOCIAL_MODE === '1' || /(linkedin\.com|lnkd\.in|twitter\.com|x\.com)/i.test(url)) {
    return [{ name: 'social-post', weight: 1 }];
  }
  if (process.env.GOOGLE_MODE === '1' && !process.env.TRAFFIC) {
    return [{ name: 'google', weight: 1 }];
  }
  return parseWeightedSpec(process.env.TRAFFIC || 'direct', TRAFFIC_PRESETS);
}

function getLocalHour(tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: 'numeric',
      hour12: false,
    }).formatToParts(new Date());
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 12);
    return h === 24 ? 0 : h;
  } catch (_) {
    return 12;
  }
}

function hourAwakeMultiplier(hour) {
  if (hour >= 9 && hour < 18) return 1.5;   // Peak daytime work/reading hours
  if ((hour >= 7 && hour < 9) || (hour >= 18 && hour < 23)) return 1.0; // Morning & evening awake
  if (hour >= 23 || hour === 0 || (hour >= 5 && hour < 7)) return 0.30; // Late night / early bird
  return 0.08;                              // Deep sleep (01:00 - 04:59 local time)
}

// Multi-timezone countries evaluated across their major population timezones
const COUNTRY_TIMEZONES = {
  us: ['America/New_York', 'America/Chicago', 'America/Los_Angeles'],
  ca: ['America/Toronto', 'America/Vancouver'],
  au: ['Australia/Sydney', 'Australia/Perth'],
  br: ['America/Sao_Paulo'],
};

function getCountryAwakeMultiplier(cc) {
  const code = (cc || 'us').toLowerCase();
  const tzs = COUNTRY_TIMEZONES[code] || [COUNTRY_GEO[code]?.tz || 'UTC'];
  const sum = tzs.reduce((acc, tz) => acc + hourAwakeMultiplier(getLocalHour(tz)), 0);
  return sum / tzs.length;
}

function getCountryItems() {
  const spec = process.env.COUNTRY || process.env.DATAIMPULSE_COUNTRY || process.env.DECODO_COUNTRY || 'auto';
  const baseItems = parseWeightedSpec(spec, COUNTRY_PRESETS);
  if (process.env.CIRCADIAN_GEO === '0' || baseItems.length <= 1) return baseItems;
  return baseItems.map((item) => ({
    name: item.name,
    weight: +(item.weight * getCountryAwakeMultiplier(item.name)).toFixed(3),
  }));
}

// Smooth curved mouse path in JS (avoids Camoufox C++ humanize deadlock on drag/edge coordinates)
async function moveMouse(page, pos, x, y) {
  const points = Math.floor(rand(10, 18));
  const cx = (pos.x + x) / 2 + rand(-90, 90);
  const cy = (pos.y + y) / 2 + rand(-60, 60);
  for (let i = 1; i <= points; i++) {
    const t = i / points;
    const px = (1 - t) * (1 - t) * pos.x + 2 * (1 - t) * t * cx + t * t * x;
    const py = (1 - t) * (1 - t) * pos.y + 2 * (1 - t) * t * cy + t * t * y;
    await page.mouse.move(px, py);
    await sleep(rand(6, 16));
  }
  pos.x = x;
  pos.y = y;
}

// Country fallback profiles in case MaxMind GeoLite2-City.mmdb is missing a residential IP
const COUNTRY_GEO = {
  // North America
  us: { locale: 'en-US', tz: 'America/New_York',     lat: 40.7128, lon: -74.0060 },
  ca: { locale: 'en-CA', tz: 'America/Toronto',      lat: 43.6532, lon: -79.3832 },
  // Western & Northern Europe
  gb: { locale: 'en-GB', tz: 'Europe/London',        lat: 51.5074, lon: -0.1278 },
  de: { locale: 'de-DE', tz: 'Europe/Berlin',        lat: 52.5200, lon: 13.4050 },
  fr: { locale: 'fr-FR', tz: 'Europe/Paris',         lat: 48.8566, lon: 2.3522 },
  nl: { locale: 'nl-NL', tz: 'Europe/Amsterdam',     lat: 52.3676, lon: 4.9041 },
  ch: { locale: 'de-CH', tz: 'Europe/Zurich',        lat: 47.3769, lon: 8.5417 },
  se: { locale: 'sv-SE', tz: 'Europe/Stockholm',     lat: 59.3293, lon: 18.0686 },
  ie: { locale: 'en-IE', tz: 'Europe/Dublin',        lat: 53.3498, lon: -6.2603 },
  be: { locale: 'nl-BE', tz: 'Europe/Brussels',      lat: 50.8503, lon: 4.3517 },
  at: { locale: 'de-AT', tz: 'Europe/Vienna',        lat: 48.2082, lon: 16.3738 },
  dk: { locale: 'da-DK', tz: 'Europe/Copenhagen',    lat: 55.6761, lon: 12.5683 },
  no: { locale: 'nb-NO', tz: 'Europe/Oslo',          lat: 59.9139, lon: 10.7522 },
  fi: { locale: 'fi-FI', tz: 'Europe/Helsinki',      lat: 60.1699, lon: 24.9384 },
  // Southern & Central/Eastern Europe
  es: { locale: 'es-ES', tz: 'Europe/Madrid',        lat: 40.4168, lon: -3.7038 },
  it: { locale: 'it-IT', tz: 'Europe/Rome',          lat: 41.9028, lon: 12.4964 },
  pl: { locale: 'pl-PL', tz: 'Europe/Warsaw',        lat: 52.2297, lon: 21.0122 },
  pt: { locale: 'pt-PT', tz: 'Europe/Lisbon',        lat: 38.7223, lon: -9.1393 },
  cz: { locale: 'cs-CZ', tz: 'Europe/Prague',        lat: 50.0755, lon: 14.4378 },
  ro: { locale: 'ro-RO', tz: 'Europe/Bucharest',     lat: 44.4268, lon: 26.1025 },
  // Asia-Pacific
  in: { locale: 'en-IN', tz: 'Asia/Kolkata',         lat: 19.0760, lon: 72.8777 },
  au: { locale: 'en-AU', tz: 'Australia/Sydney',     lat: -33.8688,lon: 151.2093 },
  sg: { locale: 'en-SG', tz: 'Asia/Singapore',       lat: 1.3521,  lon: 103.8198 },
  jp: { locale: 'ja-JP', tz: 'Asia/Tokyo',           lat: 35.6762, lon: 139.6503 },
  kr: { locale: 'ko-KR', tz: 'Asia/Seoul',           lat: 37.5665, lon: 126.9780 },
  tw: { locale: 'zh-TW', tz: 'Asia/Taipei',          lat: 25.0330, lon: 121.5654 },
  hk: { locale: 'en-HK', tz: 'Asia/Hong_Kong',       lat: 22.3193, lon: 114.1694 },
  nz: { locale: 'en-NZ', tz: 'Pacific/Auckland',     lat: -36.8485,lon: 174.7633 },
  // Latin America
  br: { locale: 'pt-BR', tz: 'America/Sao_Paulo',    lat: -23.5505,lon: -46.6333 },
  mx: { locale: 'es-MX', tz: 'America/Mexico_City',  lat: 19.4326, lon: -99.1332 },
  ar: { locale: 'es-AR', tz: 'America/Argentina/Buenos_Aires', lat: -34.6037, lon: -58.3816 },
  co: { locale: 'es-CO', tz: 'America/Bogota',       lat: 4.7110,  lon: -74.0721 },
  // Middle East & Africa
  ae: { locale: 'en-AE', tz: 'Asia/Dubai',           lat: 25.2048, lon: 55.2708 },
  il: { locale: 'he-IL', tz: 'Asia/Jerusalem',       lat: 32.0853, lon: 34.7818 },
  za: { locale: 'en-ZA', tz: 'Africa/Johannesburg',  lat: -26.2041,lon: 28.0473 },
  ng: { locale: 'en-NG', tz: 'Africa/Lagos',         lat: 6.5244,  lon: 3.3792 },
  tr: { locale: 'tr-TR', tz: 'Europe/Istanbul',      lat: 41.0082, lon: 28.9784 },
};

// Track consecutive failures per pool so if one plan's balance hits 0 MB,
// subsequent readers immediately prioritize the active plans without retry delay.
const poolFailures = { mobile: 0, decodo: 0, residential: 0 };

// Build ordered proxy candidates mixing DataImpulse Mobile + Decodo Residential + DataImpulse Residential
// with automatic failover if any pool runs out of balance or lacks a node in a specific country.
function buildProxyCandidates(countryCode) {
  const cc = (countryCode || 'us').toLowerCase();
  const diServer = `http://${process.env.DATAIMPULSE_HOST || 'gw.dataimpulse.com'}:${process.env.DATAIMPULSE_PORT || 823}`;
  const dcServer = `http://${process.env.DECODO_HOST || 'gate.decodo.com'}:${process.env.DECODO_PORT || 7000}`;

  const mobLogin = process.env.DATAIMPULSE_MOBILE_LOGIN;
  const mobPass  = process.env.DATAIMPULSE_MOBILE_PASSWORD;
  const dcLogin  = process.env.DECODO_LOGIN;
  const dcPass   = process.env.DECODO_PASSWORD;
  const resLogin = process.env.DATAIMPULSE_LOGIN;
  const resPass  = process.env.DATAIMPULSE_PASSWORD;

  const mobCand = mobLogin && mobPass ? {
    pool: 'mobile',
    config: { server: diServer, username: `${mobLogin}__cr.${cc}`, password: mobPass },
  } : null;

  const dcCand = dcLogin && dcPass ? {
    pool: 'decodo',
    config: { server: dcServer, username: `user-${dcLogin}-country-${cc}`, password: dcPass },
  } : null;

  const resCand = resLogin && resPass ? {
    pool: 'residential',
    config: { server: diServer, username: `${resLogin}__cr.${cc}`, password: resPass },
  } : null;

  const mobGlobalFallback = mobLogin && mobPass ? {
    pool: 'mobile',
    config: { server: diServer, username: mobLogin, password: mobPass },
  } : null;

  const dcGlobalFallback = dcLogin && dcPass ? {
    pool: 'decodo',
    config: { server: dcServer, username: dcLogin, password: dcPass },
  } : null;

  // Vary the Residential/Mobile split naturally per wave/batch (65-75% Residential, 25-35% Mobile)
  const batchResShare = buildProxyCandidates.resShare ?? (buildProxyCandidates.resShare = rand(0.65, 0.75));
  const poolWeight = { residential: batchResShare, mobile: 1 - batchResShare, decodo: 0.15 };

  const primaryPools = [mobCand, dcCand, resCand].filter(Boolean);
  const healthy = primaryPools.filter((c) => (poolFailures[c.pool] || 0) < 3);
  const unhealthy = primaryPools.filter((c) => (poolFailures[c.pool] || 0) >= 3);

  // Weighted random ordering without replacement so primary pool follows the 65-75% / 25-35% split
  const orderedHealthy = [];
  const remaining = [...healthy];
  while (remaining.length > 0) {
    const totalW = remaining.reduce((acc, c) => acc + (poolWeight[c.pool] || 0.2), 0);
    let r = Math.random() * totalW;
    let pickIdx = remaining.length - 1;
    for (let i = 0; i < remaining.length; i++) {
      r -= (poolWeight[remaining[i].pool] || 0.2);
      if (r <= 0) { pickIdx = i; break; }
    }
    orderedHealthy.push(remaining.splice(pickIdx, 1)[0]);
  }

  return [...orderedHealthy, mobGlobalFallback, dcGlobalFallback, ...unhealthy].filter(Boolean);
}

// Shared in-memory cache for immutable static JS/CSS/CookieYes/Ad-SDK bundles across readers
// so readers #2..N don't re-download the same ~2.8 MB of static code through the paid proxy,
// while still executing GA4 + Google Ad Manager + Admiral scripts and firing live impression pings.
const assetCache = new Map();
const CACHEABLE_ASSET_RE = /towardsdatascience\.com\/assets\/|googletagmanager\.com\/(gtm|gtag)\/js|cdn-cookieyes\.com\/|securepubads\.g\.doubleclick\.net\/pagead\/managed\/js\/|pagead2\.googlesyndication\.com\/pagead\/managed\/js\/|h030\.towardsdatascience\.com\/(script\.js|plugin\/)|js\.(hs-banner\.com|hscollectedforms\.net)\//i;
const BLOAT_BLOCK_RE = /accounts\.google\.com\/gsi|gravatar\.com|youtube\.com|vimeo\.com|mozilla\.(com|net|org)|firefox\.com|safebrowsing|ocsp|digicert|letsencrypt/i;
const AD_PIXEL_ALLOW_RE = /doubleclick\.net|googlesyndication\.com|googleadservices\.com|google\.com\/pagead|h030\.towardsdatascience\.com|google-analytics\.com|analytics\.google\.com|cookieyes\.com/i;

function normalizeCacheKey(u) {
  return u.replace(/([?&])cb=\d+(&?)/, (_, p1, p2) => (p2 ? p1 : ''));
}

async function setupBandwidthSaver(page, loadImages = false) {
  const saveBandwidth = process.env.BLOCK_IMAGES !== '0';
  if (!saveBandwidth) return;

  await page.route('**/*', async (route) => {
    try {
      const req = route.request();
      const type = req.resourceType();
      const u = req.url();
      if (BLOAT_BLOCK_RE.test(u)) {
        return await route.abort();
      }
      if (['media', 'font', 'websocket'].includes(type)) {
        return await route.abort();
      }
      // Block heavy article photos/illustrations (~90% of readers) while allowing 1x1 ad/analytics pixels
      if (!loadImages && type === 'image' && !AD_PIXEL_ALLOW_RE.test(u)) {
        return await route.abort();
      }
      const key = normalizeCacheKey(u);
      if (req.method() === 'GET' && CACHEABLE_ASSET_RE.test(u) && assetCache.has(key)) {
        const cached = assetCache.get(key);
        return await route.fulfill({
          status: cached.status,
          contentType: cached.contentType,
          body: cached.body,
        });
      }
      return await route.continue();
    } catch (_) {}
  });

  page.on('response', async (res) => {
    try {
      const u = res.url();
      const req = res.request();
      const key = normalizeCacheKey(u);
      if (req.method() === 'GET' && CACHEABLE_ASSET_RE.test(u) && !assetCache.has(key) && res.status() === 200) {
        const buf = await res.body().catch(() => null);
        if (buf && buf.length > 0 && buf.length < 2 * 1024 * 1024) {
          assetCache.set(key, {
            status: 200,
            contentType: res.headers()['content-type'] || 'application/javascript',
            body: buf,
          });
        }
      }
    } catch (_) {}
  });
}

const PROFILE_DIR = process.env.PERSIST_PROFILES === '0'
  ? null
  : path.resolve(process.env.PROFILE_DIR || path.join(__dirname, '.profiles'));
const MAX_PROFILES = Math.max(50, Number(process.env.MAX_PROFILES || 800));
const inUseProfiles = new Set();
const BATCH_RETURN_RATE = rand(0.35, 0.45);

function listSavedProfiles() {
  if (!PROFILE_DIR || !fs.existsSync(PROFILE_DIR)) return [];
  try {
    return fs.readdirSync(PROFILE_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => path.join(PROFILE_DIR, f));
  } catch (_) {
    return [];
  }
}

function checkoutProfile(preferredCountry) {
  if (!PROFILE_DIR || Math.random() >= BATCH_RETURN_RATE) return null;
  const now = Date.now();
  const maxAgeMs = 21 * 24 * 60 * 60 * 1000;
  const files = listSavedProfiles()
    .filter((f) => !inUseProfiles.has(f))
    .map((f) => {
      try { return { f, m: fs.statSync(f).mtimeMs }; } catch (_) { return null; }
    })
    .filter((x) => x && (now - x.m) <= maxAgeMs)
    .sort((a, b) => b.m - a.m);
  if (!files.length) return null;

  // Recency bias: prefer recently active profiles ("regulars")
  const sample = [];
  const pool = [...files];
  while (sample.length < 12 && pool.length > 0) {
    const idx = Math.floor(Math.pow(Math.random(), 1.8) * pool.length);
    sample.push(pool.splice(idx, 1)[0].f);
  }
  for (const file of sample) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data?.storageState?.cookies?.length) continue;
      if (preferredCountry && data.country !== preferredCountry) continue;
      inUseProfiles.add(file);
      return { file, ...data };
    } catch (_) {}
  }
  // Fallback: pick any valid saved profile regardless of country
  for (const file of sample) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data?.storageState?.cookies?.length) continue;
      inUseProfiles.add(file);
      return { file, ...data };
    } catch (_) {}
  }
  return null;
}

function saveProfile(profileFile, country, osName, isMobile, storageState) {
  if (!PROFILE_DIR || !storageState?.cookies?.length) return;
  try {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    const target = profileFile || path.join(PROFILE_DIR, `${crypto.randomBytes(6).toString('hex')}.json`);
    fs.writeFileSync(target, JSON.stringify({
      country,
      os: osName,
      isMobile: Boolean(isMobile),
      updatedAt: Date.now(),
      storageState,
    }));
    // Prune oldest profiles if pool exceeds MAX_PROFILES
    const all = listSavedProfiles();
    if (all.length > MAX_PROFILES) {
      const sorted = all
        .map((f) => ({ f, m: fs.statSync(f).mtimeMs }))
        .sort((a, b) => a.m - b.m);
      for (let i = 0; i < all.length - MAX_PROFILES; i++) {
        try { fs.unlinkSync(sorted[i].f); } catch (_) {}
      }
    }
  } catch (_) {}
}

async function launchCamoufox(Camoufox, proxyCandidates, countryCode, preferredOs) {
  const saveBandwidth = process.env.BLOCK_IMAGES !== '0';
  const baseOpts = {
    os: preferredOs ? [preferredOs] : ['windows', 'macos'],
    headless: process.env.HEADLESS !== '0',
    humanize: false,                                 // use JS moveMouse to prevent C++ Juggler hang on drag/edge
    screen: { minWidth: 1280, maxWidth: 1440, minHeight: 768, maxHeight: 900 },
    block_webrtc: true,                              // prevent WebRTC IP leaks
    block_images: false,                             // keep engine images enabled so ad/analytics pixels fire; page.route blocks heavy photos
    exclude_addons: ['UBO'],                         // allow GTM / GA4 / Ad Manager scripts to fire
    firefox_user_prefs: {
      'app.normandy.enabled': false,
      'app.update.auto': false,
      'browser.safebrowsing.malware.enabled': false,
      'browser.safebrowsing.phishing.enabled': false,
      'browser.safebrowsing.downloads.enabled': false,
      'datareporting.healthreport.uploadEnabled': false,
      'toolkit.telemetry.enabled': false,
      'extensions.blocklist.enabled': false,
      'services.settings.server': 'http://127.0.0.1:65535',
      'security.OCSP.enabled': 0,
      'network.prefetch-next': false,
      'network.dns.disablePrefetch': true,
      'gfx.downloadable_fonts.enabled': !saveBandwidth,
    },
  };

  if (proxyCandidates && proxyCandidates.length > 0) {
    let lastErr = null;
    for (const cand of proxyCandidates) {
      try {
        const browser = await Camoufox({ ...baseOpts, proxy: cand.config, geoip: true });
        poolFailures[cand.pool] = 0;
        return { browser, proxyPool: cand.pool };
      } catch (err) {
        const msg = String(err?.message || '');
        if (msg.includes("reading 'country'")) {
          // Proxy tunnel succeeded and returned a real IP, just missing in offline MaxMind DB
          poolFailures[cand.pool] = 0;
          const cc = (countryCode || 'us').toLowerCase();
          const g = COUNTRY_GEO[cc] || COUNTRY_GEO.us;
          const browser = await Camoufox({
            ...baseOpts,
            proxy: cand.config,
            locale: g.locale,
            i_know_what_im_doing: true,
            config: {
              timezone: g.tz,
              'geolocation:latitude': g.lat,
              'geolocation:longitude': g.lon,
            },
          });
          return { browser, proxyPool: cand.pool };
        }
        poolFailures[cand.pool] = (poolFailures[cand.pool] || 0) + 1;
        lastErr = err;
      }
    }
    throw lastErr || new Error('All proxy candidates failed');
  }
  const browser = await Camoufox(baseOpts);
  return { browser, proxyPool: 'direct' };
}

// Links a reader will never click (login, checkout, destructive, files, non-http).
const AVOID = /auth|login|logout|signout|sign-out|signin|sign-in|signup|sign-up|register|checkout|cart|delete|remove|stripe|unsubscribe|mailto:|tel:|\.(pdf|zip|png|jpe?g|gif|svg|mp4)(\?|$)/i;

// Trackpad-like momentum scroll: accelerates at start, peaks in middle, tapers off at end.
async function smoothScroll(page, dy) {
  const dir = Math.sign(dy);
  let left = Math.abs(dy);
  const total = left;
  if (total < 5) return;

  while (left > 0) {
    const progress = 1 - left / total;
    const bell = progress < 0.2
      ? 0.6 + progress * 2.0
      : progress > 0.75
        ? Math.max(0.25, (1 - progress) * 3.0)
        : 1.0;
    const baseTick = rand(45, 95) * bell;
    const tick = Math.max(6, Math.min(left, Math.round(baseTick)));
    const delta = dir * tick;
    await page.evaluate((d) => window.scrollBy(0, d), delta).catch(() => {});
    left -= tick;
    const delay = progress > 0.8 ? rand(22, 42) : rand(12, 26);
    await sleep(delay);
  }
}

// Single combined DOM evaluation: returns scroll metrics, visible element types,
// word count in the center "reading zone", and bounding boxes for real paragraphs/code.
async function inspectViewport(page) {
  return page.evaluate(() => {
    const el = document.scrollingElement || document.documentElement;
    const vh = window.innerHeight || 768;
    const vw = window.innerWidth || 1366;
    const inView = (node) => {
      const r = node.getBoundingClientRect();
      return r.bottom > 40 && r.top < vh - 40 && r.width > 120 && r.height > 16;
    };

    const paras = [...document.querySelectorAll('article p, main p, p, article li')].filter(inView);
    let readingWords = 0;
    let targetBox = null;

    for (const p of paras) {
      const r = p.getBoundingClientRect();
      const centerY = r.top + r.height / 2;
      if (centerY >= vh * 0.18 && centerY <= vh * 0.78) {
        const w = (p.innerText || '').trim().split(/\s+/).filter(Boolean).length;
        readingWords += w;
        if (!targetBox && w >= 8) {
          targetBox = { x: r.left, y: r.top, w: r.width, h: r.height };
        }
      }
    }
    if (!targetBox && paras.length) {
      const p = paras[Math.floor(Math.random() * paras.length)];
      const r = p.getBoundingClientRect();
      targetBox = { x: r.left, y: r.top, w: r.width, h: r.height };
    }

    const codeBlocks = [...document.querySelectorAll('pre')].filter(inView);
    let codeBox = null;
    if (codeBlocks.length) {
      const r = codeBlocks[0].getBoundingClientRect();
      codeBox = {
        x: r.left, y: r.top, w: r.width, h: r.height,
        overflowX: codeBlocks[0].scrollWidth > codeBlocks[0].clientWidth + 10,
      };
    }

    return {
      y: el.scrollTop,
      h: el.scrollHeight,
      vh,
      vw,
      readingWords,
      targetBox,
      codeBox,
      hasCode: codeBlocks.length > 0,
      hasImage: [...document.querySelectorAll('article img, figure, [data-testid="image"]')].some(inView),
      hasHead: [...document.querySelectorAll('h1, h2, h3, h4')].some(inView),
    };
  }).catch(() => ({
    y: 0, h: 0, vh: 768, vw: 1366, readingWords: 35,
    targetBox: null, codeBox: null, hasCode: false, hasImage: false, hasHead: false,
  }));
}

function computePauseMs(progress, viewState, domBonusP) {
  const words = viewState.readingWords || 35;
  let baseSec = clamp(3.5 + (words * 0.055) + rand(-1.2, 1.5), 4.0, 9.5);

  if (progress < 0.08) baseSec = Math.max(baseSec, rand(6, 10));
  else if (progress > 0.90) baseSec = Math.max(baseSec, rand(5, 8));

  if (Math.random() < 0.08) baseSec += rand(3, 7);

  let bonusMs = 0;
  if (Math.random() < domBonusP) {
    if (viewState.hasCode)       bonusMs += rand(1500, 3200);
    else if (viewState.hasImage) bonusMs += rand(1000, 2200);
    else if (viewState.hasHead)  bonusMs += rand(400, 1000);
  }
  return Math.round(baseSec * 1000 + bonusMs);
}

async function simulateTabSwitch(page) {
  const hiddenMs = Math.round(rand(4000, 14000));
  await page.evaluate(() => {
    try {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true, writable: true });
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true, writable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('blur'));
    } catch (_) {}
  });
  await sleep(hiddenMs);
  await page.evaluate(() => {
    try {
      Object.defineProperty(document, 'hidden', { value: false, configurable: true, writable: true });
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true, writable: true });
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    } catch (_) {}
  });
  return hiddenMs;
}

async function selectTextInBox(page, pos, box) {
  if (!box || box.w < 80 || box.h < 14) return false;
  const x1 = clamp(box.x + rand(16, Math.max(24, box.w * 0.45)), 30, box.x + box.w - 30);
  const y1 = clamp(box.y + rand(6, Math.max(10, box.h - 8)), 40, box.y + box.h - 20);

  await moveMouse(page, pos, x1, y1);
  if (Math.random() < 0.55) {
    await page.mouse.dblclick(x1, y1);
  } else {
    const span = rand(55, Math.min(200, box.w * 0.45));
    const x2 = clamp(x1 + span, x1 + 25, box.x + box.w - 15);
    await page.mouse.down();
    await moveMouse(page, pos, x2, y1 + rand(-2, 2));
    await page.mouse.up();
  }

  if (Math.random() < 0.25) {
    await sleep(rand(250, 600));
    await page.evaluate(() => {
      try { document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true })); } catch (_) {}
    }).catch(() => {});
  }
  return true;
}

async function pickInternalLink(page) {
  const links = await page.locator('a[href^="/"]:visible').evaluateAll((as) =>
    as.map((a, i) => ({ i, href: a.getAttribute('href') || '' })));
  const SHORT_PATH = /\/(category|tag|videos?|author|topic|archive|page|search|feed|privacy|terms|about|contact|advertise|membership|newsletter|u\/|sign-?in|sign-?up|login|logout|cookie|legal|policy|imprint)\b/i;
  const ok = links.filter((l) => {
    if (l.href.startsWith('//') || l.href === '/' || AVOID.test(l.href)) return false;
    if (SHORT_PATH.test(l.href)) return false;
    const parts = l.href.split('/').filter(Boolean);
    return parts.length >= 1 && parts[parts.length - 1].includes('-');
  });
  if (!ok.length) return null;
  return ok[Math.floor(Math.random() * ok.length)];
}

// Build Referer URL for header-based referral modes (google, linkedin, twitter, reddit, direct)
function buildRefererForSource(source, targetUrl) {
  const slug = targetUrl.split('/').filter(Boolean).pop() || 'article';
  const query = encodeURIComponent(slug.replace(/-/g, ' '));
  switch (source) {
    case 'google':
      return `https://www.google.com/search?q=${query}`;
    case 'linkedin':
      return Math.random() < 0.72 ? 'https://www.linkedin.com/' : 'https://lnkd.in/';
    case 'twitter':
    case 'x':
      return 'https://t.co/';
    case 'reddit':
      return Math.random() < 0.80 ? 'https://www.reddit.com/' : 'https://old.reddit.com/';
    case 'hn':
      return 'https://news.ycombinator.com/';
    case 'facebook':
      return 'https://l.facebook.com/';
    case 'chatgpt':
      return 'https://chatgpt.com/';
    case 'perplexity':
      return 'https://www.perplexity.ai/';
    case 'gemini':
      return 'https://gemini.google.com/';
    case 'brave':
      return `https://search.brave.com/search?q=${query}`;
    case 'ddg':
      return `https://duckduckgo.com/?q=${query}`;
    case 'teams':
      return 'https://statics.teams.cdn.office.net/';
    case 'gmail':
      return 'https://mail.google.com/';
    case 'inoreader':
      return 'https://www.inoreader.com/';
    case 'notebooklm':
      return 'https://notebooklm.google.com/';
    case 'ecosia':
      return `https://www.ecosia.org/search?method=index&q=${query}`;
    case 'kagi':
      return `https://kagi.com/search?q=${query}`;
    case 'presearch':
      return `https://presearch.com/search?q=${query}`;
    case 'claude':
      return 'https://claude.ai/';
    case 'grok':
      return 'https://grok.com/';
    case 'phind':
      return `https://www.phind.com/search?q=${query}`;
    case 'qwant':
      return `https://www.qwant.com/?q=${query}`;
    case 'startpage':
      return `https://www.startpage.com/sp/search?query=${query}`;
    case 'feedly':
      return 'https://feedly.com/';
    case 'slack':
      return 'https://app.slack.com/';
    case 'direct':
    default:
      return undefined;
  }
}

async function readerRun(Camoufox, i, trafficSource, countryCode) {
  const profile    = checkoutProfile(countryCode);
  const returning  = Boolean(profile);
  const sessionOs  = profile?.os || (Math.random() < 0.72 ? 'windows' : 'macos');
  if (profile?.country) countryCode = profile.country;

  const baseBouncePct = parseFloat(process.env.BOUNCE_PCT ?? '0.20');
  const bouncePct = (returning || trafficSource === 'internal')
    ? baseBouncePct * 0.50
    : ['twitter', 'x', 'reddit', 'hn', 'facebook'].includes(trafficSource)
      ? Math.min(0.45, baseBouncePct * 1.45)
      : baseBouncePct;
  const willBounce    = Math.random() < bouncePct;
  const bounceAfterMs = willBounce ? rand(18000, 32000) : Infinity;

  const tierRoll = Math.random();
  const readMult = tierRoll < 0.25
    ? rand(0.28, 0.50)   // ~25% light skimmers (~85-150s)
    : tierRoll < 0.80
      ? rand(0.75, 1.22) // ~55% normal readers (~225-366s)
      : rand(1.35, 2.00); // ~20% deep readers (~405-600s)
  const readerStay     = Math.round(stay * readMult);
  const maxTabSwitches = Math.random() < 0.35 ? 1 : 0;
  const scrollUpP      = rand(0.08, 0.16);
  const domBonusP      = rand(0.25, 0.70);
  const keyboardP      = rand(0.05, 0.20);
  const mySelectP      = clamp(selectProb * rand(0.6, 1.4), 0, 0.5);
  const willSkimFirst  = !willBounce && Math.random() < 0.25;

  // Small stagger between concurrent slot starts so CPU doesn't spike when 20 browsers launch
  await sleep((i % concurrency) * 1800 + rand(200, 1500));

  const start     = Date.now();
  const startedAt = new Date().toISOString();
  const pos       = { x: rand(300, 750), y: rand(200, 480) };
  const willClick = Math.random() < clickProb;

  let clicked = null, scrollUps = 0, steps = 0, textSelections = 0, tabSwitches = 0, status = 'ok';
  let httpStatus = null, title = null, words = null, reached = false, notReached = null;
  let bounced = false, scrolledToComments = false, secondVisit = false, skimmed = false;
  let readTime = readerStay;
  let browser = null, context = null, page = null;

  const secondUrl  = process.env.SECOND_URL || null;
  const secondProb = parseFloat(process.env.SECOND_READ_PROB ?? '0.35');
  const tracked    = [];
  const proxyCandidates = buildProxyCandidates(countryCode);
  const isMobile   = profile?.isMobile !== undefined
    ? Boolean(profile.isMobile)
    : (proxyCandidates[0]?.pool === 'mobile');
  let proxyPool    = 'direct';

  try {
    const launched = await launchCamoufox(Camoufox, proxyCandidates, countryCode, sessionOs);
    browser   = launched.browser;
    proxyPool = launched.proxyPool;
    const ctxOpts = {};
    if (profile?.storageState) ctxOpts.storageState = profile.storageState;
    if (isMobile) {
      const mobileUAs = [
        'Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0',
        'Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.0 Mobile/15E148 Safari/605.1.15',
      ];
      ctxOpts.userAgent = mobileUAs[Math.floor(Math.random() * mobileUAs.length)];
      ctxOpts.viewport = { width: Math.round(rand(375, 414)), height: Math.round(rand(780, 896)) };
      ctxOpts.hasTouch = true;
    }
    context   = await browser.newContext(ctxOpts);
    if (isMobile) {
      const isIos = /iPhone|iPad/i.test(ctxOpts.userAgent || '');
      await context.addInitScript(({ plat }) => {
        try {
          Object.defineProperty(navigator, 'platform', { get: () => plat });
          Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
        } catch (_) {}
      }, { plat: isIos ? 'iPhone' : 'Linux armv8l' });
    }
    page = await context.newPage();
    const loadImages = Math.random() < 0.10;
    await setupBandwidthSaver(page, loadImages);

    page.on('request', (r) => {
      const u = r.url();
      if (u.includes('/__l5e/') || u.includes('/g/collect')) {
        try { tracked.push(`${r.method()} ${new URL(u).pathname}`); } catch (_) {}
      }
    });

    const timeout = 45000;

    if (trafficSource === 'social-post') {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      await sleep(rand(2000, 4000));
      await page.locator('button:has-text("…more"), button:has-text("see more")').first()
        .click({ timeout: 3000 }).catch(() => {});
      await sleep(rand(500, 1000));

      const linkInfo = await page.evaluate(() => {
        const socialHosts  = ['linkedin.com', 'lnkd.in', 'twitter.com', 'x.com', 'facebook.com', 't.co'];
        const codeHosts    = ['github.com', 'gitlab.com', 'bitbucket.org', 'gist.github.com'];
        const articleHosts = ['towardsdatascience.com', 'medium.com', 'substack.com', 'ghost.io', 'hashnode.dev', 'dev.to'];
        const avoid = /auth|login|logout|signup|register|javascript:|mailto:|tel:/i;
        const unwrap = (href) => {
          try {
            const u = new URL(href);
            if (socialHosts.some(h => u.hostname.endsWith(h))) {
              const dest = u.searchParams.get('url') || u.searchParams.get('redirectUrl');
              if (dest) return decodeURIComponent(dest);
            }
          } catch (_) {}
          return href;
        };
        const cands = Array.from(document.querySelectorAll('a[href]')).map(a => ({
          el: a, rawHref: a.href, eff: unwrap(a.href),
        })).filter(({ eff }) => {
          try {
            const u = new URL(eff);
            return u.protocol.startsWith('http') &&
                   !socialHosts.some(h => u.hostname.endsWith(h)) &&
                   !avoid.test(eff) && u.pathname.length > 1;
          } catch (_) { return false; }
        });
        const score = (eff) => {
          try {
            const host = new URL(eff).hostname;
            if (articleHosts.some(h => host.endsWith(h))) return 100;
            if (codeHosts.some(h => host.endsWith(h))) return 1;
            return new URL(eff).pathname.split('/').filter(Boolean).length;
          } catch (_) { return 0; }
        };
        cands.sort((a, b) => score(b.eff) - score(a.eff));
        if (!cands.length) return null;
        const { el, rawHref, eff } = cands[0];
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { rawHref, cleanHref: eff, x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });

      if (!linkInfo) throw new Error('no external article link found in social post');
      await sleep(rand(600, 1200));

      const coords = await page.evaluate((rawHref) => {
        const el = [...document.querySelectorAll('a[href]')].find(a => a.href === rawHref);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, linkInfo.rawHref);

      if (coords && coords.x > 0 && coords.y > 0) {
        await withTimeout(moveMouse(page, pos, coords.x, coords.y), 8000).catch(() => {});
        await sleep(rand(300, 700));
      }
      const referer = page.url();
      const resp2 = await page.goto(linkInfo.cleanHref, { waitUntil: 'domcontentloaded', timeout, referer });
      httpStatus = resp2 ? resp2.status() : null;
      await sleep(rand(1000, 2000));
    } else if (trafficSource === 'internal') {
      const targetUrlObj = new URL(url);
      const originHome = targetUrlObj.origin + '/';
      const isTds = targetUrlObj.hostname.endsWith('towardsdatascience.com');
      const authorPage = process.env.AUTHOR_URL || (isTds ? `${targetUrlObj.origin}/author/abdullahi-dattijo/` : originHome);
      const tagPages = isTds ? [
        `${targetUrlObj.origin}/tag/artificial-intelligence/`,
        `${targetUrlObj.origin}/tag/machine-learning/`,
        `${targetUrlObj.origin}/tag/data-science/`,
        `${targetUrlObj.origin}/tag/large-language-models/`,
      ] : [originHome];
      const entryRoll = Math.random();
      const entryPage = entryRoll < 0.30
        ? authorPage
        : entryRoll < 0.45
          ? tagPages[Math.floor(Math.random() * tagPages.length)]
          : originHome;
      const slug = targetUrlObj.pathname.replace(/\/+$/, '').split('/').filter(Boolean).pop() || '';
      await page.goto(entryPage, { waitUntil: 'domcontentloaded', timeout }).catch(() => {});
      await sleep(rand(2000, 4500));
      await withTimeout(smoothScroll(page, rand(250, 650)), 8000).catch(() => {});
      await sleep(rand(2000, 4000));

      let clickedLink = false;
      if (slug) {
        const linkPos = await page.evaluate((s) => {
          const a = Array.from(document.querySelectorAll('a[href]')).find((el) => el.href && el.href.includes(s));
          if (!a) return null;
          a.scrollIntoView({ block: 'center' });
          const r = a.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, slug).catch(() => null);

        if (linkPos) {
          await sleep(rand(400, 900));
          await withTimeout(moveMouse(page, pos, linkPos.x, linkPos.y), 6000).catch(() => {});
          await sleep(rand(200, 500));
          const [navResp] = await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => null),
            page.mouse.click(linkPos.x, linkPos.y).catch(() => null),
          ]);
          if (page.url().includes(slug)) {
            httpStatus = navResp ? navResp.status() : 200;
            clickedLink = true;
          }
        }
      }

      if (!clickedLink) {
        const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout, referer: entryPage });
        httpStatus = resp ? resp.status() : null;
      }
    } else if (trafficSource === 'realgoogle') {
      const targetUrlObj = new URL(url);
      const slug = targetUrlObj.pathname.replace(/\/+$/, '').split('/').filter(Boolean).pop() || '';
      const qWords = slug.replace(/-/g, ' ');
      let clickedGoogle = false;
      try {
        await page.goto('https://www.google.com/?hl=en', { waitUntil: 'domcontentloaded', timeout: 20000 });
        await sleep(rand(1200, 2200));
        // Accept Google cookie banner if shown
        await page.locator('button:has-text("Accept all"), button:has-text("I agree")').first()
          .click({ timeout: 2000 }).catch(() => {});
        const box = page.locator('textarea[name="q"], input[name="q"]').first();
        if (await box.isVisible({ timeout: 3000 }).catch(() => false)) {
          await box.click();
          await box.fill(`${qWords} ${targetUrlObj.hostname}`);
          await sleep(rand(400, 900));
          await page.keyboard.press('Enter');
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await sleep(rand(1500, 2800));
          // Never bypass CAPTCHA; only click if real organic result for slug is present
          const gated = await page.evaluate(() => /unusual traffic|sorry\/index|recaptcha/i.test(document.body?.innerText || '')).catch(() => true);
          if (!gated && slug) {
            const resPos = await page.evaluate((s) => {
              const a = Array.from(document.querySelectorAll('#search a[href], a[href]')).find((el) => el.href && el.href.includes(s) && !el.href.includes('google.com'));
              if (!a) return null;
              a.scrollIntoView({ block: 'center' });
              const r = a.getBoundingClientRect();
              return (r.width > 0 && r.height > 0) ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
            }, slug).catch(() => null);
            if (resPos) {
              await withTimeout(moveMouse(page, pos, resPos.x, resPos.y), 5000).catch(() => {});
              await sleep(rand(250, 600));
              const [navResp] = await Promise.all([
                page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => null),
                page.mouse.click(resPos.x, resPos.y).catch(() => null),
              ]);
              if (page.url().includes(slug)) {
                httpStatus = navResp ? navResp.status() : 200;
                clickedGoogle = true;
              }
            }
          }
        }
      } catch (_) {}
      if (!clickedGoogle) {
        // Fallback to direct visit (never spoof fake Google referrer; retry once if late Google redirect interrupts)
        let resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout }).catch(() => null);
        if (!resp || page.url().includes('google.com')) {
          await sleep(800);
          resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
        }
        httpStatus = resp ? resp.status() : null;
      }
    } else {
      const referer = buildRefererForSource(trafficSource, url);
      const gotoOpts = referer
        ? { waitUntil: 'domcontentloaded', timeout, referer }
        : { waitUntil: 'domcontentloaded', timeout };
      const resp = await page.goto(url, gotoOpts);
      httpStatus = resp ? resp.status() : null;
    }

    const BLOCKED = /just a moment|attention required|access denied|you have been blocked|verify you are human|are you a robot|captcha|\bforbidden\b|security check|\bnot found\b|\b40[0-9]\b|\b50[0-9]\b|\berror\b/i;
    for (let t = 0; t < 8; t++) {
      const probe = await page.evaluate(() => ({
        title: document.title,
        words: (document.body?.innerText || '').split(/\s+/).filter(Boolean).length,
      })).catch(() => ({ title: null, words: null }));
      title = probe.title;
      words = probe.words;
      if (words !== null && words >= 30 && (!title || !BLOCKED.test(title))) break;
      await sleep(1000);
    }
    await sleep(rand(2500, 4000));

    const acceptCookies = async () => {
      await page.evaluate(() => {
        const acceptRe = /^accept all$|^accept cookies$|^agree$|^allow all$/i;
        const btns = [...document.querySelectorAll('button')];
        const accept = btns.find(b => acceptRe.test((b.innerText || '').trim()));
        if (accept) accept.click();
        const closeBtn = btns.find(b => /^close$/i.test((b.innerText || '').trim()));
        if (closeBtn) closeBtn.click();
      }).catch(() => {});
    };
    await acceptCookies();

    if (process.env.SCREENSHOT) {
      const screenshotPath = path.join(__dirname, `screenshot-reader${i + 1}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});
      console.error(`[screenshot] saved ${screenshotPath}`);
    }

    if (httpStatus !== null && httpStatus >= 400) notReached = `HTTP ${httpStatus}`;
    else if (title && BLOCKED.test(title)) notReached = `block or error page ("${title}")`;
    else if (words !== null && words < 30) notReached = `almost empty page (${words} words)`;
    reached = !notReached;

    if (reached && words && words > 100) {
      const minStay = Math.min(120000, readerStay);
      readTime = Math.max(minStay, Math.min(readerStay, words * 240));
    }

    const readStart = Date.now();
    const clickAtRead = readStart + readTime * rand(0.45, 0.70);

    if (reached && willSkimFirst && readTime > 90000) {
      await sleep(rand(4000, 7000));
      const initInfo = await withTimeout(inspectViewport(page), 8000).catch(() => null);
      const skimDist = initInfo ? Math.min(initInfo.h * rand(0.28, 0.42), 2600) : 0;
      if (skimDist > 400) {
        for (let s = 0; s < 4; s++) {
          await withTimeout(smoothScroll(page, skimDist / 4), 10000).catch(() => {});
          await sleep(rand(600, 1400));
        }
        await sleep(rand(2000, 4000));
        await withTimeout(smoothScroll(page, -skimDist * rand(0.80, 0.95)), 12000).catch(() => {});
        scrollUps++;
        skimmed = true;
        await sleep(rand(2500, 5000));
      }
    }

    while (reached && Date.now() - readStart < readTime) {
      if (steps === 1) await withTimeout(acceptCookies(), 5000).catch(() => {});
      const info = await withTimeout(inspectViewport(page), 8000).catch(() => null);
      if (!info) break;
      const maxY = Math.max(1, info.h - info.vh);
      const progress = Math.min(1, info.y / maxY);

      if (Date.now() - readStart >= bounceAfterMs) {
        bounced = true;
        break;
      }

      if (progress >= 0.82) {
        scrolledToComments = true;
        const leftNow = readTime - (Date.now() - readStart);
        if (leftNow <= 12000) {
          await sleep(Math.max(2000, leftNow));
          break;
        }
        await sleep(rand(5000, 9000));
        const jumpUp = info.y * rand(0.35, 0.75);
        console.log(`[reader ${i + 1} | ${countryCode}/${trafficSource}] reached end with ${Math.round((readTime - (Date.now() - readStart)) / 1000)}s left — scrolling back up ${Math.round(jumpUp)}px to re-read`);
        await withTimeout(smoothScroll(page, -jumpUp), 18000).catch(() => {});
        scrollUps++;
        await sleep(rand(4000, 8000));
        continue;
      }

      if (willClick && !clicked && Date.now() >= clickAtRead) {
        const link = await withTimeout(pickInternalLink(page), 6000).catch(() => null);
        if (link) {
          const loc = page.locator('a[href^="/"]:visible').nth(link.i);
          try {
            await loc.scrollIntoViewIfNeeded({ timeout: 4000 });
            await loc.click({ timeout: 5000 });
            clicked = link.href;
            await sleep(1500);
          } catch (_) { clicked = 'click-failed'; }
        } else {
          clicked = 'no-link-found';
        }
        continue;
      }

      if (Math.random() < mySelectP) {
        const box = (info.codeBox && Math.random() < 0.4) ? info.codeBox : info.targetBox;
        if (box && box.y + box.h < info.vh - 80) {
          const didSelect = await withTimeout(selectTextInBox(page, pos, box), 8000).catch(() => false);
          if (didSelect) {
            textSelections++;
            await sleep(rand(400, 1100));
          }
        }
      }

      if (tabSwitches < maxTabSwitches && progress > 0.25 && progress < 0.75 && Math.random() < 0.08) {
        const hiddenMs = await simulateTabSwitch(page);
        readTime += hiddenMs;
        tabSwitches++;
      }

      const remainingTimeMs = Math.max(8000, readTime - (Date.now() - readStart));
      const estStepMs = 9500;
      const remainingSteps = Math.max(1, remainingTimeMs / estStepMs);
      const targetBottomY = maxY * 0.84;
      const remainingY = Math.max(250, targetBottomY - info.y);
      const idealStepY = clamp(remainingY / remainingSteps, 260, 1100);

      const goUp = info.y > 450 && Math.random() < scrollUpP;
      if (goUp) {
        await withTimeout(smoothScroll(page, -rand(90, 220)), 10000).catch(() => {});
        scrollUps++;
      } else if (Math.random() < keyboardP) {
        if (Math.random() < 0.65) {
          const presses = Math.floor(rand(5, 11));
          for (let k = 0; k < presses; k++) {
            await withTimeout(page.keyboard.press('ArrowDown'), 3000).catch(() => {});
            await sleep(rand(70, 150));
          }
        } else {
          await withTimeout(page.keyboard.press('PageDown'), 3000).catch(() => {});
        }
      } else {
        const stepDelta = idealStepY * rand(0.70, 1.30);
        await withTimeout(smoothScroll(page, stepDelta), 12000).catch(() => {});
      }
      steps++;

      if (Math.random() < 0.28) {
        const box = info.targetBox || { x: info.vw * 0.25, y: info.vh * 0.25, w: info.vw * 0.5, h: info.vh * 0.4 };
        const mx = clamp(box.x + rand(-40, box.w + 40), 50, info.vw - 50);
        const my = clamp(box.y + rand(0, box.h), 70, info.vh - 90);
        await withTimeout(moveMouse(page, pos, mx, my), 6000).catch(() => {});
      }

      const after = await withTimeout(inspectViewport(page), 8000).catch(() => info);
      const p2 = Math.min(1, after.y / Math.max(1, after.h - after.vh));

      // Occasional code-block hover / copy-button micro-interaction
      if (!willBounce && Math.random() < 0.08) {
        const codeAction = await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('pre button, .copy-code-button, button[aria-label*="copy" i]'))
            .find((b) => { const r = b.getBoundingClientRect(); return r.top > 60 && r.bottom < window.innerHeight - 60 && r.width > 0; });
          if (btn) {
            const r = btn.getBoundingClientRect();
            return { type: 'copy', x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
          const pre = Array.from(document.querySelectorAll('pre code, pre'))
            .find((el) => { const r = el.getBoundingClientRect(); return r.top > 60 && r.bottom < window.innerHeight - 60 && r.height > 40; });
          if (pre) {
            const r = pre.getBoundingClientRect();
            return { type: 'hover', x: r.left + Math.min(120, r.width * 0.35), y: r.top + Math.min(60, r.height * 0.4) };
          }
          return null;
        }).catch(() => null);
        if (codeAction) {
          await withTimeout(moveMouse(page, pos, codeAction.x, codeAction.y), 5000).catch(() => {});
          if (codeAction.type === 'copy' && Math.random() < 0.6) {
            await page.mouse.click(codeAction.x, codeAction.y).catch(() => {});
          }
          await sleep(rand(400, 1200));
        }
      }

      const elapsedSec = Math.round((Date.now() - readStart) / 1000);
      const totalSec = Math.round(readTime / 1000);
      console.log(`[reader ${i + 1} | ${countryCode}/${trafficSource}] step ${steps} | scroll ${Math.round(p2 * 100)}% (${Math.round(after.y)}/${Math.round(after.h - after.vh)}px) | ${elapsedSec}s/${totalSec}s`);
      const leftMs = Math.max(0, readTime - (Date.now() - readStart));
      await sleep(Math.min(computePauseMs(p2, after, domBonusP), leftMs));
    }

    if (reached && !bounced && Math.random() < secondProb) {
      const referer = page.url();
      let nextTarget = secondUrl;
      if (!nextTarget) {
        const picked = await withTimeout(pickInternalLink(page), 5000).catch(() => null);
        if (picked?.href) {
          try { nextTarget = new URL(picked.href, referer).href; } catch (_) {}
        }
      }
      if (nextTarget) {
        await sleep(rand(2000, 4500));
        await page.goto(nextTarget, { waitUntil: 'domcontentloaded', timeout, referer }).catch(() => {});
        await sleep(rand(1500, 3000));
        const secondDuration = rand(25000, 55000);
        const secondStart = Date.now();
        while (Date.now() - secondStart < secondDuration) {
          await withTimeout(smoothScroll(page, rand(140, 320)), 10000).catch(() => {});
          await sleep(rand(4000, 8000));
        }
        secondVisit = true;
      }
    }

    if (reached && page) {
      await withTimeout(moveMouse(page, pos, rand(250, 750), rand(10, 35)), 5000).catch(() => {});
      await sleep(rand(400, 900));
      await withTimeout(page.evaluate(() => {
        try {
          Object.defineProperty(document, 'hidden', { value: true, configurable: true, writable: true });
          Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true, writable: true });
          document.dispatchEvent(new Event('visibilitychange'));
          window.dispatchEvent(new Event('pagehide'));
        } catch (_) {}
      }), 5000).catch(() => {});
      await sleep(1200);
    }
  } catch (e) {
    status = 'error: ' + e.message.split('\n')[0];
  }

  const seconds = Math.round((Date.now() - start) / 1000);
  const webdriver = page ? await withTimeout(page.evaluate(() => navigator.webdriver), 3000).catch(() => null) : null;
  let finalPath = null;
  if (page) try { finalPath = new URL(page.url()).pathname; } catch (_) {}
  if (reached && context) {
    try {
      const state = await withTimeout(context.storageState(), 5000);
      saveProfile(profile?.file, countryCode, sessionOs, isMobile, state);
    } catch (_) {}
  }
  if (profile?.file) inUseProfiles.delete(profile.file);
  if (context) await withTimeout(context.close(), 4000).catch(() => {});
  if (browser) await withTimeout(browser.close(), 5000).catch(() => {});

  const result = {
    label, reader: i + 1, country: countryCode, traffic: trafficSource, proxyPool, returning, isMobile,
    startedAt, seconds, status, webdriver,
    reached, notReached, httpStatus, title, words,
    bounced, skimmed, scrolledToComments, secondVisit,
    steps, scrollUps, textSelections, tabSwitches, clicked, finalPath,
    trackedRequests: tracked.length, tracked: [...new Set(tracked)],
  };
  console.log(`✓ [done ${i + 1}/${readers} | ${countryCode}/${trafficSource}/${proxyPool}${isMobile ? '/mob' : '/desk'}${returning ? '/ret' : '/new'}] status=${status}${bounced ? ' (bounced)' : ''} | steps=${steps} (${scrollUps} up) | sel=${textSelections} | beacons=${tracked.length} | ${seconds}s`);
  console.log(JSON.stringify(result));
  return result;
}

function buildOrganicLaunchSchedule(totalReaders, windowMs) {
  if (windowMs <= 0 || totalReaders <= 1) return new Array(totalReaders).fill(0);
  // Base: evenly-spaced slots guarantee full window coverage.
  // Organic noise + clustering give natural variation within that guarantee.
  const slotMs = windowMs / totalReaders;
  const offsets = [];
  let prevOffset = 0;
  for (let i = 0; i < totalReaders; i++) {
    const base = i * slotMs;
    let offset;
    if (i > 0 && Math.random() < 0.25) {
      // Cluster near previous reader (10s - 90s apart)
      offset = prevOffset + rand(10000, 90000);
    } else if (i > 0 && Math.random() < 0.08) {
      // Micro-burst: land close right after previous
      offset = prevOffset + rand(3000, 20000);
    } else {
      // Organic jitter: ±50% of one slot around the base position
      offset = base + (Math.random() - 0.5) * slotMs;
    }
    offsets.push(Math.round(clamp(offset, 0, windowMs)));
    prevOffset = offset;
  }
  offsets.sort((a, b) => a - b);
  offsets[0] = Math.min(offsets[0], Math.round(rand(0, 8000)));
  return offsets;
}

(async () => {
  const { Camoufox } = await import('camoufox-js');
  const trafficItems = getTrafficItems();
  const spreadMinutes = Math.max(0, parseFloat(process.env.SPREAD_MINUTES || '0'));
  const launchWindowMs = spreadMinutes > 0
    ? Math.max(0, spreadMinutes * 60 * 1000 - stay)
    : 0;
  const launchOffsetsMs = buildOrganicLaunchSchedule(readers, launchWindowMs);
  const batchStart = Date.now();

  let cursor = 0;
  async function worker() {
    while (cursor < readers) {
      const idx = cursor++;
      if (launchWindowMs > 0 && readers > 1) {
        const waitMs = Math.max(0, launchOffsetsMs[idx] - (Date.now() - batchStart));
        if (waitMs > 0) await sleep(waitMs);
      }
      const traffic = pickWeighted(trafficItems);
      // Evaluate circadian time-of-day weights live at the moment each reader launches
      const country = pickWeighted(getCountryItems());
      await readerRun(Camoufox, idx, traffic, country);
      if (cursor < readers && launchWindowMs === 0) {
        // Brief random gap before launching next reader in fast mode
        await sleep(rand(3000, 9000));
      }
    }
  }

  const workerCount = Math.min(concurrency, readers);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  process.exit(0);
})();
