/*
 * Repeat a server call while the server reports it was too busy to handle it ("retryable": nothing
 * was changed). Used for Start: at an exam's start bell many learners press Start in the same second,
 * and the few who find every database connection taken are retried automatically instead of seeing
 * an error. Starting is idempotent: a repeated start resumes the attempt the first one created.
 */

/** Tries in all, including the first. With the delays below a learner waits at most ~20 s in total. */
export const BUSY_RETRY_TRIES = 4;

/** Delay before retry n (1-based): 2 s, 4 s, 8 s, each scaled by a random 0.5-1.5 so learners don't retry in step. */
export function busyRetryDelayMs(retry: number, random: () => number): number {
  return Math.round(2000 * 2 ** (retry - 1) * (0.5 + random()));
}

type Result = { ok: true } | { ok: false; retryable?: boolean };

export async function retryWhileBusy<R extends Result>(
  call: () => Promise<R>,
  deps: { sleep?: (ms: number) => Promise<void>; random?: () => number; onRetry?: (retry: number) => void } = {},
): Promise<R> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  for (let tryNo = 1; ; tryNo++) {
    const result = await call();
    if (result.ok || !result.retryable || tryNo >= BUSY_RETRY_TRIES) return result;
    deps.onRetry?.(tryNo);
    await sleep(busyRetryDelayMs(tryNo, random));
  }
}
