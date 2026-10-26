import * as db from './db.js';
import * as sp from './spotify.js';
import { search as ytSearch } from './innertube.js';

export const LIKED_ID = 'liked';
const LIKED_NAME = 'Liked Songs';
const MAX_TRACKS_PER_SYNC = 300;
const MAX_RESOLVE_PER_CALL = 10;
const SEARCH_CONCURRENCY = 4;

export class SpotifyLinkError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export async function accessToken(env, cfg, account) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (account.access_token && Number(account.access_expires) > nowSec + 60) {
    return account.access_token;
  }

  const refresh = await sp.openSecret(env, account.secret);
  if (!refresh) throw new SpotifyLinkError('reconnect');

  let out;
  try {
    out = await sp.refreshAccessToken(cfg, refresh);
  } catch (e) {
    if (e?.code === 'reconnect' || e?.status === 400 || e?.status === 401) {
      throw new SpotifyLinkError('reconnect');
    }
    throw e;
  }

  const secret = out.refresh_token ? await sp.sealSecret(env, out.refresh_token) : account.secret;
  const expires = nowSec + Math.max(60, Number(out.expires_in || 3600));

  await db.saveSpotifyAccount(env, account.user_id, {
    ...account,
    secret,
    access_token: out.access_token,
    access_expires: expires,
    scope: out.scope || account.scope,
    linked_at: account.linked_at,
  });

  return out.access_token;
}

async function tokenFor(env, cfg, userId) {
  const account = await db.loadSpotifyAccount(env, userId);
  if (!account) throw new SpotifyLinkError('unlinked');
  return { account, token: await accessToken(env, cfg, account) };
}

async function likedCount(token) {
  try {
    const data = await sp.apiGet(token, '/me/tracks', { limit: 1, fields: 'total' });
    return Number(data?.total || 0);
  } catch {
    return 0;
  }
}

export async function syncPlaylists(env, cfg, userId) {
  const { token } = await tokenFor(env, cfg, userId);

  const found = [];
  for (let offset = 0; offset < 200; offset += 50) {
    const page = await sp.listPlaylists(token, offset);
    found.push(...page.items);
    if (!page.next) break;
  }

  const existing = await db.listSpotifyPlaylists(env, userId);
  const seen = new Set(found.map((p) => p.playlist_id));

  for (const p of found) {
    const before = existing.find((e) => e.playlist_id === p.playlist_id);
    const keep = before && before.snapshot_id === p.snapshot_id ? before.track_ids : [];
    await db.upsertSpotifyPlaylist(env, userId, { ...p, track_ids: keep });
  }

  for (const row of existing) {
    if (row.playlist_id === LIKED_ID) continue;
    if (!seen.has(row.playlist_id)) await db.dropSpotifyPlaylist(env, userId, row.playlist_id);
  }

  const liked = await likedCount(token);
  if (liked > 0) {
    const before = existing.find((e) => e.playlist_id === LIKED_ID);
    await db.upsertSpotifyPlaylist(env, userId, {
      playlist_id: LIKED_ID,
      name: LIKED_NAME,
      image: before?.image || '',
      owner: 'You',
      track_count: liked,
      track_ids: before?.track_ids || [],
      snapshot_id: before?.snapshot_id || '',
    });
  }

  return library(env, userId);
}

export async function syncTracks(env, cfg, userId, playlistId, { offset: start = 0 } = {}) {
  const row = await db.getSpotifyPlaylist(env, userId, playlistId);
  if (!row) throw new SpotifyLinkError('missing');

  const { token } = await tokenFor(env, cfg, userId);

  const ids = [];
  const tracks = [];
  let offset = Math.max(0, Number(start) || 0);
  let total = row.track_count;
  let done = false;

  while (ids.length < MAX_TRACKS_PER_SYNC) {
    const page = playlistId === LIKED_ID
      ? await sp.likedItems(token, offset)
      : await sp.playlistItems(token, playlistId, offset);

    if (page.total) total = page.total;

    for (const t of page.items) {
      if (ids.includes(t.id)) continue;
      ids.push(t.id);
      tracks.push(t);
    }

    if (!page.next || !page.items.length) {
      done = true;
      break;
    }
    offset += page.stride;
  }

  await db.saveSpTrackMetaMany(env, tracks.map((t) => ({
    id: t.id,
    title: t.title,
    artist: t.artist,
    album: t.album,
    thumb: t.thumb,
    duration_sec: t.duration_sec,
  })));

  const base = row.track_ids.slice(0, Math.max(0, Number(start) || 0));
  const merged = base.concat(ids.filter((id) => !base.includes(id)));
  const image = row.image || tracks.find((t) => t.thumb)?.thumb || '';

  await db.upsertSpotifyPlaylist(env, userId, {
    ...row,
    image,
    track_count: total,
    track_ids: merged,
    snapshot_id: row.snapshot_id,
  });

  return { id: playlistId, stored: merged.length, total, done };
}

async function mapLimit(items, limit, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

export async function resolveSome(env, userId, playlistId, limit = 8) {
  const row = await db.getSpotifyPlaylist(env, userId, playlistId);
  if (!row) throw new SpotifyLinkError('missing');

  const cap = Math.max(1, Math.min(MAX_RESOLVE_PER_CALL, Number(limit) || 8));
  const pending = await db.pendingSpTracks(env, row.track_ids, cap);

  await mapLimit(pending, SEARCH_CONCURRENCY, async (t) => {
    const query = `${t.title} ${String(t.artist || '').split(',')[0] || ''}`.trim();

    let best = null;
    let answered = false;

    if (query) {
      try {
        best = sp.bestMatch(
          { title: t.title, artist: t.artist, duration_sec: t.duration_sec },
          await ytSearch(query),
        );
        answered = true;
      } catch {
        answered = false;
      }
    } else {
      answered = true;
    }

    if (!answered) return;

    await db.saveSpTrack(env, {
      id: t.id,
      title: t.title,
      artist: t.artist,
      album: t.album,
      thumb: t.thumb || best?.track.thumb || '',
      duration_sec: t.duration_sec || best?.track.durationSec || 0,
      video_id: best ? best.track.videoId : '',
      score: best?.score || 0,
      tried: 1,
    });
  });

  const ids = pending.map((t) => t.id);
  const known = await db.spTracksById(env, ids);
  const index = new Map(row.track_ids.map((id, i) => [id, i]));

  const rows = ids.map((id) => {
    const t = known.get(id) || {};
    return {
      spId: id,
      index: index.has(id) ? index.get(id) : -1,
      videoId: String(t.video_id || ''),
      thumb: String(t.thumb || ''),
      durationSec: Number(t.duration_sec || 0),
    };
  });

  const resolved = await db.countSpResolved(env, row.track_ids);
  return {
    resolved,
    total: row.track_ids.length,
    pending: Math.max(0, row.track_ids.length - resolved),
    rows,
  };
}

export async function playlistDetail(env, userId, playlistId, { offset = 0, limit = 100 } = {}) {
  const row = await db.getSpotifyPlaylist(env, userId, playlistId);
  if (!row) return null;

  const start = Math.max(0, Number(offset) || 0);
  const size = Math.max(1, Math.min(200, Number(limit) || 100));
  const slice = row.track_ids.slice(start, start + size);
  const known = await db.spTracksById(env, slice);

  const tracks = slice.map((id, i) => {
    const t = known.get(id) || {};
    const tried = Number(t.tried || 0) === 1;
    return {
      spId: id,
      index: start + i,
      title: String(t.title || ''),
      artist: String(t.artist || ''),
      album: String(t.album || ''),
      thumb: String(t.thumb || ''),
      durationSec: Number(t.duration_sec || 0),
      videoId: tried ? String(t.video_id || '') : null,
    };
  });

  return {
    id: row.playlist_id,
    name: row.name,
    image: row.image,
    owner: row.owner,
    count: row.track_ids.length,
    total: row.track_count,
    resolved: await db.countSpResolved(env, row.track_ids),
    tracks,
    offset: start,
    next: start + size < row.track_ids.length ? start + size : null,
  };
}

export async function library(env, userId) {
  const rows = await db.listSpotifyPlaylists(env, userId);
  return rows.map((r) => ({
    id: r.playlist_id,
    name: r.name,
    image: r.image,
    owner: r.owner,
    count: r.track_count,
    stored: r.track_ids.length,
    updatedAt: r.updated_at,
  }));
}
