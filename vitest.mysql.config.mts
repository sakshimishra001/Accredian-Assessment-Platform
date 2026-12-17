import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

/*
 * Tests against the MySQL Prisma client — a separate config, so vitest.config.mts (PostgreSQL:
 * `npm test`, test:unit, test:integration) is unchanged. `@/generated/prisma/*` resolves to
 * src/generated/prisma-mysql (generate it first: npm run db:generate:mysql).
 *
 * - unit-mysql (npm run test:unit:mysql): the unit tests; they mock the database, nothing connects.
 * - integration-mysql (npm run test:integration:mysql): the integration tests on the DISPOSABLE MySQL
 *   8.4 test database named by MYSQL_TEST_DATABASE_URL — local host, database assessment_test, MySQL
 *   8.4, checked by tests/integration/test-database-guard.ts before migrations and before every reset.
 *   The PostgreSQL-only tests/integration/job-store.test.ts is replaced here by its MySQL counterpart.
 * - integration-mysql-worker: the background-worker test, which refuses to run beside other tests'
 *   data, so it runs in its own invocation first (each run's global setup empties the database).
 */
const src = (p: string) => fileURLToPath(new URL(`./src/${p}`, import.meta.url));

// Order matters: the MySQL client and driver mappings (config/database-target.cjs) must come before
// the general "@" alias.
const alias = [
  { find: /^@\/generated\/prisma\/(.*)$/, replacement: `${src("generated/prisma-mysql")}/$1` },
  { find: /^@\/server\/db-driver$/, replacement: src("server/db-driver.mysql.ts") },
  { find: /^@\/(.*)$/, replacement: `${src("")}$1` },
  // `server-only` throws outside the React Server bundle; it is a no-op under test.
  { find: /^server-only$/, replacement: fileURLToPath(new URL("./tests/support/empty-module.ts", import.meta.url)) },
];

/** Shared by the MySQL integration projects (same setup files as the PostgreSQL integration project). */
const integration = {
  environment: "node" as const,
  globalSetup: ["tests/integration/global-setup.ts"],
  setupFiles: ["tests/integration/env-setup.ts"],
  env: { DB_PROVIDER: "mysql" },
  // Tests share one database; run files sequentially.
  fileParallelism: false,
  hookTimeout: 60_000,
};

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit-mysql",
          environment: "node",
          include: ["tests/unit/**/*.test.ts"],
          // DB_PROVIDER selects the MySQL SQL dialect and filter behaviour (db-provider.ts);
          // PRISMA_CLIENT_UNDER_TEST lets tests/unit/prisma-client-target.test.ts check the loaded client.
          env: { DB_PROVIDER: "mysql", PRISMA_CLIENT_UNDER_TEST: "mysql" },
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration-mysql",
          include: ["tests/integration/**/*.test.ts", "tests/integration-mysql/job-store.test.ts"],
          // PostgreSQL SQL and the pg driver; tests/integration-mysql/job-store.test.ts covers the MySQL store.
          exclude: [...configDefaults.exclude, "tests/integration/job-store.test.ts"],
          ...integration,
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration-mysql-worker",
          include: ["tests/integration-mysql/job-worker.test.ts"],
          ...integration,
          testTimeout: 30_000,
        },
      },
    ],
  },
});
