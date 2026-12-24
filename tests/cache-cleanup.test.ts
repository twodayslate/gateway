import { Bindings } from "../src/bindings";
import deleteExpiredCache from "../src/crons/delete_expired_cache_cron";
import { setInMemoryD1Database } from "./utils";

test("cache maintenance removes expired entries without releasing active refill budgets", async () => {
  const db = await setInMemoryD1Database();
  const now = 1_000_000;
  const entries = [
    { key: "expired", next: now - 1, expires: now - 1 },
    { key: "fresh", next: now + 60, expires: now + 60 },
    { key: "filling", next: now + 60, expires: now - 1 },
    { key: "failed", next: now + 60, expires: null },
    { key: "failed-expired", next: now - 1, expires: null },
  ];
  for (const entry of entries) {
    await db.prepare("INSERT INTO gateway_cache (cache_key, next_attempt_at, expires_at) VALUES (?, ?, ?)")
      .bind(entry.key, entry.next, entry.expires).run();
    await db.prepare("INSERT INTO gateway_cache_chunks (cache_key, part, body) VALUES (?, 0, ?)")
      .bind(entry.key, new Uint8Array([1, 2, 3])).run();
  }
  await deleteExpiredCache({ DB: db, DELETE_OLD_DATA_BEFORE: "-7 days", DELETE_OLD_DATA_CRON: "0 0 * * 0" } as unknown as Bindings, now);
  const metadata = await db.prepare("SELECT cache_key FROM gateway_cache ORDER BY cache_key").all();
  const chunks = await db.prepare("SELECT cache_key FROM gateway_cache_chunks ORDER BY cache_key").all();
  expect(metadata.results).toEqual([{ cache_key: "failed" }, { cache_key: "filling" }, { cache_key: "fresh" }]);
  expect(chunks.results).toEqual(metadata.results);
});
