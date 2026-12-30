import { verifyDatabaseSession } from "./server/db-session-check";

/**
 * Imported from instrumentation.ts at server start: before serving requests,
 * check that database sessions run READ COMMITTED in UTC. Stops the server with a clear message
 * otherwise. Messages name settings, never credentials or the connection string.
 */
export async function checkDatabaseSessionOrExit() {
  try {
    await verifyDatabaseSession();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    console.error("The server will not start until the MySQL session settings are fixed.");
    process.exit(1);
  }
}
