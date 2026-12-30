import "server-only";
import type { RedisClient } from "../redis/types";
import { createCircuit, logRedisFailure, type Circuit } from "../redis/resilience";
import type { FailResult, RateLimitStore, ThrottlePolicy } from "./rate-limit";

/*
 * Rate limiting in Redis (REDIS_DRIVER=upstash): the same policy as the in-memory store
 * (`nextThrottleState`), shared by every server instance.
 *
 * Per key, two Redis keys:
 *   <key>:n     failures in the current window (INCR — atomic, so concurrent failures all count)
 *   <key>:lock  present while locked; its TTL is the time left
 * The in-memory rule "a failure after the window has passed, while not locked, starts a new
 * window" is the same as: the counter lives until max(windowStart + windowMs + 1, lockedUntil).
 * So the first failure sets the counter's expiry (PEXPIRE NX) to windowMs + 1, and a lock extends
 * it to the lock's end (PEXPIRE GT). A lock only ever grows (SET NX, else PEXPIRE GT), as in memory,
 * where each further failure's lock ends no earlier than the last. No scripts: INCR does the counting.
 *
 * Keys are opaque (login-throttle.ts hashes emails and IPs), under "rl:v1:g<generation>:"; clear()
 * moves to a new generation, so every old key is unreachable at once and expires on its own.
 */
export class RedisRateLimitStore implements RateLimitStore {
  constructor(private readonly redis: RedisClient) {}

  private async base(key: string) {
    const generation = (await this.redis.get("rl:v1:generation")) ?? "0";
    return `rl:v1:g${generation}:${key}`;
  }

  async fail(key: string, policy: ThrottlePolicy, now: number): Promise<FailResult> {
    const k = await this.base(key);
    const failures = await this.redis.incr(`${k}:n`);
    // The window starts at the first failure (NX also repairs a counter left without an expiry).
    await this.redis.pexpire(`${k}:n`, policy.windowMs + 1, "NX");
    const over = failures - policy.freeAttempts;
    if (over <= 0) return { failures, lockedUntil: 0 };
    const lockMs = Math.min(policy.baseLockMs * 2 ** (over - 1), policy.maxLockMs);
    if (!(await this.redis.set(`${k}:lock`, "1", { pxMs: lockMs, nx: true }))) await this.redis.pexpire(`${k}:lock`, lockMs, "GT");
    // Keep counting until the lock is over.
    await this.redis.pexpire(`${k}:n`, lockMs, "GT");
    return { failures, lockedUntil: now + lockMs };
  }

  async retryAfter(key: string): Promise<number> {
    const ttl = await this.redis.pttl(`${await this.base(key)}:lock`);
    return ttl > 0 ? ttl : 0;
  }

  async reset(key: string): Promise<void> {
    const k = await this.base(key);
    await this.redis.del(`${k}:n`, `${k}:lock`);
  }

  async clear(): Promise<void> {
    await this.redis.incr("rl:v1:generation");
  }
}

/**
 * Redis first, the per-instance in-memory store when Redis fails (the agreed fallback: sign-in is
 * never blocked by a Redis outage, and limits still apply per instance). A failure is logged and
 * opens the circuit for 30 s, during which the memory store is used directly.
 */
export function createFallbackRateLimitStore(opts: { primary: RateLimitStore; fallback: RateLimitStore; circuit?: Circuit }): RateLimitStore {
  const circuit = opts.circuit ?? createCircuit();
  async function run<T>(op: string, viaPrimary: () => Promise<T>, viaFallback: () => Promise<T>): Promise<T> {
    if (circuit.closed()) {
      try {
        return await viaPrimary();
      } catch (err) {
        circuit.trip();
        logRedisFailure("rate-limit", op, err, "memory");
      }
    }
    return viaFallback();
  }
  return {
    fail: (key, policy, now) => run("fail", () => opts.primary.fail(key, policy, now), () => opts.fallback.fail(key, policy, now)),
    retryAfter: (key, now) => run("retryAfter", () => opts.primary.retryAfter(key, now), () => opts.fallback.retryAfter(key, now)),
    reset: (key) => run("reset", () => opts.primary.reset(key), () => opts.fallback.reset(key)),
    clear: () => run("clear", () => opts.primary.clear(), () => opts.fallback.clear()),
  };
}
