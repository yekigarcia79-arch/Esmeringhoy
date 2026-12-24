import { canonicalEmail } from './emailcanon.js';
import { avatarUrl } from './profile.js';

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
  // Single-use tokens for account activation and password reset. Only the
  // SHA-256 of the token is stored: a dump of this table cannot be replayed
  // against the site. `used_at` is set the first time a token is redeemed, so
  // a second attempt loses the race instead of working twice.
  `CREATE TABLE IF NOT EXISTS email_tokens (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id    INTEGER NOT NULL,
     kind       TEXT    NOT NULL,
     token_hash TEXT    NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     used_at    INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_tokens_user ON email_tokens (user_id, kind)`,
  `CREATE INDEX IF NOT EXISTS idx_tokens_expiry ON email_tokens (expires_at)`,
];

let schemaPromise = null;

// Everything here has to be safe to run against a live database that already
// holds accounts. `ALTER TABLE ... ADD COLUMN ... DEFAULT 'active'` backfills
// every existing row as active, which is exactly what we want: people who
// signed up before activation existed must not be locked out.
const MIGRATIONS = [
  `ALTER TABLE users ADD COLUMN email_lc TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email_lc) WHERE email_lc IS NOT NULL`,
  `ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE users ADD COLUMN email_norm TEXT`,
  `ALTER TABLE users ADD COLUMN activated_at INTEGER NOT NULL DEFAULT 0`,
  // When the account holder ticked the terms box. 0 means "never asked" —
  // every account that predates the checkbox, and any created through a client
  // that does not send it.
  `ALTER TABLE users ADD COLUMN terms_accepted_at INTEGER NOT NULL DEFAULT 0`,
  // The profile: a display name the listener chooses (the username stays
  // the login handle) and the picture as a data URL, with the upload time
  // as its version so clients can cache the image hard.
  `ALTER TABLE users ADD COLUMN display_name TEXT`,
  `ALTER TABLE users ADD COLUMN avatar TEXT`,
  `ALTER TABLE users ADD COLUMN avatar_at INTEGER NOT NULL DEFAULT 0`,
];

// The unique index on email_norm is what actually stops john.smith@ and
// johnsmith@gmail.com becoming two accounts. It can fail to build on a legacy
// database that already holds such a pair — in that case we fall back to a
// plain index and let the application-level check do the work, rather than
// leaving the whole migration half-applied.
const UNIQUE_NORM_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_norm ON users (email_norm) WHERE email_norm IS NOT NULL`;
const PLAIN_NORM_INDEX = `CREATE INDEX IF NOT EXISTS idx_users_email_norm_plain ON users (email_norm) WHERE email_norm IS NOT NULL`;

// Accounts that predate `email_norm` have NULL there, which would let a legacy
// Gmail user register a dot-variant of their own address. Backfill once, then
// leave a marker so cold starts do not re-scan the table.
const BACKFILL_FLAG = 'schema:email_norm_backfill';

async function backfillEmailNorm(env) {
  const done = await env.DB.prepare('SELECT value FROM cache WHERE key = ?').bind(BACKFILL_FLAG).first();
  if (done) return;

  const { results } = await env.DB
    .prepare('SELECT id, email_lc FROM users WHERE email_norm IS NULL AND email_lc IS NOT NULL')
    .all();

  for (const row of results || []) {
    try {
      await env.DB
        .prepare('UPDATE users SET email_norm = ? WHERE id = ?')
        .bind(canonicalEmail(row.email_lc), Number(row.id))
        .run();
    } catch {
      // A duplicate already exists for this address. Leave it NULL rather than
      // deleting somebody's account; the application check still catches new
      // registrations that match it.
    }
  }

  await env.DB
    .prepare('INSERT OR REPLACE INTO cache (key, value, expires_at) VALUES (?, ?, 0)')
    .bind(BACKFILL_FLAG, '1')
    .run();
}

export function ensureSchema(env) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
      for (const sql of MIGRATIONS) {
        try {
          await env.DB.prepare(sql).run();
        } catch {
          // Column already exists. Expected on every boot after the first.
        }
      }
      // Fill email_norm before the unique index is attempted, so legacy rows
      // are covered by the same constraint as new ones.
      try {
        await backfillEmailNorm(env);
      } catch (e) {
        console.warn('[schema] email_norm backfill skipped:', e?.message || e);
      }

      try {
        await env.DB.prepare(UNIQUE_NORM_INDEX).run();
      } catch {
        // Pre-existing duplicate normalised addresses. Keep enforcing in code.
        console.warn('[schema] unique email_norm index not built; falling back to plain index');
        try {
          await env.DB.prepare(PLAIN_NORM_INDEX).run();
        } catch {}
      }
    })().catch((e) => {
      schemaPromise = null;
      throw e;
    });
  }
  return schemaPromise;
}

export const now = () => Math.floor(Date.now() / 1000);

export async function createUser(env, username, usernameLc, pass, emailLc = null, opts = {}) {
  const status = opts.status === 'pending' ? 'pending' : 'active';
  const emailNorm = opts.emailNorm || null;
  const termsAt = opts.termsAccepted ? now() : 0;
  const row = await env.DB
    .prepare(
      `INSERT INTO users (username, username_lc, pass, email_lc, email_norm, status, activated_at, terms_accepted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(username, usernameLc, pass, emailLc, emailNorm, status, status === 'active' ? now() : 0, termsAt, now())
    .first();
  return row ? Number(row.id) : 0;
}

export async function findUserByEmail(env, emailLc) {
  if (!emailLc) return null;
  return env.DB.prepare('SELECT * FROM users WHERE email_lc = ?').bind(emailLc).first();
}

// The canonical lookup. `email_norm` folds the Gmail dot/plus variants
// together, so one address can only ever own one account.
export async function findUserByEmailNorm(env, emailNorm) {
  if (!emailNorm) return null;
  const row = await env.DB.prepare('SELECT * FROM users WHERE email_norm = ?').bind(emailNorm).first();
  if (row) return row;
  // Accounts created before the normalised column existed still have to be
  // findable, otherwise an old Gmail user could register a second account.
  return env.DB
    .prepare('SELECT * FROM users WHERE email_norm IS NULL AND email_lc = ?')
    .bind(emailNorm)
    .first();
}

export async function findUserById(env, id) {
  return env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
}

export async function activateUser(env, userId) {
  await env.DB
    .prepare("UPDATE users SET status = 'active', activated_at = ? WHERE id = ?")
    .bind(now(), userId)
    .run();
}

export async function setUserEmailNorm(env, userId, emailNorm) {
  await env.DB.prepare('UPDATE users SET email_norm = ? WHERE id = ?').bind(emailNorm, userId).run();
}

// Used after a password reset: a stolen session must not outlive the password
// it was minted under.
export async function deleteSessionsForUser(env, userId) {
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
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

// The account as every client sees it. `avatar` is a URL rather than the
// image itself: /auth/me is polled, and a base64 picture would ride along
// on every poll. The ?v= is the upload time, so a changed picture is a new
// URL and the old one can be cached hard.
export function publicUser(row) {
  const username = String(row?.username || '');
  const avatarAt = Number(row?.avatar_at || 0);
  return {
    id: Number(row?.id ?? row?.user_id ?? 0),
    username,
    email: row?.email_lc || null,
    displayName: row?.display_name || null,
    avatar: avatarAt > 0 ? avatarUrl(username, avatarAt) : null,
  };
}

export async function setUserProfile(env, userId, displayName) {
  await env.DB.prepare('UPDATE users SET display_name = ? WHERE id = ?').bind(displayName, userId).run();
}

export async function setUserAvatar(env, userId, dataUrl, at) {
  await env.DB
    .prepare('UPDATE users SET avatar = ?, avatar_at = ? WHERE id = ?')
    .bind(dataUrl, at, userId)
    .run();
}

export async function clearUserAvatar(env, userId) {
  await env.DB.prepare('UPDATE users SET avatar = NULL, avatar_at = 0 WHERE id = ?').bind(userId).run();
}

export async function findUserAvatar(env, usernameLc) {
  return env.DB.prepare('SELECT avatar FROM users WHERE username_lc = ?').bind(usernameLc).first();
}

export async function findSession(env, tokenHash) {
  return env.DB
    .prepare(
      `SELECT s.token_hash, s.expires_at, u.id AS user_id, u.username, u.email_lc, u.status,
              u.display_name, u.avatar_at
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
  // Tokens are deleted a day after they die, so a "this link expired" message
  // can still be told apart from "this link never existed".
  await env.DB
    .prepare('DELETE FROM email_tokens WHERE expires_at < ?')
    .bind(now() - 86400)
    .run()
    .catch(() => {});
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
