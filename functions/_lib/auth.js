// Accounts and sessions on the Workers runtime.
//
// Passwords: PBKDF2-SHA256 via WebCrypto, because scrypt is not available here
// and the free plan's CPU budget is 10 ms. The iteration count is stored inside
// the hash string, so raising AUTH_ITERATIONS later does not invalidate existing
// passwords — a successful login rehashes to the current setting.
//
// Sessions: 32 random bytes in an HttpOnly cookie, stored only as a SHA-256
// hash. No JWT, so logging out actually revokes.

import { createSession, deleteSession, findSession, now, purgeExpiredSessions } from './db.js';

const COOKIE = 'esm_sid';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const DEFAULT_ITERATIONS = 50000;

export const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;
export const MIN_PASSWORD = 8;

const enc = new TextEncoder();

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function iterationsFor(env) {
  const n = Number(env.AUTH_ITERATIONS);
  return Number.isFinite(n) && n >= 10000 && n <= 1000000 ? Math.floor(n) : DEFAULT_ITERATIONS;
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password, iterations) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, iterations);
  return `pbkdf2$sha256$${iterations}$${b64(salt)}$${b64(hash)}`;
}

// Returns { ok, needsRehash }. A stored hash made with fewer iterations than we
// now use is upgraded on the next successful login.
export async function verifyPassword(password, stored, targetIterations) {
  try {
    const [scheme, hash, iterStr, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'pbkdf2' || hash !== 'sha256') return { ok: false, needsRehash: false };
    const iterations = Number(iterStr);
    if (!Number.isFinite(iterations) || iterations < 1) return { ok: false, needsRehash: false };
    const salt = unb64(saltB64);
    const expected = unb64(hashB64);
    const actual = await derive(password, salt, iterations);
    const ok = timingSafeEqual(actual, expected);
    return { ok, needsRehash: ok && iterations < targetIterations };
  } catch {
    return { ok: false, needsRehash: false };
  }
}

// A hash that is cheap on purpose, so "no such user" costs about the same as a
// real comparison and cannot be told apart by timing.
export async function dummyVerify(password) {
  await derive(password, new Uint8Array(16), 1000);
  return { ok: false, needsRehash: false };
}

// ---- sessions --------------------------------------------------------------

async function sha256Hex(value) {
  const bits = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function startSession(env, userId) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await createSession(env, await sha256Hex(token), userId, now() + SESSION_TTL_SEC);
  return token;
}

// Returns { user: {id, username}, tokenHash } or null.
export async function readSession(env, request) {
  const token = parseCookies(request.headers.get('cookie'))[COOKIE];
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const row = await findSession(env, tokenHash);
  if (!row) return null;

  if (Number(row.expires_at) <= now()) {
    await deleteSession(env, tokenHash);
    return null;
  }
  return { user: { id: Number(row.user_id), username: row.username, email: row.email_lc || null }, tokenHash };
}

export async function endSession(env, tokenHash) {
  if (tokenHash) await deleteSession(env, tokenHash);
}

// ---- cookies ---------------------------------------------------------------

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookieString(token, maxAge, secure) {
  const bits = [`${COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export function sessionCookie(token, secure) {
  return cookieString(token, SESSION_TTL_SEC, secure);
}

export function clearedCookie(secure) {
  return cookieString('', 0, secure);
}

// Proof that this client passed the gate. Separate from the session: it exists
// before anyone signs in, and it is bound to the IP that solved the challenge.
export const HUMAN_COOKIE = 'esm_hp';

export function humanCookie(token, secure, maxAge = 24 * 60 * 60) {
  const bits = [
    `${HUMAN_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

// ---- request helpers -------------------------------------------------------

export function isSecure(request) {
  return new URL(request.url).protocol === 'https:';
}

// Same-origin check for state-changing requests. SameSite=Lax already blocks
// cross-site POSTs in current browsers; this is the belt to that braces.
export function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

export function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
}

// ---- brute-force guard -----------------------------------------------------
// D1-backed rather than in-memory: Workers isolates are not shared, so a Map
// would only throttle a single instance.

const WINDOW_SEC = 10 * 60;
const MAX_ATTEMPTS = 12;

export async function tooManyAttempts(env, ip) {
  const row = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM auth_attempts WHERE ip = ? AND at > ?')
    .bind(ip, now() - WINDOW_SEC)
    .first();
  return Number(row?.n || 0) >= MAX_ATTEMPTS;
}

export async function noteAttempt(env, ip, ok) {
  if (ok) {
    await env.DB.prepare('DELETE FROM auth_attempts WHERE ip = ?').bind(ip).run();
    return;
  }
  await env.DB.prepare('INSERT INTO auth_attempts (ip, at) VALUES (?, ?)').bind(ip, now()).run();
}

export { purgeExpiredSessions };
