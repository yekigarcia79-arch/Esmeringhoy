const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     username TEXT NOT NULL,
     username_lc TEXT NOT NULL UNIQUE,
     pass TEXT NOT NULL,
     email_lc TEXT,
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
  `CREATE TABLE IF NOT EXISTS device_state (
     user_id INTEGER NOT NULL,
     device_id TEXT NOT NULL,
     data TEXT NOT NULL DEFAULT '{}',
     updated_at INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (user_id, device_id)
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
];

let schemaPromise = null;

const MIGRATIONS = [
  `ALTER TABLE users ADD COLUMN email_lc TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email_lc) WHERE email_lc IS NOT NULL`,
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

export async function findUserByEmail(env, emailLc) {
  if (!emailLc) return null;
  return env.DB.prepare('SELECT * FROM users WHERE email_lc = ?').bind(emailLc).first();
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
  // One device row per login, so they outlive the session that created them.
  await env.DB
    .prepare('DELETE FROM device_state WHERE updated_at < ?')
    .bind(now() - 90 * 24 * 3600)
    .run()
    .catch(() => {});
}

// The document is split in two, because it was one blob shared by every device
// on the account: playing on a phone also started audio on the desktop, and a
// tab switch on one moved the other.
//
//   library — the account's own data. Same on every device, changes rarely.
//   session — what this device is doing. Never shared.
const LIBRARY_KEYS = new Set(['playlists', 'taste', 'artists', 'searches', 'lyricOffsets', 'lyricSources']);

export function splitDoc(doc) {
  const library = {};
  const session = {};
  for (const [k, v] of Object.entries(doc || {})) {
    if (LIBRARY_KEYS.has(k)) library[k] = v;
    else session[k] = v;
  }
  return { library, session };
}

function parseDoc(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function loadDoc(env, userId, device) {
  const [libRow, devRow] = await Promise.all([
    env.DB.prepare('SELECT data FROM player_state WHERE user_id = ?').bind(userId).first(),
    env.DB
      .prepare('SELECT data FROM device_state WHERE user_id = ? AND device_id = ?')
      .bind(userId, device)
      .first(),
  ]);

  const stored = parseDoc(libRow?.data);
  const mine = parseDoc(devRow?.data);

  let library = {};
  let session = mine || {};

  if (stored) {
    const split = splitDoc(stored);
    library = split.library;
    const legacy = Object.keys(split.session).length > 0;

    // A row written before the split still holds one device's playback. Hand
    // it to the first device that asks, then rewrite the row as library-only
    // so it cannot be picked up again.
    //
    // The handover has to be written, not just returned: a poll never writes,
    // so a read-only first visit would take the queue once and drop it on the
    // next poll.
    if (legacy) {
      if (!mine) {
        session = split.session;
        await saveDevice(env, userId, device, session).catch(() => {});
      }
      await saveLibrary(env, userId, library).catch(() => {});
    }
  }

  return { doc: { ...library, ...session }, libraryJson: JSON.stringify(library) };
}

export async function saveDevice(env, userId, device, session) {
  await env.DB
    .prepare(
      `INSERT INTO device_state (user_id, device_id, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, device_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    )
    .bind(userId, device, JSON.stringify(session), now())
    .run();
}

export async function saveLibrary(env, userId, library) {
  await env.DB
    .prepare(
      `INSERT INTO player_state (user_id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    )
    .bind(userId, JSON.stringify(library), now())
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
