import "server-only";
import { Prisma } from "@/generated/prisma/client";
import type { DatabaseProvider } from "./db-provider";

/*
 * Bounded retries for transactions that failed for a transient, concurrency-related reason. Only
 * whole transactions are retried (the failed one was rolled back), and only where the caller opted in
 * (`retryableTransaction` in realtime/publish.ts) after checking its callback has no side effects
 * outside the transaction. See docs/implementation/mysql/TRANSACTIONS_AND_ISOLATION.md.
 */

/** Why a transaction failed transiently. Anything else is permanent and never retried. */
export type TransientKind =
  /** P2034: write conflict or deadlock (PostgreSQL 40001 / 40P01, MySQL 1213). The transaction was rolled back. */
  | "WRITE_CONFLICT_OR_DEADLOCK"
  /** MySQL 1205: lock wait timeout (Prisma has no code for it: P2039 with the MySQL error number). */
  | "LOCK_WAIT_TIMEOUT";

const MYSQL_LOCK_WAIT_TIMEOUT = 1205;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The transient kind of a failure, or null for every other error (validation, authorization, unique constraint, …). */
export function transientKind(err: unknown): TransientKind | null {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return null;
  if (err.code === "P2034") return "WRITE_CONFLICT_OR_DEADLOCK";
  const adapterError = isRecord(err.meta) ? err.meta.driverAdapterError : undefined;
  const cause = isRecord(adapterError) ? adapterError.cause : undefined;
  if (isRecord(cause) && cause.kind === "mysql" && (cause.code === MYSQL_LOCK_WAIT_TIMEOUT || cause.originalCode === String(MYSQL_LOCK_WAIT_TIMEOUT))) {
    return "LOCK_WAIT_TIMEOUT";
  }
  return null;
}

export interface RetryPolicy {
  /** Total attempts, including the first (1 = never retry). */
  maxAttempts: number;
  /** Transient kinds that are retried; other transient kinds fail at once, like permanent errors. */
  retryOn: readonly TransientKind[];
  /** Backoff before retry n: a random delay in [0, min(maxDelayMs, baseDelayMs · 2^(n-1))) ("full jitter"). */
  baseDelayMs: number;
  maxDelayMs: number;
}

/**
 * Per database:
 * - PostgreSQL: no retries — exactly the behaviour before this module (it runs READ COMMITTED and its
 *   deadlocks are rare; enabling retries there is a separate decision).
 * - MySQL: up to 3 attempts on deadlock / write conflict. InnoDB rolls the victim back at once, so a
 *   quick retry usually succeeds. A lock wait timeout is NOT retried: the request has already waited
 *   innodb_lock_wait_timeout (50 s by default) and another wait would outlast any request budget.
 */
export const TRANSACTION_RETRY_POLICIES: Readonly<Record<DatabaseProvider, RetryPolicy>> = {
  postgresql: { maxAttempts: 1, retryOn: [], baseDelayMs: 0, maxDelayMs: 0 },
  mysql: { maxAttempts: 3, retryOn: ["WRITE_CONFLICT_OR_DEADLOCK"], baseDelayMs: 20, maxDelayMs: 200 },
};

/** Delay before the retry that follows failed attempt `failedAttempt` (1-based). */
export function backoffMs(policy: RetryPolicy, failedAttempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (failedAttempt - 1));
  return Math.floor(random() * ceiling);
}

export interface RetryDeps {
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  /** Diagnostics only: ids, kinds, counts — never data. */
  log: (entry: Record<string, unknown>) => void;
}

const defaultDeps: RetryDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  log: (entry) => console.warn(JSON.stringify(entry)),
};

/**
 * Run `work` (one whole transaction, including publishing its events) and run it again — from the
 * start, with fresh reads — when it fails with a transient kind the policy retries. Permanent errors
 * and exhausted retries rethrow the last error unchanged.
 */
export async function retryTransient<T>(work: (attempt: number) => Promise<T>, policy: RetryPolicy, label: string, deps: Partial<RetryDeps> = {}): Promise<T> {
  const { sleep, random, log } = { ...defaultDeps, ...deps };
  for (let attempt = 1; ; attempt++) {
    try {
      return await work(attempt);
    } catch (err) {
      const kind = transientKind(err);
      if (kind === null || !policy.retryOn.includes(kind)) throw err;
      if (attempt >= policy.maxAttempts) {
        log({ evt: "db.transaction_retry_exhausted", label, kind, attempts: attempt });
        throw err;
      }
      const delayMs = backoffMs(policy, attempt, random);
      log({ evt: "db.transaction_retry", label, kind, attempt, delayMs });
      await sleep(delayMs);
    }
  }
}
