import { testDatabaseUrl } from "../support/test-database-env";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/*
 * Case-insensitive search on MySQL: the utf8mb4_0900_as_ci collation compares strings case-insensitively,
 * so filters are plain ({ contains }, { equals }, { startsWith }). Prisma's MySQL client rejects
 * `mode: "insensitive"`, so it must never appear.
 */

vi.mock("@/server/db", () => ({ db: {} }));
vi.stubEnv("DATABASE_URL", testDatabaseUrl()); // a MySQL URL; nothing connects (tests/support/test-database-env.ts)

const { buildQuestionWhere } = await import("@/server/services/questions");

describe("question search: plain filters, no mode", () => {
  it("text/topic search and exact topic match", () => {
    expect(buildQuestionWhere({ q: "  Heart ", topic: " Cardio " })).toEqual({
      isArchived: false,
      topic: { equals: "Cardio" },
      OR: [{ text: { contains: "Heart" } }, { topic: { contains: "Heart" } }],
    });
    expect(JSON.stringify(buildQuestionWhere({ q: "Heart", topic: "Cardio" }))).not.toContain("mode");
  });

  it("no search: no filters added", () => {
    expect(buildQuestionWhere({})).toEqual({ isArchived: false });
  });
});

describe("case-insensitive filter inventory", () => {
  const root = path.resolve(__dirname, "../..");
  const sources = (dir: string): string[] =>
    readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) => {
      const rel = path.posix.join(dir, d.name);
      if (d.isDirectory()) return rel === "src/generated" ? [] : sources(rel);
      return /\.(ts|tsx)$/.test(d.name) ? [rel] : [];
    });
  const files = [...sources("src"), ...sources("scripts")];

  it('has no mode: "insensitive" and no insensitive() wrapper anywhere', () => {
    const offenders = files.filter((f) => /mode:\s*["'`]insensitive["'`]|\binsensitive\(\{/.test(readFileSync(path.join(root, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
