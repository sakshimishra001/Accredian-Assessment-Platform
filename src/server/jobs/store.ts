import "server-only";
import type { DbClient } from "../db";
import type { DatabaseProvider } from "../db-provider";
import { createMysqlJobStore } from "./store-mysql";
import { createPostgresqlJobStore } from "./store-postgresql";
import type { JobStore } from "./types";

export type { JobStore } from "./types";
export { createMysqlJobStore, createPostgresqlJobStore };

/** The job store for a database (DB_PROVIDER, see db-provider.ts) over the given client. */
export function createJobStore(client: DbClient, provider: DatabaseProvider): JobStore {
  return provider === "mysql" ? createMysqlJobStore(client) : createPostgresqlJobStore(client);
}
