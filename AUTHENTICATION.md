# Gateway authentication

The gateway uses the private [shared App Attest Worker](https://github.com/twodayslate/app-attest)
through a Cloudflare service binding. That Worker owns Apple app identities,
developer keys, enrollment, one-time challenges, and assertion counters. Gateway
owns upstream service permissions and the observation/enforcement rollout.
APNW can bind to the same Worker with its own audience and request format.
Pass the same `AppAttestIdentity` to the Swift gateway and APNW clients to reuse
one enrollment and serialize their signed requests. See
[shared Swift identity](https://github.com/twodayslate/app-services-swift/blob/main/docs/app-attest.md).

Existing clients continue to work by default. Missing or invalid credentials are
recorded in analytics and allowed in `observe` mode, subject to the hosted-key
route restrictions below. Enable enforcement per
service as apps migrate, or globally after all apps have migrated.

## Shared service

Deploy `twodayslate/app-attest` first, following its README. It needs its own D1
database and migration. Keep it private: no public routes, workers.dev endpoint,
or preview URLs. Register apps in its `APP_ATTEST_APPS` configuration:

```json
{
  "app-one": {
    "appleAppIds": ["TEAM123456.com.example.one"],
    "audiences": ["gateway", "apnw"]
  },
  "app-two": {
    "appleAppIds": ["TEAM123456.com.example.two"],
    "audiences": ["gateway"]
  }
}
```

Use the Apple App ID prefix plus bundle identifier. Register each platform
identity for a logical app. Development attestations are disabled by default;
use `allowDevelopmentEnvironment: true` only for appropriate development apps.

For simulator/developer access, set `APP_ATTEST_DEVELOPER_KEYS` **on the shared
Worker** as a secret containing app-scoped key arrays:

```json
{"app-one":["<random developer credential with at least 32 characters>"]}
```

Multiple keys allow rotation. Keys grant access only to the registered app and
its allowed audiences; gateway service permissions still apply. Inject keys
into development runs and keep them out of release binaries. Developer keys do
not prove hardware authenticity.

## Gateway configuration

`wrangler.toml` includes both local and production service bindings:

```toml
[[services]]
binding = "APP_ATTEST"
service = "app-attest-development"

[vars]
APP_ATTEST_AUDIENCE = "gateway"

[[env.production.services]]
binding = "APP_ATTEST"
service = "app-attest"

[env.production.vars]
APP_ATTEST_AUDIENCE = "gateway"
```

Merge these with existing tables rather than duplicating `[vars]`. Named
environments do not inherit service bindings. The audience is trusted server
configuration; incoming audience fields are ignored. No public shared-service
URL or shared inter-service password is needed.

Set `GATEWAY_SERVICES` to a JSON object describing actual upstream routes:

```json
{
  "openai": {"host":"api.openai.com","pathPrefix":"/v1","authMode":"enforce"},
  "weather": {"host":"weather.example.com","authMode":"observe"}
}
```

Set `GATEWAY_APPS` to a JSON object describing each app's allowed services:

```json
{
  "app-one": {"services":["openai","weather"]},
  "app-two": {"services":["weather"]}
}
```

Use matching logical app IDs in both Workers. Apple identities and developer
secrets belong only to the shared Worker. Gateway does not keep authentication
keys or challenges in its database. Migration `0003_gateway_auth.sql` adds only
the authentication analytics columns to the gateway database.

`GATEWAY_AUTH_MODE` defaults to `observe`. A service's `authMode: "enforce"`
requires a valid App Attest assertion or developer key for that route. Global
`enforce` requires authentication everywhere and cannot be weakened by a
service override. Any matching enforced rule takes precedence; the most
specific matching route determines the app's required service permission.

Service selection uses the actual `x-gateway-service-host` and request path,
with segment boundaries. `x-gateway-service-id` is signed metadata, not an
access-control decision. Unknown routes cannot authenticate in enforce mode.
Redirects are returned without following them whenever any enforcement is
configured, so authorization does not silently move to another destination.

Malformed gateway configuration returns 503. Shared-service errors are recorded
as `verification_unavailable`; observation traffic that does not need an alias
continues, while enforced
traffic returns 503. Missing or invalid authentication on enforced routes
returns 401. Verified build-policy denials return 403 `build_not_allowed`, while
the key remains registered. Attestation submissions are always verified,
including in observation mode. Enrollment endpoints return 503 when the binding
is unavailable.

### Shared upstream keys

`GATEWAY_KEY_ALIASES` maps host-derived environment binding names to an existing encrypted secret binding. For example:

```json
{"REVERSE_DNS_WHOISXMLAPI_COM_API_KEY":"WWW_WHOISXMLAPI_COM_API_KEY"}
```

The precedence is a caller-supplied service token, the host-specific secret, then the explicitly configured alias. Alias targets must be existing nonempty string bindings; aliases do not chain. A malformed alias configuration returns HTTP 503 for hosted-key requests.

Credential lookup and upstream forwarding use the same canonical host established by authentication. Credentials associated with registered hosts require a matching registered service route. An alias, including a host-specific secret that overrides it, additionally requires a verified app identity with permission for that service, even in observation mode. Requests that fail this credential policy return HTTP 401 with `code: service_not_authorized` before a hosted credential is read. Caller-supplied keys and direct keys for unrelated observation-mode services retain their existing behavior.

The production configuration registers 16 additional WhoisXML Host tools for both `netutils` and `netutils-development` and maps their key bindings to the existing `WWW_WHOISXMLAPI_COM_API_KEY` secret. Per-host secrets can override that shared key when needed. WHOIS History and DNS History are excluded; NetUtils keeps saved lookup history locally with Time Machine.

## Client protocol

Use `GatewayClient` from [AppServices](https://github.com/twodayslate/app-services-swift).
Existing `URLRequest(gateway:url:...)` callers remain valid during observation.
The client API is unchanged by the shared Worker architecture.

1. POST `/_gateway/auth/challenge` with `{appId,keyId,purpose:"attestation"}`.
2. Pass SHA-256 of the returned challenge's UTF-8 bytes to Apple's `attestKey`.
3. POST `/_gateway/auth/attest` with `{appId,keyId,challenge,attestation}`;
   the attestation is base64. Success is HTTP 204.
4. Obtain an `assertion` challenge for each proxied request. Generate an
   assertion over the canonical payload below, then attach `x-gateway-app-id`,
   `x-gateway-app-attest-key-id`, `x-gateway-app-attest-challenge`, and
   `x-gateway-app-attest-assertion` headers.

Challenges return `{challenge,registered,keyStatus,expiresIn:300}`. The
`keyStatus` distinguishes unknown, registered, and revoked keys. Enrollment
challenges also include an opaque `buildPolicyId`.

A verified attestation for a build excluded by policy still registers the key
and returns HTTP 403 `build_not_allowed` with `registered: true` and the rejecting
`buildPolicyId`. Retain the key and obtain a fresh assertion challenge. Each
signed request enforces the current build policy; denied requests on enforced
routes return HTTP 403 with code `build_not_allowed` and advance the verified
assertion's counter. An allowed build can reuse the enrollment. Older Workers
can omit the registration flag or policy revision; check registration before
attempting recovery as described in the shared identity documentation.

Challenges are single-use and scoped to app, caller audience, key, and purpose.
The shared Worker stores enrollments and counters. Re-enrollment preserves the
counter. Serialize signing and sending per key. AppServices handles this within
the process.

The canonical payload is UTF-8, newline separated, without a trailing newline:

1. `gateway-v1`, logical app ID, challenge, uppercase HTTP method, path plus query.
2. Trimmed values (empty if absent), in this exact order:
   `x-gateway-service-host`, `x-gateway-service-type`, `x-gateway-service-proxy`,
   `x-gateway-service-auth-key`, `x-gateway-service-auth-type`,
   `x-gateway-service-auth-prefix`, `x-gateway-service-token`,
   `x-gateway-service-id`, `x-gateway-bundle-identifier`, `content-type`.
3. Lowercase SHA-256 hex of the exact body bytes, including an empty body.

The device passes SHA-256 of this payload to `generateAssertion`. The gateway
reconstructs the payload from the received request and sends it to the shared
Worker for verification; it never accepts a caller-provided payload. The shared
Worker's generic `/v1/verify` endpoint is not exposed by gateway.

Developer clients send `x-gateway-app-id` and `x-gateway-developer-key`. All
`x-gateway-*` headers are removed upstream; proof and credential headers are
also omitted from stored analytics headers.

## Rollout and verification

Production is available at `https://gateway-service.app`. The checked-in
configuration registers `chain_of_custody` for shared enrollment and keeps
`GATEWAY_AUTH_MODE=observe` for unrelated services. `netutils` is permitted to use
the 23 enforced WhoisXML and Google Web Risk service hosts in
`GATEWAY_SERVICES`, including WhoisXML product balances. Requests to those hosts
require authentication regardless of the client-supplied service ID. Unsigned
clients receive HTTP 401; older NetUtils clients must update.

Register `netutils` in the shared Worker's `APP_ATTEST_APPS` with
`appleAppIds: ["C6L3992RFB.com.twodayslate.ec3730"]` and `audiences: ["gateway"]`.
Production development-environment attestations remain disabled. An app-scoped
NetUtils simulator credential is stored in the shared Worker's encrypted
`APP_ATTEST_DEVELOPER_KEYS` secret. The app accepts it only in Debug simulator
builds through `NETUTILS_GATEWAY_DEVELOPER_KEY`. Device and release builds use
`GatewayClient` with `.appAttest` and `failurePolicy: .fail`, sharing enrollment
across all data-feed tools. Other apps need their own scoped developer keys.

Debug physical-device NetUtils builds use `netutils-development`, permitted to
use the same 23 services. Register it in `APP_ATTEST_APPS` with the same Apple
App ID and audience, plus
`authenticatorExtensions: {"allowedValidationCategories": [3]}`. It requires
real App Attest with Apple's development-signing category, using the production
attestation environment. The `netutils` production build policy is unchanged;
development signatures are not accepted under that logical app ID when the
validation category is present. No developer key is registered for the device
development identity.

The `Deploy` GitHub Actions workflow tests and lints pushes to `main`, applies
D1 migrations, and deploys with the repository's locked Wrangler version. It
uses the `CLOUDFLARE_API_TOKEN` repository secret and `CLOUDFLARE_ACCOUNT_ID`
repository variable. Manual workflow dispatch repeats the same checks.

1. Deploy/configure the shared service, including its D1 migration.
2. Apply gateway D1 migrations and deploy gateway with its binding, apps, and
   service configuration. Start with every route in observation mode.
3. Ship clients using `GatewayClient`. Review `requests.auth_app_id`,
   `auth_service_id`, `auth_mode`, and `auth_result` as apps migrate.
4. Enforce individual services when their apps are ready. Enable global
   enforcement once all clients have migrated. Keep development access explicit.

For local development, start both Workers together:

```sh
npx wrangler dev -c wrangler.toml -c ../app-attest/wrangler.toml
```

Use separate local databases and the shared Worker's `.dev.vars` for app/key
configuration. Apply both projects' local migrations first.

```sh
npm run typecheck
npm test -- --runInBand
npm run test:worker
```

The integration suite runs both real Workers with a service binding and separate
D1 databases. The shared service source is a commit-pinned development dependency,
so CI does not need a sibling checkout. Tests cover legacy compatibility,
per-service enforcement, scoped keys, enrollment, signatures, replay/counters,
audience scoping, outages, and Swift's shared canonical payload fixture. Test
live enrollment separately in a signed host app on a supported physical device.


### Proxy dispatch receipts

Proxy responses include `X-Gateway-Dispatch`. The worker emits `not-forwarded`
only for a rejection before upstream dispatch, including authentication and
configuration refusals. Clients may use this receipt to release a reserved charge.
The worker emits `upstream` once a live fetch is attempted or the cache path is
entered (even a cache hit), including upstream errors. Missing or unrecognized
values cannot establish that work was free. Authentication and cache capability
endpoints are outside this protocol.

The worker always overwrites upstream and cached copies of this header. Clients
must trust receipts only on responses from their configured HTTPS gateway origin;
provider error bodies and HTTP status alone are not evidence of no dispatch.
Deploy this worker before enabling receipt-based credit refunds in clients.
