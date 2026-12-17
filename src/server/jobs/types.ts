/*
 * Durable jobs (Task 3.3F, phase 1): the contract between the runner and the database.
 *
 * Every time decision — is a job due, is a lease still valid, when may a retry run — is made in SQL
 * with the DATABASE's UTC clock, never the application server's. The runner only passes durations
 * (lease length, retry delay); the store adds them to the database's own "now".
 *
 * A claim is identified by (id, leaseOwner, attempts): leaseOwner is unique per claim batch, and
 * attempts changes with every claim. Every write after the claim matches only while the job is still
 * RUNNING under that exact claim AND its lease has not expired by database time, so a worker that lost
 * its lease (crash recovery, takeover, slow event loop) can never change the job again.
 */

/** One claim of one job: what every ownership-checked write must name. */
export interface JobLease {
  id: string;
  /** Unique per claim batch (`<workerId>#<random>`). */
  leaseOwner: string;
  /** The attempt count this claim produced. */
  attempts: number;
}

/** A job this worker has just claimed (status RUNNING, lease held). */
export interface ClaimedJob extends JobLease {
  type: string;
  /** The stored payload, parsed; handlers validate it. Never logged. */
  payload: unknown;
  maxAttempts: number;
  /** Database time at the claim (the job's startedAt). Handlers use it as "now". */
  claimedAt: Date;
  /** Database time when the lease runs out unless renewed (diagnostics only — never compared with app time). */
  leaseExpiresAt: Date;
}

/** A RUNNING job whose lease expired (database time), as recovery finds it. */
export interface ExpiredJob {
  id: string;
  type: string;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
}

/** What recovery does with an expired job: retry later, or give up. */
export type RecoveryPlan = { kind: "retry"; delayMs: number } | { kind: "dead" };

export interface RecoveredJob extends ExpiredJob {
  outcome: RecoveryPlan["kind"];
}

/**
 * The job table operations, one implementation per database (store-postgresql.ts, store-mysql.ts).
 * Each method is one short statement or one short transaction; none runs handler code or I/O.
 * Methods that return a boolean are ownership-checked: false means this claim no longer owns the job
 * (lease expired, recovered or taken over) and nothing was written.
 */
export interface JobStore {
  readonly provider: "postgresql" | "mysql";

  /**
   * Claim up to `limit` PENDING jobs of the given types that are due (runAt <= database now), oldest
   * runAt first. Rows another worker is claiming are skipped, never claimed twice. Each claimed job
   * becomes RUNNING with lease `leaseOwner` until database now + leaseMs, attempts + 1, startedAt now.
   */
  claimDue(args: { leaseOwner: string; types: readonly string[]; limit: number; leaseMs: number }): Promise<ClaimedJob[]>;

  /** Extend a held lease to database now + leaseMs. */
  renewLease(lease: JobLease, leaseMs: number): Promise<boolean>;

  /** SUCCEEDED, completedAt = database now. */
  complete(lease: JobLease): Promise<boolean>;

  /** Back to PENDING, runAt = database now + delayMs; the attempt stays counted. */
  retry(lease: JobLease, args: { delayMs: number; error: string }): Promise<boolean>;

  /** DEAD (permanent failure or attempts used up), completedAt = database now. */
  fail(lease: JobLease, args: { error: string }): Promise<boolean>;

  /**
   * Graceful release (controlled shutdown, work stopped at a safe point): back to PENDING, runnable
   * at once, and the claim's attempt is given back (attempts - 1) — a release is not a failure.
   */
  release(lease: JobLease): Promise<boolean>;

  /**
   * Take back up to `limit` RUNNING jobs whose lease expired (database time): `plan` decides, per
   * job, retry (PENDING after a delay; the attempt stays counted) or dead. One short transaction;
   * rows another worker is recovering are skipped.
   */
  recoverExpired(args: { limit: number; error: string; plan: (job: ExpiredJob) => RecoveryPlan }): Promise<RecoveredJob[]>;

  /**
   * Record a PENDING job, runnable at once (runAt = database now, no payload), unless a job with
   * this `dedupeKey` already exists in any status — then nothing is written. The key is compared
   * exactly (case-sensitive) on both databases. Returns whether this call created the job. Database
   * errors (other than the dedupe conflict itself) are thrown, never swallowed.
   */
  ensureScheduled(args: { type: string; dedupeKey: string; maxAttempts: number }): Promise<{ created: boolean }>;

  /**
   * Whether any job of this type is unfinished — PENDING (due or waiting for a retry) or RUNNING
   * (including a RUNNING job whose lease has expired but which recovery hasn't moved yet). One
   * read-only statement; SUCCEEDED and DEAD jobs don't count.
   */
  hasUnfinished(type: string): Promise<boolean>;

  /** The database's current UTC time: the clock for scheduling decisions (and drift diagnostics). */
  now(): Promise<Date>;
}

/** A failure that retrying can't fix (invalid payload, missing record, …): the job goes straight to DEAD. */
export class PermanentJobError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PermanentJobError";
  }
}

/**
 * Thrown by a handler — through `ctx.throwIfInterrupted()` — when the runner asked it to stop and it is
 * at a safe point: no business transaction open, no external call in flight. Only this error lets a
 * shutdown release the job without using up an attempt.
 */
export class JobInterruptedError extends Error {
  constructor(readonly reason: InterruptReason) {
    super(`Job interrupted (${reason}).`);
    this.name = "JobInterruptedError";
  }
}

/** Why the runner interrupted a handler. */
export type InterruptReason = "shutdown" | "lease_lost" | "lease_unconfirmed";

/** What a handler receives. */
export interface JobContext {
  job: Readonly<ClaimedJob>;
  /** Database time at the claim. Use it, not `new Date()`, for any time decision the handler makes. */
  now: Date;
  /** Aborted when the runner wants the handler to stop (reason: an InterruptReason). */
  signal: AbortSignal;
  /** Call at safe points: throws JobInterruptedError if the runner asked the handler to stop. */
  throwIfInterrupted(): void;
}

export interface JobHandler {
  /** The job type it runs, e.g. "assessment.time_sweep". */
  type: string;
  /** Retry policy kind: a normal job, or a recurring tick with its period. */
  retry: { kind: "normal" } | { kind: "tick"; periodMs: number };
  run(ctx: JobContext): Promise<void>;
}
