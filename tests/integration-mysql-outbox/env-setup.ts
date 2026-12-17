/**
 * Setup for the outbox lease tests ONLY (tests/integration-mysql-outbox/vitest.config.mts). Runs before
 * the test file, so before any application module or Prisma client is imported. Points the app's
 * database client at the throwaway outbox_it server — and nothing else. Never prints the URL.
 *
 * Refuses unless MYSQL_TEST_DATABASE_URL is exactly mysql://…@127.0.0.1:3309/outbox_it and
 * MYSQL_TEST_SERVER_UUID is set (the test compares it with the server's @@server_uuid). Separate from
 * tests/integration-mysql/env-setup.ts, which stays limited to jobs_validation.
 */
export {}; // a module, so these names don't clash with the jobs_validation setup's globals in tsc

const ALLOWED = { protocol: "mysql:", host: "127.0.0.1", port: "3309", database: "outbox_it" };

const raw = process.env.MYSQL_TEST_DATABASE_URL;
if (!raw) throw new Error("MYSQL_TEST_DATABASE_URL is not set: the outbox lease tests need the throwaway outbox_it MySQL server.");
const url = new URL(raw);
const database = url.pathname.replace(/^\//, "");
if (url.protocol !== ALLOWED.protocol || url.hostname !== ALLOWED.host || url.port !== ALLOWED.port || database !== ALLOWED.database) {
  throw new Error(`Refusing to run the outbox lease tests against ${url.protocol}//${url.hostname}:${url.port}/${database}: only ${ALLOWED.database} on ${ALLOWED.host}:${ALLOWED.port} is allowed.`);
}
if (!process.env.MYSQL_TEST_SERVER_UUID?.trim()) throw new Error("Refusing to run the outbox lease tests: MYSQL_TEST_SERVER_UUID is not set.");
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run integration tests with NODE_ENV=production.");

process.env.DB_PROVIDER = "mysql";
process.env.DATABASE_URL = raw;
process.env.MYSQL_TEST_TARGET = "outbox_it";
