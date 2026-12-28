import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const ttl = "604800";
const fields = ["ErrorMessage", "error", "Error"];

export function registerCacheValidationTests(withWorker, developerKey) {
  const fixture = (validation, run, upstream) => withWorker({
    GATEWAY_APPS: JSON.stringify({ one: { services: ["lookup"] } }),
    GATEWAY_SERVICES: JSON.stringify({ lookup: { host: "api.example.com", authMode: "enforce", cacheValidation: validation } }),
    APP_ATTEST_APPS: JSON.stringify({ one: { appleAppIds: ["TEAM123456.com.example.one"], services: ["lookup"], audiences: ["gateway"] } }),
    APP_ATTEST_DEVELOPER_KEYS: JSON.stringify({ one: [developerKey] }),
  }, run, true, undefined, upstream);
  const send = (mf, path = "/lookup", headers = {}, method = "GET") => mf.dispatchFetch(`https://gateway.example${path}`, { method, headers: {
    "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey,
    "x-gateway-service-host": "api.example.com", "x-gateway-service-auth-type": "QUERY", "x-gateway-service-auth-key": "apiKey",
    "x-gateway-cache-ttl": ttl, ...headers,
  } });
  const deleteReviewedSnapshot = async (db, snapshot) => {
    const documentation = await readFile("CACHING.md", "utf8");
    const parameters = {
      "'REVIEWED_ERROR_KEY'": snapshot.cache_key,
      REVIEWED_FETCHED_AT: snapshot.fetched_at,
      REVIEWED_EXPIRES_AT: snapshot.expires_at,
      "X'REVIEWED_RESPONSE_BODY_HEX'": new Uint8Array(Buffer.from(snapshot.response_body_hex, "hex")),
    };
    const bindings = [];
    const sql = documentation.match(/```sql\n(DELETE FROM gateway_cache\b[\s\S]*?)\n```/)[1]
      .replace(/'REVIEWED_ERROR_KEY'|REVIEWED_FETCHED_AT|REVIEWED_EXPIRES_AT|X'REVIEWED_RESPONSE_BODY_HEX'/g, (placeholder) => {
        bindings.push(parameters[placeholder]);
        return "?";
      });
    return db.prepare(sql).bind(...bindings).run();
  };

  test("HTTP-200 error envelopes are not cached; a recovered provider is retried and its empty result is shared", async () => {
    let requests = 0;
    await fixture({ format: "json", rejectJsonFields: fields }, async (mf, db) => {
      for (const field of fields) {
        const failure = await send(mf, "/" + field);
        assert.equal(failure.status, 503);
        assert.equal(failure.headers.get("x-gateway-cache-status"), null);
        assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache WHERE fetched_at IS NULL OR fill_token IS NOT NULL").first()).count, 0);
        assert.equal((await send(mf, "/" + field)).status, 200);
        assert.deepEqual(await (await send(mf, "/" + field)).json(), {});
      }
      assert.equal(requests, 6);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache").first()).count, 3);
    }, async (request) => {
      const field = new URL(request.url).pathname.slice(1);
      return Response.json(++requests % 2 ? { [field]: { errorCode: "WHOIS_03", msg: "Unable to retrieve whois record" } } : {});
    });
  });

  test("JSON rules reject malformed bodies independently of MIME type and release failed refreshes", async () => {
    let response = Response.json({ valid: true }), requests = 0;
    await fixture({ format: "json", rejectJsonFields: fields }, async (mf, db) => {
      assert.equal((await send(mf)).status, 200);
      for (const body of ["<html>unavailable</html>", "", new Uint8Array([255]), '{"error":"temporary"}']) {
        await db.prepare("UPDATE gateway_cache SET expires_at = 0").run();
        response = new Response(body, { headers: { "Content-Type": "application/json" } });
        assert.equal((await send(mf)).status, 503);
        assert.deepEqual(await db.prepare("SELECT expires_at, fill_token, fill_expires_at FROM gateway_cache").first(),
          { expires_at: 0, fill_token: null, fill_expires_at: 0 });
      }
      response = new Response('{"error":false,"ErrorMessage":null}', { headers: { "Content-Type": "text/plain" } });
      for (let index = 0; index < 2; index++) assert.equal((await send(mf)).status, 200);
      assert.equal(requests, 6);
    }, async () => { requests++; return response.clone(); });
  });

  test("request validation headers neither change server rules nor split or invalidate a fresh snapshot", async () => {
    let requests = 0;
    await fixture({ format: "json", rejectJsonFields: fields }, async (mf) => {
      let key;
      for (const value of ["valid", "error", "unrecognized"]) {
        const response = await send(mf, "/lookup", { "x-gateway-cache-reject-json-fields": value, "x-gateway-cache-validation": value });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { valid: true });
        key ??= response.headers.get("x-gateway-cache-key");
        assert.equal(response.headers.get("x-gateway-cache-key"), key);
      }
      assert.equal(requests, 1);
    }, async (request) => {
      assert.ok(!Array.from(request.headers.keys()).some((header) => header.startsWith("x-gateway-")));
      requests++;
      return Response.json({ valid: true });
    });
  });

  test("response rules preserve HEAD and bodyless successful statuses", async () => {
    let requests = 0;
    await fixture({ format: "json", rejectJsonFields: fields }, async (mf) => {
      for (const [path, method, status] of [["/head", "HEAD", 200], ["/204", "GET", 204], ["/205", "GET", 205]]) {
        for (let index = 0; index < 2; index++) {
          const response = await send(mf, path, {}, method);
          assert.equal(response.status, status);
          assert.equal(response.headers.get("x-gateway-cache-status"), "HIT");
          assert.equal(await response.text(), "");
        }
      }
      assert.equal(requests, 3);
    }, async (request) => {
      requests++;
      return new Response(null, { status: request.method === "HEAD" ? 200 : Number(new URL(request.url).pathname.slice(1)) });
    });
  });

  test("response rules do not alter the live proxy", async () => {
    let requests = 0;
    await fixture({ format: "json", rejectJsonFields: fields }, async (mf, db) => {
      for (let index = 0; index < 2; index++) {
        const response = await mf.dispatchFetch("https://gateway.example/lookup", { headers: {
          "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey,
          "x-gateway-service-host": "api.example.com", "x-gateway-service-auth-type": "QUERY", "x-gateway-service-auth-key": "apiKey",
        } });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { error: "temporary" });
        assert.equal(response.headers.get("x-gateway-cache-status"), null);
      }
      assert.equal(requests, 2);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache").first()).count, 0);
    }, async () => { requests++; return Response.json({ error: "temporary" }); });
  });

  test("base64 rules reject JSON errors and invalid image data while preserving raw and data-URL responses", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=";
    let body, requests = 0;
    await fixture({ format: "base64", rejectJsonFields: fields, decodedPrefix: "iVBORw0KGgo=" }, async (mf, db) => {
      for (body of ['{"ErrorMessage":{"msg":"temporary"}}', "<html>failure</html>", "", btoa("wrong image"), new Uint8Array([255])]) {
        assert.equal((await send(mf)).status, 503);
        assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache").first()).count, 0);
      }
      for (body of [png, "data:image/png;base64," + png]) {
        const path = body === png ? "/raw" : "/data-url";
        for (let index = 0; index < 2; index++) {
          const response = await send(mf, path);
          assert.equal(response.status, 200);
          assert.equal(await response.text(), body);
        }
      }
      assert.equal(requests, 7);
    }, async () => { requests++; return new Response(body, { headers: { "Content-Type": "text/plain" } }); });
  });

  test("invalid server validation configuration fails before lookup dispatch", async () => {
    let requests = 0;
    for (const policy of [null, [], {}, { format: "unknown" }, { format: "json", rejectJsonFields: "error" },
      { format: "json", decodedPrefix: "YWJj" }, { format: "base64", decodedPrefix: "invalid!" }, { format: "json", typo: true }]) {
      await fixture(policy, async (mf) => { assert.equal((await send(mf)).status, 503); }, async () => { requests++; return Response.json({}); });
    }
    assert.equal(requests, 0);
  });

  test("production WhoisXML and Web Risk services declare server-owned response rules, including screenshot magic bytes", async () => {
    const config = await readFile("wrangler.toml", "utf8");
    const services = JSON.parse(config.match(/^GATEWAY_SERVICES = '(.*)'$/m)[1]);
    for (const [id, service] of Object.entries(services)) {
      if (id !== "google-web-risk" && !id.startsWith("whoisxml")) continue;
      const policy = service.cacheValidation;
      assert.ok(policy, id);
      assert.deepEqual(policy.rejectJsonFields, id === "google-web-risk" ? ["error"] : fields);
      assert.equal(policy.format, id === "whoisxml-website-screenshot" ? "base64" : "json");
    }
    assert.equal(services["whoisxml-website-screenshot"].cacheValidation.decodedPrefix, "iVBORw0KGgo=");
  });

  test("rollout cleanup preserves valid snapshots and fills changed since inspection, including same-second refreshes", async () => {
    await fixture({ format: "json", rejectJsonFields: fields }, async (_mf, db) => {
      const now = Math.floor(Date.now() / 1000);
      for (const [key, body, lease] of [
        ["error", '{"ErrorMessage":{"msg":"temporary"}}', 0],
        ["valid", '{"valid":true}', 0], ["false", '{"error":false}', 0],
        ["null", '{"error":null}', 0], ["binary", "not JSON", 0],
        ["active", '{"error":"temporary"}', now + 120],
        ["refreshed", '{"error":"temporary"}', 0],
        ["claimed", '{"error":"temporary"}', 0],
      ]) {
        const bytes = new TextEncoder().encode(body);
        await db.prepare("INSERT INTO gateway_cache (cache_key, fetched_at, expires_at, body_size, fill_expires_at) VALUES (?, ?, ?, ?, ?)")
          .bind(key, now, now + Number(ttl), bytes.length, lease).run();
        await db.prepare("INSERT INTO gateway_cache_chunks (cache_key, part, body) VALUES (?, 0, ?)").bind(key, bytes).run();
      }
      // A partial JSON document must never be interpreted as a complete error.
      await db.prepare("UPDATE gateway_cache SET body_size = body_size + 10 WHERE cache_key = 'null'").run();
      const inspection = await readFile("scripts/inspect-cache-errors.sql", "utf8");
      const result = await db.prepare(inspection).all();
      assert.deepEqual(result.results.map((row) => row.cache_key).sort(), ["claimed", "error", "refreshed"]);
      const refreshed = new TextEncoder().encode('{"valid":true}');
      // Keep both timestamps identical to those inspected: timestamps alone
      // cannot distinguish multiple responses committed in the same second.
      await db.batch([
        db.prepare("UPDATE gateway_cache SET body_size = ? WHERE cache_key = 'refreshed'").bind(refreshed.length),
        db.prepare("UPDATE gateway_cache_chunks SET body = ? WHERE cache_key = 'refreshed'").bind(refreshed),
        db.prepare("UPDATE gateway_cache SET fill_token = 'new-owner', fill_expires_at = ? WHERE cache_key = 'claimed'").bind(now + 120),
      ]);
      for (const row of result.results) {
        await deleteReviewedSnapshot(db, row);
      }
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache").first()).count, 7);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache_chunks WHERE cache_key = 'error'").first()).count, 0);
      assert.equal((await db.prepare("SELECT CAST(body AS TEXT) AS body FROM gateway_cache_chunks WHERE cache_key = 'refreshed'").first()).body, '{"valid":true}');
      assert.equal((await db.prepare("SELECT fill_token FROM gateway_cache WHERE cache_key = 'claimed'").first()).fill_token, "new-owner");
    });
  });

  test("cleanup after a normal refresh retains the successful snapshot without another upstream lookup", async () => {
    let requests = 0;
    await fixture({ format: "json", rejectJsonFields: fields }, async (mf, db) => {
      const initial = await send(mf);
      assert.equal(initial.status, 200);
      const key = initial.headers.get("x-gateway-cache-key");
      assert.deepEqual(await initial.json(), { version: 1 });

      // Emulate an expired HTTP-200 error saved by a pre-validation gateway.
      const error = new TextEncoder().encode('{"error":"temporary"}');
      await db.batch([
        db.prepare("UPDATE gateway_cache SET fetched_at = unixepoch() - 604860, expires_at = unixepoch() - 60, body_size = ? WHERE cache_key = ?").bind(error.length, key),
        db.prepare("UPDATE gateway_cache_chunks SET body = ? WHERE cache_key = ? AND part = 0").bind(error, key),
      ]);
      const inspection = await db.prepare(await readFile("scripts/inspect-cache-errors.sql", "utf8")).all();
      assert.equal(inspection.results.length, 1);
      const inspected = inspection.results[0];
      assert.equal(inspected.cache_key, key);

      assert.deepEqual(await (await send(mf)).json(), { version: 2 });
      await deleteReviewedSnapshot(db, inspected);
      const next = await send(mf);
      assert.equal(next.status, 200);
      assert.deepEqual(await next.json(), { version: 2 });
      assert.equal(requests, 2);
    }, async () => Response.json({ version: ++requests }));
  });
}
