import { AppContext } from "./bindings";
import { CacheValidation, validateCacheBody } from "./cache_validation";

export const MAX_CACHE_TTL = 30 * 24 * 60 * 60;
const CHUNK_SIZE = 512 * 1024;
const MAX_BODY_SIZE = 8 * 1024 * 1024;
const MAX_REQUEST_SIZE = 1024 * 1024;
// Only an in-progress lookup holds this lease; failures never inherit the data TTL.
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
  // The query's timestamp can expire during D1 I/O or response reconstruction.
  // Treat that snapshot as a miss so the caller can refresh it normally.
  if (snapshot.expires_at <= Math.floor(Date.now() / 1000)) return;
  return new Response([204, 205].includes(snapshot.status) ? null : body, { status: snapshot.status, headers });
}

async function fillCache(db: D1Database, key: string, token: string, request: Request, ttl: number, validation: CacheValidation | undefined): Promise<void> {
  try {
    const response = await (fetch as typeof self.fetch)(request);
    if (!response.ok || response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() === "text/event-stream") {
      await response.body?.cancel();
      throw new Error("Response is not cacheable");
    }
    const body = await readBody(response.body, MAX_BODY_SIZE);
    if (request.method !== "HEAD" && ![204, 205].includes(response.status)) validateCacheBody(body, validation);
    const headers = new Headers(response.headers);
    for (const header of [...transportHeaders, "set-cookie"]) headers.delete(header);
    for (const [header] of headers) if (header.startsWith("x-gateway-")) headers.delete(header);
    const fetched = Math.floor(Date.now() / 1000);
    // Every write is fenced by the lease token. An interrupted owner's late
    // completion must not overwrite a replacement fill or release its lease.
    const ownsFill = "EXISTS (SELECT 1 FROM gateway_cache WHERE cache_key = ? AND fill_token = ?)";
    const statements = [
      db.prepare("UPDATE gateway_cache SET fetched_at = ?, expires_at = ?, status = ?, response_headers = ?, body_size = ? WHERE cache_key = ? AND fill_token = ?")
        .bind(fetched, fetched + ttl, response.status, JSON.stringify(Array.from(headers)), body.length, key, token),
      db.prepare(`DELETE FROM gateway_cache_chunks WHERE cache_key = ? AND ${ownsFill}`).bind(key, key, token),
    ];
    for (let offset = 0, part = 0; offset < body.length; offset += CHUNK_SIZE, part++) {
      statements.push(db.prepare(`INSERT INTO gateway_cache_chunks (cache_key, part, body) SELECT ?, ?, ? WHERE ${ownsFill}`)
        .bind(key, part, body.slice(offset, offset + CHUNK_SIZE), key, token));
    }
    await db.batch(statements);
  } finally {
    // Remove empty placeholders and release this owner's lease on both success
    // and failure. If storage is unavailable, the short lease still expires.
    await db.batch([
      db.prepare("DELETE FROM gateway_cache WHERE cache_key = ? AND fill_token = ? AND fetched_at IS NULL").bind(key, token),
      db.prepare("UPDATE gateway_cache SET fill_token = NULL, fill_expires_at = 0 WHERE cache_key = ? AND fill_token = ?").bind(key, token),
    ]);
  }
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
    const claimedAt = Math.floor(Date.now() / 1000);
    const token = crypto.randomUUID();
    // A short lease prevents duplicate concurrent lookups. Recheck freshness in
    // the claim because another caller may have filled the cache since our read.
    const claim = await db.prepare(`INSERT INTO gateway_cache (cache_key, fill_token, fill_expires_at) VALUES (?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET fill_token = excluded.fill_token, fill_expires_at = excluded.fill_expires_at
      WHERE gateway_cache.fill_expires_at <= ? AND (gateway_cache.expires_at IS NULL OR gateway_cache.expires_at <= ?)`)
      .bind(key, token, claimedAt + FILL_LEASE_SECONDS, claimedAt, claimedAt).run();
    if (claim.meta.changes) {
      // Fresh hits above are never revalidated. Rules are trusted service config,
      // not client-selectable inputs or part of the request's cache identity.
      const fill = fillCache(db, key, token, request, ttl, context.get("credentialPolicy")?.service?.cacheValidation);
      // Give a disconnected caller's fill the platform's background grace
      // period. If it is interrupted, its lease expires in at most two minutes.
      context.executionCtx.waitUntil(fill.catch(() => {}));
      await fill;
    }
    // Even a first fill returns the committed snapshot, with the same receipt as a hit.
    const committed = await storedResponse(db, key, Math.floor(Date.now() / 1000));
    if (committed) return committed;
  } catch (error) {
    // Upstream URLs/headers may contain credentials; log only the error class.
    console.warn("Gateway cache unavailable", error instanceof Error ? error.name : "unknown");
  }
  return context.json({ error: "The cached response is unavailable. Please try again later.", code: "cache_unavailable" }, 503, { "Cache-Control": "no-store", "Retry-After": "1" });
}
