// /api/* — the whole backend, as one Pages Function.
//
// Pages serves the static files itself; this handles everything under /api.
// There is no long-lived process: each request loads the player document from
// D1, applies the command, and writes it back. Work that outlives the response
// (radio, mix building, lyrics, catalogue warming) goes to waitUntil.

import {
  ensureSchema, loadState, saveState, createUser, findUserByUsername, findUserByEmail, updateUserPass,
  setUserEmail, readCache, writeCache,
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

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

// Developer API + portal responses are read cross-origin (the portal is its own
// site). No credentials are ever allowed cross-origin — cookie sessions are not
// usable from another origin — so this only opens token-authenticated reads.
const CORS_H = { 'access-control-allow-origin': '*' };

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });

// The portal lives on its own origin and calls the auth endpoints directly, so
// EVERY reply from those has to carry the CORS header — success, wrong
// password, rate limited, mail provider down. Without it the browser discards a
// real answer and the caller only sees a TypeError, which the portal reports as
// "Cannot reach the API" even though the request arrived and was handled. The
// preflight passing while the response is blocked is what made this look like a
// network problem rather than a missing header.
const jsonAuth = (body, status = 200, headers = {}) => json(body, status, { ...CORS_H, ...headers });

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

// ---- player ----------------------------------------------------------------

async function loadPlayer(ctx, env, userId) {
  const [blob, cat] = await Promise.all([loadState(env, userId), getCatalog(env)]);

  // Cache-only. A cold catalogue means the chart arrives on a later poll instead
  // of holding this request open for fifteen seconds.
  if (cat.stale) ctx.waitUntil(warmCatalog(env, cat));

  return createPlayer({
    initial: blob,
    trending: cat.trending?.tracks || [],
    regionName: cat.region?.name || 'Worldwide',
  });
}

// Lyrics live outside the player document. The poll reads the cache only; a miss
// starts the provider chain in the background.
async function decorate(ctx, env, snap) {
  if (!snap.hasCurrent || !snap.current?.videoId) return snap;

  // The snapshot carries the account's provider order, so the cache key and
  // the chain follow it without another argument.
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

// Fields that background work (radio landing, mix building) actually owns.
// Everything else belongs to whichever command ran most recently.
const ASYNC_OWNED = [
  'queue', 'history', 'current', 'hasCurrent', 'transport', 'status',
  'mix', 'mixArtists', 'mixLoading', 'mixStartedAt', 'homePicks', 'homePicksSource',
];

// Background work outlives its request, and the player it holds is a snapshot of
// the document as it was. Writing that snapshot back verbatim resurrects stale
// state: a radio fetch that lands after you switch views would drag the view
// back with it. So if a newer command has written since, keep that document and
// graft on only what the background task owns.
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

// ---- access ----------------------------------------------------------------
// The rules themselves live in _lib/access.js, where they are pure and can be
// tested without a server. This wrapper is the part that touches D1.

// The budget, on the developer API only.
//
// Requests alone were the wrong unit: one response can carry a whole track, so
// "300 requests" was really "up to 300 tracks" and a script could take 740
// before anything noticed. Bytes are the unit that matches what a download
// actually costs.
//
// 4 GB is ~44 hours of playback at Opus's ~207 kbps — more than a day can
// hold, so no listener can reach it by listening. A script pulling faster than
// real time spends it in about half an hour and then waits.
//
// Applied by CREDENTIAL, not by path: any request carrying an `esm_` key is
// budgeted, whichever URL it uses, and only the website's own cookie sessions
// are exempt. That was the owner's call — normal listening stays uncapped — and
// tying it to the credential rather than the path is what stops a key from
// dodging the budget by calling /api/stream instead of /api/v1/stream.
const STREAM_WINDOW_SEC = 24 * 60 * 60;
const STREAM_MAX_REQUESTS = 4000;
const STREAM_MAX_BYTES = 4_000_000_000; // 4 GB per account per window

// The website's own path is uncapped by volume but not unthrottled: without
// this, one session could spin on /api/stream and burn D1 reads and bandwidth.
// 600 requests per 10 minutes is far beyond seeking through tracks, and it
// does not accumulate — the byte budget is a separate row.
const SITE_STREAM_MAX = 600;
const SITE_STREAM_WINDOW_SEC = 10 * 60;

async function streamBudget(env, userId) {
  const state = await limits.peek(env, `stream:${userId}`);
  // A counter that cannot be read must not silence a working account.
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

// Charged after the response headers arrive, because that is the first moment
// the size is known. HEAD is the next-track prefetch: no body crosses the
// wire, so it counts as a request but not as bytes.
async function streamCharge(env, userId, state, res, method) {
  const bytes = method === 'HEAD' ? 0 : Number(res.headers.get('content-length') || 0) || 0;
  await limits.commit(env, `stream:${userId}`, state, { requests: 1, bytes }, STREAM_WINDOW_SEC);
}

// A positive answer is cached per (account, video). Without it, every Range
// request re-read and re-parsed the whole player document — and that document
// carries the queue, history, results and every playlist, so it is not small.
// A track is a dozen Range requests, which put real CPU on the free plan's
// hard 10 ms budget for no benefit: the answer cannot change while the track is
// playing. Misses are never cached, so a track that was just played is allowed
// on its first request.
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

// One decision per address per day, stored rather than re-rolled. Otherwise the
// gate and the register check could disagree about whether this client has to
// solve anything, and a "sometimes" gate would randomly block a signup.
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

// An email login needs a username for the account it may have to create. Derive
// one from the local part and walk suffixes until it is free.
async function uniqueUsername(env, email) {
  const local = String(email).split('@')[0] || '';
  let base = local.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 20);
  if (base.length < 3) base = `${base}user`.slice(0, 24);
  if (!auth.USERNAME_RE.test(base)) base = `user${Math.floor(Math.random() * 9000) + 1000}`;

  for (let n = 1; n <= 50; n++) {
    const candidate = (n === 1 ? base : `${base}${n}`).slice(0, 24);
    if (!(await findUserByUsername(env, candidate.toLowerCase()))) return candidate;
  }
  return `user${Date.now().toString(36).slice(-6)}`;
}

// ---- auth handlers ---------------------------------------------------------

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
    // Logged so a rejected signup can be diagnosed without guessing. The
    // password is never logged, only its length.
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

  // Optional, but worth having: it is what lets this account sign in with a
  // code later instead of creating a second account on the same address.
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

  // `token: true` is the portal path: it lives on another origin, where the
  // session cookie would never be sent, so the login token comes in the body.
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

  // Same work and the same message for "no such user" and "wrong password", so
  // neither the response nor the timing reveals which usernames exist.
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

  // A hash made with a lower work factor is upgraded in place on login, so
  // raising AUTH_ITERATIONS does not lock anyone out.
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

// ---- developer API (/api/v1) -------------------------------------------------
//
// A small, stable surface for other developers: find a track, start it, read
// the state, and get audio. It rides on the same player and the same stream
// proxy as the site; keys work on the full /api/cmd surface too, if a client
// wants more than this.

async function handleV1(ctx, env, request, url, path, method) {
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{5,20}$/;

  // The signed stream URL is the credential here: browsers cannot attach an
  // Authorization header to <audio src>, which is the whole point of the
  // exchange, so a valid `st` lets the request through without a key.
  if (path.startsWith('/v1/stream/') && (method === 'GET' || method === 'HEAD')) {
    const videoId = path.slice('/v1/stream/'.length).split('/')[0];
    const st = url.searchParams.get('st') || '';
    if (!VIDEO_ID_RE.test(videoId)) return json({ error: 'bad id' }, 400, CORS_H);

    // The token carries the account, because this request has no header to
    // identify one — and the byte budget has to be charged to somebody.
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

    // Tokens issued before this change carry no account. They live 5 minutes,
    // so an unattributable one is relayed without charging rather than refused.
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

  // Keys are rate limited; portal session tokens are not (they only reach the
  // key-management endpoints, never this handler, in normal use).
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
      track = body.track;                       // a full track from /v1/search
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

    // Same background-save contract as /api/cmd: radio fills the queue after
    // the response, and must not clobber a newer command when it lands.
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

    // The same rule the site's stream path uses: a key may stream what its
    // account has actually loaded, not any id it can name. Without this the
    // API was a general-purpose relay — and because keys are self-service, a
    // free account was the entire barrier. The documented flow (play, then
    // exchange) already satisfies it.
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

// ---- entry point -----------------------------------------------------------

export async function onRequest(ctx) {
  const { request, env } = ctx;
  const url = new URL(request.url);
  const path = '/' + (ctx.params.path || []).join('/');
  const method = request.method;

  try {
    if (path === '/health') {
      // `registration` is public on purpose: it lets both sign-up forms show the
      // invite field only when the server actually asks for one. A box that is
      // always visible but never read is worse than no box — it looks like the
      // code was supposed to do something.
      return json(
        { ok: true, backend: 'cloudflare-d1', registration: registrationMode(env) },
        200,
        CORS_H,
      );
    }

    // Preflight for the developer API and the portal. One global answer: the
    // endpoints that actually carry CORS responses are listed below, but a
    // generous OPTIONS costs nothing and keeps the list honest.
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

    // Cross-origin POSTs are refused unless they carry their own credential
    // (a bearer token — CSRF is about AMBIENT cookies, which a token is not)
    // or are the credential-establishing endpoints themselves, which never act
    // on an existing session. Everything else keeps the SameSite=Lax + Origin
    // belt-and-braces the site has.
    const openCrossOrigin = ['/auth/login', '/auth/register', '/auth/email/start', '/auth/email/verify'].includes(path);
    if (method === 'POST' && !keys.bearerToken(request) && !openCrossOrigin && !auth.sameOrigin(request)) {
      return json({ error: 'Cross-origin request refused.' }, 403);
    }

    if (path === '/auth/register' && method === 'POST') return handleRegister(ctx, env, request);
    if (path === '/auth/login' && method === 'POST') return handleLogin(ctx, env, request);

    // ---- email codes -------------------------------------------------------
    // Step one sends a code. It answers the same way whether or not an account
    // exists, so the endpoint cannot be used to discover addresses.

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

      // First code for an address creates the account; after that it is a login.
      let row = await findUserByEmail(env, email);
      let created = false;
      if (!row) {
        // Checked here rather than up front: answering before the code is
        // verified would tell an unauthenticated caller whether an address
        // already has an account.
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
      // Works with the cookie or with the portal's bearer session token.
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

    // ---- gate --------------------------------------------------------------
    // Runs before the site and before any account exists. Keyed on the public
    // IP Cloudflare reports (cf-connecting-ip), so a pass solved on one address
    // does not transfer to another.

    if (path === '/gate' && method === 'GET') {
      const ip = auth.clientIp(request);
      const decision = await gateDecision(env, ip);
      const required = decision === 'challenge' && !(await humanPass(env, request, ip));
      return json({ required, registration: registrationMode(env) }, 200, CORS_H);
    }

    if (path === '/captcha' && method === 'GET') {
      // Every challenge is a D1 row, so an unthrottled endpoint is the cheapest
      // way to burn the free plan's daily write budget. 60 per 10 minutes is
      // far more than a person reloading a puzzle needs — and loose enough that
      // running the test suites a few times in a row does not trip it.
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

    // ---- developer API ------------------------------------------------------
    // /api/v1 authenticates itself with a Bearer key, so it runs before the
    // session gate. See handleV1 below.

    if (path.startsWith('/v1/') && (method === 'GET' || method === 'POST' || method === 'HEAD')) {
      return handleV1(ctx, env, request, url, path, method);
    }

    // ---- everything below requires a session ------------------------------

    // A cookie, or an API key — and deliberately NOT a session token.
    //
    // A session token in the Authorization header exists for one reason: the
    // portal lives on another origin, cannot carry a cookie, and has to manage
    // keys. Accepting it everywhere made a second front door to the player that
    // needed no key at all: log in with a password, take the token out of the
    // response body, and drive /api/cmd and /api/stream from anywhere. That is
    // the bypass this closes.
    //
    // So: cookie = the website. esm_ key = a program. Session token = key
    // management only.
    const cookieSession = await auth.readSession(env, request);
    const bearer = cookieSession ? null : await keys.resolveBearer(env, request);
    const keyManagement = path === '/keys' || path.startsWith('/keys/');

    const session = cookieSession
      || (bearer && (bearer.via === 'key' || keyManagement) ? bearer : null);
    if (!session) return json({ error: 'Not signed in.' }, 401);
    const userId = session.user.id;

    // A key is the API whichever URL it uses, so the byte budget has to follow
    // the credential rather than the path — otherwise /api/stream would be a
    // way around it. The cookie path is the website, which stays uncapped.
    const viaKey = session.via === 'key';

    // ---- API key management (portal) ---------------------------------------

    if (path === '/keys' && method === 'POST') {
      const body = await readJson(request);
      const made = await keys.createApiKey(env, userId, String(body.name || ''));
      if (made.error === 'too-many') {
        return json({ error: `That account already has ${keys.MAX_KEYS_PER_ACCOUNT} active keys.` }, 409, CORS_H);
      }
      // `token` is the plaintext key — this response is the only time it exists.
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

    // Attach (or change) the email on the signed-in account. Without this an
    // existing password account has no address for a code to match, so signing
    // in with a code creates a second account instead of finding this one.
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

    // Fetched once per page load, not polled: the artist list is ~40 KB.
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

      // Radio / mix building continues after this response. Save again only if
      // it actually changed something, so a plain command costs one write.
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
        // A key is the API whichever URL it uses, so this path is budgeted too.
        // Without that, a key could dodge the 4 GB by calling /api/stream
        // instead of /api/v1/stream and never touch the counter.
        const budget = await streamBudget(env, userId);
        if (!budget.ok) return streamRefusal(budget.reason);

        const res = await proxyAudio(request, videoId, env);
        ctx.waitUntil(streamCharge(env, userId, budget.state, res, method).catch(() => {}));
        return res;
      }

      // The website's own path: uncapped by volume, flood-guarded only. Nothing
      // is written to the budget, so site listening never eats the API's.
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

    // One iTunes lookup per artist tile, cached. Spread across many small
    // invocations instead of bursting subrequests inside the artist fetch.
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
