/**
 * Job.dedupeKey is matched case-sensitively on both databases (Task 3.3B): identical keys conflict,
 * keys that differ only in case are distinct, and any number of jobs may have no key (NULL).
 *
 * This file checks, offline, the DDL that produces that behaviour. The behaviour itself needs a real
 * engine and is tested there:
 * - PostgreSQL: tests/integration/job-dedupe.test.ts (npm run test:integration);
 * - MySQL 8.4: docs/implementation/mysql/JOBS_DEDUPE_CHECK.sql (no MySQL test database exists yet).
 *
 * Why the DDL is enough to predict it:
 * - PostgreSQL: a TEXT column without COLLATE uses the database's default collation, and default
 *   collations are always deterministic (equal only if byte-for-byte equal). A plain unique index
 *   treats NULLs as distinct unless it says NULLS NOT DISTINCT.
 * - MySQL: utf8mb4_0900_bin compares code points exactly (case- and accent-sensitive, NO PAD), and a
 *   unique index allows any number of NULLs. The column collation decides index comparisons and
 *   `dedupeKey = ?` lookups (a column's collation outranks a parameter's).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const PG_MIGRATIONS = path.join(root, "prisma/migrations");
const MYSQL_MIGRATIONS = path.join(root, "prisma/mysql/migrations");
const JOBS = "20261207090000_jobs";

/** Migration SQL without `--` comment lines. */
function sqlOf(dir: string, name: string) {
  return readFileSync(path.join(dir, name, "migration.sql"), "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");
}

const history = (dir: string) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

/** The model block of `name` in a Prisma schema, without comments. */
function modelBlock(schemaFile: string, name: string) {
  const text = readFileSync(path.join(root, schemaFile), "utf8").replace(/\r\n/g, "\n");
  const block = text.match(new RegExp(`\\nmodel ${name} \\{\\n([\\s\\S]*?)\\n\\}`))?.[1];
  if (!block) throw new Error(`model ${name} not found in ${schemaFile}`);
  return block
    .split("\n")
    .map((l) => l.replace(/\s*\/\/.*$/, "").trim().replace(/\s+/g, " "))
    .filter(Boolean);
}

describe("Job.dedupeKey: case-sensitive uniqueness, NULLs allowed", () => {
  it("both schemas declare an optional, unique key (the same Prisma field)", () => {
    expect(modelBlock("prisma/schema.prisma", "Job")).toContain("dedupeKey String? @unique");
    expect(modelBlock("prisma/mysql/schema.prisma", "Job")).toContain("dedupeKey String? @unique @db.VarChar(191)");
  });

  it("PostgreSQL: a nullable TEXT column with the default (deterministic) collation and a plain unique index", () => {
    const sql = sqlOf(PG_MIGRATIONS, JOBS);
    expect(sql).toMatch(/\n {4}"dedupeKey" TEXT,\n/); // nullable, no COLLATE
    const indexes = [...sql.matchAll(/CREATE (UNIQUE )?INDEX "[^"]+" ON "jobs"\(([^)]*)\)([^;]*);/g)];
    const unique = indexes.filter((m) => m[1]);
    expect(unique.map((m) => m[2])).toEqual(['"dedupeKey"']);
    expect(unique[0][3].trim()).toBe(""); // no NULLS NOT DISTINCT, no WHERE clause
    expect(sql).not.toMatch(/COLLATE|lower\(|NULLS NOT DISTINCT/i);
  });

  it("PostgreSQL: no later migration changes the column or its index", () => {
    for (const dir of history(PG_MIGRATIONS).filter((d) => d > JOBS)) {
      expect(sqlOf(PG_MIGRATIONS, dir), dir).not.toMatch(/"jobs"/);
    }
  });

  it("MySQL: the column alone is binary-collated (utf8mb4_0900_bin), nullable, with a full-length unique index", () => {
    const sql = sqlOf(MYSQL_MIGRATIONS, JOBS);
    expect(sql).toMatch(/\n {4}`dedupeKey` VARCHAR\(191\) COLLATE utf8mb4_0900_bin NULL,\n/);
    expect(sql).toMatch(/\n {4}UNIQUE INDEX `jobs_dedupeKey_key`\(`dedupeKey`\),\n/); // no prefix length
    // Every other column keeps the table's case-insensitive default.
    expect([...sql.matchAll(/COLLATE (\w+)/g)].map((m) => m[1]).sort()).toEqual(["utf8mb4_0900_as_ci", "utf8mb4_0900_bin"]);
    expect(sql).toMatch(/\) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;?\s*$/);
  });

  it("MySQL: no later migration changes the column or its index", () => {
    for (const dir of history(MYSQL_MIGRATIONS).filter((d) => d > JOBS)) {
      expect(sqlOf(MYSQL_MIGRATIONS, dir), dir).not.toMatch(/`jobs`/);
    }
  });

  it("communication_logs.dedupeKey is unchanged: no column collation on either database", () => {
    const pg = history(PG_MIGRATIONS).map((d) => sqlOf(PG_MIGRATIONS, d)).join("\n");
    expect(pg).toMatch(/ALTER TABLE "communication_logs" ADD COLUMN "dedupeKey" TEXT;/);
    const my = history(MYSQL_MIGRATIONS).map((d) => sqlOf(MYSQL_MIGRATIONS, d)).join("\n");
    expect(my).toMatch(/\n {4}`dedupeKey` VARCHAR\(191\) NULL,\n {4}`createdAt` DATETIME\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP\(3\),\n\n {4}UNIQUE INDEX `communication_logs_dedupeKey_key`/);
  });
});
