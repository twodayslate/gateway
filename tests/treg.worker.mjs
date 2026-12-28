import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { encode } from "cbor2";

export function registerTregTests(withWorker, developerKey, requestPayload) {
  const appleIds = {
    netutils: "C6L3992RFB.com.twodayslate.ec3730",
    "netutils-development": "C6L3992RFB.com.twodayslate.ec3730",
    "smart-ai-actions": "C6L3992RFB.com.twodayslate.openai",
    "smart-ai-actions-development": "C6L3992RFB.com.twodayslate.openai",
    chain_of_custody: "C6L3992RFB.com.twodayslate.coc",
  };
  const token = "treg-team-fixture-token";
  const body = '{"q":"Cloudflare Workers"}';
  const makeRequest = (path = "/call/treg.web.search", headers = {}, method = "POST") => new Request(`http://gateway.example${path}`, {
    method, ...(method === "POST" ? { body } : {}),
    headers: { "x-gateway-service-host": "treg.to", "content-type": "application/json", ...headers },
  });
  async function fixture(run, bindService = true, upstream, extra = {}) {
    const config = await readFile("wrangler.toml", "utf8");
    const values = Object.fromEntries(["GATEWAY_APPS", "GATEWAY_SERVICES", "GATEWAY_KEY_ALIASES"].map((name) => [
      name, config.match(new RegExp(`^${name} = '(.*)'$`, "m"))[1],
    ]));
    assert.deepEqual(Object.entries(JSON.parse(values.GATEWAY_APPS)).filter(([, app]) => app.services.includes("treg")).map(([id]) => id).sort(),
      ["netutils", "netutils-development", "smart-ai-actions", "smart-ai-actions-development"]);
    assert.equal(JSON.parse(values.GATEWAY_KEY_ALIASES).TREG_TO_API_KEY, "TREG_TOKEN");
    assert.deepEqual(JSON.parse(values.GATEWAY_SERVICES).treg, { host: "treg.to", authMode: "enforce" });
    await withWorker({
      ...values, TREG_TOKEN: token,
      APP_ATTEST_APPS: JSON.stringify(Object.fromEntries(Object.entries(appleIds).map(([id, appleId]) => [id, {
        appleAppIds: [appleId], audiences: ["gateway"],
      }]))),
      APP_ATTEST_DEVELOPER_KEYS: JSON.stringify(Object.fromEntries(Object.keys(appleIds).map((id) => [id, [`${developerKey}-${id}`]]))), ...extra,
    }, run, bindService, undefined, upstream);
  }
  async function signer(mf, db, appId) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keyId = createHash("sha256").update(publicKey.export({ format: "der", type: "spki" })).digest("base64");
    const sha256 = (value) => createHash("sha256").update(value).digest();
    await db.prepare("INSERT INTO app_attest_keys VALUES (?1, ?2, ?3, ?4, 'production', 0, CURRENT_TIMESTAMP)")
      .bind(appId, keyId, appleIds[appId], publicKey.export({ format: "pem", type: "spki" })).run();
    let counter = 0;
    return async (path, headers, method) => {
      const response = await mf.dispatchFetch("https://gateway.example/_gateway/auth/challenge", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId, keyId, purpose: "assertion" }),
      });
      assert.equal(response.status, 200);
      const { challenge } = await response.json();
      const request = makeRequest(path, { ...headers, "x-gateway-app-id": appId }, method);
      const authenticatorData = Buffer.concat([sha256(appleIds[appId]), Buffer.alloc(5)]);
      authenticatorData.writeUInt32BE(++counter, 33);
      const nonce = sha256(Buffer.concat([authenticatorData, sha256(await requestPayload(request, appId, challenge))]));
      request.headers.set("x-gateway-app-attest-key-id", keyId);
      request.headers.set("x-gateway-app-attest-challenge", challenge);
      request.headers.set("x-gateway-app-attest-assertion", Buffer.from(encode({
        signature: new Uint8Array(sign("sha256", nonce, privateKey)), authenticatorData: new Uint8Array(authenticatorData),
      })).toString("base64"));
      return request;
    };
  }

  test("Treg rejects missing or invalid authentication despite personal tokens or spoofed service IDs", async () => {
    let calls = 0;
    await fixture(async (mf) => {
      for (const headers of [
        {}, { "x-gateway-service-id": "whoisxml" },
        { "x-gateway-service-token": "personal-token" },
        { "x-gateway-app-id": "netutils", "x-gateway-developer-key": "invalid" },
        { "x-gateway-app-id": "netutils", "x-gateway-developer-key": `${developerKey}-smart-ai-actions` },
        { "x-gateway-app-id": "chain_of_custody", "x-gateway-developer-key": `${developerKey}-chain_of_custody` },
        { "x-gateway-service-host": "TREG.TO.:443" },
        { "x-gateway-app-id": "netutils", "x-gateway-app-attest-key-id": "unknown", "x-gateway-app-attest-challenge": "fake", "x-gateway-app-attest-assertion": "AA==" },
      ]) {
        const request = makeRequest(undefined, headers);
        assert.equal((await mf.dispatchFetch(request.url, request.clone())).status, 401);
      }
      assert.equal(calls, 0);
    }, true, async () => { calls++; return Response.json({ unexpected: true }); });
  });

  test("valid app-scoped developer keys authorize Treg while preserving route and credential restrictions", async () => {
    await fixture(async (mf, db) => {
      for (const appId of Object.keys(appleIds).filter((id) => id !== "chain_of_custody")) {
        const headers = { "x-gateway-app-id": appId, "x-gateway-developer-key": `${developerKey}-${appId}` };
        const request = makeRequest(undefined, headers);
        const response = await mf.dispatchFetch(request.url, request.clone());
        assert.equal(response.status, 200, await response.clone().text());
        const upstream = await response.json();
        assert.equal(upstream.headers["x-treg-token"], token);
        assert.equal(upstream.headers["x-treg-org"], "gorak");
        assert.equal(upstream.headers["x-treg-meta"], `app=${appId}`);
        assert.equal(upstream.headers["x-gateway-developer-key"], undefined);
        const account = makeRequest("/orgs/gorak/settings", headers);
        assert.equal((await mf.dispatchFetch(account.url, account)).status, 403);
      }
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await db.prepare("SELECT auth_result, headers FROM requests WHERE status_code = 200 AND auth_service_id = 'treg'").all();
        if (rows.results.length === 4) {
          for (const row of rows.results) {
            assert.equal(row.auth_result, "developer_key");
            assert.equal(JSON.parse(row.headers)["x-gateway-developer-key"], undefined);
          }
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail("Successful developer-key Treg requests were not logged");
    });
  });

  test("the allowed apps can make signed Treg calls using fixed server credentials and app attribution", async () => {
    await fixture(async (mf, gatewayDb, authDb) => {
      for (const appId of Object.keys(appleIds).filter((id) => id !== "chain_of_custody")) {
        const signed = await signer(mf, authDb, appId);
        for (const method of ["GET", "POST"]) {
          const request = await signed("/call/treg.web.search?q=example", {
            "x-gateway-service-auth-type": "QUERY", "x-gateway-service-auth-key": "leaked-token",
            "x-gateway-service-auth-prefix": "Bearer", "x-treg-token": "caller-token",
            "x-treg-org": "another-team", "x-treg-meta": "app=spoofed",
            "x-treg-end-user": "another-users-account", "Authorization": "Bearer caller-token",
            "Cookie": "session=caller", "X-Treg-Route-Max-Cost": "0.01",
          }, method);
          const response = await mf.dispatchFetch(request.url, request.clone());
          assert.equal(response.status, 200, await response.clone().text());
          const upstream = await response.json();
          assert.equal(upstream.url, "https://treg.to/call/treg.web.search?q=example");
          assert.equal(upstream.body, method === "POST" ? body : "");
          assert.equal(upstream.headers["x-treg-token"], token);
          assert.equal(upstream.headers["x-treg-org"], "gorak");
          assert.equal(upstream.headers["x-treg-meta"], `app=${appId}`);
          assert.equal(upstream.headers["x-treg-route-max-cost"], "0.01");
          for (const header of ["x-treg-end-user", "authorization", "cookie"]) assert.equal(upstream.headers[header], undefined);
          assert.ok(!Object.keys(upstream.headers).some((header) => header.startsWith("x-gateway-")));
          assert.equal((await mf.dispatchFetch(request.url, request.clone())).status, 401, "An assertion cannot be replayed");
        }
      }
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await gatewayDb.prepare("SELECT headers FROM requests WHERE status_code = 200 AND auth_service_id = 'treg'").all();
        if (rows.results.length === 8) {
          for (const row of rows.results) assert.equal(JSON.parse(row.headers)["x-treg-token"], undefined);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail("Successful Treg requests were not logged");
    });
  });

  test("Treg denies other registered apps and account-management routes before forwarding", async () => {
    let calls = 0;
    await fixture(async (mf, _gatewayDb, authDb) => {
      const other = await signer(mf, authDb, "chain_of_custody");
      const denied = await other();
      const response = await mf.dispatchFetch(denied.url, denied);
      assert.equal(response.status, 401);
      assert.equal((await response.json()).code, "service_not_allowed");
      const signed = await signer(mf, authDb, "netutils");
      for (const path of ["/orgs/gorak/settings", "/mcp/", "/calls", "/catalog/search", "/call/", "/call/../orgs", "/call/%2e%2e/orgs"]) {
        const request = await signed(path);
        assert.equal((await mf.dispatchFetch(request.url, request.clone())).status, 403, path);
      }
      assert.equal(calls, 0);
    }, true, async () => { calls++; return Response.json({ unexpected: true }); });
  });

  test("Treg fails closed when the App Attest service is unavailable", async () => {
    await fixture(async (mf) => {
      for (const credentials of [{
        "x-gateway-app-attest-key-id": "fixture", "x-gateway-app-attest-challenge": "fixture", "x-gateway-app-attest-assertion": "AA==",
      }, { "x-gateway-developer-key": `${developerKey}-netutils` }]) {
        const request = makeRequest(undefined, { "x-gateway-app-id": "netutils", ...credentials });
        const response = await mf.dispatchFetch(request.url, request.clone());
        assert.equal(response.status, 503);
        assert.equal((await response.json()).code, "verification_unavailable");
      }
    }, false);
  });

  test("Treg preserves streaming responses and their cost and call ID headers", async () => {
    await fixture(async (mf, _gatewayDb, authDb) => {
      const signed = await signer(mf, authDb, "smart-ai-actions");
      const request = await signed();
      const response = await mf.dispatchFetch(request.url, request.clone());
      assert.equal(response.status, 202);
      assert.equal(response.headers.get("Content-Type"), "text/event-stream");
      assert.equal(response.headers.get("X-Treg-Call-Id"), "fixture-call");
      assert.equal(response.headers.get("X-Treg-Cost-Micro"), "890");
      assert.equal(await response.text(), "data: hello\n\n");
    }, true, async () => new Response("data: hello\n\n", { status: 202, headers: {
      "Content-Type": "text/event-stream", "X-Treg-Call-Id": "fixture-call", "X-Treg-Cost-Micro": "890",
    } }));
  });
}
