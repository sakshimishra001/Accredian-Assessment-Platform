import "server-only";
import { mysqlDialect } from "./mysql";
import type { SqlDialect } from "./types";

export { SqlInvariantError, type SqlDialect } from "./types";
export { mysqlDialect };

/** The application's hand-written SQL (MySQL 8.4). */
export const sqlDialect: SqlDialect = mysqlDialect;
