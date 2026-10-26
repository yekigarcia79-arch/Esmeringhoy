import {
  ensureSchema, loadState, saveState, createUser, findUserByUsername, findUserByEmail, updateUserPass,
  setUserEmail, readCache, writeCache, findUserBySpotify, setUserSpotify, createSpotifyUser,
  findUserById, saveSpotifyAccount, loadSpotifyAccount, deleteSpotifyAccount,
} from '../_lib/db.js';
import * as auth from '../_lib/auth.js';
import { startOtp, verifyOtp, normEmail, validEmail } from '../_lib/otp.js';
import { newChallenge, verifyChallenge } from '../_lib/captcha.js';
import { createPlayer } from '../_lib/player.js';
import { search as itSearch } from '../_lib/innertube.js';
import { getCatalog, warmCatalog, resolveArtistThumb } from '../_lib/catalog.js';
import { getLyrics, peekLyrics } from '../_lib/lyrics.js';
import { proxyAudio } from '../_lib/stream.js';
import * as keys from '../_lib/keys.js';
import * as limits from '../_lib/limits.js';
import { mayStream, registrationRefusal, registrationMode } from '../_lib/access.js';
import * as spotify from '../_lib/spotify.js';
import * as spLib from '../_lib/spotifylibrary.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

const CORS_H = { 'access-control-allow-origin': '*' };

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });

const jsonAuth = (body, status = 200, headers = {}) => json(body, status, { ...CORS_H, ...headers });

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function loadPlayer(ctx, env, userId) {
  const [blob, cat] = await Promise.all([loadState(env, userId), getCatalog(env)]);

  if (cat.stale) ctx.waitUntil(warmCatalog(env, cat));

  return createPlayer({
    initial: blob,
    trending: cat.trending?.tracks || [],
    regionName: cat.region?.name || 'Worldwide',
  });
}

async function decorate(ctx, env, snap) {
  if (!snap.hasCurrent || !snap.current?.videoId) return snap;

  const cached = await peekLyrics(env, snap.current.videoId, snap.lyricSources);
  snap.lyrics = cached || {
    loaded: false, synced: false, instrumental: false, notFound: false,
    plain: '', lines: [], source: '', sourceName: '',
  };
  snap.lyricsPending = !cached;
  if (!cached) ctx.waitUntil(getLyrics(env, snap.current, snap.lyricSources).catch(() => {}));
  return snap;
}

async function persist(env, userId, player) {
  await saveState(env, userId, player.serialize());
}

const ASYNC_OWNED = [
  'queue', 'history', 'current', 'hasCurrent', 'transport', 'status',
  'mix', 'mixArtists', 'mixLoading', 'mixStartedAt', 'homePicks', 'homePicksSource',
];

async function persistBackground(env, userId, player, before) {
  await player.pending();
  const after = player.serialize();
  if (JSON.stringify(after) === before) return;

  const fresh = await loadState(env, userId).catch(() => null);
  if (fresh && Number(fresh.rev) > Number(after.rev)) {
    for (const k of ASYNC_OWNED) fresh[k] = after[k];
    fresh.rev = Number(fresh.rev) + 1;
    await saveState(env, userId, fresh);
    return;
  }
  await saveState(env, userId, after);
}

const secs = () => Math.floor(Date.now() / 1000);

const STREAM_WINDOW_SEC = 24 * 60 * 60;
const STREAM_MAX_REQUESTS = 4000;
const STREAM_MAX_BYTES = 4_000_000_000;

const SITE_STREAM_MAX = 600;
const SITE_STREAM_WINDOW_SEC = 10 * 60;

async function streamBudget(env, userId) {
  const state = await limits.peek(env, `stream:${userId}`);
  if (state.failed) return { ok: true, state };
  if (state.bytes >= STREAM_MAX_BYTES) return { ok: false, state, reason: 'bytes' };
  if (state.count >= STREAM_MAX_REQUESTS) return { ok: false, state, reason: 'requests' };
  return { ok: true, state };
}

function streamRefusal(reason, headers = {}) {
  const error = reason === 'bytes'
    ? 'This account has used its audio allowance for the day. It resets within 24 hours.'
    : 'Too many stream requests. Slow down.';
  return json({ error }, 429, headers);
}

async function streamCharge(env, userId, state, res, method) {
  const bytes = method === 'HEAD' ? 0 : Number(res.headers.get('content-length') || 0) || 0;
  await limits.commit(env, `stream:${userId}`, state, { requests: 1, bytes }, STREAM_WINDOW_SEC);
}

const allowedTracks = new Map();
const ALLOWED_TTL_MS = 10 * 60 * 1000;
const ALLOWED_MAX = 500;

async function streamAllowed(env, userId, videoId) {
  if (!videoId) return false;

  const key = `${userId}:${videoId}`;
  const seen = allowedTracks.get(key);
  if (seen && Date.now() - seen < ALLOWED_TTL_MS) return true;

  const doc = await loadState(env, userId).catch(() => null);
  if (!mayStream(doc, videoId)) return false;

  if (allowedTracks.size >= ALLOWED_MAX) allowedTracks.clear();
  allowedTracks.set(key, Date.now());
  return true;
}

async function humanPass(env, request, ip) {
  const token = auth.parseCookies(request.headers.get('cookie'))[auth.HUMAN_COOKIE];
  if (!token) return false;
  const row = await readCache(env, `hp:${token}`).catch(() => null);
  return Boolean(row && row.expiresAt > secs() && row.value?.ip === ip);
}

async function gateDecision(env, ip) {
  const t = secs();
  const cached = await readCache(env, `ipgate:${ip}`).catch(() => null);
  if (cached && cached.expiresAt > t) return cached.value;

  const seen = await readCache(env, `ipseen:${ip}`).catch(() => null);
  const fresh = !seen || seen.expiresAt <= t;
  const decision = fresh || Math.random() < 0.2 ? 'challenge' : 'pass';

  await writeCache(env, `ipseen:${ip}`, 1, t + 86400);
  await writeCache(env, `ipgate:${ip}`, decision, t + 86400);
  return decision;
}

async function uniqueName(env, rawSeed) {
  let base = String(rawSeed || '').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 20);
  if (base.length < 3) base = `${base}user`.slice(0, 24);
  if (!auth.USERNAME_RE.test(base)) base = `user${Math.floor(Math.random() * 9000) + 1000}`;

  for (let n = 1; n <= 50; n++) {
    const candidate = (n === 1 ? base : `${base}${n}`).slice(0, 24);
    if (!(await findUserByUsername(env, candidate.toLowerCase()))) return candidate;
  }
  return `user${Date.now().toString(36).slice(-6)}`;
}

async function uniqueUsername(env, email) {
  return uniqueName(env, String(email).split('@')[0] || '');
}

function backTo(location, extra = {}) {
  return new Response(null, {
    status: 302,
    headers: { location, 'cache-control': 'no-store', ...extra },
  });
}

function sameSiteNavigation(request) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return auth.sameOrigin(request);
}

function spotifyFailure(e) {
  const code = e?.code || '';
  if (code === 'reconnect' || code === 'unlinked') {
    return json({ error: 'Spotify needs to be connected again.', reconnect: true }, 409, CORS_H);
  }
  if (code === 'missing') return json({ error: 'That playlist is not imported yet.' }, 404, CORS_H);
  if (e?.status === 403) {
    return json({ error: 'Spotify refused the request for this account.' }, 403, CORS_H);
  }
  console.error('[spotify] library', String(e?.message || e).slice(0, 160));
  return json({ error: 'Spotify did not answer. Try again in a moment.' }, 502, CORS_H);
}

async function handleRegister(ctx, env, request) {
  const ip = auth.clientIp(request);
  if (await auth.tooManyAttempts(env, ip)) {
    return jsonAuth({ error: 'Too many attempts. Try again later.' }, 429);
  }

  const body = await readJson(request);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');

  const refused = registrationRefusal(env, body);
  if (refused) return jsonAuth({ error: refused }, 403);

  if (!auth.USERNAME_RE.test(username)) {
    console.log('[register] reject=username', JSON.stringify({
      len: username.length,
      hasSpace: /\s/.test(username),
      hasAt: username.includes('@'),
    }), 'passLen=' + password.length);
    return jsonAuth({ error: 'Username must be 3–24 characters: letters, numbers, dot, dash or underscore.' }, 400);
  }
  if (password.length < auth.MIN_PASSWORD) {
    console.log('[register] reject=password', 'passLen=' + password.length);
    return jsonAuth({ error: `Password must be at least ${auth.MIN_PASSWORD} characters.` }, 400);
  }
  if (password.length > 200) return jsonAuth({ error: 'Password is too long.' }, 400);

  const lc = username.toLowerCase();
  if (await findUserByUsername(env, lc)) {
    await auth.noteAttempt(env, ip, false);
    return jsonAuth({ error: 'That username is taken.' }, 409);
  }

  const email = normEmail(String(body.email || ''));
  if (email) {
    if (!validEmail(email)) {
      return jsonAuth({ error: 'That does not look like an email address.' }, 400);
    }
    if (await findUserByEmail(env, email)) {
      return jsonAuth({ error: 'That email is already on another account.' }, 409);
    }
  }

  const hash = await auth.hashPassword(password, auth.iterationsFor(env));
  const id = await createUser(env, username, lc, hash, email || null);
  if (!id) return jsonAuth({ error: 'Could not create the account.' }, 500);

  const token = await auth.startSession(env, id);
  await auth.noteAttempt(env, ip, true);

  const player = await loadPlayer(ctx, env, id);
  const snap = await decorate(ctx, env, player.snapshot());

  return jsonAuth(
    { user: { id, username, email: email || null }, state: snap, ...(body.token === true ? { token } : {}) },
    200,
    { 'set-cookie': auth.sessionCookie(token, auth.isSecure(request)) },
  );
}

async function handleLogin(ctx, env, request) {
  const ip = auth.clientIp(request);
  if (await auth.tooManyAttempts(env, ip)) {
    return jsonAuth({ error: 'Too many attempts. Try again in a few minutes.' }, 429);
  }

  const body = await readJson(request);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) return jsonAuth({ error: 'Enter a username and password.' }, 400);

  const row = await findUserByUsername(env, username.toLowerCase());
  const target = auth.iterationsFor(env);

  if (!row) {
    await auth.dummyVerify(password);
    await auth.noteAttempt(env, ip, false);
    return jsonAuth({ error: 'Wrong username or password.' }, 401);
  }

  const { ok, needsRehash } = await auth.verifyPassword(password, row.pass, target);
  if (!ok) {
    await auth.noteAttempt(env, ip, false);
    return jsonAuth({ error: 'Wrong username or password.' }, 401);
  }

  if (needsRehash) {
    await updateUserPass(env, row.id, await auth.hashPassword(password, target));
  }

  await auth.noteAttempt(env, ip, true);
  await auth.purgeExpiredSessions(env);

  const token = await auth.startSession(env, row.id);
  const player = await loadPlayer(ctx, env, row.id);
  const snap = await decorate(ctx, env, player.snapshot());

  return jsonAuth(
    {
      user: { id: Number(row.id), username: row.username, email: row.email_lc || null },
      state: snap,
      ...(body.token === true ? { token } : {}),
    },
    200,
    { 'set-cookie': auth.sessionCookie(token, auth.isSecure(request)) },
  );
}

async function handleV1(ctx, env, request, url, path, method) {
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{5,20}$/;

  if (path.startsWith('/v1/stream/') && (method === 'GET' || method === 'HEAD')) {
    const videoId = path.slice('/v1/stream/'.length).split('/')[0];
    const st = url.searchParams.get('st') || '';
    if (!VIDEO_ID_RE.test(videoId)) return json({ error: 'bad id' }, 400, CORS_H);

    let userId = 0;
    if (st) {
      const tok = await keys.validStreamToken(env, st, videoId);
      if (!tok) return json({ error: 'Missing key or signed URL.' }, 401, CORS_H);
      userId = Number(tok.userId) || 0;
    } else {
      const who = await keys.resolveBearer(env, request);
      if (!who) return json({ error: 'Missing key or signed URL.' }, 401, CORS_H);
      userId = who.user.id;
    }

    let budget = { ok: true, state: null };
    if (userId) {
      budget = await streamBudget(env, userId);
      if (!budget.ok) return streamRefusal(budget.reason, CORS_H);
    }

    const res = await proxyAudio(request, videoId, env);
    if (userId && budget.state) {
      ctx.waitUntil(streamCharge(env, userId, budget.state, res, method).catch(() => {}));
    }

    const headers = new Headers(res.headers);
    headers.set('access-control-allow-origin', '*');
    headers.set('access-control-expose-headers', 'content-range, content-length');
    return new Response(res.body, { status: res.status, headers });
  }

  const who = await keys.resolveBearer(env, request);
  if (!who) return json({ error: 'Missing or invalid API key.' }, 401, CORS_H);

  if (who.via === 'key' && (await keys.keyOverLimit(env, who.keyId))) {
    return json({ error: `Rate limit: ${keys.RL_MAX} requests per minute per key.` }, 429, CORS_H);
  }

  if (path === '/v1/search' && method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim();
    if (!q) return json({ error: 'Pass ?q= a search string.' }, 400, CORS_H);
    try {
      return json({ tracks: await itSearch(q) }, 200, CORS_H);
    } catch (e) {
      return json({ error: 'Search failed', detail: e?.message || String(e) }, 502, CORS_H);
    }
  }

  if (path === '/v1/play' && method === 'POST') {
    const body = await readJson(request);
    let track = null;

    if (body.track && typeof body.track === 'object' && body.track.videoId) {
      track = body.track;
    } else if (VIDEO_ID_RE.test(String(body.videoId || ''))) {
      track = { videoId: String(body.videoId), title: String(body.title || body.videoId), artist: String(body.artist || '') };
    } else if (body.q) {
      try {
        const found = await itSearch(String(body.q));
        track = found[0] || null;
      } catch {
        track = null;
      }
    }
    if (!track) return json({ error: 'Pass a track object, a videoId, or a q to search.' }, 400, CORS_H);

    const player = await loadPlayer(ctx, env, who.user.id);
    const snap = await player.dispatch({ cmd: 'play', track });
    await persist(env, who.user.id, player);

    const before = JSON.stringify(player.serialize());
    ctx.waitUntil(persistBackground(env, who.user.id, player, before).catch(() => {}));

    return json({ state: snap }, 200, CORS_H);
  }

  if (path === '/v1/state' && method === 'GET') {
    const player = await loadPlayer(ctx, env, who.user.id);
    return json({ state: player.snapshot() }, 200, CORS_H);
  }

  if (path.startsWith('/v1/stream-url/') && method === 'POST') {
    const videoId = path.slice('/v1/stream-url/'.length).split('/')[0];
    if (!VIDEO_ID_RE.test(videoId)) return json({ error: 'bad id' }, 400, CORS_H);

    const doc = await loadState(env, who.user.id).catch(() => null);
    if (!mayStream(doc, videoId)) {
      return json({ error: 'That track is not in this account’s player. Play it first.' }, 403, CORS_H);
    }

    const st = await keys.issueStreamToken(env, videoId, who.keyId || 0, who.user.id);
    return json(
      { url: `/api/v1/stream/${videoId}?st=${st}`, expiresInSeconds: keys.STREAM_TOKEN_TTL },
      200,
      CORS_H,
    );
  }

  return json({ error: 'no such endpoint' }, 404, CORS_H);
}

export async function onRequest(ctx) {
  const { request, env } = ctx;
  const url = new URL(request.url);
  const path = '/' + (ctx.params.path || []).join('/');
  const method = request.method;

  try {
    if (path === '/health') {
      return json(
        {
          ok: true,
          backend: 'cloudflare-d1',
          registration: registrationMode(env),
          spotify: spotify.spotifyConfig(env, url.origin).configured,
          spotifyVault: spotify.vaultEnabled(env),
        },
        200,
        CORS_H,
      );
    }

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS_H,
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, range',
          'access-control-expose-headers': 'content-range, content-length',
          'access-control-max-age': '86400',
        },
      });
    }

    await ensureSchema(env);

    const openCrossOrigin = ['/auth/login', '/auth/register', '/auth/email/start', '/auth/email/verify'].includes(path);
    if (method === 'POST' && !keys.bearerToken(request) && !openCrossOrigin && !auth.sameOrigin(request)) {
      return json({ error: 'Cross-origin request refused.' }, 403);
    }

    if (path === '/auth/register' && method === 'POST') return handleRegister(ctx, env, request);
    if (path === '/auth/login' && method === 'POST') return handleLogin(ctx, env, request);

    if (path === '/auth/email/start' && method === 'POST') {
      const body = await readJson(request);
      const r = await startOtp(env, String(body.email || ''), auth.clientIp(request));
      if (!r.ok) return jsonAuth({ error: r.error }, r.status || 400);
      return jsonAuth({ ok: true, expiresIn: r.ttl });
    }

    if (path === '/auth/email/verify' && method === 'POST') {
      const ip = auth.clientIp(request);
      if (await auth.tooManyAttempts(env, ip)) {
        return jsonAuth({ error: 'Too many attempts. Try again in a few minutes.' }, 429);
      }

      const body = await readJson(request);
      const email = normEmail(String(body.email || ''));
      const r = await verifyOtp(env, email, String(body.code || ''), ip);
      if (!r.ok) {
        await auth.noteAttempt(env, ip, false);
        return jsonAuth({ error: r.error }, 401);
      }
      await auth.noteAttempt(env, ip, true);

      let row = await findUserByEmail(env, email);
      let created = false;
      if (!row) {
        const refused = registrationRefusal(env, body);
        if (refused) return jsonAuth({ error: refused }, 403);

        const username = await uniqueUsername(env, email);
        const id = await createUser(env, username, username.toLowerCase(), '', email);
        if (!id) return jsonAuth({ error: 'Could not create the account.' }, 500);
        row = await findUserByEmail(env, email);
        created = true;
      }

      const token = await auth.startSession(env, row.id);
      const player = await loadPlayer(ctx, env, row.id);
      const snap = await decorate(ctx, env, player.snapshot());

      return jsonAuth(
        {
          user: { id: Number(row.id), username: row.username, email: row.email_lc || null },
          created, state: snap,
          ...(body.token === true ? { token } : {}),
        },
        200,
        { 'set-cookie': auth.sessionCookie(token, auth.isSecure(request)) },
      );
    }

    if (path === '/auth/logout' && method === 'POST') {
      const session = await auth.readSession(env, request) || await keys.resolveBearer(env, request);
      await auth.endSession(env, session?.tokenHash);
      return json({ ok: true }, 200, {
        'set-cookie': auth.clearedCookie(auth.isSecure(request)),
        ...CORS_H,
      });
    }

    if (path === '/auth/me') {
      const session = await auth.readSession(env, request) || await keys.resolveBearer(env, request);
      if (!session) return json({ user: null }, 401, CORS_H);
      return json({ user: session.user, backend: 'cloudflare-d1' }, 200, CORS_H);
    }

    if (path === '/auth/spotify/start' && method === 'GET') {
      const cfg = spotify.spotifyConfig(env, url.origin);
      if (!cfg.configured) return backTo('/?spotify=config');

      const ip = auth.clientIp(request);
      if ((await limits.hit(env, 'spstart:' + ip, 20, 600)).over) return backTo('/?spotify=rate');

      const wantsLink = url.searchParams.get('link') === '1';
      const session = wantsLink ? await auth.readSession(env, request) : null;
      if (wantsLink && (!session || !sameSiteNavigation(request))) return backTo('/?spotify=state');

      const { state, verifier, challenge } = await spotify.newState();
      const invite = String(url.searchParams.get('invite') || '').slice(0, 64);
      const link = session ? Number(session.user.id) : 0;

      await writeCache(env, 'spstate:' + state, { verifier, ip, invite, link }, secs() + spotify.STATE_TTL);

      return backTo(spotify.authorizeUrl(cfg, state, challenge), {
        'set-cookie': spotify.stateCookie(state, auth.isSecure(request)),
      });
    }

    if (path === '/auth/spotify/callback' && method === 'GET') {
      const cfg = spotify.spotifyConfig(env, url.origin);
      const secure = auth.isSecure(request);
      const fail = (reason, detail) => backTo(
        '/?spotify=' + reason + (detail ? '&d=' + encodeURIComponent(detail) : ''),
        { 'set-cookie': spotify.clearedStateCookie(secure) },
      );

      if (!cfg.configured) return fail('config');
      if (url.searchParams.get('error')) return fail('denied');

      const state = String(url.searchParams.get('state') || '');
      const code = String(url.searchParams.get('code') || '');
      const cookie = auth.parseCookies(request.headers.get('cookie'))[spotify.STATE_COOKIE] || '';

      if (!state || !code || cookie !== state) return fail('state');

      const row = await readCache(env, 'spstate:' + state).catch(() => null);
      if (!row || row.expiresAt <= secs()) return fail('state');
      await writeCache(env, 'spstate:' + state, { used: true }, 0);

      if (row.value?.ip !== auth.clientIp(request)) return fail('state');

      let tokens;
      try {
        tokens = await spotify.exchangeCode(cfg, code, row.value.verifier);
      } catch (e) {
        const detail = String(e?.message || e).slice(0, 120);
        console.error('[spotify] exchange', detail);
        return fail('exchange', detail);
      }

      let profile;
      try {
        profile = await spotify.fetchProfile(tokens.access_token);
      } catch (e) {
        const detail = String(e?.message || e).slice(0, 120);
        console.error('[spotify] profile', detail);
        return fail(e?.status === 403 ? 'notallowed' : 'profile', detail);
      }

      const spotifyId = String(profile?.id || '');
      if (!spotifyId) return fail('profile', 'no id in the profile');

      const email = normEmail(String(profile?.email || ''));
      const linkUserId = Number(row.value?.link || 0);

      let user = null;

      if (linkUserId) {
        const target = await findUserById(env, linkUserId);
        if (!target) return fail('state');

        const owner = await findUserBySpotify(env, spotifyId);
        if (owner && Number(owner.id) !== linkUserId) return fail('taken');
        if (target.spotify_id && String(target.spotify_id) !== spotifyId) return fail('taken');

        if (!target.spotify_id) await setUserSpotify(env, target.id, spotifyId);
        user = target;
      } else {
        user = await findUserBySpotify(env, spotifyId);

        if (!user && email) {
          const byEmail = await findUserByEmail(env, email);
          if (byEmail && !byEmail.spotify_id) {
            await setUserSpotify(env, byEmail.id, spotifyId);
            user = byEmail;
          }
        }

        if (!user) {
          const refused = registrationRefusal(env, { invite: row.value?.invite });
          if (refused) return fail('closed');

          const name = await uniqueName(env, spotify.usernameSeed(profile));
          const id = await createSpotifyUser(env, name, name.toLowerCase(), spotifyId, email || null);
          if (!id) return fail('error');

          user = await findUserBySpotify(env, spotifyId);
          if (!user) return fail('error');
        }
      }

      try {
        await saveSpotifyAccount(env, user.id, {
          spotify_id: spotifyId,
          secret: await spotify.sealSecret(env, tokens.refresh_token || ''),
          scope: String(tokens.scope || spotify.SCOPE),
          access_token: String(tokens.access_token || ''),
          access_expires: secs() + Math.max(60, Number(tokens.expires_in || 3600)),
          linked_at: secs(),
        });
      } catch (e) {
        console.error('[spotify] token store', String(e?.message || e).slice(0, 120));
      }

      const token = await auth.startSession(env, user.id);

      const headers = new Headers({ location: '/?spotify=linked', 'cache-control': 'no-store' });
      headers.append('set-cookie', auth.sessionCookie(token, secure));
      headers.append('set-cookie', spotify.clearedStateCookie(secure));

      return new Response(null, { status: 302, headers });
    }

    if (path === '/gate' && method === 'GET') {
      const ip = auth.clientIp(request);
      const decision = await gateDecision(env, ip);
      const required = decision === 'challenge' && !(await humanPass(env, request, ip));
      return json(
        {
          required,
          registration: registrationMode(env),
          spotify: spotify.spotifyConfig(env, url.origin).configured,
          spotifyVault: spotify.vaultEnabled(env),
        },
        200,
        CORS_H,
      );
    }

    if (path === '/captcha' && method === 'GET') {
      const ip = auth.clientIp(request);
      if ((await limits.hit(env, `cap:${ip}`, 60, 600)).over) {
        return json({ error: 'Too many challenges. Wait a moment.' }, 429);
      }
      return json(await newChallenge(env, ip));
    }

    if (path === '/captcha/verify' && method === 'POST') {
      const body = await readJson(request);
      const res = await verifyChallenge(
        env,
        String(body.id || ''),
        Number(body.x),
        Number(body.moves),
        Number(body.ms),
        auth.clientIp(request),
      );
      if (!res.ok) return json({ ok: false, reason: res.reason }, 400);

      const token = crypto.randomUUID().replace(/-/g, '');
      await writeCache(env, `hp:${token}`, { ip: auth.clientIp(request) }, Math.floor(Date.now() / 1000) + 24 * 3600);
      return json({ ok: true }, 200, { 'set-cookie': auth.humanCookie(token, auth.isSecure(request)) });
    }

    if (path.startsWith('/v1/') && (method === 'GET' || method === 'POST' || method === 'HEAD')) {
      return handleV1(ctx, env, request, url, path, method);
    }

    const cookieSession = await auth.readSession(env, request);
    const bearer = cookieSession ? null : await keys.resolveBearer(env, request);
    const keyManagement = path === '/keys' || path.startsWith('/keys/');

    const session = cookieSession
      || (bearer && (bearer.via === 'key' || keyManagement) ? bearer : null);
    if (!session) return json({ error: 'Not signed in.' }, 401);
    const userId = session.user.id;

    const viaKey = session.via === 'key';

    if (path === '/keys' && method === 'POST') {
      const body = await readJson(request);
      const made = await keys.createApiKey(env, userId, String(body.name || ''));
      if (made.error === 'too-many') {
        return json({ error: `That account already has ${keys.MAX_KEYS_PER_ACCOUNT} active keys.` }, 409, CORS_H);
      }
      return json({ key: made }, 201, CORS_H);
    }

    if (path === '/keys' && method === 'GET') {
      return json({ keys: await keys.listApiKeys(env, userId) }, 200, CORS_H);
    }

    if (path.startsWith('/keys/') && method === 'DELETE') {
      const id = Number(path.slice('/keys/'.length));
      if (!Number.isInteger(id) || id <= 0) return json({ error: 'bad id' }, 400, CORS_H);
      const ok = await keys.revokeApiKey(env, userId, id);
      return ok ? json({ ok: true }, 200, CORS_H) : json({ error: 'not found' }, 404, CORS_H);
    }

    if (path === '/account/email' && method === 'POST') {
      const body = await readJson(request);
      const email = normEmail(String(body.email || ''));
      if (!validEmail(email)) {
        return json({ error: 'That does not look like an email address.' }, 400);
      }
      const owner = await findUserByEmail(env, email);
      if (owner && Number(owner.id) !== Number(userId)) {
        return json({ error: 'That email is already on another account.' }, 409);
      }
      await setUserEmail(env, userId, email);
      return json({ user: { ...session.user, email } });
    }

    if (path === '/state' && method === 'GET') {
      const player = await loadPlayer(ctx, env, userId);
      return json(await decorate(ctx, env, player.snapshot()));
    }

    if (path === '/spotify/library' && method === 'GET') {
      const cfg = spotify.spotifyConfig(env, url.origin);
      const account = await loadSpotifyAccount(env, userId);

      if (!account) return json({ configured: cfg.configured, linked: false, playlists: [] }, 200, CORS_H);

      const secret = await spotify.openSecret(env, account.secret).catch(() => '');

      return json(
        {
          configured: cfg.configured,
          linked: true,
          reconnect: !secret,
          spotifyId: String(account.spotify_id || ''),
          playlists: await spLib.library(env, userId),
        },
        200,
        CORS_H,
      );
    }

    if (path === '/spotify/sync' && method === 'POST') {
      if ((await limits.hit(env, `spsync:${userId}`, 90, 600)).over) {
        return json({ error: 'Slow down a moment, then continue the import.' }, 429, CORS_H);
      }

      const cfg = spotify.spotifyConfig(env, url.origin);
      if (!cfg.configured) return json({ error: 'Spotify is not configured on this server.' }, 400, CORS_H);

      const body = await readJson(request);
      const id = String(body.id || '');

      try {
        if (id) {
          const out = await spLib.syncTracks(env, cfg, userId, id, { offset: Number(body.offset) || 0 });
          return json(out, 200, CORS_H);
        }
        return json({ playlists: await spLib.syncPlaylists(env, cfg, userId) }, 200, CORS_H);
      } catch (e) {
        return spotifyFailure(e);
      }
    }

    if (path === '/spotify/resolve' && method === 'POST') {
      if ((await limits.hit(env, `spres:${userId}`, 240, 600)).over) {
        return json({ error: 'Slow down a moment, then continue.' }, 429, CORS_H);
      }

      const body = await readJson(request);
      const id = String(body.id || '');
      if (!id) return json({ error: 'Pass a playlist id.' }, 400, CORS_H);

      try {
        return json(await spLib.resolveSome(env, userId, id, Number(body.limit) || 8), 200, CORS_H);
      } catch (e) {
        return spotifyFailure(e);
      }
    }

    if (path.startsWith('/spotify/playlist/') && method === 'GET') {
      const id = decodeURIComponent(path.slice('/spotify/playlist/'.length));
      const detail = await spLib.playlistDetail(env, userId, id, {
        offset: Number(url.searchParams.get('offset')) || 0,
        limit: Number(url.searchParams.get('limit')) || 100,
      });
      return detail ? json(detail, 200, CORS_H) : json({ error: 'not found' }, 404, CORS_H);
    }

    if (path === '/spotify/unlink' && method === 'POST') {
      await deleteSpotifyAccount(env, userId);
      return json({ ok: true }, 200, CORS_H);
    }

    if (path === '/catalog' && method === 'GET') {
      const cat = await getCatalog(env);
      if (cat.stale) ctx.waitUntil(warmCatalog(env, cat));
      return json({
        ready: !cat.stale,
        country: cat.artists?.country || [],
        global: cat.artists?.global || [],
        trending: cat.trending?.tracks || [],
        countryName: cat.region?.name || 'Worldwide',
      });
    }

    if (path === '/cmd' && method === 'POST') {
      const body = await readJson(request);
      const player = await loadPlayer(ctx, env, userId);

      const snap = await player.dispatch(body);
      await persist(env, userId, player);

      const before = JSON.stringify(player.serialize());
      ctx.waitUntil(persistBackground(env, userId, player, before).catch(() => {}));

      return json(await decorate(ctx, env, snap));
    }

    if (path.startsWith('/stream/') && (method === 'GET' || method === 'HEAD')) {
      const videoId = path.slice('/stream/'.length).split('/')[0];

      if (!(await streamAllowed(env, userId, videoId))) {
        return json({ error: 'That track is not in this account’s player.' }, 403);
      }

      if (viaKey) {
        const budget = await streamBudget(env, userId);
        if (!budget.ok) return streamRefusal(budget.reason);

        const res = await proxyAudio(request, videoId, env);
        ctx.waitUntil(streamCharge(env, userId, budget.state, res, method).catch(() => {}));
        return res;
      }

      if ((await limits.hit(env, `sr:${userId}`, SITE_STREAM_MAX, SITE_STREAM_WINDOW_SEC)).over) {
        return streamRefusal('requests');
      }

      return proxyAudio(request, videoId, env);
    }

    if (path.startsWith('/playlist/') && method === 'GET') {
      const player = await loadPlayer(ctx, env, userId);
      const p = player.fullPlaylist(path.slice('/playlist/'.length));
      return p ? json(p) : json({ error: 'not found' }, 404);
    }

    if (path === '/thumb' && method === 'GET') {
      const name = url.searchParams.get('name') || '';
      const art = await resolveArtistThumb(env, name);
      if (!art) return new Response(null, { status: 204, headers: { 'cache-control': 'public, max-age=3600' } });
      return new Response(null, {
        status: 302,
        headers: { location: art, 'cache-control': 'public, max-age=604800' },
      });
    }

    return json({ error: 'no such endpoint' }, 404);
  } catch (e) {
    console.error('[api]', path, e?.message || e);
    return json({ error: 'Server error' }, 500);
  }
}
