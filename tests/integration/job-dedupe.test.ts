/**
 * Job.dedupeKey on a real PostgreSQL database (Task 3.3B): identical keys conflict, keys that differ
 * only in case are distinct, and jobs without a key (NULL) coexist. The DDL behind it is checked
 * offline in tests/unit/job-dedupe-key.test.ts; the MySQL equivalent is
 * docs/implementation/mysql/JOBS_DEDUPE_CHECK.sql.
 *
 * Self-cleaning: it removes only the rows it created (resetDatabase doesn't list the jobs table).
 */
import { afterAll, describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/server/db";

const prefix = `test.dedupe:${crypto.randomUUID()}:`;
const created: string[] = [];

async function recordJob(dedupeKey: string | null) {
  const job = await db.job.create({ data: { type: "test.dedupe", maxAttempts: 1, dedupeKey }, select: { id: true, dedupeKey: true } });
  created.push(job.id);
  return job;
}

afterAll(async () => {
  await db.job.deleteMany({ where: { id: { in: created } } });
});

describe("Job.dedupeKey (PostgreSQL)", () => {
  it("identical keys conflict", async () => {
    await recordJob(`${prefix}Tick`);
    const err = await recordJob(`${prefix}Tick`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((err as Prisma.PrismaClientKnownRequestError).code).toBe("P2002");
    expect(await db.job.count({ where: { dedupeKey: `${prefix}Tick` } })).toBe(1);
  });

  it("keys that differ only in case are distinct", async () => {
    await recordJob(`${prefix}Case`);
    await recordJob(`${prefix}case`);
    await recordJob(`${prefix}CASE`);
    const keys = (await db.job.findMany({ where: { dedupeKey: { startsWith: `${prefix}` } }, select: { dedupeKey: true } })).map((j) => j.dedupeKey);
    expect(keys).toEqual(expect.arrayContaining([`${prefix}Case`, `${prefix}case`, `${prefix}CASE`]));
    expect(await db.job.findUnique({ where: { dedupeKey: `${prefix}case` }, select: { dedupeKey: true } })).toEqual({ dedupeKey: `${prefix}case` });
  });

  it("jobs without a key coexist", async () => {
    const a = await recordJob(null);
    const b = await recordJob(null);
    expect(a.id).not.toBe(b.id);
    expect(await db.job.count({ where: { id: { in: [a.id, b.id] }, dedupeKey: null } })).toBe(2);
  });
});
