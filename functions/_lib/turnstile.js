// Cloudflare Turnstile, verified server-side.
//
// The widget in the browser proves nothing on its own — anyone can POST to
// /auth/register without ever loading it. The token has to be checked against
// Cloudflare here, on the server, before the account is created.
//
// Configured with:
//   TURNSTILE_SECRET_KEY  (server, secret)   — enables enforcement
//   TURNSTILE_SITE_KEY    (served to the page via /auth/config)
//
// With no secret key set the check is skipped, which keeps local development
// and self-hosted installs working. In production both keys should be set.

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export function turnstileEnabled(env) {
  // Opt-in. Keeping TURNSTILE_SECRET_KEY configured no longer challenges every
  // login by itself: enforcement also requires TURNSTILE_ENFORCE=1. Deployments
  // that want the widget set both; the Android app and anyone else who only has
  // the secret get a plain login.
  if (String(env?.TURNSTILE_ENFORCE || '').trim() !== '1') return false;
  return Boolean(String(env?.TURNSTILE_SECRET_KEY || '').trim());
}

export function turnstileSiteKey(env) {
  return String(env?.TURNSTILE_SITE_KEY || '').trim();
}

// Returns { ok, skipped, reason }.
//   skipped:true — no secret configured, nothing to verify.
//   ok:false     — the token was missing, invalid, reused, or the wrong host.
export async function verifyTurnstile(env, token, ip) {
  if (!turnstileEnabled(env)) return { ok: true, skipped: true };

  const response = String(token || '').trim();
  if (!response) return { ok: false, skipped: false, reason: 'missing' };
  if (response.length > 4096) return { ok: false, skipped: false, reason: 'malformed' };

  const form = new URLSearchParams();
  form.set('secret', String(env.TURNSTILE_SECRET_KEY).trim());
  form.set('response', response);
  if (ip && ip !== 'unknown') form.set('remoteip', ip);

  try {
    const res = await fetch(SITEVERIFY, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      // Cloudflare itself is down. Fail closed on registration: an outage
      // should not become an open door.
      console.error('[turnstile] siteverify HTTP', res.status);
      return { ok: false, skipped: false, reason: 'unavailable' };
    }
    const data = await res.json().catch(() => ({}));
    if (data.success === true) return { ok: true, skipped: false };

    const codes = Array.isArray(data['error-codes']) ? data['error-codes'] : [];
    return { ok: false, skipped: false, reason: codes[0] || 'invalid' };
  } catch (e) {
    console.error('[turnstile] verify failed:', e?.message || e);
    return { ok: false, skipped: false, reason: 'unavailable' };
  }
}

export function turnstileError(reason) {
  if (reason === 'missing') return 'Complete the verification challenge first.';
  if (reason === 'unavailable') return 'Could not reach the verification service. Try again in a moment.';
  return 'The verification challenge did not pass. Reload the page and try again.';
}
