/**
 * Transient-failure classification and the bounded retry loop (Task 2.5). Pure logic: the errors are
 * built exactly as the Prisma 7 client builds them from driver adapter errors. No database involved.
 */
import { describe, expect, it, vi } from "vitest";
import { DriverAdapterError } from "@prisma/driver-adapter-utils";
import { Prisma } from "@/generated/prisma/client";
import { ConflictError, ValidationError } from "@/lib/errors";
import { backoffMs, retryTransient, TRANSACTION_RETRY_POLICIES, transientKind, type RetryPolicy } from "@/server/transaction-retry";

const known = (code: string, cause?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError("db error", { code, clientVersion: "7.10.0", meta: cause ? { driverAdapterError: new DriverAdapterError(cause as never) } : undefined });

/** As produced from MySQL 1213 / PostgreSQL 40001 or 40P01 (adapter kind TransactionWriteConflict → P2034). */
const deadlock = () => known("P2034", { kind: "TransactionWriteConflict", originalCode: "1213", originalMessage: "Deadlock found when trying to get lock" });
/** As produced from MySQL 1205 (no Prisma code: adapter kind "mysql" → P2039 "Database error"). */
const lockWaitTimeout = () => known("P2039", { kind: "mysql", code: 1205, originalCode: "1205", originalMessage: "Lock wait timeout exceeded", message: "Lock wait timeout exceeded", state: "HY000" });

const MYSQL = TRANSACTION_RETRY_POLICIES.mysql;
const POSTGRES = TRANSACTION_RETRY_POLICIES.postgresql;

/** A retry harness with recorded sleeps/logs and a fixed jitter. */
function harness() {
  const sleeps: number[] = [];
  const logs: Record<string, unknown>[] = [];
  return { sleeps, logs, deps: { sleep: async (ms: number) => void sleeps.push(ms), random: () => 0.5, log: (e: Record<string, unknown>) => void logs.push(e) } };
}

describe("transientKind", () => {
  it("P2034 (deadlock / write conflict on MySQL and PostgreSQL)", () => {
    expect(transientKind(deadlock())).toBe("WRITE_CONFLICT_OR_DEADLOCK");
    expect(transientKind(known("P2034"))).toBe("WRITE_CONFLICT_OR_DEADLOCK");
  });

  it("MySQL 1205 lock wait timeout, recognised from the adapter error (code or originalCode)", () => {
    expect(transientKind(lockWaitTimeout())).toBe("LOCK_WAIT_TIMEOUT");
    expect(transientKind(known("P2039", { kind: "mysql", originalCode: "1205" }))).toBe("LOCK_WAIT_TIMEOUT");
  });

  it.each([
    ["unique constraint P2002", known("P2002", { kind: "UniqueConstraintViolation", constraint: { index: "x" } })],
    ["foreign key P2003", known("P2003")],
    ["transaction timeout P2028", known("P2028")],
    ["another MySQL error under P2039 (1406 data too long)", known("P2039", { kind: "mysql", code: 1406, originalCode: "1406" })],
    ["a PostgreSQL error under P2039", known("P2039", { kind: "postgres", code: "55P03", originalCode: "55P03" })],
    ["a validation error", new ValidationError("Bad input")],
    ["a conflict (business rule)", new ConflictError("Already submitted")],
    ["a plain Error", new Error("Deadlock found")],
    ["a non-error", "P2034"],
  ])("permanent: %s", (_label, err) => {
    expect(transientKind(err)).toBeNull();
  });
});

describe("policies", () => {
  it("PostgreSQL: one attempt, no retries (behaviour unchanged)", () => {
    expect(POSTGRES).toEqual({ maxAttempts: 1, retryOn: [], baseDelayMs: 0, maxDelayMs: 0 });
  });
  it("MySQL: at most 3 attempts, deadlocks only (lock wait timeouts are not retried)", () => {
    expect(MYSQL.maxAttempts).toBe(3);
    expect(MYSQL.retryOn).toEqual(["WRITE_CONFLICT_OR_DEADLOCK"]);
  });
});

describe("backoffMs (full jitter, exponential, capped)", () => {
  const p: RetryPolicy = { maxAttempts: 9, retryOn: ["WRITE_CONFLICT_OR_DEADLOCK"], baseDelayMs: 20, maxDelayMs: 200 };
  it("stays below min(cap, base · 2^(n-1))", () => {
    const almostOne = () => 0.9999;
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffMs(p, n, almostOne))).toEqual([19, 39, 79, 159, 199, 199]);
  });
  it("is random within that range (0 at the low end)", () => {
    expect(backoffMs(p, 3, () => 0)).toBe(0);
    expect(backoffMs(p, 3, () => 0.5)).toBe(40);
  });
});

describe("retryTransient (MySQL policy)", () => {
  it("retries a deadlock and returns the first success: 3 attempts, 2 backoffs, logged with the label", async () => {
    const h = harness();
    const work = vi.fn(async (attempt: number) => {
      if (attempt < 3) throw deadlock();
      return "committed";
    });
    await expect(retryTransient(work, MYSQL, "attempt.save", h.deps)).resolves.toBe("committed");
    expect(work).toHaveBeenCalledTimes(3);
    expect(h.sleeps).toEqual([10, 20]); // random 0.5 × ceilings 20, 40
    expect(h.logs).toEqual([
      { evt: "db.transaction_retry", label: "attempt.save", kind: "WRITE_CONFLICT_OR_DEADLOCK", attempt: 1, delayMs: 10 },
      { evt: "db.transaction_retry", label: "attempt.save", kind: "WRITE_CONFLICT_OR_DEADLOCK", attempt: 2, delayMs: 20 },
    ]);
  });

  it("is bounded: after 3 deadlocks the last error is rethrown unchanged", async () => {
    const h = harness();
    const errors = [deadlock(), deadlock(), deadlock()];
    const work = vi.fn(async (attempt: number) => {
      throw errors[attempt - 1];
    });
    const err = await retryTransient(work, MYSQL, "attempt.submit", h.deps).catch((e) => e);
    expect(err).toBe(errors[2]);
    expect(work).toHaveBeenCalledTimes(3);
    expect(h.sleeps).toHaveLength(2);
    expect(h.logs.at(-1)).toEqual({ evt: "db.transaction_retry_exhausted", label: "attempt.submit", kind: "WRITE_CONFLICT_OR_DEADLOCK", attempts: 3 });
  });

  it.each([
    ["a validation error", () => new ValidationError("Bad")],
    ["a business conflict", () => new ConflictError("Already submitted")],
    ["a unique-constraint violation", () => known("P2002")],
    ["a transaction timeout", () => known("P2028")],
    ["a lock wait timeout", lockWaitTimeout],
  ])("does not retry %s: one attempt, no backoff, no retry log", async (_label, make) => {
    const h = harness();
    const thrown = make();
    const work = vi.fn(async () => {
      throw thrown;
    });
    expect(await retryTransient(work, MYSQL, "x", h.deps).catch((e) => e)).toBe(thrown);
    expect(work).toHaveBeenCalledOnce();
    expect(h.sleeps).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it("a deadlock followed by a permanent error stops at the permanent error", async () => {
    const h = harness();
    const permanent = new ConflictError("Already submitted");
    const work = vi.fn(async (attempt: number) => {
      throw attempt === 1 ? deadlock() : permanent;
    });
    expect(await retryTransient(work, MYSQL, "x", h.deps).catch((e) => e)).toBe(permanent);
    expect(work).toHaveBeenCalledTimes(2);
  });
});

describe("retryTransient (PostgreSQL policy): unchanged behaviour", () => {
  it("a deadlock is thrown at once, as before", async () => {
    const h = harness();
    const thrown = deadlock();
    const work = vi.fn(async () => {
      throw thrown;
    });
    expect(await retryTransient(work, POSTGRES, "x", h.deps).catch((e) => e)).toBe(thrown);
    expect(work).toHaveBeenCalledOnce();
    expect(h.sleeps).toEqual([]);
    expect(h.logs).toEqual([]);
  });
});
