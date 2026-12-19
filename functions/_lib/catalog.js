import * as it from './innertube.js';
import { readCache, writeCache } from './db.js';

const WEEK = 7 * 24 * 3600;
const SIX_HOURS = 6 * 3600;

const COUNTRY_NAMES = {
  US: 'United States', GB: 'United Kingdom', PH: 'Philippines', CA: 'Canada',
  AU: 'Australia', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy',
  NL: 'Netherlands', BR: 'Brazil', MX: 'Mexico', JP: 'Japan', KR: 'South Korea',
  IN: 'India', ID: 'Indonesia', MY: 'Malaysia', SG: 'Singapore', TH: 'Thailand',
  VN: 'Vietnam', AE: 'United Arab Emirates', SA: 'Saudi Arabia', CN: 'China',
  HK: 'Hong Kong, China', TW: 'Taiwan, China', MO: 'Macao, China',
  NZ: 'New Zealand', IE: 'Ireland',
  SE: 'Sweden', NO: 'Norway', DK: 'Denmark', FI: 'Finland', PL: 'Poland',
  PT: 'Portugal', CH: 'Switzerland', AT: 'Austria', BE: 'Belgium',
  AR: 'Argentina', CL: 'Chile', CO: 'Colombia', PE: 'Peru', ZA: 'South Africa',
  NG: 'Nigeria', EG: 'Egypt', TR: 'Turkey', IL: 'Israel', PK: 'Pakistan',
  BD: 'Bangladesh', LK: 'Sri Lanka', KH: 'Cambodia', MM: 'Myanmar', NP: 'Nepal',
};

let displayNames = null;
try {
  displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
} catch {}

export function regionName(cc) {
  if (!cc || cc === 'GLOBAL') return 'Worldwide';
  if (COUNTRY_NAMES[cc]) return COUNTRY_NAMES[cc];
  try {
    return displayNames?.of(cc) || cc;
  } catch {
    return cc;
  }
}

// Typing a place asks "what is playing there", not "which track is spelled
// like this": "hongkong" answered with thirty recordings called Hongkong by
// artists nobody there has heard of. A place name now opens that market's own
// feed, where the tracks are the ones people are actually streaming.
const REGION_ALIASES = {
  hk: 'HK', hongkong: 'HK', kowloon: 'HK',
  uk: 'GB', gb: 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB',
  uae: 'AE', dubai: 'AE', emirates: 'AE',
  korea: 'KR', southkorea: 'KR', kpop: 'KR',
  pinoy: 'PH', opm: 'PH',
  macau: 'MO', macao: 'MO',
};

const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

let regionIndex = null;

function regions() {
  if (regionIndex) return regionIndex;
  const map = new Map();
  for (const [cc, name] of Object.entries(COUNTRY_NAMES)) {
    // "Hong Kong, China" is typed "hongkong", and sometimes with the suffix.
    map.set(squash(String(name).split(',')[0]), cc);
    map.set(squash(name), cc);
  }
  for (const [alias, cc] of Object.entries(REGION_ALIASES)) map.set(alias, cc);
  regionIndex = map;
  return map;
}

/** The market a query names, or '' when it names anything else. */
export function regionForQuery(query) {
  const key = squash(query);
  if (!key) return '';
  return regions().get(key) || '';
}

/** What is playing in that market right now, filling the cache if it is cold. */
export async function trendingFor(env, cc) {
  const home = it.getRegion();
  try {
    const cat = await getCatalog(env, cc);
    const cached = cat.trending?.tracks || [];
    if (cached.length) return cached;

    await warmCatalog(env, cat, cc);
    const warmed = await getCatalog(env, cc);
    return warmed.trending?.tracks || [];
  } finally {
    // The market is a module-level in the client; the next request in this
    // isolate belongs to whoever is listening, not to the place just searched.
    it.setRegion(home);
  }
}

const cacheKey = (cc) => `catalog:v3:${cc}`;

async function fetchArtists(cc = 'GLOBAL') {
  const [country, kworb] = await Promise.all([
    it.chartArtists(cc).catch(() => []),
    it.kworbNames(120).catch(() => []),
  ]);

  const seen = new Set(country.map((a) => a.name.toLowerCase()));
  const global = [];
  for (const name of kworb) {
    const k = name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    global.push({ name, thumb: '', browseId: '' });
    if (global.length >= 120) break;
  }

  const degraded = global.length === 0;
  if (degraded) {
    for (const name of it.FALLBACK_ARTISTS) {
      const k = name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      global.push({ name, thumb: '', browseId: '' });
    }
  }

  if (degraded && global.length === 0) {
    throw new Error('artist fetch returned nothing');
  }

  return { value: { country, global }, ttl: degraded ? 3600 : WEEK };
}

const fresh = (section, now) => (section && section.exp > now ? section.value : null);

const memo = new Map();
const MEMO_SEC = 15;

export async function getCatalog(env, cc = 'GLOBAL') {
  const now = Date.now() / 1000;
  const hit = memo.get(cc);
  if (hit && now - hit.at < MEMO_SEC) return hit.value;

  const row = await readCache(env, cacheKey(cc));
  const data = row?.value || {};

  const artists = fresh(data.artists, now);
  const trending = fresh(data.trending, now);

  // YouTube Music reads the market from a module-level variable, so it is set
  // per request — the catalogue itself is cached per country below.
  if (cc !== 'GLOBAL') it.setRegion(cc);

  const value = {
    cc,
    name: regionName(cc),
    artists,
    trending,
    data,
    stale: !artists || !trending,
  };
  memo.set(cc, { at: now, value });
  return value;
}

export async function warmCatalog(env, cat, cc = 'GLOBAL') {
  const now = Date.now() / 1000;
  const data = { ...(cat?.data || {}) };

  try {
    if (!cat?.artists) {
      const a = await fetchArtists(cc);
      data.artists = { value: a.value, exp: now + a.ttl };
    }
    if (!cat?.trending) {
      const tracks = await it.homeFeed(cc).catch(() => []);
      data.trending = { value: { tracks, country: regionName(cc) }, exp: now + SIX_HOURS };
    }
    await writeCache(env, cacheKey(cc), data, now + WEEK);
    memo.delete(cc);
    return true;
  } catch (e) {
    console.error('[catalog] warm failed', e?.message || e);
    return false;
  }
}

export async function resolveArtistThumb(env, name) {
  if (!name) return '';
  const key = `thumb:${name.toLowerCase()}`;
  const row = await readCache(env, key);
  if (row && row.expiresAt > Date.now() / 1000) return row.value;

  const url = await it.artistArt(name).catch(() => '');
  await writeCache(env, key, url || '', Date.now() / 1000 + (url ? WEEK : 3600));
  return url;
}

const durations = new Map();
const loudness = new Map();

export function noteDuration(videoId, sec) {
  if (videoId && sec > 0) durations.set(videoId, sec);
}

export function noteLoudness(videoId, db) {
  if (videoId && Number.isFinite(db)) loudness.set(videoId, db);
}

export function loudnessOf(videoId) {
  return loudness.get(videoId);
}

export function withDur(t) {
  if (!t) return null;
  const d = durations.get(t.videoId);
  if (d && !t.durationSec) return { ...t, durationSec: d };
  return t;
}
