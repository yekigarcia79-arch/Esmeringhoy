// Developer API: key management, bearer resolution, rate limit, signed stream
// tokens.
//
// A key is `esm_` + 43 base64url characters. The plaintext exists exactly once
// — in the create response shown by the portal — and at rest only a SHA-256
// hash is stored, the same pattern as sessions. A key belongs to an account, so
// everything it does (queue, playlists, taste) lands on that account exactly as
// if the site had done it.
//
// Bearer resolution also accepts a SESSION token (anything that does not start
// with `esm_`). That is for the developer portal, which lives on another origin
// where cookies would not be sent: it logs in with `token: true`, gets the
// session token in the response body, and drives key management with it.

import { findSession, now, readCache, writeCache } from './db.js';
import { hit } from './limits.js';

export const KEY_PREFIX = 'esm_';
export const MAX_KEYS_PER_ACCOUNT = 10;

// ---- helpers -----------------------------------------------------------------

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sha256Hex(value) {
  const bits = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function bearerToken(request) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}

// ---- CRUD --------------------------------------------------------------------

export async function createApiKey(env, userId, rawName) {
  const name = String(rawName || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Untitled key';

  const count = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at = 0')
    .bind(userId).first();
  if (Number(count?.n || 0) >= MAX_KEYS_PER_ACCOUNT) return { error: 'too-many' };

  const token = KEY_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const row = await env.DB
    .prepare(
      `INSERT INTO api_keys (user_id, name, key_hash, prefix, created_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id, created_at`,
    )
    .bind(userId, name, await sha256Hex(token), token.slice(0, 12), now())
    .first();

  return {
    id: Number(row.id),
    name,
    token, // plaintext, this one time only
    prefix: token.slice(0, 12),
    createdAt: Number(row.created_at),
  };
}

export async function listApiKeys(env, userId) {
  const { results } = await env.DB
    .prepare(
      `SELECT id, name, prefix, created_at, last_used_at, revoked_at
         FROM api_keys WHERE user_id = ? ORDER BY id DESC`,
    )
    .bind(userId).all();
  return (results || []).map((r) => ({
    id: Number(r.id),
    name: r.name,
    prefix: r.prefix,
    createdAt: Number(r.created_at),
    lastUsedAt: Number(r.last_used_at) || 0,
    revoked: Number(r.revoked_at) > 0,
  }));
}

export async function revokeApiKey(env, userId, id) {
  const r = await env.DB
    .prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at = 0')
    .bind(now(), id, userId)
    .run();
  return Number(r.meta?.changes || 0) > 0;
}

// ---- resolution --------------------------------------------------------------

// Authorization: Bearer <token> -> { user, via, keyId?, tokenHash? } or null.
// `via` is 'key' for an esm_ API key, 'session' for a login token.
export async function resolveBearer(env, request) {
  const token = bearerToken(request);
  if (!token) return null;

  if (token.startsWith(KEY_PREFIX)) {
    const row = await env.DB
      .prepare(
        `SELECT k.id AS key_id, k.last_used_at, u.id AS user_id, u.username, u.email_lc
           FROM api_keys k JOIN users u ON u.id = k.user_id
          WHERE k.key_hash = ? AND k.revoked_at = 0`,
      )
      .bind(await sha256Hex(token))
      .first();
    if (!row) return null;

    // Refreshed at most once a minute: a write on every request would burn the
    // free plan's daily D1 write budget for a vanity column.
    if (now() - Number(row.last_used_at || 0) > 60) {
      await env.DB
        .prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?')
        .bind(now(), row.key_id)
        .run()
        .catch(() => {});
    }
    return {
      user: { id: Number(row.user_id), username: row.username, email: row.email_lc || null },
      via: 'key',
      keyId: Number(row.key_id),
    };
  }

  // Not a key: try it as a session token (the portal's login flow).
  const row = await findSession(env, await sha256Hex(token));
  if (!row || Number(row.expires_at) <= now()) return null;
  return {
    user: { id: Number(row.user_id), username: row.username, email: row.email_lc || null },
    via: 'session',
    tokenHash: row.token_hash,
  };
}

// ---- rate limit ---------------------------------------------------------------
// Applies to API keys only (the portal rides on a session). A fixed-window
// counter in the cache table; see limits.js for why the window must not slide.

const RL_WINDOW_SEC = 60;
export const RL_MAX = 60;

export async function keyOverLimit(env, keyId) {
  const { over } = await hit(env, `rl:${keyId}`, RL_MAX, RL_WINDOW_SEC);
  return over;
}

// ---- signed stream tokens -----------------------------------------------------
// Browsers cannot attach an Authorization header to <audio src>, so the API
// exchanges a key for a short-lived signed URL. Same mechanism as the human-pass
// cookie: a random token whose meaning lives in the cache table for 5 minutes.
//
// The token carries the account as well as the video, so the byte budget can be
// charged when the audio is actually relayed — the request that spends the
// bytes has no Authorization header to identify it by.

export const STREAM_TOKEN_TTL = 300;

export async function issueStreamToken(env, videoId, keyId, userId = 0) {
  const t = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  await writeCache(env, `st:${t}`, { videoId, keyId, userId }, now() + STREAM_TOKEN_TTL);
  return t;
}

// Returns the token's payload ({ videoId, keyId, userId }) or null.
export async function validStreamToken(env, token, videoId) {
  if (!token || !videoId) return null;
  const row = await readCache(env, `st:${token}`).catch(() => null);
  if (!row || row.expiresAt <= now() || row.value?.videoId !== videoId) return null;
  return row.value;
}
