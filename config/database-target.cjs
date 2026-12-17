/*
 * Which database the application is BUILT for, and the module aliases that select it.
 *
 * The app can run on PostgreSQL or MySQL, but each build contains exactly one of them: the Prisma
 * client generated for that database (src/generated/prisma or src/generated/prisma-mysql) and its
 * driver adapter (src/server/db-driver.ts or db-driver.mysql.ts). DB_PROVIDER chooses, at build time
 * as at run time; unset means PostgreSQL. A server whose DB_PROVIDER differs from its build refuses to
 * start (src/server/db.ts).
 *
 * Single source of truth for every tool that resolves `@/` imports:
 *   - next.config.ts           (next build / next dev: Turbopack and webpack aliases, tsconfig)
 *   - scripts/build-scripts.mjs (compiled worker/admin scripts, through the tsconfig below)
 *   - scripts/run-ts.mjs       (tsx development scripts, through the tsconfig below)
 *   - vitest.mysql.config.mts, tests/integration-mysql/vitest.config.mts
 * tsconfig.mysql.json is the TypeScript form of the same mapping; tests/unit/database-target.test.ts
 * checks that the two agree.
 *
 * CommonJS so next.config.ts, the Vitest configs and plain Node scripts can all load it.
 */
"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS on purpose (see above)
const path = require("node:path");

const DATABASE_TARGETS = ["postgresql", "mysql"];

/** Modules of a generated Prisma client that application code may import as `@/generated/prisma/<name>`. */
const GENERATED_CLIENT_MODULES = ["browser", "client", "commonInputTypes", "enums", "models"];

/** The build target named by DB_PROVIDER: unset or empty → "postgresql"; anything else must be a target. */
function databaseTarget(env = process.env) {
  const value = (env.DB_PROVIDER ?? "").trim();
  if (value === "") return "postgresql";
  if (DATABASE_TARGETS.includes(value)) return value;
  throw new Error(`DB_PROVIDER must be one of ${DATABASE_TARGETS.join(", ")} (got "${value}").`);
}

/**
 * Specifier → file (relative to the project root, POSIX separators) for one target. PostgreSQL needs no
 * aliases: `@/*` → `src/*` already reaches src/generated/prisma and src/server/db-driver.ts.
 */
function databaseTargetAliases(target) {
  if (!DATABASE_TARGETS.includes(target)) throw new Error(`Unknown database target "${target}".`);
  if (target === "postgresql") return {};
  const aliases = {};
  for (const name of GENERATED_CLIENT_MODULES) aliases[`@/generated/prisma/${name}`] = `src/generated/prisma-mysql/${name}.ts`;
  aliases["@/server/db-driver"] = "src/server/db-driver.mysql.ts";
  return aliases;
}

/** The tsconfig whose `paths` express the same mapping (tsc, tsx and esbuild; next build uses databaseTargetBuildTsconfig). */
function databaseTargetTsconfig(target) {
  return target === "mysql" ? "tsconfig.mysql.json" : "tsconfig.json";
}

/**
 * The tsconfig `next build` type-checks with. For MySQL it leaves out tests/integration, the
 * PostgreSQL-only suite (Task 2.8); `npm run typecheck:mysql` still checks everything.
 */
function databaseTargetBuildTsconfig(target) {
  return target === "mysql" ? "tsconfig.mysql.build.json" : "tsconfig.json";
}

/** Aliases as absolute paths, for bundlers that want them. */
function absoluteDatabaseTargetAliases(target, root) {
  const out = {};
  for (const [specifier, file] of Object.entries(databaseTargetAliases(target))) out[specifier] = path.join(root, file);
  return out;
}

module.exports = {
  DATABASE_TARGETS,
  GENERATED_CLIENT_MODULES,
  databaseTarget,
  databaseTargetAliases,
  databaseTargetTsconfig,
  databaseTargetBuildTsconfig,
  absoluteDatabaseTargetAliases,
};
