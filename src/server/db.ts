import "server-only";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { createDriverAdapter } from "@/server/db-driver";
import { env } from "@/server/env";

/*
 * The application's database client: the Prisma client generated from prisma/schema.prisma (MySQL 8.4)
 * with the MariaDB driver adapter (db-driver.ts).
 */

const BUILD_HINT = "Generate the Prisma client (`npm run db:generate`) and rebuild the application (`npm run build`).";

function createClient() {
  try {
    const { DB_TX_MAX_WAIT_MS, DB_TX_TIMEOUT_MS } = env();
    return new PrismaClient({
      adapter: createDriverAdapter(),
      // Defaults for every interactive transaction that doesn't set its own (see env.ts).
      transactionOptions: { maxWait: DB_TX_MAX_WAIT_MS, timeout: DB_TX_TIMEOUT_MS },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientInitializationError) {
      throw new Error(`The database client couldn't be created (${err.message}). ${BUILD_HINT}`, { cause: err });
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
