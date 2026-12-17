import { MYSQL_TEST_DATABASE } from "./test-database-guard";
import { getTestDatabaseUrl, integrationDatabase } from "./test-database";

// Point the app's db client at the test database before any app module is imported. The MySQL run
// (vitest.mysql.config.mts sets DB_PROVIDER=mysql) gets MYSQL_TEST_DATABASE_URL, the PostgreSQL run
// TEST_DATABASE_URL — both checked by test-database-guard.ts.
process.env.DATABASE_URL = getTestDatabaseUrl();
// The database name the MySQL job tests (tests/integration-mysql/*.test.ts) expect to be connected to.
if (integrationDatabase() === "mysql") process.env.MYSQL_TEST_DATABASE_NAME = MYSQL_TEST_DATABASE.database;
// Files stay in memory and emails are captured, never sent.
process.env.STORAGE_DRIVER = "memory";
process.env.EMAIL_PROVIDER = "test";
// Uploads go through the deterministic test scanner (EICAR test signature = infected).
process.env.MALWARE_SCANNER = "test";
// Tests set X-Forwarded-For themselves to act as different clients.
process.env.TRUST_PROXY = "true";
// Option tokens: a fixed key for tests only (32 bytes, hex) — not a secret, never used outside tests.
process.env.EXAM_OPTION_TOKEN_SECRET = "7e57".repeat(16);
