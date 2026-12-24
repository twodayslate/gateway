-- Read-only rollout inspection for compact JSON error responses. Adjust this
-- field list to the server's configured rejection rules before running it.
-- Restrict to complete one-chunk bodies; do not parse a partial response.
-- Retain timestamps and body hex to fence deletion to the reviewed snapshot.
SELECT snapshot.cache_key, snapshot.fetched_at, snapshot.expires_at,
       CAST(chunk.body AS TEXT) AS response_body,
       hex(chunk.body) AS response_body_hex
FROM gateway_cache AS snapshot
JOIN gateway_cache_chunks AS chunk ON chunk.cache_key = snapshot.cache_key
WHERE snapshot.fill_expires_at <= unixepoch()
  AND chunk.part = 0
  AND snapshot.body_size = length(chunk.body)
  AND EXISTS (
    SELECT 1
    FROM json_each(CASE WHEN json_valid(CAST(chunk.body AS TEXT)) THEN CAST(chunk.body AS TEXT) ELSE '{}' END) AS field
    WHERE field.key IN ('ErrorMessage', 'error', 'Error')
      AND field.type NOT IN ('null', 'false')
  );
