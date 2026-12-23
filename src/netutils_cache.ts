import { AppContext } from "./bindings";
import { CACHE_TTL_SECONDS, cachedLookup, cacheTarget, cacheUpstreamRequest } from "./netutils_cache_targets";

export const CACHE_ROUTE = "/_gateway/netutils-cache/v1/lookup";
const CHUNK_SIZE = 512 * 1024;
const MAX_BODY_SIZE = 8 * 1024 * 1024;
type Snapshot = { fetched_at: number; expires_at: number; content_type: string; body_size: number };

async function storedResponse(db: D1Database, key: string, target: string, now: number): Promise<Response | undefined> {
  // A single transaction reads metadata and body from the same cache version.
  const [metadata, chunks] = await db.batch([
    db.prepare("SELECT fetched_at, expires_at, content_type, body_size FROM netutils_free_cache WHERE cache_key = ? AND expires_at > ?").bind(key, now),
    db.prepare("SELECT body FROM netutils_free_cache_chunks WHERE cache_key = ? ORDER BY part").bind(key),
  ]);
  const snapshot = metadata.results?.[0] as Snapshot | undefined;
  if (!snapshot) return;
  const body = new Uint8Array(snapshot.body_size);
  let offset = 0;
  for (const chunk of chunks.results ?? []) {
    const part = new Uint8Array((chunk as { body: ArrayBuffer }).body);
    body.set(part, offset);
    offset += part.length;
  }
  if (offset !== body.length || !body.length) throw new Error("Incomplete cached response");
  return new Response(body, { headers: {
    "Content-Type": snapshot.content_type, "Cache-Control": "no-store",
    "x-netutils-cache": "hit", "x-netutils-cache-target": target,
    "x-netutils-cache-expires": String(snapshot.expires_at),
    "x-netutils-cache-fetched": String(snapshot.fetched_at),
  } });
}

async function responseBody(response: Response, screenshot: boolean): Promise<Uint8Array> {
  if (!response.ok || !response.body) throw new Error("Provider lookup unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY_SIZE) throw new Error("Response exceeds cache capacity");
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  const text = new TextDecoder().decode(body);
  if (screenshot) {
    const base64 = text.trim().replace(/^data:image\/[^,]+,/, "");
    const image = atob(base64);
    if (!image.startsWith("\x89PNG\r\n\x1a\n")) throw new Error("Invalid screenshot");
  } else {
    const json = JSON.parse(text) as Record<string, unknown>;
    if (!json || typeof json !== "object" || [json.error, json.Error, json.ErrorMessage].some((item) => item != null && item !== false)) {
      throw new Error("Provider returned an error");
    }
  }
  return body;
}

export async function netutilsCache(context: AppContext): Promise<Response> {
  const url = new URL(context.req.url);
  const target = cacheTarget(url.searchParams.get("target") ?? "");
  const tool = url.searchParams.get("tool") ?? "";
  const lookup = target && cachedLookup(tool, target);
  if (!lookup || !target || lookup.host !== context.get("credentialPolicy").host || !["GET", "POST"].includes(context.req.method)) {
    return context.json({ error: "This target or tool is not available in the free cache." }, 400);
  }
  const authentication = context.get("authentication");
  if (!["netutils", "netutils-development"].includes(authentication.appId ?? "") || !context.get("credentialPolicy").authorized || context.req.header("x-gateway-service-token")) {
    return context.json({ error: "The free cache requires the verified NetUtils app and hosted credentials." }, 401);
  }
  const db = context.env.DB;
  const key = `${tool}|${target.href}`;
  const now = Math.floor(Date.now() / 1000);
  try {
    const hit = await storedResponse(db, key, target.href, now);
    if (hit) return hit;
    // This atomic claim is shared across regions and app installations. Even a
    // failed or interrupted fill consumes the attempt: never retry paid work in
    // response to repeated free requests within this seven-day budget window.
    const claim = await db.prepare(`INSERT INTO netutils_free_cache (cache_key, next_attempt_at) VALUES (?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET next_attempt_at = excluded.next_attempt_at
      WHERE netutils_free_cache.next_attempt_at <= ?`).bind(key, now + CACHE_TTL_SECONDS, now).run();
    if (claim.meta.changes) {
      const request = await cacheUpstreamRequest(lookup, target, context.get("token"));
      const response = await (fetch as typeof self.fetch)(request);
      const body = await responseBody(response, tool === "whoisxml-website-screenshot");
      const fetched = Math.floor(Date.now() / 1000);
      const statements = [
        db.prepare("UPDATE netutils_free_cache SET fetched_at = ?, expires_at = ?, content_type = ?, body_size = ?, next_attempt_at = ? WHERE cache_key = ?")
          .bind(fetched, fetched + CACHE_TTL_SECONDS, tool === "whoisxml-website-screenshot" ? "text/plain" : "application/json", body.length, fetched + CACHE_TTL_SECONDS, key),
        db.prepare("DELETE FROM netutils_free_cache_chunks WHERE cache_key = ?").bind(key),
      ];
      for (let offset = 0, part = 0; offset < body.length; offset += CHUNK_SIZE, part++) {
        statements.push(db.prepare("INSERT INTO netutils_free_cache_chunks (cache_key, part, body) VALUES (?, ?, ?)")
          .bind(key, part, body.slice(offset, offset + CHUNK_SIZE)));
      }
      await db.batch(statements);
    }
    // Return only committed cache data, including on the very first lookup.
    const committed = await storedResponse(db, key, target.href, Math.floor(Date.now() / 1000));
    if (committed) return committed;
  } catch (error) {
    // Do not log upstream URLs (which contain credentials) or fall through to the live proxy.
    console.warn("NetUtils free cache unavailable", error instanceof Error ? error.name : "unknown");
  }
  return context.json({ error: "The free cached lookup is unavailable. Please try again later.", code: "cache_unavailable" }, 503, { "Cache-Control": "no-store", "Retry-After": "60" });
}
