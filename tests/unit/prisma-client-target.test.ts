/**
 * Each provider path uses its own generated client, SQL dialect and filter behaviour (Tasks 2.6–2.7).
 * `npm run test:unit` runs with the PostgreSQL client and DB_PROVIDER unset; `npm run
 * test:unit:mysql` (vitest.mysql.config.mts) maps `@/generated/prisma/*` to the MySQL client and sets
 * DB_PROVIDER=mysql and PRISMA_CLIENT_UNDER_TEST=mysql. Generated code only — no database involved.
 */
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

vi.mock("@/server/db", () => ({ db: {} }));

const target = process.env.PRISMA_CLIENT_UNDER_TEST === "mysql" ? "mysql" : "postgresql";
const { databaseProvider } = await import("@/server/db-provider");
const { sqlDialect, mysqlDialect, postgresqlDialect } = await import("@/server/sql-dialect");
const { insensitive } = await import("@/server/db-filters");

/**
 * Test-only marker of which generated client is loaded: MySQL clients export
 * `<Model>OrderByRelevanceFieldEnum` (built-in full-text relevance ordering); PostgreSQL's would only
 * with the fullTextSearchPostgres preview feature, which isn't enabled. The application never uses this
 * to decide anything — the provider is configuration (DB_PROVIDER).
 */
const loadedClient = "UserOrderByRelevanceFieldEnum" in Prisma ? "mysql" : "postgresql";

describe(`provider path: ${target}`, () => {
  it("loads the generated client for that database", () => {
    expect(loadedClient).toBe(target);
  });

  it("the configured provider matches it (DB_PROVIDER)", () => {
    expect(databaseProvider).toBe(target);
  });

  it("uses that database's SQL dialect", () => {
    expect(sqlDialect).toBe(target === "mysql" ? mysqlDialect : postgresqlDialect);
  });

  it(target === "mysql" ? "sends string filters without mode" : "sends string filters with mode: insensitive", () => {
    expect(insensitive({ contains: "x" })).toEqual(target === "mysql" ? { contains: "x" } : { contains: "x", mode: "insensitive" });
  });

  it("QueryMode is exported by both clients, so it can't (and doesn't) identify the provider", () => {
    expect("QueryMode" in Prisma).toBe(true);
  });
});
