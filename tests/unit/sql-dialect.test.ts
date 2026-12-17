/**
 * SQL dialect module (Task 2.4). EVERYTHING HERE RUNS AGAINST A MOCKED CLIENT — no database:
 * - PostgreSQL: the statements are byte-for-byte the SQL the services ran before the module (golden
 *   text extracted from the pre-change source), with the same parameters in the same order.
 * - MySQL: statement shape, bound parameters, lock-then-guarded-update logic, invariant checks, and
 *   simulated concurrency on an in-memory table that imitates InnoDB row locks / SKIP LOCKED.
 *   Whether MySQL 8.4 itself accepts and executes these statements is NOT verified here; that needs
 *   a real server (Task 2.9).
 */
import { testDatabaseUrl } from "../support/test-database-env";
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // the provider under test (tests/support/test-database-env.ts)
const { databaseProvider } = await import("@/server/db-provider");
const { sqlDialect, postgresqlDialect, mysqlDialect, SqlInvariantError } = await import("@/server/sql-dialect");
type Client = Parameters<typeof mysqlDialect.claimDueEmails>[0];
type Tx = Parameters<typeof mysqlDialect.creditPausedAttempts>[0];

/** The pre-module PostgreSQL SQL: static text between parameters (CRLF normalised, as JS template literals do). */
const GOLDEN: Record<"claim" | "credit" | "terminate" | "passwordRow" | "passwordUpdate", string[]> = {
  "claim": [
    "\n    UPDATE \"communication_logs\"\n       SET \"status\" = 'SENDING', \"lockedUntil\" = ",
    ", \"attempts\" = \"attempts\" + 1, \"lastAttemptAt\" = ",
    "\n     WHERE \"id\" IN (\n       SELECT \"id\" FROM \"communication_logs\"\n        WHERE (\"status\" = 'PENDING' AND (\"nextAttemptAt\" IS NULL OR \"nextAttemptAt\" <= ",
    "))\n           OR (\"status\" = 'SENDING' AND \"lockedUntil\" < ",
    ")\n        ORDER BY \"createdAt\"\n        LIMIT ",
    "\n        FOR UPDATE SKIP LOCKED)\n    RETURNING \"id\""
  ],
  "credit": [
    "\n    UPDATE \"assessment_attempts\"\n       SET \"pausedSeconds\" = \"pausedSeconds\" + ",
    ", \"deadlineAt\" = \"deadlineAt\" + make_interval(secs => ",
    "::int)\n     WHERE \"assessmentId\" = ",
    " AND \"status\" = 'IN_PROGRESS' AND \"startedAt\" <= ",
    ""
  ],
  "terminate": [
    "\n      UPDATE \"assessment_attempts\"\n         SET \"status\" = 'TERMINATED', \"terminatedAt\" = ",
    ", \"terminatedById\" = ",
    ", \"terminationReason\" = ",
    ", \"updatedAt\" = ",
    "\n       WHERE \"assessmentId\" = ",
    " AND \"status\" = 'IN_PROGRESS'\n      RETURNING \"id\", \"candidateId\", \"learnerId\""
  ],
  "passwordRow": [
    "(",
    "::text, ",
    "::text, ",
    "::boolean)"
  ],
  "passwordUpdate": [
    "\n          UPDATE \"users\" AS u\n          SET \"passwordHash\" = v.hash\n          FROM (VALUES ",
    ") AS v(id, hash, had_password)\n          WHERE u.\"id\" = v.id\n            AND u.\"role\" = 'LEARNER'\n            AND (v.had_password OR u.\"passwordHash\" IS NULL)"
  ]
};

// ---------------------------------------------------------------------------------------------
// A recording fake client: every raw statement as (static strings, values), plus a rendered form.
// ---------------------------------------------------------------------------------------------
type Call = { kind: "query" | "execute"; strings: readonly string[]; values: unknown[]; sql: string; params: unknown[] };

function recorder(results: { query?: unknown[][]; execute?: number[] } = {}) {
  const calls: Call[] = [];
  const record = (kind: Call["kind"], strings: TemplateStringsArray, values: unknown[]) => {
    const rendered = new Prisma.Sql(strings, values as never[]);
    calls.push({ kind, strings: [...strings], values, sql: rendered.sql, params: rendered.values });
  };
  const client = {
    calls,
    transactions: 0,
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => (record("query", strings, values), results.query?.shift() ?? []),
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => (record("execute", strings, values), results.execute?.shift() ?? 0),
    $transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => {
      client.transactions++;
      return fn(client);
    },
  };
  return client;
}
const asClient = (c: ReturnType<typeof recorder>) => c as unknown as Client;
const asTx = (c: ReturnType<typeof recorder>) => c as unknown as Tx;

const NOW = new Date("2026-12-03T10:00:00.123Z");
const LEASE = new Date("2026-12-03T10:05:00.123Z");

/** PostgreSQL-only syntax that must never reach MySQL. */
const POSTGRES_ONLY = [/"[a-zA-Z_]+"/, /::/, /\bRETURNING\b/i, /make_interval/i, /FROM \(VALUES/i, /\bILIKE\b/i];

// ---------------------------------------------------------------------------------------------

/** test:unit runs with DB_PROVIDER unset (PostgreSQL); test:unit:mysql sets DB_PROVIDER=mysql. */
const configured = process.env.DB_PROVIDER === "mysql" ? "mysql" : "postgresql";

describe("dialect selection follows the explicit DB_PROVIDER", () => {
  it(`DB_PROVIDER=${configured} selects the ${configured} dialect`, () => {
    expect(databaseProvider).toBe(configured);
    expect(sqlDialect).toBe(configured === "mysql" ? mysqlDialect : postgresqlDialect);
    expect(sqlDialect.provider).toBe(configured);
  });
});

describe("PostgreSQL dialect: unchanged SQL and parameters", () => {
  it("outbox claim", async () => {
    const c = recorder({ query: [[{ id: "e1" }, { id: "e2" }]] });
    expect(await postgresqlDialect.claimDueEmails(asClient(c), { now: NOW, leaseUntil: LEASE, limit: 25 })).toEqual(["e1", "e2"]);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0].strings).toEqual(GOLDEN.claim);
    expect(c.calls[0].values).toEqual([LEASE, NOW, NOW, NOW, 25]);
    expect(c.transactions).toBe(0); // one atomic statement, as before
  });

  it("pause credit", async () => {
    const c = recorder({ execute: [3] });
    expect(await postgresqlDialect.creditPausedAttempts(asTx(c), { assessmentId: "a1", pausedAt: NOW, seconds: 90 })).toBe(3);
    expect(c.calls[0].strings).toEqual(GOLDEN.credit);
    expect(c.calls[0].values).toEqual([90, 90, "a1", NOW]);
  });

  it("bulk termination", async () => {
    const rows = [{ id: "t1", candidateId: "c1", learnerId: "l1" }];
    const c = recorder({ query: [rows] });
    expect(await postgresqlDialect.terminateRunningAttempts(asTx(c), { assessmentId: "a1", now: NOW, actorId: "admin", reason: "Exam halted" })).toEqual(rows);
    expect(c.calls[0].strings).toEqual(GOLDEN.terminate);
    expect(c.calls[0].values).toEqual([NOW, "admin", "Exam halted", NOW, "a1"]);
  });

  it("learner passwords", async () => {
    const c = recorder({ execute: [2] });
    const rows = [
      { id: "u1", hash: "h1", hadPassword: true },
      { id: "u2", hash: "h2", hadPassword: false },
    ];
    expect(await postgresqlDialect.setLearnerPasswordHashes(asTx(c), rows)).toBe(2);
    expect(c.calls[0].strings).toEqual(GOLDEN.passwordUpdate);
    const values = c.calls[0].values[0] as Prisma.Sql;
    // Each row fragment is exactly the original `(?::text, ?::text, ?::boolean)`, comma-joined (Prisma.join's default).
    expect(values.sql).toBe([GOLDEN.passwordRow.join("?"), GOLDEN.passwordRow.join("?")].join(","));
    expect(c.calls[0].params).toEqual(["u1", "h1", true, "u2", "h2", false]);
  });
});

// ---------------------------------------------------------------------------------------------

describe("MySQL dialect (mocked client): statements and parameters", () => {
  it("never uses PostgreSQL-only syntax, and binds every value", async () => {
    const c = recorder({ query: [[{ id: "e1" }], [{ id: "t1", candidateId: "c1", learnerId: "l1" }]], execute: [1, 1, 1, 1] });
    await mysqlDialect.claimDueEmails(asClient(c), { now: NOW, leaseUntil: LEASE, limit: 5 });
    await mysqlDialect.creditPausedAttempts(asTx(c), { assessmentId: "a1", pausedAt: NOW, seconds: 7 });
    await mysqlDialect.terminateRunningAttempts(asTx(c), { assessmentId: "a1", now: NOW, actorId: "admin", reason: "R" });
    await mysqlDialect.setLearnerPasswordHashes(asTx(c), [{ id: "u1", hash: "h1", hadPassword: false }]);
    expect(c.calls).toHaveLength(6); // claim 2 + credit 1 + terminate 2 + passwords 1
    for (const call of c.calls) {
      for (const re of POSTGRES_ONLY) expect(call.sql, `${re} in: ${call.sql}`).not.toMatch(re);
      // Values only ever appear as placeholders.
      for (const p of call.params) if (typeof p === "string") expect(call.sql).not.toContain(`'${p}'`);
    }
  });

  it("outbox claim: SELECT … FOR UPDATE SKIP LOCKED oldest first, then a guarded UPDATE of exactly those rows", async () => {
    const c = recorder({ query: [[{ id: "e1" }, { id: "e2" }]], execute: [2] });
    expect(await mysqlDialect.claimDueEmails(asClient(c), { now: NOW, leaseUntil: LEASE, limit: 25 })).toEqual(["e1", "e2"]);
    expect(c.transactions).toBe(1);
    const [select, update] = c.calls;
    expect(select.sql.replace(/\s+/g, " ").trim()).toBe(
      "SELECT `id` FROM `communication_logs` WHERE ((`status` = 'PENDING' AND (`nextAttemptAt` IS NULL OR `nextAttemptAt` <= ?)) OR (`status` = 'SENDING' AND `lockedUntil` < ?)) ORDER BY `createdAt` LIMIT ? FOR UPDATE SKIP LOCKED",
    );
    expect(select.params).toEqual([NOW, NOW, 25]);
    expect(update.sql.replace(/\s+/g, " ").trim()).toBe(
      "UPDATE `communication_logs` SET `status` = 'SENDING', `lockedUntil` = ?, `attempts` = `attempts` + 1, `lastAttemptAt` = ? WHERE `id` IN (?,?) AND ((`status` = 'PENDING' AND (`nextAttemptAt` IS NULL OR `nextAttemptAt` <= ?)) OR (`status` = 'SENDING' AND `lockedUntil` < ?))",
    );
    expect(update.params).toEqual([LEASE, NOW, "e1", "e2", NOW, NOW]);
  });

  it("outbox claim: nothing due → no UPDATE", async () => {
    const c = recorder({ query: [[]] });
    expect(await mysqlDialect.claimDueEmails(asClient(c), { now: NOW, leaseUntil: LEASE, limit: 25 })).toEqual([]);
    expect(c.calls.map((x) => x.kind)).toEqual(["query"]);
  });

  it("outbox claim: an UPDATE that doesn't match every locked row is an invariant failure (rolled back)", async () => {
    const c = recorder({ query: [[{ id: "e1" }, { id: "e2" }]], execute: [1] });
    await expect(mysqlDialect.claimDueEmails(asClient(c), { now: NOW, leaseUntil: LEASE, limit: 25 })).rejects.toBeInstanceOf(SqlInvariantError);
  });

  it("pause credit: DATE_ADD … INTERVAL ? SECOND, same parameters as PostgreSQL", async () => {
    const c = recorder({ execute: [4] });
    expect(await mysqlDialect.creditPausedAttempts(asTx(c), { assessmentId: "a1", pausedAt: NOW, seconds: 90 })).toBe(4);
    expect(c.calls[0].sql.replace(/\s+/g, " ").trim()).toBe(
      "UPDATE `assessment_attempts` SET `pausedSeconds` = `pausedSeconds` + ?, `deadlineAt` = DATE_ADD(`deadlineAt`, INTERVAL ? SECOND) WHERE `assessmentId` = ? AND `status` = 'IN_PROGRESS' AND `startedAt` <= ?",
    );
    expect(c.calls[0].params).toEqual([90, 90, "a1", NOW]);
  });

  it("bulk termination: lock running attempts in id order, guarded UPDATE of exactly those, return them", async () => {
    const rows = [
      { id: "t1", candidateId: "c1", learnerId: "l1" },
      { id: "t2", candidateId: "c2", learnerId: "l2" },
    ];
    const c = recorder({ query: [rows], execute: [2] });
    expect(await mysqlDialect.terminateRunningAttempts(asTx(c), { assessmentId: "a1", now: NOW, actorId: "admin", reason: "Exam halted" })).toEqual(rows);
    const [select, update] = c.calls;
    expect(select.sql.replace(/\s+/g, " ").trim()).toBe(
      "SELECT `id`, `candidateId`, `learnerId` FROM `assessment_attempts` WHERE `assessmentId` = ? AND `status` = 'IN_PROGRESS' ORDER BY `id` FOR UPDATE",
    );
    expect(select.params).toEqual(["a1"]);
    expect(update.sql.replace(/\s+/g, " ").trim()).toBe(
      "UPDATE `assessment_attempts` SET `status` = 'TERMINATED', `terminatedAt` = ?, `terminatedById` = ?, `terminationReason` = ?, `updatedAt` = ? WHERE `id` IN (?,?) AND `status` = 'IN_PROGRESS'",
    );
    expect(update.params).toEqual([NOW, "admin", "Exam halted", NOW, "t1", "t2"]);
  });

  it("bulk termination: no running attempts → no UPDATE; a short UPDATE is an invariant failure", async () => {
    const none = recorder({ query: [[]] });
    expect(await mysqlDialect.terminateRunningAttempts(asTx(none), { assessmentId: "a1", now: NOW, actorId: "admin", reason: "R" })).toEqual([]);
    expect(none.calls).toHaveLength(1);
    const short = recorder({ query: [[{ id: "t1", candidateId: "c1", learnerId: "l1" }, { id: "t2", candidateId: "c2", learnerId: "l2" }]], execute: [1] });
    await expect(mysqlDialect.terminateRunningAttempts(asTx(short), { assessmentId: "a1", now: NOW, actorId: "admin", reason: "R" })).rejects.toBeInstanceOf(SqlInvariantError);
  });

  it("learner passwords: UPDATE … JOIN a UNION ALL derived table of bound rows; had_password bound as 1/0", async () => {
    const c = recorder({ execute: [3] });
    const rows = [
      { id: "u1", hash: "h1", hadPassword: true },
      { id: "u2", hash: "h2", hadPassword: false },
      { id: "u3", hash: "h3", hadPassword: true },
    ];
    expect(await mysqlDialect.setLearnerPasswordHashes(asTx(c), rows)).toBe(3);
    expect(c.calls[0].sql.replace(/\s+/g, " ").trim()).toBe(
      "UPDATE `users` AS u JOIN (SELECT ? AS id, ? AS hash, ? AS had_password UNION ALL SELECT ?, ?, ? UNION ALL SELECT ?, ?, ?) AS v ON u.`id` = v.id SET u.`passwordHash` = v.hash WHERE u.`role` = 'LEARNER' AND (v.had_password = 1 OR u.`passwordHash` IS NULL)",
    );
    expect(c.calls[0].params).toEqual(["u1", "h1", 1, "u2", "h2", 0, "u3", "h3", 1]);
  });

  it("learner passwords: a full 1000-learner chunk uses 3000 placeholders (MySQL allows 65,535)", async () => {
    const c = recorder({ execute: [1000] });
    await mysqlDialect.setLearnerPasswordHashes(asTx(c), Array.from({ length: 1000 }, (_, i) => ({ id: `u${i}`, hash: `h${i}`, hadPassword: i % 2 === 0 })));
    expect(c.calls[0].params).toHaveLength(3000);
    expect(c.calls[0].sql.match(/\?/g)).toHaveLength(3000);
  });
});

// ---------------------------------------------------------------------------------------------
// Simulated concurrency (MOCKED): an in-memory table with InnoDB-like row locks held until commit.
// It shows the dialect's logic relies only on those locks; it doesn't prove MySQL's behaviour.
// ---------------------------------------------------------------------------------------------

type Email = { id: string; status: "PENDING" | "SENDING" | "SENT"; createdAt: number; nextAttemptAt: Date | null; lockedUntil: Date | null; attempts: number; lastAttemptAt: Date | null };

function lockingOutbox(rows: Email[]) {
  const locks = new Map<string, number>(); // row id → transaction id
  let nextTx = 0;
  const yieldTurn = () => new Promise((r) => setTimeout(r, 0));
  const isDue = (r: Email, now: Date) => (r.status === "PENDING" && (r.nextAttemptAt === null || r.nextAttemptAt <= now)) || (r.status === "SENDING" && r.lockedUntil !== null && r.lockedUntil < now);
  return {
    rows,
    $transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => {
      const txId = ++nextTx;
      const tx = {
        // SELECT … WHERE due ORDER BY createdAt LIMIT ? FOR UPDATE SKIP LOCKED
        $queryRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => {
          await yieldTurn();
          const { values: params } = new Prisma.Sql(_s, values as never[]);
          const [now, , limit] = params as [Date, Date, number];
          const picked = rows
            .filter((r) => isDue(r, now) && (locks.get(r.id) ?? txId) === txId)
            .sort((a, b) => a.createdAt - b.createdAt)
            .slice(0, limit);
          for (const r of picked) locks.set(r.id, txId);
          return picked.map((r) => ({ id: r.id }));
        },
        // UPDATE … WHERE id IN (…) AND due — only rows this transaction holds
        $executeRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => {
          await yieldTurn();
          const { values: params } = new Prisma.Sql(_s, values as never[]);
          const [lease, now, ...rest] = params as [Date, Date, ...unknown[]];
          const ids = rest.slice(0, rest.length - 2) as string[];
          let n = 0;
          for (const r of rows) {
            if (!ids.includes(r.id) || locks.get(r.id) !== txId || !isDue(r, now)) continue;
            Object.assign(r, { status: "SENDING", lockedUntil: lease, attempts: r.attempts + 1, lastAttemptAt: now });
            n++;
          }
          return n;
        },
      };
      try {
        return await fn(tx);
      } finally {
        for (const [id, owner] of locks) if (owner === txId) locks.delete(id); // commit / rollback releases
      }
    },
  };
}

const email = (i: number, over: Partial<Email> = {}): Email => ({ id: `e${String(i).padStart(2, "0")}`, status: "PENDING", createdAt: i, nextAttemptAt: null, lockedUntil: null, attempts: 0, lastAttemptAt: null, ...over });

describe("MySQL outbox claim under simulated concurrency (mocked locks)", () => {
  it("two workers claiming at once never get the same email, and each stays within its batch size", async () => {
    const db = lockingOutbox(Array.from({ length: 10 }, (_, i) => email(i)));
    const [a, b] = await Promise.all([
      mysqlDialect.claimDueEmails(db as unknown as Client, { now: NOW, leaseUntil: LEASE, limit: 4 }),
      mysqlDialect.claimDueEmails(db as unknown as Client, { now: NOW, leaseUntil: LEASE, limit: 4 }),
    ]);
    expect(a).toHaveLength(4);
    expect(b).toHaveLength(4);
    expect(a.filter((id) => b.includes(id))).toEqual([]);
    // Oldest first overall; each claimed row was claimed exactly once.
    expect([...a, ...b].sort()).toEqual(["e00", "e01", "e02", "e03", "e04", "e05", "e06", "e07"]);
    for (const r of db.rows) expect(r.attempts).toBe([...a, ...b].includes(r.id) ? 1 : 0);
  });

  it("five workers over three due emails: three claims in total, none twice", async () => {
    const db = lockingOutbox([email(0), email(1), email(2), email(3, { status: "SENT" }), email(4, { nextAttemptAt: new Date(NOW.getTime() + 60_000) })]);
    const claims = await Promise.all(Array.from({ length: 5 }, () => mysqlDialect.claimDueEmails(db as unknown as Client, { now: NOW, leaseUntil: LEASE, limit: 10 })));
    const all = claims.flat();
    expect(all.sort()).toEqual(["e00", "e01", "e02"]);
    expect(new Set(all).size).toBe(all.length);
  });

  it("lease handling: an expired SENDING lease is taken over; a live one is left alone", async () => {
    const before = new Date(NOW.getTime() - 1);
    const after = new Date(NOW.getTime() + 60_000);
    const db = lockingOutbox([email(0, { status: "SENDING", lockedUntil: before, attempts: 2 }), email(1, { status: "SENDING", lockedUntil: after, attempts: 1 })]);
    expect(await mysqlDialect.claimDueEmails(db as unknown as Client, { now: NOW, leaseUntil: LEASE, limit: 10 })).toEqual(["e00"]);
    expect(db.rows[0]).toMatchObject({ status: "SENDING", lockedUntil: LEASE, attempts: 3, lastAttemptAt: NOW });
    expect(db.rows[1]).toMatchObject({ lockedUntil: after, attempts: 1 });
  });
});

describe("MySQL bulk termination: an attempt started after the lock is left running (mocked)", () => {
  it("the guarded UPDATE touches only the locked ids, like PostgreSQL's single UPDATE", async () => {
    const attempts = [
      { id: "t1", candidateId: "c1", learnerId: "l1", status: "IN_PROGRESS" },
      { id: "t2", candidateId: "c2", learnerId: "l2", status: "IN_PROGRESS" },
    ];
    const tx = {
      $queryRaw: async () => attempts.filter((a) => a.status === "IN_PROGRESS").map(({ id, candidateId, learnerId }) => ({ id, candidateId, learnerId })),
      $executeRaw: async (s: TemplateStringsArray, ...values: unknown[]) => {
        // A learner's start commits between the lock and the UPDATE (possible under READ COMMITTED).
        attempts.push({ id: "t3", candidateId: "c3", learnerId: "l3", status: "IN_PROGRESS" });
        const ids = new Prisma.Sql(s, values as never[]).values.slice(4) as string[];
        let n = 0;
        for (const a of attempts) {
          if (!ids.includes(a.id) || a.status !== "IN_PROGRESS") continue;
          a.status = "TERMINATED";
          n++;
        }
        return n;
      },
    };
    const terminated = await mysqlDialect.terminateRunningAttempts(tx as unknown as Tx, { assessmentId: "a1", now: NOW, actorId: "admin", reason: "R" });
    expect(terminated.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(attempts.map((a) => [a.id, a.status])).toEqual([["t1", "TERMINATED"], ["t2", "TERMINATED"], ["t3", "IN_PROGRESS"]]);
  });
});
