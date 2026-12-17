/**
 * Job stores (Task 3.3F, phase 1). MOCKED: both the PostgreSQL and the MySQL store run against a
 * recording fake client — no database. Checked here: the SQL text and its bound parameters, that every
 * time decision uses the database clock (no application timestamp is ever bound), the ownership guard
 * on every write after a claim, the MySQL lock → guarded update → invariant pattern, and result
 * normalisation. Whether PostgreSQL 16 / MySQL 8.4 execute these statements as intended is NOT
 * verified here.
 */
import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { createJobStore, createMysqlJobStore, createPostgresqlJobStore } from "@/server/jobs/store";
import { errorText, jsonPayload, MAX_ERROR_LENGTH, utcDate } from "@/server/jobs/store-shared";
import type { JobLease, JobStore } from "@/server/jobs/types";
import { SqlInvariantError } from "@/server/sql-dialect";

type Call = { kind: "query" | "execute"; sql: string; params: unknown[]; inTx: boolean };

function recorder(results: { query?: unknown[][]; execute?: number[] } = {}) {
  const calls: Call[] = [];
  let depth = 0;
  const record = (kind: Call["kind"], strings: TemplateStringsArray, values: unknown[]) => {
    const rendered = new Prisma.Sql(strings, values as never[]);
    calls.push({ kind, sql: rendered.sql.replace(/\s+/g, " ").trim(), params: rendered.values, inTx: depth > 0 });
  };
  const client = {
    calls,
    transactions: 0,
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => (record("query", strings, values), results.query?.shift() ?? []),
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => (record("execute", strings, values), results.execute?.shift() ?? 0),
    $transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => {
      client.transactions++;
      depth++;
      try {
        return await fn(client);
      } finally {
        depth--;
      }
    },
  };
  return client;
}
type Rec = ReturnType<typeof recorder>;
const pg = (c: Rec) => createPostgresqlJobStore(c as never);
const my = (c: Rec) => createMysqlJobStore(c as never);

const LEASE: JobLease = { id: "job-1", leaseOwner: "host:1#abc", attempts: 2 };
const PG_NOW = `(statement_timestamp() AT TIME ZONE 'UTC')::timestamp(3)`;
const MY_NOW = "UTC_TIMESTAMP(3)";

/** Every store method, each run once against its own recorder; all their statements, in order. */
async function exerciseAll(make: (c: Rec) => JobStore): Promise<Call[]> {
  const row = { id: "job-1", type: "t.a", payload: null, attempts: 1, maxAttempts: 5, leaseOwner: "o", startedAt: new Date(0), leaseExpiresAt: new Date(60_000), runAt: new Date(0) };
  const expired = { id: "x", type: "t.a", attempts: 1, maxAttempts: 5, leaseOwner: "o" };
  const runs: [Rec, (s: JobStore) => Promise<unknown>][] = [
    // PostgreSQL claims in one statement (rows back at once); MySQL locks, updates, then reads back.
    [recorder({ query: make === pg ? [[row]] : [[{ id: "job-1" }], [row]], execute: [1] }), (s) => s.claimDue({ leaseOwner: "o", types: ["t.a"], limit: 1, leaseMs: 60_000 })],
    [recorder({ execute: [1] }), (s) => s.renewLease(LEASE, 60_000)],
    [recorder({ execute: [1] }), (s) => s.complete(LEASE)],
    [recorder({ execute: [1] }), (s) => s.retry(LEASE, { delayMs: 1_000, error: "e" })],
    [recorder({ execute: [1] }), (s) => s.fail(LEASE, { error: "e" })],
    [recorder({ execute: [1] }), (s) => s.release(LEASE)],
    [recorder({ query: [[expired, { ...expired, id: "y" }]], execute: [1, 1] }), (s) => s.recoverExpired({ limit: 5, error: "e", plan: (j) => (j.id === "x" ? { kind: "retry", delayMs: 500 } : { kind: "dead" }) })],
    // MySQL inserts, then reads the key back; PostgreSQL is one statement.
    [recorder({ query: [[{ id: "other" }]], execute: [1] }), (s) => s.ensureScheduled({ type: "t.a", dedupeKey: "t.a:1", maxAttempts: 3 })],
    [recorder({ query: [[{ found: 1 }]] }), (s) => s.hasUnfinished("t.a")],
    [recorder({ query: [[{ now: new Date(0) }]] }), (s) => s.now()],
  ];
  const calls: Call[] = [];
  for (const [rec, op] of runs) {
    await op(make(rec));
    calls.push(...rec.calls);
  }
  return calls;
}

describe.each([
  ["postgresql", pg, PG_NOW],
  ["mysql", my, MY_NOW],
] as const)("%s job store — database time only", (_name, make, NOW) => {
  it("never binds an application timestamp: every bound value is an id, owner, type, count, duration or error text", async () => {
    const calls = await exerciseAll(make);
    expect(calls.length).toBe(make === pg ? 12 : 15);
    for (const call of calls) {
      for (const p of call.params) expect(p instanceof Date, `${call.sql} binds a Date`).toBe(false);
    }
  });

  it("due checks, lease expiry checks and new timestamps all use the database clock", async () => {
    const calls = await exerciseAll(make);
    const text = calls.map((x) => x.sql).join("\n");
    expect(text).toContain(`\`runAt\` <= ${NOW}`.replace(/`/g, make === pg ? '"' : "`"));
    expect(text).not.toMatch(/\bnow\(\)|CURRENT_TIMESTAMP|SYSDATE|LOCALTIMESTAMP/i);
    for (const call of calls.filter((x) => x.kind === "execute" || x.sql.startsWith("UPDATE"))) expect(call.sql).toContain(NOW);
    expect(text).toContain(make === pg ? `"leaseExpiresAt" < ${NOW}` : `\`leaseExpiresAt\` < ${NOW}`);
    expect(text).toContain(make === pg ? `"leaseExpiresAt" > ${NOW}` : `\`leaseExpiresAt\` > ${NOW}`);
  });
});

describe("PostgreSQL job store", () => {
  it("claims in one statement: due PENDING rows of the given types, oldest first, SKIP LOCKED", async () => {
    const rows = [
      { id: "b", type: "t.a", payload: { v: 1 }, attempts: 1, maxAttempts: 5, leaseOwner: "o", startedAt: new Date(5), leaseExpiresAt: new Date(60_005), runAt: new Date(2) },
      { id: "a", type: "t.a", payload: null, attempts: 3, maxAttempts: 5, leaseOwner: "o", startedAt: new Date(5), leaseExpiresAt: new Date(60_005), runAt: new Date(2) },
      { id: "c", type: "t.b", payload: null, attempts: 1, maxAttempts: 3, leaseOwner: "o", startedAt: new Date(5), leaseExpiresAt: new Date(60_005), runAt: new Date(1) },
    ];
    const c = recorder({ query: [rows] });
    const jobs = await pg(c).claimDue({ leaseOwner: "w#t1", types: ["t.a", "t.b"], limit: 3, leaseMs: 60_000 });
    expect(c.calls).toHaveLength(1);
    expect(c.transactions).toBe(0);
    const [call] = c.calls;
    expect(call.sql).toBe(
      `UPDATE "jobs" SET "status" = 'RUNNING', "leaseOwner" = ?, "leaseExpiresAt" = (${PG_NOW} + ?::integer * interval '1 millisecond'), ` +
        `"attempts" = "attempts" + 1, "startedAt" = ${PG_NOW}, "updatedAt" = ${PG_NOW} ` +
        `WHERE "id" IN ( SELECT "id" FROM "jobs" WHERE "status" = 'PENDING' AND "runAt" <= ${PG_NOW} AND "type" IN (?,?) ` +
        `ORDER BY "runAt", "id" LIMIT ? FOR UPDATE SKIP LOCKED) AND "status" = 'PENDING' ` +
        `RETURNING "id", "type", "payload", "attempts", "maxAttempts", "leaseOwner", "startedAt", "leaseExpiresAt", "runAt"`,
    );
    expect(call.params).toEqual(["w#t1", 60_000, "t.a", "t.b", 3]);
    expect(jobs.map((j) => j.id)).toEqual(["c", "a", "b"]);
    expect(jobs[2]).toEqual({ id: "b", type: "t.a", payload: { v: 1 }, attempts: 1, maxAttempts: 5, leaseOwner: "o", claimedAt: new Date(5), leaseExpiresAt: new Date(60_005) });
  });

  it("every write after the claim is guarded by id, RUNNING, owner, attempts and an unexpired lease", async () => {
    const guard = `WHERE "id" = ? AND "status" = 'RUNNING' AND "leaseOwner" = ? AND "attempts" = ? AND "leaseExpiresAt" > ${PG_NOW}`;
    const cases: [string, (s: JobStore) => Promise<boolean>, string, unknown[]][] = [
      ["renew", (s) => s.renewLease(LEASE, 60_000), `UPDATE "jobs" SET "leaseExpiresAt" = (${PG_NOW} + ?::integer * interval '1 millisecond'), "updatedAt" = ${PG_NOW}`, [60_000]],
      ["complete", (s) => s.complete(LEASE), `UPDATE "jobs" SET "status" = 'SUCCEEDED', "completedAt" = ${PG_NOW}, "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${PG_NOW}`, []],
      [
        "retry",
        (s) => s.retry(LEASE, { delayMs: 22_500, error: "Error: x" }),
        `UPDATE "jobs" SET "status" = 'PENDING', "runAt" = (${PG_NOW} + ?::integer * interval '1 millisecond'), "lastError" = ?, "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${PG_NOW}`,
        [22_500, "Error: x"],
      ],
      ["fail", (s) => s.fail(LEASE, { error: "Error: x" }), `UPDATE "jobs" SET "status" = 'DEAD', "completedAt" = ${PG_NOW}, "lastError" = ?, "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${PG_NOW}`, ["Error: x"]],
      ["release", (s) => s.release(LEASE), `UPDATE "jobs" SET "status" = 'PENDING', "runAt" = ${PG_NOW}, "attempts" = "attempts" - 1, "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${PG_NOW}`, []],
    ];
    for (const [name, op, set, params] of cases) {
      const owns = recorder({ execute: [1] });
      expect(await op(pg(owns)), name).toBe(true);
      expect(owns.calls[0].sql, name).toBe(`${set} ${guard}`);
      expect(owns.calls[0].params, name).toEqual([...params, LEASE.id, LEASE.leaseOwner, LEASE.attempts]);
      const lost = recorder({ execute: [0] });
      expect(await op(pg(lost)), `${name} after losing the lease`).toBe(false);
    }
  });

  it("recovers expired leases in one transaction: lock with SKIP LOCKED, then one guarded update per job", async () => {
    const expired = [
      { id: "r1", type: "t.a", attempts: 1, maxAttempts: 5, leaseOwner: "dead#1" },
      { id: "r2", type: "t.a", attempts: 5, maxAttempts: 5, leaseOwner: "dead#1" },
    ];
    const c = recorder({ query: [expired], execute: [1, 1] });
    const got = await pg(c).recoverExpired({ limit: 20, error: "lease expired", plan: (j) => (j.attempts >= j.maxAttempts ? { kind: "dead" } : { kind: "retry", delayMs: 22_500 }) });
    expect(c.transactions).toBe(1);
    expect(c.calls.every((x) => x.inTx)).toBe(true);
    expect(c.calls[0].sql).toBe(
      `SELECT "id", "type", "attempts", "maxAttempts", "leaseOwner" FROM "jobs" WHERE "status" = 'RUNNING' AND "leaseExpiresAt" < ${PG_NOW} ORDER BY "leaseExpiresAt", "id" LIMIT ? FOR UPDATE SKIP LOCKED`,
    );
    const guard = `WHERE "id" = ? AND "status" = 'RUNNING' AND "attempts" = ? AND "leaseExpiresAt" < ${PG_NOW}`;
    expect(c.calls[1].sql).toContain(`SET "status" = 'PENDING', "runAt" = (${PG_NOW} + ?::integer`);
    expect(c.calls[1].sql).toContain(guard);
    expect(c.calls[1].params).toEqual([22_500, "lease expired", "r1", 1]);
    expect(c.calls[2].sql).toContain(`SET "status" = 'DEAD', "completedAt" = ${PG_NOW}`);
    expect(c.calls[2].params).toEqual(["lease expired", "r2", 5]);
    expect(got.map((j) => [j.id, j.outcome])).toEqual([
      ["r1", "retry"],
      ["r2", "dead"],
    ]);
  });

  it("recovery rolls back if a locked row did not update", async () => {
    const c = recorder({ query: [[{ id: "r1", type: "t.a", attempts: 1, maxAttempts: 5, leaseOwner: null }]], execute: [0] });
    await expect(pg(c).recoverExpired({ limit: 5, error: "e", plan: () => ({ kind: "dead" }) })).rejects.toBeInstanceOf(SqlInvariantError);
  });

  it("reads the database's UTC time", async () => {
    const c = recorder({ query: [[{ now: "2026-12-07 09:00:00.123" }]] });
    expect(await pg(c).now()).toEqual(new Date("2026-12-07T09:00:00.123Z"));
    expect(c.calls[0].sql).toBe(`SELECT ${PG_NOW} AS "now"`);
  });
});

describe("MySQL job store", () => {
  const claimRow = (id: string, owner = "w#t1") => ({ id, type: "t.a", payload: '{"v":1}', attempts: 1, maxAttempts: 5, leaseOwner: owner, startedAt: new Date(5), leaseExpiresAt: new Date(60_005) });

  it("claims in one short transaction: lock (SKIP LOCKED), guarded update, read back — in locking order", async () => {
    const c = recorder({ query: [[{ id: "a" }, { id: "b" }], [claimRow("b"), claimRow("a")]], execute: [2] });
    const jobs = await my(c).claimDue({ leaseOwner: "w#t1", types: ["t.a"], limit: 2, leaseMs: 60_000 });
    expect(c.transactions).toBe(1);
    expect(c.calls.every((x) => x.inTx)).toBe(true);
    expect(c.calls.map((x) => x.sql)).toEqual([
      `SELECT \`id\` FROM \`jobs\` WHERE \`status\` = 'PENDING' AND \`runAt\` <= ${MY_NOW} AND \`type\` IN (?) ORDER BY \`runAt\`, \`id\` LIMIT ? FOR UPDATE SKIP LOCKED`,
      `UPDATE \`jobs\` SET \`status\` = 'RUNNING', \`leaseOwner\` = ?, \`leaseExpiresAt\` = DATE_ADD(${MY_NOW}, INTERVAL ? MICROSECOND), \`attempts\` = \`attempts\` + 1, \`startedAt\` = ${MY_NOW}, \`updatedAt\` = ${MY_NOW} WHERE \`id\` IN (?,?) AND \`status\` = 'PENDING'`,
      `SELECT \`id\`, \`type\`, \`payload\`, \`attempts\`, \`maxAttempts\`, \`leaseOwner\`, \`startedAt\`, \`leaseExpiresAt\` FROM \`jobs\` WHERE \`id\` IN (?,?) AND \`leaseOwner\` = ?`,
    ]);
    expect(c.calls.map((x) => x.params)).toEqual([["t.a", 2], ["w#t1", 60_000_000, "a", "b"], ["a", "b", "w#t1"]]);
    expect(jobs.map((j) => j.id)).toEqual(["a", "b"]);
    expect(jobs[0].payload).toEqual({ v: 1 }); // JSON text from the driver is parsed
  });

  it("claims nothing (one statement) when no row is due, and nothing at all with no types", async () => {
    const c = recorder({ query: [[]] });
    expect(await my(c).claimDue({ leaseOwner: "w#t1", types: ["t.a"], limit: 2, leaseMs: 60_000 })).toEqual([]);
    expect(c.calls).toHaveLength(1);
    const none = recorder();
    expect(await my(none).claimDue({ leaseOwner: "w#t1", types: [], limit: 2, leaseMs: 60_000 })).toEqual([]);
    expect(none.calls).toHaveLength(0);
  });

  it("rolls the claim back when the update or the read-back doesn't match the locked rows", async () => {
    const short = recorder({ query: [[{ id: "a" }, { id: "b" }]], execute: [1] });
    await expect(my(short).claimDue({ leaseOwner: "w#t1", types: ["t.a"], limit: 2, leaseMs: 60_000 })).rejects.toBeInstanceOf(SqlInvariantError);
    const readBack = recorder({ query: [[{ id: "a" }, { id: "b" }], [claimRow("a")]], execute: [2] });
    await expect(my(readBack).claimDue({ leaseOwner: "w#t1", types: ["t.a"], limit: 2, leaseMs: 60_000 })).rejects.toBeInstanceOf(SqlInvariantError);
  });

  it("every write after the claim is guarded by id, RUNNING, owner, attempts and an unexpired lease", async () => {
    const guard = `WHERE \`id\` = ? AND \`status\` = 'RUNNING' AND \`leaseOwner\` = ? AND \`attempts\` = ? AND \`leaseExpiresAt\` > ${MY_NOW}`;
    const ops: [string, (s: JobStore) => Promise<boolean>, string, unknown[]][] = [
      ["renew", (s) => s.renewLease(LEASE, 60_000), `SET \`leaseExpiresAt\` = DATE_ADD(${MY_NOW}, INTERVAL ? MICROSECOND)`, [60_000_000]],
      ["complete", (s) => s.complete(LEASE), `SET \`status\` = 'SUCCEEDED', \`completedAt\` = ${MY_NOW}`, []],
      ["retry", (s) => s.retry(LEASE, { delayMs: 22_500, error: "Error: x" }), `SET \`status\` = 'PENDING', \`runAt\` = DATE_ADD(${MY_NOW}, INTERVAL ? MICROSECOND), \`lastError\` = ?`, [22_500_000, "Error: x"]],
      ["fail", (s) => s.fail(LEASE, { error: "Error: x" }), `SET \`status\` = 'DEAD', \`completedAt\` = ${MY_NOW}, \`lastError\` = ?`, ["Error: x"]],
      ["release", (s) => s.release(LEASE), `SET \`status\` = 'PENDING', \`runAt\` = ${MY_NOW}, \`attempts\` = \`attempts\` - 1`, []],
    ];
    for (const [name, op, set, params] of ops) {
      const owns = recorder({ execute: [1] });
      expect(await op(my(owns)), name).toBe(true);
      expect(owns.transactions, name).toBe(0); // single statement
      expect(owns.calls[0].sql, name).toContain(`UPDATE \`jobs\` ${set}`);
      expect(owns.calls[0].sql.endsWith(guard), name).toBe(true);
      expect(owns.calls[0].params, name).toEqual([...params, LEASE.id, LEASE.leaseOwner, LEASE.attempts]);
      expect(await op(my(recorder({ execute: [0] }))), `${name} after losing the lease`).toBe(false);
    }
  });

  it("recovers expired leases in one transaction with guarded per-job updates", async () => {
    const c = recorder({ query: [[{ id: "r1", type: "t.a", attempts: 2, maxAttempts: 5, leaseOwner: "dead#1" }]], execute: [1] });
    const got = await my(c).recoverExpired({ limit: 20, error: "lease expired", plan: () => ({ kind: "retry", delayMs: 45_000 }) });
    expect(c.transactions).toBe(1);
    expect(c.calls[0].sql).toBe(
      `SELECT \`id\`, \`type\`, \`attempts\`, \`maxAttempts\`, \`leaseOwner\` FROM \`jobs\` WHERE \`status\` = 'RUNNING' AND \`leaseExpiresAt\` < ${MY_NOW} ORDER BY \`leaseExpiresAt\`, \`id\` LIMIT ? FOR UPDATE SKIP LOCKED`,
    );
    expect(c.calls[1].sql).toContain(`WHERE \`id\` = ? AND \`status\` = 'RUNNING' AND \`attempts\` = ? AND \`leaseExpiresAt\` < ${MY_NOW}`);
    expect(c.calls[1].params).toEqual([45_000_000, "lease expired", "r1", 2]);
    expect(got).toEqual([{ id: "r1", type: "t.a", attempts: 2, maxAttempts: 5, leaseOwner: "dead#1", outcome: "retry" }]);
    const bad = recorder({ query: [[{ id: "r1", type: "t.a", attempts: 2, maxAttempts: 5, leaseOwner: null }]], execute: [0] });
    await expect(my(bad).recoverExpired({ limit: 5, error: "e", plan: () => ({ kind: "dead" }) })).rejects.toBeInstanceOf(SqlInvariantError);
  });

  it("reads the database's UTC time", async () => {
    const c = recorder({ query: [[{ now: new Date("2026-12-07T09:00:00.123Z") }]] });
    expect(await my(c).now()).toEqual(new Date("2026-12-07T09:00:00.123Z"));
    expect(c.calls[0].sql).toBe(`SELECT ${MY_NOW} AS \`now\``);
  });
});

describe("job store arguments and results", () => {
  it.each([
    ["postgresql", pg],
    ["mysql", my],
  ] as const)("%s: rejects invalid durations and limits before touching the database", async (_n, make) => {
    const c = recorder();
    const s = make(c);
    await expect(s.renewLease(LEASE, -1)).rejects.toThrow(RangeError);
    await expect(s.retry(LEASE, { delayMs: Number.NaN, error: "e" })).rejects.toThrow(RangeError);
    await expect(s.retry(LEASE, { delayMs: 8 * 24 * 3_600_000, error: "e" })).rejects.toThrow(RangeError);
    await expect(s.claimDue({ leaseOwner: "o", types: ["t"], limit: 0, leaseMs: 1 })).rejects.toThrow(RangeError);
    await expect(s.claimDue({ leaseOwner: "o", types: ["t"], limit: 101, leaseMs: 1 })).rejects.toThrow(RangeError);
    expect(c.calls).toHaveLength(0);
  });

  it("shortens lastError and never stores an empty one", () => {
    expect(errorText("x".repeat(5_000))).toHaveLength(MAX_ERROR_LENGTH);
    expect(errorText("   ")).toBe("Unknown error.");
  });

  it("reads driver timestamps as UTC and JSON text as JSON", () => {
    const d = new Date(0);
    expect(utcDate(d)).toBe(d);
    expect(utcDate("2026-12-07 09:00:00.5")).toEqual(new Date("2026-12-07T09:00:00.500Z"));
    expect(utcDate("2026-12-07T09:00:00.000+05:30")).toEqual(new Date("2026-12-07T03:30:00.000Z"));
    expect(() => utcDate("not a date")).toThrow(TypeError);
    expect(jsonPayload('{"v":1}')).toEqual({ v: 1 });
    expect(jsonPayload({ v: 1 })).toEqual({ v: 1 });
    expect(jsonPayload(undefined)).toBe(null);
  });

  it("createJobStore picks the store for the configured database", () => {
    expect(createJobStore(recorder() as never, "postgresql").provider).toBe("postgresql");
    expect(createJobStore(recorder() as never, "mysql").provider).toBe("mysql");
  });
});

/**
 * A client that behaves like the jobs table's unique dedupeKey index for ensureScheduled's statements:
 * keys compared exactly (case-sensitive, like utf8mb4_0900_bin and PostgreSQL TEXT). PostgreSQL's ON
 * CONFLICT DO NOTHING reports 0 rows on a duplicate; MySQL's ON DUPLICATE KEY UPDATE reports 1 either
 * way, as with the app's foundRows connection setting — so the MySQL store can't rely on the count.
 * MOCKED: this models the documented database behaviour; the real servers are checked in the
 * integration suites.
 */
function uniqueKeyClient(provider: "postgresql" | "mysql", opts: { failInsert?: Error; foundRows?: boolean } = {}) {
  const rows = new Map<string, { id: string; type: string; maxAttempts: number }>();
  const c = recorder();
  const insert = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    await c.$executeRaw(strings, ...values);
    const params = c.calls[c.calls.length - 1].params;
    if (opts.failInsert) throw opts.failInsert;
    const [id, type, maxAttempts, key] = params as [string, string, number, string];
    if (rows.has(key)) return provider === "postgresql" ? 0 : opts.foundRows === false ? 0 : 1;
    rows.set(key, { id, type, maxAttempts });
    return 1;
  };
  const select = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    await c.$queryRaw(strings, ...values);
    const [key] = c.calls[c.calls.length - 1].params as [string];
    const row = rows.get(key);
    return row ? [{ id: row.id }] : [];
  };
  const client = { ...c, calls: c.calls, $executeRaw: insert, $queryRaw: select, $transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => { c.transactions++; return fn(client); } };
  return { client, rows, rec: c };
}

describe("ensureScheduled: SQL", () => {
  it("PostgreSQL: one INSERT … ON CONFLICT (\"dedupeKey\") DO NOTHING, database time for every timestamp", async () => {
    const c = recorder({ execute: [1] });
    expect(await pg(c).ensureScheduled({ type: "assessment.time_sweep", dedupeKey: "assessment.time_sweep:1", maxAttempts: 3 })).toEqual({ created: true });
    expect(c.transactions).toBe(0);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0].sql).toBe(
      `INSERT INTO "jobs" ("id", "type", "status", "runAt", "attempts", "maxAttempts", "dedupeKey", "createdAt", "updatedAt") ` +
        `VALUES (?, ?, 'PENDING', ${PG_NOW}, 0, ?, ?, ${PG_NOW}, ${PG_NOW}) ON CONFLICT ("dedupeKey") DO NOTHING`,
    );
    const [id, ...rest] = c.calls[0].params;
    expect(id).toMatch(/^c[0-9a-z]{24}$/); // the same cuid shape as Prisma's @default(cuid()) (ids.ts)
    expect(rest).toEqual(["assessment.time_sweep", 3, "assessment.time_sweep:1"]);
    expect(await pg(recorder({ execute: [0] })).ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: 3 })).toEqual({ created: false });
  });

  it("MySQL: INSERT … ON DUPLICATE KEY UPDATE (never INSERT IGNORE), then the key read back, in one transaction", async () => {
    const c = recorder({ execute: [1], query: [[{ id: "existing" }]] });
    expect(await my(c).ensureScheduled({ type: "assessment.time_sweep", dedupeKey: "assessment.time_sweep:1", maxAttempts: 3 })).toEqual({ created: false });
    expect(c.transactions).toBe(1);
    expect(c.calls.every((x) => x.inTx)).toBe(true);
    expect(c.calls.map((x) => x.sql)).toEqual([
      `INSERT INTO \`jobs\` (\`id\`, \`type\`, \`status\`, \`runAt\`, \`attempts\`, \`maxAttempts\`, \`dedupeKey\`, \`createdAt\`, \`updatedAt\`) ` +
        `VALUES (?, ?, 'PENDING', ${MY_NOW}, 0, ?, ?, ${MY_NOW}, ${MY_NOW}) ON DUPLICATE KEY UPDATE \`id\` = \`id\``,
      "SELECT `id` FROM `jobs` WHERE `dedupeKey` = ?",
    ]);
    expect(c.calls[0].sql).not.toMatch(/IGNORE/i);
    const [id, ...rest] = c.calls[0].params;
    expect(id).toMatch(/^c[0-9a-z]{24}$/);
    expect(rest).toEqual(["assessment.time_sweep", 3, "assessment.time_sweep:1"]);
    expect(c.calls[1].params).toEqual(["assessment.time_sweep:1"]);
  });

  it.each([
    ["postgresql", pg],
    ["mysql", my],
  ] as const)("%s: binds the key exactly as given — no case folding, trimming or collation override", async (_n, make) => {
    const c = recorder({ execute: [1], query: [[{ id: "x" }]] });
    await make(c).ensureScheduled({ type: "t.a", dedupeKey: " Mixed:Case ", maxAttempts: 1 });
    expect(c.calls[0].params).toContain(" Mixed:Case ");
    for (const call of c.calls) expect(call.sql).not.toMatch(/LOWER|UPPER|COLLATE|TRIM|ILIKE|BINARY/i);
  });

  it.each([
    ["postgresql", pg],
    ["mysql", my],
  ] as const)("%s: rejects an empty or over-long type or key and an invalid maxAttempts before touching the database", async (_n, make) => {
    const c = recorder();
    const s = make(c);
    await expect(s.ensureScheduled({ type: "", dedupeKey: "k", maxAttempts: 3 })).rejects.toThrow(RangeError);
    await expect(s.ensureScheduled({ type: "t", dedupeKey: "", maxAttempts: 3 })).rejects.toThrow(RangeError);
    await expect(s.ensureScheduled({ type: "t", dedupeKey: "k".repeat(192), maxAttempts: 3 })).rejects.toThrow(RangeError);
    await expect(s.ensureScheduled({ type: "t".repeat(192), dedupeKey: "k", maxAttempts: 3 })).rejects.toThrow(RangeError);
    for (const bad of [0, 101, 2.5, Number.NaN]) await expect(s.ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: bad })).rejects.toThrow(RangeError);
    expect(c.calls).toHaveLength(0);
    // 191 characters (the MySQL column width) is accepted.
    await expect(make(recorder({ execute: [1], query: [[{ id: "x" }]] })).ensureScheduled({ type: "t", dedupeKey: "k".repeat(191), maxAttempts: 3 })).resolves.toBeDefined();
  });
});

describe.each([
  ["postgresql", pg],
  ["mysql", my],
] as const)("ensureScheduled against a unique-key model (%s)", (provider, make) => {
  it("the first insertion creates a PENDING job", async () => {
    const { client, rows } = uniqueKeyClient(provider);
    expect(await make(client as never).ensureScheduled({ type: "t.tick", dedupeKey: "t.tick:100", maxAttempts: 3 })).toEqual({ created: true });
    expect([...rows.values()]).toEqual([{ id: expect.stringMatching(/^c[0-9a-z]{24}$/), type: "t.tick", maxAttempts: 3 }]);
  });

  it("repeating the same key creates nothing and reports created: false (MySQL despite foundRows' count of 1)", async () => {
    const { client, rows } = uniqueKeyClient(provider);
    const s = make(client as never);
    expect(await s.ensureScheduled({ type: "t.tick", dedupeKey: "t.tick:100", maxAttempts: 3 })).toEqual({ created: true });
    const firstId = [...rows.values()][0].id;
    for (let i = 0; i < 3; i++) expect(await s.ensureScheduled({ type: "t.tick", dedupeKey: "t.tick:100", maxAttempts: 3 })).toEqual({ created: false });
    expect(rows.size).toBe(1);
    expect([...rows.values()][0].id).toBe(firstId); // the existing job is untouched
  });

  it("keys differing only in case are distinct jobs", async () => {
    const { client, rows } = uniqueKeyClient(provider);
    const s = make(client as never);
    for (const key of ["tick:A", "tick:a", "TICK:a"]) expect(await s.ensureScheduled({ type: "t", dedupeKey: key, maxAttempts: 3 })).toEqual({ created: true });
    expect(await s.ensureScheduled({ type: "t", dedupeKey: "tick:a", maxAttempts: 3 })).toEqual({ created: false });
    expect([...rows.keys()]).toEqual(["tick:A", "tick:a", "TICK:a"]);
  });

  it("a database error is thrown, never reported as created or as a duplicate", async () => {
    const err = Object.assign(new Error("Data too long for column 'type'"), { code: "ER_DATA_TOO_LONG" });
    const { client, rows } = uniqueKeyClient(provider, { failInsert: err });
    await expect(make(client as never).ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: 3 })).rejects.toBe(err);
    expect(rows.size).toBe(0);
  });
});

describe("ensureScheduled: unexpected results", () => {
  it("MySQL: no row with the key after the upsert (a primary-key clash fired ON DUPLICATE KEY) is an invariant error, not a duplicate", async () => {
    const c = recorder({ execute: [1], query: [[]] });
    await expect(my(c).ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: 3 })).rejects.toBeInstanceOf(SqlInvariantError);
  });

  it("MySQL: the result never depends on the affected-row count (0, 1 or 2)", async () => {
    for (const n of [0, 1, 2]) {
      const c = recorder({ execute: [n], query: [[{ id: "someone-else" }]] });
      expect(await my(c).ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: 3 }), `count ${n}`).toEqual({ created: false });
    }
  });

  it("PostgreSQL: an affected-row count other than 0 or 1 is an invariant error", async () => {
    await expect(pg(recorder({ execute: [2] })).ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: 3 })).rejects.toBeInstanceOf(SqlInvariantError);
  });

  it.each([
    ["postgresql", pg],
    ["mysql", my],
  ] as const)("%s: a failing read or write rejects with the database's own error", async (_n, make) => {
    const err = new Error("connection lost");
    const c = recorder();
    c.$executeRaw = async () => { throw err; };
    await expect(make(c).ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: 3 })).rejects.toBe(err);
    if (make === my) {
      const r = recorder({ execute: [1] });
      r.$queryRaw = async () => { throw err; };
      await expect(my(r).ensureScheduled({ type: "t", dedupeKey: "k", maxAttempts: 3 })).rejects.toBe(err);
    }
  });
});

describe("hasUnfinished", () => {
  it.each([
    ["postgresql", pg, `SELECT 1 AS "found" FROM "jobs" WHERE "type" = ? AND "status" IN ('PENDING', 'RUNNING') LIMIT 1`],
    ["mysql", my, "SELECT 1 AS `found` FROM `jobs` WHERE `type` = ? AND `status` IN ('PENDING', 'RUNNING') LIMIT 1"],
  ] as const)("%s: one read-only statement for PENDING or RUNNING jobs of the type, outside any transaction", async (_n, make, sql) => {
    const yes = recorder({ query: [[{ found: 1 }]] });
    expect(await make(yes).hasUnfinished("assessment.time_sweep")).toBe(true);
    expect(yes.calls).toEqual([{ kind: "query", sql, params: ["assessment.time_sweep"], inTx: false }]);
    expect(yes.transactions).toBe(0);
    expect(await make(recorder({ query: [[]] })).hasUnfinished("assessment.time_sweep")).toBe(false);
  });

  it.each([
    ["postgresql", pg],
    ["mysql", my],
  ] as const)("%s: rejects an empty or over-long type before touching the database; database errors propagate", async (_n, make) => {
    const c = recorder();
    await expect(make(c).hasUnfinished("")).rejects.toThrow(RangeError);
    await expect(make(c).hasUnfinished("t".repeat(192))).rejects.toThrow(RangeError);
    expect(c.calls).toHaveLength(0);
    const err = new Error("connection lost");
    c.$queryRaw = async () => { throw err; };
    await expect(make(c).hasUnfinished("t")).rejects.toBe(err);
  });
});
