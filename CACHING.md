# Request caching

Add `x-gateway-cache-ttl` to a normal proxy request to opt into server-side response caching. The value is the cache lifetime in seconds; `604800` requests seven days. Supported values are integers from 1 through 2592000 (30 days). Omitting the header keeps the ordinary live proxy behavior. Invalid values and unsupported methods fail before upstream dispatch.

When no fresh entry exists, the first request runs the upstream lookup, saves the successful result, and returns that result to its caller. Later callers read the saved response until its TTL expires, when a new lookup refreshes it. A cache hit never needs another upstream lookup.

For example, retain the usual gateway authentication and service headers, URL, and request body, and add:

```http
GET /v1/lookup?domain=example.com HTTP/1.1
x-gateway-service-host: api.example.com
x-gateway-service-auth-type: QUERY
x-gateway-service-auth-key: apiKey
x-gateway-cache-ttl: 604800
```

Caching supports GET, HEAD, and POST. Opt into POST caching only for operations whose responses may safely be reused. Normal gateway app verification and service authorization still run on every request, including cache hits. The gateway does not have application allowlists, pricing rules, provider-specific request builders, or provider-specific response parsers.

## Cache identity and freshness

The cache identity includes the app and service scope, upstream URL, method, body, forwarded application headers, effective upstream credentials, redirect policy, and requested TTL. Credentials contribute to a SHA-256 fingerprint and are not stored as plaintext cache keys. Different personal keys, cookies, app scopes, bodies, query parameters, or TTLs have separate entries.

Hop-by-hop headers and edge ingress metadata such as client IP and request tracing IDs are removed from both the cached upstream request and its fingerprint. Application headers, including User-Agent, Accept, Accept-Language, Authorization, and Cookie, remain part of the identity. Clients seeking shared snapshots should send stable application headers and deterministic request parameters. Requests with a different meaning must have different application inputs.

D1 stores one shared snapshot per request identity across installations and Worker regions. A short atomic lease permits one active upstream lookup for that identity. A cache miss or expired snapshot starts a lookup; the caller receives only the committed snapshot. Freshness is checked again after the database read and response reconstruction, so a snapshot that expires during that work triggers a refresh. Concurrent requests may receive HTTP 503 while the first fill is running and can retry to read the completed snapshot.

Each returned snapshot has these headers:

| Header | Value |
| --- | --- |
| `x-gateway-cache-status` | `HIT`, including the first request after a committed refill |
| `x-gateway-cache-key` | Opaque request fingerprint |
| `x-gateway-cache-fetched-at` | Unix timestamp in seconds |
| `x-gateway-cache-expires-at` | Unix timestamp in seconds; fetched time plus requested TTL |

Responses use `Cache-Control: no-store` so downstream caches do not extend the gateway TTL. The original successful status, body, and application response headers are preserved. Cookies, hop-by-hop headers, and upstream-supplied gateway metadata are not replayed.

## Failures and limits

The requested TTL applies only to successfully saved responses. Upstream HTTP errors, failed body reads, and failed cache writes are not stored as cached responses. A completed or failed fill releases its lease immediately, so the next request can retry without an administrator reset. Storage outages fail without falling through to an additional live request. Expired snapshots are not served.

The in-progress lease lasts 120 seconds, independently of the requested TTL, with a 90-second upstream timeout. A fill's entire lookup, body read, cache commit, and lease release are registered with `waitUntil`. Cloudflare allows this background work up to 30 seconds after its caller disconnects; a longer fill can still be interrupted. If the invocation is interrupted or storage prevents lease release, a later request can recover once this short lease expires. Each owner has a unique token; a late completion cannot overwrite a replacement fill or release its lease. Successful fills expire exactly the requested number of seconds after completion.

Only HTTP 2xx responses are stored. Streaming event responses are unsupported. Request bodies are limited to 1 MiB and response bodies to 8 MiB. Binary responses are supported; bodies use transactional 512 KiB D1 chunks.

### Server-owned response validation

A service in `GATEWAY_SERVICES` may declare a generic `cacheValidation` policy:

```json
{
  "host": "api.example.com",
  "authMode": "enforce",
  "cacheValidation": {
    "format": "json",
    "rejectJsonFields": ["ErrorMessage", "error", "Error"]
  }
}
```

For **new upstream responses only**, `format: "json"` requires valid UTF-8 JSON. A listed top-level field with a value other than `null` or `false` makes the response uncacheable, even with HTTP 200. Empty objects and arrays remain valid successes. Rejected responses return `cache_unavailable` without a cache receipt, save no new snapshot, and release their fill lease immediately. A failed refresh leaves the old snapshot expired. Live requests without a TTL are unchanged. HEAD and HTTP 204/205 have no response body to validate.

For non-JSON responses, `format: "base64"` requires base64 text or a base64 data URL; `decodedPrefix` can require base64-encoded magic bytes at the start of the decoded data. JSON error fields are checked before this format check. For example, `decodedPrefix: "iVBORw0KGgo="` requires a PNG signature. The production screenshot service uses this policy; the JSON services declare their error fields in configuration. Unconfigured services retain the HTTP-status-only policy. Clients still interpret successful payloads for their application.

Policies are server configuration, never request headers. They are not included in the cache key. Fresh snapshots return unchanged without revalidation, even if a policy changes. Caller-supplied gateway validation headers are ignored and removed before request fingerprinting and forwarding. Invalid server policy configuration fails before upstream dispatch. The gateway contains no provider-specific response parsing code.

### Previously cached errors

This change preserves existing keys and fresh snapshots; it does not automatically flush or revalidate them. On a fresh installation, migration `0004_gateway_cache.sql` starts with an empty cache. If an earlier cache version was already deployed, deploy validation first, then inspect existing compact JSON errors using the configured rejection fields:

```sh
npx wrangler d1 execute DB --remote --env production --file scripts/inspect-cache-errors.sql
```

This is a read-only query for complete single-chunk responses. Review its returned keys and bodies before deleting individual error entries. Larger responses require reconstructing all chunks for separate inspection; never classify a partial body as a complete error. For each reviewed error, replace the key, integer timestamps, and body-hex placeholders below with values from the same inspected row. The atomic deletion requires an inactive fill and matches both timestamps and the complete response bytes (foreign-key cascade removes its chunks):

```sql
DELETE FROM gateway_cache
WHERE cache_key = 'REVIEWED_ERROR_KEY'
  AND fetched_at = REVIEWED_FETCHED_AT
  AND expires_at = REVIEWED_EXPIRES_AT
  AND fill_expires_at <= unixepoch()
  AND EXISTS (
    SELECT 1
    FROM gateway_cache_chunks AS chunk
    WHERE chunk.cache_key = gateway_cache.cache_key
      AND chunk.part = 0
      AND length(chunk.body) = gateway_cache.body_size
      AND chunk.body = X'REVIEWED_RESPONSE_BODY_HEX'
  );
```

Matching the body also protects refreshes completed within the same timestamp second. If a request replaces the inspected response or starts a fill before deletion, nothing is deleted; inspect again rather than removing these guards.

Do not clear valid snapshots or change request identities to force a refill. No cleanup or remote deployment is performed by the test suite.

## Required-cache clients and release order

Clients that must not dispatch a live request through an older gateway can check `GET /_gateway/cache` first. It returns HTTP 204 with `x-gateway-cache-version: 2` and does no upstream work. Version 2 supports server-owned response validation; clients requiring it must reject version 1 before lookup dispatch. The normal proxy request still determines caching solely through `x-gateway-cache-ttl`.

Apply the migration and deploy the Worker before releasing a client that requires caching:

```sh
npx wrangler d1 migrations apply DB --remote --env production
npx wrangler deploy --env production
```

Caching uses the existing D1 binding and service credentials. Scheduled maintenance removes expired snapshots and their chunks when no active fill owns them; analytics retention does not control cache freshness. Validation: `npm run typecheck`, `npm test -- --runInBand`, and `npm run test:worker`. Worker tests use fixture services and isolated D1 databases without live provider calls.
