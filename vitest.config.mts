import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/*
 * The test suites — MySQL 8.4, the application's database (the Prisma client in src/generated/prisma:
 * npm run db:generate).
 *
 * - unit (npm run test:unit): mock the database; nothing connects.
 * - integration (npm run test:integration): the DISPOSABLE MySQL 8.4 test database named by
 *   MYSQL_TEST_DATABASE_URL — local host, database assessment_test, MySQL 8.4, checked by
 *   tests/integration/test-database-guard.ts before migrations and before every reset.
 * - integration-worker: the background-worker test, which refuses to run beside other tests' data, so
 *   test:integration runs it in its own invocation first (each run's global setup empties the database).
 *
 */
const alias = {
  "@": fileURLToPath(new URL("./src", import.meta.url)),
  // `server-only` throws outside the React Server bundle; it is a no-op under test.
  "server-only": fileURLToPath(new URL("./tests/support/empty-module.ts", import.meta.url)),
};

/** Shared by the integration projects. */
const integration = {
  environment: "node" as const,
  globalSetup: ["tests/integration/global-setup.ts"],
  setupFiles: ["tests/integration/env-setup.ts"],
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
          name: "unit",
          environment: "node",
          include: ["tests/unit/**/*.test.ts"],
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts", "tests/integration-mysql/job-store.test.ts"],
          ...integration,
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration-worker",
          include: ["tests/integration-mysql/job-worker.test.ts"],
          ...integration,
          testTimeout: 30_000,
        },
      },
    ],
  },
});
