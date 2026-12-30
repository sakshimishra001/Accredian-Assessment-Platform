/**
 * The integration-test database guard: pure checks, no environment loading and no database access,
 * so they can be tested directly with synthetic URLs (tests/unit/integration-test-database-guard.test.ts).
 *
 * Integration tests empty tables and apply migrations, so they may only ever reach one database: the
 * local MySQL 8.4 database `assessment_test` (MYSQL_TEST_DATABASE_URL). Anything else is refused before
 * Prisma migrations run (global-setup.ts) and before any test query (env-setup.ts; mysql-reset.ts
 * checks the connected server again before every reset).
 */

export class TestDatabaseGuardError extends Error {
  constructor(message: string) {
    super(`Refusing to run integration tests: ${message}`);
    this.name = "TestDatabaseGuardError";
  }
}

/** host:port/database of a URL for error messages — never credentials or query values. */
function describeTarget(url: URL): string {
  return `${url.hostname || "(no host)"}:${url.port || "(no port)"}/${decodeURIComponent(url.pathname.replace(/^\//, "")) || "(no database)"}`;
}

/**
 * The only MySQL database integration tests may reach: `assessment_test` on this machine, on a MySQL
 * 8.4 server. The port is any explicit port (the disposable test server's — 3310 by convention — not a
 * default that could silently be another server's); the database name and the server-side checks below
 * are what make the target unambiguous.
 */
export const MYSQL_TEST_DATABASE = {
  variable: "MYSQL_TEST_DATABASE_URL",
  protocols: ["mysql:"],
  hosts: ["localhost", "127.0.0.1"],
  database: "assessment_test",
  /** VERSION() must start with this. */
  serverVersionPrefix: "8.4.",
} as const;

/**
 * Check a MYSQL_TEST_DATABASE_URL and return it unchanged, or throw TestDatabaseGuardError.
 *
 * - `nodeEnv` "production" is always refused.
 * - The URL must be mysql://, host localhost or 127.0.0.1, an explicit port, a user name, database
 *   exactly `assessment_test`, no query parameters (the app refuses them for MySQL anyway) and no fragment.
 * - It must not name the same database as the application's DATABASE_URL (`appDatabaseUrl`, if set).
 * Error messages name host:port/database only — never the user or password.
 */
export function checkMysqlTestDatabaseUrl(testUrl: string | undefined, options: { appDatabaseUrl?: string; nodeEnv?: string } = {}): string {
  const name = MYSQL_TEST_DATABASE.variable;
  if (options.nodeEnv === "production") throw new TestDatabaseGuardError("NODE_ENV=production.");
  if (!testUrl) throw new TestDatabaseGuardError(`${name} is not set (the disposable MySQL 8.4 test database, mysql://user:password@127.0.0.1:<port>/${MYSQL_TEST_DATABASE.database}).`);

  let url: URL;
  try {
    url = new URL(testUrl);
  } catch {
    throw new TestDatabaseGuardError(`${name} is not a valid URL.`);
  }
  const target = describeTarget(url);
  if (!(MYSQL_TEST_DATABASE.protocols as readonly string[]).includes(url.protocol)) {
    throw new TestDatabaseGuardError(`${name} must be a mysql:// URL (got ${url.protocol}//${target}).`);
  }
  if (!(MYSQL_TEST_DATABASE.hosts as readonly string[]).includes(url.hostname)) {
    throw new TestDatabaseGuardError(`host must be localhost or 127.0.0.1 (got ${target}).`);
  }
  if (!url.port) throw new TestDatabaseGuardError(`the port must be written explicitly (got ${target}).`);
  if (decodeURIComponent(url.pathname) !== `/${MYSQL_TEST_DATABASE.database}`) {
    throw new TestDatabaseGuardError(`the database must be ${MYSQL_TEST_DATABASE.database} (got ${target}).`);
  }
  if (!url.username) throw new TestDatabaseGuardError(`${name} must include a user name.`);
  const params = [...new Set(url.searchParams.keys())];
  if (params.length > 0) throw new TestDatabaseGuardError(`${name} must not carry query parameters (got ${params.join(", ")}).`);
  if (url.hash) throw new TestDatabaseGuardError(`${name} must not contain a fragment (#…).`);

  if (options.appDatabaseUrl) {
    let app: URL | null = null;
    try {
      app = new URL(options.appDatabaseUrl);
    } catch {
      // An unparsable DATABASE_URL can't be the test database.
    }
    if (app && decodeURIComponent(app.pathname) === decodeURIComponent(url.pathname)) {
      throw new TestDatabaseGuardError(`${name} points at the same database as DATABASE_URL.`);
    }
  }
  return testUrl;
}

/**
 * What a MySQL connection actually reached (SELECT DATABASE(), VERSION()) must be assessment_test on
 * MySQL 8.4: the last check before anything destructive (mysql-reset.ts).
 */
export function checkConnectedMysqlTestDatabase(server: { database: string | null; version: string }, nodeEnv?: string): void {
  if (nodeEnv === "production") throw new TestDatabaseGuardError("NODE_ENV=production.");
  if (server.database !== MYSQL_TEST_DATABASE.database) {
    throw new TestDatabaseGuardError(`connected to database "${server.database ?? "(none)"}", not ${MYSQL_TEST_DATABASE.database}.`);
  }
  if (!server.version.startsWith(MYSQL_TEST_DATABASE.serverVersionPrefix)) {
    throw new TestDatabaseGuardError(`the server is MySQL ${server.version}, not ${MYSQL_TEST_DATABASE.serverVersionPrefix}x.`);
  }
}
