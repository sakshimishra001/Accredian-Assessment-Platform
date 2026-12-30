/*
 * Retry policy for durable jobs (approved defaults, Task 3.3E/3.3F):
 * - Normal jobs: at most 5 attempts; backoff 30 s · 2^(n-1), capped at 30 min.
 * - Recurring ticks: at most 3 attempts; backoff 5 s · 2^(n-1), capped at the tick period.
 * Both use "equal jitter": half the capped delay is fixed, the other half random — so a delay never
 * exceeds its cap and never drops below half of it.
 *
 * maxAttempts is stored on each job when it is recorded (the row's value is what the runner obeys);
 * these constants are the values to record. Durations only: the store adds them to database time.
 */

export interface BackoffPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const NORMAL_JOB_POLICY: Readonly<BackoffPolicy> = { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 30 * 60_000 };

const TICK_MAX_ATTEMPTS = 3;
const TICK_BASE_DELAY_MS = 5_000;

/** A recurring tick's policy: its retries never outlast its period (the next tick replaces it). */
export function tickJobPolicy(periodMs: number): BackoffPolicy {
  if (!Number.isInteger(periodMs) || periodMs <= 0) throw new Error("A tick period must be a positive whole number of milliseconds.");
  return { maxAttempts: TICK_MAX_ATTEMPTS, baseDelayMs: TICK_BASE_DELAY_MS, maxDelayMs: periodMs };
}

/**
 * Delay before the next run after failed attempt `attempt` (1-based: the attempt count the claim
 * produced). Equal jitter: ceiling/2 + random·ceiling/2, where ceiling = min(max, base · 2^(attempt-1)).
 */
export function retryDelayMs(policy: BackoffPolicy, attempt: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt));
  // 2^(n-1) overflows to Infinity for huge n; min() keeps the cap.
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (n - 1));
  const half = ceiling / 2;
  return Math.floor(half + random() * half);
}

/** True when the claim that just failed was the job's last allowed attempt. */
export function attemptsExhausted(job: { attempts: number; maxAttempts: number }): boolean {
  return job.attempts >= job.maxAttempts;
}
