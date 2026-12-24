import { createSession, deleteSession, findSession, now, publicUser, purgeExpiredSessions } from './db.js';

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

export async function dummyVerify(password) {
  await derive(password, new Uint8Array(16), 1000);
  return { ok: false, needsRehash: false };
}

async function sha256Hex(value) {
  const bits = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function startSession(env, userId) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  await createSession(env, tokenHash, userId, now() + SESSION_TTL_SEC);
  // The hash doubles as this device's id: one login is one device, which is
  // exactly the split the player needs.
  return { token, tokenHash };
}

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

  // A session must never outlive the right to use it. If an account was
  // flipped back to pending (or otherwise disabled), the cookie stops working
  // on the next request instead of waiting for it to expire.
  if (String(row.status || 'active') !== 'active') {
    await deleteSession(env, tokenHash);
    return null;
  }

  return {
    user: publicUser(row),
    tokenHash,
  };
}

export async function endSession(env, tokenHash) {
  if (tokenHash) await deleteSession(env, tokenHash);
}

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

export function isSecure(request) {
  return new URL(request.url).protocol === 'https:';
}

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
