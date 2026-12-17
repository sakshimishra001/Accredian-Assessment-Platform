/**
 * Job store + runner on a REAL PostgreSQL database (Task 3.3F phase 1 validation).
 *
 * Runs against the integration test database only (TEST_DATABASE_URL, guarded by test-database-guard.ts).
 * Self-contained and self-cleaning: every row it creates has a type starting with a per-run prefix
 * (`test.jobstore:<uuid>:`), it never truncates or resets anything, and afterAll deletes exactly those
 * rows. Recovery is not limited to one job type, so before any recovery it refuses to continue if an
 * expired RUNNING job it did not create exists.
 *
 * Rows are inserted with database time (statement_timestamp() in UTC), and lease expiry is real:
 * short leases plus real waiting.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { NORMAL_JOB_POLICY } from "@/server/jobs/policy";
import { JobRunner, LEASE_EXPIRED_ERROR, type JobLogEntry } from "@/server/jobs/runner";
import { RecurringScheduler, scheduleRecurringJob, type RecurringJob } from "@/server/jobs/scheduler";
import { createPostgresqlJobStore } from "@/server/jobs/store";
import { PermanentJobError, type JobHandler, type JobLease } from "@/server/jobs/types";
import { checkConnectedTestDatabase, checkTestDatabaseUrl } from "./test-database-guard";

// The shared guard (test-database-guard.ts) already limits integration tests to the local
// assessment_test database; checked again here before any query, and beforeAll checks the connected one.
checkTestDatabaseUrl(process.env.DATABASE_URL);

const PREFIX = `test.jobstore:${randomUUID()}:`;
const T = (name: string) => `${PREFIX}${name}`;
const store = createPostgresqlJobStore(db);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DB_NOW = Prisma.raw(`(statement_timestamp() AT TIME ZONE 'UTC')::timestamp(3)`);

let seq = 0;
/** Insert one job with database time; runAt = database now + runInMs. */
async function insertJob(type: string, o: { runInMs?: number; attempts?: number; maxAttempts?: number; payload?: unknown; status?: "PENDING" | "RUNNING" | "SUCCEEDED" | "DEAD" } = {}): Promise<string> {
  const id = `${PREFIX}${++seq}`;
  const payload = o.payload === undefined ? null : JSON.stringify(o.payload);
  await db.$executeRaw`
    INSERT INTO "jobs" ("id", "type", "payload", "status", "runAt", "attempts", "maxAttempts", "updatedAt")
    VALUES (${id}, ${type}, ${payload}::jsonb, ${o.status ?? "PENDING"}::"JobStatus", ${DB_NOW} + ${o.runInMs ?? 0}::integer * interval '1 millisecond', ${o.attempts ?? 0}, ${o.maxAttempts ?? 5}, ${DB_NOW})`;
  return id;
}

const row = (id: string) => db.job.findUniqueOrThrow({ where: { id } });

/** runAt minus database now, in ms (positive = in the future). */
async function runInMs(id: string): Promise<number> {
  const [r] = await db.$queryRaw<{ ms: number }[]>`SELECT (EXTRACT(EPOCH FROM ("runAt" - ${DB_NOW})) * 1000)::float8 AS ms FROM "jobs" WHERE "id" = ${id}`;
  return r.ms;
}

/** Refuse to run recovery if it could touch a job this test did not create. */
async function assertNoForeignExpiredJobs() {
  const [r] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM "jobs" WHERE "status" = 'RUNNING' AND "leaseExpiresAt" < ${DB_NOW} AND "type" NOT LIKE ${`${PREFIX}%`}`;
  if (r.n !== 0) throw new Error(`Refusing to run recovery: ${r.n} expired job(s) not created by this test exist.`);
}

const lease = (j: JobLease): JobLease => ({ id: j.id, leaseOwner: j.leaseOwner, attempts: j.attempts });

beforeAll(async () => {
  const [{ database }] = await db.$queryRaw<{ database: string }[]>`SELECT current_database() AS database`;
  checkConnectedTestDatabase(database);
  // Nothing in the shared table may be due for these types before the test starts.
  expect(await db.job.count({ where: { type: { startsWith: PREFIX } } })).toBe(0);
});

afterAll(async () => {
  await db.job.deleteMany({ where: { type: { startsWith: PREFIX } } });
  expect(await db.job.count({ where: { type: { startsWith: PREFIX } } })).toBe(0);
});

describe("PostgreSQL job store — real database", () => {
  it("database time is UTC whatever the session time zone, and matches the host clock", async () => {
    const plain = await store.now();
    const kolkata = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Kolkata'`;
      return createPostgresqlJobStore(tx as never).now();
    });
    expect(Math.abs(kolkata.getTime() - plain.getTime())).toBeLessThan(5_000);
    // Docker on this machine shares the host clock; a large gap would mean a timezone shift (hours).
    expect(Math.abs(plain.getTime() - Date.now())).toBeLessThan(5_000);
  });

  it("claims only due jobs of the given types, oldest first, with the payload parsed and database timestamps", async () => {
    const type = T("claim");
    const late = await insertJob(type, { runInMs: -1_000, payload: { v: 1, ids: ["a"] } });
    const early = await insertJob(type, { runInMs: -5_000 });
    const future = await insertJob(type, { runInMs: 60_000 });
    const other = await insertJob(T("claim-other"), { runInMs: -10_000 });
    const before = await store.now();
    const jobs = await store.claimDue({ leaseOwner: "it-worker#claim", types: [type], limit: 10, leaseMs: 60_000 });
    expect(jobs.map((j) => j.id)).toEqual([early, late]);
    const j = jobs[1];
    expect(j).toMatchObject({ type, payload: { v: 1, ids: ["a"] }, attempts: 1, maxAttempts: 5, leaseOwner: "it-worker#claim" });
    expect(j.claimedAt).toBeInstanceOf(Date);
    expect(j.claimedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(j.leaseExpiresAt.getTime() - j.claimedAt.getTime()).toBe(60_000);
    const stored = await row(late);
    expect(stored).toMatchObject({ status: "RUNNING", attempts: 1, leaseOwner: "it-worker#claim" });
    expect(stored.startedAt?.getTime()).toBe(j.claimedAt.getTime()); // Prisma reads the same UTC instant
    expect((await row(future)).status).toBe("PENDING");
    expect((await row(other)).status).toBe("PENDING");
    // Nothing more is due for this type.
    expect(await store.claimDue({ leaseOwner: "it-worker#again", types: [type], limit: 10, leaseMs: 60_000 })).toEqual([]);
  });

  it("concurrent claimers never get the same job (FOR UPDATE SKIP LOCKED)", async () => {
    const type = T("concurrent");
    const ids = new Set<string>();
    for (let i = 0; i < 60; i++) ids.add(await insertJob(type, { runInMs: -1_000 }));
    const claimedBy = new Map<string, string[]>();
    let round = 0;
    for (;;) {
      round++;
      const batches = await Promise.all(
        [1, 2, 3, 4].map((w) => store.claimDue({ leaseOwner: `it-worker-${w}#r${round}`, types: [type], limit: 7, leaseMs: 60_000 })),
      );
      const flat = batches.flat();
      if (flat.length === 0) break;
      for (const job of flat) claimedBy.set(job.id, [...(claimedBy.get(job.id) ?? []), job.leaseOwner]);
      if (round > 50) throw new Error("claims did not drain");
    }
    expect(claimedBy.size).toBe(60);
    expect([...claimedBy.values()].every((owners) => owners.length === 1)).toBe(true);
    expect([...claimedBy.keys()].every((id) => ids.has(id))).toBe(true);
    const rows = await db.job.findMany({ where: { type }, select: { status: true, attempts: true, leaseOwner: true, id: true } });
    expect(rows.every((r) => r.status === "RUNNING" && r.attempts === 1 && r.leaseOwner === claimedBy.get(r.id)![0])).toBe(true);
  });

  it("renews a held lease from database time; an expired lease can't be renewed or completed", async () => {
    const type = T("lease");
    await insertJob(type, { runInMs: -1_000 });
    const [held] = await store.claimDue({ leaseOwner: "it-worker#lease", types: [type], limit: 1, leaseMs: 2_000 });
    const firstExpiry = (await row(held.id)).leaseExpiresAt!.getTime();
    await sleep(300);
    expect(await store.renewLease(lease(held), 2_000)).toBe(true);
    const renewed = (await row(held.id)).leaseExpiresAt!.getTime();
    expect(renewed - firstExpiry).toBeGreaterThanOrEqual(250);

    await insertJob(type, { runInMs: -1_000 });
    const [short] = await store.claimDue({ leaseOwner: "it-worker#short", types: [type], limit: 1, leaseMs: 300 });
    await sleep(450);
    expect(await store.renewLease(lease(short), 2_000)).toBe(false);
    expect(await store.complete(lease(short))).toBe(false);
    expect(await store.release(lease(short))).toBe(false);
    expect(await row(short.id)).toMatchObject({ status: "RUNNING", attempts: 1, leaseOwner: "it-worker#short" });
  });

  it("recovers expired leases: retry later (attempt kept) or DEAD when attempts are used up", async () => {
    const type = T("recover");
    const retryable = await insertJob(type, { runInMs: -1_000, attempts: 0, maxAttempts: 5 });
    const lastTry = await insertJob(type, { runInMs: -1_000, attempts: 4, maxAttempts: 5 });
    const claimed = await store.claimDue({ leaseOwner: "it-crashed#1", types: [type], limit: 10, leaseMs: 300 });
    expect(claimed).toHaveLength(2);
    await sleep(450);
    await assertNoForeignExpiredJobs();
    const recovered = await store.recoverExpired({
      limit: 20,
      error: LEASE_EXPIRED_ERROR,
      plan: (j) => (j.attempts >= j.maxAttempts ? { kind: "dead" } : { kind: "retry", delayMs: 20_000 }),
    });
    // Every recovered job was created by this run (an earlier test's expired job may be among them).
    expect(recovered.every((r) => r.type.startsWith(PREFIX))).toBe(true);
    const mine = recovered.filter((r) => r.type === type);
    expect(Object.fromEntries(mine.map((r) => [r.id, r.outcome]))).toEqual({ [retryable]: "retry", [lastTry]: "dead" });
    expect(await row(retryable)).toMatchObject({ status: "PENDING", attempts: 1, leaseOwner: null, leaseExpiresAt: null, lastError: LEASE_EXPIRED_ERROR });
    const wait = await runInMs(retryable);
    expect(wait).toBeGreaterThan(19_000);
    expect(wait).toBeLessThanOrEqual(20_000);
    const dead = await row(lastTry);
    expect(dead).toMatchObject({ status: "DEAD", attempts: 5, leaseOwner: null, lastError: LEASE_EXPIRED_ERROR });
    expect(dead.completedAt).not.toBeNull();
  });

  it("protects ownership: after recovery and a new claim, the stale worker can change nothing", async () => {
    const type = T("stale");
    const id = await insertJob(type, { runInMs: -1_000 });
    const [stale] = await store.claimDue({ leaseOwner: "it-worker-a#1", types: [type], limit: 1, leaseMs: 300 });
    await sleep(450);
    await assertNoForeignExpiredJobs();
    await store.recoverExpired({ limit: 20, error: LEASE_EXPIRED_ERROR, plan: () => ({ kind: "retry", delayMs: 0 }) });
    const [fresh] = await store.claimDue({ leaseOwner: "it-worker-b#1", types: [type], limit: 1, leaseMs: 60_000 });
    expect(fresh).toMatchObject({ id, attempts: 2 });
    const s = lease(stale);
    expect(await store.renewLease(s, 60_000)).toBe(false);
    expect(await store.complete(s)).toBe(false);
    expect(await store.retry(s, { delayMs: 0, error: "stale" })).toBe(false);
    expect(await store.fail(s, { error: "stale" })).toBe(false);
    expect(await store.release(s)).toBe(false);
    // Same owner but an old attempt number is refused too.
    expect(await store.complete({ ...lease(fresh), attempts: 1 })).toBe(false);
    expect(await row(id)).toMatchObject({ status: "RUNNING", attempts: 2, leaseOwner: "it-worker-b#1" });
    expect(await store.complete(lease(fresh))).toBe(true);
    expect(await row(id)).toMatchObject({ status: "SUCCEEDED", attempts: 2, leaseOwner: null, leaseExpiresAt: null });
  });

  it("completes, retries (delay from database time) and fails permanently", async () => {
    const type = T("outcomes");
    const ok = await insertJob(type, { runInMs: -3_000 });
    const again = await insertJob(type, { runInMs: -2_000 });
    const bad = await insertJob(type, { runInMs: -1_000 });
    const jobs = await store.claimDue({ leaseOwner: "it-worker#out", types: [type], limit: 3, leaseMs: 60_000 });
    const by = Object.fromEntries(jobs.map((j) => [j.id, j]));
    expect(await store.complete(lease(by[ok]))).toBe(true);
    expect(await store.retry(lease(by[again]), { delayMs: 22_500, error: "Error: upstream unavailable" })).toBe(true);
    expect(await store.fail(lease(by[bad]), { error: "PermanentJobError: " + "x".repeat(2_000) })).toBe(true);

    const done = await row(ok);
    expect(done).toMatchObject({ status: "SUCCEEDED", attempts: 1, leaseOwner: null });
    expect(done.completedAt!.getTime()).toBeGreaterThanOrEqual(done.startedAt!.getTime());
    expect(await row(again)).toMatchObject({ status: "PENDING", attempts: 1, lastError: "Error: upstream unavailable", leaseOwner: null });
    const wait = await runInMs(again);
    expect(wait).toBeGreaterThan(21_500);
    expect(wait).toBeLessThanOrEqual(22_500);
    const dead = await row(bad);
    expect(dead).toMatchObject({ status: "DEAD", attempts: 1 });
    expect(dead.lastError).toHaveLength(1_000);
    // Written once: a second outcome for the same claim is refused.
    expect(await store.complete(lease(by[bad]))).toBe(false);
  });

  it("graceful release returns the job at once and gives the attempt back", async () => {
    const type = T("release");
    const id = await insertJob(type, { runInMs: -1_000, attempts: 2 });
    const [j] = await store.claimDue({ leaseOwner: "it-worker#rel", types: [type], limit: 1, leaseMs: 60_000 });
    expect(j.attempts).toBe(3);
    expect(await store.release(lease(j))).toBe(true);
    expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 2, leaseOwner: null, leaseExpiresAt: null });
    expect(await runInMs(id)).toBeLessThanOrEqual(0); // due again immediately (database time)
    expect(await store.release(lease(j))).toBe(false); // only once
    const [next] = await store.claimDue({ leaseOwner: "it-worker#rel2", types: [type], limit: 1, leaseMs: 60_000 });
    expect(next).toMatchObject({ id, attempts: 3 });
  });
});

describe("JobRunner on PostgreSQL — real database", () => {
  const logs: JobLogEntry[] = [];
  const log = (e: JobLogEntry) => void logs.push(e);
  const idle = async (runner: JobRunner) => {
    for (let i = 0; i < 200 && runner.activeCount > 0; i++) await sleep(10);
    expect(runner.activeCount).toBe(0);
  };
  const pass = async (runner: JobRunner) => {
    await assertNoForeignExpiredJobs(); // runOnce recovers first
    return runner.runOnce();
  };

  it("runs success, retry-until-DEAD (tick policy) and permanent failure end to end", async () => {
    const okType = T("run-ok");
    const flakyType = T("run-flaky");
    const permType = T("run-perm");
    const ok = await insertJob(okType, { runInMs: -1_000, payload: { v: 1 } });
    const flaky = await insertJob(flakyType, { runInMs: -1_000, maxAttempts: 3 });
    const perm = await insertJob(permType, { runInMs: -1_000 });
    const seen: unknown[] = [];
    let flakyRuns = 0;
    const handlers: JobHandler[] = [
      { type: okType, retry: { kind: "normal" }, run: async (ctx) => void seen.push(ctx.job.payload) },
      { type: flakyType, retry: { kind: "tick", periodMs: 200 }, run: async () => (flakyRuns++, Promise.reject(new Error("boom"))) },
      { type: permType, retry: { kind: "normal" }, run: async () => Promise.reject(new PermanentJobError("payload v9 unsupported")) },
    ];
    const runner = new JobRunner({ store, handlers, workerId: "it-runner", log, concurrency: 3, leaseMs: 5_000, renewEveryMs: 1_000, shutdownGraceMs: 500 });
    expect(await pass(runner)).toBe(3);
    await idle(runner);
    expect(seen).toEqual([{ v: 1 }]);
    expect(await row(ok)).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
    expect(await row(perm)).toMatchObject({ status: "DEAD", attempts: 1, lastError: "PermanentJobError: payload v9 unsupported" });
    // The tick retries after ≤ 200 ms (capped at its period) and is DEAD after 3 attempts.
    for (let i = 0; i < 40 && (await row(flaky)).status !== "DEAD"; i++) {
      await sleep(120);
      await pass(runner);
      await idle(runner);
    }
    expect(flakyRuns).toBe(3);
    expect(await row(flaky)).toMatchObject({ status: "DEAD", attempts: 3, lastError: "Error: boom" });
    await runner.stop();
  });

  it("a stale runner's late result is refused after another runner took the job over", async () => {
    const type = T("run-stale");
    const id = await insertJob(type, { runInMs: -1_000 });
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const a = new JobRunner({ store, handlers: [{ type, retry: { kind: "tick", periodMs: 200 }, run: () => slow }], workerId: "it-runner-a", log, leaseMs: 400, renewEveryMs: 200, shutdownGraceMs: 100 });
    const b = new JobRunner({ store, handlers: [{ type, retry: { kind: "tick", periodMs: 200 }, run: async () => {} }], workerId: "it-runner-b", log, leaseMs: 5_000, renewEveryMs: 1_000, shutdownGraceMs: 100 });
    expect(await pass(a)).toBe(1); // A claims; its loop isn't started, so nothing renews the lease
    await sleep(550); // the lease expires by database time
    expect(await pass(b)).toBe(0); // recovery: PENDING after ≤ 200 ms
    await sleep(250);
    expect(await pass(b)).toBe(1);
    await idle(b);
    expect(await row(id)).toMatchObject({ status: "SUCCEEDED", attempts: 2 });
    release();
    await idle(a);
    expect(logs.find((l) => l.workerId === "it-runner-a" && l.evt === "job.lease_lost")).toMatchObject({ jobId: id, op: "complete" });
    expect(await row(id)).toMatchObject({ status: "SUCCEEDED", attempts: 2 });
    await a.stop();
    await b.stop();
  });

  it("graceful stop releases a job stopped at a safe point without using an attempt", async () => {
    const type = T("run-release");
    const id = await insertJob(type, { runInMs: -1_000 });
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    const runner = new JobRunner({
      store,
      handlers: [
        {
          type,
          retry: { kind: "normal" },
          run: async (ctx) => {
            started();
            await new Promise((r) => ctx.signal.addEventListener("abort", r, { once: true }));
            ctx.throwIfInterrupted();
          },
        },
      ],
      workerId: "it-runner-stop",
      log,
      leaseMs: 5_000,
      renewEveryMs: 1_000,
      shutdownGraceMs: 2_000,
    });
    await pass(runner);
    await begun;
    expect((await row(id)).attempts).toBe(1);
    expect(await runner.stop()).toEqual({ settled: 1, abandoned: 0 });
    expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 0, leaseOwner: null, leaseExpiresAt: null });
    expect(await runInMs(id)).toBeLessThanOrEqual(0);
  });

  it("normal-policy retry delay is 15–30 s after the first failure (equal jitter, database time)", async () => {
    const type = T("run-normal-retry");
    const id = await insertJob(type, { runInMs: -1_000 });
    const runner = new JobRunner({ store, handlers: [{ type, retry: { kind: "normal" }, run: async () => Promise.reject(new Error("later")) }], workerId: "it-runner-n", log });
    await pass(runner);
    await idle(runner);
    expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 1, lastError: "Error: later" });
    const wait = await runInMs(id);
    expect(wait).toBeGreaterThan(NORMAL_JOB_POLICY.baseDelayMs / 2 - 1_000);
    expect(wait).toBeLessThanOrEqual(NORMAL_JOB_POLICY.baseDelayMs);
    await runner.stop();
  });

  it("logs never contain payloads", () => {
    expect(JSON.stringify(logs)).not.toContain('"ids"');
    expect(logs.every((l) => !("payload" in l))).toBe(true);
  });
});

describe("PostgreSQL job store — ensureScheduled (real database)", () => {
  const K = (name: string) => `${PREFIX}key:${name}`;
  const jobsWithKey = (dedupeKey: string) => db.job.findMany({ where: { dedupeKey } });

  it("the first call creates one PENDING job, all timestamps from database time; repeats create nothing", async () => {
    const [{ t0 }] = await db.$queryRaw<{ t0: Date }[]>`SELECT ${DB_NOW} AS t0`;
    expect(await store.ensureScheduled({ type: T("tick"), dedupeKey: K("first"), maxAttempts: 3 })).toEqual({ created: true });
    const [{ t1 }] = await db.$queryRaw<{ t1: Date }[]>`SELECT ${DB_NOW} AS t1`;
    const [job] = await jobsWithKey(K("first"));
    expect(job).toMatchObject({ type: T("tick"), status: "PENDING", attempts: 0, maxAttempts: 3, payload: null, leaseOwner: null, leaseExpiresAt: null, startedAt: null, completedAt: null, lastError: null });
    expect(job.id).toMatch(/^c[0-9a-z]{24}$/);
    for (const t of [job.runAt, job.createdAt, job.updatedAt]) {
      expect(t.getTime()).toBeGreaterThanOrEqual(t0.getTime());
      expect(t.getTime()).toBeLessThanOrEqual(t1.getTime());
    }
    for (let i = 0; i < 3; i++) expect(await store.ensureScheduled({ type: T("tick"), dedupeKey: K("first"), maxAttempts: 5 })).toEqual({ created: false });
    const again = await jobsWithKey(K("first"));
    expect(again).toHaveLength(1);
    expect(again[0]).toEqual(job);
  });

  it("keys differing only in case (or by a trailing space) are distinct jobs", async () => {
    for (const key of [K("Tick"), K("tick"), K("TICK"), `${K("tick")} `]) expect(await store.ensureScheduled({ type: T("case"), dedupeKey: key, maxAttempts: 3 }), key).toEqual({ created: true });
    expect(await store.ensureScheduled({ type: T("case"), dedupeKey: K("tick"), maxAttempts: 3 })).toEqual({ created: false });
    expect(await db.job.count({ where: { type: T("case") } })).toBe(4);
  });

  it("a key already used by a finished job is not scheduled again", async () => {
    expect(await store.ensureScheduled({ type: T("done"), dedupeKey: K("done"), maxAttempts: 1 })).toEqual({ created: true });
    await db.job.updateMany({ where: { dedupeKey: K("done") }, data: { status: "SUCCEEDED" } });
    expect(await store.ensureScheduled({ type: T("done"), dedupeKey: K("done"), maxAttempts: 1 })).toEqual({ created: false });
    expect(await jobsWithKey(K("done"))).toHaveLength(1);
  });

  it("concurrent calls with one key: exactly one creates it, none fails, one row", async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => store.ensureScheduled({ type: T("race"), dedupeKey: K("race"), maxAttempts: 3 })));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(results.filter((r) => r.status === "fulfilled" && r.value.created)).toHaveLength(1);
    expect(await jobsWithKey(K("race"))).toHaveLength(1);
  });

  it("a primary-key clash is thrown (ON CONFLICT covers the dedupe key only)", async () => {
    const id = `${PREFIX}pk-clash`;
    await db.$executeRaw`
      INSERT INTO "jobs" ("id", "type", "maxAttempts", "dedupeKey", "updatedAt") VALUES (${id}, ${T("pk")}, 1, ${K("pk-a")}, ${DB_NOW})`;
    // Same id, a new key: the only possible conflict is the primary key, which must surface.
    const clashing = {
      $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => db.$executeRaw(strings, id, ...values.slice(1)),
    };
    await expect(createPostgresqlJobStore(clashing as never).ensureScheduled({ type: T("pk"), dedupeKey: K("pk-b"), maxAttempts: 1 })).rejects.toThrow(/jobs_pkey|Unique constraint|23505/);
    expect(await jobsWithKey(K("pk-b"))).toHaveLength(0);
  });
});

describe("PostgreSQL job store — hasUnfinished and the recurring scheduler (real database)", () => {
  /** A recurring job with this run's prefix (never the real assessment.time_sweep type). */
  const sweep = (name: string): RecurringJob => ({ type: T(name), periodMs: 30_000, maxAttempts: 3 });
  const rowsOf = (type: string) => db.job.findMany({ where: { type }, orderBy: { createdAt: "asc" } });

  /**
   * A store whose statements each give up after 500 ms waiting for a lock (SET LOCAL: this transaction
   * only, so no pooled session keeps the setting). Used with a table lock held by another session to
   * produce a real database error at a chosen step.
   */
  const impatientStore = () => {
    const wrap = (run: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
        return run(tx);
      });
    return createPostgresqlJobStore({
      $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => wrap((tx) => tx.$queryRaw(strings, ...values)),
      $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => wrap((tx) => tx.$executeRaw(strings, ...values)),
    } as never);
  };

  /** Hold a lock on the jobs table from a separate session while `work` runs; always released. */
  async function withTableLock<R>(mode: "ACCESS EXCLUSIVE" | "EXCLUSIVE", work: () => Promise<R>): Promise<R> {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE "jobs" IN ${mode} MODE`);
      return await work();
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await holder.end();
    }
  }

  it("hasUnfinished is true for PENDING (due or later) and RUNNING jobs of the type", async () => {
    const pending = T("unfinished-pending");
    await insertJob(pending);
    expect(await store.hasUnfinished(pending)).toBe(true);
    const later = T("unfinished-later");
    await insertJob(later, { runInMs: 60_000 }); // PENDING, waiting (e.g. for a retry)
    expect(await store.hasUnfinished(later)).toBe(true);
    const running = T("unfinished-running");
    await insertJob(running, { status: "RUNNING", attempts: 1 });
    expect(await store.hasUnfinished(running)).toBe(true);
  });

  it("hasUnfinished is false when the type's jobs are only SUCCEEDED or DEAD, or it has none; other types never count", async () => {
    const finished = T("finished-only");
    expect(await store.hasUnfinished(finished)).toBe(false);
    await insertJob(finished, { status: "SUCCEEDED", attempts: 1 });
    await insertJob(finished, { status: "DEAD", attempts: 3 });
    expect(await store.hasUnfinished(finished)).toBe(false);
    await insertJob(T("finished-neighbour"), { status: "RUNNING", attempts: 1 });
    expect(await store.hasUnfinished(finished)).toBe(false);
  });

  it("concurrent scheduler passes in one slot record exactly one job (slot from database time)", async () => {
    const job = sweep("sweep-race");
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => scheduleRecurringJob(store, job)));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    const statuses = results.map((r) => (r as PromiseFulfilledResult<{ status: string }>).value.status);
    expect(statuses.filter((x) => x === "created")).toHaveLength(1);
    // The others found the slot's job already recorded, or (if they checked after it committed) unfinished.
    expect(statuses.every((x) => ["created", "exists", "skipped_unfinished"].includes(x))).toBe(true);
    const rows = await rowsOf(job.type);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "PENDING", attempts: 0, maxAttempts: 3 });
    const keySlot = rows[0].dedupeKey!.slice(job.type.length + 1);
    expect(new Date(keySlot).toISOString()).toBe(keySlot); // UTC ISO slot start
    expect(new Date(keySlot).getTime() % 30_000).toBe(0);
    const [{ now }] = await db.$queryRaw<{ now: Date }[]>`SELECT ${DB_NOW} AS now`;
    expect(now.getTime() - new Date(keySlot).getTime()).toBeGreaterThanOrEqual(0);
    expect(now.getTime() - new Date(keySlot).getTime()).toBeLessThan(60_000); // this slot or the one before
  });

  it.each(["SUCCEEDED", "DEAD"] as const)("an unfinished sweep blocks scheduling; once it is %s a later pass schedules again", async (finalStatus) => {
    const job = sweep(`sweep-block-${finalStatus.toLowerCase()}`);
    expect((await scheduleRecurringJob(store, job)).status).toBe("created");
    const [first] = await rowsOf(job.type);
    // PENDING blocks …
    expect((await scheduleRecurringJob(store, job)).status).toBe("skipped_unfinished");
    // … and so does RUNNING.
    await db.job.update({ where: { id: first.id }, data: { status: "RUNNING", attempts: 1 } });
    expect((await scheduleRecurringJob(store, job)).status).toBe("skipped_unfinished");
    expect(await rowsOf(job.type)).toHaveLength(1);
    // Finished: a pass in the same slot finds the slot's key taken ("exists"); in a later slot it
    // records a new job. Simulate "later" by giving the finished job an earlier slot's key.
    await db.job.update({ where: { id: first.id }, data: { status: finalStatus, dedupeKey: `${job.type}:1970-01-01T00:00:00.000Z` } });
    expect(await store.hasUnfinished(job.type)).toBe(false);
    expect((await scheduleRecurringJob(store, job)).status).toBe("created");
    const rows = await rowsOf(job.type);
    expect(rows.map((r) => r.status)).toEqual([finalStatus, "PENDING"]);
    expect(rows[1].dedupeKey).toBe(first.dedupeKey); // the current slot's key, now free again
  });

  it("a database error while checking for unfinished jobs is surfaced: scheduleRecurringJob throws, the scheduler reports 'failed', nothing is recorded; the next pass schedules", async () => {
    const job = sweep("sweep-error-check");
    const logs: JobLogEntry[] = [];
    const scheduler = new RecurringScheduler({ store: impatientStore(), jobs: [job], log: (e) => logs.push(e) });
    await withTableLock("ACCESS EXCLUSIVE", async () => {
      await expect(scheduleRecurringJob(impatientStore(), job)).rejects.toThrow(/lock timeout|55P03/i);
      expect(await scheduler.runOnce()).toEqual([{ status: "failed", type: job.type, error: expect.any(String) }]);
    });
    expect(logs).toEqual([{ evt: "job_schedule_failed", level: "warn", type: job.type, error: expect.any(String) }]);
    expect(logs[0].error).toMatch(/^[A-Za-z]*Error$/); // the error class name only …
    expect(JSON.stringify(logs)).not.toMatch(/lock timeout|55P03|SELECT|"jobs"/i); // … never its message or SQL
    expect(await rowsOf(job.type)).toHaveLength(0);
    expect(await scheduler.runOnce()).toEqual([{ status: "created", type: job.type, dedupeKey: expect.stringContaining(`${job.type}:`) }]);
    expect(await rowsOf(job.type)).toHaveLength(1);
  });

  it("a database error while recording the job is surfaced too, never reported as scheduled", async () => {
    const job = sweep("sweep-error-insert");
    const scheduler = new RecurringScheduler({ store: impatientStore(), jobs: [job], log: () => {} });
    // EXCLUSIVE mode lets reads through (now, hasUnfinished) but blocks the INSERT.
    await withTableLock("EXCLUSIVE", async () => {
      expect((await scheduler.runOnce())[0].status).toBe("failed");
    });
    expect(await rowsOf(job.type)).toHaveLength(0);
    expect((await scheduler.runOnce())[0].status).toBe("created");
  });
});
