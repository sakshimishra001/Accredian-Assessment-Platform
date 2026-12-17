/**
 * Run a TypeScript script with tsx against the database target the app is configured for — the same
 * generated Prisma client and driver adapter a build for that DB_PROVIDER contains
 * (config/database-target.cjs). Development tooling: production images run the compiled scripts in
 * dist/scripts instead (npm run build:scripts), with no tsx.
 *
 *   node scripts/run-ts.mjs [--expect-target=mysql|postgresql] [tsx/node options…] <script.ts> [args…]
 *
 * DB_PROVIDER is read from the environment, else from .env (as the script itself will see it).
 * --expect-target refuses to run when the configured target is a different database — e.g. the MySQL
 * seed must never reach PostgreSQL because DB_PROVIDER wasn't set.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { databaseTarget, databaseTargetTsconfig, DATABASE_TARGETS } = require("../config/database-target.cjs");

/** DB_PROVIDER from the environment, else the value in the .env text (no other variable is read). */
export function configuredProvider(environment, dotEnvText) {
  if (environment.DB_PROVIDER !== undefined) return environment.DB_PROVIDER;
  if (!dotEnvText) return undefined;
  for (const line of dotEnvText.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?DB_PROVIDER\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[1].trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    value = quoted ? quoted[2] : value.replace(/\s+#.*$/, "");
    return value;
  }
  return undefined;
}

/** The tsx argument list for `argv` (this script's arguments) and the configured provider. */
export function tsxInvocation(argv, provider) {
  let expected;
  const rest = [];
  for (const a of argv) {
    const m = /^--expect-target=(.*)$/.exec(a);
    if (m) expected = m[1];
    else rest.push(a);
  }
  if (expected !== undefined && !DATABASE_TARGETS.includes(expected)) throw new Error(`--expect-target must be one of ${DATABASE_TARGETS.join(", ")}.`);
  const target = databaseTarget({ DB_PROVIDER: provider });
  if (expected !== undefined && expected !== target) {
    throw new Error(`This command is for ${expected}, but DB_PROVIDER selects ${target}. Set DB_PROVIDER=${expected} (and that database's DATABASE_URL) and run it again.`);
  }
  if (!rest.some((a) => /\.[cm]?tsx?$/.test(a))) throw new Error("No script given.");
  return { target, args: ["--tsconfig", databaseTargetTsconfig(target), ...rest] };
}

function main() {
  const dotEnvPath = path.resolve(".env");
  const dotEnvText = existsSync(dotEnvPath) ? readFileSync(dotEnvPath, "utf8") : undefined;
  let invocation;
  try {
    invocation = tsxInvocation(process.argv.slice(2), configuredProvider(process.env, dotEnvText));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
  const child = spawn(process.execPath, [require.resolve("tsx/cli"), ...invocation.args], { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
