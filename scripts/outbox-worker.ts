/**
 * Email outbox worker: delivers queued emails (communication_logs rows in PENDING) through the
 * configured provider, retrying failures with backoff. Safe to run in several copies at once —
 * rows are claimed atomically and every write is checked against the claim's lease. Run alongside
 * the web server in production:
 *
 *   npm run outbox:work            — keep polling (every OUTBOX_POLL_SECONDS: 5–86400, default 30)
 *   npm run outbox:work -- --once  — one pass, then exit (e.g. from cron)
 *
 * A misconfigured environment stops it before any email is touched: exit code 1 and the reason,
 * without a stack trace. That covers an invalid OUTBOX_POLL_SECONDS (checked first, in both modes,
 * before the database client is loaded), an invalid DB_PROVIDER, a missing DATABASE_URL, a
 * DB_PROVIDER for another build and wrong MySQL session settings.
 *
 * Signals (both modes), handled like the jobs worker (installShutdownSignals): the first SIGTERM or
 * SIGINT claims nothing more and lets the email being sent finish (grace 8 s); the emails the pass
 * claimed but hadn't started go back to PENDING with their attempt returned. Then the database is
 * disconnected and the exit code is 0 (1 if the grace ran out). A second signal exits 1 at once; rows
 * left SENDING are claimed again when their lease passes (delivery is at-least-once).
 */
import "dotenv/config";
import { installShutdownSignals, logJobEvent, type JobLogEntry, type StopResult } from "../src/server/jobs/runner";

const once = process.argv.includes("--once");
const log = (entry: JobLogEntry) => logJobEvent({ ...entry, worker: "outbox" });

/** Set once the database client exists, so every normal and error exit closes it. */
let disconnect: (() => Promise<void>) | undefined;

async function main(): Promise<number> {
  // Before anything else, so a bad interval stops the worker before it loads the database client.
  const [{ outboxPollMs }, { OutboxLoop }] = await Promise.all([import("../src/server/email/outbox-poll"), import("../src/server/email/outbox-loop")]);
  const pollMs = outboxPollMs(process.env.OUTBOX_POLL_SECONDS);

  // The loop and its signal handlers exist before any database work, so a signal during startup is
  // a graceful stop too (nothing has been claimed yet). The pass is bound once delivery is loaded.
  const bound: { deliver?: (signal: AbortSignal) => Promise<import("../src/server/email/outbox").DeliveryRun> } = {};
  const loop = new OutboxLoop({
    pollMs,
    log,
    pass: (signal) => {
      if (!bound.deliver) throw new Error("outbox delivery is not loaded");
      return bound.deliver(signal);
    },
  });
  const stopped = new Promise<StopResult>((resolve) => {
    installShutdownSignals(loop, { onStopped: resolve, exit: (code) => process.exit(code), log });
  });

  // Loaded here, not at the top: these modules validate the configuration as they load, and that
  // must end in the one-line message below, not an uncaught stack trace.
  const [{ env }, { verifyDatabaseSession }] = await Promise.all([import("../src/server/env"), import("../src/server/db-session-check")]);
  const config = env(); // fail fast on a misconfigured environment
  const { db } = await import("../src/server/db"); // refuses a DB_PROVIDER this build isn't for (creates the client; no connection yet)
  disconnect = () => db.$disconnect();
  await verifyDatabaseSession(); // MySQL: sessions must run READ COMMITTED in UTC (no-op for PostgreSQL)
  const { deliverPendingEmails } = await import("../src/server/email/outbox");
  bound.deliver = (signal) => deliverPendingEmails({ signal });

  if (once) {
    // A pass error ends in exit code 1 below. After a signal the stop result wins the race once the
    // grace runs out, so a pass stuck in a send cannot hold the process past the grace period.
    const stoppedFirst = await Promise.race([loop.runOnce().then(() => null), stopped]);
    if (stoppedFirst) return stoppedFirst.abandoned ? 1 : 0;
    if (!loop.isStopping) return 0;
  } else if (!loop.isStopping) {
    console.log(`[outbox] polling every ${pollMs / 1000}s (provider: ${config.EMAIL_PROVIDER})`);
    void loop.start();
  }
  const { abandoned } = await stopped;
  return abandoned ? 1 : 0;
}

main()
  .then(
    (code) => code,
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      return 1;
    },
  )
  .then(async (code) => {
    await disconnect?.().catch(() => {});
    process.exit(code);
  });
