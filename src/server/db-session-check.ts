import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import type { SqlDriverAdapterFactory } from "@prisma/driver-adapter-utils";
import { DatabaseConfigError, MYSQL_SESSION_VARIABLES, mysqlConnectionFromUrl, mysqlPoolConfig, mysqlTlsSetting } from "./db-mysql-config";
import { parseEnv } from "./env";

/*
 * MySQL startup check: the session settings the app relies on are really in effect. It opens one
 * connection with the same settings as the app's pool (db-mysql-config.ts), reads the session values
 * and fails if they differ — e.g. a driver that ignored the settings or a proxy that resets them.
 * PostgreSQL has no such check (its behaviour is unchanged). Needs no Prisma client and doesn't import
 * `server-only`, so the instrumentation hook and the worker can both run it.
 */

/** What an app connection must report. */
export const EXPECTED_MYSQL_SESSION = {
  isolation: MYSQL_SESSION_VARIABLES.transaction_isolation,
  timeZone: MYSQL_SESSION_VARIABLES.time_zone,
} as const;

const SESSION_QUERY = "SELECT @@session.transaction_isolation AS isolation, @@session.time_zone AS time_zone";

/** What is wrong with the session values (empty when they are as required). */
export function mysqlSessionProblems(actual: { isolation: unknown; timeZone: unknown }): string[] {
  const problems: string[] = [];
  if (actual.isolation !== EXPECTED_MYSQL_SESSION.isolation) {
    problems.push(`transaction isolation is ${JSON.stringify(actual.isolation)}, expected "${EXPECTED_MYSQL_SESSION.isolation}" (stale snapshots would break exam start, extensions and End now)`);
  }
  if (actual.timeZone !== EXPECTED_MYSQL_SESSION.timeZone) {
    problems.push(`session time zone is ${JSON.stringify(actual.timeZone)}, expected "${EXPECTED_MYSQL_SESSION.timeZone}" (database-side timestamps must be UTC)`);
  }
  return problems;
}

/** Open one connection through `factory`, check its session, close it. Throws DatabaseConfigError. */
export async function verifyMysqlSession(factory: SqlDriverAdapterFactory): Promise<void> {
  const adapter = await factory.connect();
  try {
    const result = await adapter.queryRaw({ sql: SESSION_QUERY, args: [], argTypes: [] });
    const [isolation, timeZone] = result.rows[0] ?? [];
    const problems = mysqlSessionProblems({ isolation, timeZone });
    if (problems.length) throw new DatabaseConfigError(`MySQL session settings are wrong:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  } finally {
    await adapter.dispose();
  }
}

/** The check for the configured environment: a no-op unless DB_PROVIDER is mysql. */
export async function verifyDatabaseSession(source: Record<string, string | undefined> = process.env): Promise<"checked" | "skipped"> {
  const env = parseEnv(source);
  if (env.DB_PROVIDER !== "mysql") return "skipped";
  const config = mysqlPoolConfig(mysqlConnectionFromUrl(env.DATABASE_URL), { poolMax: 1, tls: mysqlTlsSetting(env.MYSQL_TLS, env.MYSQL_TLS_CA) });
  await verifyMysqlSession(new PrismaMariaDb(config));
  return "checked";
}
