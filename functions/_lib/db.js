const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     username TEXT NOT NULL,
     username_lc TEXT NOT NULL UNIQUE,
     pass TEXT NOT NULL,
     email_lc TEXT,
     spotify_id TEXT,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions (expires_at)`,
  `CREATE TABLE IF NOT EXISTS player_state (
     user_id INTEGER PRIMARY KEY,
     data TEXT NOT NULL DEFAULT '{}',
     updated_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS auth_attempts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ip TEXT NOT NULL,
     at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_attempts_ip ON auth_attempts (ip, at)`,
  `CREATE TABLE IF NOT EXISTS api_keys (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id INTEGER NOT NULL,
     name TEXT NOT NULL,
     key_hash TEXT NOT NULL UNIQUE,
     prefix TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER NOT NULL DEFAULT 0,
     revoked_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys (user_id)`,
  `CREATE TABLE IF NOT EXISTS cache (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     expires_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS spotify_accounts (
     user_id INTEGER PRIMARY KEY,
     spotify_id TEXT NOT NULL,
     secret TEXT NOT NULL DEFAULT '',
     scope TEXT NOT NULL DEFAULT '',
     access_token TEXT NOT NULL DEFAULT '',
     access_expires INTEGER NOT NULL DEFAULT 0,
     linked_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS spotify_playlists (
     user_id INTEGER NOT NULL,
     playlist_id TEXT NOT NULL,
     name TEXT NOT NULL DEFAULT '',
     image TEXT NOT NULL DEFAULT '',
     owner TEXT NOT NULL DEFAULT '',
     track_count INTEGER NOT NULL DEFAULT 0,
     track_ids TEXT NOT NULL DEFAULT '[]',
     snapshot_id TEXT NOT NULL DEFAULT '',
     updated_at INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (user_id, playlist_id)
   )`,
  `CREATE TABLE IF NOT EXISTS sp_tracks (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL DEFAULT '',
     artist TEXT NOT NULL DEFAULT '',
     album TEXT NOT NULL DEFAULT '',
     thumb TEXT NOT NULL DEFAULT '',
     duration_sec INTEGER NOT NULL DEFAULT 0,
     video_id TEXT,
     score REAL NOT NULL DEFAULT 0,
     tried INTEGER NOT NULL DEFAULT 0,
     at INTEGER NOT NULL DEFAULT 0
   )`,
];

let schemaPromise = null;

const MIGRATIONS = [
  `ALTER TABLE users ADD COLUMN email_lc TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email_lc) WHERE email_lc IS NOT NULL`,
  `ALTER TABLE users ADD COLUMN spotify_id TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_spotify ON users (spotify_id) WHERE spotify_id IS NOT NULL`,
];

export function ensureSchema(env) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
      for (const sql of MIGRATIONS) {
        try {
          await env.DB.prepare(sql).run();
        } catch {
        }
      }
    })().catch((e) => {
      schemaPromise = null;
      throw e;
    });
  }
  return schemaPromise;
}

export const now = () => Math.floor(Date.now() / 1000);

export async function createUser(env, username, usernameLc, pass, emailLc = null) {
  const row = await env.DB
    .prepare('INSERT INTO users (username, username_lc, pass, email_lc, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
    .bind(username, usernameLc, pass, emailLc, now())
    .first();
  return row ? Number(row.id) : 0;
}

export async function findUserBySpotify(env, spotifyId) {
  if (!spotifyId) return null;
  return env.DB.prepare('SELECT * FROM users WHERE spotify_id = ?').bind(spotifyId).first();
}

export async function setUserSpotify(env, userId, spotifyId) {
  await env.DB.prepare('UPDATE users SET spotify_id = ? WHERE id = ?').bind(spotifyId, userId).run();
}

export async function createSpotifyUser(env, username, usernameLc, spotifyId, emailLc = null) {
  const row = await env.DB
    .prepare('INSERT INTO users (username, username_lc, pass, email_lc, spotify_id, created_at) VALUES (?, ?, \'\', ?, ?, ?) RETURNING id')
    .bind(username, usernameLc, emailLc, spotifyId, now())
    .first();
  return row ? Number(row.id) : 0;
}

export async function findUserByEmail(env, emailLc) {
  if (!emailLc) return null;
  return env.DB.prepare('SELECT * FROM users WHERE email_lc = ?').bind(emailLc).first();
}

export async function findUserById(env, id) {
  if (!id) return null;
  return env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(Number(id)).first();
}

export async function findUserByUsername(env, usernameLc) {
  return env.DB.prepare('SELECT * FROM users WHERE username_lc = ?').bind(usernameLc).first();
}

export async function updateUserPass(env, userId, pass) {
  await env.DB.prepare('UPDATE users SET pass = ? WHERE id = ?').bind(pass, userId).run();
}

export async function setUserEmail(env, userId, emailLc) {
  await env.DB.prepare('UPDATE users SET email_lc = ? WHERE id = ?').bind(emailLc, userId).run();
}

export async function findSession(env, tokenHash) {
  return env.DB
    .prepare(
      `SELECT s.token_hash, s.expires_at, u.id AS user_id, u.username, u.email_lc
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .bind(tokenHash)
    .first();
}

export async function createSession(env, tokenHash, userId, expiresAt) {
  await env.DB
    .prepare('INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, userId, now(), expiresAt)
    .run();
}

export async function deleteSession(env, tokenHash) {
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}

export async function purgeExpiredSessions(env) {
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()).run();
}

export async function loadState(env, userId) {
  const row = await env.DB.prepare('SELECT data FROM player_state WHERE user_id = ?').bind(userId).first();
  if (!row?.data) return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}

export async function saveState(env, userId, data) {
  await env.DB
    .prepare(
      `INSERT INTO player_state (user_id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    )
    .bind(userId, JSON.stringify(data), now())
    .run();
}

export async function readCache(env, key) {
  const row = await env.DB.prepare('SELECT value, expires_at FROM cache WHERE key = ?').bind(key).first();
  if (!row) return null;
  try {
    return { value: JSON.parse(row.value), expiresAt: Number(row.expires_at) };
  } catch {
    return null;
  }
}

export async function writeCache(env, key, value, expiresAt) {
  await env.DB
    .prepare(
      `INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
    )
    .bind(key, JSON.stringify(value), expiresAt)
    .run();
}

export async function saveSpotifyAccount(env, userId, row) {
  await env.DB
    .prepare(
      `INSERT INTO spotify_accounts (user_id, spotify_id, secret, scope, access_token, access_expires, linked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         spotify_id = excluded.spotify_id,
         secret = excluded.secret,
         scope = excluded.scope,
         access_token = excluded.access_token,
         access_expires = excluded.access_expires`,
    )
    .bind(
      Number(userId),
      String(row.spotify_id || ''),
      String(row.secret || ''),
      String(row.scope || ''),
      String(row.access_token || ''),
      Number(row.access_expires || 0),
      Number(row.linked_at || now()),
    )
    .run();
}

export async function loadSpotifyAccount(env, userId) {
  return env.DB.prepare('SELECT * FROM spotify_accounts WHERE user_id = ?').bind(Number(userId)).first();
}

export async function deleteSpotifyAccount(env, userId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM spotify_accounts WHERE user_id = ?').bind(Number(userId)),
    env.DB.prepare('DELETE FROM spotify_playlists WHERE user_id = ?').bind(Number(userId)),
  ]);
}

export async function upsertSpotifyPlaylist(env, userId, p) {
  await env.DB
    .prepare(
      `INSERT INTO spotify_playlists
         (user_id, playlist_id, name, image, owner, track_count, track_ids, snapshot_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, playlist_id) DO UPDATE SET
         name = excluded.name,
         image = excluded.image,
         owner = excluded.owner,
         track_count = excluded.track_count,
         track_ids = excluded.track_ids,
         snapshot_id = excluded.snapshot_id,
         updated_at = excluded.updated_at`,
    )
    .bind(
      Number(userId),
      String(p.playlist_id),
      String(p.name || ''),
      String(p.image || ''),
      String(p.owner || ''),
      Number(p.track_count || 0),
      JSON.stringify(Array.isArray(p.track_ids) ? p.track_ids : []),
      String(p.snapshot_id || ''),
      Number(p.updated_at || now()),
    )
    .run();
}

function playlistRow(row) {
  let ids = [];
  try {
    ids = JSON.parse(row.track_ids || '[]');
  } catch {
    ids = [];
  }
  return {
    playlist_id: String(row.playlist_id),
    name: String(row.name || ''),
    image: String(row.image || ''),
    owner: String(row.owner || ''),
    track_count: Number(row.track_count || 0),
    track_ids: Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [],
    snapshot_id: String(row.snapshot_id || ''),
    updated_at: Number(row.updated_at || 0),
  };
}

export async function listSpotifyPlaylists(env, userId) {
  const { results } = await env.DB
    .prepare('SELECT * FROM spotify_playlists WHERE user_id = ? ORDER BY track_count DESC, name ASC')
    .bind(Number(userId))
    .all();
  return (results || []).map(playlistRow);
}

export async function getSpotifyPlaylist(env, userId, playlistId) {
  const row = await env.DB
    .prepare('SELECT * FROM spotify_playlists WHERE user_id = ? AND playlist_id = ?')
    .bind(Number(userId), String(playlistId))
    .first();
  return row ? playlistRow(row) : null;
}

export async function dropSpotifyPlaylist(env, userId, playlistId) {
  await env.DB
    .prepare('DELETE FROM spotify_playlists WHERE user_id = ? AND playlist_id = ?')
    .bind(Number(userId), String(playlistId))
    .run();
}

const SP_COLS = '(id, title, artist, album, thumb, duration_sec, video_id, score, tried, at)';
const SP_VALUES = '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

const SP_META_SET = `title = excluded.title,
         artist = excluded.artist,
         album = excluded.album,
         thumb = CASE WHEN excluded.thumb <> '' THEN excluded.thumb ELSE sp_tracks.thumb END,
         duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE sp_tracks.duration_sec END`;

const SP_MATCH_SET = `${SP_META_SET},
         video_id = excluded.video_id,
         score = excluded.score,
         tried = excluded.tried,
         at = excluded.at`;

function spBind(t) {
  return [
    String(t.id),
    String(t.title || ''),
    String(t.artist || ''),
    String(t.album || ''),
    String(t.thumb || ''),
    Number(t.duration_sec || 0),
    t.video_id === null || t.video_id === undefined ? null : String(t.video_id),
    Number(t.score || 0),
    t.tried ? 1 : 0,
    Number(t.at || now()),
  ];
}

function spStatement(env, t, setClause) {
  return env.DB
    .prepare(`INSERT INTO sp_tracks ${SP_COLS} VALUES ${SP_VALUES} ON CONFLICT(id) DO UPDATE SET ${setClause}`)
    .bind(...spBind(t));
}

export async function saveSpTrack(env, t) {
  await spStatement(env, t, SP_MATCH_SET).run();
}

export async function saveSpTrackMetaMany(env, list) {
  for (const part of chunks(list, 40)) {
    if (!part.length) continue;
    await env.DB.batch(part.map((t) => spStatement(env, { ...t, video_id: null, score: 0, tried: 0 }, SP_META_SET)));
  }
}

const ID_CHUNK = 90;

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export async function spTracksById(env, ids) {
  const map = new Map();
  for (const part of chunks(ids, ID_CHUNK)) {
    if (!part.length) continue;
    const { results } = await env.DB
      .prepare(`SELECT * FROM sp_tracks WHERE id IN (${part.map(() => '?').join(',')})`)
      .bind(...part)
      .all();
    for (const r of results || []) map.set(String(r.id), r);
  }
  return map;
}

export async function pendingSpTracks(env, ids, limit) {
  const known = await spTracksById(env, ids);
  const out = [];
  for (const id of ids) {
    const r = known.get(id);
    if (r && Number(r.tried)) continue;
    if (r) {
      out.push(r);
    } else {
      out.push({ id, title: '', artist: '', album: '', thumb: '', duration_sec: 0, video_id: null, score: 0, tried: 0 });
    }
    if (out.length >= limit) break;
  }
  return out;
}

export async function countSpResolved(env, ids) {
  if (!ids.length) return 0;
  let n = 0;
  for (const part of chunks(ids, ID_CHUNK)) {
    const { results } = await env.DB
      .prepare(`SELECT id FROM sp_tracks WHERE tried = 1 AND id IN (${part.map(() => '?').join(',')})`)
      .bind(...part)
      .all();
    n += (results || []).length;
  }
  return n;
}
