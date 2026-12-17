/**
 * Entry point of the `migrate` image (Dockerfile): applies or reports the MySQL schema migrations.
 *
 *   node scripts/db-migrate.mjs deploy   — apply pending migrations (the default)
 *   node scripts/db-migrate.mjs status   — show applied / pending migrations; changes nothing
 *
 * Only these two Prisma commands are allowed: never `migrate dev`, `reset`, `db push` or seeding.
 * The connection is MYSQL_DIRECT_URL only (prisma/mysql/prisma.config.ts); DATABASE_URL is ignored.
 * Fails with exit code 1 and a one-line reason when the configuration is wrong. Never prints the URL.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const COMMANDS = { deploy: ["migrate", "deploy"], status: ["migrate", "status"] };
const CONFIG = "prisma/mysql/prisma.config.ts";

function fail(message) {
  console.error(`db-migrate: ${message}`);
  process.exit(1);
}

const command = process.argv[2] ?? "deploy";
if (!Object.hasOwn(COMMANDS, command) || process.argv.length > 3) {
  fail(`unknown arguments "${process.argv.slice(2).join(" ")}": use "deploy" or "status".`);
}

// The image migrates the MySQL schema only. A DB_PROVIDER for another database is a deployment mistake.
const provider = process.env.DB_PROVIDER?.trim();
if (provider && provider !== "mysql") {
  fail(`DB_PROVIDER="${provider}", but this image migrates the MySQL schema only (expected "mysql" or unset).`);
}

const raw = process.env.MYSQL_DIRECT_URL?.trim();
if (!raw) fail("MYSQL_DIRECT_URL is required (mysql://USER:PASSWORD@HOST:3306/DATABASE, an account allowed to change the schema).");
let url;
try {
  url = new URL(raw);
} catch {
  fail("MYSQL_DIRECT_URL is not a valid URL (expected mysql://USER:PASSWORD@HOST:3306/DATABASE).");
}
if (url.protocol !== "mysql:") fail(`MYSQL_DIRECT_URL must start with mysql:// (got ${url.protocol}//).`);
const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
if (!url.hostname || !database) fail("MYSQL_DIRECT_URL must name a host and a database (mysql://USER:PASSWORD@HOST:3306/DATABASE).");

console.log(`db-migrate: prisma ${COMMANDS[command].join(" ")} (MySQL schema) on database "${database}" at ${url.hostname}:${url.port || 3306}`);
const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js");
const result = spawnSync(process.execPath, [prismaCli, ...COMMANDS[command], "--config", CONFIG], { stdio: "inherit" });
if (result.error) fail(`could not run the Prisma CLI (${result.error.message}).`);
process.exit(result.status ?? 1);
