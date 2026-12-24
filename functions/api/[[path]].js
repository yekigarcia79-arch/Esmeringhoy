import {
  ensureSchema, loadDoc, saveDevice, saveLibrary, splitDoc,
  createUser, findUserByUsername, findUserByEmail, findUserByEmailNorm, findUserById,
  updateUserPass, setUserEmail, activateUser, deleteSessionsForUser, readCache, writeCache,
} from '../_lib/db.js';
import * as auth from '../_lib/auth.js';
import { startOtp, verifyOtp, normEmail, validEmail } from '../_lib/otp.js';
import { checkEmail, canonicalEmail, ALLOWED_PROVIDER_LABELS } from '../_lib/emailpolicy.js';
import { issueToken, consumeToken, tokenStatus } from '../_lib/tokens.js';
import {
  sendActivation, sendPasswordReset, sendPasswordChanged, sendActivated, mailProvider, baseUrl,
} from '../_lib/mail.js';
import { verifyTurnstile, turnstileEnabled, turnstileSiteKey, turnstileError } from '../_lib/turnstile.js';
import { newChallenge, verifyChallenge } from '../_lib/captcha.js';
import { createPlayer } from '../_lib/player.js';
import { search as itSearch, searchFeed as itSearchFeed, setRegion, artistPage, albumPage, findMusicVideo, findSongVersion, player as itPlayer, radio as itRadio, homeFeed as itHome, extractTracks } from '../_lib/innertube.js';
import { findOnImvdb } from '../_lib/imvdb.js';
import { getCatalog, warmCatalog, resolveArtistThumb } from '../_lib/catalog.js';
import { readTaste, tasteTracks } from '../_lib/spotify.js';
import { getLyrics, peekLyrics, forgetLyrics } from '../_lib/lyrics.js';
import { resolve as resolveStream, proxyAudio, proxyVideo, proxyVideoLow } from '../_lib/stream.js';
import { fetchSpotifyPlaylist } from '../_lib/spotify-embed.js';
import * as keys from '../_lib/keys.js';
import * as limits from '../_lib/limits.js';
import { mayStream, registrationRefusal, registrationMode } from '../_lib/access.js';
import { sharedTrack, isTrackId } from '../_lib/share.js';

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

// Cloudflare resolves the visitor's country at the edge and hands it over on
// the request. Asking an external IP service from inside the Worker answers a
// different question — where the Worker egresses from — and then caches that
// answer for everybody.
function countryOf(request) {
  const raw = String(request?.cf?.country || request?.headers?.get('cf-ipcountry') || '').toUpperCase();
  // XX is "unknown", T1 is Tor; neither is a market worth a catalogue.
  return /^[A-Z]{2}$/.test(raw) && raw !== 'XX' && raw !== 'T1' ? raw : 'GLOBAL';
}

// A device is a login: the session's token hash. The website has one per
// browser, the developer API gets one per key, and neither can move the other.
const deviceOf = (session) => (session.via === 'key' ? `key-${session.keyId}` : session.tokenHash);

async function loadPlayer(ctx, env, userId, device) {
  const cc = countryOf(ctx.request);
  const [{ doc, libraryJson }, cat] = await Promise.all([
    loadDoc(env, userId, device),
    getCatalog(env, cc),
  ]);

  if (cat.stale) ctx.waitUntil(warmCatalog(env, cat, cc));

  return {
    player: createPlayer({
      initial: doc,
      trending: cat.trending?.tracks || [],
      regionName: cat.name,
    }),
    libraryJson,
  };
}

async function decorate(ctx, env, snap, resolved = null) {
  if (!snap.hasCurrent || !snap.current?.videoId) return snap;

  const cached = resolved || await peekLyrics(env, snap.current, snap.lyricSources);
  snap.lyrics = cached || {
    loaded: false, synced: false, instrumental: false, notFound: false,
    plain: '', lines: [], source: '', sourceName: '',
  };
  snap.lyricsPending = !cached;
  if (!cached) ctx.waitUntil(getLyrics(env, snap.current, snap.lyricSources).catch(() => {}));
  return snap;
}

async function persist(env, userId, device, player, libraryJson) {
  const { library, session } = splitDoc(player.serialize());
  await saveDevice(env, userId, device, session);

  // Only touch the shared row when account data actually moved. Two devices
  // playing at once would otherwise overwrite each other's library.
  const lib = JSON.stringify(library);
  if (lib !== libraryJson) await saveLibrary(env, userId, library);
  return lib;
}

// Work that settles after the response — a radio fill, a mix build. When the
// stored document has moved on since, only these may be merged into it.
//
// `current`, `transport` and `status` are deliberately absent: if another
// command already advanced the document, it decided what plays, and letting a
// slow radio fill write its older track back is how the previous song came
// back when you returned to the tab.
const ASYNC_MERGE = [
  'queue', 'history',
  'mix', 'mixArtists', 'mixLoading', 'mixStartedAt', 'homePicks', 'homePicksSource',
];

async function persistBackground(env, userId, device, player, before, libraryJson) {
  await player.pending();
  const after = player.serialize();
  if (JSON.stringify(after) === before) return;

  const fresh = await loadDoc(env, userId, device).catch(() => null);
  if (fresh && Number(fresh.doc.rev) > Number(after.rev)) {
    const merged = { ...fresh.doc };
    for (const k of ASYNC_MERGE) merged[k] = after[k];

    // A fill is async work and may claim the queue — but the listener can add
    // tracks while it runs, and those arrived after the fill was computed. The
    // fill's queue would drop them, so keep the fresh row's own tracks in front
    // of the new fill instead of overwriting the whole list.
    if (Array.isArray(fresh.doc.queue) && Array.isArray(after.queue)) {
      const mine = fresh.doc.queue.filter((t) => !t.radio);
      const fill = after.queue.filter((t) => t.radio);
      merged.queue = mine.concat(fill);
    }

    merged.rev = Number(merged.rev) + 1;

    const split = splitDoc(merged);
    await saveDevice(env, userId, device, split.session);
    const lib = JSON.stringify(split.library);
    if (lib !== fresh.libraryJson) await saveLibrary(env, userId, split.library);
    return;
  }
  await persist(env, userId, device, player, libraryJson);
}

const secs = () => Math.floor(Date.now() / 1000);

const STREAM_WINDOW_SEC = 24 * 60 * 60;
const STREAM_MAX_REQUESTS = 4000;
const STREAM_MAX_BYTES = 4_000_000_000;

const SITE_STREAM_MAX = 600;
const SITE_STREAM_WINDOW_SEC = 10 * 60;

// One batch of a playlist import is ten lookups; a 500-track file is fifty of
// them, so the window has to be roomy enough for two big imports in a row.
const SITE_IMPORT_MAX = 400;
const SITE_IMPORT_WINDOW_SEC = 10 * 60;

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

async function streamAllowed(env, userId, device, videoId) {
  if (!videoId) return false;

  const key = `${userId}:${device}:${videoId}`;
  const seen = allowedTracks.get(key);
  if (seen && Date.now() - seen < ALLOWED_TTL_MS) return true;

  // The track has to be in *this device's* player. Another device on the same
  // account playing it does not make it streamable here.
  const { doc } = await loadDoc(env, userId, device).catch(() => ({ doc: null }));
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

const publicBase = (env) => baseUrl(env);

const activationLink = (env, token) => `${publicBase(env)}/api/auth/activate?token=${encodeURIComponent(token)}`;
const resetLink = (env, token) => `${publicBase(env)}/reset?token=${encodeURIComponent(token)}`;

// Issues a fresh activation token and mails it. Returns { ok } so callers can
// decide whether a delivery failure is worth telling the user about.
async function issueActivation(env, user) {
  const { token, ttl } = await issueToken(env, Number(user.id), 'activation');
  const link = activationLink(env, token);
  try {
    await sendActivation(env, user.email_lc, {
      username: user.username,
      link,
      hours: Math.round(ttl / 3600),
    });
    return { ok: true, link };
  } catch (e) {
    console.error('[activation] send failed:', e?.message || e);
    return { ok: false, link };
  }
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

  // Server-side bot check. The widget on the page is a hint; this is the gate.
  const human = await verifyTurnstile(env, body.turnstileToken, ip, request);
  if (!human.ok) {
    await auth.noteAttempt(env, ip, false);
    return jsonAuth({ error: turnstileError(human.reason) }, 403);
  }

  if (!auth.USERNAME_RE.test(username)) {
    return jsonAuth({ error: 'Username must be 3–24 characters: letters, numbers, dot, dash or underscore.' }, 400);
  }
  if (password.length < auth.MIN_PASSWORD) {
    return jsonAuth({ error: `Password must be at least ${auth.MIN_PASSWORD} characters.` }, 400);
  }
  if (password.length > 200) return jsonAuth({ error: 'Password is too long.' }, 400);

  const lc = username.toLowerCase();
  if (await findUserByUsername(env, lc)) {
    await auth.noteAttempt(env, ip, false);
    return jsonAuth({ error: 'That username is taken.' }, 409);
  }

  // Registration now requires a supported mailbox, because the account cannot
  // be activated without one.
  const checked = await checkEmail(env, body.email);
  if (!checked.ok) {
    await auth.noteAttempt(env, ip, false);
    return jsonAuth({ error: checked.error, code: checked.code }, 400);
  }

  // The duplicate check runs on the canonical form, so john.smith@gmail.com
  // cannot become a second account next to johnsmith@gmail.com.
  if (await findUserByEmailNorm(env, checked.emailNorm)) {
    await auth.noteAttempt(env, ip, false);
    return jsonAuth(
      { error: 'An account already uses that email address. Sign in, or reset the password.', code: 'duplicate' },
      409,
    );
  }

  const hash = await auth.hashPassword(password, auth.iterationsFor(env));
  const id = await createUser(env, username, lc, hash, checked.email, {
    status: 'pending',
    emailNorm: checked.emailNorm,
    // Recorded, not required: the desktop client registers without the box and
    // a hard requirement here would lock it out. The timestamp is what makes
    // the consent provable later.
    termsAccepted: body.terms === true,
  });
  if (!id) return jsonAuth({ error: 'Could not create the account.' }, 500);

  await auth.noteAttempt(env, ip, true);

  const user = { id, username, email_lc: checked.email };
  const sent = await issueActivation(env, user);

  const payload = {
    pending: true,
    email: checked.email,
    message: 'Check your inbox for the activation link.',
  };

  // Local development and the test suite have no mailbox. This flag is read
  // from the Worker environment only — production never sets it — and it puts
  // the link in the response so the flow can be exercised end to end.
  if (String(env.AUTH_TEST_MODE || '') === '1') payload.activationUrl = sent.link;

  if (!sent.ok) {
    payload.warning = 'The account was created, but the activation email could not be sent. Use “Resend activation” on the sign-in page.';
    payload.mailFailed = true;
  }

  // Deliberately no session cookie: an unactivated account is not signed in.
  return jsonAuth(payload, 200);
}

async function handleLogin(ctx, env, request) {
  const ip = auth.clientIp(request);
  if (await auth.tooManyAttempts(env, ip)) {
    return jsonAuth({ error: 'Too many attempts. Try again in a few minutes.' }, 429);
  }

  const body = await readJson(request);

  // The bot check runs before the password is even looked at. A token that was
  // never issued for this origin is worthless, so a scripted login never
  // reaches the comparison below. It deliberately does not count toward the
  // per-IP attempt budget: a visitor whose widget failed to load should not be
  // locked out of their own account for it.
  const human = await verifyTurnstile(env, body.turnstileToken, ip, request);
  if (!human.ok) return jsonAuth({ error: turnstileError(human.reason) }, 403);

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

  // The password was right, so this is the account owner — it is fair to tell
  // them why they cannot come in yet. Anyone without the password already got
  // the generic failure above.
  if (String(row.status || 'active') !== 'active') {
    await auth.noteAttempt(env, ip, false);
    return jsonAuth(
      {
        error: 'This account is not activated yet. Open the link we emailed you, or send a new one.',
        code: 'pending',
        email: row.email_lc || null,
      },
      403,
    );
  }

  await auth.noteAttempt(env, ip, true);
  await auth.purgeExpiredSessions(env);

  const { token, tokenHash } = await auth.startSession(env, row.id);
  const { player } = await loadPlayer(ctx, env, row.id, tokenHash);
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

// GET /api/auth/activate?token=…
//
// A link in an email is a browser navigation, so this answers with a redirect
// rather than JSON: land on the sign-in page with the outcome in the query
// string, where the client already knows how to show a notice.
async function handleActivate(env, request) {
  const token = new URL(request.url).searchParams.get('token') || '';
  const base = publicBase(env);

  const res = await consumeToken(env, token, 'activation');
  if (!res.ok) {
    const reason = res.reason === 'expired' ? 'expired' : res.reason === 'used' ? 'used' : 'invalid';
    return Response.redirect(`${base}/login?activation=${reason}`, 302);
  }

  const user = await findUserById(env, res.userId);
  if (!user) return Response.redirect(`${base}/login?activation=invalid`, 302);

  const already = String(user.status || 'active') === 'active';
  if (!already) await activateUser(env, Number(user.id));

  // Confirmation mail is a courtesy, not part of the flow. If it fails the
  // account is still activated.
  if (!already && user.email_lc) {
    sendActivated(env, user.email_lc, { username: user.username }).catch((e) =>
      console.error('[activation] confirmation mail failed:', e?.message || e),
    );
  }

  const email = encodeURIComponent(user.email_lc || '');
  return Response.redirect(`${base}/login?activated=1${email ? `&email=${email}` : ''}`, 302);
}

// POST /api/auth/activation/resend — always answers the same way.
async function handleResendActivation(env, request) {
  const ip = auth.clientIp(request);
  const body = await readJson(request);
  const email = normEmail(String(body.email || ''));

  if (!validEmail(email)) {
    return jsonAuth({ error: 'That does not look like an email address.' }, 400);
  }

  const perIp = await limits.hit(env, `actresend:${ip}`, 10, 3600);
  if (perIp.over) return jsonAuth({ error: 'Too many requests. Try again later.' }, 429);

  const perEmail = await limits.hit(env, `actresend:${canonicalEmail(email)}`, 5, 3600);
  if (perEmail.over) {
    return jsonAuth({ error: 'Too many requests for that address. Try again in an hour.' }, 429);
  }

  const user = await findUserByEmailNorm(env, canonicalEmail(email));
  if (user && String(user.status || 'active') !== 'active') {
    await issueActivation(env, user);
  }

  return jsonAuth({ ok: true, message: 'If that address still needs activating, a new link is on its way.' });
}

// POST /api/auth/forgot
//
// The response is identical whether or not the address exists. Rate limits are
// keyed on both the IP and the address so neither can be used to enumerate.
async function handleForgot(env, request) {
  const ip = auth.clientIp(request);
  const body = await readJson(request);
  const email = normEmail(String(body.email || ''));

  if (!validEmail(email)) {
    return jsonAuth({ error: 'That does not look like an email address.' }, 400);
  }

  const generic = { ok: true, message: 'If that address has an account, a reset link is on its way.' };

  const human = await verifyTurnstile(env, body.turnstileToken, ip, request);
  if (!human.ok) return jsonAuth({ error: turnstileError(human.reason) }, 403);

  const perIp = await limits.hit(env, `forgot:${ip}`, 10, 3600);
  if (perIp.over) return jsonAuth({ error: 'Too many requests. Try again later.' }, 429);

  const perEmail = await limits.hit(env, `forgot:${canonicalEmail(email)}`, 5, 3600);
  if (perEmail.over) return jsonAuth(generic, 200);

  const user = await findUserByEmailNorm(env, canonicalEmail(email));
  if (!user) return jsonAuth(generic, 200);

  if (String(user.status || 'active') !== 'active') {
    // Pending accounts cannot reset a password they have never used; send the
    // activation link instead so the mailbox owner is not stuck.
    await issueActivation(env, user);
    return jsonAuth(generic, 200);
  }

  const { token, ttl } = await issueToken(env, Number(user.id), 'reset');
  const link = resetLink(env, token);

  try {
    await sendPasswordReset(env, user.email_lc, {
      username: user.username,
      link,
      minutes: Math.round(ttl / 60),
    });
  } catch (e) {
    console.error('[forgot] send failed:', e?.message || e);
  }

  return jsonAuth(generic, 200);
}

// GET /api/auth/reset/check?token=… — lets the reset page say "expired"
// before the user types a new password into a dead form.
async function handleResetCheck(env, request) {
  const token = new URL(request.url).searchParams.get('token') || '';
  const status = await tokenStatus(env, token, 'reset');
  return jsonAuth(status, 200);
}

// POST /api/auth/reset
async function handleReset(env, request) {
  const ip = auth.clientIp(request);
  if (await auth.tooManyAttempts(env, ip)) {
    return jsonAuth({ error: 'Too many attempts. Try again in a few minutes.' }, 429);
  }

  const body = await readJson(request);
  const password = String(body.password || '');
  const confirm = String(body.confirm ?? body.password2 ?? '');

  if (password.length < auth.MIN_PASSWORD) {
    return jsonAuth({ error: `Password must be at least ${auth.MIN_PASSWORD} characters.` }, 400);
  }
  if (password.length > 200) return jsonAuth({ error: 'Password is too long.' }, 400);
  if (confirm && confirm !== password) {
    return jsonAuth({ error: 'The two passwords do not match.' }, 400);
  }

  const res = await consumeToken(env, body.token, 'reset');
  if (!res.ok) {
    const error =
      res.reason === 'expired' ? 'That reset link has expired. Ask for a new one.'
        : res.reason === 'used' ? 'That reset link has already been used. Ask for a new one.'
          : 'That reset link is not valid. Ask for a new one.';
    return jsonAuth({ error, code: res.reason }, 400);
  }

  const user = await findUserById(env, res.userId);
  if (!user) return jsonAuth({ error: 'That reset link is not valid.' }, 400);

  await updateUserPass(env, Number(user.id), await auth.hashPassword(password, auth.iterationsFor(env)));
  // A session minted under the old password must not survive the change.
  await deleteSessionsForUser(env, Number(user.id));
  await auth.noteAttempt(env, ip, true);

  if (user.email_lc) {
    sendPasswordChanged(env, user.email_lc, { username: user.username }).catch((e) =>
      console.error('[reset] notice failed:', e?.message || e),
    );
  }

  return jsonAuth({ ok: true, message: 'Password changed. Sign in with the new one.' });
}

async function handleV1(ctx, env, request, url, path, method) {
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{5,20}$/;

  if (path.startsWith('/v1/stream/') && (method === 'GET' || method === 'HEAD')) {
    const videoId = path.slice('/v1/stream/'.length).split('/')[0];
    const st = url.searchParams.get('st') || '';
    if (!VIDEO_ID_RE.test(videoId)) return json({ error: 'bad id' }, 400, CORS_H);

    // ?v=1 asks for the picture instead of the sound; ?q=low is the 360p
    // preview. Same signed token, same budget — a byte is a byte. ?codec=aac
    // selects the AAC variant the desktop engine decodes (Opus is the
    // default and is what browsers want).
    const wantVideo = url.searchParams.get('v') === '1';
    const low = url.searchParams.get('q') === 'low';
    let wantAac = url.searchParams.get('codec') === 'aac';

    let userId = 0;
    if (st) {
      const tok = await keys.validStreamToken(env, st, videoId);
      if (!tok) return json({ error: 'Missing key or signed URL.' }, 401, CORS_H);
      userId = Number(tok.userId) || 0;
      if (tok.aac) wantAac = true; // the signed URL remembers what it was minted for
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

    const res = wantVideo
      ? await (low ? proxyVideoLow : proxyVideo)(request, videoId, env)
      : await proxyAudio(request, videoId, env, { preferOpus: !wantAac });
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
    setRegion(countryOf(request));
    try {
      const feed = await itSearchFeed(q);
      return json({ tracks: feed.tracks, artist: feed.artist }, 200, CORS_H);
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

    const device = deviceOf(who);
    const { player, libraryJson } = await loadPlayer(ctx, env, who.user.id, device);
    const snap = await player.dispatch({ cmd: 'play', track });
    await persist(env, who.user.id, device, player, libraryJson);

    const before = JSON.stringify(player.serialize());
    ctx.waitUntil(persistBackground(env, who.user.id, device, player, before, libraryJson).catch(() => {}));

    return json({ state: snap }, 200, CORS_H);
  }

  if (path === '/v1/state' && method === 'GET') {
    const { player } = await loadPlayer(ctx, env, who.user.id, deviceOf(who));
    return json({ state: player.snapshot() }, 200, CORS_H);
  }

  if (path.startsWith('/v1/stream-url/') && method === 'POST') {
    const videoId = path.slice('/v1/stream-url/'.length).split('/')[0];
    if (!VIDEO_ID_RE.test(videoId)) return json({ error: 'bad id' }, 400, CORS_H);

    // The desktop engine decodes AAC (no Opus decoder); it asks for it here,
    // and the signed token remembers, so the relay resolves the right itag
    // every time the token is spent.
    const body = await readJson(request);
    const aac = String(body?.codec || '') === 'aac' || url.searchParams.get('codec') === 'aac';

    const { doc } = await loadDoc(env, who.user.id, deviceOf(who)).catch(() => ({ doc: null }));
    if (!mayStream(doc, videoId)) {
      return json({ error: 'That track is not in this account’s player. Play it first.' }, 403, CORS_H);
    }

    const st = await keys.issueStreamToken(env, videoId, who.keyId || 0, who.user.id, aac ? { aac: true } : {});
    const suffix = aac ? '&codec=aac' : '';
    return json(
      {
        url: `/api/v1/stream/${videoId}?st=${st}${suffix}`,
        // The picture, when the caller wants to show the video rather than
        // play the song. Same token, same five minutes.
        videoUrl: `/api/v1/stream/${videoId}?st=${st}&v=1`,
        expiresInSeconds: keys.STREAM_TOKEN_TTL,
      },
      200,
      CORS_H,
    );
  }

  return json({ error: 'no such endpoint' }, 404, CORS_H);
}

const INSTALLER_FALLBACK = {
  version: '1.0.2',
  name: 'Esmeringhoy_1.0.2_x64-setup.exe',
  size: 4891124,
  url: 'https://github.com/yekigarcia79-arch/Esmeringhoy-Exe/releases/download/v1.0.2/Esmeringhoy_1.0.2_x64-setup.exe',
};

// The Windows installer lives in the Esmeringhoy-Exe repo. The browser can
// never fetch() it directly: github.com answers the asset download with a
// 302 and no Access-Control-Allow-Origin header, so every cross-origin
// fetch() dies with a TypeError before one byte arrives. /api/download
// therefore proxies the same asset through this Worker, same-origin,
// so progress + blob save works.
async function installerInfo(env) {
  // Bumped to v3 when 1.0.2 shipped: a cached entry can outlive the tag it
  // names, so the key changes with each release the fallback mentions.
  const CACHE_KEY = 'download-info-v3';

  const cached = await readCache(env, CACHE_KEY).catch(() => null);
  if (cached?.value?.url && Number(cached.expiresAt || 0) > Date.now() / 1000) {
    return cached.value;
  }

  let info = INSTALLER_FALLBACK;
  let fresh = false;
  try {
    const res = await fetch('https://api.github.com/repos/yekigarcia79-arch/Esmeringhoy-Exe/releases/latest', {
      headers: { 'user-agent': 'esmeringhoy-pages', accept: 'application/vnd.github+json' },
    });
    if (res.ok) {
      const rel = await res.json();
      const asset = (rel.assets || []).find((a) => /-setup\.exe$/i.test(a?.name || ''));
      if (asset?.browser_download_url && String(asset.browser_download_url).startsWith('https://github.com/yekigarcia79-arch/Esmeringhoy-Exe/')) {
        info = {
          version: String(rel.tag_name || '').replace(/^v/, '') || INSTALLER_FALLBACK.version,
          name: String(asset.name),
          size: Number(asset.size) || null,
          url: String(asset.browser_download_url),
        };
        fresh = true;
      }
    }
  } catch {}

  // Only a real answer is worth keeping. Caching the fallback is what pinned
  // the page to 1.0.0: one failed request was remembered for an hour.
  if (fresh) {
    await writeCache(env, CACHE_KEY, info, Math.floor(Date.now() / 1000) + 600).catch(() => {});
  }
  return info;
}

export async function onRequest(ctx) {
  const { request, env } = ctx;
  const url = new URL(request.url);
  const path = '/' + (ctx.params.path || []).join('/');
  const method = request.method;

  try {
    if (path === '/health') {
      const probe = url.searchParams.get('probe');
      const extra = {};
      if (probe === 'search') {
        const q = String(url.searchParams.get('q') || 'Euphoria');
        try {
          const rows = await itSearch(q);
          extra.search = { q, count: rows.length, rows: rows.slice(0, 12).map((t) => `${t.title} | ${t.artist} | ${t.videoId}`) };
        } catch (e) {
          extra.search = { q, error: String(e?.message || e) };
        }
      }
      if (probe === 'ytmusic') {
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        const out = {};
        const grab = async (label, u) => {
          try {
            const r = await fetch(u, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' } });
            const t = await r.text();
            const at = t.indexOf('musicResponsiveListItemRenderer');
            const around = at >= 0 ? t.slice(at - 300, at + 200) : '';
            const keys = ['ytInitialData', 'ytInitial', 'initialData', 'INITIAL_DATA', 'ytcfg', 'ytInitialPlayerResponse', 'data:', 'window[', '__NEXT_DATA__', 'application/json'].map((k) => k + ':' + (t.indexOf(k) >= 0 ? t.indexOf(k) : -1));
            out[label + '_keys'] = keys;
            const m = t.match(/ytInitialData\s*=\s*(\{[\s\S]*?\});<\/script>/);
            let data = null;
            if (m) { try { data = JSON.parse(m[1]); } catch {} }
            let rows = [];
            if (data) { try { rows = extractTracks(data); } catch {} }
            out[label] = { status: r.status, len: t.length, items: (t.match(/musicResponsiveListItemRenderer/g) || []).length, at, around, parsed: !!data, rows: rows.length, first: rows.slice(0, 6).map((x) => `${x.title} | ${x.artist} | ${x.videoId} | ${x.duration}`), sorry: /Sorry\.\.\./.test(t) };
          } catch (e) { out[label] = { err: String(e?.message || e) }; }
        };
        await grab('plain', 'https://music.youtube.com/search?q=Euphoria&hl=en&gl=US');
        await grab('songs', 'https://music.youtube.com/search?q=Euphoria&hl=en&gl=US&params=EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D');
        await grab('artists', 'https://music.youtube.com/search?q=Euphoria&hl=en&gl=US&params=EgWKAQIgAWoKEAkQChAFEAMQBA%3D%3D');
        await grab('remix', 'https://music.youtube.com/search?q=Bruno%20Mars%20remix&hl=en&gl=US');
        extra.ytmusic = out;
      }
      if (probe === 'yt') {
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        const out = {};
        let html = '';
        try {
          const r = await fetch('https://music.youtube.com/', { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' } });
          html = await r.text();
          out.home = r.status;
        } catch (e) { out.home = 'err ' + (e?.message || e); }
        const pick = (re) => { const m = html.match(re); return m ? m[1] : ''; };
        const ver = pick(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/);
        const key = pick(/"INNERTUBE_API_KEY":"([^"]+)"/);
        const vis = pick(/"VISITOR_DATA":"([^"]+)"/);
        out.meta = { ver, key: key ? key.slice(0, 8) + '…' : '', vis: vis ? vis.slice(0, 10) + '…' : '' };
        const trySearch = async (label, client, useKey, useVis) => {
          const body = { context: { client: { clientName: client.name, clientVersion: client.version, hl: 'en', gl: 'US', ...(useVis && vis ? { visitorData: vis } : {}) } }, query: 'Euphoria', params: 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D' };
          const headers = { 'content-type': 'application/json', 'user-agent': UA, 'x-youtube-client-name': String(client.id), 'x-youtube-client-version': client.version };
          if (useVis && vis) headers['x-goog-visitor-id'] = vis;
          const u = 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false' + (useKey && key ? '&key=' + encodeURIComponent(key) : '');
          try {
            const r = await fetch(u, { method: 'POST', headers, body: JSON.stringify(body) });
            const txt = await r.text();
            let n = 0; let first = '';
            try { const j = JSON.parse(txt); const s = JSON.stringify(j); n = (s.match(/musicResponsiveListItemRenderer/g) || []).length; const m = s.match(/"title":\{"runs":\[\{"text":"([^"]+)"/); first = m ? m[1] : ''; } catch {}
            out[label] = { status: r.status, rows: n, first, body: r.status === 200 ? undefined : txt.slice(0, 120) };
          } catch (e) { out[label] = { err: String(e?.message || e) }; }
        };
        await trySearch('old_nokey', { name: 'WEB_REMIX', version: '1.20241120.01.00', id: 67 }, false, false);
        if (ver) await trySearch('new_key_vis', { name: 'WEB_REMIX', version: ver, id: 67 }, true, true);
        await trySearch('android', { name: 'ANDROID', version: '19.44.38', id: 3 }, false, false);
        await trySearch('ios', { name: 'IOS', version: '19.45.4', id: 5 }, false, false);
        await trySearch('mweb', { name: 'MWEB', version: '2.20241126.01.00', id: 2 }, false, false);
        await trySearch('tv', { name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', version: '2.0', id: 85 }, false, false);
        // Other endpoints on the same IP: does the block cover only search?
        try { const p = await itPlayer('dQw4w9WgXcQ'); out.player = p?.error ? 'err ' + p.error : 'ok ' + p.durationSec; } catch (e) { out.player = 'err ' + (e?.message || e); }
        try { const r = await itRadio('dQw4w9WgXcQ'); out.radio = 'ok ' + r.length; } catch (e) { out.radio = 'err ' + (e?.message || e); }
        try { const h = await itHome('US'); out.homeFeed = 'ok ' + h.length; } catch (e) { out.homeFeed = 'err ' + (e?.message || e); }
        // The HTML results page, which is a different surface.
        try {
          const r = await fetch('https://www.youtube.com/results?search_query=Euphoria&hl=en&gl=US', { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' } });
          const t = await r.text();
          out.html = { status: r.status, len: t.length, ids: (t.match(/"videoId":"[A-Za-z0-9_-]{11}"/g) || []).length, sorry: /Sorry\.\.\./.test(t) };
        } catch (e) { out.html = 'err ' + (e?.message || e); }
        extra.yt = out;
      }
      if (probe === 'lastsearch') {
        const row = await readCache(env, 'lastsearch');
        extra.lastsearch = row?.value || null;
      }
      return json(
        {
          ok: true,
          backend: 'cloudflare-d1',
          registration: registrationMode(env),
          // Which deploy is answering. The only way to tell "my change is live"
          // from "my change is in the branch" from outside.
          commit: String(env.CF_PAGES_COMMIT_SHA || '').slice(0, 7),
          ...extra,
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

    const openCrossOrigin = [
      '/auth/login', '/auth/register', '/auth/email/start', '/auth/email/verify',
      '/auth/forgot', '/auth/reset', '/auth/activation/resend',
    ].includes(path);
    if (method === 'POST' && !keys.bearerToken(request) && !openCrossOrigin && !auth.sameOrigin(request)) {
      return json({ error: 'Cross-origin request refused.' }, 403);
    }

    if (path === '/auth/register' && method === 'POST') return handleRegister(ctx, env, request);
    if (path === '/auth/login' && method === 'POST') return handleLogin(ctx, env, request);

    if (path === '/auth/activate' && (method === 'GET' || method === 'HEAD')) {
      return handleActivate(env, request);
    }

    if (path === '/auth/activation/resend' && method === 'POST') {
      return handleResendActivation(env, request);
    }

    if (path === '/auth/forgot' && method === 'POST') return handleForgot(env, request);
    if (path === '/auth/reset/check' && method === 'GET') return handleResetCheck(env, request);
    if (path === '/auth/reset' && method === 'POST') return handleReset(env, request);

    // What the sign-in page needs before it can render: whether to mount the
    // Turnstile widget, and which mailbox providers are accepted.
    if (path === '/auth/config' && method === 'GET') {
      return jsonAuth(
        {
          turnstileSiteKey: turnstileSiteKey(env),
          turnstileRequired: turnstileEnabled(env),
          registration: registrationMode(env),
          providers: ALLOWED_PROVIDER_LABELS,
          mail: mailProvider(env),
        },
        200,
      );
    }

    // Test-only. Reads the last message that would have been emailed to an
    // address, so the suite can follow activation and reset links without a
    // mailbox. Does not exist unless AUTH_TEST_MODE=1.
    if (path === '/auth/dev/last-mail' && method === 'GET' && String(env.AUTH_TEST_MODE || '') === '1') {
      const email = normEmail(new URL(request.url).searchParams.get('email') || '');
      if (!email) return jsonAuth({ error: 'email required' }, 400);
      const row = await readCache(env, `devmail:${email}`).catch(() => null);
      if (!row) return jsonAuth({ error: 'no mail for that address' }, 404);
      return jsonAuth({ subject: row.value?.subject || '', text: row.value?.text || '', html: row.value?.html || '' }, 200);
    }

    if (path === '/auth/email/start' && method === 'POST') {
      const body = await readJson(request);
      const human = await verifyTurnstile(env, body.turnstileToken, auth.clientIp(request), request);
      if (!human.ok) return jsonAuth({ error: turnstileError(human.reason) }, 403);

      const r = await startOtp(env, String(body.email || ''), auth.clientIp(request));
      if (!r.ok) return jsonAuth({ error: r.error }, r.status || 400);

      // A pending account gets an activation link instead of a login code.
      if (r.pending && r.userId) {
        const pendingUser = await findUserById(env, r.userId);
        if (pendingUser) await issueActivation(env, pendingUser);
      }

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
        return jsonAuth({ error: r.error, code: r.pending ? 'pending' : undefined }, 401);
      }
      await auth.noteAttempt(env, ip, true);

      // verifyOtp has already established that this address belongs to an
      // active account. OTP signs you in; it no longer creates accounts —
      // that would be a way around activation entirely.
      const row = await findUserById(env, r.userId);
      if (!row) return jsonAuth({ error: 'That code is not right.' }, 401);

      const { token, tokenHash } = await auth.startSession(env, Number(row.id));
      const { player } = await loadPlayer(ctx, env, Number(row.id), tokenHash);
      const snap = await decorate(ctx, env, player.snapshot());

      return jsonAuth(
        {
          user: { id: Number(row.id), username: row.username, email: row.email_lc || null },
          created: false,
          state: snap,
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

    if (path === '/gate' && method === 'GET') {
      const ip = auth.clientIp(request);
      const decision = await gateDecision(env, ip);
      const required = decision === 'challenge' && !(await humanPass(env, request, ip));
      return json(
        { required, registration: registrationMode(env) },
        200,
        CORS_H,
      );
    }

    // Public: where the Windows installer lives. The download page asks for
    // this so future releases light up everywhere without a code change; a
    // pinned fallback keeps the button working if GitHub is unreachable.
    if (path === '/download-info' && method === 'GET') {
      return json(await installerInfo(env), 200, CORS_H);
    }

    // Public: what a shared link needs to render — title, artist, picture —
    // from a track id alone. No session, because the whole point of a shared
    // link is that somebody without an account can open it.
    if (path.startsWith('/track/') && (method === 'GET' || method === 'HEAD')) {
      const videoId = path.slice('/track/'.length).split('/')[0];
      if (!isTrackId(videoId)) return json({ error: 'Not a track id.' }, 400, CORS_H);

      const ip = auth.clientIp(request);
      if ((await limits.hit(env, `tr:${ip}`, 120, 600)).over) {
        return json({ error: 'Too many requests. Wait a moment.' }, 429, CORS_H);
      }

      const track = await sharedTrack(env, videoId);
      if (!track) return json({ error: 'That track could not be read.' }, 404, CORS_H);
      // no-store: the answer is cheap and already cached in D1, and a cached
      // copy is how a wrong picture survives a fix.
      return json({ track }, 200, { ...CORS_H, 'cache-control': 'no-store' });
    }

    // Same-origin proxy for the installer binary (see installerInfo above).
    // Streams GitHub's asset through this Worker so the page can fetch()
    // with progress and save a blob. Only the *-setup.exe asset for this
    // one repo is served — no user-supplied URL, so this is not an open
    // proxy.
    if (path === '/download' && (method === 'GET' || method === 'HEAD')) {
      const ip = auth.clientIp(request);
      if ((await limits.hit(env, `dl:${ip}`, 20, 3600)).over) {
        return json({ error: 'Too many downloads in a row — wait a while, then continue.' }, 429, CORS_H);
      }
      const info = await installerInfo(env).catch(() => INSTALLER_FALLBACK);
      const url = String(info?.url || '');
      if (!url.startsWith('https://github.com/yekigarcia79-arch/Esmeringhoy-Exe/')) {
        return json({ error: 'Installer is temporarily unavailable.' }, 502, CORS_H);
      }
      const headers = {};
      const ua = request.headers.get('user-agent');
      if (ua) headers['user-agent'] = ua.slice(0, 300);
      const range = request.headers.get('range');
      if (range) headers.range = range.slice(0, 100);
      const ifRange = request.headers.get('if-range');
      if (ifRange) headers['if-range'] = ifRange.slice(0, 300);
      let upstream;
      try {
        upstream = await fetch(url, { method, headers, redirect: 'follow' });
      } catch (e) {
        console.error('[download]', e?.message || e);
        return json({ error: 'Installer is temporarily unavailable.' }, 502, CORS_H);
      }
      if (!upstream.ok) {
        return json({ error: 'Installer is temporarily unavailable.' }, upstream.status || 502, CORS_H);
      }
      const out = new Headers({
        'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
        'content-disposition': `attachment; filename="${String(info.name || 'Esmeringhoy-setup.exe').replace(/["\r\n]/g, '')}"`,
        'cache-control': 'no-store',
        'accept-ranges': 'bytes',
        ...CORS_H,
      });
      const len = upstream.headers.get('content-length');
      if (len) out.set('content-length', len);
      const cr = upstream.headers.get('content-range');
      if (cr) out.set('content-range', cr);
      return new Response(upstream.body, { status: upstream.status, headers: out });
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

    // A session presented as a bearer token proves the same thing a cookie
    // does — it is the token the login endpoints returned. Desktop (first
    // party) uses it; accepting it here costs nothing the cookie does not
    // already grant, and keeps the desktop from needing the API-key system.
    const session = cookieSession
      || (bearer && (bearer.via === 'key' || bearer.via === 'session' || keyManagement) ? bearer : null);
    if (!session) return json({ error: 'Not signed in.' }, 401);
    const userId = session.user.id;

    const viaKey = session.via === 'key';
    const device = deviceOf(session);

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
      const checked = await checkEmail(env, String(body.email || ''));
      if (!checked.ok) return json({ error: checked.error, code: checked.code }, 400);

      // Same canonical duplicate rule as registration, otherwise this is a
      // side door around it.
      const owner = await findUserByEmailNorm(env, checked.emailNorm);
      if (owner && Number(owner.id) !== Number(userId)) {
        return json({ error: 'That email is already on another account.' }, 409);
      }

      await setUserEmail(env, userId, checked.email);
      await setUserEmailNorm(env, userId, checked.emailNorm);
      return json({ user: { ...session.user, email: checked.email } });
    }

    if (path === '/state' && method === 'GET') {
      const { player } = await loadPlayer(ctx, env, userId, device);
      return json(await decorate(ctx, env, player.snapshot()));
    }

    if (path === '/catalog' && method === 'GET') {
      const cc = countryOf(request);
      const cat = await getCatalog(env, cc);
      if (cat.stale) ctx.waitUntil(warmCatalog(env, cat, cc));
      return json({
        ready: !cat.stale,
        country: cat.artists?.country || [],
        global: cat.artists?.global || [],
        trending: cat.trending?.tracks || [],
        countryName: cat.name,
      });
    }

    if (path === '/cmd' && method === 'POST') {
      const body = await readJson(request);
      const { player, libraryJson } = await loadPlayer(ctx, env, userId, device);

      // What this listener's market is streaming, so a search can lead with
      // music people there actually play instead of another upload that shares
      // the spelling.
      if (body && body.cmd === 'search') {
        const market = countryOf(request);
        const taste = await readTaste(env, market).catch(() => []);
        if (taste.length) body.taste = taste;
        else ctx.waitUntil(tasteTracks(env, market).catch(() => []));
      }

      const snap = await player.dispatch(body);
      await persist(env, userId, device, player, libraryJson);

      const before = JSON.stringify(player.serialize());
      ctx.waitUntil(persistBackground(env, userId, device, player, before, libraryJson).catch(() => {}));

      // Cycling drops the cached answer for this skip set, so the chain really
      // runs again instead of replaying what is already stored. Every provider
      // was already asked about this track, so that chain is usually row reads
      // rather than requests — resolve it here and the click answers with the
      // next source instead of going blank until the poll after it.
      let cycled = null;
      if (body.cmd === 'lyricsCycle') {
        await forgetLyrics(env, snap.current, snap.lyricSources).catch(() => {});
        if (snap.hasCurrent && snap.current?.videoId) {
          cycled = await Promise.race([
            getLyrics(env, snap.current, snap.lyricSources).catch(() => null),
            new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
          ]);
        }
      }

      return json(await decorate(ctx, env, snap, cycled));
    }

    if (path.startsWith('/stream/') && (method === 'GET' || method === 'HEAD')) {
      const videoId = path.slice('/stream/'.length).split('/')[0];
      // ?codec=aac is what the desktop engine decodes; browsers take Opus.
      const preferOpus = url.searchParams.get('codec') !== 'aac';

      if (!(await streamAllowed(env, userId, device, videoId))) {
        return json({ error: 'That track is not in this device’s player.' }, 403);
      }

      if (viaKey) {
        const budget = await streamBudget(env, userId);
        if (!budget.ok) return streamRefusal(budget.reason);

        const res = await proxyAudio(request, videoId, env, { preferOpus });
        ctx.waitUntil(streamCharge(env, userId, budget.state, res, method).catch(() => {}));
        return res;
      }

      if ((await limits.hit(env, `sr:${userId}`, SITE_STREAM_MAX, SITE_STREAM_WINDOW_SEC)).over) {
        return streamRefusal('requests');
      }

      return proxyAudio(request, videoId, env, { preferOpus });
    }

    // The phone fetches the audio itself. Cloudflare's egress IP is refused by
    // the CDN after the first megabyte of a track (403 upstream on every later
    // range) while a handset on a normal connection pulls all of it, so the
    // bytes must not travel through the Worker: resolve the signed URL here and
    // let the app download from the CDN directly.
    //
    // shortcut: the bytes are no longer metered by STREAM_MAX_BYTES, because
    // the Worker never sees them. The per-user request budget below still
    // caps how often a URL can be minted.
    if (path.startsWith('/stream-url/') && method === 'GET') {
      const videoId = path.slice('/stream-url/'.length).split('/')[0];
      const preferOpus = url.searchParams.get('codec') !== 'aac';

      if (!/^[A-Za-z0-9_-]{5,20}$/.test(videoId)) return json({ error: 'bad id' }, 400);

      if (!(await streamAllowed(env, userId, device, videoId))) {
        return json({ error: 'That track is not in this device’s player.' }, 403);
      }
      if ((await limits.hit(env, `sr:${userId}`, SITE_STREAM_MAX, SITE_STREAM_WINDOW_SEC)).over) {
        return streamRefusal('requests');
      }

      try {
        const entry = await resolveStream(videoId, { env, preferOpus });
        // The picture, for a client that wants to watch rather than listen.
        // Same signed entry, so it expires with the sound.
        return json({
          url: entry.url,
          mime: entry.mime,
          videoUrl: entry.videoUrl || '',
          videoMime: entry.videoMime || '',
          expiresAt: entry.expiresAt,
        });
      } catch (e) {
        console.error('[stream-url]', videoId, e?.message || e);
        return json({ error: 'Could not resolve that track.' }, 502);
      }
    }

    // The other direction: the song behind a music video, for when Audio is
    // pressed on a video that was opened straight from an artist's shelf.
    if (path === '/songfind' && method === 'GET') {
      const title = String(url.searchParams.get('title') || '');
      const artist = String(url.searchParams.get('artist') || '');
      if (!title) return json({ error: 'Pass ?title=' }, 400);
      try {
        return json({ track: await findSongVersion(title, artist) });
      } catch (e) {
        console.error('[songfind]', title, e?.message || e);
        return json({ track: null });
      }
    }

    // Matching the rows of an exported playlist to tracks this player can
    // actually play. The client sends ten at a time: one invocation per ten
    // keeps every request short and lets the page show real progress, instead
    // of one long call that a 300-track file would time out.
    if (path === '/import/match' && method === 'POST') {
      const body = await readJson(request);
      const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 12);
      if (!rows.length) return json({ tracks: [], misses: [] });

      if ((await limits.hit(env, `im:${userId}`, SITE_IMPORT_MAX, SITE_IMPORT_WINDOW_SEC)).over) {
        return json({ error: 'Too many lookups in a row — wait a minute, then continue.' }, 429);
      }

      const found = new Array(rows.length).fill(null);
      let next = 0;
      const worker = async () => {
        while (next < rows.length) {
          const i = next++;
          const title = String(rows[i]?.t || '').trim();
          if (!title) continue;
          try {
            found[i] = await findSongVersion(title, String(rows[i]?.a || ''), Number(rows[i]?.d) || 0);
          } catch {
            found[i] = null;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(5, rows.length) }, worker));

      const seen = new Set();
      const tracks = [];
      const misses = [];
      found.forEach((t, i) => {
        if (!t) {
          misses.push({ t: String(rows[i]?.t || ''), a: String(rows[i]?.a || '') });
          return;
        }
        if (seen.has(t.videoId)) return;
        seen.add(t.videoId);
        tracks.push(t);
      });

      return json({ tracks, misses });
    }

    // Paste-a-link Spotify import: read the public playlist through Spotify's
    // login-free embed page, then hand plain {title, artist, dur} rows to the
    // same /import/match flow the CSV loader uses.
    if (path === '/import/spotify' && method === 'POST') {
      const body = await readJson(request);
      const link = String(body?.url || '').trim();
      if (link.length > 2048) return json({ error: 'That link is too long.' }, 400);
      if ((await limits.hit(env, `im:${userId}`, SITE_IMPORT_MAX, SITE_IMPORT_WINDOW_SEC)).over) {
        return json({ error: 'Too many lookups in a row — wait a minute, then continue.' }, 429);
      }
      try {
        const fetched = await fetchSpotifyPlaylist(link);
        return json({ name: fetched.name, rows: fetched.rows, cover: fetched.cover || '' });
      } catch (e) {
        return json({ error: e.message || 'could not read that playlist' }, 400);
      }
    }

    // A song's own id is usually an art track — the cover encoded as a still.
    // This finds the actual music video for it. `id` is the track being
    // watched, so the lookup can never hand that still back as the answer.
    if (path === '/videofind' && method === 'GET') {
      const title = String(url.searchParams.get('title') || '');
      const artist = String(url.searchParams.get('artist') || '');
      const exclude = String(url.searchParams.get('id') || '');
      const dur = Number(url.searchParams.get('dur')) || 0;
      if (!title) return json({ error: 'Pass ?title=' }, 400);
      try {
        // IMVDb knows which upload is the music video; YouTube search only
        // guesses, and ranks lyric re-uploads above the real thing.
        const imv = await findOnImvdb(title, artist);
        if (imv && imv.videoId !== exclude) {
          const p = await itPlayer(imv.videoId).catch(() => null);
          if (p && !p.error) {
            return json({
              track: {
                videoId: imv.videoId,
                title: p.title || imv.title,
                artist: p.author || imv.artist,
                album: '',
                duration: p.durationSec || 0,
                thumb: `https://i.ytimg.com/vi/${imv.videoId}/hqdefault.jpg`,
                video: true,
              },
            });
          }
        }
        return json({ track: await findMusicVideo(title, artist, exclude, dur) });
      } catch (e) {
        console.error('[videofind]', title, e?.message || e);
        return json({ track: null });
      }
    }

    // The picture for a track already in this device's player. Same rights
    // check as the audio — if you may hear it, you may see it.
    if (path.startsWith('/video/') && (method === 'GET' || method === 'HEAD')) {
      const videoId = path.slice('/video/'.length).split('/')[0];

      if (!(await streamAllowed(env, userId, device, videoId))) {
        return json({ error: 'That track is not in this device’s player.' }, 403);
      }

      // ?q=low is the small preview in the player bar; the full frame is 1080p.
      const low = url.searchParams.get('q') === 'low';
      const relay = low ? proxyVideoLow : proxyVideo;

      // A key pays for the picture out of the same allowance as the sound,
      // otherwise the 4 GB day is bypassed by asking for the video instead.
      if (viaKey) {
        const budget = await streamBudget(env, userId);
        if (!budget.ok) return streamRefusal(budget.reason, CORS_H);

        const res = await relay(request, videoId, env);
        ctx.waitUntil(streamCharge(env, userId, budget.state, res, method).catch(() => {}));
        return res;
      }

      if ((await limits.hit(env, `vr:${userId}`, SITE_STREAM_MAX, SITE_STREAM_WINDOW_SEC)).over) {
        return streamRefusal('requests');
      }

      return relay(request, videoId, env);
    }

    if (path.startsWith('/playlist/') && method === 'GET') {
      const { player } = await loadPlayer(ctx, env, userId, device);
      const p = player.fullPlaylist(path.slice('/playlist/'.length));
      return p ? json(p) : json({ error: 'not found' }, 404);
    }

    // Artist and album pages come straight from YouTube Music and are not part
    // of the player document — nothing to persist, nothing to poll.
    if (path.startsWith('/artist/') && method === 'GET') {
      const id = path.slice('/artist/'.length).split('/')[0];
      if (!/^[A-Za-z0-9_-]{5,40}$/.test(id)) return json({ error: 'bad id' }, 400);
      try {
        return json(await artistPage(id));
      } catch (e) {
        console.error('[artist]', id, e?.message || e);
        return json({ error: 'Could not load that artist.' }, 502);
      }
    }

    if (path.startsWith('/album/') && method === 'GET') {
      const id = path.slice('/album/'.length).split('/')[0];
      if (!/^[A-Za-z0-9_-]{5,40}$/.test(id)) return json({ error: 'bad id' }, 400);
      try {
        return json(await albumPage(id));
      } catch (e) {
        console.error('[album]', id, e?.message || e);
        return json({ error: 'Could not load that album.' }, 502);
      }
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
