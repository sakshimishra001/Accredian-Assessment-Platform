import "server-only";
import { logRedisFailure } from "./redis/resilience";
import type { RedisClient } from "./redis/types";

/*
 * Asynchronous key-value cache for *derived* data that can always be rebuilt from MySQL (the system
 * of record), e.g. an assessment's frozen exam content (Task 3.1c). Asynchronous so a shared cache
 * (Redis) can implement it; this file has the in-memory implementation.
 *
 * A cache holds one kind of value (`AsyncCache<V>`), fixed when it is created: a shared implementation
 * will validate what it reads back into V (a decoder), so callers never cast.
 *
 * Rules for users of a cache:
 * - Cache only what can be recomputed; a miss (or any cache failure) falls back to the database.
 * - Put a version in the key when the data can change (e.g. `exam:<assessmentId>:<updatedAt>`), so a
 *   change makes a new key instead of needing an invalidation; old keys expire by their TTL.
 * - Values must be plain JSON-compatible data (a shared cache stores serialized copies).
 *
 * Used by the exam-content cache (services/exam-content-cache.ts). The existing per-process caches
 * (attempts.ts `limitsCache`, security/recent.ts) stay as they are — their data is immutable or
 * per-process by design.
 */
export interface AsyncCache<V> {
  /** The value, or undefined when absent or expired. */
  get(key: string): Promise<V | undefined>;
  /** Store `value` for `ttlMs` milliseconds. */
  set(key: string, value: V, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * The value under `key`, or `load()`'s result stored for `ttlMs` (cache-aside). A failing cache is
 * treated as a miss — the cache never makes a request fail; `load()` errors are passed through.
 */
export async function cached<V>(cache: AsyncCache<V>, key: string, ttlMs: number, load: () => Promise<V>): Promise<V> {
  const hit = await cache.get(key).catch(() => undefined);
  if (hit !== undefined) return hit;
  const value = await load();
  await cache.set(key, value, ttlMs).catch(() => {});
  return value;
}

/**
 * Bounded in-memory cache (per process): entries expire after their TTL, and beyond `maxEntries`
 * the least recently written are evicted first. Values are stored by reference.
 */
export function createMemoryCache<V>(opts: { maxEntries?: number; clock?: () => number } = {}) {
  const max = opts.maxEntries ?? 1_000;
  const clock = opts.clock ?? Date.now;
  const entries = new Map<string, { value: V; expiresAt: number }>();
  const cache = {
    async get(key: string): Promise<V | undefined> {
      const e = entries.get(key);
      if (!e) return undefined;
      if (e.expiresAt <= clock()) {
        entries.delete(key);
        return undefined;
      }
      return e.value;
    },
    async set(key: string, value: V, ttlMs: number) {
      entries.delete(key);
      entries.set(key, { value, expiresAt: clock() + ttlMs });
      while (entries.size > max) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    async delete(key: string) {
      entries.delete(key);
    },
    size: () => entries.size,
  };
  return cache satisfies AsyncCache<V>;
}

/**
 * Redis-backed cache (REDIS_DRIVER=upstash), shared by every server instance. Values are stored as
 * JSON under "<namespace>:<key>" with the TTL as the key's expiry; what is read back is validated by
 * `decode` (a schema), so a corrupt or outdated entry is a miss, never a wrong value. Values larger
 * than `maxBytes` aren't cached (Upstash limits request size; the database path serves them).
 * Fail-open: any Redis error is logged and treated as a miss / a skipped write.
 */
export function createRedisCache<V>(opts: {
  redis: RedisClient;
  namespace: string;
  decode: (value: unknown) => V | undefined;
  maxBytes: number;
}): AsyncCache<V> {
  const keyOf = (key: string) => `${opts.namespace}:${key}`;
  return {
    async get(key) {
      try {
        const raw = await opts.redis.get(keyOf(key));
        if (raw === null) return undefined;
        return opts.decode(JSON.parse(raw));
      } catch (err) {
        logRedisFailure("cache", "get", err, "database");
        return undefined;
      }
    },
    async set(key, value, ttlMs) {
      const json = JSON.stringify(value);
      if (Buffer.byteLength(json, "utf8") > opts.maxBytes) return;
      try {
        await opts.redis.set(keyOf(key), json, { pxMs: ttlMs });
      } catch (err) {
        logRedisFailure("cache", "set", err, "not-cached");
      }
    },
    async delete(key) {
      try {
        await opts.redis.del(keyOf(key));
      } catch (err) {
        logRedisFailure("cache", "delete", err, "expires-by-ttl");
      }
    },
  };
}
