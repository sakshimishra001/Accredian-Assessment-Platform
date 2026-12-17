import { testDatabaseUrl } from "../support/test-database-env";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db", () => ({ db: {} }));
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // the provider under test (tests/support/test-database-env.ts)

const { insensitive, supportsInsensitiveMode, withInsensitiveMode } = await import("@/server/db-filters");
const { buildQuestionWhere } = await import("@/server/services/questions");

/** test:unit runs with DB_PROVIDER unset (PostgreSQL); test:unit:mysql sets DB_PROVIDER=mysql. */
const mysql = process.env.DB_PROVIDER === "mysql";
/** The filter as the configured database must receive it. */
const expected = <T extends object>(filter: T) => (mysql ? filter : { ...filter, mode: "insensitive" });

describe("insensitive()", () => {
  it(`follows DB_PROVIDER (${mysql ? "mysql" : "postgresql"}), not the generated client's exports`, () => {
    expect(supportsInsensitiveMode).toBe(!mysql);
  });

  it.runIf(!mysql)("PostgreSQL: adds mode: insensitive, exactly as the filters were written before", () => {
    expect(insensitive({ contains: "Heart" })).toEqual({ contains: "Heart", mode: "insensitive" });
    expect(insensitive({ equals: "Cardio" })).toEqual({ equals: "Cardio", mode: "insensitive" });
    expect(insensitive({ startsWith: "Welcome" })).toEqual({ startsWith: "Welcome", mode: "insensitive" });
  });

  it.runIf(mysql)("MySQL: string filters never get a mode (Prisma's MySQL client rejects it; the collation is case-insensitive)", () => {
    for (const f of [{ contains: "Heart" }, { equals: "Cardio" }, { startsWith: "Welcome" }]) {
      expect(insensitive(f)).toBe(f);
      expect(insensitive(f)).not.toHaveProperty("mode");
    }
  });

  it("withInsensitiveMode(filter, false) leaves the filter unchanged", () => {
    const filter = { contains: "Heart" };
    expect(withInsensitiveMode(filter, false)).toBe(filter);
    expect(withInsensitiveMode(filter, false)).not.toHaveProperty("mode");
  });

  it("never mutates the filter it is given", () => {
    const filter = { contains: "Heart" };
    withInsensitiveMode(filter, true);
    expect(filter).toEqual({ contains: "Heart" });
  });
});

describe("question search: the same filter as before on PostgreSQL, no mode on MySQL", () => {
  it("text/topic search and exact topic match", () => {
    expect(buildQuestionWhere({ q: "  Heart ", topic: " Cardio " })).toEqual({
      isArchived: false,
      topic: expected({ equals: "Cardio" }),
      OR: [{ text: expected({ contains: "Heart" }) }, { topic: expected({ contains: "Heart" }) }],
    });
    if (mysql) expect(JSON.stringify(buildQuestionWhere({ q: "Heart", topic: "Cardio" }))).not.toContain("mode");
  });

  it("no search: no filters added", () => {
    expect(buildQuestionWhere({})).toEqual({ isArchived: false });
  });
});

/**
 * Inventory: every case-insensitive filter goes through insensitive(). A raw `mode: "insensitive"`
 * would compile against PostgreSQL's client but not MySQL's, so it may only appear in the helper.
 */
describe("case-insensitive filter inventory", () => {
  const root = path.resolve(__dirname, "../..");
  const sources = (dir: string): string[] =>
    readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) => {
      const rel = path.posix.join(dir, d.name);
      if (d.isDirectory()) return rel === "src/generated" ? [] : sources(rel);
      return /\.(ts|tsx)$/.test(d.name) ? [rel] : [];
    });
  const files = [...sources("src"), ...sources("scripts")];

  it('has no raw mode: "insensitive" outside src/server/db-filters.ts', () => {
    const offenders = files.filter((f) => f !== "src/server/db-filters.ts" && /mode:\s*["'`]insensitive["'`]/.test(readFileSync(path.join(root, f), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("converted all 15 filters (12 lines, 7 files) found in Task 2.3", () => {
    const counts = Object.fromEntries(
      files
        .filter((f) => f !== "src/server/db-filters.ts") // the helper's own documentation shows a usage
        .map((f) => [f, (readFileSync(path.join(root, f), "utf8").match(/\binsensitive\(\{/g) ?? []).length] as const)
        .filter(([, n]) => n > 0),
    );
    expect(counts).toEqual({
      "src/server/services/assessments.ts": 4,
      "src/server/services/batches.ts": 2,
      "src/server/services/communication.ts": 2,
      "src/server/services/courses.ts": 1,
      "src/server/services/learners.ts": 2,
      "src/server/services/question-papers.ts": 1,
      "src/server/services/questions.ts": 3,
    });
  });
});
