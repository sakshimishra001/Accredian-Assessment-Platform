import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/*
 * MySQL 8.4 integration tests against a DISPOSABLE local MySQL server (Task 3.3F validation). Separate
 * from vitest.config.mts (the main unit and integration suites) and its setup.
 *
 *   MYSQL_TEST_DATABASE_URL=mysql://user:password@127.0.0.1:3307/jobs_validation \
 *     npx vitest run --config tests/integration-mysql/vitest.config.mts
 *
 * env-setup.ts refuses any other target. Migrations are applied beforehand with
 * `npm run db:deploy` (prisma.config.ts, MYSQL_DIRECT_URL) — never from here.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const src = (p: string) => fileURLToPath(new URL(`../../src/${p}`, import.meta.url));

// The MySQL client and driver are the defaults: `@/*` → src/*.
const alias = [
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
          env: { NODE_ENV: "test" },
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
