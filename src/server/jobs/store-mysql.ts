import { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "../db";
import { SqlInvariantError } from "../sql-dialect/types";
import { newId } from "../ids";
import { claimedJob, claimLimit, durationMs, errorText, intValue, jobKey, maxAttemptsValue, utcDate, type ClaimRow } from "./store-shared";
import type { ExpiredJob, JobLease, JobStore, RecoveredJob } from "./types";

/*
 * MySQL 8.4 job store. "Now" is UTC_TIMESTAMP(3): UTC whatever the session time zone (the session is
 * also pinned to +00:00, db-mysql-config.ts), millisecond precision like the DATETIME(3) columns, and
 * constant within one statement. Durations are bound as whole microseconds inside INTERVAL.
 *
 * MySQL has no UPDATE … RETURNING and can't UPDATE a table from a LIMITed subquery on itself, so the
 * claim is the same three steps as the outbox claim (sql-dialect/mysql.ts), in one short transaction:
 * lock with SELECT … FOR UPDATE SKIP LOCKED, guarded UPDATE of exactly those ids (affected = locked,
 * or SqlInvariantError rolls back), then read the claimed rows back.
 *
 * Checked against a mocked client only (tests/unit/job-store.test.ts). [Unverified on MySQL 8.4:
 * bound parameters inside INTERVAL through the MariaDB adapter; EXPLAIN of the claim using
 * jobs_status_runAt_idx; the lock footprint of recovery under READ COMMITTED.]
 */

const NOW = Prisma.raw("UTC_TIMESTAMP(3)");
const after = (ms: number) => Prisma.sql`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${ms * 1000} MICROSECOND)`;

/** The claim still owns the job, and its lease has not expired by database time. */
const owned = (lease: JobLease) =>
  Prisma.sql`\`id\` = ${lease.id} AND \`status\` = 'RUNNING' AND \`leaseOwner\` = ${lease.leaseOwner} AND \`attempts\` = ${lease.attempts} AND \`leaseExpiresAt\` > ${NOW}`;

export function createMysqlJobStore(client: DbClient): JobStore {
  return {
    provider: "mysql",

    async claimDue({ leaseOwner, types, limit, leaseMs }) {
      if (types.length === 0) return [];
      const lease = durationMs("leaseMs", leaseMs);
      return client.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT \`id\` FROM \`jobs\`
           WHERE \`status\` = 'PENDING' AND \`runAt\` <= ${NOW} AND \`type\` IN (${Prisma.join([...types])})
           ORDER BY \`runAt\`, \`id\`
           LIMIT ${claimLimit(limit)}
           FOR UPDATE SKIP LOCKED`;
        if (locked.length === 0) return [];
        const ids = locked.map((r) => r.id);
        const claimed = await tx.$executeRaw`
          UPDATE \`jobs\`
             SET \`status\` = 'RUNNING', \`leaseOwner\` = ${leaseOwner}, \`leaseExpiresAt\` = ${after(lease)},
                 \`attempts\` = \`attempts\` + 1, \`startedAt\` = ${NOW}, \`updatedAt\` = ${NOW}
           WHERE \`id\` IN (${Prisma.join(ids)}) AND \`status\` = 'PENDING'`;
        if (claimed !== ids.length) throw new SqlInvariantError(`Job claim locked ${ids.length} rows but updated ${claimed}.`);
        const rows = await tx.$queryRaw<ClaimRow[]>`
          SELECT \`id\`, \`type\`, \`payload\`, \`attempts\`, \`maxAttempts\`, \`leaseOwner\`, \`startedAt\`, \`leaseExpiresAt\` FROM \`jobs\`
           WHERE \`id\` IN (${Prisma.join(ids)}) AND \`leaseOwner\` = ${leaseOwner}`;
        if (rows.length !== ids.length) throw new SqlInvariantError(`Job claim updated ${ids.length} rows but read back ${rows.length}.`);
        // Back in the locking order (runAt, id).
        const byId = new Map(rows.map((r) => [r.id, claimedJob(r)]));
        return ids.map((id) => byId.get(id)!);
      });
    },

    async renewLease(lease, leaseMs) {
      const n = await client.$executeRaw`
        UPDATE \`jobs\` SET \`leaseExpiresAt\` = ${after(durationMs("leaseMs", leaseMs))}, \`updatedAt\` = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async complete(lease) {
      const n = await client.$executeRaw`
        UPDATE \`jobs\` SET \`status\` = 'SUCCEEDED', \`completedAt\` = ${NOW}, \`leaseOwner\` = NULL, \`leaseExpiresAt\` = NULL, \`updatedAt\` = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async retry(lease, { delayMs, error }) {
      const n = await client.$executeRaw`
        UPDATE \`jobs\` SET \`status\` = 'PENDING', \`runAt\` = ${after(durationMs("delayMs", delayMs))}, \`lastError\` = ${errorText(error)},
               \`leaseOwner\` = NULL, \`leaseExpiresAt\` = NULL, \`updatedAt\` = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async fail(lease, { error }) {
      const n = await client.$executeRaw`
        UPDATE \`jobs\` SET \`status\` = 'DEAD', \`completedAt\` = ${NOW}, \`lastError\` = ${errorText(error)},
               \`leaseOwner\` = NULL, \`leaseExpiresAt\` = NULL, \`updatedAt\` = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async release(lease) {
      const n = await client.$executeRaw`
        UPDATE \`jobs\` SET \`status\` = 'PENDING', \`runAt\` = ${NOW}, \`attempts\` = \`attempts\` - 1,
               \`leaseOwner\` = NULL, \`leaseExpiresAt\` = NULL, \`updatedAt\` = ${NOW}
         WHERE ${owned(lease)}`;
      return n === 1;
    },

    async recoverExpired({ limit, error, plan }) {
      return client.$transaction(async (tx) => {
        const expired = await tx.$queryRaw<{ id: string; type: string; attempts: unknown; maxAttempts: unknown; leaseOwner: string | null }[]>`
          SELECT \`id\`, \`type\`, \`attempts\`, \`maxAttempts\`, \`leaseOwner\` FROM \`jobs\`
           WHERE \`status\` = 'RUNNING' AND \`leaseExpiresAt\` < ${NOW}
           ORDER BY \`leaseExpiresAt\`, \`id\`
           LIMIT ${claimLimit(limit)}
           FOR UPDATE SKIP LOCKED`;
        const recovered: RecoveredJob[] = [];
        for (const row of expired) {
          const job: ExpiredJob = { id: row.id, type: row.type, attempts: intValue(row.attempts), maxAttempts: intValue(row.maxAttempts), leaseOwner: row.leaseOwner };
          const decision = plan(job);
          const guard = Prisma.sql`\`id\` = ${job.id} AND \`status\` = 'RUNNING' AND \`attempts\` = ${job.attempts} AND \`leaseExpiresAt\` < ${NOW}`;
          const n =
            decision.kind === "retry"
              ? await tx.$executeRaw`
                  UPDATE \`jobs\` SET \`status\` = 'PENDING', \`runAt\` = ${after(durationMs("delayMs", decision.delayMs))}, \`lastError\` = ${errorText(error)},
                         \`leaseOwner\` = NULL, \`leaseExpiresAt\` = NULL, \`updatedAt\` = ${NOW}
                   WHERE ${guard}`
              : await tx.$executeRaw`
                  UPDATE \`jobs\` SET \`status\` = 'DEAD', \`completedAt\` = ${NOW}, \`lastError\` = ${errorText(error)},
                         \`leaseOwner\` = NULL, \`leaseExpiresAt\` = NULL, \`updatedAt\` = ${NOW}
                   WHERE ${guard}`;
          if (n !== 1) throw new SqlInvariantError(`Job recovery locked job ${job.id} but updated ${n} rows.`);
          recovered.push({ ...job, outcome: decision.kind });
        }
        return recovered;
      });
    },

    // ON DUPLICATE KEY UPDATE with a no-op assignment (not INSERT IGNORE, which would also turn
    // truncation, bad values and other errors into warnings). Its affected-row count can't say whether
    // the row was inserted: the connection uses foundRows (db-mysql-config.ts), so a duplicate reports
    // 1 like an insert. So, in one short transaction, the row now holding the key is read back — the
    // no-op update locked an existing row, so it can't vanish in between — and it is ours only if it
    // has the id generated here. The key column is utf8mb4_0900_bin, so the conflict and the read-back
    // both compare the key exactly (case-sensitive). ON DUPLICATE KEY also fires on a primary-key clash;
    // then no row has this key and SqlInvariantError is thrown rather than reporting "already there".
    async ensureScheduled({ type, dedupeKey, maxAttempts }) {
      const id = newId();
      const key = jobKey("dedupeKey", dedupeKey);
      const values = Prisma.sql`${id}, ${jobKey("type", type)}, 'PENDING', ${NOW}, 0, ${maxAttemptsValue(maxAttempts)}, ${key}, ${NOW}, ${NOW}`;
      return client.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT INTO \`jobs\` (\`id\`, \`type\`, \`status\`, \`runAt\`, \`attempts\`, \`maxAttempts\`, \`dedupeKey\`, \`createdAt\`, \`updatedAt\`)
          VALUES (${values})
          ON DUPLICATE KEY UPDATE \`id\` = \`id\``;
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT \`id\` FROM \`jobs\` WHERE \`dedupeKey\` = ${key}`;
        if (rows.length !== 1) throw new SqlInvariantError(`Scheduling a job found ${rows.length} rows with its dedupe key.`);
        return { created: rows[0].id === id };
      });
    },

    // Served by jobs_status_runAt_idx (status leads it); unfinished rows are few. A plain read:
    // under READ COMMITTED it sees committed rows only and takes no locks.
    async hasUnfinished(type) {
      const rows = await client.$queryRaw<unknown[]>`
        SELECT 1 AS \`found\` FROM \`jobs\` WHERE \`type\` = ${jobKey("type", type)} AND \`status\` IN ('PENDING', 'RUNNING') LIMIT 1`;
      return rows.length > 0;
    },

    async now() {
      const rows = await client.$queryRaw<{ now: unknown }[]>`SELECT ${NOW} AS \`now\``;
      return utcDate(rows[0]?.now);
    },
  };
}
