import "server-only";
import { databaseProvider } from "./db-provider";

/**
 * Case-insensitive string filters on either database.
 *
 * PostgreSQL compares case-sensitively, so Prisma needs `mode: "insensitive"` (ILIKE / lower()).
 * The MySQL schema's collation, utf8mb4_0900_as_ci, already compares case-insensitively (and
 * accent-sensitively, like PostgreSQL here), and Prisma's MySQL client has no `mode` on string
 * filters (it only exists there for JSON filters). Which database this is comes from the explicit
 * DB_PROVIDER setting (db-provider.ts), never from what the generated client exports.
 */
export const supportsInsensitiveMode: boolean = databaseProvider === "postgresql";

/** `filter` plus `mode: "insensitive"` when `supported`; `filter` unchanged otherwise. */
export function withInsensitiveMode<T extends object>(filter: T, supported: boolean): T {
  return supported ? { ...filter, mode: "insensitive" } : filter;
}

/**
 * A case-insensitive version of a Prisma string filter, e.g. `insensitive({ contains: q })`.
 * PostgreSQL: `{ contains: q, mode: "insensitive" }`. MySQL: `{ contains: q }` (the collation does it).
 */
export function insensitive<T extends object>(filter: T): T {
  return withInsensitiveMode(filter, supportsInsensitiveMode);
}
