import { readCache, writeCache, findUserByEmailNorm } from './db.js';
import { hit } from './limits.js';
import { sendOtp, mailProvider, sendSignupInvite, baseUrl } from './mail.js';
import { canonicalEmail } from './emailpolicy.js';

const TTL = 600;
const MAX_ATTEMPTS = 5;
const COOLDOWN = 45;
const EMAILS_PER_HOUR = 10;
const IPS_PER_HOUR = 15;

const now = () => Math.floor(Date.now() / 1000);

export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const validEmail = (e) =>
  typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);

// 6 digits from the platform CSPRNG, rejection-sampled so the distribution is
// flat. `% 1000000` on a 32-bit value biases the low codes slightly; this does
// not.
function randomCode() {
  const buf = new Uint32Array(1);
  const LIMIT = Math.floor(0xffffffff / 1000000) * 1000000;
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= LIMIT);
  return String(buf[0] % 1000000).padStart(6, '0');
}

async function digest(emailNorm, code) {
  const bits = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${emailNorm}:${code}`));
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function bump(env, key, limit, windowSec) {
  return (await hit(env, key, limit, windowSec)).count;
}

function providerReady(env) {
  // Test mode routes mail into the cache instead of a provider, so no key is
  // needed to exercise the flow.
  if (String(env.AUTH_TEST_MODE || '') === '1') return { ok: true, provider: 'test' };

  const provider = mailProvider(env);
  if (provider === 'none') {
    console.error('[otp] no mail provider configured: set BAVIMAIL_API_KEY + BAVIMAIL_INBOX_ID (or RESEND_API_KEY / BREVO_API_KEY)');
    return { ok: false, provider };
  }
  if (provider === 'bavimail' && !String(env.BAVIMAIL_INBOX_ID || env.BAVIMAIL_ALIAS_ID || '').trim()) {
    console.error('[otp] BAVIMAIL_INBOX_ID is missing');
    return { ok: false, provider };
  }
  if (provider !== 'bavimail' && !String(env.MAIL_FROM || '').includes('@')) {
    console.error('[otp] MAIL_FROM is missing or has no address in it');
    return { ok: false, provider };
  }
  return { ok: true, provider };
}

// OTP is a second way into an existing account, not a way to create one.
//
// Two things follow from that, and they pull in opposite directions:
//   - an unknown address must not learn that it is unknown, or the endpoint
//     becomes an account oracle;
//   - a real user whose account is still pending deserves to be told why no
//     code arrived.
// So: always answer the same way, and only actually send mail to mailboxes
// that belong to an account — either the code (active) or a fresh activation
// link (pending).
export async function startOtp(env, rawEmail, ip) {
  const email = normEmail(rawEmail);
  if (!email) return { ok: false, status: 400, error: 'Enter your email address.' };
  if (!validEmail(email)) return { ok: false, status: 400, error: 'That does not look like an email address.' };

  const ready = providerReady(env);
  if (!ready.ok) return { ok: false, status: 503, error: 'Email is not set up on this server yet.' };

  const t = now();

  const last = await readCache(env, `otpcd:${email}`).catch(() => null);
  if (last && last.expiresAt > t) {
    return { ok: false, status: 429, error: `Wait ${last.expiresAt - t}s before asking for another code.` };
  }

  const perEmail = await bump(env, `otpc:${email}`, EMAILS_PER_HOUR, 3600);
  if (perEmail > EMAILS_PER_HOUR) {
    return { ok: false, status: 429, error: 'Too many codes for this address in the last hour. Try again later.' };
  }
  const perIp = await bump(env, `otpi:${ip}`, IPS_PER_HOUR, 3600);
  if (perIp > IPS_PER_HOUR) {
    return { ok: false, status: 429, error: 'Too many codes from this connection. Try again later.' };
  }

  const user = await findUserByEmailNorm(env, canonicalEmail(email));

  // Unknown address. The response must stay identical to the real one, so the
  // "you have no account" message travels by email instead of over the wire:
  // the mailbox owner gets a link to create one. Nothing is created here.
  if (!user) {
    const link = `${baseUrl(env)}/register?email=${encodeURIComponent(email)}`;
    try {
      await sendSignupInvite(env, email, { link });
    } catch (e) {
      console.error('[otp] invite send failed:', e?.message || e);
    }
    await writeCache(env, `otpcd:${email}`, 1, t + COOLDOWN);
    return { ok: true, ttl: TTL, sent: true, invited: true };
  }

  // Pending account: a login code would be useless — send the activation link
  // instead, so the mailbox owner is not stuck with no explanation.
  if (String(user.status || 'active') !== 'active') {
    await writeCache(env, `otpcd:${email}`, 1, t + COOLDOWN);
    return { ok: true, ttl: TTL, sent: false, pending: true, userId: Number(user.id) };
  }

  const code = randomCode();
  const emailNorm = canonicalEmail(email);
  await writeCache(env, `otp:${emailNorm}`, { h: await digest(emailNorm, code), a: 0, ip, uid: Number(user.id) }, t + TTL);

  try {
    await sendOtp(env, email, code);
  } catch (e) {
    console.error('[otp] send failed:', e.message);

    if (e.status === 403 && ready.provider === 'resend') {
      return {
        ok: false,
        status: 502,
        error: 'No sending domain is verified in Resend yet, so codes can only reach the account owner.',
      };
    }
    if (e.status === 401) {
      return { ok: false, status: 502, error: 'The mail API key was rejected. Check the key in your Worker secrets.' };
    }
    if (e.status === 400 && ready.provider === 'bavimail') {
      return { ok: false, status: 502, error: 'That BaviMail inbox or recipient is not ready yet. Check the inbox id and verified domain.' };
    }
    if (e.status === 400 && ready.provider === 'brevo') {
      return { ok: false, status: 502, error: 'That sender address is not verified with Brevo yet.' };
    }
    return { ok: false, status: 502, error: 'Could not send the email. Check the mail provider settings.' };
  }

  await writeCache(env, `otpcd:${email}`, 1, t + COOLDOWN);

  return { ok: true, ttl: TTL, sent: true };
}

export async function verifyOtp(env, rawEmail, rawCode, ip) {
  const email = normEmail(rawEmail);
  const code = String(rawCode || '').replace(/\D/g, '');
  // An empty address is a missing field, not a malformed one — say so, or the
  // user is told their perfectly good address is invalid.
  if (!email) return { ok: false, error: 'Enter your email address.' };
  if (!validEmail(email)) return { ok: false, error: 'That does not look like an email address.' };
  if (code.length !== 6) return { ok: false, error: 'Enter the 6-digit code.' };

  const emailNorm = canonicalEmail(email);
  const key = `otp:${emailNorm}`;
  const row = await readCache(env, key).catch(() => null);
  if (!row || row.expiresAt <= now()) return { ok: false, error: 'That code has expired. Ask for a new one.' };

  const rec = row.value || {};
  if (Number(rec.a) >= MAX_ATTEMPTS) {
    await writeCache(env, key, rec, 0);
    return { ok: false, error: 'Too many wrong guesses. Ask for a new code.' };
  }

  const want = String(rec.h || '');
  const got = await digest(emailNorm, code);

  if (!same(want, got)) {
    await writeCache(env, key, { ...rec, a: Number(rec.a) + 1 }, row.expiresAt);
    return { ok: false, error: 'That code is not right.' };
  }

  await writeCache(env, key, { used: true }, 0);

  // The code proved control of the mailbox. It does not prove the account is
  // allowed in — that is a separate question, asked here.
  const user = await findUserByEmailNorm(env, emailNorm);
  if (!user) return { ok: false, error: 'That code is not right.' };
  if (String(user.status || 'active') !== 'active') {
    return { ok: false, error: 'This account is not active yet. Check your inbox for the activation link.', pending: true };
  }

  return { ok: true, ip: rec.ip, userId: Number(user.id) };
}
