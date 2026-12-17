import { PrismaPg } from "@prisma/adapter-pg";
import type { DatabaseProvider } from "./db-provider";
import { env } from "./env";

/*
 * PostgreSQL driver adapter — the default build target. Imported only as `@/server/db-driver`: a
 * MySQL build (DB_PROVIDER=mysql at build time, config/database-target.cjs) resolves that specifier to
 * db-driver.mysql.ts instead, so a MySQL build never loads `pg` or `@prisma/adapter-pg`.
 */

/** The database this build's Prisma client and adapter were compiled for. */
export const builtFor: DatabaseProvider = "postgresql";

export function createDriverAdapter() {
  return new PrismaPg({ connectionString: env().DATABASE_URL });
}
