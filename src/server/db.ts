import "server-only";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { builtFor, createDriverAdapter } from "@/server/db-driver";
import { databaseProvider, type DatabaseProvider } from "./db-provider";

/*
 * The application's database client. Each build is for one database (config/database-target.cjs):
 * DB_PROVIDER at build time selects both the generated Prisma client (`@/generated/prisma/*`) and the
 * driver adapter (`@/server/db-driver`), so only that database's driver is ever loaded. At run time
 * DB_PROVIDER must name the same database; otherwise the server refuses to start here instead of
 * misbehaving later. (Always import the driver as `@/server/db-driver`: a relative import would bypass
 * the build-time selection.)
 */

export { databaseProvider, type DatabaseProvider };

const BUILD_HINT =
  "Build the application with the same DB_PROVIDER the server runs with — PostgreSQL: `npm run db:generate` then `npm run build`; " +
  "MySQL: `npm run db:generate:mysql` then `npm run build` with DB_PROVIDER=mysql.";

function createClient() {
  if (databaseProvider !== builtFor) {
    throw new Error(`DB_PROVIDER="${databaseProvider}", but this build of the application is for ${builtFor}. ${BUILD_HINT}`);
  }
  try {
    return new PrismaClient({ adapter: createDriverAdapter() });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientInitializationError) {
      throw new Error(`The database client couldn't be created for DB_PROVIDER="${databaseProvider}" (${err.message}). ${BUILD_HINT}`, { cause: err });
    }
    throw err;
  }
}

/**
 * `next build` loads server modules to collect page data but never queries the database, and has no
 * database configuration (none is baked into the image). The client is therefore not created while
 * building; anything that would use it then fails with this message rather than a connection error.
 */
function unavailableWhileBuilding(): PrismaClient {
  return new Proxy({} as PrismaClient, {
    get(_target, property) {
      if (property === "then") return undefined; // not a promise
      throw new Error(`The database is not available while \`next build\` runs (accessed db.${String(property)}).`);
    },
  });
}

const building = process.env.NEXT_PHASE === "phase-production-build";

// Reuse one client across hot reloads in development to avoid exhausting connections.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const db: PrismaClient = globalForPrisma.prisma ?? (building ? unavailableWhileBuilding() : createClient());

if (process.env.NODE_ENV !== "production" && !building) globalForPrisma.prisma = db;

export type DbClient = typeof db;
/** Either the root client or an interactive-transaction client. */
export type DbTx = Parameters<Parameters<DbClient["$transaction"]>[0]>[0];
