import { builtFor } from "@/server/db-driver";
import { env } from "./server/env";

// Node.js server start only (imported from instrumentation.ts): refuse to run with a bad environment,
// or with a DB_PROVIDER for a different database than this build was made for (config/database-target.cjs).
try {
  const { DB_PROVIDER } = env();
  if (DB_PROVIDER !== builtFor) {
    throw new Error(`DB_PROVIDER="${DB_PROVIDER}", but this build of the application is for ${builtFor}. Run the image built for ${DB_PROVIDER}, or rebuild with DB_PROVIDER=${DB_PROVIDER}.`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  console.error("The server will not start until this is fixed.");
  process.exit(1);
}
