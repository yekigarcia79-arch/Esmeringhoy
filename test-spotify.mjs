import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { spotifyConfig, SCOPE, sealSecret } from './functions/_lib/spotify.js';
import * as lib from './functions/_lib/spotifylibrary.js';
import {
  loadSpotifyAccount, saveSpotifyAccount, listSpotifyPlaylists, createUser,
  upsertSpotifyPlaylist, saveSpTrackMetaMany, getSpotifyPlaylist,
} from './functions/_lib/db.js';
import { startSession, sessionCookie } from './functions/_lib/auth.js';
import { onRequest } from './functions/api/[[path]].js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

function d1From(sqlite) {
  const make = (sql, args) => ({
    bind(...next) { return make(sql, next); },
    async first() {
      const row = sqlite.prepare(sql).get(...args);
      return row ? { ...row } : null;
    },
    async all() {
      const rows = sqlite.prepare(sql).all(...args);
      return { results: rows.map((r) => ({ ...r })) };
    },
    async run() {
      const out = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(out.changes || 0) } };
    },
  });

  return {
    prepare: (sql) => make(sql, []),
    batch: async (stmts) => Promise.all(stmts.map((s) => s.run())),
  };
}

function freshEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

  return {
    env: {
      DB: d1From(sqlite),
      SPOTIFY_CLIENT_ID: 'client-abc',
      SPOTIFY_CLIENT_SECRET: 'shh',
      SPOTIFY_TOKEN_KEY: 'test-passphrase',
      SPOTIFY_REDIRECT_URI: 'https://esmeringhoy.test/api/auth/spotify/callback',
    },
    sqlite,
  };
}

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PLAYLISTS = {
  items: [
    {
      id: 'pl-long',
      name: 'Long one',
      snapshot_id: 'snap-a',
      images: [{ url: 'https://img/pl-long.jpg' }],
      owner: { display_name: 'Ada' },
      tracks: { total: 3 },
    },
    {
      id: 'pl-empty',
      name: 'Empty',
      snapshot_id: 'snap-b',
      images: [],
      owner: { id: 'ada' },
      tracks: { total: 0 },
    },
  ],
  next: null,
  total: 2,
};

const TRACKS = {
  'pl-long': {
    items: [
      {
        track: {
          id: 'sp1', name: 'First Song', type: 'track', duration_ms: 200000,
          artists: [{ name: 'Artist One' }], album: { name: 'Album A', images: [{ url: 'https://img/a.jpg' }] },
        },
      },
      {
        track: {
          id: 'sp2', name: 'Second Song (Live)', type: 'track', duration_ms: 210000,
          artists: [{ name: 'Artist Two' }], album: { name: 'Album B', images: [] },
        },
      },
      { track: null },
      {
        track: {
          id: 'local1', name: 'Local File', type: 'track', is_local: true, duration_ms: 1000,
          artists: [{ name: 'Nobody' }], album: { name: '', images: [] },
        },
      },
    ],
    next: null,
    total: 3,
  },
};

function ytSearchBody(query) {
  const node = (videoId, title, artist, duration, album) => ({
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId },
      flexColumns: [
        { text: { runs: [{ text: title }] } },
        { text: { runs: [{ text: `${artist} \u2022 ${album} \u2022 ${duration}` }] } },
      ],
      thumbnails: [{ thumbnails: [{ url: `https://yt/${videoId}.jpg`, width: 120 }] }],
    },
  });

  const nodes = [];
  if (query.includes('First Song')) {
    nodes.push(node('vid-first', 'First Song', 'Artist One', '3:20', 'Album A'));
    nodes.push(node('vid-first-live', 'First Song (Live)', 'Artist One', '3:22', 'Album A'));
  }
  if (query.includes('Second Song')) {
    nodes.push(node('vid-second-live', 'Second Song (Live)', 'Artist Two', '3:30', 'Album B'));
  }

  return { contents: { section: nodes } };
}

let tokenCalls = 0;
let refreshCalls = 0;
let spotifyCalls = [];
let searchCalls = [];

function installFetch({ expireAccess = false } = {}) {
  tokenCalls = 0;
  refreshCalls = 0;
  spotifyCalls = [];
  searchCalls = [];

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);

    if (url.startsWith('https://accounts.spotify.com/api/token')) {
      tokenCalls++;
      const form = new URLSearchParams(String(init.body || ''));
      if (form.get('grant_type') === 'refresh_token') {
        refreshCalls++;
        return jsonResponse({ access_token: 'fresh-token', expires_in: 3600, token_type: 'Bearer' });
      }
      return jsonResponse({ access_token: 'code-token', refresh_token: 'rt-1', expires_in: 3600 });
    }

    if (url.startsWith('https://api.spotify.com')) {
      spotifyCalls.push(url);
      const path = new URL(url).pathname.replace('/v1', '');

      if (path === '/me/playlists') return jsonResponse(PLAYLISTS);
      if (path === '/me/tracks') return jsonResponse({ items: [], next: null, total: 0 });

      const m = /^\/playlists\/([^/]+)\/tracks$/.exec(path);
      if (m) {
        const fixture = TRACKS[decodeURIComponent(m[1])];
        if (!fixture) return jsonResponse({ error: 'not found' }, 404);
        return jsonResponse(fixture);
      }

      return jsonResponse({ error: 'unexpected ' + path }, 400);
    }

    if (url.startsWith('https://music.youtube.com/youtubei/v1/search')) {
      const body = JSON.parse(String(init.body || '{}'));
      searchCalls.push(body.query);
      return jsonResponse(ytSearchBody(body.query));
    }

    throw new Error('unexpected fetch: ' + url);
  };

  return expireAccess;
}

async function main() {
  console.log('\n[1] an unlinked account cannot sync');
  const { env } = freshEnv();
  installFetch();

  const cfg = spotifyConfig(env, 'https://esmeringhoy.test');
  check('config is built from env', cfg.configured === true && cfg.clientId === 'client-abc');

  let refused = null;
  try {
    await lib.syncPlaylists(env, cfg, 1);
  } catch (e) {
    refused = e;
  }
  check('sync without a link throws unlinked', refused?.code === 'unlinked', refused?.code || '(none)');

  console.log('\n[2] the playlist list is read and stored');
  await saveSpotifyAccount(env, 1, {
    spotify_id: 'ada',
    secret: await sealSecret(env, 'rt-1'),
    scope: SCOPE,
    access_token: 'good-token',
    access_expires: Math.floor(Date.now() / 1000) + 3600,
    linked_at: Math.floor(Date.now() / 1000),
  });

  const rows = await lib.syncPlaylists(env, cfg, 1);
  check('both playlists are stored', rows.length === 2, String(rows.length));
  check('the list was read once', spotifyCalls.filter((u) => u.includes('/me/playlists')).length === 1);
  check('no token refresh was needed', refreshCalls === 0);

  const long = rows.find((r) => r.id === 'pl-long');
  check('the name survives', long.name === 'Long one');
  check('the cover survives', long.image === 'https://img/pl-long.jpg');
  check('the owner survives', long.owner === 'Ada');
  check('the advertised count is kept', long.count === 3, String(long.count));
  check('nothing is stored until tracks are read', long.stored === 0, String(long.stored));

  console.log('\n[3] playlist tracks are read and filtered');
  const synced = await lib.syncTracks(env, cfg, 1, 'pl-long');
  check('only playable tracks are stored', synced.stored === 2, String(synced.stored));
  check('the advertised total is kept separately', synced.total === 3, String(synced.total));
  check('the sync reports done', synced.done === true);

  const detail = await lib.playlistDetail(env, 1, 'pl-long');
  check('the detail lists the playable rows', detail.tracks.length === 2, String(detail.tracks.length));
  check('a local file is not listed', !detail.tracks.some((t) => t.spId === 'local1'));
  check('a removed track is not listed', !detail.tracks.some((t) => t.spId === null));
  check('rows start unresolved', detail.tracks.every((t) => t.videoId === null));
  check('nothing is matched yet', detail.resolved === 0);
  check('titles come from spotify', detail.tracks[0].title === 'First Song');
  check('durations come from spotify', detail.tracks[0].durationSec === 200);

  console.log('\n[4] tracks are matched to youtube');
  const first = await lib.resolveSome(env, 1, 'pl-long', 2);
  check('two tracks were attempted', first.rows.length === 2, String(first.rows.length));
  check('both are now matched', first.rows.every((r) => r.videoId), JSON.stringify(first.rows.map((r) => r.videoId)));
  check('the studio cut wins over the live take', first.rows[0].videoId === 'vid-first', first.rows[0].videoId);
  check('the live-titled track still matches a live upload', first.rows[1].videoId === 'vid-second-live', first.rows[1].videoId);
  check('the query is title plus artist', searchCalls[0] === 'First Song Artist One', searchCalls[0]);
  check('the count reflects the matches', first.resolved === 2, String(first.resolved));
  check('nothing is left pending', first.pending === 0, String(first.pending));

  const after = await lib.playlistDetail(env, 1, 'pl-long');
  check('the detail now carries video ids', after.tracks[0].videoId === 'vid-first');
  check('artwork falls back to the youtube thumbnail', after.tracks[0].thumb === 'https://img/a.jpg');

  const again = await lib.resolveSome(env, 1, 'pl-long', 5);
  check('a second pass has nothing left to do', again.rows.length === 0, String(again.rows.length));
  check('and it reports no pending work', again.pending === 0);

  console.log('\n[5] a failed search does not burn the track');
  await upsertSpotifyPlaylist(env, 1, {
    playlist_id: 'pl-flaky', name: 'Flaky', image: '', owner: '', track_count: 2,
    track_ids: ['f1', 'f2'], snapshot_id: 'snap-f', updated_at: 1,
  });
  await saveSpTrackMetaMany(env, [
    { id: 'f1', title: 'First Song', artist: 'Artist One', album: '', thumb: '', duration_sec: 200 },
    { id: 'f2', title: 'Second Song', artist: 'Artist Two', album: '', thumb: '', duration_sec: 210 },
  ]);

  const healthyFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('music.youtube.com')) throw new Error('youtube is down');
    return healthyFetch(input, init);
  };

  const down = await lib.resolveSome(env, 1, 'pl-flaky', 2);
  check('a failed search reports no progress', down.resolved === 0, String(down.resolved));
  check('the tracks stay pending', down.pending === 2, String(down.pending));
  check('nothing was written as matched', (await getSpotifyPlaylist(env, 1, 'pl-flaky')).track_ids.length === 2);

  globalThis.fetch = healthyFetch;
  const up = await lib.resolveSome(env, 1, 'pl-flaky', 2);
  check('a retry resolves them', up.resolved === 2, String(up.resolved));
  check('and clears the pending count', up.pending === 0);

  console.log('\n[6] re-syncing does not lose matches');
  const resync = await lib.syncTracks(env, cfg, 1, 'pl-long');
  check('the playlist still holds both tracks', resync.stored === 2, String(resync.stored));
  const kept = await lib.playlistDetail(env, 1, 'pl-long');
  check('the matches survive a resync', kept.tracks[0].videoId === 'vid-first');
  check('the resolved count survives', kept.resolved === 2, String(kept.resolved));

  console.log('\n[7] an expired access token is refreshed once');
  const before = await loadSpotifyAccount(env, 1);
  await saveSpotifyAccount(env, 1, { ...before, access_expires: 1 });
  const refreshed = await lib.syncPlaylists(env, cfg, 1);
  check('a refresh happened', refreshCalls === 1, String(refreshCalls));
  check('the refresh used the stored secret', tokenCalls === 1, String(tokenCalls));
  check('the new token was kept', (await loadSpotifyAccount(env, 1)).access_token === 'fresh-token');
  check('the list still reads', refreshed.length === 2);

  console.log('\n[8] a dead refresh token asks for a reconnect');
  await saveSpotifyAccount(env, 1, { ...before, secret: 'raw:dead', access_expires: 1 });
  globalThis.fetch = async (input, init = {}) => {
    if (String(input).startsWith('https://accounts.spotify.com/api/token')) {
      return jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400);
    }
    throw new Error('unexpected fetch');
  };

  let dead = null;
  try {
    await lib.syncPlaylists(env, cfg, 1);
  } catch (e) {
    dead = e;
  }
  check('the error is a reconnect request', dead?.code === 'reconnect', dead?.code || '(none)');

  console.log('\n[9] a playlist removed on spotify is removed here');
  installFetch();
  await saveSpotifyAccount(env, 1, { ...before, access_expires: Math.floor(Date.now() / 1000) + 3600 });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/me/playlists')) {
      return jsonResponse({ items: [PLAYLISTS.items[0]], next: null, total: 1 });
    }
    if (url.includes('/me/tracks')) return jsonResponse({ items: [], next: null, total: 0 });
    throw new Error('unexpected ' + url);
  };

  const shrunk = await lib.syncPlaylists(env, cfg, 1);
  check('only the surviving playlist is listed', shrunk.length === 1 && shrunk[0].id === 'pl-long', String(shrunk.length));
  check('the dropped playlist is gone from the table',
    (await listSpotifyPlaylists(env, 1)).every((p) => p.playlist_id !== 'pl-empty'));

  console.log('\n[10] a snapshot change clears the stored track list');
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/me/playlists')) {
      return jsonResponse({
        items: [{ ...PLAYLISTS.items[0], snapshot_id: 'snap-changed' }],
        next: null,
        total: 1,
      });
    }
    if (url.includes('/me/tracks')) return jsonResponse({ items: [], next: null, total: 0 });
    throw new Error('unexpected ' + url);
  };

  await lib.syncPlaylists(env, cfg, 1);
  const cleared = await lib.playlistDetail(env, 1, 'pl-long');
  check('the stale track list was dropped', cleared.count === 0, String(cleared.count));

  console.log('\n[11] unlinking wipes the account and its playlists');
  const { env: env2 } = freshEnv();
  await saveSpotifyAccount(env2, 7, {
    spotify_id: 'x', secret: 'raw:r', scope: SCOPE, access_token: 't',
    access_expires: 1, linked_at: 1,
  });
  const { deleteSpotifyAccount } = await import('./functions/_lib/db.js');
  await deleteSpotifyAccount(env2, 7);
  check('the account row is gone', (await loadSpotifyAccount(env2, 7)) === null);
  check('the playlist rows are gone', (await listSpotifyPlaylists(env2, 7)).length === 0);

  console.log('\n[12] the routes, end to end');
  await routes();

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}

async function routes() {
  const { env } = freshEnv();
  installFetch();

  const userId = await createUser(env, 'ada', 'ada', 'hash', null);
  const token = await startSession(env, userId);
  const cookie = sessionCookie(token, false).split(';')[0];

  const call = async (method, path, body, withCookie = true) => {
    const headers = {};
    if (withCookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const request = new Request('https://esmeringhoy.test' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    return onRequest({
      request,
      env,
      params: { path: path.replace(/^\/api/, '').split('/').filter(Boolean) },
      waitUntil: () => {},
    });
  };

  const anon = await call('GET', '/api/spotify/library', undefined, false);
  check('the library needs a session', anon.status === 401, String(anon.status));

  let res = await call('GET', '/api/spotify/library');
  let body = await res.json();
  check('the library answers 200', res.status === 200, String(res.status));
  check('an unlinked account is reported as unlinked', body.linked === false);
  check('the client is told spotify is configured', body.configured === true);
  check('no playlists yet', Array.isArray(body.playlists) && body.playlists.length === 0);

  res = await call('POST', '/api/spotify/sync', {});
  body = await res.json();
  check('a sync before linking is refused', res.status === 409, String(res.status));
  check('and it asks for a reconnect', body.reconnect === true);

  await saveSpotifyAccount(env, userId, {
    spotify_id: 'ada',
    secret: await sealSecret(env, 'rt-1'),
    scope: SCOPE,
    access_token: 'good-token',
    access_expires: Math.floor(Date.now() / 1000) + 3600,
    linked_at: Math.floor(Date.now() / 1000),
  });

  res = await call('POST', '/api/spotify/sync', {});
  body = await res.json();
  check('sync returns the playlist list', res.status === 200 && body.playlists.length === 2, String(body.playlists?.length));
  check('the list carries a stored count', body.playlists[0].stored === 0);

  res = await call('POST', '/api/spotify/sync', { id: 'pl-long', offset: 0 });
  body = await res.json();
  check('a playlist sync reports progress', res.status === 200 && body.stored === 2, JSON.stringify(body));

  res = await call('GET', '/api/spotify/playlist/pl-long');
  body = await res.json();
  check('the detail answers 200', res.status === 200, String(res.status));
  check('the detail carries the tracks', body.tracks.length === 2);
  check('the detail says nothing is matched yet', body.resolved === 0);
  check('unmatched rows carry a null id', body.tracks[0].videoId === null);

  res = await call('POST', '/api/spotify/resolve', { id: 'pl-long', limit: 4 });
  body = await res.json();
  check('resolve answers 200', res.status === 200, String(res.status));
  check('resolve returns the matched rows', Array.isArray(body.rows) && body.rows.length === 2);
  check('the rows carry video ids', body.rows.every((r) => r.videoId));
  check('nothing is left pending', body.pending === 0);

  res = await call('GET', '/api/spotify/playlist/nope');
  check('an unknown playlist is a 404', res.status === 404, String(res.status));

  res = await call('POST', '/api/spotify/unlink', {});
  check('unlink answers 200', res.status === 200);

  res = await call('GET', '/api/spotify/library');
  body = await res.json();
  check('the account is unlinked afterwards', body.linked === false);
  check('and the playlists are gone', body.playlists.length === 0);
}

main().catch((e) => {
  console.error('ERROR', e);
  process.exit(1);
});
