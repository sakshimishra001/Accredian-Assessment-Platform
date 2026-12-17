import "server-only";

/*
 * Failure-based rate limiting (login throttling).
 *
 * A key (e.g. "ip:203.0.113.7" or "staff:alice@example.com") accumulates failures within a
 * window. The first `freeAttempts` failures are free; each further failure locks the key for an
 * exponentially growing time (base · 2^n, capped). A success clears the key. Keys and their state
 * live in a RateLimitStore — in-process here (bounded, oldest entries evicted first); a shared store
 * (Redis) can implement the same interface for multi-instance deployments.
 *
 * The store API is asynchronous and works per operation (`fail`, `retryAfter`, `reset`) rather than
 * as raw get/set, so a shared store can apply a failure atomically instead of read-modify-write.
 */

export interface ThrottleState {
  failures: number;
  /** When the current counting window started (ms epoch). */
  windowStart: number;
  /** Locked until this time (ms epoch); 0 when not locked. */
  lockedUntil: number;
}

export interface ThrottlePolicy {
  /** Failures allowed in a window before locking starts. */
  freeAttempts: number;
  /** Failures older than this (and not locked) are forgotten. */
  windowMs: number;
  /** First lock duration; doubles with each further failure. */
  baseLockMs: number;
  maxLockMs: number;
}

/**
 * The state after one more failure (pure; the rule every store applies). A failure after the window
 * has passed, while not locked, starts a new window; otherwise it counts in the current one.
 */
export function nextThrottleState(prev: ThrottleState | undefined, policy: ThrottlePolicy, now: number): ThrottleState {
  const fresh = !prev || (now - prev.windowStart > policy.windowMs && prev.lockedUntil <= now);
  const failures = fresh ? 1 : prev.failures + 1;
  const over = failures - policy.freeAttempts;
  const lockedUntil = over > 0 ? now + Math.min(policy.baseLockMs * 2 ** (over - 1), policy.maxLockMs) : 0;
  return { failures, windowStart: fresh ? now : prev.windowStart, lockedUntil };
}

/** How long a key's state must be kept: until its window or its lock is over, whichever is later. */
export function throttleStateExpiry(state: ThrottleState, policy: ThrottlePolicy): number {
  return Math.max(state.windowStart + policy.windowMs, state.lockedUntil) + 1;
}

/** What one more failure resulted in: the failures counted in the current window, and the lock (0 = none). */
export interface FailResult {
  failures: number;
  lockedUntil: number;
}

export interface RateLimitStore {
  /** Record one failure for `key` under `policy`. */
  fail(key: string, policy: ThrottlePolicy, now: number): Promise<FailResult>;
  /** Milliseconds until `key` may try again (0 = allowed now). */
  retryAfter(key: string, now: number): Promise<number>;
  /** Forget `key` (after a success). */
  reset(key: string): Promise<void>;
  /** Forget every key (tests). */
  clear(): Promise<void>;
}

/** Bounded in-memory store: entries expire, and the oldest are evicted beyond `maxKeys`. */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly entries = new Map<string, { state: ThrottleState; expiresAt: number }>();
  constructor(private readonly maxKeys = 10_000) {}

  private current(key: string, now: number): ThrottleState | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return e.state;
  }

  async fail(key: string, policy: ThrottlePolicy, now: number): Promise<FailResult> {
    const state = nextThrottleState(this.current(key, now), policy, now);
    // Re-insert so Map order stays "least recently written first".
    this.entries.delete(key);
    this.entries.set(key, { state, expiresAt: throttleStateExpiry(state, policy) });
    while (this.entries.size > this.maxKeys) this.entries.delete(this.entries.keys().next().value!);
    return { failures: state.failures, lockedUntil: state.lockedUntil };
  }

  async retryAfter(key: string, now: number) {
    const s = this.current(key, now);
    return s && s.lockedUntil > now ? s.lockedUntil - now : 0;
  }

  async reset(key: string) {
    this.entries.delete(key);
  }

  async clear() {
    this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }
}

export class FailureThrottle {
  constructor(
    private readonly store: RateLimitStore,
    private readonly policy: ThrottlePolicy,
  ) {}

  /** Milliseconds until the key may try again (0 = allowed now). */
  retryAfter(key: string, now: number): Promise<number> {
    return this.store.retryAfter(key, now);
  }

  /** Record a failure; may lock the key. */
  async fail(key: string, now: number): Promise<void> {
    await this.store.fail(key, this.policy, now);
  }

  /** Forget the key (after a successful sign-in). */
  succeed(key: string): Promise<void> {
    return this.store.reset(key);
  }
}
