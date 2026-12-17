import { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "../db";
import { SqlInvariantError } from "../sql-dialect/types";
import { newId } from "../ids";
import { claimedJob, claimLimit, durationMs, errorText, intValue, jobKey, maxAttemptsValue, utcDate, type ClaimRow } from "./store-shared";
import type { ExpiredJob, JobLease, JobStore, RecoveredJob } from "./types";

/*
 * PostgreSQL job store. The jobs columns are TIMESTAMP(3) WITHOUT TIME ZONE holding UTC, so "now" is
 * the statement's start time converted to UTC explicitly — independent of the session's TimeZone —
 * and rounded to the columns' millisecond precision. statement_timestamp() (not now()) so each
 * statement of a transaction sees its own time, as MySQL's UTC_TIMESTAMP(3) does.
 *
 * Durations are bound as whole milliseconds. No application timestamp is ever bound.
 * Checked against a mocked client only (tests/unit/job-store.test.ts); not yet run on a server.
 */

const NOW = Prisma.raw(`(statement_timestamp() AT TIME ZONE 'UTC')::timestamp(3)`);
const after = (ms: number) => Prisma.sql`(${NOW} + ${ms}::integer * interval '1 millisecond')`;

/** The claim still owns the job, and its lease has not expired by database time. */
const owned = (lease: JobLease) =>
  Prisma.sql`"id" = ${lease.id} AND "status" = 'RUNNING' AND "leaseOwner" = ${lease.leaseOwner} AND "attempts" = ${lease.attempts} AND "leaseExpiresAt" > ${NOW}`;

export function createPostgresqlJobStore(client: DbClient): JobStore {
  return {
    provider: "postgresql",

    // One statement: the subquery locks due rows (skipping rows another worker holds) and the UPDATE
    // claims exactly those. RETURNING has no defined order, so the caller's order is restored here.
    async claimDue({ leaseOwner, types, limit, leaseMs }) {
      if (types.length === 0) return [];
      const rows = await client.$queryRaw<(ClaimRow & { runAt: unknown })[]>`
        UPDATE "jobs"
           SET "status" = 'RUNNING', "leaseOwner" = ${leaseOwner}, "leaseExpiresAt" = ${after(durationMs("leaseMs", leaseMs))},
               "attempts" = "attempts" + 1, "startedAt" = ${NOW}, "updatedAt" = ${NOW}
         WHERE "id" IN (
           SELECT "id" FROM "jobs"
            WHERE "status" = 'PENDING' AND "runAt" <= ${NOW} AND "type" IN (${Prisma.join([...types])})
            ORDER BY "runAt", "id"
            LIMIT ${claimLimit(limit)}
            FOR UPDATE SKIP LOCKED)
           AND "status" = 'PENDING'
        RETURNING "id", "type", "payload", "attempts", "maxAttempts", "leaseOwner", "startedAt", "leaseExpiresAt", "runAt"`;
      return rows
        .map((r) => ({ job: claimedJob(r), runAt: utcDate(r.runAt).getTime() }))
        .sort((a, b) => a.runAt - b.runAt || (a.job.id < b.job.id ? -1 : a.job.id > b.job.id ? 1 : 0))
        .map((r) => r.job);
    },

    async renewLease(lease, leaseMs) {
      const n = await client.$executeRaw`
        UPDATE "jobs" SET "leaseExpiresAt" = ${after(durationMs("leaseMs", leaseMs))}, "updatedAt" = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async complete(lease) {
      const n = await client.$executeRaw`
        UPDATE "jobs" SET "status" = 'SUCCEEDED', "completedAt" = ${NOW}, "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async retry(lease, { delayMs, error }) {
      const n = await client.$executeRaw`
        UPDATE "jobs" SET "status" = 'PENDING', "runAt" = ${after(durationMs("delayMs", delayMs))}, "lastError" = ${errorText(error)},
               "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async fail(lease, { error }) {
      const n = await client.$executeRaw`
        UPDATE "jobs" SET "status" = 'DEAD', "completedAt" = ${NOW}, "lastError" = ${errorText(error)},
               "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async release(lease) {
      const n = await client.$executeRaw`
        UPDATE "jobs" SET "status" = 'PENDING', "runAt" = ${NOW}, "attempts" = "attempts" - 1,
               "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    // One short transaction: lock expired leases (skipping rows another worker is recovering), then
    // move each one with a guarded update. While the locks are held nothing else can change those rows,
    // so each update must match exactly one row.
    async recoverExpired({ limit, error, plan }) {
      return client.$transaction(async (tx) => {
        const expired = await tx.$queryRaw<{ id: string; type: string; attempts: unknown; maxAttempts: unknown; leaseOwner: string | null }[]>`
          SELECT "id", "type", "attempts", "maxAttempts", "leaseOwner" FROM "jobs"
           WHERE "status" = 'RUNNING' AND "leaseExpiresAt" < ${NOW}
           ORDER BY "leaseExpiresAt", "id"
           LIMIT ${claimLimit(limit)}
           FOR UPDATE SKIP LOCKED`;
        const recovered: RecoveredJob[] = [];
        for (const row of expired) {
          const job: ExpiredJob = { id: row.id, type: row.type, attempts: intValue(row.attempts), maxAttempts: intValue(row.maxAttempts), leaseOwner: row.leaseOwner };
          const decision = plan(job);
          const guard = Prisma.sql`"id" = ${job.id} AND "status" = 'RUNNING' AND "attempts" = ${job.attempts} AND "leaseExpiresAt" < ${NOW}`;
          const n =
            decision.kind === "retry"
              ? await tx.$executeRaw`
                  UPDATE "jobs" SET "status" = 'PENDING', "runAt" = ${after(durationMs("delayMs", decision.delayMs))}, "lastError" = ${errorText(error)},
                         "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${NOW}
                   WHERE ${guard}`
              : await tx.$executeRaw`
                  UPDATE "jobs" SET "status" = 'DEAD', "completedAt" = ${NOW}, "lastError" = ${errorText(error)},
                         "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = ${NOW}
                   WHERE ${guard}`;
          if (n !== 1) throw new SqlInvariantError(`Job recovery locked job ${job.id} but updated ${n} rows.`);
          recovered.push({ ...job, outcome: decision.kind });
        }
        return recovered;
      });
    },

    // One statement. ON CONFLICT names the dedupeKey unique index only: any other error — a primary
    // key collision, a constraint, a connection failure — is thrown, never treated as "already there".
    // The id is generated here like Prisma's @default(cuid()) (ids.ts): raw SQL bypasses the client.
    async ensureScheduled({ type, dedupeKey, maxAttempts }) {
      const n = await client.$executeRaw`
        INSERT INTO "jobs" ("id", "type", "status", "runAt", "attempts", "maxAttempts", "dedupeKey", "createdAt", "updatedAt")
        VALUES (${newId()}, ${jobKey("type", type)}, 'PENDING', ${NOW}, 0, ${maxAttemptsValue(maxAttempts)}, ${jobKey("dedupeKey", dedupeKey)}, ${NOW}, ${NOW})
        ON CONFLICT ("dedupeKey") DO NOTHING`;
      if (n !== 0 && n !== 1) throw new SqlInvariantError(`Scheduling one job affected ${n} rows.`);
      return { created: n === 1 };
    },

    // Served by jobs_status_runAt_idx (status leads it); unfinished rows are few.
    async hasUnfinished(type) {
      const rows = await client.$queryRaw<unknown[]>`
        SELECT 1 AS "found" FROM "jobs" WHERE "type" = ${jobKey("type", type)} AND "status" IN ('PENDING', 'RUNNING') LIMIT 1`;
      return rows.length > 0;
    },

    async now() {
      const rows = await client.$queryRaw<{ now: unknown }[]>`SELECT ${NOW} AS "now"`;
      return utcDate(rows[0]?.now);
    },
  };
}
