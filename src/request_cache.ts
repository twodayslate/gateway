import { AppContext } from "./bindings";

export const MAX_CACHE_TTL = 30 * 24 * 60 * 60;
const CHUNK_SIZE = 512 * 1024;
const MAX_BODY_SIZE = 8 * 1024 * 1024;
const MAX_REQUEST_SIZE = 1024 * 1024;
// A short requested TTL must not allow another fill while the first is running.
const FILL_LEASE_SECONDS = 120;
type Snapshot = { fetched_at: number; expires_at: number; status: number; response_headers: string; body_size: number };

export class CacheRequestError extends Error {}

export function cacheTTL(value: string | null): number | undefined {
  if (value === null) return;
  const ttl = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(ttl) || ttl > MAX_CACHE_TTL) {
    throw new CacheRequestError(`x-gateway-cache-ttl must be an integer from 1 to ${MAX_CACHE_TTL} seconds`);
  }
  return ttl;
}

const transportHeaders = [
  "host", "content-length", "connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
];
const ingressHeaders = [
  "cf-connecting-ip", "cf-connecting-ipv6", "cf-ipcountry", "cf-ray", "cf-visitor", "cf-worker", "cf-ew-via",
  "cdn-loop", "x-forwarded-for", "x-forwarded-proto", "x-real-ip", "priority",
];

async function readBody(stream: ReadableStream<Uint8Array> | null, maximum: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (stream) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maximum) throw new CacheRequestError("Body exceeds cache capacity");
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return body;
}

async function digest(value: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", value);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function cacheIdentity(context: AppContext, request: Request, ttl: number): Promise<{ key: string; request: Request }> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) throw new CacheRequestError("Caching supports GET, HEAD, and POST requests");
  const body = await readBody(request.body, MAX_REQUEST_SIZE);
  const headers = new Headers(request.headers);
  // These hop-by-hop and edge ingress fields are not application inputs. Remove
  // them from both the forwarded request and its cache identity.
  for (const header of [...transportHeaders, ...ingressHeaders]) headers.delete(header);
  const auth = context.get("authentication");
  const identity = JSON.stringify({
    version: 1, app: auth.appId, service: auth.serviceId,
    method: request.method, url: request.url, redirect: request.redirect, ttl,
    headers: Array.from(headers.entries()).sort(([a], [b]) => a.localeCompare(b)),
    body: await digest(body),
  });
  return {
    key: await digest(new TextEncoder().encode(identity)),
    request: new Request(request, { headers, body: ["GET", "HEAD"].includes(request.method) ? null : body, signal: AbortSignal.timeout(90_000) }),
  };
}

async function storedResponse(db: D1Database, key: string, now: number): Promise<Response | undefined> {
  // Read metadata and all body chunks from a single committed cache version.
  const [metadata, chunks] = await db.batch([
    db.prepare("SELECT fetched_at, expires_at, status, response_headers, body_size FROM gateway_cache WHERE cache_key = ? AND expires_at > ?").bind(key, now),
    db.prepare("SELECT body FROM gateway_cache_chunks WHERE cache_key = ? ORDER BY part").bind(key),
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
  if (offset !== body.length) throw new Error("Incomplete cached response");
  const headers = new Headers(JSON.parse(snapshot.response_headers) as [string, string][]);
  headers.set("Cache-Control", "no-store");
  headers.set("x-gateway-cache-status", "HIT");
  headers.set("x-gateway-cache-key", key);
  headers.set("x-gateway-cache-fetched-at", String(snapshot.fetched_at));
  headers.set("x-gateway-cache-expires-at", String(snapshot.expires_at));
  return new Response([204, 205].includes(snapshot.status) ? null : body, { status: snapshot.status, headers });
}

/** Opt-in response caching for an otherwise ordinary, authorized proxy request. */
export async function cachedResponse(context: AppContext, upstream: Request, ttl: number): Promise<Response> {
  let identity: Awaited<ReturnType<typeof cacheIdentity>>;
  try {
    identity = await cacheIdentity(context, upstream, ttl);
  } catch (error) {
    if (error instanceof CacheRequestError) return context.json({ error: error.message }, 400);
    throw error;
  }
  const { key, request } = identity;
  const db = context.env.DB;
  const now = Math.floor(Date.now() / 1000);
  try {
    const hit = await storedResponse(db, key, now);
    if (hit) return hit;
    // One global refill attempt per request identity and TTL window, including
    // failed/interrupted fills. Cache outages must never fall through to live work.
    const claim = await db.prepare(`INSERT INTO gateway_cache (cache_key, next_attempt_at) VALUES (?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET next_attempt_at = excluded.next_attempt_at
      WHERE gateway_cache.next_attempt_at <= ?`).bind(key, now + Math.max(ttl, FILL_LEASE_SECONDS), now).run();
    if (claim.meta.changes) {
      const response = await (fetch as typeof self.fetch)(request);
      if (!response.ok || response.headers.get("Content-Type")?.split(";")[0].trim() === "text/event-stream") {
        await response.body?.cancel();
        throw new Error("Response is not cacheable");
      }
      const body = await readBody(response.body, MAX_BODY_SIZE);
      const headers = new Headers(response.headers);
      for (const header of [...transportHeaders, "set-cookie"]) headers.delete(header);
      for (const [header] of headers) if (header.startsWith("x-gateway-")) headers.delete(header);
      const fetched = Math.floor(Date.now() / 1000);
      const statements = [
        db.prepare("UPDATE gateway_cache SET fetched_at = ?, expires_at = ?, status = ?, response_headers = ?, body_size = ?, next_attempt_at = ? WHERE cache_key = ?")
          .bind(fetched, fetched + ttl, response.status, JSON.stringify(Array.from(headers)), body.length, fetched + ttl, key),
        db.prepare("DELETE FROM gateway_cache_chunks WHERE cache_key = ?").bind(key),
      ];
      for (let offset = 0, part = 0; offset < body.length; offset += CHUNK_SIZE, part++) {
        statements.push(db.prepare("INSERT INTO gateway_cache_chunks (cache_key, part, body) VALUES (?, ?, ?)")
          .bind(key, part, body.slice(offset, offset + CHUNK_SIZE)));
      }
      await db.batch(statements);
    }
    // Even a first fill returns the committed snapshot, with the same receipt as a hit.
    const committed = await storedResponse(db, key, Math.floor(Date.now() / 1000));
    if (committed) return committed;
  } catch (error) {
    // Upstream URLs/headers may contain credentials; log only the error class.
    console.warn("Gateway cache unavailable", error instanceof Error ? error.name : "unknown");
  }
  return context.json({ error: "The cached response is unavailable. Please try again later.", code: "cache_unavailable" }, 503, { "Cache-Control": "no-store", "Retry-After": "60" });
}
