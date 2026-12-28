# Treg

NetUtils and Smart AI Actions can call [Treg](https://treg.to/llms.txt) through
`https://gateway-service.app/call/<tool-id>`. The gateway uses the gorak team's
encrypted `TREG_TOKEN` Worker secret. Keep this token on the server.
The protected `TREG_TO_API_KEY` alias resolves to this dedicated binding. Older
deployments without the alias cannot access the token through generic routing.

The production `treg` service covers the entire `treg.to` host with authentication
enforced. Only `/call/<tool-id>` and nested tool paths are forwarded. Account
management, team credentials, MCP, and call history are unavailable through the
gateway. Search the public catalog directly at
`https://treg.to/catalog/search?q=<query>` and read tool parameters at
`https://treg.to/catalog/endpoints/<tool-id>`.

Allowed logical app IDs are `netutils`, `netutils-development`,
`smart-ai-actions`, and `smart-ai-actions-development`. Every request requires a
valid, single-use App Attest assertion or a valid developer key scoped to the
calling app in the shared App Attest service. This includes NetUtils simulator
credentials. The App Attest service being
unavailable returns HTTP 503; missing or invalid authentication returns HTTP 401.
Other apps remain denied even if they supply a valid assertion or claim a
different `x-gateway-service-id`.

Use `GatewayClient` from [AppServices](https://github.com/twodayslate/app-services-swift)
with `.appAttest` and `failurePolicy: .fail` for device and release builds.
Developer clients send `x-gateway-app-id` and `x-gateway-developer-key` instead
of assertion headers. Keep developer keys out of release binaries. Build the
request before authenticating:

```http
POST /call/treg.web.search HTTP/1.1
Host: gateway-service.app
x-gateway-service-host: treg.to
x-gateway-service-id: treg
x-gateway-service-auth-type: HEADER
x-gateway-service-auth-key: X-Treg-Token
Content-Type: application/json
X-Treg-Route-Max-Cost: 0.01

{"q":"Cloudflare Workers"}
```

The client adds its app ID and authentication credentials using the
[gateway authentication protocol](AUTHENTICATION.md#client-protocol). Do not put
the team token into the request. The gateway always uses HTTPS and sets
`X-Treg-Token`, `X-Treg-Org: gorak`, and `X-Treg-Meta: app=<verified-app-id>`
itself. Client authentication settings cannot move the token into the URL.
Caller-provided Treg credentials, org, attribution, end-user account selectors,
authorization headers, and cookies are replaced or removed. The ordinary
`x-gateway-service-token` override remains available to authenticated callers.

Request methods, query parameters, bodies, routing/cost controls, upstream
response status, and response headers are preserved, including streamed results,
`X-Treg-Call-Id`, and `X-Treg-Cost-Micro`. Treg tokens and App Attest proofs are
omitted from analytics headers. Authentication is checked before any optional cache
lookup.

## Shared App Attest registration

Merge these entries into the shared `app-attest` Worker's `APP_ATTEST_APPS`
configuration, preserving the existing NetUtils and Chain of Custody entries:

```json
{
  "smart-ai-actions": {
    "appleAppIds": ["C6L3992RFB.com.twodayslate.openai"],
    "audiences": ["gateway"]
  },
  "smart-ai-actions-development": {
    "appleAppIds": ["C6L3992RFB.com.twodayslate.openai"],
    "audiences": ["gateway"],
    "authenticatorExtensions": {"allowedValidationCategories": [3]}
  }
}
```

Both identities use Apple's production attestation environment. The development
identity permits development-signed physical-device builds. Simulator clients
can use a developer key registered for their logical app in the shared Worker's
encrypted `APP_ATTEST_DEVELOPER_KEYS` secret.

## Deployment

Deploy the enforced route and the secret together with the locked Wrangler
version. `--secrets-file` adds the supplied secret without deleting other secrets:

```sh
npx --no-install wrangler whoami
npx --no-install wrangler deploy --env production --secrets-file <private-json-file>
```

The private JSON file has the shape `{"TREG_TOKEN":"<team-token>"}`. Keep it
outside version control and remove it after deployment. Future ordinary
deployments retain the encrypted Worker secret. For local development, use
`.dev.vars` and configure the same enforced service and allowed app permissions.

Run `npm run typecheck`, `npm test -- --runInBand`, and `npm run test:worker`.
The Worker suite verifies real signatures with the shared service, replay
rejection, app permissions, token handling, streaming, and failure behavior.
