CREATE TABLE netutils_free_cache (
  cache_key TEXT PRIMARY KEY,
  next_attempt_at INTEGER NOT NULL,
  fetched_at INTEGER,
  expires_at INTEGER,
  content_type TEXT,
  body_size INTEGER
);

CREATE TABLE netutils_free_cache_chunks (
  cache_key TEXT NOT NULL REFERENCES netutils_free_cache(cache_key) ON DELETE CASCADE,
  part INTEGER NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (cache_key, part)
);
