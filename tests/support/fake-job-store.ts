import type { ClaimedJob, ExpiredJob, JobLease, JobStore, RecoveredJob, RecoveryPlan } from "@/server/jobs/types";

/**
 * An in-memory JobStore for runner tests. It mirrors the SQL stores' rules — not their SQL:
 * - a "database clock" (`dbNow`, ms) that only the test moves; the application clock is never read;
 * - claims are atomic (each claim's critical section runs without yielding, like SKIP LOCKED + update);
 * - ownership-checked writes match only (id, RUNNING, leaseOwner, attempts) with leaseExpiresAt > now;
 * - recovery takes RUNNING jobs with leaseExpiresAt < now.
 * Whether the real SQL behaves the same is checked separately (SQL text tests) and, later, on real
 * databases.
 */
export interface FakeJobRow {
  id: string;
  type: string;
  payload: unknown;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "DEAD";
  runAt: number;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  lastError: string | null;
  startedAt: number | null;
  completedAt: number | null;
  dedupeKey?: string | null;
}

export class FakeJobStore implements JobStore {
  readonly provider = "postgresql" as const;
  readonly rows = new Map<string, FakeJobRow>();
  dbNow = Date.UTC(2026, 11, 7, 9, 0, 0);
  /** Every call, in order (method names) — to check what the runner did. */
  readonly calls: string[] = [];
  /** Make the next calls of a method throw (simulated database errors). */
  readonly failNext = new Map<keyof JobStore, number>();

  add(row: Partial<FakeJobRow> & { id: string; type: string }): FakeJobRow {
    const full: FakeJobRow = {
      payload: null,
      status: "PENDING",
      runAt: this.dbNow,
      attempts: 0,
      maxAttempts: 5,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      startedAt: null,
      completedAt: null,
      ...row,
    };
    this.rows.set(full.id, full);
    return full;
  }

  advance(ms: number) {
    this.dbNow += ms;
  }

  get(id: string): FakeJobRow {
    const row = this.rows.get(id);
    if (!row) throw new Error(`no job ${id}`);
    return row;
  }

  private async enter(method: keyof JobStore) {
    this.calls.push(method);
    // Yield once so concurrent callers interleave between (not inside) operations.
    await Promise.resolve();
    const n = this.failNext.get(method) ?? 0;
    if (n > 0) {
      this.failNext.set(method, n - 1);
      throw new Error(`simulated database error in ${method}`);
    }
  }

  private owned(lease: JobLease): FakeJobRow | null {
    const row = this.rows.get(lease.id);
    if (!row || row.status !== "RUNNING" || row.leaseOwner !== lease.leaseOwner || row.attempts !== lease.attempts) return null;
    if (row.leaseExpiresAt === null || !(row.leaseExpiresAt > this.dbNow)) return null;
    return row;
  }

  private clearLease(row: FakeJobRow) {
    row.leaseOwner = null;
    row.leaseExpiresAt = null;
  }

  async claimDue({ leaseOwner, types, limit, leaseMs }: { leaseOwner: string; types: readonly string[]; limit: number; leaseMs: number }): Promise<ClaimedJob[]> {
    await this.enter("claimDue");
    const due = [...this.rows.values()]
      .filter((r) => r.status === "PENDING" && r.runAt <= this.dbNow && types.includes(r.type))
      .sort((a, b) => a.runAt - b.runAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit);
    return due.map((r) => {
      r.status = "RUNNING";
      r.leaseOwner = leaseOwner;
      r.leaseExpiresAt = this.dbNow + leaseMs;
      r.attempts += 1;
      r.startedAt = this.dbNow;
      return {
        id: r.id,
        type: r.type,
        payload: r.payload,
        attempts: r.attempts,
        maxAttempts: r.maxAttempts,
        leaseOwner,
        claimedAt: new Date(this.dbNow),
        leaseExpiresAt: new Date(r.leaseExpiresAt),
      };
    });
  }

  async renewLease(lease: JobLease, leaseMs: number) {
    await this.enter("renewLease");
    const row = this.owned(lease);
    if (!row) return false;
    row.leaseExpiresAt = this.dbNow + leaseMs;
    return true;
  }

  async complete(lease: JobLease) {
    await this.enter("complete");
    const row = this.owned(lease);
    if (!row) return false;
    row.status = "SUCCEEDED";
    row.completedAt = this.dbNow;
    this.clearLease(row);
    return true;
  }

  async retry(lease: JobLease, { delayMs, error }: { delayMs: number; error: string }) {
    await this.enter("retry");
    const row = this.owned(lease);
    if (!row) return false;
    row.status = "PENDING";
    row.runAt = this.dbNow + delayMs;
    row.lastError = error;
    this.clearLease(row);
    return true;
  }

  async fail(lease: JobLease, { error }: { error: string }) {
    await this.enter("fail");
    const row = this.owned(lease);
    if (!row) return false;
    row.status = "DEAD";
    row.completedAt = this.dbNow;
    row.lastError = error;
    this.clearLease(row);
    return true;
  }

  async release(lease: JobLease) {
    await this.enter("release");
    const row = this.owned(lease);
    if (!row) return false;
    row.status = "PENDING";
    row.runAt = this.dbNow;
    row.attempts -= 1;
    this.clearLease(row);
    return true;
  }

  async recoverExpired({ limit, error, plan }: { limit: number; error: string; plan: (job: ExpiredJob) => RecoveryPlan }): Promise<RecoveredJob[]> {
    await this.enter("recoverExpired");
    const expired = [...this.rows.values()]
      .filter((r) => r.status === "RUNNING" && r.leaseExpiresAt !== null && r.leaseExpiresAt < this.dbNow)
      .slice(0, limit);
    return expired.map((r) => {
      const job: ExpiredJob = { id: r.id, type: r.type, attempts: r.attempts, maxAttempts: r.maxAttempts, leaseOwner: r.leaseOwner };
      const decision = plan(job);
      if (decision.kind === "retry") {
        r.status = "PENDING";
        r.runAt = this.dbNow + decision.delayMs;
      } else {
        r.status = "DEAD";
        r.completedAt = this.dbNow;
      }
      r.lastError = error;
      this.clearLease(r);
      return { ...job, outcome: decision.kind };
    });
  }

  /** Exact (case-sensitive) key match against every row, whatever its status, like the unique index. */
  async ensureScheduled({ type, dedupeKey, maxAttempts }: { type: string; dedupeKey: string; maxAttempts: number }) {
    await this.enter("ensureScheduled");
    if ([...this.rows.values()].some((r) => r.dedupeKey === dedupeKey)) return { created: false };
    this.add({ id: `scheduled-${this.rows.size + 1}`, type, maxAttempts, dedupeKey });
    return { created: true };
  }

  async hasUnfinished(type: string) {
    await this.enter("hasUnfinished");
    return [...this.rows.values()].some((r) => r.type === type && (r.status === "PENDING" || r.status === "RUNNING"));
  }

  async now() {
    await this.enter("now");
    return new Date(this.dbNow);
  }
}
