/**
 * Database settings for unit tests that run env() but mock the database: a valid DATABASE_URL for the
 * provider under test, which nothing ever connects to.
 *
 * The provider is the one the test run selected: `vitest.config.mts` leaves DB_PROVIDER unset
 * (PostgreSQL), `vitest.mysql.config.mts` sets DB_PROVIDER=mysql. env() correctly refuses a URL for
 * the other database, so a hard-coded postgresql:// URL fails under the MySQL client.
 *
 * DB_PROVIDER is returned too, so the pair also works as an explicit `parseEnv(source)` input, which
 * doesn't read process.env. Tests that check invalid configuration keep their own values.
 */
export type TestDatabaseProvider = "postgresql" | "mysql";

/** The provider this test run uses. Read when called, so a test that stubs DB_PROVIDER first sees it. */
export function testDatabaseProvider(): TestDatabaseProvider {
  return process.env.DB_PROVIDER?.trim() === "mysql" ? "mysql" : "postgresql";
}

/** A well-formed URL for the provider under test (local host, a database name containing "test"). */
export function testDatabaseUrl(database = "unit_test"): string {
  return testDatabaseProvider() === "mysql" ? `mysql://unit:unit@localhost:3306/${database}` : `postgresql://unit:unit@localhost:5432/${database}`;
}

/** DB_PROVIDER and DATABASE_URL for the provider under test, to spread into stubbed or parsed settings. */
export function testDatabaseEnv(database = "unit_test"): { DB_PROVIDER: TestDatabaseProvider; DATABASE_URL: string } {
  return { DB_PROVIDER: testDatabaseProvider(), DATABASE_URL: testDatabaseUrl(database) };
}
