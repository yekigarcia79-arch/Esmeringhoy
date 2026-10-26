const AUTHORIZE = 'https://accounts.spotify.com/authorize';
const TOKEN = 'https://accounts.spotify.com/api/token';
const ME = 'https://api.spotify.com/v1/me';

const SCOPE = 'user-read-private user-read-email';

export const STATE_COOKIE = 'esm_oauth';
export const STATE_TTL = 600;

const enc = new TextEncoder();

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export function spotifyConfig(env, origin) {
  const clientId = String(env.SPOTIFY_CLIENT_ID || '').trim();
  const clientSecret = String(env.SPOTIFY_CLIENT_SECRET || '').trim();
  const explicit = String(env.SPOTIFY_REDIRECT_URI || '').trim();

  return {
    clientId,
    clientSecret,
    redirectUri: explicit || `${origin}/api/auth/spotify/callback`,
    configured: Boolean(clientId),
  };
}

export async function newState() {
  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return { state, verifier, challenge: b64url(digest) };
}

export function authorizeUrl(cfg, state, challenge) {
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: cfg.redirectUri,
    state,
    scope: SCOPE,
    code_challenge_method: 'S256',
    code_challenge: challenge,
  });
  return `${AUTHORIZE}?${q.toString()}`;
}

export function stateCookie(state, secure) {
  const bits = [
    `${STATE_COOKIE}=${encodeURIComponent(state)}`,
    'Path=/api/auth/spotify',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${STATE_TTL}`,
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export function clearedStateCookie(secure) {
  const bits = [
    `${STATE_COOKIE}=`,
    'Path=/api/auth/spotify',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export async function exchangeCode(cfg, code, verifier) {
  const base = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
    code_verifier: verifier,
  };

  const send = async (withSecret) => {
    const form = new URLSearchParams(base);
    if (withSecret) form.set('client_secret', cfg.clientSecret);

    const res = await fetch(TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(15000),
    });

    return { res, text: await res.text() };
  };

  let out = await send(Boolean(cfg.clientSecret));

  if (!out.res.ok && cfg.clientSecret) {
    out = await send(false);
  }

  if (!out.res.ok) {
    let detail = '';
    try {
      const j = JSON.parse(out.text);
      detail = String(j?.error_description || j?.error || '');
    } catch {}
    const err = new Error(detail || `token exchange failed (${out.res.status})`);
    err.status = out.res.status;
    throw err;
  }

  return JSON.parse(out.text);
}

export async function fetchProfile(accessToken) {
  const res = await fetch(ME, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const err = new Error(`profile request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

export function usernameSeed(profile) {
  const raw = String(profile?.display_name || profile?.id || 'listener');
  const slug = raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_.-]/g, '');

  if (slug.length >= 3) return slug.slice(0, 20);

  const id = String(profile?.id || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  return `sp${id || 'listener'}`.slice(0, 20);
}
