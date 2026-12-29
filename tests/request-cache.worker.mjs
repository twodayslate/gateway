import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCacheLifecycleTests } from "./cache-fill-lifecycle.worker.mjs";

const TTL = 90 * 24 * 60 * 60;

export function registerCacheTests(withWorker, developerKey) {
  const services = { lookup: { host: "api.example.com", authMode: "enforce" }, other: { host: "other.example.com", authMode: "enforce" } };
  const apps = { one: { services: Object.keys(services) }, two: { services: Object.keys(services) } };
  async function fixture(run, upstream) {
    await withWorker({
      GATEWAY_APPS: JSON.stringify(apps), GATEWAY_SERVICES: JSON.stringify(services),
      OTHER_EXAMPLE_COM_API_KEY: "other-fixture-token",
      APP_ATTEST_APPS: JSON.stringify(Object.fromEntries(Object.entries(apps).map(([id, app]) => [id, { ...app, appleAppIds: [`TEAM123456.com.example.${id}`], audiences: ["gateway"] }]))),
      APP_ATTEST_DEVELOPER_KEYS: JSON.stringify({ one: [developerKey], two: [developerKey] }),
    }, run, true, undefined, upstream);
  }
  const send = (mf, { path = "/lookup?query=hello", ttl = String(TTL), method = "GET", body, headers = {} } = {}) => mf.dispatchFetch(`https://gateway.example${path}`, {
    method, ...(body === undefined ? {} : { body }), headers: {
      "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey,
      "x-gateway-service-host": "api.example.com", "x-gateway-service-auth-type": "QUERY", "x-gateway-service-auth-key": "key",
      ...(ttl === null ? {} : { "x-gateway-cache-ttl": ttl }), ...headers,
    },
  });

  registerCacheLifecycleTests(fixture, developerKey, TTL);

  test("a cache miss runs the lookup and saves the result for later callers", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      const capability = await mf.dispatchFetch("https://gateway.example/_gateway/cache");
      assert.equal(capability.status, 204);
      assert.equal(capability.headers.get("x-gateway-cache-version"), "2");
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache").first()).count, 0);
      for (let index = 0; index < 3; index++) {
        const response = await send(mf, { headers: { "x-gateway-identifier-for-vendor": `installation-${index}` } });
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal(response.headers.get("x-gateway-cache-status"), "HIT");
        assert.equal(Number(response.headers.get("x-gateway-cache-expires-at")) - Number(response.headers.get("x-gateway-cache-fetched-at")), TTL);
        assert.match(response.headers.get("x-gateway-cache-key"), /^[a-f0-9]{64}$/);
        assert.equal(response.headers.get("set-cookie"), null);
        assert.equal(response.headers.get("x-provider-result"), "preserved");
        assert.equal(response.headers.get("x-gateway-dispatch"), "upstream");
        assert.deepEqual(await response.json(), { version: 1 });
        const snapshot = await db.prepare("SELECT fetched_at, expires_at, body_size FROM gateway_cache").first();
        assert.ok(snapshot.fetched_at, "The first caller must receive the lookup after its cache entry is saved");
        assert.equal(snapshot.expires_at - snapshot.fetched_at, TTL);
        assert.ok(snapshot.body_size > 0);
        assert.equal(requests, 1, "Later installations must reuse the first caller's lookup");
      }
      assert.equal(requests, 1);
      await db.prepare("UPDATE gateway_cache SET expires_at = 0").run();
      assert.deepEqual(await (await send(mf)).json(), { version: 2 });
      assert.equal(requests, 2);
      const stored = await db.prepare("SELECT cache_key FROM gateway_cache").first();
      assert.equal(stored.cache_key.includes("upstream-token"), false);
    }, async (request) => {
      assert.equal(new URL(request.url).pathname, "/lookup");
      assert.equal(new URL(request.url).searchParams.get("query"), "hello");
      assert.equal(new URL(request.url).searchParams.get("key"), "upstream-token");
      assert.ok(!Array.from(request.headers.keys()).some((name) => name.startsWith("x-gateway-")));
      return Response.json({ version: ++requests }, { headers: { "set-cookie": "private=never-share", "x-provider-result": "preserved", "x-gateway-dispatch": "not-forwarded" } });
    });
  });

  test("requests without the header stay live and invalid cache options never dispatch upstream", async () => {
    let requests = 0;
    await fixture(async (mf) => {
      for (let index = 1; index <= 2; index++) {
        const response = await send(mf, { ttl: null });
        assert.equal(response.headers.get("x-gateway-cache-status"), null);
        assert.deepEqual(await response.json(), { version: index });
      }
      for (const ttl of ["0", "-1", "1.5", "7 days", "7776001", "999999999999999999999", "60, 60", ""]) assert.equal((await send(mf, { ttl })).status, 400, ttl);
      assert.equal((await send(mf, { method: "PUT", body: "update" })).status, 400);
      assert.equal((await send(mf, { method: "POST", body: "x".repeat(1_048_577) })).status, 400);
      assert.equal(requests, 2);
    }, async () => Response.json({ version: ++requests }));
  });

  test("cache identity includes URL, method, body, headers, TTL, credentials, service, and app", async () => {
    let requests = 0;
    await fixture(async (mf) => {
      const variants = [
        {}, { path: "/another?query=hello" }, { path: "/lookup?query=other" },
        { method: "POST", body: "first" }, { method: "POST", body: "second" },
        { headers: { Accept: "text/plain" } }, { ttl: "60" },
        { headers: { "x-gateway-service-token": "personal-one" } },
        { headers: { "x-gateway-service-token": "personal-two" } },
        { headers: { "x-gateway-service-host": "other.example.com" } },
        { headers: { "x-gateway-app-id": "two" } },
        { headers: { Cookie: "session=one" } }, { headers: { Cookie: "session=two" } },
      ];
      for (const [index, variant] of variants.entries()) {
        for (let repeat = 0; repeat < 2; repeat++) assert.deepEqual(await (await send(mf, variant)).json(), { version: index + 1 });
      }
      assert.equal(requests, variants.length);
    }, async () => Response.json({ version: ++requests }));
  });

  test("edge ingress metadata does not split cached application requests", async () => {
    let requests = 0;
    await fixture(async (mf) => {
      for (const ip of ["192.0.2.1", "192.0.2.2"]) {
        assert.equal((await send(mf, { headers: { "cf-connecting-ip": ip, "cf-ray": ip, "x-forwarded-for": ip } })).status, 200);
      }
      assert.equal(requests, 1);
    }, async (request) => {
      assert.equal(request.headers.get("x-forwarded-for"), null);
      requests++;
      return Response.json({ result: true });
    });
  });

  test("simultaneous cache misses have a single global refill attempt", async () => {
    let requests = 0;
    await fixture(async (mf) => {
      const responses = await Promise.all(Array.from({ length: 12 }, () => send(mf)));
      assert.ok(responses.some((response) => response.status === 200));
      assert.ok(responses.every((response) => [200, 503].includes(response.status)));
      assert.equal((await send(mf)).status, 200);
      assert.equal(requests, 1);
    }, async () => { requests++; await new Promise((resolve) => setTimeout(resolve, 30)); return Response.json({ result: true }); });
  });

  test("cached requests still require the normal service authorization", async () => {
    let requests = 0;
    await fixture(async (mf) => {
      assert.equal((await send(mf, { headers: { "x-gateway-developer-key": "invalid" } })).status, 401);
      assert.equal((await send(mf, { headers: { "x-gateway-app-id": "unknown" } })).status, 401);
      assert.equal(requests, 0);
    }, async () => { requests++; return Response.json({ result: true }); });
  });

  test("a short TTL cannot start another upstream fill while the first is running", async () => {
    let requests = 0;
    let started;
    const upstreamStarted = new Promise((resolve) => { started = resolve; });
    let release;
    const complete = new Promise((resolve) => { release = resolve; });
    await fixture(async (mf) => {
      const first = send(mf, { ttl: "1" });
      await upstreamStarted;
      await new Promise((resolve) => setTimeout(resolve, 1100));
      try {
        assert.equal((await send(mf, { ttl: "1" })).status, 503);
        assert.equal(requests, 1);
      } finally { release(); }
      assert.equal((await first).status, 200);
      assert.equal((await send(mf, { ttl: "1" })).status, 200);
      assert.equal(requests, 1);
    }, async () => {
      requests++;
      started();
      await complete;
      return Response.json({ result: true });
    });
  });

  test("upstream failures are not cached and the next request can retry", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      const response = await send(mf);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("x-gateway-cache-status"), null);
      assert.equal(requests, 1);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache_chunks").first()).count, 0);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache").first()).count, 0);
      for (let repeat = 0; repeat < 2; repeat++) {
        const retried = await send(mf);
        assert.equal(retried.status, 200);
        assert.deepEqual(await retried.json(), { result: true });
      }
      assert.equal(requests, 2, "The retry should save a successful result for later callers");
    }, async () => ++requests === 1 ? new Response("offline", { status: 503 }) : Response.json({ result: true }));
  });

  test("a failed cache write releases the fill so another request can save a successful lookup", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      await db.prepare("CREATE TRIGGER fail_cache_write BEFORE INSERT ON gateway_cache_chunks BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END").run();
      assert.equal((await send(mf)).status, 503);
      assert.equal(requests, 1);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache_chunks").first()).count, 0);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM gateway_cache").first()).count, 0);
      await db.prepare("DROP TRIGGER fail_cache_write").run();
      for (let repeat = 0; repeat < 2; repeat++) assert.deepEqual(await (await send(mf)).json(), { version: 2 });
      assert.equal(requests, 2);
    }, async () => Response.json({ version: ++requests }));
  });

  test("a failed refresh neither serves expired data nor extends its lifetime", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      assert.deepEqual(await (await send(mf)).json(), { version: 1 });
      await db.prepare("UPDATE gateway_cache SET expires_at = 0").run();
      const failure = await send(mf);
      assert.equal(failure.status, 503);
      assert.equal(failure.headers.get("x-gateway-cache-status"), null);
      const expired = await db.prepare("SELECT expires_at, fill_token, fill_expires_at FROM gateway_cache").first();
      assert.deepEqual(expired, { expires_at: 0, fill_token: null, fill_expires_at: 0 });
      for (let repeat = 0; repeat < 2; repeat++) assert.deepEqual(await (await send(mf)).json(), { version: 3 });
      assert.equal(requests, 3);
    }, async () => ++requests === 2 ? new Response("offline", { status: 502 }) : Response.json({ version: requests }));
  });

  test("late success or failure from an expired fill cannot overwrite or unlock its replacement", async () => {
    for (const failed of [false, true]) {
      let requests = 0;
      const starts = [], releases = [];
      const started = [0, 1].map((index) => new Promise((resolve) => { starts[index] = resolve; }));
      const results = [0, 1].map((index) => new Promise((resolve) => { releases[index] = resolve; }));
      await fixture(async (mf, db) => {
        const first = send(mf);
        await started[0];
        const original = await db.prepare("SELECT fill_expires_at FROM gateway_cache").first();
        assert.ok(original.fill_expires_at <= Math.floor(Date.now() / 1000) + 120,
          "An interrupted fill must not block retries for the seven-day cache TTL");
        await db.prepare("UPDATE gateway_cache SET fill_expires_at = 0").run();
        const replacement = send(mf);
        await started[1];
        const owner = await db.prepare("SELECT fill_token FROM gateway_cache").first();
        try {
          releases[0]();
          assert.equal((await first).status, 503);
          assert.deepEqual(await db.prepare("SELECT fill_token FROM gateway_cache").first(), owner);
          assert.equal((await send(mf)).status, 503);
          assert.equal(requests, 2, "An old owner cannot let another lookup bypass its replacement's lock");
        } finally { releases[0](); releases[1](); }
        assert.deepEqual(await (await replacement).json(), { version: 2 });
        assert.deepEqual(await (await send(mf)).json(), { version: 2 });
        assert.equal(requests, 2);
      }, async () => {
        const index = requests++;
        starts[index]();
        await results[index];
        return index === 0 && failed ? new Response("offline", { status: 503 }) : Response.json({ version: index + 1 });
      });
    }
  });

  test("cache storage failure cannot fall back to the live proxy", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      await db.prepare("DROP TABLE gateway_cache_chunks").run();
      assert.equal((await send(mf)).status, 503);
      assert.equal(requests, 0);
    }, async () => { requests++; return Response.json({ result: true }); });
  });

  test("generic caching preserves binary bodies, status codes, empty responses, and large payloads", async () => {
    let requests = 0;
    const large = new Uint8Array(2_100_000).fill(137);
    await fixture(async (mf) => {
      for (let repeat = 0; repeat < 2; repeat++) {
        const binary = await send(mf, { path: "/binary" });
        assert.equal(binary.status, 203);
        assert.equal(binary.headers.get("content-type"), "application/octet-stream");
        assert.deepEqual(new Uint8Array(await binary.arrayBuffer()), large);
        const empty = await send(mf, { path: "/empty" });
        assert.equal(empty.status, 204);
        assert.equal(await empty.text(), "");
      }
      assert.equal(requests, 2);
    }, async (request) => {
      requests++;
      return new URL(request.url).pathname === "/empty" ? new Response(null, { status: 204 }) : new Response(large, { status: 203, headers: { "content-type": "application/octet-stream" } });
    });
  });
}
