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

export async function resolve(videoId, { force = false, env = null } = {}) {
  const now = Date.now() / 1000;

  const hit = cache.get(videoId);
  if (!force && hit && hit.expiresAt - TTL_MARGIN_SEC > now) return hit;

  if (!force && env) {
    const row = await readCache(env, `stream:${videoId}`).catch(() => null);
    const v = row?.value;
    if (v?.url && Number(row.expiresAt) - TTL_MARGIN_SEC > now) {
      cache.set(videoId, v);
      return v;
    }
  }

  const p = await it.player(videoId);
  if (p.error || !p.url) throw new Error(p.error || 'no playable format');

  const entry = {
    url: p.url,
    itag: p.itag,
    mime: p.mime,
    expiresAt: expiryOf(p.url) || now + 3600,
  };
  cache.set(videoId, entry);

  if (env && entry.expiresAt - TTL_MARGIN_SEC > now) {
    await writeCache(env, `stream:${videoId}`, entry, entry.expiresAt - TTL_MARGIN_SEC).catch(() => {});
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

export async function proxyAudio(request, videoId, env) {
  if (!/^[A-Za-z0-9_-]{5,20}$/.test(videoId || '')) {
    return new Response('bad id', { status: 400 });
  }

  const range = request.headers.get('range');
  let entry;
  let upstream;

  try {
    entry = await resolve(videoId, { env });
    upstream = await upstreamFetch(entry.url, range, request.method);
  } catch (e) {
    return new Response(`resolve failed: ${e.message}`, { status: 502 });
  }

  if (upstream.status === 403 || upstream.status === 410) {
    try {
      entry = await resolve(videoId, { force: true, env });
      upstream = await upstreamFetch(entry.url, range, request.method);
    } catch (e) {
      return new Response(`retry failed: ${e.message}`, { status: 502 });
    }
  }

  if (!upstream.ok && upstream.status !== 206) {
    return new Response(`upstream ${upstream.status}`, {
      status: upstream.status === 416 ? 416 : 502,
    });
  }

  const headers = new Headers({
    'content-type': upstream.headers.get('content-type') || entry.mime,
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
