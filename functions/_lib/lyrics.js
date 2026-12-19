import { classifyLyrics, bestDurationIdx, cleanQueryTitle, cleanQueryArtist } from './core.js';
import { readCache, writeCache } from './db.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MISS_TTL_SEC = 24 * 60 * 60;
const HIT_TTL_SEC = 30 * 24 * 60 * 60;

const NAMES = {
  lyricsplus: 'LyricsPlus',
  lrclib: 'LRCLIB',
  boidu: 'Boidu',
  netease: 'NetEase',
  qq: 'QQ Music',
  kugou: 'KuGou',
};

async function req(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'user-agent': UA, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(opts.timeout || 4000),
  });
  return { status: res.status, text: await res.text() };
}

async function json(url, opts) {
  const r = await req(url, opts);
  if (r.status !== 200 || !r.text) return null;
  try { return JSON.parse(r.text); } catch { return null; }
}

const b64 = (s) => {
  const bin = atob(String(s || '').replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

async function cacheGet(env, key) {
  const row = await readCache(env, key);
  if (!row) return null;
  if (row.expiresAt <= Date.now() / 1000) return null;
  return row.value;
}

async function cachePut(env, key, value, ttl) {
  try {
    await writeCache(env, key, value, Date.now() / 1000 + ttl);
  } catch {}
}

async function lyricsplus(t) {
  const title = cleanQueryTitle(t.title);
  let url =
    `https://lyricsplus.binimum.org/v2/lyrics/get?title=${encodeURIComponent(title)}` +
    `&artist=${encodeURIComponent(t.artist)}`;
  if (t.album) url += `&album=${encodeURIComponent(t.album)}`;
  if (t.durationSec > 0) url += `&duration=${t.durationSec}`;

  const d = await json(url);
  if (!d || !Array.isArray(d.lyrics) || !d.lyrics.length) return { kind: 0 };

  const total = d?.metadata?.total_duration;
  if (t.durationSec > 0 && typeof total === 'number' && Math.abs(total - t.durationSec) > 5) {
    return { kind: 0 };
  }

  const lines = [];
  for (const l of d.lyrics) {
    const text = String(l?.text || '').trim();
    const ms = Number(l?.time);
    if (!text || !Number.isFinite(ms) || ms < 0) continue;
    lines.push({ t: ms / 1000, text });
  }
  if (!lines.length) return { kind: 0 };
  lines.sort((a, b) => a.t - b.t);
  return { kind: 2, lines };
}

// A title-only search returns every singer who ever covered the song. Keep the
// rows whose artist shares a word with ours, which is as much as two catalogues
// ever agree on.
function artistMatches(rows, artist) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const words = new Set(
    String(artist || '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 2),
  );
  if (!words.size) return [];
  return rows.filter((row) => {
    const have = String(row?.artistName || '').toLowerCase().split(/[^\p{L}\p{N}]+/u);
    return have.some((w) => words.has(w));
  });
}

async function lrclib(t) {
  const artist = encodeURIComponent(t.artist);
  const title = encodeURIComponent(t.title);
  const dur = t.durationSec > 0 ? `&duration=${t.durationSec}` : '';

  const parse = (d) => {
    if (!d || typeof d !== 'object') return { kind: 0 };
    if (d.instrumental) return { kind: 3 };
    const synced = classifyLyrics(d.syncedLyrics || '', true);
    if (synced.kind === 2) return { kind: 2, lines: synced.lines };
    if (d.plainLyrics) {
      const plain = classifyLyrics(d.plainLyrics, false);
      if (plain.kind >= 1) return { kind: 1, plain: plain.plain };
    }
    return { kind: 0 };
  };

  const [exact, bare, list, loose] = await Promise.all([
    json(`https://lrclib.net/api/get?artist_name=${artist}&track_name=${title}${dur}`),
    json(`https://lrclib.net/api/get?artist_name=${artist}&track_name=${title}`),
    json(`https://lrclib.net/api/search?track_name=${title}&artist_name=${artist}`),
    // Last resort: the same title under a name the catalogue spells differently.
    json(`https://lrclib.net/api/search?track_name=${title}`),
  ]);

  let plain = '';
  const take = (d) => {
    const r = parse(d);
    if (r.kind === 3 || r.kind === 2) return r;
    if (r.kind === 1 && !plain) plain = r.plain;
    return null;
  };

  for (const d of [exact, bare]) {
    const hit = take(d);
    if (hit) return hit;
  }

  const entries = Array.isArray(list) && list.length ? list : artistMatches(loose, t.artist);

  if (Array.isArray(entries) && entries.length) {
    const idx = bestDurationIdx(t.durationSec, entries.map((x) => Number(x?.duration ?? -1)));
    if (idx >= 0) {
      const hit = take(entries[idx]);
      if (hit && hit.kind === 2) return hit;
    }
    // The uploads of one song disagree about how long it is — a single edit
    // runs 235 s, its remaster 268 s — and the exact-duration entry is often
    // the one with no timecodes. Walk the rest by closeness and take the first
    // entry that is actually timed.
    const ordered = [...entries].sort(
      (a, b) =>
        Math.abs(Number(a?.duration ?? -1) - t.durationSec) -
        Math.abs(Number(b?.duration ?? -1) - t.durationSec),
    );
    for (const entry of ordered) {
      const hit = take(entry);
      if (hit && (hit.kind === 2 || hit.kind === 3)) return hit;
    }
  }
  return plain ? { kind: 1, plain } : { kind: 0 };
}

async function boidu(t) {
  if (!(t.durationSec > 0)) return { kind: 0 };
  const base =
    `https://lyrics-api.boidu.dev/getLyrics?s=${encodeURIComponent(t.title)}` +
    `&a=${encodeURIComponent(t.artist)}&d=${t.durationSec}`;

  let d = t.album ? await json(`${base}&al=${encodeURIComponent(t.album)}`) : null;
  if (!d) d = await json(base);
  if (!d || typeof d !== 'object') return { kind: 0 };

  let plain = '';
  for (const key of ['ttml', 'syncedLyrics', 'lyrics', 'lrc']) {
    let text = d[key];
    if (Array.isArray(text)) text = text.filter(Boolean).join('\n');
    if (typeof text !== 'string' || !text.trim()) continue;
    const r = classifyLyrics(text, key !== 'lyrics');
    if (r.kind === 2) return { kind: 2, lines: r.lines };
    if (r.kind === 1 && !plain) plain = r.plain;
  }
  return plain ? { kind: 1, plain } : { kind: 0 };
}

async function netease(t) {
  const form = new URLSearchParams({ s: `${t.title} ${t.artist}`, type: '1', limit: '8', offset: '0' });
  const search = await json('https://music.163.com/api/search/get/web', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', referer: 'https://music.163.com/' },
    body: form.toString(),
  });
  const songs = search?.result?.songs;
  if (!Array.isArray(songs) || !songs.length) return { kind: 0 };

  const idx = bestDurationIdx(t.durationSec, songs.map((s) => (Number(s?.duration) || 0) / 1000));
  const song = songs[idx >= 0 ? idx : 0];
  if (!song?.id) return { kind: 0 };

  const lyr = await json(`https://music.163.com/api/song/lyric?id=${song.id}&lv=-1&kv=-1&tv=-1`, {
    headers: { referer: 'https://music.163.com/' },
  });
  const raw = lyr?.lrc?.lyric || '';
  if (!raw) return { kind: 0 };
  const r = classifyLyrics(raw, true);
  return r.kind === 2 ? { kind: 2, lines: r.lines } : { kind: 0 };
}

async function qq(t) {
  const search = await json(
    `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(`${t.title} ${t.artist}`)}` +
    `&format=json&n=8&p=1&cr=1&t=0`,
    { headers: { referer: 'https://y.qq.com/' } },
  );
  const list = search?.data?.song?.list;
  if (!Array.isArray(list) || !list.length) return { kind: 0 };

  const idx = bestDurationIdx(t.durationSec, list.map((s) => Number(s?.interval ?? -1)));
  const song = list[idx >= 0 ? idx : 0];
  if (!song?.songmid) return { kind: 0 };

  const d = await json(
    `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${song.songmid}` +
    `&format=json&nobase64=1&g_tk=5381`,
    { headers: { referer: 'https://y.qq.com/' } },
  );
  let raw = d?.lyric || '';
  if (!raw) return { kind: 0 };
  raw = raw
    .replace(/&#58;/g, ':').replace(/&#10;/g, '\n').replace(/&#13;/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'");
  const r = classifyLyrics(raw, true);
  return r.kind === 2 ? { kind: 2, lines: r.lines } : { kind: 0 };
}

async function kugou(t) {
  const search = await json(
    `https://mobilecdn.kugou.com/api/v3/search/song?keyword=${encodeURIComponent(`${t.title} ${t.artist}`)}` +
    `&page=1&pagesize=8&showtype=1`,
  );
  const info = search?.data?.info;
  if (!Array.isArray(info) || !info.length) return { kind: 0 };

  const idx = bestDurationIdx(t.durationSec, info.map((s) => Number(s?.duration ?? -1)));
  const song = info[idx >= 0 ? idx : 0];
  if (!song?.hash) return { kind: 0 };

  const cand = await json(
    `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=` +
    `${encodeURIComponent(`${t.title} ${t.artist}`)}&duration=${song.duration || ''}&hash=${song.hash}`,
  );
  const c = cand?.candidates?.[0];
  if (!c?.id || !c?.accesskey) return { kind: 0 };

  const dl = await json(
    `https://lyrics.kugou.com/download?ver=1&client=pc&id=${c.id}&accesskey=${encodeURIComponent(c.accesskey)}` +
    `&fmt=lrc&charset=utf8`,
  );
  if (!dl?.content) return { kind: 0 };
  const r = classifyLyrics(b64(dl.content), true);
  return r.kind === 2 ? { kind: 2, lines: r.lines } : { kind: 0 };
}

export const SOURCES = [
  { id: 'lyricsplus', name: 'LyricsPlus', note: 'synced, widest coverage' },
  { id: 'lrclib', name: 'LRCLIB', note: 'synced, strong on western releases' },
  { id: 'boidu', name: 'Boidu', note: 'synced, needs a duration' },
  { id: 'netease', name: 'NetEase', note: 'synced, strong on asian catalogues' },
  { id: 'qq', name: 'QQ Music', note: 'synced, chinese catalogue' },
  { id: 'kugou', name: 'KuGou', note: 'synced, chinese catalogue' },
];

export const DEFAULT_ORDER = SOURCES.map((s) => s.id);

const PROVIDERS = { lyricsplus, lrclib, boidu, netease, qq, kugou };

const SOURCE_IDS = new Set(DEFAULT_ORDER);

export function sanitizeSources(list) {
  if (!Array.isArray(list)) return DEFAULT_ORDER.slice();
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const id = String(raw || '');
    if (!SOURCE_IDS.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length ? out : DEFAULT_ORDER.slice();
}

const orderKey = (order) => (order && order.length ? order.join(',') : DEFAULT_ORDER.join(','));

const skipKey = (track) => {
  const s = Array.isArray(track?.skipSources) ? track.skipSources.filter((x) => SOURCE_IDS.has(x)) : [];
  return s.length ? `:s=${[...s].sort().join('+')}` : '';
};

/**
 * A synced payload has to behave like a song: several lines, in time order,
 * with no minute-long gap in the middle. One "Sumpa man-" line held for the
 * whole track means the provider matched the wrong recording — its timestamps
 * are real, they just belong to another edit — and a later source with the
 * right timing must get the chance instead.
 */
function usableSynced(lines) {
  if (!Array.isArray(lines) || lines.length < 5) return false;
  let previous = -1;
  for (const line of lines) {
    if (!(line.t >= 0) || line.t < previous) return false;
    previous = line.t;
  }
  // Distinct stamps, because providers do send a whole verse stamped 0:00 —
  // the words are right and the timing is missing, and taking it puts the last
  // of those lines on screen for the rest of the track.
  const times = [...new Set(lines.map((line) => Math.round(line.t * 10) / 10))].sort((a, b) => a - b);
  if (times.length < 6) return false;
  const gaps = [];
  for (let i = 1; i < times.length; i += 1) gaps.push(times[i] - times[i - 1]);
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  return median <= 15;
}

// A stored answer was produced by one particular rule. Bumping this is how a
// better rule gets heard instead of being drowned out by 30-day-old replies.
const RULE = 7;
const lyricsKey = (videoId, order, track) => `lyrics:r${RULE}:${videoId}:${orderKey(order)}${skipKey(track)}`;

// One row per provider per track, holding what that provider actually said.
// The combined `lyrics:` key answers "what do I show now"; this answers "what
// did each source say", which is what a second pass over the sources needs.
const provKey = (videoId, id) => `lyrics:p:r${RULE}:${videoId}:${id}`;

const empty = () => ({
  loaded: true, synced: false, instrumental: false, notFound: false,
  plain: '', lines: [], source: '', sourceName: '',
});

export async function peekLyrics(env, track, order) {
  if (!track?.videoId) return null;
  return cacheGet(env, lyricsKey(track.videoId, order, track));
}

export async function forgetLyrics(env, track, order) {
  if (!track?.videoId) return;
  const list = sanitizeSources(order);
  try {
    await writeCache(env, lyricsKey(track.videoId, list, track), null, 0);
  } catch {}
}

const running = new Set();

// TEMPORARY: what the snapshot asked about and what the cache had for it.
export async function rememberTrack(env, track, cached) {
  try {
    await writeCache(env, 'lyrics:dbg:state', {
      current: track,
      cached: cached
        ? {
            synced: Boolean(cached.synced),
            lines: (cached.lines || []).length,
            plain: (cached.plain || '').length,
            notFound: Boolean(cached.notFound),
            source: cached.source || '',
          }
        : null,
    }, Date.now() / 1000 + 3600);
  } catch {}
}

// TEMPORARY: what the last lookup was asked and what it answered, so a phone
// that says "no timed lyrics" can be read from outside.
export async function lyricsDebug(env) {
  const track = await cacheGet(env, 'lyrics:dbg:track').catch(() => null);
  const answer = await cacheGet(env, 'lyrics:dbg:out').catch(() => null);
  const state = await cacheGet(env, 'lyrics:dbg:state').catch(() => null);
  return { state, track, answer };
}

export async function getLyrics(env, track, order) {
  if (!track?.videoId) return { ...empty(), notFound: true };

  const list = sanitizeSources(order);
  const key = lyricsKey(track.videoId, list, track);
  const cached = await cacheGet(env, key);
  if (cached) return cached;
  if (running.has(key)) return null;

  running.add(key);
  try {
    cachePut(env, 'lyrics:dbg:track', track, 3600).catch(() => {});
    const out = await runChain(env, track, key, list);
    cachePut(env, 'lyrics:dbg:out', { key, out }, 3600).catch(() => {});
    return out;
  } finally {
    running.delete(key);
  }
}

const CHAIN_DEADLINE_MS = 15000;

function settle(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, ms);
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    promise.then(finish, () => finish(null));
  });
}

// How long a provider's own answer is kept. A hit is worth a month; a "nothing
// here" is rechecked sooner, because a catalogue gains a lyric far more often
// than it loses one.
const PROV_TTL_HIT = 30 * 24 * 60 * 60;
const PROV_TTL_MISS = 6 * 60 * 60;

// Once a provider has answered, the ones still in flight get this long to land
// before the chain returns. It is the only place a cold track pays for warmth:
// without it the next pass over the sources has to ask the network again.
const PREFETCH_GRACE_MS = 600;

const isAnswer = (r) => !!r && (r.kind === 3 || (r.kind === 2 && r.lines?.length));

async function runChain(env, track, key, order) {
  const skipped = new Set(track.skipSources || []);
  // Providers are searched by name, not shown to anyone, so they get the name
  // the catalogues know rather than the channel's own signature.
  const q = { ...track, artist: cleanQueryArtist(track.artist) };

  // Ask every provider at once, then read the answers in preference order. The
  // winner is still the best-ranked one that replied — but the wait is the
  // slowest single provider instead of the sum of all six. Sequentially this
  // could take 104 s, which outlives the invocation and caches nothing.
  const active = order.filter((id) => PROVIDERS[id] && !skipped.has(id));

  // What each provider already said about this track, kept per source rather
  // than only as the one that won. "Try another source" is a second pass over
  // the same providers, so reading them back turns the click into a few row
  // reads instead of six requests to six services — and lets it answer inside
  // the click instead of on the poll after it.
  const known = new Map();
  await Promise.all(active.map(async (id) => {
    const row = await cacheGet(env, provKey(track.videoId, id)).catch(() => null);
    if (row) known.set(id, row);
  }));

  const answered = () => active.find((id) => isAnswer(known.get(id)));

  if (!answered()) {
    const jobs = new Map();
    for (const id of active) {
      if (known.has(id)) continue;
      jobs.set(id, Promise.resolve().then(() => PROVIDERS[id](q)).catch(() => null));
    }

    const remember = (id, r) =>
      cachePut(env, provKey(track.videoId, id), r, r.kind ? PROV_TTL_HIT : PROV_TTL_MISS).catch(() => {});

    const deadline = Date.now() + CHAIN_DEADLINE_MS;

    for (const id of active) {
      if (known.has(id)) continue;
      const left = deadline - Date.now();
      if (left <= 0) break;

      const r = await settle(jobs.get(id), left);
      if (!r) continue;

      known.set(id, r);
      await remember(id, r);
      if (isAnswer(r)) break;
    }

    // Whatever is still in flight gets a short, bounded window so the next
    // pass over the sources finds it on file instead of asking again.
    const rest = [...jobs].filter(([id]) => !known.has(id));
    if (rest.length) {
      await Promise.all(rest.map(async ([id, job]) => {
        const r = await settle(job, PREFETCH_GRACE_MS);
        if (!r) return;
        known.set(id, r);
        await remember(id, r);
      }));
    }
  }

  // Read the answers in preference order. A provider that replied during the
  // grace above is still ranked by its position, not by how fast it was.
  let plain = '';
  let plainSource = '';

  for (const id of active) {
    const r = known.get(id);
    if (!r) continue;

    if (r.kind === 3) {
      const out = { ...empty(), instrumental: true, source: id, sourceName: NAMES[id] || id };
      await cachePut(env, key, out, HIT_TTL_SEC);
      return out;
    }
    if (r.kind === 2 && usableSynced(r.lines)) {
      const out = {
        ...empty(),
        synced: true,
        source: id,
        sourceName: NAMES[id] || id,
        lines: r.lines.slice(0, 800),
      };
      await cachePut(env, key, out, HIT_TTL_SEC);
      return out;
    }
    if (r.kind === 1 && r.plain && !plain) {
      plain = r.plain;
      plainSource = id;
    }
  }

  if (plain) {
    const out = {
      ...empty(),
      plain: plain.slice(0, 12000),
      source: plainSource,
      sourceName: NAMES[plainSource] || plainSource,
    };
    await cachePut(env, key, out, HIT_TTL_SEC);
    return out;
  }

  const miss = { ...empty(), notFound: true };
  await cachePut(env, key, miss, MISS_TTL_SEC);
  return miss;
}

export function sourceName(id) {
  return NAMES[id] || id;
}
