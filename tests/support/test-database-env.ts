/**
 * Database settings for unit tests that run env() but mock the database: a valid MySQL DATABASE_URL,
 * which nothing ever connects to. env() refuses anything but a mysql:// URL, so tests use this rather
 * than a hard-coded URL. Tests that check invalid configuration keep their own values.
 */

/** A well-formed MySQL URL (local host, a database name containing "test"). */
export function testDatabaseUrl(database = "unit_test"): string {
  return `mysql://unit:unit@localhost:3306/${database}`;
}

/** DATABASE_URL, to spread into stubbed or parsed settings (`parseEnv(source)` doesn't read process.env). */
export function testDatabaseEnv(database = "unit_test"): { DATABASE_URL: string } {
  return { DATABASE_URL: testDatabaseUrl(database) };
}
