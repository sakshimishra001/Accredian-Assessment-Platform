/**
 * Job.dedupeKey is matched case-sensitively (Task 3.3B): identical keys conflict,
 * keys that differ only in case are distinct, and any number of jobs may have no key (NULL).
 *
 * This file checks, offline, the DDL that produces that behaviour. The behaviour itself needs a real
 * engine and is tested there:
 * tests/integration/job-dedupe.test.ts (npm run test:integration, MySQL 8.4) and
 * docs/implementation/mysql/JOBS_DEDUPE_CHECK.sql.
 *
 * Why the DDL is enough to predict it: utf8mb4_0900_bin compares code points exactly (case- and accent-sensitive, NO PAD), and a
 *   unique index allows any number of NULLs. The column collation decides index comparisons and
 *   `dedupeKey = ?` lookups (a column's collation outranks a parameter's).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const MYSQL_MIGRATIONS = path.join(root, "prisma/migrations");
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
  it("the schema declares an optional, unique key", () => {
    expect(modelBlock("prisma/schema.prisma", "Job")).toContain("dedupeKey String? @unique @db.VarChar(191)");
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

  it("communication_logs.dedupeKey is unchanged: no column collation", () => {
    const my = history(MYSQL_MIGRATIONS).map((d) => sqlOf(MYSQL_MIGRATIONS, d)).join("\n");
    expect(my).toMatch(/\n {4}`dedupeKey` VARCHAR\(191\) NULL,\n {4}`createdAt` DATETIME\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP\(3\),\n\n {4}UNIQUE INDEX `communication_logs_dedupeKey_key`/);
  });
});
