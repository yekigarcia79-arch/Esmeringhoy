CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT    NOT NULL,
  username_lc TEXT    NOT NULL UNIQUE,
  pass        TEXT    NOT NULL,
  email_lc    TEXT,
  created_at  INTEGER NOT NULL,
  -- 'active' is the default so accounts that predate activation stay usable.
  status      TEXT    NOT NULL DEFAULT 'active',
  -- Canonical form of the address: lowercased, with Gmail dots removed.
  email_norm  TEXT,
  activated_at INTEGER NOT NULL DEFAULT 0,
  -- When the account holder ticked the terms box; 0 means never asked.
  terms_accepted_at INTEGER NOT NULL DEFAULT 0,
  -- The profile: a display name the listener chooses (the username stays
  -- the login handle) and the picture as a data URL, with the upload time
  -- as its version so clients can cache the image hard.
  display_name TEXT,
  avatar       TEXT,
  avatar_at    INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
  ON users (email_lc) WHERE email_lc IS NOT NULL;

-- One address, one account — including john.smith@ vs johnsmith@gmail.com.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_norm
  ON users (email_norm) WHERE email_norm IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  kind       TEXT    NOT NULL,
  token_hash TEXT    NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_tokens_user   ON email_tokens (user_id, kind);
CREATE INDEX IF NOT EXISTS idx_tokens_expiry ON email_tokens (expires_at);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user   ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS player_state (
  user_id    INTEGER PRIMARY KEY,
  data       TEXT    NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- Playback and navigation are per device. player_state holds the account's
-- library (playlists, taste, artists); this holds one row per login.
CREATE TABLE IF NOT EXISTS device_state (
  user_id    INTEGER NOT NULL,
  device_id  TEXT    NOT NULL,
  data       TEXT    NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS auth_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT    NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attempts_ip ON auth_attempts (ip, at);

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

CREATE TABLE IF NOT EXISTS cache (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0
);
