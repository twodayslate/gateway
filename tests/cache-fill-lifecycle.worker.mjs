import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

// Exercise the cache handler with a controlled execution context and a real D1
// database. Inject its upstream fetch without changing the process-wide fetch.
const helper = await build({
  stdin: { contents: 'export { cachedResponse } from "./src/request_cache";', resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
  define: { fetch: "cacheTestFetch", "Date.now": "cacheTestNow" },
  banner: { js: "let cacheTestFetch; let cacheTestNow = Date.now; export const setUpstream = value => { cacheTestFetch = value; }; export const setClock = value => { cacheTestNow = value; };" },
});
const { cachedResponse, setUpstream, setClock } = await import(`data:text/javascript;base64,${Buffer.from(helper.outputFiles[0].text).toString("base64")}`);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

export function registerCacheLifecycleTests(fixture, developerKey, ttl) {
  test("server validation changes apply only to new fills and preserve the existing cache identity", async () => {
    await fixture(async (_mf, db) => {
      let requests = 0;
      const policy = { service: { cacheValidation: { format: "json", rejectJsonFields: ["error"] } } };
      setUpstream(async () => { requests++; return Response.json({ valid: true }); });
      const context = {
        env: { DB: db },
        get: (name) => name === "authentication" ? { appId: "one", serviceId: "lookup" } : policy,
        executionCtx: { waitUntil() {} },
        json: (value, status, headers) => Response.json(value, { status, headers }),
      };
      const request = () => new Request("https://api.example.com/lookup?key=upstream-token");
      const first = await cachedResponse(context, request(), ttl);
      assert.equal(first.status, 200);
      policy.service.cacheValidation.rejectJsonFields = ["valid"];
      const hit = await cachedResponse(context, request(), ttl);
      assert.equal(hit.status, 200);
      assert.equal(hit.headers.get("x-gateway-cache-key"), first.headers.get("x-gateway-cache-key"));
      assert.deepEqual(await hit.json(), { valid: true });
      assert.equal(requests, 1);
      await db.prepare("UPDATE gateway_cache SET expires_at = 0").run();
      assert.equal((await cachedResponse(context, request(), ttl)).status, 503);
      assert.equal(requests, 2);
      assert.equal((await db.prepare("SELECT fill_token FROM gateway_cache").first()).fill_token, null);
    });
  });

  test("a snapshot expiring during a database read is refreshed at the expiry boundary", async () => {
    for (const elapsed of [999, 1000, 1001]) {
      let now = Math.floor(Date.now() / 1000) * 1000;
      let requests = 0;
      const background = [];
      setClock(() => now);
      setUpstream(async () => Response.json({ version: ++requests }));
      try {
        await fixture(async (_mf, db) => {
          const context = {
            env: { DB: db },
            get: () => ({ appId: "one", serviceId: "lookup" }),
            executionCtx: { waitUntil(promise) { background.push(promise); } },
            json: (value, status, headers) => Response.json(value, { status, headers }),
          };
          const request = () => new Request("https://api.example.com/lookup?key=upstream-token");
          assert.deepEqual(await (await cachedResponse(context, request(), ttl)).json(), { version: 1 });
          now += ttl * 1000 - 1000;
          let delayed = false;
          context.env.DB = {
            prepare: db.prepare.bind(db),
            async batch(statements) {
              const result = await db.batch(statements);
              // Advance only this handler's clock while the snapshot read is in
              // flight, without sleeping or changing the process-wide clock.
              if (!delayed) { delayed = true; now += elapsed; }
              return result;
            },
          };
          const response = await cachedResponse(context, request(), ttl);
          const version = elapsed < 1000 ? 1 : 2;
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("x-gateway-cache-status"), "HIT");
          assert.deepEqual(await response.json(), { version }, `Database read crosses expiry by ${elapsed - 1000}ms`);
          assert.ok(Number(response.headers.get("x-gateway-cache-expires-at")) * 1000 > now);
          assert.deepEqual(await (await cachedResponse(context, request(), ttl)).json(), { version });
          assert.equal(requests, version, "Reuse fresh data and perform exactly one refresh when it expires");
          await Promise.all(background);
        });
      } finally { setClock(Date.now); }
    }
  });

  test("a disconnected caller's background task covers response reading and the cache commit", { timeout: 5000 }, async () => {
    await fixture(async (_mf, db) => {
      const started = deferred(), headers = deferred(), bodyStarted = deferred();
      const committing = deferred(), allowCommit = deferred();
      const background = [];
      const commitStatements = new WeakSet();
      const controller = new AbortController();
      let body, dispatchedSignal, bodyClosed = false, requests = 0;
      setUpstream(async (request) => {
        requests++;
        dispatchedSignal = request.signal;
        started.resolve();
        await headers.promise;
        return new Response(new ReadableStream({ start(value) { body = value; bodyStarted.resolve(); } }));
      });
      const context = {
        env: { DB: {
          prepare(sql) {
            return { bind(...values) {
              const statement = db.prepare(sql).bind(...values);
              if (sql.startsWith("UPDATE gateway_cache SET fetched_at")) commitStatements.add(statement);
              return statement;
            } };
          },
          async batch(statements) {
            if (statements.some((statement) => commitStatements.has(statement))) {
              committing.resolve();
              await allowCommit.promise;
            }
            return db.batch(statements);
          },
        } },
        get: () => ({ appId: "one", serviceId: "lookup" }),
        executionCtx: { waitUntil(promise) { background.push(promise); } },
        json: (value, status, responseHeaders) => Response.json(value, { status, headers: responseHeaders }),
      };
      const request = (signal) => new Request("https://api.example.com/lookup?key=upstream-token", { signal });
      const response = cachedResponse(context, request(controller.signal), ttl);
      try {
        await started.promise;
        assert.equal(background.length, 1, "Register the fill before the caller can disconnect");
        let finished = false;
        background[0].then(() => { finished = true; });
        controller.abort();
        assert.equal(dispatchedSignal.aborted, false, "The shared lookup must not inherit the caller's abort signal");
        headers.resolve();
        await bodyStarted.promise;
        assert.equal(finished, false, "Receiving response headers must not finish background work");
        body.enqueue(new TextEncoder().encode('{"version":1}'));
        body.close();
        bodyClosed = true;
        await committing.promise;
        await Promise.resolve();
        assert.equal(finished, false, "Reading the body must not finish background work before persistence");
        assert.equal((await db.prepare("SELECT fetched_at FROM gateway_cache").first()).fetched_at, null);
        allowCommit.resolve();
        await background[0];
        const saved = await db.prepare("SELECT fetched_at, expires_at, fill_token, fill_expires_at FROM gateway_cache").first();
        assert.ok(saved.fetched_at);
        assert.equal(saved.expires_at - saved.fetched_at, ttl);
        assert.equal(saved.fill_token, null);
        assert.equal(saved.fill_expires_at, 0);
        assert.deepEqual(await (await response).json(), { version: 1 });
        assert.deepEqual(await (await cachedResponse(context, request(), ttl)).json(), { version: 1 });
        assert.equal(requests, 1);
      } finally {
        headers.resolve();
        await bodyStarted.promise;
        if (!bodyClosed) body.close();
        allowCommit.resolve();
        await response;
        await Promise.all(background);
      }
    });
  });

  test("after an HTTP caller disconnects, a later installation reuses its completed cache fill", { timeout: 5000 }, async () => {
    const started = deferred(), complete = deferred();
    let requests = 0;
    await fixture(async (mf, db) => {
      const url = new URL("/lookup?query=disconnect", await mf.ready);
      const headers = (installation) => ({
        "x-gateway-app-id": "one", "x-gateway-developer-key": developerKey,
        "x-gateway-service-host": "api.example.com", "x-gateway-service-auth-type": "QUERY",
        "x-gateway-service-auth-key": "key", "x-gateway-cache-ttl": String(ttl),
        "x-gateway-identifier-for-vendor": installation,
      });
      const controller = new AbortController();
      const first = fetch(url, { signal: controller.signal, headers: headers("first-installation") }).catch((error) => error);
      try {
        await started.promise;
        controller.abort();
        assert.equal((await first).name, "AbortError");
        complete.resolve();
        let snapshot;
        for (let attempt = 0; attempt < 200; attempt++) {
          snapshot = await db.prepare("SELECT fetched_at, expires_at FROM gateway_cache WHERE fetched_at IS NOT NULL").first();
          if (snapshot) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(snapshot, "The fill should persist its result after the HTTP caller leaves");
        assert.equal(snapshot.expires_at - snapshot.fetched_at, ttl);
        const next = await fetch(url, { headers: headers("second-installation") });
        assert.equal(next.status, 200);
        assert.equal(next.headers.get("x-gateway-cache-status"), "HIT");
        assert.deepEqual(await next.json(), { version: 1 });
        assert.equal(requests, 1, "The next installation must not dispatch another upstream lookup");
      } finally { controller.abort(); complete.resolve(); await first; }
    }, async () => { requests++; started.resolve(); await complete.promise; return Response.json({ version: requests }); });
  });
}
