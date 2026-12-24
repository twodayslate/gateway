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

Only HTTP 2xx responses are stored. Streaming event responses are unsupported. Request bodies are limited to 1 MiB and response bodies to 8 MiB. Binary responses are supported; bodies use transactional 512 KiB D1 chunks. Applications remain responsible for interpreting successful response bodies, including provider-specific error envelopes returned with HTTP 200.

## Required-cache clients and release order

Clients that must not dispatch a live request through an older gateway can check `GET /_gateway/cache` first. It returns HTTP 204 with `x-gateway-cache-version: 1` and does no upstream work. The normal proxy request still determines caching solely through `x-gateway-cache-ttl`.

Apply the migration and deploy the Worker before releasing a client that requires caching:

```sh
npx wrangler d1 migrations apply DB --remote --env production
npx wrangler deploy --env production
```

Caching uses the existing D1 binding and service credentials. Scheduled maintenance removes expired snapshots and their chunks when no active fill owns them; analytics retention does not control cache freshness. Validation: `npm run typecheck`, `npm test -- --runInBand`, and `npm run test:worker`. Worker tests use fixture services and isolated D1 databases without live provider calls.
