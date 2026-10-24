// Lyrics: a provider chain, not a single API.
//
// Rules ported from music_core.h:
//   * first SYNCED result wins outright
//   * the first plain-text result is held as a fallback but the chain keeps
//     running, so a later synced hit still beats an earlier plain one
//   * a candidate whose length disagrees by more than 5 s is rejected
//   * a "not found" is cached with a TTL, because lyric databases grow daily
//
// Cache is the Cache API rather than the filesystem: no disk exists here.

import { classifyLyrics, bestDurationIdx, cleanQueryTitle } from './core.js';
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
    signal: AbortSignal.timeout(opts.timeout || 8000),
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

// D1-backed, not the Cache API: the Cache API is per-colo and is not reliably
// shared between requests, which meant the whole six-provider chain re-ran on
// every poll.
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

// ---- providers -------------------------------------------------------------
// Each returns { kind, lines, plain }: 2 synced, 1 plain, 0 none, 3 instrumental.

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

  const exact = await json(`https://lrclib.net/api/get?artist_name=${artist}&track_name=${title}${dur}`);
  let plain = '';
  if (exact) {
    const r = parse(exact);
    if (r.kind === 3 || r.kind === 2) return r;
    if (r.kind === 1) plain = r.plain;
  }

  const bare = await json(`https://lrclib.net/api/get?artist_name=${artist}&track_name=${title}`);
  if (bare) {
    const r = parse(bare);
    if (r.kind === 3 || r.kind === 2) return r;
    if (r.kind === 1 && !plain) plain = r.plain;
  }

  const list = await json(`https://lrclib.net/api/search?track_name=${title}&artist_name=${artist}`);
  if (Array.isArray(list) && list.length) {
    const idx = bestDurationIdx(t.durationSec, list.map((x) => Number(x?.duration ?? -1)));
    if (idx >= 0) {
      const r = parse(list[idx]);
      if (r.kind === 3 || r.kind === 2) return r;
      if (r.kind === 1 && !plain) plain = r.plain;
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

// The order the user sees in the picker, and the default chain. Each account
// can reorder and disable these; the chain is whatever order it saved.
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

// Anything unknown or repeated is dropped; an empty result falls back to the
// default so a corrupt preference cannot leave the account with no lyrics.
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

// The cache key includes the enabled set: disabling the source that produced a
// result has to re-fetch, or the setting would appear to do nothing.
const orderKey = (order) => (order && order.length ? order.join(',') : DEFAULT_ORDER.join(','));

const empty = () => ({
  loaded: true, synced: false, instrumental: false, notFound: false,
  plain: '', lines: [], source: '', sourceName: '',
});

// Cache read with no network. The router calls this on every state poll, so it
// must never start a provider chain.
export async function peekLyrics(env, videoId, order) {
  if (!videoId) return null;
  return cacheGet(env, `lyrics:${videoId}:${orderKey(order)}`);
}

// Several polls can land while the first chain is still running; only one of
// them should do the work.
const running = new Set();

export async function getLyrics(env, track, order) {
  if (!track?.videoId) return { ...empty(), notFound: true };

  const list = sanitizeSources(order);
  const key = `lyrics:${track.videoId}:${orderKey(list)}`;
  const cached = await cacheGet(env, key);
  if (cached) return cached;
  if (running.has(key)) return null;

  running.add(key);
  try {
    return await runChain(env, track, key, list);
  } finally {
    running.delete(key);
  }
}

async function runChain(env, track, key, order) {
  let plain = '';
  let plainSource = '';
  const skipped = new Set(track.skipSources || []);

  for (const id of order) {
    const fn = PROVIDERS[id];
    if (!fn) continue;
    if (skipped.has(id)) continue;
    let r;
    try {
      r = await fn(track);
    } catch {
      continue;
    }
    if (!r) continue;

    if (r.kind === 3) {
      const out = { ...empty(), instrumental: true, source: id, sourceName: NAMES[id] || id };
      await cachePut(env, key, out, HIT_TTL_SEC);
      return out;
    }
    if (r.kind === 2 && r.lines?.length) {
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
