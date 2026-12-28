import { Prisma } from "@/generated/prisma/client";

/*
 * "The database is busy": every connection in this process's pool was in use for longer than the
 * transaction may wait (DB_TX_MAX_WAIT_MS), or a transaction ran past its time limit and was rolled
 * back. Nothing was written, so the request can safely be repeated. At an exam's start or end bell
 * many learners act in the same second; these errors are then a queue overflowing, not a fault.
 *
 * P2028: interactive-transaction API error ("Unable to start a transaction in the given time", or
 * "expired transaction"). P2024: timed out fetching a connection from the pool.
 */
const BUSY_CODES = new Set(["P2024", "P2028"]);

/** The message shown when the database is busy. Retrying shortly is the right response. */
export const DATABASE_BUSY_MESSAGE = "The exam server is very busy right now. Please try again in a few seconds.";

export function isDatabaseBusy(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && BUSY_CODES.has(err.code);
}
