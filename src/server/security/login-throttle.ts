import "server-only";
import { createHash } from "node:crypto";
import { getRedis } from "../redis";
import { logRedisFailure, redisEnabled } from "../redis/resilience";
import { FailureThrottle, MemoryRateLimitStore, type RateLimitStore } from "./rate-limit";
import { createFallbackRateLimitStore, RedisRateLimitStore } from "./redis-rate-limit";

/*
 * Sign-in throttling for staff (password) and learner (exam password) logins.
 *
 *   per IP              30 failures / 15 min free, then 1 min lock doubling up to 30 min
 *   per account + IP     5 failures / 15 min free, then 30 s lock doubling up to 15 min
 *   per account (any IP) 20 failures / 60 min free, then 1 min lock doubling up to 30 min
 *
 * The account+IP key stops guessing quickly without letting one person lock someone else out from
 * elsewhere; the account-wide key still caps distributed guessing against one account. A blocked
 * attempt gets exactly the same response as a wrong password (callers must keep timing similar).
 * IP addresses come from the proxy's X-Forwarded-For header; without one, only the account keys apply.
 *
 * Store: in-memory per instance by default; with REDIS_DRIVER=upstash, Redis (shared by every
 * instance) with the in-memory store as the fallback when Redis fails (redis-rate-limit.ts). Keys
 * never contain an email address or IP: both are hashed (SHA-256), so nothing personal is stored in
 * Redis key names.
 */

export type LoginKind = "staff" | "exam";

const MIN = 60_000;
const make = (s: RateLimitStore) => ({
  ip: new FailureThrottle(s, { freeAttempts: 30, windowMs: 15 * MIN, baseLockMs: MIN, maxLockMs: 30 * MIN }),
  accountIp: new FailureThrottle(s, { freeAttempts: 5, windowMs: 15 * MIN, baseLockMs: 30_000, maxLockMs: 15 * MIN }),
  account: new FailureThrottle(s, { freeAttempts: 20, windowMs: 60 * MIN, baseLockMs: MIN, maxLockMs: 30 * MIN }),
});
/** The store for this process: in-memory, or Redis with the in-memory fallback (REDIS_DRIVER=upstash). */
function defaultStore(): RateLimitStore {
  const memory = new MemoryRateLimitStore(20_000);
  if (!redisEnabled()) return memory;
  try {
    return createFallbackRateLimitStore({ primary: new RedisRateLimitStore(getRedis()), fallback: memory });
  } catch (err) {
    // Redis can't even be configured: limit per instance rather than block sign-in.
    logRedisFailure("rate-limit", "connect", err, "memory");
    return memory;
  }
}

let current: ReturnType<typeof make> | null = null;
/** Created on first use, so importing this module reads no configuration. */
const throttles = () => (current ??= make(defaultStore()));

/** A one-way digest: keys identify an email or IP without containing it. */
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

function keys(kind: LoginKind, email: string, ip: string | null | undefined) {
  const account = `${kind}:${digest(email.trim().toLowerCase())}`;
  return {
    ip: ip ? `ip:${digest(ip)}` : null,
    accountIp: `${account}@${digest(ip ?? "unknown")}`,
    account,
  };
}

/** Milliseconds until this sign-in may be attempted (0 = allowed now). */
export async function loginRetryAfter(kind: LoginKind, email: string, ip: string | null | undefined, now = Date.now()): Promise<number> {
  const k = keys(kind, email, ip);
  const t = throttles();
  const waits = await Promise.all([k.ip ? t.ip.retryAfter(k.ip, now) : 0, t.accountIp.retryAfter(k.accountIp, now), t.account.retryAfter(k.account, now)]);
  return Math.max(...waits);
}

/** A wrong email/password (or exam password): counts against the IP and the account. */
export async function recordLoginFailure(kind: LoginKind, email: string, ip: string | null | undefined, now = Date.now()): Promise<void> {
  const k = keys(kind, email, ip);
  const t = throttles();
  await Promise.all([k.ip ? t.ip.fail(k.ip, now) : undefined, t.accountIp.fail(k.accountIp, now), t.account.fail(k.account, now)]);
}

/** A successful sign-in clears the account's counters (the IP's are left to expire). */
export async function recordLoginSuccess(kind: LoginKind, email: string, ip: string | null | undefined): Promise<void> {
  const k = keys(kind, email, ip);
  const t = throttles();
  await Promise.all([t.accountIp.succeed(k.accountIp), t.account.succeed(k.account)]);
}

/**
 * Tests: start from empty counters — a fresh in-memory store, or `next`. Synchronous, so a test can
 * call it without awaiting (it replaces the store rather than clearing the old one).
 */
export function resetLoginThrottle(next?: RateLimitStore) {
  current = make(next ?? new MemoryRateLimitStore(20_000));
}
