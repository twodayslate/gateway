# NetUtils free lookup cache

NetUtils can request free hosted snapshots for exactly these HTTPS URLs:

- `https://zac.gorak.us/`
- `https://zac.gorak.us/ios`
- `https://google.com/`
- `https://apple.com/`
- `https://amazon.com/`

An omitted root slash and the default HTTPS port normalize to the same URL. Other paths, query strings, fragments, subdomains, credentials, and ports are outside the free cache. The `/ios` page has its own snapshot, including its own screenshot and Web Risk result.

## Protocol

1. Check `GET /_gateway/netutils-cache/v1`. The response must be HTTP 204 with `x-netutils-cache-protocol: 1`. This prevents an app from attempting free requests through an older live-only gateway.
2. Send an authenticated gateway request to `/_gateway/netutils-cache/v1/lookup?tool=<tool ID>&target=<URL>`, retaining the tool's normal gateway service headers. Existing App Attest/developer-key verification and service authorization apply. Only the `netutils` and `netutils-development` apps may use the cache, with hosted credentials. Personal API keys are rejected.
3. Accept a snapshot only with HTTP 200, `x-netutils-cache: hit`, a matching `x-netutils-cache-target`, and a future Unix-seconds `x-netutils-cache-expires`. `x-netutils-cache-fetched` records the snapshot's age. Responses use `Cache-Control: no-store`; the app must consult the server rather than extending the seven-day TTL with device caches.

The cache supports all 23 NetUtils hosted tools. Tool IDs match the app's service IDs: `1`, `26`, `20`, `29`, `21`, `8`, `webRisk`, and the 16 `whoisxml-*` IDs. Provider arguments are generated on the server from the allowlisted target and tool. IP-based tools resolve their address on the server only during a refill. Caller bodies, provider query arguments, and DNS results cannot create extra cache variants.

## Refresh and failure behavior

D1 holds one shared snapshot per target/tool across installations and Worker regions. A single atomic claim allows at most one provider attempt per seven-day window. A miss or expired snapshot performs that bounded refill, commits the complete result, and then returns the stored snapshot. Concurrent requests may receive HTTP 503 while the first fill is running; retrying will read the completed snapshot.

An interrupted or failed fill also consumes the seven-day attempt budget. HTTP errors, provider error envelopes, malformed data, and oversized responses never become cache hits. There is no live proxy fallback or stale response after expiry. This deliberately favors a bounded provider bill over automatic repeated paid retries. Administrative repair can reset `next_attempt_at` for a specific key after investigating the failure; doing so authorizes another provider attempt.

Bodies up to 8 MiB are stored in 512 KiB chunks to accommodate screenshots without exceeding D1's per-row limit. Metadata and body chunks are committed and read transactionally. Upstream cookies and arbitrary headers are never shared.

## Release order

Apply the D1 migration and deploy this Worker before releasing the app:

```sh
npx wrangler d1 migrations apply DB --remote --env production
npx wrangler deploy --env production
```

The cache uses the existing D1 binding and provider credentials; no new cloud binding is needed. No paid requests are made by the capability check. Cache tables must remain outside analytics retention cleanup. Rollback to an older Worker causes new app free lookups to fail at the capability check, without dispatching a provider lookup.

Validation: `npm run typecheck`, `npm test -- --runInBand`, and `npm run test:worker`. The Worker suite uses provider fixtures and isolated D1 databases; it does not spend live provider credits.
