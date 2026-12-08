-- SPDX-License-Identifier: CC0-1.0
-- D1 schema of the ratings service (ADR-0026 §4). Apply with:
--   npx wrangler d1 execute uvertura-ratings --remote --file=ratings-worker/schema.sql

-- One rating per (install, appid, ref); a re-rating overwrites. install_hash = HMAC(server key, installId);
-- ip_hash = HMAC(server key, IPv4 /32 or IPv6 /64), cleared after 7 days. counted = 0: stored, never counted.
-- The bot maps appid to the entry's gameKey through the index (ADR-0033).
CREATE TABLE IF NOT EXISTS ratings (
  appid INTEGER NOT NULL,
  ref TEXT NOT NULL,
  install_hash TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  start_ms INTEGER,
  end_ms INTEGER,
  rated_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  ip_hash TEXT,
  counted INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (appid, ref, install_hash)
);
CREATE INDEX IF NOT EXISTS ratings_ip ON ratings(appid, ref, ip_hash);

-- Install IDs as first seen; counted = 0 when the IP had already brought 3 new IDs that day.
CREATE TABLE IF NOT EXISTS installs (
  install_hash TEXT PRIMARY KEY,
  counted INTEGER NOT NULL,
  first_seen TEXT NOT NULL
);

-- Requests per IP hash: token bucket of 30 per hour.
CREATE TABLE IF NOT EXISTS ip_bucket (
  ip_hash TEXT PRIMARY KEY,
  tokens REAL NOT NULL,
  updated_ms INTEGER NOT NULL
);

-- Daily counters: "ip:<hash>" ratings, "new:<hash>" new install IDs, "install:<hash>" ratings (UTC days).
CREATE TABLE IF NOT EXISTS daily (
  key TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (key, day)
);
