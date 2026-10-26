const AUTHORIZE = 'https://accounts.spotify.com/authorize';
const TOKEN = 'https://accounts.spotify.com/api/token';
const ME = 'https://api.spotify.com/v1/me';
const API = 'https://api.spotify.com/v1';

export const SCOPE = [
  'user-read-private',
  'user-read-email',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
].join(' ');

export const STATE_COOKIE = 'esm_oauth';
export const STATE_TTL = 600;

const enc = new TextEncoder();
const dec = new TextDecoder();

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const unb64url = (text) => {
  const s = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Uint8Array.from(atob(s + pad), (c) => c.charCodeAt(0));
};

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

async function tokenRequest(cfg, base) {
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
    const err = new Error(detail || `token request failed (${out.res.status})`);
    err.status = out.res.status;
    err.code = detail.includes('invalid_grant') ? 'reconnect' : 'token';
    throw err;
  }

  return JSON.parse(out.text);
}

export async function exchangeCode(cfg, code, verifier) {
  return tokenRequest(cfg, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
    code_verifier: verifier,
  });
}

export async function refreshAccessToken(cfg, refreshToken) {
  return tokenRequest(cfg, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: cfg.clientId,
  });
}

async function vaultKey(env) {
  const material = String(env.SPOTIFY_TOKEN_KEY || '').trim();
  if (!material) return null;
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(material));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function vaultEnabled(env) {
  return Boolean(String(env.SPOTIFY_TOKEN_KEY || '').trim());
}

export async function sealSecret(env, plain) {
  const text = String(plain || '');
  if (!text) return '';
  const key = await vaultKey(env);
  if (!key) return `raw:${text}`;

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text));
  return `enc:${b64url(iv)}.${b64url(ct)}`;
}

export async function openSecret(env, sealed) {
  const s = String(sealed || '');
  if (!s) return '';
  if (s.startsWith('raw:')) return s.slice(4);
  if (!s.startsWith('enc:')) return '';

  const key = await vaultKey(env);
  if (!key) return '';

  const [ivPart, ctPart] = s.slice(4).split('.');
  if (!ivPart || !ctPart) return '';

  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64url(ivPart) },
      key,
      unb64url(ctPart),
    );
    return dec.decode(plain);
  } catch {
    return '';
  }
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

export async function apiGet(accessToken, path, params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  }
  const url = `${API}${path}${q.toString() ? '?' + q.toString() : ''}`;

  const res = await fetch(url, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(12000),
  });

  if (!res.ok) {
    const err = new Error(`spotify api ${path} failed (${res.status})`);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

const PLAYLIST_FIELDS = 'next,total,items(track(id,name,type,is_local,duration_ms,artists(name),album(name,images(url))))';
const LIKED_FIELDS = 'next,total,items(track(id,name,type,is_local,duration_ms,artists(name),album(name,images(url))))';

export function normalizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.is_local) return null;
  if (raw.type && raw.type !== 'track') return null;

  const id = String(raw.id || '');
  if (!id) return null;

  const artists = Array.isArray(raw.artists)
    ? raw.artists.map((a) => String(a?.name || '').trim()).filter(Boolean)
    : [];
  const images = Array.isArray(raw.album?.images) ? raw.album.images : [];

  return {
    id,
    title: String(raw.name || '').trim(),
    artist: artists.join(', '),
    album: String(raw.album?.name || '').trim(),
    thumb: String(images[0]?.url || ''),
    duration_sec: Math.round(Number(raw.duration_ms || 0) / 1000),
  };
}

export function normalizePlaylist(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  if (!id) return null;

  const images = Array.isArray(raw.images) ? raw.images : [];
  return {
    playlist_id: id,
    name: String(raw.name || 'Untitled').trim() || 'Untitled',
    image: String(images[0]?.url || ''),
    owner: String(raw.owner?.display_name || raw.owner?.id || '').trim(),
    track_count: Number(raw.tracks?.total || 0),
    snapshot_id: String(raw.snapshot_id || ''),
  };
}

export async function listPlaylists(token, offset = 0) {
  const data = await apiGet(token, '/me/playlists', { limit: 50, offset });
  const items = Array.isArray(data?.items) ? data.items.map(normalizePlaylist).filter(Boolean) : [];
  return { items, next: Boolean(data?.next), total: Number(data?.total || 0) };
}

export async function playlistItems(token, playlistId, offset = 0) {
  const data = await apiGet(token, `/playlists/${encodeURIComponent(playlistId)}/tracks`, {
    limit: 100,
    offset,
    fields: PLAYLIST_FIELDS,
  });

  const items = [];
  for (const row of data?.items || []) {
    const t = normalizeTrack(row?.track);
    if (t) items.push(t);
  }
  const stride = Array.isArray(data?.items) ? data.items.length : 0;
  return { items, next: Boolean(data?.next), total: Number(data?.total || 0), stride: stride || 100 };
}

export async function likedItems(token, offset = 0) {
  const data = await apiGet(token, '/me/tracks', { limit: 50, offset, fields: LIKED_FIELDS });

  const items = [];
  for (const row of data?.items || []) {
    const t = normalizeTrack(row?.track);
    if (t) items.push(t);
  }
  const stride = Array.isArray(data?.items) ? data.items.length : 0;
  return { items, next: Boolean(data?.next), total: Number(data?.total || 0), stride: stride || 50 };
}

const BRACKETS = /[([][^)\]]*[)\]]/g;

export function cleanName(value) {
  const raw = String(value || '').toLowerCase().trim();
  const out = raw
    .replace(BRACKETS, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return out || raw;
}

const JUNK = ['live', 'cover', 'karaoke', 'instrumental', 'sped up', 'nightcore', '8d', 'reaction', 'remix', 'tribute'];
const MIN_MATCH = 0.6;

export function matchScore(want, candidate) {
  const wantTitle = cleanName(want?.title);
  const candTitle = cleanName(candidate?.title);
  if (!wantTitle || !candTitle) return 0;

  let score = 0;
  if (wantTitle === candTitle) score += 0.6;
  else if (candTitle.includes(wantTitle) || wantTitle.includes(candTitle)) score += 0.28;
  else return 0;

  const artists = String(want?.artist || '')
    .split(',')
    .map(cleanName)
    .filter(Boolean);
  const candArtist = cleanName(candidate?.artist);

  if (artists.length && candArtist) {
    if (artists.some((a) => candArtist === a)) score += 0.3;
    else if (artists.some((a) => candArtist.includes(a) || a.includes(candArtist))) score += 0.2;
  }

  const wantDur = Number(want?.durationSec || want?.duration_sec || 0);
  const candDur = Number(candidate?.durationSec || 0);
  if (wantDur && candDur) {
    const delta = Math.abs(wantDur - candDur);
    if (delta <= 5) score += 0.1;
    else if (delta <= 15) score += 0.04;
    else if (delta > 60) score -= 0.1;
  }

  const wantRaw = String(want?.title || '').toLowerCase();
  const candRaw = String(candidate?.title || '').toLowerCase();
  for (const word of JUNK) {
    if (candRaw.includes(word) && !wantRaw.includes(word)) score -= 0.45;
  }

  return Math.max(0, Math.min(1, score));
}

export function bestMatch(want, candidates) {
  let best = null;
  for (const candidate of candidates || []) {
    if (!candidate?.videoId) continue;
    const score = matchScore(want, candidate);
    if (score < MIN_MATCH) continue;
    if (!best || score > best.score) best = { track: candidate, score };
  }
  return best;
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
