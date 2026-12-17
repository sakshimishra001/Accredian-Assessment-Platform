/**
 * Which database this deployment uses: set explicitly with DB_PROVIDER (default "postgresql", the
 * current active database). It is configuration, never inferred from the generated Prisma client —
 * both clients export much the same runtime objects (Task 2.6 found `QueryMode` in both).
 *
 * The client factory (db.ts) builds the matching driver adapter and exports this value. Prisma itself
 * refuses an adapter for a different database than the compiled client's schema, so a DB_PROVIDER that
 * doesn't match the client the app was built with fails as soon as the client is created.
 *
 * Kept free of `server-only` and of the Prisma client so env validation, the startup checks and the
 * SQL helpers can read it; tests that mock `@/server/db` don't affect it.
 */

export const DATABASE_PROVIDERS = ["postgresql", "mysql"] as const;
export type DatabaseProvider = (typeof DATABASE_PROVIDERS)[number];

const isProvider = (value: string): value is DatabaseProvider => (DATABASE_PROVIDERS as readonly string[]).includes(value);

/** DB_PROVIDER's value: unset or empty → "postgresql"; anything else must be one of DATABASE_PROVIDERS. */
export function parseDatabaseProvider(value: string | undefined): DatabaseProvider {
  const v = value?.trim() ?? "";
  if (v === "") return "postgresql";
  if (isProvider(v)) return v;
  throw new Error(`Invalid environment configuration:\n  - DB_PROVIDER: must be one of ${DATABASE_PROVIDERS.join(", ")} (got "${v}").`);
}

export const databaseProvider: DatabaseProvider = parseDatabaseProvider(process.env.DB_PROVIDER);
