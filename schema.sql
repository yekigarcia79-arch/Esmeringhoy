CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT    NOT NULL,
  username_lc TEXT    NOT NULL UNIQUE,
  pass        TEXT    NOT NULL,
  email_lc    TEXT,
  spotify_id  TEXT,
  created_at  INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
  ON users (email_lc) WHERE email_lc IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_spotify
  ON users (spotify_id) WHERE spotify_id IS NOT NULL;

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

CREATE TABLE IF NOT EXISTS spotify_accounts (
  user_id        INTEGER PRIMARY KEY,
  spotify_id     TEXT    NOT NULL,
  secret         TEXT    NOT NULL DEFAULT '',
  scope          TEXT    NOT NULL DEFAULT '',
  access_token   TEXT    NOT NULL DEFAULT '',
  access_expires INTEGER NOT NULL DEFAULT 0,
  linked_at      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS spotify_playlists (
  user_id     INTEGER NOT NULL,
  playlist_id TEXT    NOT NULL,
  name        TEXT    NOT NULL DEFAULT '',
  image       TEXT    NOT NULL DEFAULT '',
  owner       TEXT    NOT NULL DEFAULT '',
  track_count INTEGER NOT NULL DEFAULT 0,
  track_ids   TEXT    NOT NULL DEFAULT '[]',
  snapshot_id TEXT    NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, playlist_id)
);

CREATE TABLE IF NOT EXISTS sp_tracks (
  id           TEXT    PRIMARY KEY,
  title        TEXT    NOT NULL DEFAULT '',
  artist       TEXT    NOT NULL DEFAULT '',
  album        TEXT    NOT NULL DEFAULT '',
  thumb        TEXT    NOT NULL DEFAULT '',
  duration_sec INTEGER NOT NULL DEFAULT 0,
  video_id     TEXT,
  score        REAL    NOT NULL DEFAULT 0,
  tried        INTEGER NOT NULL DEFAULT 0,
  at           INTEGER NOT NULL DEFAULT 0
);
