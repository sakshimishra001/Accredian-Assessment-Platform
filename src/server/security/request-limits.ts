import "server-only";
import { getRedis } from "../redis";
import { logRedisFailure, redisEnabled } from "../redis/resilience";
import { MemoryRateLimitStore, type RateLimitStore, type ThrottlePolicy } from "./rate-limit";
import { createFallbackRateLimitStore, RedisRateLimitStore } from "./redis-rate-limit";

/*
 * Per-user request limits on the heavy endpoints (P1 item 14): a misbehaving client or account can't
 * load the system during an exam. Each request counts once against "<kind>:<user id>" in a window;
 * past the allowance the user gets 429 with Retry-After for a short lock (doubling, capped), and the
 * request does nothing. The exam client already treats 429 as "retry later" with backoff, so an
 * autosave or submit that hits a limit is retried, never lost.
 *
 * The allowances are far above what a person can do (autosave: 2 per second sustained for 5 minutes,
 * while the exam screen saves 2 s after the last edit), so they only stop broken or scripted clients.
 *
 * Store: the same as the sign-in throttle - Upstash when REDIS_DRIVER=upstash (shared by every
 * instance) with the in-memory store as fallback, otherwise per instance. Keys hold the user id (an
 * opaque cuid), never names or emails. If the store fails entirely, the request is allowed (a limit
 * must never block an exam).
 */

export type RequestKind = "autosave" | "submit" | "upload" | "download" | "report";

const SEC = 1000;
const MIN = 60 * SEC;

export const REQUEST_LIMITS: Readonly<Record<RequestKind, ThrottlePolicy>> = {
  autosave: { freeAttempts: 600, windowMs: 5 * MIN, baseLockMs: 5 * SEC, maxLockMs: MIN },
  submit: { freeAttempts: 30, windowMs: 5 * MIN, baseLockMs: 10 * SEC, maxLockMs: MIN },
  upload: { freeAttempts: 120, windowMs: 10 * MIN, baseLockMs: 30 * SEC, maxLockMs: 5 * MIN },
  download: { freeAttempts: 300, windowMs: 5 * MIN, baseLockMs: 10 * SEC, maxLockMs: 2 * MIN },
  report: { freeAttempts: 30, windowMs: 5 * MIN, baseLockMs: 30 * SEC, maxLockMs: 5 * MIN },
};

/** 429 Too Many Requests; `retryAfterSeconds` goes into the Retry-After header. */
export class RateLimitedError extends Error {
  readonly status = 429;
  constructor(readonly retryAfterSeconds: number) {
    super("Too many requests. Please wait a moment and try again.");
    this.name = "RateLimitedError";
  }
}

function defaultStore(): RateLimitStore {
  const memory = new MemoryRateLimitStore(20_000);
  if (!redisEnabled()) return memory;
  try {
    return createFallbackRateLimitStore({ primary: new RedisRateLimitStore(getRedis()), fallback: memory });
  } catch (err) {
    logRedisFailure("rate-limit", "connect", err, "memory");
    return memory;
  }
}

let store: RateLimitStore | null = null;
const current = () => (store ??= defaultStore());

/** Tests: a fresh in-memory store, or `next`. */
export function resetRequestLimits(next?: RateLimitStore) {
  store = next ?? new MemoryRateLimitStore(20_000);
}

/**
 * Count one request; milliseconds the user must wait (0 = allowed). A request made while locked is
 * refused without being counted, so waiting out the lock is enough.
 */
export async function requestRetryAfter(kind: RequestKind, userId: string, now = Date.now()): Promise<number> {
  const key = `req:${kind}:${userId}`;
  try {
    const s = current();
    const locked = await s.retryAfter(key, now);
    if (locked > 0) return locked;
    const { lockedUntil } = await s.fail(key, REQUEST_LIMITS[kind], now);
    return lockedUntil > now ? lockedUntil - now : 0;
  } catch {
    return 0; // never block on a limiter fault
  }
}

/** Throw RateLimitedError when the user is over the limit for `kind`. */
export async function enforceRequestLimit(kind: RequestKind, userId: string, now = Date.now()): Promise<void> {
  const wait = await requestRetryAfter(kind, userId, now);
  if (wait > 0) {
    console.warn(JSON.stringify({ evt: "request.rate_limited", kind, retryAfterSeconds: Math.ceil(wait / SEC) }));
    throw new RateLimitedError(Math.max(1, Math.ceil(wait / SEC)));
  }
}
