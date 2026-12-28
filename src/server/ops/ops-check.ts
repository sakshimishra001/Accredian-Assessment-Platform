import { ASSESSMENT_TIME_SWEEP_TYPE, PROCTORING_EVIDENCE_PURGE_TYPE } from "../jobs/scheduler";

/*
 * Operational health check (P0 WP8): the background work that has no HTTP endpoint of its own.
 * scripts/ops-check.ts runs it (a Cloud Run Job every 5 minutes, or by hand on exam day). It reads a
 * few counts from the database (collectOpsSnapshot), judges them (evaluateOps, pure) and prints one
 * JSON line `{"evt":"ops.check", ...}`; the exit code is 1 when anything critical is wrong, so the
 * job's failure itself can alert. Counts and ages only: never names, emails, keys or payloads.
 *
 * Every query uses an existing index (jobs: status+runAt, status+leaseExpiresAt; communication_logs:
 * status+nextAttemptAt; proctoring_evidence: attemptId) and reads at most one row or a count.
 */

export interface OpsSnapshot {
  /** When the snapshot was taken (this process's clock; thresholds are minutes, so small skew is fine). */
  now: Date;
  /** completedAt of the newest SUCCEEDED job per recurring type (null: none found). */
  lastSucceeded: Record<string, Date | null>;
  /** Jobs that became DEAD (attempts used up) with runAt in the last hour. */
  deadJobsLastHour: number;
  /** RUNNING jobs whose lease ran out more than 2 minutes ago (no worker is recovering them). */
  stuckJobs: number;
  /** Emails PENDING whose next attempt was due more than 15 minutes ago (outbox worker not running). */
  overdueEmails: number;
  /** Emails that ended FAILED and were created in the last hour. */
  failedEmailsLastHour: number;
  /** Snapshots still stored more than retention + 2 h after their attempt ended (purge not working). */
  overdueEvidence: number;
}

export interface OpsThresholds {
  /** The time sweep runs every 30 s; older than this means the job worker is down. */
  timeSweepMaxAgeMs: number;
  /** The snapshot purge runs every 15 min. */
  evidencePurgeMaxAgeMs: number;
}

export const DEFAULT_OPS_THRESHOLDS: Readonly<OpsThresholds> = {
  timeSweepMaxAgeMs: 5 * 60_000,
  evidencePurgeMaxAgeMs: 60 * 60_000,
};

export interface OpsProblem {
  severity: "critical" | "warning";
  /** Stable code for alert rules. */
  code: string;
  message: string;
}

export interface OpsResult {
  ok: boolean;
  problems: OpsProblem[];
}

function ageProblem(name: string, code: string, last: Date | null, now: Date, maxAgeMs: number): OpsProblem | null {
  if (last && now.getTime() - last.getTime() <= maxAgeMs) return null;
  const minutes = Math.round(maxAgeMs / 60_000);
  return {
    severity: "critical",
    code,
    message: last
      ? `${name} last succeeded ${Math.round((now.getTime() - last.getTime()) / 60_000)} min ago (expected within ${minutes} min): is the job worker running?`
      : `${name} has never succeeded: is the job worker running?`,
  };
}

/** Judge a snapshot. Pure: no I/O. `ok` is false only for critical problems. */
export function evaluateOps(s: OpsSnapshot, t: OpsThresholds = DEFAULT_OPS_THRESHOLDS): OpsResult {
  const problems: OpsProblem[] = [];
  const sweep = ageProblem("The assessment time sweep", "worker_time_sweep_stale", s.lastSucceeded[ASSESSMENT_TIME_SWEEP_TYPE] ?? null, s.now, t.timeSweepMaxAgeMs);
  if (sweep) problems.push(sweep);
  const purge = ageProblem("The proctoring snapshot purge", "worker_evidence_purge_stale", s.lastSucceeded[PROCTORING_EVIDENCE_PURGE_TYPE] ?? null, s.now, t.evidencePurgeMaxAgeMs);
  if (purge) problems.push(purge);
  if (s.stuckJobs > 0) problems.push({ severity: "critical", code: "jobs_stuck", message: `${s.stuckJobs} job(s) are RUNNING with an expired lease and nobody is recovering them: is the job worker running?` });
  if (s.overdueEmails > 0) problems.push({ severity: "critical", code: "outbox_overdue", message: `${s.overdueEmails} email(s) are more than 15 min overdue: is the outbox worker running and the SMTP relay reachable?` });
  if (s.overdueEvidence > 0) problems.push({ severity: "critical", code: "evidence_retention_overdue", message: `${s.overdueEvidence} proctoring snapshot(s) are past their deletion time: check proctoring.evidence_purge_failed logs and storage access.` });
  if (s.deadJobsLastHour > 0) problems.push({ severity: "warning", code: "jobs_dead", message: `${s.deadJobsLastHour} job(s) gave up in the last hour: check job.dead logs.` });
  if (s.failedEmailsLastHour > 0) problems.push({ severity: "warning", code: "emails_failed", message: `${s.failedEmailsLastHour} email(s) failed permanently in the last hour: check communication logs (bounced or refused addresses).` });
  return { ok: !problems.some((p) => p.severity === "critical"), problems };
}

/** The minimal database surface the snapshot needs (the Prisma client satisfies it). */
export interface OpsDb {
  job: {
    findFirst(args: { where: { type: string; status: "SUCCEEDED" }; orderBy: { runAt: "desc" }; select: { completedAt: true } }): Promise<{ completedAt: Date | null } | null>;
    count(args: { where: Record<string, unknown> }): Promise<number>;
  };
  communicationLog: { count(args: { where: Record<string, unknown> }): Promise<number> };
  proctoringEvidence: { count(args: { where: Record<string, unknown> }): Promise<number> };
}

/** Read the counts. `retentionHours`: EVIDENCE_RETENTION_HOURS. */
export async function collectOpsSnapshot(db: OpsDb, retentionHours: number, now: Date = new Date()): Promise<OpsSnapshot> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const evidenceCutoff = ago((retentionHours + 2) * 3_600_000);
  const lastOf = async (type: string) =>
    (await db.job.findFirst({ where: { type, status: "SUCCEEDED" }, orderBy: { runAt: "desc" }, select: { completedAt: true } }))?.completedAt ?? null;
  const [sweep, purge, deadJobsLastHour, stuckJobs, overdueEmails, failedEmailsLastHour, overdueEvidence] = await Promise.all([
    lastOf(ASSESSMENT_TIME_SWEEP_TYPE),
    lastOf(PROCTORING_EVIDENCE_PURGE_TYPE),
    db.job.count({ where: { status: "DEAD", runAt: { gte: ago(3_600_000) } } }),
    db.job.count({ where: { status: "RUNNING", leaseExpiresAt: { lt: ago(2 * 60_000) } } }),
    db.communicationLog.count({ where: { status: "PENDING", nextAttemptAt: { lt: ago(15 * 60_000) } } }),
    db.communicationLog.count({ where: { status: "FAILED", createdAt: { gte: ago(3_600_000) } } }),
    db.proctoringEvidence.count({ where: { attempt: { OR: [{ submittedAt: { lte: evidenceCutoff } }, { terminatedAt: { lte: evidenceCutoff } }] } } }),
  ]);
  return {
    now,
    lastSucceeded: { [ASSESSMENT_TIME_SWEEP_TYPE]: sweep, [PROCTORING_EVIDENCE_PURGE_TYPE]: purge },
    deadJobsLastHour,
    stuckJobs,
    overdueEmails,
    failedEmailsLastHour,
    overdueEvidence,
  };
}

/** The log line (counts and ages only). */
export function opsLogEntry(s: OpsSnapshot, r: OpsResult) {
  const age = (d: Date | null) => (d ? Math.round((s.now.getTime() - d.getTime()) / 1000) : null);
  return {
    evt: "ops.check",
    ok: r.ok,
    problems: r.problems.map((p) => ({ severity: p.severity, code: p.code, message: p.message })),
    metrics: {
      timeSweepAgeSeconds: age(s.lastSucceeded[ASSESSMENT_TIME_SWEEP_TYPE] ?? null),
      evidencePurgeAgeSeconds: age(s.lastSucceeded[PROCTORING_EVIDENCE_PURGE_TYPE] ?? null),
      deadJobsLastHour: s.deadJobsLastHour,
      stuckJobs: s.stuckJobs,
      overdueEmails: s.overdueEmails,
      failedEmailsLastHour: s.failedEmailsLastHour,
      overdueEvidence: s.overdueEvidence,
    },
  };
}
