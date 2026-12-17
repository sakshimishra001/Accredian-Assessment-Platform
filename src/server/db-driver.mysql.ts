import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { mysqlConnectionFromUrl, mysqlPoolConfig, mysqlTlsSetting } from "./db-mysql-config";
import type { DatabaseProvider } from "./db-provider";
import { env } from "./env";

/*
 * MySQL 8.4 driver adapter. Selected for `@/server/db-driver` by MySQL builds (DB_PROVIDER=mysql at
 * build time, config/database-target.cjs); never import this file directly.
 */

/** The database this build's Prisma client and adapter were compiled for. */
export const builtFor: DatabaseProvider = "mysql";

export function createDriverAdapter() {
  const { DATABASE_URL, DB_POOL_MAX, MYSQL_TLS, MYSQL_TLS_CA } = env();
  // READ COMMITTED + UTC sessions, matched-row counts, pool sizing and TLS: see db-mysql-config.ts.
  return new PrismaMariaDb(mysqlPoolConfig(mysqlConnectionFromUrl(DATABASE_URL), { poolMax: DB_POOL_MAX, tls: mysqlTlsSetting(MYSQL_TLS, MYSQL_TLS_CA) }));
}
