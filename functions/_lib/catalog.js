// Shared catalogue: the chart, the region and the home feed.
//
// Stored as ONE row in D1 rather than in the Cache API. The Cache API is
// per-colo and is not reliably shared between requests, so anything that must
// survive a request boundary lives in the database.
//
// This data is deliberately NOT part of the polled snapshot: the artist list is
// ~40 KB, and sending it every 1.5 s would be absurd. The client fetches it once
// from /api/catalog and keeps it.

import * as it from './innertube.js';
import { readCache, writeCache } from './db.js';

// Versioned on purpose: the row lives for a week, so a change to what this
// function produces would otherwise stay invisible until the TTL expired. Bump
// the suffix whenever the shape or the limits change.
const KEY = 'catalog:v2';
const WEEK = 7 * 24 * 3600;
const DAY = 24 * 3600;
const SIX_HOURS = 6 * 3600;

// ---- region ----------------------------------------------------------------

const COUNTRY_NAMES = {
  US: 'United States', GB: 'United Kingdom', PH: 'Philippines', CA: 'Canada',
  AU: 'Australia', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy',
  NL: 'Netherlands', BR: 'Brazil', MX: 'Mexico', JP: 'Japan', KR: 'South Korea',
  IN: 'India', ID: 'Indonesia', MY: 'Malaysia', SG: 'Singapore', TH: 'Thailand',
  VN: 'Vietnam', AE: 'United Arab Emirates', SA: 'Saudi Arabia', CN: 'China',
};

async function fetchText(url, timeout = 2500) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(String(res.status));
  return res.text();
}

// The country is a LABEL and a cache key only - YouTube personalises the chart
// by egress IP, so it is never a request parameter.
async function resolveRegion() {
  let code = '';
  let name = '';

  try {
    const body = await fetchText('https://www.cloudflare.com/cdn-cgi/trace');
    const m = /^loc=([A-Z]{2})$/m.exec(body);
    if (m) code = m[1];
  } catch {}

  if (!code) {
    try {
      const j = JSON.parse(await fetchText('https://api.country.is/'));
      if (/^[A-Za-z]{2}$/.test(j?.country || '')) code = j.country.toUpperCase();
    } catch {}
  }

  if (!code) {
    try {
      const j = JSON.parse(await fetchText('https://ipwho.is/'));
      if (j?.success !== false && /^[A-Za-z]{2}$/.test(j?.country_code || '')) {
        code = j.country_code.toUpperCase();
        name = j.country || '';
      }
    } catch {}
  }

  if (!code) {
    try {
      const j = JSON.parse(await fetchText('http://ip-api.com/json/?fields=status,country,countryCode'));
      if (j?.status === 'success') {
        code = String(j.countryCode || '').toUpperCase();
        name = j.country || '';
      }
    } catch {}
  }

  if (!code) {
    const locale = (Intl.DateTimeFormat().resolvedOptions().locale || '').split('-')[1];
    if (locale) code = locale.toUpperCase();
  }

  return code
    ? { code, name: name || COUNTRY_NAMES[code] || code }
    : { code: 'GLOBAL', name: 'Worldwide' };
}

// ---- artists ---------------------------------------------------------------

// 40 from the YouTube chart plus up to 120 global names from kworb's Spotify
// totals. The tiles lazy-load their artwork, so a long list costs nothing until
// it is actually scrolled — the cap is only about how much scrolling is useful.
// kworb is a third-party HTML scrape and does fail; an empty Global tab is worse
// than a generic one, so a failed scrape falls back to a curated list and is
// cached for an hour instead of a week, so it retries soon.
async function fetchArtists() {
  const [country, kworb] = await Promise.all([
    it.chartArtists().catch(() => []),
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
    // Nothing at all came back. Do not pretend this is a valid catalogue.
    throw new Error('artist fetch returned nothing');
  }

  return { value: { country, global }, ttl: degraded ? 3600 : WEEK };
}

// ---- read / warm -----------------------------------------------------------

const fresh = (section, now) => (section && section.exp > now ? section.value : null);

// One D1 row, one read. Returns whatever is still valid plus the raw document
// so the caller can hand it back to warmCatalog without a second read.
//
// Memoised per isolate for a few seconds. The row is ~40 KB of JSON and changes
// about once a week, but it was read and parsed on EVERY command — including a
// tab switch, which needs none of it. A burst of clicks now costs one read
// instead of one per click.
let memo = null;
const MEMO_SEC = 15;

export async function getCatalog(env) {
  const now = Date.now() / 1000;
  if (memo && now - memo.at < MEMO_SEC) return memo.value;

  const row = await readCache(env, KEY);
  const data = row?.value || {};

  const region = fresh(data.region, now);
  const artists = fresh(data.artists, now);
  const trending = fresh(data.trending, now);

  if (region?.code) it.setRegion(region.code);

  const value = { region, artists, trending, data, stale: !region || !artists || !trending };
  memo = { at: now, value };
  return value;
}

// Fills only the sections that are missing or expired, then writes the row back
// once. Concurrent warms simply overwrite each other with equivalent data.
export async function warmCatalog(env, snap) {
  const now = Date.now() / 1000;
  const data = { ...(snap?.data || {}) };

  try {
    if (!snap?.region) {
      data.region = { value: await resolveRegion(), exp: now + DAY };
    }
    if (!snap?.artists) {
      const a = await fetchArtists();
      data.artists = { value: a.value, exp: now + a.ttl };
    }
    if (!snap?.trending) {
      const tracks = await it.homeFeed().catch(() => []);
      const country = data.region?.value?.name || 'Worldwide';
      data.trending = { value: { tracks, country }, exp: now + SIX_HOURS };
    }
    await writeCache(env, KEY, data, now + WEEK);
    memo = null; // the next read must see what was just written
    return true;
  } catch (e) {
    console.error('[catalog] warm failed', e?.message || e);
    return false;
  }
}

// ---- artist artwork --------------------------------------------------------
// One iTunes lookup per tile, cached per name. Doing it here rather than during
// the artist fetch keeps that fetch at two subrequests instead of sixty.

export async function resolveArtistThumb(env, name) {
  if (!name) return '';
  const key = `thumb:${name.toLowerCase()}`;
  const row = await readCache(env, key);
  if (row && row.expiresAt > Date.now() / 1000) return row.value;

  const url = await it.artistArt(name).catch(() => '');
  // A hit is good for a week; a miss only for an hour. Caching a miss for a
  // week made every failed tile permanently blank.
  await writeCache(env, key, url || '', Date.now() / 1000 + (url ? WEEK : 3600));
  return url;
}

// ---- per-track metadata ----------------------------------------------------
// Best-effort and isolate-local. Workers cannot keep this across requests, so a
// cold isolate forgets it; the /player resolve fills it in again on the next
// play. It only ever affects whether a duration shows as "—".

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
