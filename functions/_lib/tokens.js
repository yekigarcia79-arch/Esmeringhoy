// Single-use links for activation and password reset.
//
// The raw token exists in exactly two places: the email we send, and the URL
// the user clicks. The database only ever holds its SHA-256, so a leaked
// backup cannot be turned back into a working link.
//
// Redemption is one UPDATE with the conditions in the WHERE clause, not a
// read-then-write. Two clicks on the same link race; SQLite serialises the
// writes and the second one matches nothing.

import { now } from './db.js';

const enc = new TextEncoder();

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function sha256Hex(value) {
  const bits = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const TOKEN_KINDS = {
  activation: { ttl: 24 * 3600 },
  reset: { ttl: 60 * 60 },
};

// 32 bytes from the platform CSPRNG. Not a timestamp, not a counter, not a
// hash of the user id — nothing an attacker can guess or derive.
export function newToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

// Issuing a new token kills the old ones of the same kind, so a user who asks
// for a resend cannot end up with two working activation links.
export async function issueToken(env, userId, kind) {
  const cfg = TOKEN_KINDS[kind];
  if (!cfg) throw new Error(`unknown token kind: ${kind}`);

  const token = newToken();
  const tokenHash = await sha256Hex(token);
  const t = now();

  await env.DB
    .prepare('UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND kind = ? AND used_at = 0')
    .bind(t, userId, kind)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO email_tokens (user_id, kind, token_hash, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, 0)`,
    )
    .bind(userId, kind, tokenHash, t, t + cfg.ttl)
    .run();

  return { token, expiresAt: t + cfg.ttl, ttl: cfg.ttl };
}

// Redeems a token. Returns { ok, userId } on the first successful use and
// { ok:false, reason } for expired / already-used / unknown alike — the
// caller decides how much of that to tell the user.
export async function consumeToken(env, rawToken, kind) {
  const token = String(rawToken || '').trim();
  if (!token || token.length > 200) return { ok: false, reason: 'invalid' };

  const tokenHash = await sha256Hex(token);
  const t = now();

  let row = null;
  try {
    row = await env.DB
      .prepare(
        `UPDATE email_tokens SET used_at = ?
          WHERE token_hash = ? AND kind = ? AND used_at = 0 AND expires_at > ?
          RETURNING user_id, expires_at`,
      )
      .bind(t, tokenHash, kind, t)
      .first();
  } catch {
    return { ok: false, reason: 'invalid' };
  }

  if (row) return { ok: true, userId: Number(row.user_id) };

  // Nothing was claimed. Work out why, so the UI can say "expired" instead of
  // "invalid" — without that, a user who waited a day thinks the link is fake.
  const seen = await env.DB
    .prepare('SELECT used_at, expires_at FROM email_tokens WHERE token_hash = ? AND kind = ?')
    .bind(tokenHash, kind)
    .first()
    .catch(() => null);

  if (!seen) return { ok: false, reason: 'invalid' };
  if (Number(seen.used_at) > 0) return { ok: false, reason: 'used' };
  if (Number(seen.expires_at) <= t) return { ok: false, reason: 'expired' };
  return { ok: false, reason: 'invalid' };
}

// Read-only check used when the reset page opens, so an expired link is
// reported before the user types a new password into it.
export async function tokenStatus(env, rawToken, kind) {
  const token = String(rawToken || '').trim();
  if (!token || token.length > 200) return { valid: false, reason: 'invalid' };

  const row = await env.DB
    .prepare('SELECT used_at, expires_at FROM email_tokens WHERE token_hash = ? AND kind = ?')
    .bind(await sha256Hex(token), kind)
    .first()
    .catch(() => null);

  if (!row) return { valid: false, reason: 'invalid' };
  if (Number(row.used_at) > 0) return { valid: false, reason: 'used' };
  if (Number(row.expires_at) <= now()) return { valid: false, reason: 'expired' };
  return { valid: true };
}
