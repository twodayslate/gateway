import { Bindings } from "../bindings";

/** Remove expired snapshots only after their refill-attempt window has elapsed. */
export default async function deleteExpiredCache(env: Bindings, now = Math.floor(Date.now() / 1000)): Promise<void> {
  const expired = "next_attempt_at <= ? AND (expires_at IS NULL OR expires_at <= ?)";
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM gateway_cache_chunks WHERE cache_key IN (SELECT cache_key FROM gateway_cache WHERE ${expired})`).bind(now, now),
    env.DB.prepare(`DELETE FROM gateway_cache WHERE ${expired}`).bind(now, now),
  ]);
}
