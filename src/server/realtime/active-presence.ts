import "server-only";
import { getRedis } from "../redis";
import { logRedisFailure, redisEnabled } from "../redis/resilience";
import { presenceStore, type PresenceStore } from "./presence";
import { createRedisPresenceStore } from "./redis-presence";
import { monitoringTransport } from "./transport";

/*
 * The presence store the application uses: the in-memory store (default, exactly as before), or
 * the Redis store when REDIS_DRIVER=upstash — chosen on first use, so importing reads no
 * configuration. If the Redis client can't be created, the in-memory store is used (and logged).
 */
const g = globalThis as typeof globalThis & { __activePresence?: PresenceStore };

export function activePresenceStore(): PresenceStore {
  if (!redisEnabled()) return presenceStore;
  if (!g.__activePresence) {
    try {
      g.__activePresence = createRedisPresenceStore({ redis: getRedis(), transport: monitoringTransport });
    } catch (err) {
      logRedisFailure("presence", "connect", err, "memory");
      g.__activePresence = presenceStore;
    }
  }
  return g.__activePresence;
}

/** Tests: choose again on next use. */
export function resetActivePresenceForTests() {
  delete g.__activePresence;
}
