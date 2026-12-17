import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { mysqlConnectionFromUrl, mysqlPoolConfig, mysqlTlsSetting } from "./db-mysql-config";
import { env } from "./env";

/* MySQL 8.4 driver adapter for the application's Prisma client (src/server/db.ts). */

export function createDriverAdapter() {
  const { DATABASE_URL, DB_POOL_MAX, MYSQL_TLS, MYSQL_TLS_CA } = env();
  // READ COMMITTED + UTC sessions, matched-row counts, pool sizing and TLS: see db-mysql-config.ts.
  return new PrismaMariaDb(mysqlPoolConfig(mysqlConnectionFromUrl(DATABASE_URL), { poolMax: DB_POOL_MAX, tls: mysqlTlsSetting(MYSQL_TLS, MYSQL_TLS_CA) }));
}
