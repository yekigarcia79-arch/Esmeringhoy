// D1 access. The database is bound directly to the Function, so the deployed
// app never holds an API token — there is no credential to leak.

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
  // Failed-login log. D1-backed because Workers isolates do not share memory,
  // so an in-process counter would only throttle one instance.
  `CREATE TABLE IF NOT EXISTS auth_attempts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ip TEXT NOT NULL,
     at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_attempts_ip ON auth_attempts (ip, at)`,
  // Developer API keys. Plaintext exists once (the create response); at rest
  // only the SHA-256 hash, exactly like sessions.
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
  // Shared, cross-isolate cache. The Cache API is per-colo and is not reliably
  // shared between requests, so anything that must survive a request boundary
  // lives here instead.
  `CREATE TABLE IF NOT EXISTS cache (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     expires_at INTEGER NOT NULL DEFAULT 0
   )`,
];

// Once per isolate. CREATE ... IF NOT EXISTS on an existing table is a no-op
// read, so the cost of the guard being wrong is negligible.
let schemaPromise = null;

// Applied after SCHEMA, in order, tolerating "already applied". CREATE TABLE IF
// NOT EXISTS cannot add a column to a table that predates it, so existing
// databases need the ALTER; a fresh one already has the column and the ALTER
// simply fails, which is fine.
const MIGRATIONS = [
  `ALTER TABLE users ADD COLUMN email_lc TEXT`,
  // Partial: many accounts have no email, and SQLite allows repeated NULLs in a
  // unique index, but being explicit documents the intent.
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
          // already applied
        }
      }
    })().catch((e) => {
      schemaPromise = null; // let the next request retry
      throw e;
    });
  }
  return schemaPromise;
}

export const now = () => Math.floor(Date.now() / 1000);

// ---- users -----------------------------------------------------------------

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

// ---- sessions --------------------------------------------------------------

// One row, one read: the session and its owner in a single join.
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

// ---- player state ----------------------------------------------------------

export async function loadState(env, userId) {
  const row = await env.DB.prepare('SELECT data FROM player_state WHERE user_id = ?').bind(userId).first();
  if (!row?.data) return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null; // a hand-edited row must not break the login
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

// ---- shared cache ----------------------------------------------------------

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
