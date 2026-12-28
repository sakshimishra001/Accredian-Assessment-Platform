import { execSync } from "node:child_process";
import { getTestDatabaseUrl } from "./test-database";

/**
 * Bring the test database schema up to date once before the integration run.
 *
 * The URL is checked first (test-database-guard.ts), then the server itself (DATABASE() =
 * assessment_test, MySQL 8.4); then the migrations are applied with prisma.config.ts — which reads
 * MYSQL_DIRECT_URL, so that (and DATABASE_URL) is the test database — and every table but the
 * migration history is emptied, so the run starts from a known state (tests that refuse to run beside
 * other data, such as the worker test, rely on it).
 */
export default async function setup(): Promise<void> {
  try {
    // The URL guard throws synchronously, before anything runs.
    const url = getTestDatabaseUrl();
    await setupMysql(url);
  } catch (error) {
    // Vitest 5 can crash while source-mapping a global-setup error ("code.charCodeAt is not a
    // function"), which hides it; print it plainly first.
    console.error("Integration global setup failed:", error instanceof Error ? (error.stack ?? error.message) : error);
    throw error;
  }
}

async function setupMysql(url: string): Promise<void> {
  const { emptyMysqlTestDatabase, verifyMysqlTestServer } = await import("./mysql-reset");
  // The server itself must say assessment_test on MySQL 8.4 before migrations touch it.
  await verifyMysqlTestServer(url);
  execSync("npx prisma migrate deploy", {
    stdio: "inherit",
    env: { ...process.env, MYSQL_DIRECT_URL: url, DATABASE_URL: url },
  });
  await emptyMysqlTestDatabase(url, "all");
}
