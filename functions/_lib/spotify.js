import * as it from './innertube.js';
import { readCache, writeCache } from './db.js';

/**
 * What a country is actually streaming, from Spotify's own charts.
 *
 * YouTube's search answers "which uploads spell this word", which is how a
 * search for a place came back with a hundred travel videos and no music
 * anyone listens to. Spotify's daily and all-time charts per market say what
 * people in that market play, and kworb publishes them as plain tables. Those
 * rows are resolved to playable YouTube tracks once per market and cached, so
 * a search can put the real thing at the top instead of another spelling.
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REFRESH_SEC = 6 * 3600;
const MAX_TRACKS = 30;

const ENTITIES = {
  '&amp;': '&',
  '&quot;': '"',
  '&#039;': "'",
  '&#39;': "'",
  '&apos;': "'",
  '&lt;': '<',
  '&gt;': '>',
};

const text = (html) =>
  String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, (match) => ENTITIES[match.toLowerCase()] || ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** "Artist - Title" plus the streams column, straight out of the chart table. */
export function parseChart(html, limit = 40) {
  const rows = String(html || '').match(/<tr>[\s\S]*?<\/tr>/g) || [];
  const out = [];
  for (const row of rows) {
    const cells = row.match(/<td[^>]*>[\s\S]*?<\/td>/g) || [];
    if (cells.length < 7) continue;

    const label = text(cells[2]);
    const split = label.indexOf(' - ');
    if (split < 1) continue;

    const artist = label.slice(0, split).trim();
    const title = label.slice(split + 3).trim();
    if (!artist || !title) continue;

    const streams = Number(text(cells[6]).replace(/[^\d]/g, '')) || 0;
    out.push({ position: out.length + 1, artist, title, streams });
    if (out.length >= limit) break;
  }
  return out;
}

async function fetchChart(cc, kind) {
  const url = `https://kworb.net/spotify/country/${String(cc).toLowerCase()}_${kind}.html`;
  const res = await fetch(url, {
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`kworb ${cc} ${kind} -> HTTP ${res.status}`);
  return res.text();
}

/** The rows of a market's daily chart, falling back to worldwide. */
async function chartRows(cc) {
  const markets = cc && cc !== 'GLOBAL' ? [cc, 'global'] : ['global'];
  for (const market of markets) {
    try {
      const rows = parseChart(await fetchChart(market, 'daily'));
      if (rows.length) return { market, rows };
    } catch (error) {
      console.error('[spotify] chart failed', market, error?.message || error);
    }
  }
  return { market: '', rows: [] };
}

async function resolve(rows, limit) {
  const picked = rows.slice(0, limit);
  // Six at a time: thirty searches at once is how a client gets itself
  // throttled, and the whole point of this cache is to ask once.
  const found = [];
  for (let i = 0; i < picked.length; i += 6) {
    const chunk = picked.slice(i, i + 6);
    const part = await Promise.all(
      chunk.map((row) => it.findSongVersion(row.title, row.artist).catch(() => null)),
    );
    found.push(...part);
  }

  const out = [];
  const seen = new Set();
  found.forEach((track, index) => {
    if (!track || !track.videoId || seen.has(track.videoId)) return;
    seen.add(track.videoId);
    out.push({
      ...track,
      // The chart position is what makes this different from every other
      // upload with the same name, so it travels with the track.
      chart: picked[index].position,
      streams: picked[index].streams,
      plays: `#${picked[index].position} on Spotify`,
    });
  });
  return out;
}

const tasteKey = (cc) => `taste:v2:${cc || 'GLOBAL'}`;

/** What is already known about a market, without asking anybody anything. */
export async function readTaste(env, cc, limit = MAX_TRACKS) {
  const row = await readCache(env, tasteKey(cc));
  if (row && row.expiresAt > Date.now() / 1000 && Array.isArray(row.value?.tracks)) {
    return row.value.tracks.slice(0, limit);
  }
  return [];
}

/**
 * Playable tracks in the order that market is streaming them.
 *
 * Resolving thirty chart rows is thirty searches, which is a background job
 * and not something a person waits for: a search reads the cache through
 * readTaste() and this fills it out of the way.
 */
export async function tasteTracks(env, cc, limit = MAX_TRACKS) {
  const key = tasteKey(cc);
  const now = Date.now() / 1000;

  const row = await readCache(env, key);
  if (row && row.expiresAt > now && Array.isArray(row.value?.tracks) && row.value.tracks.length) {
    return row.value.tracks.slice(0, limit);
  }

  const { market, rows } = await chartRows(cc);
  if (!rows.length) return row?.value?.tracks?.slice(0, limit) || [];

  const tracks = await resolve(rows, MAX_TRACKS);
  if (tracks.length) {
    await writeCache(env, key, { market, tracks, at: new Date().toISOString() }, now + REFRESH_SEC);
  }
  return tracks.slice(0, limit);
}
