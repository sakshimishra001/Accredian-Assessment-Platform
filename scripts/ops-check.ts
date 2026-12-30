/**
 * Operational health check (P0 WP8): prints one JSON line {"evt":"ops.check","ok":…,"problems":[…],
 * "metrics":{…}} and exits 1 when anything critical is wrong (worker stalled, emails overdue,
 * snapshots past retention, stuck jobs), 2 when the check itself couldn't run (database
 * unreachable, bad configuration). Read-only: counts only, writes nothing.
 *
 *   node dist/scripts/ops-check.mjs        (npm run ops:check:start; worker image)
 *   npm run ops:check                      (development, through tsx)
 *
 * Run it as a Cloud Run Job triggered by Cloud Scheduler every 5 minutes, and alert on its failed
 * executions or on log lines with "ok":false. See docs/operations/MONITORING-AND-ALERTS.md.
 */
import "dotenv/config";

async function main(): Promise<number> {
  let disconnect: (() => Promise<void>) | undefined;
  try {
    const [{ db }, { env }, ops] = await Promise.all([import("../src/server/db"), import("../src/server/env"), import("../src/server/ops/ops-check")]);
    disconnect = () => db.$disconnect();
    const snapshot = await ops.collectOpsSnapshot(db as unknown as import("../src/server/ops/ops-check").OpsDb, env().EVIDENCE_RETENTION_HOURS);
    const result = ops.evaluateOps(snapshot);
    console.log(JSON.stringify(ops.opsLogEntry(snapshot, result)));
    return result.ok ? 0 : 1;
  } catch (err) {
    // The error class and message only: configuration errors never contain values.
    console.error(JSON.stringify({ evt: "ops.check_failed", ok: false, error: err instanceof Error ? `${err.name}: ${err.message.split("\n")[0]}` : "unknown" }));
    return 2;
  } finally {
    await disconnect?.().catch(() => {});
  }
}

main().then((code) => process.exit(code));
