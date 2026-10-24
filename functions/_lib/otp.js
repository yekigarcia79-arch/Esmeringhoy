// Email one-time codes.
//
// Six digits, hashed at rest, single use, ten minutes. The code is stored under
// the email so a second request replaces the first rather than stacking codes
// that all still work.

import { readCache, writeCache } from './db.js';
import { sendOtp, mailProvider } from './mail.js';

const TTL = 600;                 // 10 minutes
const MAX_ATTEMPTS = 5;
const COOLDOWN = 45;             // seconds between codes for one address
const EMAILS_PER_HOUR = 10;
const IPS_PER_HOUR = 15;

const now = () => Math.floor(Date.now() / 1000);

export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const validEmail = (e) =>
  typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);

const randomCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');

async function digest(email, code) {
  const bits = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${email}:${code}`));
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function bump(env, key, ttl) {
  const t = now();
  const row = await readCache(env, key).catch(() => null);
  const n = (row && row.expiresAt > t ? Number(row.value) || 0 : 0) + 1;
  await writeCache(env, key, n, t + ttl);
  return n;
}

export async function startOtp(env, rawEmail, ip) {
  const email = normEmail(rawEmail);
  if (!validEmail(email)) return { ok: false, status: 400, error: 'That does not look like an email address.' };

  // Configuration mistakes are not "the email failed" — say which one it is,
  // and say it before storing a code that can never be sent.
  const provider = mailProvider(env);
  if (provider === 'none') {
    console.error('[otp] no mail provider configured: set BREVO_API_KEY (or RESEND_API_KEY)');
    return { ok: false, status: 503, error: 'Email is not set up on this server yet.' };
  }
  if (!String(env.MAIL_FROM || '').includes('@')) {
    console.error('[otp] MAIL_FROM is missing or has no address in it');
    return { ok: false, status: 503, error: 'Email is not set up on this server yet.' };
  }

  const t = now();

  // A short cooldown rather than a hard cap: it stops a double-click or an
  // impatient retry from burning the hourly quota, and unlike a cap it cannot
  // lock someone out for an hour because they refreshed twice.
  const last = await readCache(env, `otpcd:${email}`).catch(() => null);
  if (last && last.expiresAt > t) {
    return { ok: false, status: 429, error: `Wait ${last.expiresAt - t}s before asking for another code.` };
  }

  const perEmail = await bump(env, `otpc:${email}`, 3600);
  if (perEmail > EMAILS_PER_HOUR) {
    return { ok: false, status: 429, error: 'Too many codes for this address in the last hour. Try again later.' };
  }
  const perIp = await bump(env, `otpi:${ip}`, 3600);
  if (perIp > IPS_PER_HOUR) {
    return { ok: false, status: 429, error: 'Too many codes from this connection. Try again later.' };
  }

  const code = randomCode();
  // Stored before sending: if the send fails the code is simply unused, which
  // is better than a delivered code that does not work.
  await writeCache(env, `otp:${email}`, { h: await digest(email, code), a: 0, ip }, now() + TTL);

  try {
    await sendOtp(env, email, code);
  } catch (e) {
    console.error('[otp] send failed:', e.message);

    if (e.status === 403 && provider === 'resend') {
      // No verified domain: Resend only permits the account owner's address.
      // That address is the operator's own email, so it stays in the log rather
      // than being shown to whoever asked for a code.
      return {
        ok: false,
        status: 502,
        error: 'No sending domain is verified in Resend yet, so codes can only reach the account owner.',
      };
    }
    if (e.status === 401) {
      return { ok: false, status: 502, error: 'The mail API key was rejected. Check the key in your Worker secrets.' };
    }
    if (e.status === 400 && provider === 'brevo') {
      return { ok: false, status: 502, error: 'That sender address is not verified with Brevo yet.' };
    }
    return { ok: false, status: 502, error: 'Could not send the email. Check the mail provider settings.' };
  }

  // Only after a send that actually worked: a provider failure must not lock
  // the user out of retrying.
  await writeCache(env, `otpcd:${email}`, 1, now() + COOLDOWN);

  return { ok: true, ttl: TTL };
}

export async function verifyOtp(env, rawEmail, rawCode, ip) {
  const email = normEmail(rawEmail);
  const code = String(rawCode || '').replace(/\D/g, '');
  if (!validEmail(email)) return { ok: false, error: 'That does not look like an email address.' };
  if (code.length !== 6) return { ok: false, error: 'Enter the 6-digit code.' };

  const key = `otp:${email}`;
  const row = await readCache(env, key).catch(() => null);
  if (!row || row.expiresAt <= now()) return { ok: false, error: 'That code has expired. Ask for a new one.' };

  const rec = row.value || {};
  if (Number(rec.a) >= MAX_ATTEMPTS) {
    await writeCache(env, key, rec, 0); // burn it
    return { ok: false, error: 'Too many wrong guesses. Ask for a new code.' };
  }

  const want = String(rec.h || '');
  const got = await digest(email, code);

  if (!same(want, got)) {
    await writeCache(env, key, { ...rec, a: Number(rec.a) + 1 }, row.expiresAt);
    return { ok: false, error: 'That code is not right.' };
  }

  // Single use.
  await writeCache(env, key, { used: true }, 0);
  return { ok: true, ip: rec.ip };
}
