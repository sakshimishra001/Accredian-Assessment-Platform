/**
 * Background job worker: schedules and runs durable jobs (today: assessment.time_sweep — opens and
 * ends assessments on time and closes expired attempts, every 30 s, without anyone visiting a page).
 * A separate process from the web server; run one or more copies (jobs are claimed atomically).
 *
 *   npm run jobs:start                    — production: compiled (npm run build:scripts), plain node
 *   npm run jobs:start -- --until-idle    — one scheduling pass, run what is due, then exit
 *   npm run jobs:work [-- --until-idle]   — development: from source (tsx)
 *
 * Environment: the web app's (validated the same way at start), in particular DB_PROVIDER — which must
 * match the build — and DATABASE_URL. With REDIS_DRIVER=upstash, live dashboard updates reach the web
 * servers; without it they rely on the dashboards' polling.
 *
 * Signals: the first SIGTERM/SIGINT stops scheduling and claiming at once and gives running jobs the
 * runner's grace period (8 s) to finish; a second one exits immediately (leases then expire and any
 * worker recovers the jobs).
 */
import "dotenv/config";
import { installShutdownSignals, logJobEvent } from "../src/server/jobs/runner";

const untilIdle = process.argv.includes("--until-idle");

async function main() {
  // Loaded here, not at the top: the configuration modules validate as they load (e.g. an invalid
  // DB_PROVIDER), and that must end in the one-line message below, not an uncaught stack trace.
  const [{ env }, { verifyDatabaseSession }] = await Promise.all([import("../src/server/env"), import("../src/server/db-session-check")]);
  env(); // fail fast on a misconfigured environment (before the database client is created)
  await import("../src/server/db"); // refuses a DB_PROVIDER this build isn't for (creates the client; no connection yet)
  await verifyDatabaseSession(); // MySQL: sessions must run READ COMMITTED in UTC (no-op for PostgreSQL)
  const [{ db, databaseProvider }, { createJobStore }, { JobWorker }] = await Promise.all([
    import("../src/server/db"),
    import("../src/server/jobs/store"),
    import("../src/server/jobs/worker"),
  ]);
  const worker = new JobWorker({ store: createJobStore(db, databaseProvider) });
  logJobEvent({ evt: "worker.config", workerId: worker.runner.workerId, provider: databaseProvider, types: worker.types, mode: untilIdle ? "until-idle" : "continuous" });

  let exitCode = 0;
  const finished = new Promise<void>((resolve) => {
    installShutdownSignals(worker, {
      onStopped: async () => {
        await db.$disconnect().catch(() => {});
        resolve();
      },
      exit: (code) => process.exit(code),
    });
  });

  if (untilIdle) {
    await worker.runUntilIdle();
    if (!worker.isStopping) {
      const { abandoned } = await worker.stop();
      if (abandoned) exitCode = 1;
      await db.$disconnect().catch(() => {});
      return exitCode;
    }
  } else {
    worker.start();
  }
  await finished;
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
