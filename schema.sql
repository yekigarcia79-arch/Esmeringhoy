-- Esmeringhoy schema for Cloudflare D1.
--
-- The Function creates this automatically on first request (every statement is
-- idempotent), so this file exists to create the database by hand and to
-- document what the app owns.
--
--   npx wrangler d1 execute esmeringhoy --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT    NOT NULL,
  username_lc TEXT    NOT NULL UNIQUE,   -- lowercased: usernames are case-insensitive
  pass        TEXT    NOT NULL,          -- pbkdf2$sha256$<iterations>$<salt>$<hash>
  email_lc    TEXT,                      -- lowercased address for code sign-in; NULL until attached
  created_at  INTEGER NOT NULL
);

-- One address per account. Partial because most accounts have no email yet, and
-- a plain UNIQUE index would allow that anyway — being explicit documents it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
  ON users (email_lc) WHERE email_lc IS NOT NULL;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT    PRIMARY KEY,        -- sha256 of the cookie value, never the value
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user   ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions (expires_at);

-- One row per account holding the whole player document: playlists, queue,
-- history, mix, taste, lyric offsets. A blob rather than normalised playlist
-- rows because the state is a document we never query inside, and this way one
-- save is one write instead of a diff across N rows.
CREATE TABLE IF NOT EXISTS player_state (
  user_id    INTEGER PRIMARY KEY,
  data       TEXT    NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- Failed-login log. In the database rather than in memory because Workers
-- isolates are not shared, so an in-process counter would only throttle one
-- instance.
CREATE TABLE IF NOT EXISTS auth_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT    NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attempts_ip ON auth_attempts (ip, at);

-- Developer API keys (see portal/). The key itself is `esm_` + 43 base64url
-- characters and exists in plaintext ONCE, in the create response; at rest it
-- is only this SHA-256 hash — the same pattern as sessions. `prefix` is the
-- first 12 characters, so the portal can label a key without the secret.
CREATE TABLE IF NOT EXISTS api_keys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  name         TEXT    NOT NULL,
  key_hash     TEXT    NOT NULL UNIQUE,
  prefix       TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  revoked_at   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys (user_id);

-- Shared cache: the catalogue row and per-artist artwork. The Cache API is
-- per-colo and not reliably shared between requests, so anything that must
-- survive a request boundary lives here.
CREATE TABLE IF NOT EXISTS cache (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0
);
