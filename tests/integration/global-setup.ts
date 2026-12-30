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
export default function setup(): Promise<void> {
  // The URL guard throws synchronously, before anything runs (printed first, for the reason below).
  let url: string;
  try {
    url = getTestDatabaseUrl();
  } catch (error) {
    console.error(`Integration global setup refused: ${String((error as { message?: unknown })?.message ?? error)}`);
    throw error;
  }
  // Vitest 5's module runner rewrites stack traces in global setup and crashes on any error created
  // there ("code.charCodeAt is not a function"), hiding the real one. Use Node's own stack formatting
  // while the setup runs, then put the runner's back.
  const prepare = Error.prepareStackTrace;
  (Error as { prepareStackTrace?: unknown }).prepareStackTrace = undefined;
  return setupMysql(url)
    .catch((error: unknown) => {
      const e = error as { name?: unknown; code?: unknown; message?: unknown };
      console.error(`Integration global setup failed: ${String(e?.name)} ${String(e?.code ?? "")} ${String(e?.message ?? error)}`);
      throw error;
    })
    .finally(() => {
      Error.prepareStackTrace = prepare;
    });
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
