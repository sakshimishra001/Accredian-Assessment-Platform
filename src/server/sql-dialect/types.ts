import type { DbClient, DbTx } from "../db";

/**
 * The application's database-specific SQL — four statements Prisma's query API can't express — as one
 * implementation per database. Only the SQL lives here: callers keep the business rules (validation,
 * chunking, audit entries, events, error messages). Every value is a bound parameter.
 */
export interface SqlDialect {
  readonly provider: "postgresql" | "mysql";

  /**
   * Email outbox: atomically claim up to `limit` due rows (PENDING and due, or SENDING with an expired
   * lease), oldest first — status SENDING, lease until `leaseUntil`, attempts + 1, lastAttemptAt `now`.
   * Rows another worker is claiming are skipped, never claimed twice. Returns the claimed ids.
   */
  claimDueEmails(client: DbClient, args: { now: Date; leaseUntil: Date; limit: number }): Promise<string[]>;

  /**
   * Pause credit: add `seconds` to pausedSeconds and to deadlineAt of every IN_PROGRESS attempt of the
   * assessment that had started by `pausedAt`. Returns how many attempts were credited.
   */
  creditPausedAttempts(tx: DbTx, args: { assessmentId: string; pausedAt: Date; seconds: number }): Promise<number>;

  /**
   * Bulk termination: move every IN_PROGRESS attempt of the assessment to TERMINATED (who, when, why).
   * Returns exactly the attempts this call terminated.
   */
  terminateRunningAttempts(
    tx: DbTx,
    args: { assessmentId: string; now: Date; actorId: string; reason: string },
  ): Promise<{ id: string; candidateId: string; learnerId: string }[]>;

  /**
   * Learner passwords, one chunk: set each learner's passwordHash, only where the user is still a
   * LEARNER and — unless `hadPassword` — still has no password. Returns the number of rows matched,
   * which the caller compares with the chunk size.
   */
  setLearnerPasswordHashes(tx: DbTx, rows: { id: string; hash: string; hadPassword: boolean }[]): Promise<number>;
}

/** A dialect implementation found the database in a state its locking rules exclude. The transaction is rolled back. */
export class SqlInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlInvariantError";
  }
}
