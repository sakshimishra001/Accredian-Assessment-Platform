import { Prisma } from "@/generated/prisma/client";
import type { SqlDialect } from "./types";

/*
 * PostgreSQL: the statements exactly as they were written in the services before the dialect module
 * (moved, not changed). tests/unit/sql-dialect.test.ts compares them with the original SQL text.
 */
export const postgresqlDialect: SqlDialect = {
  provider: "postgresql",

  // One statement: the subquery locks due rows (skipping rows another worker holds) and the UPDATE
  // claims exactly those, returning their ids.
  async claimDueEmails(client, { now, leaseUntil, limit }) {
    const rows = await client.$queryRaw<{ id: string }[]>`
    UPDATE "communication_logs"
       SET "status" = 'SENDING', "lockedUntil" = ${leaseUntil}, "attempts" = "attempts" + 1, "lastAttemptAt" = ${now}
     WHERE "id" IN (
       SELECT "id" FROM "communication_logs"
        WHERE ("status" = 'PENDING' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now}))
           OR ("status" = 'SENDING' AND "lockedUntil" < ${now})
        ORDER BY "createdAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING "id"`;
    return rows.map((r) => r.id);
  },

  async creditPausedAttempts(tx, { assessmentId, pausedAt, seconds }) {
    return tx.$executeRaw`
    UPDATE "assessment_attempts"
       SET "pausedSeconds" = "pausedSeconds" + ${seconds}, "deadlineAt" = "deadlineAt" + make_interval(secs => ${seconds}::int)
     WHERE "assessmentId" = ${assessmentId} AND "status" = 'IN_PROGRESS' AND "startedAt" <= ${pausedAt}`;
  },

  async terminateRunningAttempts(tx, { assessmentId, now, actorId, reason }) {
    return tx.$queryRaw<{ id: string; candidateId: string; learnerId: string }[]>`
      UPDATE "assessment_attempts"
         SET "status" = 'TERMINATED', "terminatedAt" = ${now}, "terminatedById" = ${actorId}, "terminationReason" = ${reason}, "updatedAt" = ${now}
       WHERE "assessmentId" = ${assessmentId} AND "status" = 'IN_PROGRESS'
      RETURNING "id", "candidateId", "learnerId"`;
  },

  async setLearnerPasswordHashes(tx, rows) {
    const values = Prisma.join(rows.map((c) => Prisma.sql`(${c.id}::text, ${c.hash}::text, ${c.hadPassword}::boolean)`));
    return tx.$executeRaw`
          UPDATE "users" AS u
          SET "passwordHash" = v.hash
          FROM (VALUES ${values}) AS v(id, hash, had_password)
          WHERE u."id" = v.id
            AND u."role" = 'LEARNER'
            AND (v.had_password OR u."passwordHash" IS NULL)`;
  },
};
