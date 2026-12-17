/**
 * Job store + runner on a REAL MySQL 8.4 server (Task 3.3F validation) — the disposable local instance
 * only (env-setup.ts refuses anything else). Mirrors tests/integration/job-store.test.ts and adds the
 * MySQL-specific checks: bound values inside INTERVAL ? MICROSECOND, EXPLAIN of the claim and recovery
 * queries, recovery locking under READ COMMITTED, JSON payloads, and how the MariaDB adapter returns
 * DATETIME and JSON values.
 *
 * Self-cleaning: every row has a type starting with a per-run prefix; afterAll deletes exactly those.
 * Before any recovery it refuses to continue if an expired job it did not create exists.
 */
import { randomUUID } from "node:crypto";
import * as mariadb from "mariadb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { mysqlConnectionFromUrl, mysqlPoolConfig } from "@/server/db-mysql-config";
import { verifyDatabaseSession } from "@/server/db-session-check";
import { NORMAL_JOB_POLICY } from "@/server/jobs/policy";
import { JobRunner, LEASE_EXPIRED_ERROR, type JobLogEntry } from "@/server/jobs/runner";
import { createMysqlJobStore } from "@/server/jobs/store";
import { scheduleRecurringJob } from "@/server/jobs/scheduler";
import { PermanentJobError, type JobHandler, type JobLease } from "@/server/jobs/types";

/*
 * The client is the APPLICATION's own (`@/server/db`: DB_PROVIDER=mysql → PrismaMariaDb with
 * mysqlPoolConfig() from src/server/db-mysql-config.ts), so these tests also exercise the app's
 * connection settings. Validation first found two defects there with mariadb 3.4.5 on MySQL 8.4.13 —
 * minimumIdle 0 never opened a connection, and sessionVariables never applied READ COMMITTED — fixed
 * with minimumIdle 1 and initSql; "connection settings" below keeps both regressions covered.
 */
const APP_POOL_CONFIG = mysqlPoolConfig(mysqlConnectionFromUrl(process.env.DATABASE_URL!));

const PREFIX = `test.jobstore:${randomUUID()}:`;
const T = (name: string) => `${PREFIX}${name}`;
const store = createMysqlJobStore(db);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const observations: Record<string, unknown> = {};
const observe = (key: string, value: unknown) => {
  observations[key] = value;
  console.log(`[mysql-observation] ${key}: ${JSON.stringify(value)}`);
};

let seq = 0;
/** Insert one job with database time; runAt = database now + runInMs. */
async function insertJob(type: string, o: { runInMs?: number; attempts?: number; maxAttempts?: number; payload?: unknown; status?: string } = {}): Promise<string> {
  const id = `${PREFIX}${++seq}`;
  const payload = o.payload === undefined ? null : JSON.stringify(o.payload);
  await db.$executeRaw`
    INSERT INTO \`jobs\` (\`id\`, \`type\`, \`payload\`, \`status\`, \`runAt\`, \`attempts\`, \`maxAttempts\`, \`updatedAt\`)
    VALUES (${id}, ${type}, CAST(${payload} AS JSON), ${o.status ?? "PENDING"}, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${Math.round((o.runInMs ?? 0) * 1000)} MICROSECOND),
            ${o.attempts ?? 0}, ${o.maxAttempts ?? 5}, UTC_TIMESTAMP(3))`;
  return id;
}

const row = (id: string) => db.job.findUniqueOrThrow({ where: { id } });

/** runAt minus database now, in ms (positive = in the future). */
async function runInMs(id: string): Promise<number> {
  const [r] = await db.$queryRaw<{ us: unknown }[]>`SELECT TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), \`runAt\`) AS us FROM \`jobs\` WHERE \`id\` = ${id}`;
  return Number(r.us) / 1000;
}

/** Refuse to run recovery if it could touch a job this test did not create. */
async function assertNoForeignExpiredJobs() {
  const [r] = await db.$queryRaw<{ n: unknown }[]>`
    SELECT COUNT(*) AS n FROM \`jobs\` WHERE \`status\` = 'RUNNING' AND \`leaseExpiresAt\` < UTC_TIMESTAMP(3) AND \`type\` NOT LIKE ${`${PREFIX}%`}`;
  if (Number(r.n) !== 0) throw new Error(`Refusing to run recovery: ${r.n} expired job(s) not created by this test exist.`);
}

const lease = (j: JobLease): JobLease => ({ id: j.id, leaseOwner: j.leaseOwner, attempts: j.attempts });

beforeAll(async () => {
  const [server] = await db.$queryRaw<{ version: string; comment: string; iso: string; tz: string; db: string }[]>`
    SELECT VERSION() AS version, @@version_comment AS comment, @@transaction_isolation AS iso, @@session.time_zone AS tz, DATABASE() AS db`;
  observe("server", server);
  expect(server.version.startsWith("8.4.")).toBe(true);
  expect(server.comment).toContain("MySQL Community Server");
  // jobs_validation in its own suite (tests/integration-mysql/vitest.config.mts); assessment_test in the main MySQL integration run.
  expect(server.db).toBe(process.env.MYSQL_TEST_DATABASE_NAME ?? "jobs_validation");
  expect(server.iso).toBe("READ-COMMITTED"); // set per session by the app's driver config
  expect(server.tz).toBe("+00:00");
  expect(await db.job.count({ where: { type: { startsWith: PREFIX } } })).toBe(0);
});

afterAll(async () => {
  const deleted = await db.job.deleteMany({ where: { type: { startsWith: PREFIX } } });
  observe("cleanup", { deleted: deleted.count, remaining: await db.job.count({ where: { type: { startsWith: PREFIX } } }) });
  expect(await db.job.count({ where: { type: { startsWith: PREFIX } } })).toBe(0);
  await db.$disconnect();
});

describe("MySQL connection settings (app config, real server)", () => {
  const sessionOf = async (q: (sql: string) => Promise<{ iso: string; tz: string }[]>) => (await q("SELECT @@session.transaction_isolation AS iso, @@session.time_zone AS tz"))[0];

  it("the app's pool opens connections (minimumIdle 1); minimumIdle 0 would never open one", async () => {
    expect(APP_POOL_CONFIG.minimumIdle).toBe(1);
    const appPool = mariadb.createPool({ ...APP_POOL_CONFIG });
    try {
      const c = await appPool.getConnection();
      c.release();
      expect(appPool.totalConnections()).toBeGreaterThanOrEqual(1);
    } finally {
      await appPool.end();
    }
    const zero = mariadb.createPool({ ...APP_POOL_CONFIG, minimumIdle: 0, acquireTimeout: 3_000 });
    try {
      await expect(zero.getConnection()).rejects.toMatchObject({ code: "ER_GET_CONNECTION_TIMEOUT" });
      expect(zero.totalConnections()).toBe(0);
    } finally {
      await zero.end();
    }
    observe("pool_minimumIdle", { app_1: "connects", regression_0: "never connects (pool timeout)" });
  });

  it("every new connection, every pool checkout and every reset connection is READ COMMITTED in UTC", async () => {
    const fresh: { iso: string; tz: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const c = await mariadb.createConnection({ ...APP_POOL_CONFIG });
      try {
        fresh.push(await sessionOf((sql) => c.query(sql)));
        // A connection reset (COM_RESET_CONNECTION) clears session state; the driver re-runs initSql.
        await c.reset();
        fresh.push(await sessionOf((sql) => c.query(sql)));
      } finally {
        await c.end();
      }
    }
    const pooled: { iso: string; tz: string }[] = [];
    for (let i = 0; i < 4; i++) pooled.push((await db.$queryRaw<{ iso: string; tz: string }[]>`SELECT @@session.transaction_isolation AS iso, @@session.time_zone AS tz`)[0]);
    observe("session_settings", { freshAndReset: fresh, appClientCheckouts: pooled });
    for (const s of [...fresh, ...pooled]) expect(s).toEqual({ iso: "READ-COMMITTED", tz: "+00:00" });
  });

  it("the app's startup session check passes against the real server", async () => {
    expect(await verifyDatabaseSession({ NODE_ENV: "test", DB_PROVIDER: "mysql", DATABASE_URL: process.env.DATABASE_URL })).toBe("checked");
  });

  it("regression: the driver's sessionVariables option alone leaves the session REPEATABLE-READ", async () => {
    const c = await mariadb.createConnection({ ...APP_POOL_CONFIG, initSql: undefined, sessionVariables: { transaction_isolation: "READ-COMMITTED", time_zone: "+00:00" } });
    try {
      const s = await sessionOf((sql) => c.query(sql));
      observe("sessionVariables_only", s);
      expect(s.iso).toBe("REPEATABLE-READ");
    } finally {
      await c.end();
    }
  });
});

describe("MySQL job store — database time and value handling", () => {
  it("UTC_TIMESTAMP(3) is UTC whatever the session time zone, and matches the host clock", async () => {
    const plain = await store.now();
    expect(Math.abs(plain.getTime() - Date.now())).toBeLessThan(5_000);
    const shifted = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET SESSION time_zone = '+05:30'`;
      try {
        const utc = await createMysqlJobStore(tx as never).now();
        const [{ local }] = await tx.$queryRaw<{ local: unknown }[]>`SELECT NOW(3) AS local`;
        return { utc, local };
      } finally {
        await tx.$executeRaw`SET SESSION time_zone = '+00:00'`; // pooled connection: restore
      }
    });
    expect(Math.abs(shifted.utc.getTime() - plain.getTime())).toBeLessThan(5_000);
    // NOW(3) did move by +5:30, so the session change was real and UTC_TIMESTAMP ignored it.
    const localMs = shifted.local instanceof Date ? shifted.local.getTime() : new Date(`${String(shifted.local).replace(" ", "T")}Z`).getTime();
    expect(Math.abs(localMs - shifted.utc.getTime() - 5.5 * 3_600_000)).toBeLessThan(5_000);
    observe("now_types", { utcTimestamp: "Date", nowUnderPlus0530: shifted.local instanceof Date ? "Date" : typeof shifted.local });
  });

  it("returns DATETIME and JSON as the store expects; JSON payloads round-trip", async () => {
    const type = T("json");
    const payloads = [
      { v: 1, ids: ["a", "b"], nested: { ok: true, n: 3.5, none: null }, text: "नमस्ते — “quotes” 'single' \\ backslash" },
      [1, "two", { three: 3 }],
      "plain string",
      42,
    ];
    const ids: string[] = [];
    for (const p of payloads) ids.push(await insertJob(type, { runInMs: -10_000 + ids.length, payload: p }));
    const noPayload = await insertJob(type, { runInMs: -1 });
    const [raw] = await db.$queryRaw<{ payload: unknown; runAt: unknown }[]>`SELECT \`payload\`, \`runAt\` FROM \`jobs\` WHERE \`id\` = ${ids[0]}`;
    observe("raw_value_types", { payload: raw.payload instanceof Date ? "Date" : typeof raw.payload, datetime: raw.runAt instanceof Date ? "Date" : typeof raw.runAt });
    const jobs = await store.claimDue({ leaseOwner: "it-worker#json", types: [type], limit: 10, leaseMs: 60_000 });
    expect(jobs.map((j) => j.id)).toEqual([...ids, noPayload]);
    expect(jobs.map((j) => j.payload)).toEqual([...payloads, null]);
    // The store's timestamp equals Prisma's own typed read of the same column.
    const stored = await row(ids[0]);
    expect(jobs[0].claimedAt.getTime()).toBe(stored.startedAt!.getTime());
    expect(jobs[0].leaseExpiresAt.getTime()).toBe(stored.leaseExpiresAt!.getTime());
  });

  it("binds durations inside INTERVAL ? MICROSECOND exactly (small, odd and multi-day values)", async () => {
    const type = T("interval");
    await insertJob(type, { runInMs: -1_000 });
    const [j] = await store.claimDue({ leaseOwner: "it-worker#interval", types: [type], limit: 1, leaseMs: 1_234 });
    expect(j.leaseExpiresAt.getTime() - j.claimedAt.getTime()).toBe(1_234); // same statement, same UTC_TIMESTAMP(3)
    // 7 days = 604,800,000,000 µs: beyond 32-bit, so the bound value must travel as a 64-bit integer.
    expect(await store.renewLease(lease(j), 7 * 24 * 3_600_000)).toBe(true);
    const [r] = await db.$queryRaw<{ us: unknown }[]>`SELECT TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), \`leaseExpiresAt\`) AS us FROM \`jobs\` WHERE \`id\` = ${j.id}`;
    const ms = Number(r.us) / 1000;
    expect(ms).toBeGreaterThan(7 * 24 * 3_600_000 - 5_000);
    expect(ms).toBeLessThanOrEqual(7 * 24 * 3_600_000);
    expect(await store.retry(lease(j), { delayMs: 22_501, error: "Error: x" })).toBe(true);
    const wait = await runInMs(j.id);
    expect(wait).toBeGreaterThan(21_500);
    expect(wait).toBeLessThanOrEqual(22_501);
    observe("interval_binding", { leaseMs1234: "exact", sevenDaysMs: Math.round(ms), retry22501: Math.round(wait) });
  });
});

describe("MySQL job store — claiming, leases, recovery and outcomes", () => {
  it("claims only due jobs of the given types, oldest first", async () => {
    const type = T("claim");
    const late = await insertJob(type, { runInMs: -1_000 });
    const early = await insertJob(type, { runInMs: -5_000 });
    const future = await insertJob(type, { runInMs: 60_000 });
    const other = await insertJob(T("claim-other"), { runInMs: -10_000 });
    const before = await store.now();
    const jobs = await store.claimDue({ leaseOwner: "it-worker#claim", types: [type], limit: 10, leaseMs: 60_000 });
    expect(jobs.map((j) => j.id)).toEqual([early, late]);
    expect(jobs[1]).toMatchObject({ type, attempts: 1, maxAttempts: 5, leaseOwner: "it-worker#claim", payload: null });
    expect(jobs[1].claimedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(jobs[1].leaseExpiresAt.getTime() - jobs[1].claimedAt.getTime()).toBe(60_000);
    expect(await row(late)).toMatchObject({ status: "RUNNING", attempts: 1, leaseOwner: "it-worker#claim" });
    expect((await row(future)).status).toBe("PENDING");
    expect((await row(other)).status).toBe("PENDING");
    expect(await store.claimDue({ leaseOwner: "it-worker#again", types: [type], limit: 10, leaseMs: 60_000 })).toEqual([]);
  });

  it("concurrent claimers never get the same job (FOR UPDATE SKIP LOCKED)", async () => {
    const type = T("concurrent");
    for (let i = 0; i < 60; i++) await insertJob(type, { runInMs: -1_000 });
    const claimedBy = new Map<string, string[]>();
    let round = 0;
    let deadlocks = 0;
    for (;;) {
      round++;
      const results = await Promise.allSettled(
        [1, 2, 3, 4].map((w) => store.claimDue({ leaseOwner: `it-worker-${w}#r${round}`, types: [type], limit: 7, leaseMs: 60_000 })),
      );
      for (const r of results) {
        if (r.status !== "rejected") continue;
        deadlocks++;
        observe(`claim_error_round_${round}`, String((r.reason as Error)?.message ?? r.reason).slice(0, 200));
      }
      const flat = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
      for (const job of flat) claimedBy.set(job.id, [...(claimedBy.get(job.id) ?? []), job.leaseOwner]);
      if (flat.length === 0 && results.every((r) => r.status === "fulfilled")) break;
      if (round > 60) throw new Error("claims did not drain");
    }
    observe("concurrent_claims", { rounds: round, failedClaims: deadlocks });
    expect(claimedBy.size).toBe(60);
    expect([...claimedBy.values()].every((owners) => owners.length === 1)).toBe(true);
    const rows = await db.job.findMany({ where: { type }, select: { id: true, status: true, attempts: true, leaseOwner: true } });
    expect(rows.every((r) => r.status === "RUNNING" && r.attempts === 1 && r.leaseOwner === claimedBy.get(r.id)![0])).toBe(true);
  });

  it("renews a held lease from database time; an expired lease can't be renewed, completed or released", async () => {
    const type = T("lease");
    await insertJob(type, { runInMs: -1_000 });
    const [held] = await store.claimDue({ leaseOwner: "it-worker#lease", types: [type], limit: 1, leaseMs: 2_000 });
    const firstExpiry = (await row(held.id)).leaseExpiresAt!.getTime();
    await sleep(300);
    expect(await store.renewLease(lease(held), 2_000)).toBe(true);
    expect((await row(held.id)).leaseExpiresAt!.getTime() - firstExpiry).toBeGreaterThanOrEqual(250);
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
    expect(await store.claimDue({ leaseOwner: "it-crashed#1", types: [type], limit: 10, leaseMs: 300 })).toHaveLength(2);
    await sleep(450);
    await assertNoForeignExpiredJobs();
    const recovered = await store.recoverExpired({ limit: 20, error: LEASE_EXPIRED_ERROR, plan: (j) => (j.attempts >= j.maxAttempts ? { kind: "dead" } : { kind: "retry", delayMs: 20_000 }) });
    expect(recovered.every((r) => r.type.startsWith(PREFIX))).toBe(true);
    const mine = Object.fromEntries(recovered.filter((r) => r.type === type).map((r) => [r.id, r.outcome]));
    expect(mine).toEqual({ [retryable]: "retry", [lastTry]: "dead" });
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
    expect(await store.complete({ ...lease(fresh), attempts: 1 })).toBe(false);
    // leaseOwner uses the table's case-insensitive collation; attempts + id still pin the claim.
    expect(await store.complete({ ...lease(fresh), leaseOwner: "IT-WORKER-B#1", attempts: 1 })).toBe(false);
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
    expect(await row(again)).toMatchObject({ status: "PENDING", attempts: 1, lastError: "Error: upstream unavailable" });
    const wait = await runInMs(again);
    expect(wait).toBeGreaterThan(21_500);
    expect(wait).toBeLessThanOrEqual(22_500);
    const dead = await row(bad);
    expect(dead).toMatchObject({ status: "DEAD", attempts: 1 });
    expect(dead.lastError).toHaveLength(1_000);
    expect(await store.complete(lease(by[bad]))).toBe(false);
  });

  it("graceful release returns the job at once and gives the attempt back", async () => {
    const type = T("release");
    const id = await insertJob(type, { runInMs: -1_000, attempts: 2 });
    const [j] = await store.claimDue({ leaseOwner: "it-worker#rel", types: [type], limit: 1, leaseMs: 60_000 });
    expect(j.attempts).toBe(3);
    expect(await store.release(lease(j))).toBe(true);
    expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 2, leaseOwner: null, leaseExpiresAt: null });
    expect(await runInMs(id)).toBeLessThanOrEqual(0);
    expect(await store.release(lease(j))).toBe(false);
    expect(await store.claimDue({ leaseOwner: "it-worker#rel2", types: [type], limit: 1, leaseMs: 60_000 })).toMatchObject([{ id, attempts: 3 }]);
  });
});

describe("MySQL — locking and query plans", () => {
  it("recovery under READ COMMITTED locks only expired rows, and a concurrent recovery skips them without waiting", async () => {
    const type = T("locks");
    const expired: string[] = [];
    for (let i = 0; i < 3; i++) expired.push(await insertJob(type, { runInMs: -1_000 }));
    await store.claimDue({ leaseOwner: "it-crashed#locks", types: [type], limit: 3, leaseMs: 300 });
    const live: string[] = [];
    for (let i = 0; i < 2; i++) live.push(await insertJob(type, { runInMs: -1_000 }));
    await store.claimDue({ leaseOwner: "it-live#locks", types: [type], limit: 2, leaseMs: 60_000 });
    const pending: string[] = [];
    for (let i = 0; i < 3; i++) pending.push(await insertJob(type, { runInMs: -1_000 }));
    await sleep(450);
    await assertNoForeignExpiredJobs();

    await db.$transaction(
      async (tx) => {
        const [{ iso }] = await tx.$queryRaw<{ iso: string }[]>`SELECT @@transaction_isolation AS iso`;
        expect(iso).toBe("READ-COMMITTED");
        // The store's recovery SELECT, verbatim, held open in this transaction.
        const lockedRows = await tx.$queryRaw<{ id: string }[]>`
          SELECT \`id\`, \`type\`, \`attempts\`, \`maxAttempts\`, \`leaseOwner\` FROM \`jobs\`
           WHERE \`status\` = 'RUNNING' AND \`leaseExpiresAt\` < UTC_TIMESTAMP(3)
           ORDER BY \`leaseExpiresAt\`, \`id\`
           LIMIT 20
           FOR UPDATE SKIP LOCKED`;
        const locks = await tx.$queryRaw<{ idx: string | null; lockType: string; mode: string; data: string | null }[]>`
          SELECT INDEX_NAME AS idx, LOCK_TYPE AS lockType, LOCK_MODE AS mode, LOCK_DATA AS data
            FROM performance_schema.data_locks
           WHERE THREAD_ID = PS_CURRENT_THREAD_ID() AND OBJECT_SCHEMA = DATABASE() AND OBJECT_NAME = 'jobs'`;
        const lockedIds = (ids: string[]) => ids.filter((id) => locks.some((l) => l.data?.includes(`'${id}'`)));
        observe("recovery_locks", {
          rowsSelected: lockedRows.length,
          locks: locks.map((l) => ({ index: l.idx, type: l.lockType, mode: l.mode, mine: !!l.data && l.data.includes(PREFIX) })),
          expiredLocked: lockedIds(expired).length,
          liveLocked: lockedIds(live).length,
          pendingLocked: lockedIds(pending).length,
        });
        expect(lockedRows.map((r) => r.id)).toEqual(expect.arrayContaining(expired));
        expect(lockedIds(expired)).toEqual(expired);
        expect(lockedIds(live)).toEqual([]);
        expect(lockedIds(pending)).toEqual([]);
        expect(locks.some((l) => l.lockType === "TABLE" && l.mode === "IX")).toBe(true);

        // Another worker recovers meanwhile: it must skip the locked rows at once (no lock wait).
        const started = Date.now();
        const other = await store.recoverExpired({ limit: 20, error: LEASE_EXPIRED_ERROR, plan: () => ({ kind: "retry", delayMs: 0 }) });
        const tookMs = Date.now() - started;
        observe("concurrent_recovery", { tookMs, recoveredIds: other.length });
        expect(other.filter((r) => expired.includes(r.id))).toEqual([]);
        expect(tookMs).toBeLessThan(5_000);
        // A live lease can still be renewed while recovery holds its locks.
        const [liveRow] = await db.job.findMany({ where: { id: live[0] } });
        expect(await store.renewLease({ id: liveRow.id, leaseOwner: liveRow.leaseOwner!, attempts: liveRow.attempts }, 60_000)).toBe(true);
      },
      { timeout: 25_000, maxWait: 10_000 },
    );

    // Locks released: now the expired jobs are recovered.
    await assertNoForeignExpiredJobs();
    const recovered = await store.recoverExpired({ limit: 20, error: LEASE_EXPIRED_ERROR, plan: () => ({ kind: "retry", delayMs: 0 }) });
    expect(recovered.filter((r) => expired.includes(r.id)).map((r) => r.id).sort()).toEqual([...expired].sort());
  });

  it("EXPLAIN: the claim uses jobs_status_runAt_idx and recovery uses jobs_status_leaseExpiresAt_idx", async () => {
    const type = T("explain");
    // Realistic shape: many finished jobs, a few due ones.
    for (let chunk = 0; chunk < 3; chunk++) {
      const values = Array.from({ length: 500 }, (_, i) => {
        const id = `${PREFIX}x${chunk}-${i}`;
        return Prisma.sql`(${id}, ${type}, 'SUCCEEDED', DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ${i + 1} MINUTE), 1, 5, UTC_TIMESTAMP(3))`;
      });
      await db.$executeRaw`INSERT INTO \`jobs\` (\`id\`, \`type\`, \`status\`, \`runAt\`, \`attempts\`, \`maxAttempts\`, \`updatedAt\`) VALUES ${Prisma.join(values)}`;
    }
    for (let i = 0; i < 20; i++) await insertJob(type, { runInMs: -1_000 - i });
    await db.$queryRaw`ANALYZE TABLE \`jobs\``;
    type Plan = { key: string | null; possible_keys: string | null; type: string; rows: unknown; Extra: string | null };
    const claimPlan = await db.$queryRaw<Plan[]>`
      EXPLAIN SELECT \`id\` FROM \`jobs\`
       WHERE \`status\` = 'PENDING' AND \`runAt\` <= UTC_TIMESTAMP(3) AND \`type\` IN (${type})
       ORDER BY \`runAt\`, \`id\`
       LIMIT ${2}
       FOR UPDATE SKIP LOCKED`;
    const recoveryPlan = await db.$queryRaw<Plan[]>`
      EXPLAIN SELECT \`id\`, \`type\`, \`attempts\`, \`maxAttempts\`, \`leaseOwner\` FROM \`jobs\`
       WHERE \`status\` = 'RUNNING' AND \`leaseExpiresAt\` < UTC_TIMESTAMP(3)
       ORDER BY \`leaseExpiresAt\`, \`id\`
       LIMIT ${20}
       FOR UPDATE SKIP LOCKED`;
    const brief = (p: Plan) => ({ key: p.key, possible_keys: p.possible_keys, access: p.type, rows: Number(p.rows), extra: p.Extra });
    observe("explain_claim", claimPlan.map(brief));
    observe("explain_recovery", recoveryPlan.map(brief));
    expect(claimPlan[0].key).toBe("jobs_status_runAt_idx");
    expect(recoveryPlan[0].key).toBe("jobs_status_leaseExpiresAt_idx");
    expect(claimPlan[0].Extra ?? "").not.toContain("filesort");
    expect(recoveryPlan[0].Extra ?? "").not.toContain("filesort");
  });
});

describe("JobRunner on MySQL — real database", () => {
  const logs: JobLogEntry[] = [];
  const log = (e: JobLogEntry) => void logs.push(e);
  const idle = async (runner: JobRunner) => {
    for (let i = 0; i < 300 && runner.activeCount > 0; i++) await sleep(10);
    expect(runner.activeCount).toBe(0);
  };
  const pass = async (runner: JobRunner) => {
    await assertNoForeignExpiredJobs();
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
    expect(await pass(a)).toBe(1);
    await sleep(550);
    expect(await pass(b)).toBe(0);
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

describe("MySQL job store — hasUnfinished and the recurring scheduler (real server, app client)", () => {
  it("hasUnfinished counts PENDING (due or later) and RUNNING jobs of the type only; uses the status index", async () => {
    const type = T("unfinished");
    expect(await store.hasUnfinished(type)).toBe(false);
    await insertJob(type, { status: "SUCCEEDED" });
    await insertJob(type, { status: "DEAD" });
    expect(await store.hasUnfinished(type)).toBe(false);
    const later = await insertJob(type, { runInMs: 60_000 }); // PENDING, waiting (e.g. for a retry)
    expect(await store.hasUnfinished(type)).toBe(true);
    await db.job.update({ where: { id: later }, data: { status: "RUNNING" } });
    expect(await store.hasUnfinished(type)).toBe(true);
    expect(await store.hasUnfinished(T("unfinished-other"))).toBe(false);
    const plan = await db.$queryRaw<{ key: string | null; type: string }[]>`
      EXPLAIN SELECT 1 AS \`found\` FROM \`jobs\` WHERE \`type\` = ${type} AND \`status\` IN ('PENDING', 'RUNNING') LIMIT 1`;
    observe("has_unfinished_explain", plan.map((p) => ({ key: p.key, type: p.type })));
  });

  it("concurrent scheduler passes in one slot record exactly one job, from database time; an unfinished job blocks the next", async () => {
    const job = { type: T("sweep"), periodMs: 30_000, maxAttempts: 3 };
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => scheduleRecurringJob(store, job)));
    const rejected = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason).slice(0, 160));
    const statuses = results.flatMap((r) => (r.status === "fulfilled" ? [r.value.status] : []));
    observe("scheduler_race", { statuses, rejected });
    expect(rejected).toEqual([]);
    expect(statuses.filter((s) => s === "created")).toHaveLength(1);
    const rows = await db.job.findMany({ where: { type: job.type } });
    expect(rows).toHaveLength(1);
    const [{ slot }] = await db.$queryRaw<{ slot: Date }[]>`
      SELECT FROM_UNIXTIME(FLOOR(UNIX_TIMESTAMP(UTC_TIMESTAMP(3)) / 30) * 30) AS slot`;
    // The key names a 30 s slot start (the current one, or the previous one if a boundary passed meanwhile).
    const key = rows[0].dedupeKey!;
    expect(key.startsWith(`${job.type}:`)).toBe(true);
    const keySlot = new Date(key.slice(job.type.length + 1));
    expect(keySlot.toISOString()).toBe(key.slice(job.type.length + 1)); // a UTC ISO timestamp
    expect(keySlot.getTime() % 30_000).toBe(0); // a 30 s slot start
    expect(Math.abs(keySlot.getTime() - slot.getTime())).toBeLessThanOrEqual(30_000); // the current or the previous slot
    expect((await scheduleRecurringJob(store, job)).status).toBe("skipped_unfinished");
    await db.job.update({ where: { id: rows[0].id }, data: { status: "SUCCEEDED" } });
    expect(["exists", "created"]).toContain((await scheduleRecurringJob(store, job)).status); // same slot: exists; next slot: created
  });
});

// Last in the file: one test here shortens the lock-wait timeout of a pooled session (and restores it).
describe("MySQL job store — ensureScheduled (real server, app client)", () => {
  const K = (name: string) => `${PREFIX}key:${name}`;
  const jobsWithKey = (dedupeKey: string) => db.job.findMany({ where: { dedupeKey } });

  it("the first call creates one PENDING job, all timestamps from database time; repeats create nothing", async () => {
    const [{ t0 }] = await db.$queryRaw<{ t0: Date }[]>`SELECT UTC_TIMESTAMP(3) AS t0`;
    expect(await store.ensureScheduled({ type: T("tick"), dedupeKey: K("first"), maxAttempts: 3 })).toEqual({ created: true });
    const [{ t1 }] = await db.$queryRaw<{ t1: Date }[]>`SELECT UTC_TIMESTAMP(3) AS t1`;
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
    expect(again[0]).toEqual(job); // untouched: same id, maxAttempts, updatedAt
  });

  it("observed: with the app's foundRows setting, ON DUPLICATE KEY UPDATE reports the same count for an insert and a duplicate", async () => {
    const insertOnce = (id: string) => db.$executeRaw`
      INSERT INTO \`jobs\` (\`id\`, \`type\`, \`status\`, \`runAt\`, \`attempts\`, \`maxAttempts\`, \`dedupeKey\`, \`createdAt\`, \`updatedAt\`)
      VALUES (${id}, ${T("probe")}, 'PENDING', UTC_TIMESTAMP(3), 0, 1, ${K("probe")}, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
      ON DUPLICATE KEY UPDATE \`id\` = \`id\``;
    const inserted = await insertOnce(`${PREFIX}probe-1`);
    const duplicate = await insertOnce(`${PREFIX}probe-2`);
    observe("odku_affected_rows", { inserted, duplicate });
    expect(inserted).toBe(1);
    expect(duplicate).toBe(1); // why the store reads the key back instead of trusting the count
    expect(await jobsWithKey(K("probe"))).toHaveLength(1);
  });

  it("keys differing only in case (or by a trailing space) are distinct jobs; the existing ones are matched exactly", async () => {
    for (const key of [K("Tick"), K("tick"), K("TICK"), `${K("tick")} `]) expect(await store.ensureScheduled({ type: T("case"), dedupeKey: key, maxAttempts: 3 }), key).toEqual({ created: true });
    expect(await store.ensureScheduled({ type: T("case"), dedupeKey: K("tick"), maxAttempts: 3 })).toEqual({ created: false });
    const rows = await db.job.findMany({ where: { type: T("case") }, select: { dedupeKey: true } });
    expect(rows.map((r) => r.dedupeKey).sort()).toEqual([K("TICK"), K("Tick"), K("tick"), `${K("tick")} `].sort());
  });

  it("a key already used by a finished job (SUCCEEDED / DEAD) is not scheduled again", async () => {
    expect(await store.ensureScheduled({ type: T("done"), dedupeKey: K("done"), maxAttempts: 1 })).toEqual({ created: true });
    await db.job.updateMany({ where: { dedupeKey: K("done") }, data: { status: "SUCCEEDED" } });
    expect(await store.ensureScheduled({ type: T("done"), dedupeKey: K("done"), maxAttempts: 1 })).toEqual({ created: false });
    expect(await jobsWithKey(K("done"))).toHaveLength(1);
  });

  it("concurrent calls with one key: exactly one creates it, none fails, one row", async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => store.ensureScheduled({ type: T("race"), dedupeKey: K("race"), maxAttempts: 3 })));
    const errors = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason).slice(0, 200));
    observe("ensure_scheduled_race", { calls: results.length, rejected: errors.length, errors });
    expect(errors).toEqual([]);
    expect(results.filter((r) => r.status === "fulfilled" && r.value.created)).toHaveLength(1);
    expect(await jobsWithKey(K("race"))).toHaveLength(1);
  });

  it("a real database error (lock wait timeout) is thrown, not reported as a duplicate, and nothing is written", async () => {
    expect(await store.ensureScheduled({ type: T("locked"), dedupeKey: K("locked"), maxAttempts: 3 })).toEqual({ created: true });
    // Another session holds the existing row's lock, so the upsert must wait for it.
    const holder = await mariadb.createConnection({ ...APP_POOL_CONFIG }); // READ COMMITTED, UTC (initSql)
    try {
      await holder.beginTransaction();
      await holder.query("SELECT `id` FROM `jobs` WHERE `dedupeKey` = ? FOR UPDATE", [K("locked")]);
      // The store's own connection, with a 1 s wait limit for this call only (restored below).
      const impatient = {
        $transaction: <R,>(fn: (tx: Prisma.TransactionClient) => Promise<R>) =>
          db.$transaction(async (tx) => {
            await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 1`;
            try {
              return await fn(tx);
            } finally {
              await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = DEFAULT`;
            }
          }),
      };
      const err = await createMysqlJobStore(impatient as never).ensureScheduled({ type: T("locked"), dedupeKey: K("locked"), maxAttempts: 3 }).then(
        (v) => v,
        (e: unknown) => e,
      );
      observe("ensure_scheduled_lock_timeout", { error: String(err).slice(0, 160) });
      expect(err).toBeInstanceOf(Error);
      expect(String(err)).toMatch(/Lock wait timeout|1205/);
    } finally {
      await holder.rollback().catch(() => {});
      await holder.end();
    }
    expect(await jobsWithKey(K("locked"))).toHaveLength(1);
    const [{ timeout }] = await db.$queryRaw<{ timeout: unknown }[]>`SELECT @@session.innodb_lock_wait_timeout AS timeout`;
    observe("lock_wait_timeout_after_restore", Number(timeout));
  });
});
