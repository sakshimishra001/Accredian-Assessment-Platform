import "dotenv/config";
import { checkMysqlTestDatabaseUrl } from "./test-database-guard";

/**
 * Returns MYSQL_TEST_DATABASE_URL after the guard (test-database-guard.ts) has checked that it is the
 * local MySQL 8.4 assessment_test database — never the development, a hosted or a production database —
 * because integration tests apply migrations and empty every table.
 */
export function getTestDatabaseUrl(): string {
  return checkMysqlTestDatabaseUrl(process.env.MYSQL_TEST_DATABASE_URL, { appDatabaseUrl: process.env.DATABASE_URL, nodeEnv: process.env.NODE_ENV });
}
