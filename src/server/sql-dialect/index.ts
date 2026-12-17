import "server-only";
import { databaseProvider } from "../db-provider";
import { mysqlDialect } from "./mysql";
import { postgresqlDialect } from "./postgresql";
import type { SqlDialect } from "./types";

export { SqlInvariantError, type SqlDialect } from "./types";
export { mysqlDialect, postgresqlDialect };

/** The SQL dialect of the configured database (DB_PROVIDER, see db-provider.ts). */
export const sqlDialect: SqlDialect = databaseProvider === "mysql" ? mysqlDialect : postgresqlDialect;
