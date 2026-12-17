import "server-only";
import { env, type Env } from "../env";
import { createMemoryRedis } from "./memory";
import { withKeyPrefix } from "./prefix";
import type { RedisClient, RedisConfig } from "./types";
import { createUpstashRedis } from "./upstash";

export type { ExpireMode, RedisClient, RedisConfig, RedisDriver } from "./types";

/** Per-request timeout for Upstash REST calls (milliseconds). */
export const UPSTASH_TIMEOUT_MS = 500;

/** The Redis configuration from the validated environment (env.ts checks it). */
export function redisConfigFrom(e: Pick<Env, "REDIS_DRIVER" | "REDIS_KEY_PREFIX" | "UPSTASH_REDIS_REST_URL" | "UPSTASH_REDIS_REST_TOKEN">): RedisConfig {
  const keyPrefix = e.REDIS_KEY_PREFIX ?? null;
  if (e.REDIS_DRIVER === "upstash") {
    // env.ts guarantees both are set (and the URL is https) when the driver is "upstash".
    if (!e.UPSTASH_REDIS_REST_URL || !e.UPSTASH_REDIS_REST_TOKEN) {
      throw new Error("Invalid environment configuration:\n  - REDIS_DRIVER is \"upstash\" but UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN is missing.");
    }
    return { driver: "upstash", keyPrefix, url: e.UPSTASH_REDIS_REST_URL, token: e.UPSTASH_REDIS_REST_TOKEN, timeoutMs: UPSTASH_TIMEOUT_MS };
  }
  return { driver: "memory", keyPrefix };
}

/** A client for `config`, with its key prefix applied. Creating it makes no network request. */
export function createRedisClient(config: RedisConfig): RedisClient {
  const base = config.driver === "upstash" ? createUpstashRedis(config) : createMemoryRedis();
  return withKeyPrefix(base, config.keyPrefix);
}

// One client per process, created on first use — importing this module needs no credentials and
// makes no request (kept on globalThis so development hot reloads don't create another).
const g = globalThis as typeof globalThis & { __redis?: { client: RedisClient; driver: RedisConfig["driver"] } };

function instance() {
  if (!g.__redis) {
    const config = redisConfigFrom(env());
    g.__redis = { client: createRedisClient(config), driver: config.driver };
  }
  return g.__redis;
}

/** The application's Redis client (REDIS_DRIVER, default in-memory). Throws on invalid configuration. */
export function getRedis(): RedisClient {
  return instance().client;
}

/** Which driver the process uses ("memory" or "upstash"), creating the client if needed. */
export function redisDriver(): RedisConfig["driver"] {
  return instance().driver;
}

/** Tests: forget the client so the next getRedis() reads the environment again. */
export function resetRedisForTests() {
  delete g.__redis;
}
