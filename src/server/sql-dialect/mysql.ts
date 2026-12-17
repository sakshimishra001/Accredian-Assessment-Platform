import { Prisma } from "@/generated/prisma/client";
import { SqlInvariantError, type SqlDialect } from "./types";

/*
 * MySQL 8.4. MySQL has no UPDATE … RETURNING, can't UPDATE a table from a subquery that reads the
 * same table (error 1093) or use LIMIT inside an IN subquery (error 1235). So "claim / terminate"
 * becomes, inside one transaction:
 *   1. SELECT … FOR UPDATE   — lock exactly the rows to change (latest committed versions);
 *   2. UPDATE … WHERE id IN (the locked ids) AND <the same condition>   — the guarded write;
 *   3. affected rows === locked rows, or SqlInvariantError (the transaction rolls back).
 * Step 3 can't fail while the locks are held (nothing else can change those rows); it proves the
 * returned ids are exactly the rows this call changed instead of assuming it. MySQL reports rows
 * *matched* (driver flag foundRows, on by default), and each matched row changes here anyway.
 *
 * Identifiers are back-quoted, enum values are string literals (inline ENUM columns), and every value
 * is a bound parameter. Not yet run against a MySQL server: tests/unit/sql-dialect.test.ts checks the
 * statements and their parameters against a mocked client only.
 */

const due = (now: Date) => Prisma.sql`((\`status\` = 'PENDING' AND (\`nextAttemptAt\` IS NULL OR \`nextAttemptAt\` <= ${now})) OR (\`status\` = 'SENDING' AND \`lockedUntil\` < ${now}))`;

export const mysqlDialect: SqlDialect = {
  provider: "mysql",

  async claimDueEmails(client, { now, leaseUntil, limit }) {
    return client.$transaction(async (tx) => {
      // Oldest due rows first; rows locked by another worker's claim are skipped (SKIP LOCKED), so two
      // workers never get the same row, and neither waits for the other.
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT \`id\` FROM \`communication_logs\`
         WHERE ${due(now)}
         ORDER BY \`createdAt\`
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED`;
      if (locked.length === 0) return [];
      const ids = locked.map((r) => r.id);
      const claimed = await tx.$executeRaw`
        UPDATE \`communication_logs\`
           SET \`status\` = 'SENDING', \`lockedUntil\` = ${leaseUntil}, \`attempts\` = \`attempts\` + 1, \`lastAttemptAt\` = ${now}
         WHERE \`id\` IN (${Prisma.join(ids)}) AND ${due(now)}`;
      if (claimed !== ids.length) throw new SqlInvariantError(`Outbox claim locked ${ids.length} rows but updated ${claimed}.`);
      return ids;
    });
  },

  async creditPausedAttempts(tx, { assessmentId, pausedAt, seconds }) {
    // DATE_ADD keeps DATETIME(3)'s milliseconds; `seconds` is a whole number (the caller rounds up).
    return tx.$executeRaw`
      UPDATE \`assessment_attempts\`
         SET \`pausedSeconds\` = \`pausedSeconds\` + ${seconds}, \`deadlineAt\` = DATE_ADD(\`deadlineAt\`, INTERVAL ${seconds} SECOND)
       WHERE \`assessmentId\` = ${assessmentId} AND \`status\` = 'IN_PROGRESS' AND \`startedAt\` <= ${pausedAt}`;
  },

  async terminateRunningAttempts(tx, { assessmentId, now, actorId, reason }) {
    // Lock the running attempts (in id order, so concurrent bulk operations lock in the same order).
    // Only these rows are updated: an attempt started after this read isn't terminated — as on
    // PostgreSQL, where the single UPDATE doesn't see attempts committed after it began.
    const running = await tx.$queryRaw<{ id: string; candidateId: string; learnerId: string }[]>`
      SELECT \`id\`, \`candidateId\`, \`learnerId\` FROM \`assessment_attempts\`
       WHERE \`assessmentId\` = ${assessmentId} AND \`status\` = 'IN_PROGRESS'
       ORDER BY \`id\`
       FOR UPDATE`;
    if (running.length === 0) return [];
    const terminated = await tx.$executeRaw`
      UPDATE \`assessment_attempts\`
         SET \`status\` = 'TERMINATED', \`terminatedAt\` = ${now}, \`terminatedById\` = ${actorId}, \`terminationReason\` = ${reason}, \`updatedAt\` = ${now}
       WHERE \`id\` IN (${Prisma.join(running.map((r) => r.id))}) AND \`status\` = 'IN_PROGRESS'`;
    if (terminated !== running.length) throw new SqlInvariantError(`Bulk termination locked ${running.length} attempts but updated ${terminated}.`);
    return running;
  },

  async setLearnerPasswordHashes(tx, rows) {
    // MySQL's equivalent of UPDATE … FROM (VALUES …): a multi-table UPDATE joined to a derived table
    // of bound rows. UNION ALL of SELECTs works on every MySQL 8.x; the first SELECT names the
    // columns. had_password is bound as 1/0 so it doesn't depend on how the driver binds booleans.
    const values = Prisma.join(
      rows.map((r, i) => (i === 0 ? Prisma.sql`SELECT ${r.id} AS id, ${r.hash} AS hash, ${r.hadPassword ? 1 : 0} AS had_password` : Prisma.sql`SELECT ${r.id}, ${r.hash}, ${r.hadPassword ? 1 : 0}`)),
      " UNION ALL ",
    );
    return tx.$executeRaw`
      UPDATE \`users\` AS u
        JOIN (${values}) AS v ON u.\`id\` = v.id
         SET u.\`passwordHash\` = v.hash
       WHERE u.\`role\` = 'LEARNER'
         AND (v.had_password = 1 OR u.\`passwordHash\` IS NULL)`;
  },
};
