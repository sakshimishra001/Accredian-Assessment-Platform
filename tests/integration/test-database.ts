import "dotenv/config";
import { checkMysqlTestDatabaseUrl, checkTestDatabaseUrl } from "./test-database-guard";

/** Which database this integration run uses: MySQL when the run sets DB_PROVIDER=mysql (vitest.mysql.config.mts). */
export type IntegrationDatabase = "postgresql" | "mysql";

export function integrationDatabase(env: Record<string, string | undefined> = process.env): IntegrationDatabase {
  return env.DB_PROVIDER?.trim() === "mysql" ? "mysql" : "postgresql";
}

/**
 * Returns the test database URL after the shared guard (test-database-guard.ts) has checked that it is
 * the local assessment_test database — never the development, a hosted or a production database —
 * because integration tests apply migrations and empty every table.
 *
 * - PostgreSQL (vitest.config.mts): TEST_DATABASE_URL, unchanged.
 * - MySQL (vitest.mysql.config.mts): MYSQL_TEST_DATABASE_URL, the disposable MySQL 8.4 test database.
 */
export function getTestDatabaseUrl(database: IntegrationDatabase = integrationDatabase()): string {
  const options = { appDatabaseUrl: process.env.DATABASE_URL, nodeEnv: process.env.NODE_ENV };
  if (database === "mysql") return checkMysqlTestDatabaseUrl(process.env.MYSQL_TEST_DATABASE_URL, options);
  return checkTestDatabaseUrl(process.env.TEST_DATABASE_URL, options);
}
