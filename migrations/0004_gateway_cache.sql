CREATE TABLE gateway_cache (
  cache_key TEXT PRIMARY KEY,
  fill_token TEXT,
  fill_expires_at INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER,
  expires_at INTEGER,
  status INTEGER,
  response_headers TEXT,
  body_size INTEGER
);

CREATE TABLE gateway_cache_chunks (
  cache_key TEXT NOT NULL REFERENCES gateway_cache(cache_key) ON DELETE CASCADE,
  part INTEGER NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (cache_key, part)
);
