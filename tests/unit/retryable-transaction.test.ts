/**
 * retryableTransaction (Task 2.5): atomic retries without duplicated side effects. MOCKED DATABASE: an
 * in-memory store whose interactive transactions work on a copy that is committed only if the callback
 * succeeds — as a real transaction is rolled back. Deadlocks are injected as the Prisma errors MySQL
 * produces (P2034). Nothing here runs against MySQL or PostgreSQL.
 */
import { testDatabaseUrl } from "../support/test-database-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DriverAdapterError } from "@prisma/driver-adapter-utils";
import { Prisma } from "@/generated/prisma/client";

type Attempt = { id: string; assessmentId: string; candidateId: string; learnerId: string; status: string; lockedAt: Date | null };
type State = { attempts: Map<string, Attempt>; audits: Record<string, unknown>[] };

const h = vi.hoisted(() => ({
  provider: "mysql" as "mysql" | "postgresql",
  committed: null as unknown as State,
  /** Transaction attempts started (each $transaction call). */
  transactions: 0,
  /** Throw a deadlock from inside these transaction numbers (1-based), at `deadlockAt`. */
  deadlockIn: new Set<number>(),
  deadlockAt: "afterAudit" as "beforeWrite" | "afterAudit",
}));

const clone = (s: State): State => ({ attempts: new Map([...s.attempts].map(([k, v]) => [k, { ...v }])), audits: s.audits.map((a) => ({ ...a })) });
const deadlock = () =>
  new Prisma.PrismaClientKnownRequestError("Transaction failed due to a write conflict or a deadlock. Please retry your transaction", {
    code: "P2034",
    clientVersion: "7.10.0",
    meta: { driverAdapterError: new DriverAdapterError({ kind: "TransactionWriteConflict", originalCode: "1213", originalMessage: "Deadlock found when trying to get lock" } as never) },
  });
const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
  Object.entries(where).every(([k, v]) => (v !== null && typeof v === "object" && !(v instanceof Date) ? true : row[k] === v));

function client(s: State, txNumber: number | null) {
  const maybeDeadlock = (point: typeof h.deadlockAt) => {
    if (txNumber !== null && h.deadlockIn.has(txNumber) && h.deadlockAt === point) throw deadlock();
  };
  return {
    assessment: { count: async () => 1 },
    assessmentAttempt: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const a = [...s.attempts.values()].find((x) => matches(x, where));
        return a ? { ...a, learner: { name: "Lina" } } : null;
      },
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => s.attempts.get(where.id)!,
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Attempt> }) => {
        maybeDeadlock("beforeWrite");
        const hits = [...s.attempts.values()].filter((x) => matches(x, where));
        for (const a of hits) Object.assign(a, data);
        return { count: hits.length };
      },
    },
    auditLog: {
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        s.audits.push(...data);
        maybeDeadlock("afterAudit"); // the write happened inside the transaction, then the deadlock
      },
    },
  };
}

const fakeDb = {
  ...client(new Proxy({} as State, { get: (_t, k) => h.committed[k as keyof State] }), null),
  /** Interactive transaction: a copy, committed only when the callback succeeds (a throw = rollback). */
  $transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => {
    const n = ++h.transactions;
    const draft = clone(h.committed);
    const result = await fn(client(draft, n));
    h.committed = draft;
    return result;
  },
};

vi.mock("@/server/db", () => ({ db: fakeDb }));
// The real module (DATABASE_PROVIDERS, parseDatabaseProvider), with the provider switchable per test.
vi.mock("@/server/db-provider", async (importOriginal) => ({ ...(await importOriginal<object>()), get databaseProvider() { return h.provider; } }));
vi.mock("@/server/services/attempts", async (importOriginal) => ({ ...(await importOriginal<object>()), closeExpiredAttempts: async () => 0 }));
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // the provider under test (tests/support/test-database-env.ts)

const { retryableTransaction, transaction, emitMonitoringEvent } = await import("@/server/realtime/publish");
const { lockAttempt } = await import("@/server/services/attempt-lock");
const { ConflictError } = await import("@/lib/errors");
const { monitoringBus } = await import("@/server/realtime/bus");

const NOW = new Date("2026-12-03T10:00:00Z");
const admin = { id: "admin", email: "admin@example.com", name: "Admin", role: "ADMIN" as const };

let published: { type: string; attemptId: string | null }[] = [];
let unsubscribe = () => {};
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  h.provider = "mysql";
  h.transactions = 0;
  h.deadlockIn = new Set();
  h.deadlockAt = "afterAudit";
  h.committed = { attempts: new Map([["att-1", { id: "att-1", assessmentId: "exam-A", candidateId: "cand-1", learnerId: "lina", status: "IN_PROGRESS", lockedAt: null }]]), audits: [] };
  published = [];
  unsubscribe();
  unsubscribe = monitoringBus.subscribe("exam-A", (e) => void published.push({ type: e.type, attemptId: e.attemptId }));
  warn?.mockRestore();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("retryableTransaction: events of a rolled-back attempt are never published (MySQL policy)", () => {
  it("attempt 1 emits then deadlocks; attempt 2 commits: only attempt 2's events are published, once", async () => {
    const result = await retryableTransaction("test.op", async () => {
      const n = h.transactions;
      emitMonitoringEvent("ATTEMPT_LOCKED", "exam-A", `from-attempt-${n}`, NOW);
      if (n === 1) throw deadlock();
      return n;
    });
    expect(result).toBe(2);
    expect(published).toEqual([{ type: "ATTEMPT_LOCKED", attemptId: "from-attempt-2" }]);
  });

  it("exhausted retries: nothing published at all", async () => {
    await expect(
      retryableTransaction("test.op", async () => {
        emitMonitoringEvent("ATTEMPT_LOCKED", "exam-A", `from-attempt-${h.transactions}`, NOW);
        throw deadlock();
      }),
    ).rejects.toMatchObject({ code: "P2034" });
    expect(h.transactions).toBe(3);
    expect(published).toEqual([]);
  });

  it("a permanent error: one attempt, nothing published", async () => {
    await expect(
      retryableTransaction("test.op", async () => {
        emitMonitoringEvent("ATTEMPT_LOCKED", "exam-A", "x", NOW);
        throw new ConflictError("This attempt is already locked.");
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(h.transactions).toBe(1);
    expect(published).toEqual([]);
  });

  it("the plain transaction() wrapper never retries (unchanged)", async () => {
    await expect(transaction(async () => Promise.reject(deadlock()))).rejects.toMatchObject({ code: "P2034" });
    expect(h.transactions).toBe(1);
  });
});

describe("a real exam service (lockAttempt) under an injected deadlock", () => {
  it("MySQL: the deadlocked attempt is rolled back and retried — exactly one lock, one audit row, one event", async () => {
    h.deadlockIn = new Set([1]); // first transaction: audit row written, then deadlock
    const r = await lockAttempt(admin, { assessmentId: "exam-A", attemptId: "att-1", reason: "Leaving the exam repeatedly" }, NOW);
    expect(r.lockedAt).toEqual(NOW);
    expect(h.transactions).toBe(2);
    expect(h.committed.attempts.get("att-1")!.lockedAt).toEqual(NOW);
    expect(h.committed.audits).toHaveLength(1);
    expect(h.committed.audits[0]).toMatchObject({ action: "attempt.locked", entityId: "att-1" });
    expect(published).toEqual([{ type: "ATTEMPT_LOCKED", attemptId: "att-1" }]);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({ evt: "db.transaction_retry", label: "attempt.lock", kind: "WRITE_CONFLICT_OR_DEADLOCK", attempt: 1 });
  });

  it("MySQL: a deadlock before any write, then success — same single outcome", async () => {
    h.deadlockIn = new Set([1]);
    h.deadlockAt = "beforeWrite";
    await lockAttempt(admin, { assessmentId: "exam-A", attemptId: "att-1", reason: "Leaving the exam repeatedly" }, NOW);
    expect(h.committed.audits).toHaveLength(1);
    expect(published).toHaveLength(1);
  });

  it("MySQL: deadlocks on every attempt — the error surfaces, nothing is committed or published", async () => {
    h.deadlockIn = new Set([1, 2, 3]);
    await expect(lockAttempt(admin, { assessmentId: "exam-A", attemptId: "att-1", reason: "Leaving the exam repeatedly" }, NOW)).rejects.toMatchObject({ code: "P2034" });
    expect(h.transactions).toBe(3);
    expect(h.committed.attempts.get("att-1")!.lockedAt).toBeNull();
    expect(h.committed.audits).toEqual([]);
    expect(published).toEqual([]);
  });

  it("a business conflict after a retry is reported as such (the retry re-reads current state)", async () => {
    h.deadlockIn = new Set([1]);
    // Between the attempts another proctor locks it (committed state changes).
    const original = fakeDb.$transaction;
    fakeDb.$transaction = async (fn) => {
      if (h.transactions === 1) h.committed.attempts.get("att-1")!.lockedAt = new Date("2026-12-03T09:59:00Z");
      return original(fn);
    };
    try {
      await expect(lockAttempt(admin, { assessmentId: "exam-A", attemptId: "att-1", reason: "Leaving the exam repeatedly" }, NOW)).rejects.toThrow("This attempt is already locked.");
    } finally {
      fakeDb.$transaction = original;
    }
    expect(h.transactions).toBe(2);
    expect(h.committed.audits).toEqual([]);
    expect(published).toEqual([]);
  });

  it("PostgreSQL: unchanged — the deadlock surfaces at once, nothing committed or published", async () => {
    h.provider = "postgresql";
    h.deadlockIn = new Set([1]);
    await expect(lockAttempt(admin, { assessmentId: "exam-A", attemptId: "att-1", reason: "Leaving the exam repeatedly" }, NOW)).rejects.toMatchObject({ code: "P2034" });
    expect(h.transactions).toBe(1);
    expect(h.committed.audits).toEqual([]);
    expect(published).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

/**
 * Retries are opt-in, per reviewed operation (no retries around arbitrary transactions). Adding one
 * means checking its callback has no effects outside the transaction — then add it here.
 */
describe("opt-in inventory", () => {
  it("exactly the reviewed exam and assessment-state operations retry", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const root = path.resolve(__dirname, "../..");
    const walk = (dir: string): string[] =>
      readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) => {
        const rel = path.posix.join(dir, d.name);
        return d.isDirectory() ? (rel === "src/generated" ? [] : walk(rel)) : /\.tsx?$/.test(d.name) ? [rel] : [];
      });
    const labels = walk("src")
      .flatMap((f) => [...readFileSync(path.join(root, f), "utf8").matchAll(/retryableTransaction\("([a-z_.]+)"/g)].map((m) => `${f}: ${m[1]}`))
      .sort();
    expect(labels).toEqual(
      [
        "src/server/services/assessment-pause.ts: assessment.pause",
        "src/server/services/assessment-pause.ts: assessment.resume",
        "src/server/services/assessments.ts: assessment.transition",
        "src/server/services/attempt-extension.ts: attempt.extend",
        "src/server/services/attempt-extension.ts: attempt.extend_bulk",
        "src/server/services/attempt-lock.ts: attempt.lock",
        "src/server/services/attempt-termination.ts: attempt.terminate",
        "src/server/services/attempt-termination.ts: attempt.terminate_all",
        "src/server/services/attempts.ts: attempt.clock",
        "src/server/services/attempts.ts: attempt.close_expired",
        "src/server/services/attempts.ts: attempt.overview",
        "src/server/services/attempts.ts: attempt.overview_close",
        "src/server/services/attempts.ts: attempt.proctoring_event",
        "src/server/services/attempts.ts: attempt.save",
        "src/server/services/attempts.ts: attempt.start",
        "src/server/services/attempts.ts: attempt.start_view",
        "src/server/services/attempts.ts: attempt.submit",
        "src/server/services/attempts.ts: attempt.view",
      ].sort(),
    );
  });
});
