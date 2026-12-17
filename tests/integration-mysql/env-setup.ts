/**
 * Points the app's database client at the disposable MySQL test server — and nothing else. Runs before
 * any app module is imported. Refuses unless MYSQL_TEST_DATABASE_URL is a mysql:// URL on this machine,
 * port 3307, database "jobs_validation" (Task 3.3F validation instance). Never prints the URL.
 */
const ALLOWED = { hosts: ["127.0.0.1", "localhost"], port: "3307", database: "jobs_validation" };

const raw = process.env.MYSQL_TEST_DATABASE_URL;
if (!raw) throw new Error("MYSQL_TEST_DATABASE_URL is not set: the MySQL integration tests need the disposable MySQL 8.4 server.");
const url = new URL(raw);
const database = url.pathname.replace(/^\//, "");
if (url.protocol !== "mysql:" || !ALLOWED.hosts.includes(url.hostname) || url.port !== ALLOWED.port || database !== ALLOWED.database) {
  throw new Error(`Refusing to run MySQL integration tests against ${url.protocol}//${url.hostname}:${url.port}/${database}: only the disposable ${ALLOWED.database} database on local port ${ALLOWED.port} is allowed.`);
}
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run integration tests with NODE_ENV=production.");

process.env.DB_PROVIDER = "mysql";
process.env.DATABASE_URL = raw;
