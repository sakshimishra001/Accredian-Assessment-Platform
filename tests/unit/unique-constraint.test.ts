import { testDatabaseUrl } from "../support/test-database-env";
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { DriverAdapterError } from "@prisma/driver-adapter-utils";
import { uniqueViolation } from "@/server/services/unique-constraint";

vi.mock("@/server/db", () => ({ db: {} }));
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // a MySQL URL; nothing connects (tests/support/test-database-env.ts)
const { batchUniqueConflict } = await import("@/server/services/batches");

/** A P2002 shaped exactly as the Prisma 7 client builds it from a driver adapter error. */
function p2002(cause: Record<string, unknown>) {
  const driverAdapterError = new DriverAdapterError({ kind: "UniqueConstraintViolation", ...cause } as never);
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "7.10.0", meta: { driverAdapterError } });
}

// Metadata shapes uniqueViolation accepts: a named constraint ({ index }), a column list ({ fields }, as other
// driver adapters report it) and what @prisma/adapter-mariadb (MySQL) reports.
const pg = (index: string) => p2002({ constraint: { index }, originalCode: "23505", originalMessage: `duplicate key value violates unique constraint "${index}"` });
const pgFields = (fields: string[]) => p2002({ constraint: { fields }, originalCode: "23505", originalMessage: "duplicate key value violates unique constraint" });
const mysql = (index: string, value: string) =>
  p2002({ constraint: { index }, table: "batches", originalCode: "1062", originalMessage: `Duplicate entry '${value}' for key 'batches.${index}'` });

describe("uniqueViolation", () => {
  it("reads the index name", () => {
    expect(uniqueViolation(pg("batches_code_key"))).toEqual({ index: "batches_code_key", fields: [] });
    expect(uniqueViolation(mysql("batches_courseId_name_key", "c1-Decode 2026"))).toEqual({ index: "batches_courseId_name_key", fields: [] });
  });

  it("reads the column list when no constraint name is given (quotes removed)", () => {
    expect(uniqueViolation(pgFields(['"courseId"', "name"]))).toEqual({ index: null, fields: ["courseId", "name"] });
  });

  it("reads the older meta.target forms", () => {
    const target = (t: unknown) => new Prisma.PrismaClientKnownRequestError("x", { code: "P2002", clientVersion: "7", meta: { target: t } });
    expect(uniqueViolation(target("batches_code_key"))).toEqual({ index: "batches_code_key", fields: [] });
    expect(uniqueViolation(target(["code"]))).toEqual({ index: null, fields: ["code"] });
  });

  it("is null for anything that isn't a unique violation", () => {
    expect(uniqueViolation(new Prisma.PrismaClientKnownRequestError("x", { code: "P2003", clientVersion: "7" }))).toBeNull();
    expect(uniqueViolation(new Error("Unique constraint failed"))).toBeNull();
    expect(uniqueViolation(null)).toBeNull();
  });
});

describe("batchUniqueConflict", () => {
  it("regression: code and name conflicts give the same answers as before (any metadata shape)", () => {
    expect(batchUniqueConflict(pg("batches_code_key"))).toBe("code");
    expect(batchUniqueConflict(pg("batches_courseId_name_key"))).toBe("name");
    expect(batchUniqueConflict(pgFields(["code"]))).toBe("code");
    expect(batchUniqueConflict(pgFields(['"courseId"', "name"]))).toBe("name");
  });

  it('MySQL: a batch NAME containing "code" is still a name conflict (the old string match said "code")', () => {
    const err = mysql("batches_courseId_name_key", "cm9x1-Decode Bootcamp");
    expect(JSON.stringify(err.meta)).toContain("code"); // why the old JSON.stringify(meta).includes("code") misfired
    expect(batchUniqueConflict(err)).toBe("name");
  });

  it("MySQL: a code conflict is a code conflict", () => {
    expect(batchUniqueConflict(mysql("batches_code_key", "B-2026"))).toBe("code");
  });

  it("an unrecognised constraint is reported as such, never guessed", () => {
    expect(batchUniqueConflict(pg("batches_pkey"))).toBe("unknown");
  });

  it("not a unique violation: null (the caller rethrows the original error)", () => {
    expect(batchUniqueConflict(new Error("boom"))).toBeNull();
  });
});
