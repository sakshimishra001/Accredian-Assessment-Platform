/*
 * Shared failure handling for the Redis-backed stores (presence, rate limiting, cache). Redis is
 * ephemeral: a failure must never fail the request — each store falls back (in-memory counters,
 * "unknown" presence, the database) and logs the failure here.
 */

/**
 * Whether the Redis-backed implementations are selected (REDIS_DRIVER=upstash). Reads only that
 * variable: in the default memory mode nothing else is read and behaviour is exactly as before.
 * The full configuration is validated by env.ts when the Redis client is created.
 */
export function redisEnabled(source: Record<string, string | undefined> = process.env): boolean {
  return source.REDIS_DRIVER?.trim() === "upstash";
}

/**
 * Log a Redis failure for operations staff: which store and operation, and the error's type —
 * never its message, keys or values (keys can be derived from personal data; messages can echo them).
 */
export function logRedisFailure(store: string, op: string, err: unknown, fallback: string) {
  console.warn(JSON.stringify({ evt: "redis.fallback", store, op, error: err instanceof Error ? err.name : typeof err, fallback }));
}

/**
 * A simple circuit breaker: after a failure, Redis is skipped for `openMs` (default 30 s), so an
 * outage costs one timeout per store per instance rather than one on every request.
 */
export function createCircuit(opts: { openMs?: number; clock?: () => number } = {}) {
  const openMs = opts.openMs ?? 30_000;
  const clock = opts.clock ?? Date.now;
  let openUntil = 0;
  return {
    /** Redis may be tried now. */
    closed: () => clock() >= openUntil,
    /** Record a failure: skip Redis for `openMs`. */
    trip: () => {
      openUntil = clock() + openMs;
    },
    /** Tests. */
    reset: () => {
      openUntil = 0;
    },
  };
}

export type Circuit = ReturnType<typeof createCircuit>;
