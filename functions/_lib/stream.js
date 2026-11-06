import * as it from './innertube.js';
import { noteDuration, noteLoudness } from './catalog.js';
import { readCache, writeCache } from './db.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TTL_MARGIN_SEC = 60;

const cache = new Map();

function expiryOf(url) {
  const m = /[?&]expire=(\d+)/.exec(url);
  return m ? Number(m[1]) : 0;
}

export async function resolve(videoId, { force = false, env = null, preferOpus = true } = {}) {
  const now = Date.now() / 1000;

  // The browser plays Opus (itag 251); the desktop engine decodes AAC
  // (Symphonia has no Opus decoder). Same player response answers both — only
  // the chosen itag differs — so each preference has its own cache identity.
  const memKey = preferOpus ? videoId : `${videoId}:aac`;
  const dbKey = preferOpus ? `stream:v2:${videoId}` : `stream:v2a:${videoId}`;

  const hit = cache.get(memKey);
  if (!force && hit && hit.expiresAt - TTL_MARGIN_SEC > now) return hit;

  if (!force && env) {
    const row = await readCache(env, dbKey).catch(() => null);
    const v = row?.value;
    if (v?.url && Number(row.expiresAt) - TTL_MARGIN_SEC > now) {
      cache.set(memKey, v);
      return v;
    }
  }

  const p = await it.player(videoId, { preferOpus });
  if (p.error || !p.url) throw new Error(p.error || 'no playable format');

  const entry = {
    url: p.url,
    itag: p.itag,
    mime: p.mime,
    videoUrl: p.videoUrl || '',
    videoItag: p.videoItag || 0,
    videoMime: p.videoMime || '',
    videoLowUrl: p.videoLowUrl || '',
    videoLowItag: p.videoLowItag || 0,
    videoLowMime: p.videoLowMime || '',
    expiresAt: expiryOf(p.url) || now + 3600,
  };
  cache.set(memKey, entry);

  if (env && entry.expiresAt - TTL_MARGIN_SEC > now) {
    // v2: entries written before video resolution are stale — they carry the
    // old 720p/360p itag, and a cached URL would keep serving it for hours.
    await writeCache(env, dbKey, entry, entry.expiresAt - TTL_MARGIN_SEC).catch(() => {});
  }

  if (p.durationSec > 0) noteDuration(videoId, p.durationSec);
  if (Number.isFinite(p.loudness)) noteLoudness(videoId, p.loudness);

  return entry;
}

function upstreamFetch(url, range, method) {
  const headers = { 'user-agent': UA };
  if (range) headers.range = range;
  return fetch(url, {
    method: method === 'HEAD' ? 'HEAD' : 'GET',
    headers,
    redirect: 'follow',
  });
}

// Genuine lossless audio, served from the FLAC bucket (R2 binding `FLAC`,
// keys `{videoId}.flac`). YouTube offers no FLAC, and a lossy stream is never
// transcoded or relabelled here: without a stored FLAC object for the track
// this returns 404 so the desktop falls back to M4A.
export async function proxyFlac(request, videoId, env) {
  if (!/^[A-Za-z0-9_-]{5,20}$/.test(videoId || '')) {
    return new Response(JSON.stringify({ error: 'bad id' }), { status: 400, headers: { 'content-type': 'application/json' } });
  }
  const bucket = env?.FLAC;
  if (!bucket) {
    return new Response(JSON.stringify({ error: 'flac unavailable' }), { status: 404, headers: { 'content-type': 'application/json' } });
  }

  const key = `${videoId}.flac`;
  const headers = new Headers({
    'content-type': 'audio/flac',
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=31536000, immutable',
  });

  if (request.method === 'HEAD') {
    const head = await bucket.head(key).catch(() => null);
    if (!head) {
      return new Response(JSON.stringify({ error: 'no flac for that track' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    headers.set('content-length', String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const range = request.headers.get('range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m) return new Response('bad range', { status: 416, headers: { 'content-range': 'bytes */0' } });
    // R2 object size comes from HEAD so ranges past the end can be answered.
    const head = await bucket.head(key).catch(() => null);
    if (!head) {
      return new Response(JSON.stringify({ error: 'no flac for that track' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    const size = head.size;
    let start = m[1] === '' ? 0 : Number(m[1]);
    let end = m[2] === '' ? size - 1 : Number(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      return new Response('range not satisfiable', { status: 416, headers: { 'content-range': `bytes */${size}` } });
    }
    end = Math.min(end, size - 1);
    const obj = await bucket.get(key, { range: { offset: start, length: end - start + 1 } }).catch(() => null);
    if (!obj) {
      return new Response(JSON.stringify({ error: 'no flac for that track' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    headers.set('content-length', String(end - start + 1));
    headers.set('content-range', `bytes ${start}-${end}/${size}`);
    return new Response(obj.body, { status: 206, headers });
  }

  const obj = await bucket.get(key).catch(() => null);
  if (!obj) {
    return new Response(JSON.stringify({ error: 'no flac for that track' }), { status: 404, headers: { 'content-type': 'application/json' } });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

export async function proxyAudio(request, videoId, env, { preferOpus = true } = {}) {
  return relay(request, videoId, env, 'audio', preferOpus);
}

// Video is a separate adaptive stream with no audio track of its own; the
// browser plays it muted against the audio element.
export async function proxyVideo(request, videoId, env) {
  return relay(request, videoId, env, 'video');
}

// The small preview in the player bar: same idea, 360p.
export async function proxyVideoLow(request, videoId, env) {
  return relay(request, videoId, env, 'videoLow');
}

async function relay(request, videoId, env, kind, preferOpus = true) {
  if (!/^[A-Za-z0-9_-]{5,20}$/.test(videoId || '')) {
    return new Response('bad id', { status: 400 });
  }

  const urlOf = (e) => {
    if (kind === 'video') return e.videoUrl;
    if (kind === 'videoLow') return e.videoLowUrl;
    return e.url;
  };
  const mimeOf = (e) => {
    if (kind === 'video') return e.videoMime;
    if (kind === 'videoLow') return e.videoLowMime;
    return e.mime;
  };
  const range = request.headers.get('range');
  let entry = null;
  let upstream = null;

  // googlevideo URLs are signed for the egress IP that asked for them, and the
  // D1 cache is shared across isolates, so a cached URL can be refused by a
  // different colo. One retry was not enough on a bad run: try three times,
  // each with a freshly resolved URL, before calling the track dead.
  const MAX_ATTEMPTS = 3;
  let lastStatus = 0;
  let lastError = '';

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      entry = await resolve(videoId, { force: attempt > 0, env, preferOpus });
    } catch (e) {
      lastError = e.message;
      continue;
    }

    // A cached entry written before video was resolved has no videoUrl.
    if (!urlOf(entry)) {
      try {
        entry = await resolve(videoId, { force: true, env, preferOpus });
      } catch (e) {
        lastError = e.message;
        continue;
      }
    }

    const url = urlOf(entry);
    if (!url) return new Response('no stream for that track', { status: 404 });

    try {
      upstream = await upstreamFetch(url, range, request.method);
    } catch (e) {
      lastError = e.message;
      continue;
    }

    if (upstream.ok || upstream.status === 206) break;
    if (upstream.status === 416) return new Response('range', { status: 416 });

    lastStatus = upstream.status;
    upstream = null;
  }

  if (!upstream) {
    const why = lastStatus ? `upstream ${lastStatus}` : `resolve failed: ${lastError || 'unknown'}`;
    return new Response(why, { status: 502 });
  }

  const headers = new Headers({
    'content-type': upstream.headers.get('content-type') || mimeOf(entry),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  });
  const len = upstream.headers.get('content-length');
  if (len) headers.set('content-length', len);
  const cr = upstream.headers.get('content-range');
  if (cr) headers.set('content-range', cr);

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}
