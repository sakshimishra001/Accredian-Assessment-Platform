/**
 * Bootstrap the first administrator of a new deployment (the seed is development-only).
 *
 *   npm run staff:create-admin -- --email ops@example.org --name "Asha Admin"
 *
 * Creates an ADMIN account with no password and prints a one-time link (valid 72 hours) with which
 * that person sets their own password. Nothing secret is stored: only the link's SHA-256 hash.
 * Further staff accounts are created by an administrator in Users & Roles.
 *
 * The configuration is checked before anything is asked or written (invalid DB_PROVIDER, missing
 * DATABASE_URL, a DB_PROVIDER for another build, wrong MySQL session settings): exit code 1 and the
 * reason, without a stack trace.
 */
import "dotenv/config";
import { createInterface } from "node:readline/promises";

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** Set once the database client exists, so it is closed on every way out. */
let disconnect: (() => Promise<void>) | undefined;

async function main() {
  // Loaded here, not at the top: these modules validate the configuration as they load, and that
  // must end in the one-line message below, not an uncaught stack trace.
  const [{ env }, { verifyDatabaseSession }] = await Promise.all([import("../src/server/env"), import("../src/server/db-session-check")]);
  env();
  const { db } = await import("../src/server/db"); // refuses a DB_PROVIDER this build isn't for (no connection yet)
  disconnect = () => db.$disconnect();
  await verifyDatabaseSession(); // MySQL: sessions must run READ COMMITTED in UTC (no-op for PostgreSQL)
  const { createAccountWithInvite } = await import("../src/server/services/staff");

  let email = arg("email");
  let name = arg("name");
  if (!email || !name) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    email ??= await rl.question("Administrator email: ");
    name ??= await rl.question("Full name: ");
    rl.close();
  }
  const { user, link } = await createAccountWithInvite({ name, email, role: "ADMIN" }, null);
  console.log(`\nCreated administrator ${user.email}.`);
  console.log(`Send them this one-time link (valid until ${link.expiresAt.toISOString()}); it is not shown again:\n\n  ${link.url}\n`);
}

main()
  .then(
    () => 0,
    (err) => {
      const fields = (err as { fieldErrors?: Record<string, string[]> }).fieldErrors;
      console.error(err instanceof Error ? err.message : err, fields ? JSON.stringify(fields) : "");
      return 1;
    },
  )
  .then(async (code) => {
    await disconnect?.().catch(() => {});
    process.exit(code);
  });
