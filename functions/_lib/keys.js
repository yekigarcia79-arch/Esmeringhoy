import { findSession, now, publicUser, readCache, writeCache } from './db.js';
import { hit } from './limits.js';

export const KEY_PREFIX = 'esm_';
export const MAX_KEYS_PER_ACCOUNT = 10;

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
    token,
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

export async function resolveBearer(env, request) {
  const token = bearerToken(request);
  if (!token) return null;

  if (token.startsWith(KEY_PREFIX)) {
    const row = await env.DB
      .prepare(
        `SELECT k.id AS key_id, k.last_used_at, u.id AS user_id, u.username, u.email_lc, u.status,
                u.display_name, u.avatar_at
           FROM api_keys k JOIN users u ON u.id = k.user_id
          WHERE k.key_hash = ? AND k.revoked_at = 0`,
      )
      .bind(await sha256Hex(token))
      .first();
    if (!row) return null;
    if (String(row.status || 'active') !== 'active') return null;

    if (now() - Number(row.last_used_at || 0) > 60) {
      await env.DB
        .prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?')
        .bind(now(), row.key_id)
        .run()
        .catch(() => {});
    }
    return {
      user: publicUser(row),
      via: 'key',
      keyId: Number(row.key_id),
    };
  }

  const row = await findSession(env, await sha256Hex(token));
  if (!row || Number(row.expires_at) <= now()) return null;
  return {
    user: publicUser(row),
    via: 'session',
    tokenHash: row.token_hash,
  };
}

const RL_WINDOW_SEC = 60;
export const RL_MAX = 60;

export async function keyOverLimit(env, keyId) {
  const { over } = await hit(env, `rl:${keyId}`, RL_MAX, RL_WINDOW_SEC);
  return over;
}

export const STREAM_TOKEN_TTL = 300;

export async function issueStreamToken(env, videoId, keyId, userId = 0, extra = {}) {
  const t = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  await writeCache(env, `st:${t}`, { videoId, keyId, userId, ...extra }, now() + STREAM_TOKEN_TTL);
  return t;
}

export async function validStreamToken(env, token, videoId) {
  if (!token || !videoId) return null;
  const row = await readCache(env, `st:${token}`).catch(() => null);
  if (!row || row.expiresAt <= now() || row.value?.videoId !== videoId) return null;
  return row.value;
}
