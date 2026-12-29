import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from "miniflare";
import { encode } from "cbor2";
import { registerCacheTests } from "./request-cache.worker.mjs";
import { registerCacheValidationTests } from "./cache-validation.worker.mjs";

const helper = await build({
  stdin: { contents: 'export { requestPayload } from "./src/auth/payload";', resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { requestPayload } = await import(`data:text/javascript;base64,${Buffer.from(helper.outputFiles[0].text).toString("base64")}`);
const attestRoot = dirname(dirname(fileURLToPath(import.meta.resolve("@twodayslate/app-attest/worker"))));
await build({
  entryPoints: [join(attestRoot, "src/index.ts")], bundle: true, platform: "node", format: "esm",
  target: "es2022", external: ["node:*"], outfile: ".wrangler/test-build/app-attest.js",
});
const developerKey = "test-developer-key-with-at-least-32-characters";
const apps = {
  one: { appleAppIds: ["TEAM123456.com.example.one"], services: ["ai", "weather"] },
  two: { appleAppIds: ["OTHER12345.com.example.two"], services: ["weather"] },
};
const services = {
  ai: { host: "api.example.com", pathPrefix: "/ai", authMode: "enforce" },
  weather: { host: "api.example.com", pathPrefix: "/weather" },
};

async function withWorker(bindings, run, bindService = true, fixtureTime, outbound) {
  const { APP_ATTEST_APPS, APP_ATTEST_DEVELOPER_KEYS, ...gatewayBindings } = bindings;
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: "gateway", scriptPath: ".wrangler/test-build/index.js", modules: true,
      compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "gateway-test" },
      serviceBindings: bindService ? { APP_ATTEST: "app-attest" } : {},
      bindings: { API_EXAMPLE_COM_API_KEY: "upstream-token", APP_ATTEST_AUDIENCE: "gateway", ...gatewayBindings },
      outboundService: outbound ?? (async (request) => new Response(JSON.stringify({
        url: request.url, headers: Object.fromEntries(request.headers), body: await request.text(),
      }), { headers: { "Content-Type": "application/json" } })),
    }, {
      name: "app-attest", script: (fixtureTime ? `Date.now = () => ${fixtureTime};\n` : "") + await readFile(".wrangler/test-build/app-attest.js", "utf8"), modules: true,
      compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "attest-test" },
      bindings: { APP_ATTEST_APPS, APP_ATTEST_DEVELOPER_KEYS },
    }], log: new Log(LogLevel.ERROR),
  }));
  try {
    const db = await mf.getD1Database("DB", "gateway");
    const authDb = await mf.getD1Database("DB", "app-attest");
    for (const file of (await readdir("migrations")).sort()) {
      for (const statement of (await readFile(`migrations/${file}`, "utf8")).split(";")) {
        if (statement.trim()) await db.prepare(statement).run();
      }
    }
    for (const file of (await readdir(join(attestRoot, "migrations"))).sort()) {
      for (const statement of (await readFile(join(attestRoot, "migrations", file), "utf8")).split(";")) {
        if (statement.trim()) await authDb.prepare(statement).run();
      }
    }
    await run(mf, db, authDb);
  } finally {
    await mf.dispose();
  }
}

registerCacheTests(withWorker, developerKey);
registerCacheValidationTests(withWorker, developerKey);

const configured = (extra = {}) => ({
  GATEWAY_APPS: JSON.stringify(Object.fromEntries(Object.entries(apps).map(([id, app]) => [id, { services: app.services }]))),
  GATEWAY_SERVICES: JSON.stringify(services),
  APP_ATTEST_APPS: JSON.stringify(Object.fromEntries(Object.entries(apps).map(([id, app]) => [id, { ...app, audiences: ["gateway", "apnw"] }]))),
  APP_ATTEST_DEVELOPER_KEYS: JSON.stringify({ one: [developerKey] }), ...extra,
});

function request(path = "/ai/chat", extraHeaders = {}, body = '{"message":"hello"}') {
  return new Request(`https://gateway.example${path}`, {
    method: "POST", body,
    headers: {
      "content-type": "application/json", "x-gateway-service-host": "api.example.com",
      "x-gateway-service-auth-type": "HEADER", "x-gateway-service-auth-key": "Authorization",
      "x-gateway-service-auth-prefix": "Bearer", ...extraHeaders,
    },
  });
}

const send = (mf, req) => mf.dispatchFetch(req.url, { method: req.method, headers: req.headers, body: req.body, duplex: "half" });
const post = (mf, operation, body) => mf.dispatchFetch(`https://gateway.example/_gateway/auth/${operation}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

async function analytics(db) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const row = await db.prepare("SELECT * FROM requests ORDER BY id DESC LIMIT 1").first();
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Analytics were not saved");
}

test("default observation preserves legacy requests and records missing authentication", async () => {
  await withWorker({ APP_ATTEST_APPS: "{}", APP_ATTEST_DEVELOPER_KEYS: "{}" }, async (mf, db) => {
    const response = await send(mf, request("/legacy?query=%25"));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).body, '{"message":"hello"}');
    const row = await analytics(db);
    assert.equal(row.auth_mode, "observe");
    assert.equal(row.auth_result, "missing");
  });
});

test("observation records an invalid developer key while allowing the request", async () => {
  await withWorker(configured(), async (mf, db) => {
    const response = await send(mf, request("/weather", {
      "x-gateway-app-id": "one", "x-gateway-developer-key": "invalid",
    }));
    assert.equal(response.status, 200);
    const upstream = await response.json();
    assert.equal(upstream.headers["x-gateway-developer-key"], undefined);
    const row = await analytics(db);
    assert.equal(row.auth_result, "invalid_developer_key");
    assert.equal(row.auth_service_id, "weather");
    assert.equal(JSON.parse(row.headers)["x-gateway-developer-key"], undefined);
  });
});

test("service enforcement is determined by the destination while other services remain in observation", async () => {
  await withWorker(configured(), async (mf) => {
    assert.equal((await send(mf, request("/ai/chat", { "x-gateway-service-id": "weather" }))).status, 401);
    assert.equal((await send(mf, request("/weather"))).status, 200);
    assert.equal((await send(mf, request("/ai/chat", { "x-gateway-service-host": "API.EXAMPLE.COM.:443" }))).status, 401);
    assert.equal((await send(mf, request("/ai%252Fchat"))).status, 400);
    assert.equal((await send(mf, request("/air"))).status, 401);
  });
});

test("developer keys are scoped to their app and its allowed services, and are removed upstream", async () => {
  await withWorker(configured(), async (mf, db) => {
    const response = await send(mf, request("/ai/chat", { "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey }));
    assert.equal(response.status, 200);
    const upstream = await response.json();
    assert.ok(!Object.keys(upstream.headers).some((header) => header.startsWith("x-gateway-")));
    assert.equal(upstream.headers.authorization, "Bearer upstream-token");
    assert.equal((await analytics(db)).auth_result, "developer_key");
    const otherApp = await send(mf, request("/ai/chat", { "x-gateway-app-id": "two", "x-gateway-developer-key": developerKey }));
    assert.equal(otherApp.status, 401);
    assert.equal((await otherApp.json()).code, "service_not_allowed");
  });
});

test("global enforcement cannot be weakened by a service observation policy and rejects unknown destinations", async () => {
  await withWorker(configured({ GATEWAY_AUTH_MODE: "enforce" }), async (mf) => {
    assert.equal((await send(mf, request("/weather"))).status, 401);
    assert.equal((await send(mf, request("/unregistered", { "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey }))).status, 401);
  });
});

test("production NetUtils hosts use the shared WhoisXML secret and still require app authentication", async () => {
  const config = await readFile("wrangler.toml", "utf8");
  const values = Object.fromEntries(["GATEWAY_APPS", "GATEWAY_SERVICES", "GATEWAY_KEY_ALIASES"].map((name) => [
    name, config.match(new RegExp(`^${name} = '(.*)'$`, "m"))[1],
  ]));
  const aliases = JSON.parse(values.GATEWAY_KEY_ALIASES);
  const configuredServices = JSON.parse(values.GATEWAY_SERVICES);
  const configuredApps = JSON.parse(values.GATEWAY_APPS);
  assert.equal(Object.values(aliases).filter((target) => target === "WWW_WHOISXMLAPI_COM_API_KEY").length, 16);
  assert.deepEqual(configuredApps.netutils.services, configuredApps["netutils-development"].services);
  await withWorker({
    ...values, WWW_WHOISXMLAPI_COM_API_KEY: "shared-whoisxml-fixture",
    APP_ATTEST_APPS: JSON.stringify({ netutils: { appleAppIds: ["C6L3992RFB.com.twodayslate.ec3730"], audiences: ["gateway"] } }),
    APP_ATTEST_DEVELOPER_KEYS: JSON.stringify({ netutils: [developerKey] }),
  }, async (mf) => {
    for (const [id, service] of Object.entries(configuredServices)) {
      const key = `${service.host.replace(/[^a-zA-Z0-9]/g, "_")}_API_KEY`.toUpperCase();
      if (aliases[key] !== "WWW_WHOISXMLAPI_COM_API_KEY") continue;
      assert.equal(aliases[key], "WWW_WHOISXMLAPI_COM_API_KEY");
      assert.equal(service.authMode, "enforce");
      assert.ok(configuredApps.netutils.services.includes(id));
      const headers = {
        "x-gateway-service-host": service.host,
        "x-gateway-service-auth-type": "QUERY", "x-gateway-service-auth-key": "apiKey",
        "content-type": "application/json",
      };
      const body = '{"terms":[{"field":"domain","term":"example.com"}]}';
      const post = ["reverse-dns", "reverse-whois", "domains-subdomains-discovery"].some((host) => service.host.startsWith(host + "."));
      const url = "https://gateway.example/api/v1?domainName=example.com";
      assert.equal((await mf.dispatchFetch(url, { headers })).status, 401);
      const response = await mf.dispatchFetch(url, {
        method: post ? "POST" : "GET", ...(post ? { body } : {}),
        headers: { ...headers, "x-gateway-app-id": "netutils", "x-gateway-developer-key": developerKey },
      });
      assert.equal(response.status, 200, service.host);
      const upstream = await response.json();
      assert.equal(new URL(upstream.url).searchParams.get("apiKey"), "shared-whoisxml-fixture");
      assert.equal(upstream.body, post ? body : "");
      assert.ok(!Object.keys(upstream.headers).some((header) => header.startsWith("x-gateway-")));
    }
  });
});

test("production Treg configuration authenticates allowed apps and scopes the hosted token to tool calls", async () => {
  const config = await readFile("wrangler.toml", "utf8");
  const values = Object.fromEntries(["GATEWAY_APPS", "GATEWAY_SERVICES", "GATEWAY_KEY_ALIASES"].map((name) => [
    name, config.match(new RegExp(`^${name} = '(.*)'$`, "m"))[1],
  ]));
  const appIds = Object.entries(JSON.parse(values.GATEWAY_APPS)).filter(([, app]) => app.services.includes("treg")).map(([id]) => id);
  assert.deepEqual(appIds, ["netutils", "netutils-development", "smart-ai-actions", "smart-ai-actions-development"]);
  await withWorker({
    ...values, TREG_TOKEN: "treg-fixture-token",
    APP_ATTEST_APPS: JSON.stringify(Object.fromEntries(appIds.map((id) => [id, {
      appleAppIds: ["TEAM123456.com.example.treg"], audiences: ["gateway"],
    }]))),
    APP_ATTEST_DEVELOPER_KEYS: JSON.stringify(Object.fromEntries(appIds.map((id) => [id, [developerKey]]))),
  }, async (mf) => {
    const body = '{"q":"Cloudflare Workers"}';
    const call = (path = "/call/treg.web.search", credentials = {}) => mf.dispatchFetch(`https://gateway.example${path}`, {
      method: "POST", body, headers: {
        "Content-Type": "application/json", "x-gateway-service-host": "treg.to",
        "x-gateway-service-auth-type": "HEADER", "x-gateway-service-auth-key": "X-Treg-Token", ...credentials,
      },
    });
    assert.equal((await call()).status, 401);
    assert.equal((await call(undefined, { "x-gateway-service-id": "whoisxml", "x-gateway-service-token": "personal-token" })).status, 401);
    assert.equal((await call(undefined, { "x-gateway-app-id": "netutils", "x-gateway-developer-key": "invalid" })).status, 401);
    assert.equal((await call(undefined, { "x-gateway-app-id": "chain_of_custody", "x-gateway-developer-key": developerKey })).status, 401);
    for (const appId of appIds) {
      const credentials = { "x-gateway-app-id": appId, "x-gateway-developer-key": developerKey };
      const response = await call(undefined, credentials);
      assert.equal(response.status, 200, await response.clone().text());
      const upstream = await response.json();
      assert.equal(upstream.url, "https://treg.to/call/treg.web.search");
      assert.equal(upstream.headers["x-treg-token"], "treg-fixture-token");
      assert.equal(upstream.headers["x-gateway-developer-key"], undefined);
      assert.equal(upstream.body, body);
      for (const path of ["/orgs/gorak/settings", "/calls", "/callback"]) {
        assert.equal((await call(path, credentials)).status, 401, path);
      }
    }
  });
});

test("aliased credentials require verified service authorization even in observation mode", async () => {
  await withWorker(configured({
    GATEWAY_KEY_ALIASES: '{"API_EXAMPLE_COM_API_KEY":"SHARED_API_KEY"}',
    SHARED_API_KEY: "shared-fixture-key",
  }), async (mf) => {
    // The host-specific override installed by withWorker has the same policy as its alias.
    assert.equal((await send(mf, request("/weather"))).status, 401);
    assert.equal((await send(mf, request("/weather", {
      "x-gateway-app-id": "one", "x-gateway-developer-key": "invalid",
    }))).status, 401);
    const response = await send(mf, request("/weather", {
      "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey,
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).headers.authorization, "Bearer upstream-token");
    const personal = await send(mf, request("/weather", { "x-gateway-service-token": "personal-fixture-key" }));
    assert.equal(personal.status, 200);
    assert.equal((await personal.json()).headers.authorization, "Bearer personal-fixture-key");
  });
});

test("canonical registered hosts route credentials and requests consistently", async () => {
  await withWorker(configured(), async (mf) => {
    const response = await send(mf, request("/ai/chat", {
      "x-gateway-service-host": "API.EXAMPLE.COM.:443",
      "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey,
    }));
    assert.equal(response.status, 200);
    const upstream = await response.json();
    assert.equal(new URL(upstream.url).host, "api.example.com");
    assert.equal(upstream.headers.authorization, "Bearer upstream-token");
  });
});

test("malformed auth configuration fails explicitly instead of silently disabling enforcement", async () => {
  await withWorker(configured({ GATEWAY_SERVICES: "invalid-json" }), async (mf) => {
    assert.equal((await send(mf, request())).status, 503);
  });
});

test("gateway challenge endpoints preserve scoping, expiry, and single use", async () => {
  await withWorker(configured(), async (mf, _gatewayDb, db) => {
    const keyId = Buffer.alloc(32, 1).toString("base64");
    const response = await post(mf, "challenge", { appId: "one", keyId, purpose: "attestation" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { challenge, registered } = await response.json();
    assert.equal(registered, false);
    const payload = { appId: "one", keyId, challenge, attestation: "AA==" };
    const result = await Promise.all([post(mf, "attest", payload), post(mf, "attest", payload)]);
    const codes = await Promise.all(result.map(async (item) => (await item.json()).code));
    assert.deepEqual(codes.sort(), ["invalid_attestation", "invalid_challenge"]);
    assert.equal((await post(mf, "challenge", { appId: "unknown", keyId, purpose: "assertion" })).status, 401);
    const fresh = await (await post(mf, "challenge", { appId: "one", keyId, purpose: "attestation" })).json();
    const wrongApp = await post(mf, "attest", { ...payload, appId: "two", challenge: fresh.challenge });
    assert.equal((await wrongApp.json()).code, "invalid_challenge");
    await db.prepare("UPDATE app_attest_challenges SET expires_at = 0").run();
    const expired = await post(mf, "attest", { ...payload, challenge: fresh.challenge });
    assert.equal((await expired.json()).code, "invalid_challenge");
  });
});

test("gateway forwards build policy denials and the enrollment policy revision", async () => {
  const fixture = JSON.parse(await readFile("tests/fixtures/apple-attestation-production.json", "utf8"));
  const challenge = Buffer.from(fixture.challenge, "base64").toString("utf8");
  const appleApps = { one: {
    appleAppIds: ["V8H6LQ9448.io.uebelacker.AppAttestExample"], audiences: ["gateway"],
    authenticatorExtensions: { allowedBundleVersions: ["42"] },
  } };
  await withWorker(configured({ APP_ATTEST_APPS: JSON.stringify(appleApps) }), async (mf, _gatewayDb, db) => {
    const key = { appId: "one", keyId: fixture.keyId };
    const status = async () => (await post(mf, "challenge", { ...key, purpose: "attestation" })).json();
    const { buildPolicyId } = await status();
    assert.match(buildPolicyId, /^[a-f0-9]{64}$/);
    await db.prepare(`INSERT INTO app_attest_challenges VALUES (?1, 'one', 'gateway', ?2, 'attestation', ?3)`)
      .bind(challenge, fixture.keyId, Date.now() + 60_000).run();
    const submit = () => post(mf, "attest", { ...key, challenge, attestation: fixture.attestation });
    const denial = await submit();
    assert.equal(denial.status, 403);
    const rejected = await denial.json();
    assert.equal(rejected.code, "build_not_allowed");
    assert.equal(rejected.buildPolicyId, buildPolicyId);
    const next = await status();
    assert.equal(next.registered, true);
    assert.equal(next.keyStatus, "registered");
    assert.equal(rejected.registered, true);
    assert.equal(next.buildPolicyId, buildPolicyId);
    const consumed = await (await submit()).json();
    assert.equal(consumed.code, "invalid_challenge");
    assert.equal(consumed.buildPolicyId, undefined);
  }, true, Date.parse("2024-02-07T21:09:00Z"));
});

test("valid Apple attestation enrolls on Workers, and re-enrollment preserves its counter", async () => {
  // Public fixture from node-app-attest; see fixtures/README.md for attribution.
  const fixture = JSON.parse(await readFile("tests/fixtures/apple-attestation-production.json", "utf8"));
  const challenge = Buffer.from(fixture.challenge, "base64").toString("utf8");
  const appleApps = { one: { appleAppIds: ["V8H6LQ9448.io.uebelacker.AppAttestExample"], audiences: ["gateway"] } };
  await withWorker(configured({ APP_ATTEST_APPS: JSON.stringify(appleApps) }), async (mf, _gatewayDb, db) => {
    const enroll = async () => {
      await db.prepare(`INSERT INTO app_attest_challenges VALUES (?1, 'one', 'gateway', ?2, 'attestation', ?3)`)
        .bind(challenge, fixture.keyId, Date.now() + 60_000).run();
      const response = await post(mf, "attest", { appId: "one", keyId: fixture.keyId, challenge, attestation: fixture.attestation });
      assert.equal(response.status, 204, await response.text());
    };
    await enroll();
    await db.prepare("UPDATE app_attest_keys SET sign_count = 7").run();
    await enroll();
    const key = await db.prepare("SELECT * FROM app_attest_keys").first();
    assert.equal(key.sign_count, 7);
    assert.match(key.public_key, /BEGIN PUBLIC KEY/);
  }, true, Date.parse("2024-02-07T21:09:00Z"));
});

test("signed requests verify on Workers, preserve the body, and advance counters atomically", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyId = Buffer.alloc(32, 2).toString("base64");
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
  await withWorker(configured(), async (mf, _gatewayDb, db) => {
    await db.prepare("INSERT INTO app_attest_keys VALUES ('one', ?1, ?2, ?3, 'production', 0, CURRENT_TIMESTAMP)")
      .bind(keyId, apps.one.appleAppIds[0], publicKey.export({ format: "pem", type: "spki" })).run();
    async function signed(counter, mutate = false) {
      const response = await post(mf, "challenge", { appId: "one", keyId, purpose: "assertion" });
      const { challenge, registered } = await response.json();
      assert.equal(registered, true);
      const req = request("/ai/chat?model=test", { "x-gateway-app-id": "one" });
      const authenticatorData = Buffer.concat([sha256(apps.one.appleAppIds[0]), Buffer.alloc(5)]);
      authenticatorData.writeUInt32BE(counter, 33);
      const nonce = sha256(Buffer.concat([authenticatorData, sha256(await requestPayload(req, "one", challenge))]));
      const assertion = Buffer.from(encode({
        signature: new Uint8Array(sign("sha256", nonce, privateKey)), authenticatorData: new Uint8Array(authenticatorData),
      })).toString("base64");
      return request("/ai/chat?model=test", {
        "x-gateway-app-id": "one", "x-gateway-app-attest-key-id": keyId,
        "x-gateway-app-attest-challenge": challenge, "x-gateway-app-attest-assertion": assertion,
      }, mutate ? '{"message":"changed"}' : '{"message":"hello"}');
    }
    const original = await signed(1);
    const response = await send(mf, original.clone());
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).body, '{"message":"hello"}');
    assert.equal((await send(mf, original.clone())).status, 401);
    assert.equal((await send(mf, await signed(2, true))).status, 401);
    const concurrent = await Promise.all([signed(2), signed(2)]);
    const statuses = await Promise.all(concurrent.map(async (req) => (await send(mf, req)).status));
    assert.deepEqual(statuses.sort(), [200, 401]);
    const key = await db.prepare("SELECT sign_count FROM app_attest_keys").first();
    assert.equal(key.sign_count, 2);
  });
});

test("signed build policy denials return 403 and preserve the key for an allowed build", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyId = Buffer.alloc(32, 4).toString("base64");
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
  const appConfig = { one: {
    appleAppIds: apps.one.appleAppIds, audiences: ["gateway"],
    authenticatorExtensions: { allowedBundleVersions: ["42"] },
  } };
  await withWorker(configured({ APP_ATTEST_APPS: JSON.stringify(appConfig) }), async (mf, _gatewayDb, db) => {
    await db.prepare("INSERT INTO app_attest_keys VALUES ('one', ?1, ?2, ?3, 'production', 0, CURRENT_TIMESTAMP)")
      .bind(keyId, apps.one.appleAppIds[0], publicKey.export({ format: "pem", type: "spki" })).run();
    async function signed(counter, bundleVersion) {
      const response = await post(mf, "challenge", { appId: "one", keyId, purpose: "assertion" });
      const { challenge, registered, keyStatus } = await response.json();
      assert.equal(registered, true);
      assert.equal(keyStatus, "registered");
      const req = request("/ai/chat", { "x-gateway-app-id": "one" });
      const authenticatorData = Buffer.concat([
        sha256(apps.one.appleAppIds[0]), Buffer.from([0x80]), Buffer.alloc(4),
        Buffer.from(encode(new Map([["apple_bundle_version_01", bundleVersion]]))),
      ]);
      authenticatorData.writeUInt32BE(counter, 33);
      const nonce = sha256(Buffer.concat([authenticatorData, sha256(await requestPayload(req, "one", challenge))]));
      const assertion = Buffer.from(encode({
        signature: new Uint8Array(sign("sha256", nonce, privateKey)), authenticatorData: new Uint8Array(authenticatorData),
      })).toString("base64");
      return request("/ai/chat", {
        "x-gateway-app-id": "one", "x-gateway-app-attest-key-id": keyId,
        "x-gateway-app-attest-challenge": challenge, "x-gateway-app-attest-assertion": assertion,
      });
    }
    const denied = await send(mf, await signed(1, "41"));
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "build_not_allowed");
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys WHERE key_id = ?1").bind(keyId).first()).sign_count, 1);
    const allowed = await send(mf, await signed(2, "42"));
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.equal((await db.prepare("SELECT sign_count FROM app_attest_keys WHERE key_id = ?1").bind(keyId).first()).sign_count, 2);
  });
});

test("canonical payload matches the Swift interoperability vector", async () => {
  const fixture = JSON.parse(await readFile("tests/fixtures/request-signing.json", "utf8"));
  const payload = await requestPayload(new Request(fixture.url, fixture), fixture.appId, fixture.challenge);
  assert.equal(createHash("sha256").update(payload).digest("hex"), fixture.payloadHash);
});

test("canonical request targets match the Swift interoperability vectors", async () => {
  const fixture = JSON.parse(await readFile("tests/fixtures/request-signing.json", "utf8"));
  const targets = JSON.parse(await readFile("tests/fixtures/request-targets.json", "utf8"));
  for (const target of targets) {
    const payload = await requestPayload(new Request(target.url, fixture), fixture.appId, fixture.challenge);
    assert.equal(payload.toString("utf8").split("\n")[4], target.target, target.name);
    assert.equal(createHash("sha256").update(payload).digest("hex"), target.payloadHash, target.name);
  }
});

test("development keys are usable only while development attestations are allowed for that app", async () => {
  for (const allowDevelopmentEnvironment of [false, true]) {
    const appConfig = Object.fromEntries(Object.entries(apps).map(([id, app]) => [id, { ...app, audiences: ["gateway"], allowDevelopmentEnvironment }]));
    await withWorker(configured({ APP_ATTEST_APPS: JSON.stringify(appConfig) }), async (mf, _gatewayDb, db) => {
      const keyId = Buffer.alloc(32, 3).toString("base64");
      await db.prepare("INSERT INTO app_attest_keys VALUES ('one', ?1, ?2, 'unused', 'development', 0, CURRENT_TIMESTAMP)")
        .bind(keyId, apps.one.appleAppIds[0]).run();
      const response = await post(mf, "challenge", { appId: "one", keyId, purpose: "assertion" });
      const challenge = await response.json();
      assert.equal(challenge.registered, true);
      assert.equal(challenge.keyStatus, allowDevelopmentEnvironment ? "registered" : "revoked");
      if (!allowDevelopmentEnvironment) {
        const result = await send(mf, request("/ai/chat", {
          "x-gateway-app-id": "one", "x-gateway-app-attest-key-id": keyId,
          "x-gateway-app-attest-challenge": challenge.challenge, "x-gateway-app-attest-assertion": "AA==",
        }));
        assert.equal((await result.json()).code, "unknown_key");
      }
    });
  }
});


test("the gateway supplies its trusted audience and ignores caller audience fields", async () => {
  await withWorker(configured(), async (mf, _gatewayDb, db) => {
    const keyId = Buffer.alloc(32, 9).toString("base64");
    const response = await post(mf, "challenge", { appId: "one", keyId, purpose: "assertion", audience: "apnw" });
    assert.equal(response.status, 200);
    const { challenge } = await response.json();
    assert.equal((await db.prepare("SELECT audience FROM app_attest_challenges WHERE challenge = ?1").bind(challenge).first()).audience, "gateway");
    assert.equal((await post(mf, "verify", { developerKey, appId: "one" })).status, 404);
  });
});

test("binding outages allow observation traffic and return 503 for enforced services", async () => {
  await withWorker(configured(), async (mf) => {
    const headers = { "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey };
    assert.equal((await send(mf, request("/weather", headers))).status, 200);
    const response = await send(mf, request("/ai/chat", headers));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("x-gateway-dispatch"), "not-forwarded");
    assert.equal((await response.json()).code, "verification_unavailable");
    const challenge = await post(mf, "challenge", { appId: "one", keyId: Buffer.alloc(32).toString("base64"), purpose: "attestation" });
    assert.equal(challenge.status, 503);
  }, false);
});


test("dispatch receipts identify pre-upstream refusals and overwrite provider claims", async () => {
  let calls = 0;
  await withWorker(configured(), async (mf) => {
    for (const path of ["/ai/chat", "/ai%252Fchat"]) {
      const response = await send(mf, request(path, { "x-gateway-dispatch": "upstream" }));
      assert.ok([400, 401].includes(response.status));
      assert.equal(response.headers.get("x-gateway-dispatch"), "not-forwarded");
      assert.equal(calls, 0);
    }
    for (const path of ["/ai/chat", "/ai/throws"]) {
      const response = await send(mf, request(path, { "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey }));
      assert.equal(response.headers.get("x-gateway-dispatch"), "upstream");
      await response.text();
    }
    assert.equal(calls, 2);
  }, true, undefined, async (req) => {
    calls++;
    assert.equal(req.headers.get("x-gateway-dispatch"), null);
    if (new URL(req.url).pathname.endsWith("throws")) throw new Error("Upstream connection failed");
    return new Response("provider result", { status: 503,
      headers: { "Content-Type": "application/json",
        "X-Gateway-Dispatch": "not-forwarded" } });
  });
});
