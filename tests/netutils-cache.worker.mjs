import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const TTL = 7 * 24 * 60 * 60;
const targets = ["https://zac.gorak.us/", "https://zac.gorak.us/ios", "https://google.com/", "https://apple.com/", "https://amazon.com/"];
const tools = ["1", "26", "20", "29", "21", "8", "webRisk", ...[
  "domain-availability", "reverse-ip", "reverse-mx", "reverse-ns", "reverse-dns", "reverse-whois", "subdomains", "domains-subdomains-discovery", "ip-netblocks", "ssl-certificates", "threat-intelligence", "website-screenshot", "domain-info", "vpn-proxy-detection", "techrecon", "bulk-registration-risk",
].map((tool) => "whoisxml-" + tool)];
const hosts = ["www.whoisxmlapi.com", "www.whoisxmlapi.com", "domain-reputation.whoisxmlapi.com", "website-contacts.whoisxmlapi.com", "website-categorization.whoisxmlapi.com", "ip-geolocation.whoisxmlapi.com", "webrisk.googleapis.com", ...tools.slice(7).map((tool) => tool.replace("whoisxml-", "") + ".whoisxmlapi.com")];

export function registerCacheTests(withWorker, developerKey) {
  async function fixture(run, upstream) {
    const config = await readFile("wrangler.toml", "utf8");
    const bindings = Object.fromEntries(["GATEWAY_APPS", "GATEWAY_SERVICES", "GATEWAY_KEY_ALIASES"].map((name) => [name, config.match(new RegExp(`^${name} = '(.*)'$`, "m"))[1]]));
    await withWorker({
      ...bindings, ...Object.fromEntries(hosts.map((host) => [host.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase() + "_API_KEY", "host-fixture"])), WWW_WHOISXMLAPI_COM_API_KEY: "whois-fixture", WEBRISK_GOOGLEAPIS_COM_API_KEY: "web-risk-fixture",
      APP_ATTEST_APPS: JSON.stringify({ netutils: { appleAppIds: ["TEAM123456.com.example.netutils"], audiences: ["gateway"] } }),
      APP_ATTEST_DEVELOPER_KEYS: JSON.stringify({ netutils: [developerKey] }),
    }, run, true, undefined, upstream);
  }
  const send = (mf, tool = "1", target = targets[0], extra = {}) => mf.dispatchFetch(`https://gateway.example/_gateway/netutils-cache/v1/lookup?${new URLSearchParams({ tool, target })}`, {
    headers: { "x-gateway-app-id": "netutils", "x-gateway-developer-key": developerKey,
      "x-gateway-service-host": hosts[tools.indexOf(tool)] ?? hosts[0],
      "x-gateway-service-auth-type": "QUERY", "x-gateway-service-auth-key": tool === "webRisk" ? "key" : "apiKey", ...extra },
  });

  test("free cache shares one stored result for seven days and refills only after expiry", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      const capability = await mf.dispatchFetch("https://gateway.example/_gateway/netutils-cache/v1");
      assert.equal(capability.status, 204);
      assert.equal(capability.headers.get("x-netutils-cache-protocol"), "1");
      for (const target of [targets[0], "https://ZAC.GORAK.US:443", "https://zac.gorak.us"]) {
        const response = await send(mf, "1", target);
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal(response.headers.get("x-netutils-cache"), "hit");
        assert.equal(response.headers.get("x-netutils-cache-target"), targets[0]);
        assert.equal(Number(response.headers.get("x-netutils-cache-expires")) - Number(response.headers.get("x-netutils-cache-fetched")), TTL);
        assert.equal(response.headers.get("set-cookie"), null);
        assert.deepEqual(await response.json(), { version: 1 });
      }
      assert.equal(requests, 1);
      await db.prepare("UPDATE netutils_free_cache SET expires_at = 0, next_attempt_at = 0").run();
      const refreshed = await send(mf);
      assert.deepEqual(await refreshed.json(), { version: 2 });
      assert.equal(requests, 2);
    }, async () => new Response(JSON.stringify({ version: ++requests }), { headers: { "set-cookie": "private=never-share" } }));
  });

  test("all 23 tools support the five exact targets with server-owned parameters", async () => {
    const requests = [];
    await fixture(async (mf) => {
      for (const target of targets) for (const tool of tools) {
        const response = await send(mf, tool, target);
        assert.equal(response.status, 200, `${tool} ${target}: ${await response.clone().text()}`);
        await response.arrayBuffer();
      }
      const paid = requests.filter((request) => new URL(request.url).host !== "cloudflare-dns.com");
      assert.equal(paid.length, tools.length * targets.length);
      const screenshot = paid.filter((request) => new URL(request.url).host.startsWith("website-screenshot."));
      assert.deepEqual(screenshot.map((request) => new URL(request.url).searchParams.get("url")), targets);
      assert.ok(paid.every((request) => !Object.keys(request.headers).some((header) => header.startsWith("x-gateway-"))));
      const reverse = paid.find((request) => new URL(request.url).host.startsWith("reverse-ip."));
      assert.equal(new URL(reverse.url).searchParams.get("ip"), "192.0.2.1");
      const discovery = paid.find((request) => new URL(request.url).host.startsWith("domains-subdomains-discovery."));
      assert.deepEqual(JSON.parse(discovery.body).subdomains, { include: ["*"] });
    }, async (request) => {
      requests.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
      const host = new URL(request.url).host;
      if (host === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "192.0.2.1" }] });
      if (host.startsWith("website-screenshot.")) return new Response("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB");
      return Response.json({ result: "fixture" });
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
    }, async () => { requests++; await new Promise((resolve) => setTimeout(resolve, 30)); return Response.json({ result: "one" }); });
  });

  test("free cache rejects unlisted targets, wrong tools, personal keys, and unverified requests without upstream work", async () => {
    let requests = 0;
    await fixture(async (mf) => {
      for (const target of ["https://google.com/path", "https://www.google.com/", "http://google.com/", "https://google.com/?q=1", "https://google.com/#fragment", "https://user@google.com/", "https://zac.gorak.us/ios/", "https://example.com/", "https://google.com:8443/"]) {
        assert.equal((await send(mf, "1", target)).status, 400, target);
      }
      assert.equal((await send(mf, "unknown")).status, 400);
      assert.equal((await send(mf, "1", targets[0], { "x-gateway-service-host": "webrisk.googleapis.com" })).status, 400);
      assert.equal((await send(mf, "1", targets[0], { "x-gateway-service-token": "personal-key" })).status, 401);
      assert.equal((await send(mf, "1", targets[0], { "x-gateway-developer-key": "invalid" })).status, 401);
      assert.equal(requests, 0);
    }, async () => { requests++; return Response.json({ result: true }); });
  });

  test("provider errors and malformed responses never become hits or trigger repeated paid retries", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      for (const target of targets.slice(0, 4)) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await send(mf, "1", target);
          assert.equal(response.status, 503);
          assert.equal(response.headers.get("x-netutils-cache"), null);
        }
      }
      assert.equal(requests, 4);
      assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM netutils_free_cache_chunks").first()).count, 0);
    }, async () => [new Response("offline", { status: 503 }), Response.json({ ErrorMessage: { msg: "bad" } }), new Response("not JSON"), Response.json({ error: "quota" })][requests++]);
  });

  test("cache storage failure cannot fall back to the live proxy", async () => {
    let requests = 0;
    await fixture(async (mf, db) => {
      await db.prepare("DROP TABLE netutils_free_cache_chunks").run();
      assert.equal((await send(mf)).status, 503);
      assert.equal(requests, 0);
    }, async () => { requests++; return Response.json({ result: true }); });
  });

  test("large cached payloads round-trip across D1 chunks", async () => {
    let requests = 0;
    const result = { payload: "x".repeat(2_100_000) };
    await fixture(async (mf) => {
      for (let index = 0; index < 2; index++) {
        const response = await send(mf);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), result);
      }
      assert.equal(requests, 1);
    }, async () => { requests++; return Response.json(result); });
  });
}
