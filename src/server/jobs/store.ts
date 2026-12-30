import "server-only";
import type { DbClient } from "../db";
import { createMysqlJobStore } from "./store-mysql";
import type { JobStore } from "./types";

export type { JobStore } from "./types";
export { createMysqlJobStore };

/** The job store (MySQL 8.4) over the given client. */
export function createJobStore(client: DbClient): JobStore {
  return createMysqlJobStore(client);
}
