import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/*
 * Outbox lease tests on the THROWAWAY outbox_it MySQL 8.4 server (127.0.0.1:3309) — only this folder's
 * test, with only this folder's setup (env-setup.ts). Separate from tests/integration-mysql (the
 * jobs_validation suite), which neither includes these files nor allows this database.
 *
 *   MYSQL_TEST_DATABASE_URL=mysql://outbox_it:…@127.0.0.1:3309/outbox_it MYSQL_TEST_SERVER_UUID=… \
 *     npx vitest run --config tests/integration-mysql-outbox/vitest.config.mts
 *
 * Migrations are applied beforehand (the migrate image, MYSQL_DIRECT_URL) — never from here.
 * The aliases are the same as tests/integration-mysql/vitest.config.mts (MySQL client and driver first).
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const src = (p: string) => fileURLToPath(new URL(`../../src/${p}`, import.meta.url));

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
          name: "integration-mysql-outbox",
          root,
          environment: "node",
          include: ["tests/integration-mysql-outbox/outbox-lease.test.ts"],
          setupFiles: ["tests/integration-mysql-outbox/env-setup.ts"],
          env: { DB_PROVIDER: "mysql", NODE_ENV: "test" },
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
