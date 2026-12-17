import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/*
 * MySQL 8.4 integration tests against a DISPOSABLE local MySQL server (Task 3.3F validation). Separate
 * from vitest.config.mts (PostgreSQL) and vitest.mysql.config.mts (mocked unit tests), so neither changes.
 *
 *   MYSQL_TEST_DATABASE_URL=mysql://user:password@127.0.0.1:3307/jobs_validation \
 *     npx vitest run --config tests/integration-mysql/vitest.config.mts
 *
 * env-setup.ts refuses any other target. Migrations are applied beforehand with
 * `prisma migrate deploy --config prisma/mysql/prisma.config.ts` (MYSQL_DIRECT_URL) — never from here.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const src = (p: string) => fileURLToPath(new URL(`../../src/${p}`, import.meta.url));

// Order matters: the MySQL client and driver mappings (config/database-target.cjs) must come before
// the general "@" alias.
const alias = [
  { find: /^@\/generated\/prisma\/(.*)$/, replacement: `${src("generated/prisma-mysql")}/$1` },
  { find: /^@\/server\/db-driver$/, replacement: src("server/db-driver.mysql.ts") },
  { find: /^@\/(.*)$/, replacement: `${src("")}$1` },
  { find: /^server-only$/, replacement: fileURLToPath(new URL("../support/empty-module.ts", import.meta.url)) },
];

export default defineConfig({
  root,
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "integration-mysql",
          root,
          environment: "node",
          include: ["tests/integration-mysql/**/*.test.ts"],
          setupFiles: ["tests/integration-mysql/env-setup.ts"],
          env: { DB_PROVIDER: "mysql", NODE_ENV: "test" },
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
