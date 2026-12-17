import { execSync } from "node:child_process";
import type { TestProject } from "vitest/node";
import { getTestDatabaseUrl, integrationDatabase } from "./test-database";

/**
 * Bring the test database schema up to date once before the integration run.
 *
 * PostgreSQL (vitest.config.mts): the Prisma CLI may read DIRECT_URL (prisma.config.ts), so both
 * variables point at the test database here — the migration must never reach the development or a
 * hosted database.
 *
 * MySQL (vitest.mysql.config.mts, whose project sets DB_PROVIDER=mysql): the server is checked first
 * (DATABASE() = assessment_test, MySQL 8.4), then the MySQL migrations are applied with
 * prisma/mysql/prisma.config.ts — which reads MYSQL_DIRECT_URL, so that (and DATABASE_URL / DIRECT_URL)
 * is the test database — and every table but the migration history is emptied, so the run starts from
 * a known state (tests that refuse to run beside other data, such as the worker test, rely on it).
 */
export default function setup(project?: TestProject): void | Promise<void> {
  const database = integrationDatabase({ DB_PROVIDER: (project?.config.env?.DB_PROVIDER as string | undefined) ?? process.env.DB_PROVIDER });
  // The URL guard throws synchronously, before anything runs, for either database.
  const url = getTestDatabaseUrl(database);
  if (database === "mysql") return setupMysql(url);

  execSync("npx prisma migrate deploy", {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
  });
}

async function setupMysql(url: string): Promise<void> {
  const { emptyMysqlTestDatabase, verifyMysqlTestServer } = await import("./mysql-reset");
  // The server itself must say assessment_test on MySQL 8.4 before migrations touch it.
  await verifyMysqlTestServer(url);
  execSync("npx prisma migrate deploy --config prisma/mysql/prisma.config.ts", {
    stdio: "inherit",
    env: { ...process.env, MYSQL_DIRECT_URL: url, DATABASE_URL: url, DIRECT_URL: url },
  });
  await emptyMysqlTestDatabase(url, "all");
}
