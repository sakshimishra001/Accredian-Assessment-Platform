import { describe, expect, it } from "vitest";
import { collectOpsSnapshot, evaluateOps, opsLogEntry, type OpsDb, type OpsSnapshot } from "@/server/ops/ops-check";

/*
 * P0 WP8 operational health check: how a database snapshot is judged, the queries it makes (indexed
 * filters only, read-only), and that the log line carries counts and ages only.
 */

const NOW = new Date("2026-12-28T12:00:00.000Z");
const minAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

function healthy(overrides: Partial<OpsSnapshot> = {}): OpsSnapshot {
  return {
    now: NOW,
    lastSucceeded: { "assessment.time_sweep": minAgo(0.5), "proctoring.evidence_purge": minAgo(10) },
    deadJobsLastHour: 0,
    stuckJobs: 0,
    overdueEmails: 0,
    failedEmailsLastHour: 0,
    overdueEvidence: 0,
    ...overrides,
  };
}

const codes = (s: OpsSnapshot) => evaluateOps(s).problems.map((p) => `${p.severity}:${p.code}`);

describe("evaluateOps", () => {
  it("a healthy system is ok with no problems", () => {
    expect(evaluateOps(healthy())).toEqual({ ok: true, problems: [] });
  });

  it("time sweep older than 5 minutes: critical (job worker down)", () => {
    expect(codes(healthy({ lastSucceeded: { "assessment.time_sweep": minAgo(5), "proctoring.evidence_purge": minAgo(10) } }))).toEqual([]);
    const s = healthy({ lastSucceeded: { "assessment.time_sweep": minAgo(6), "proctoring.evidence_purge": minAgo(10) } });
    expect(evaluateOps(s).ok).toBe(false);
    expect(codes(s)).toEqual(["critical:worker_time_sweep_stale"]);
    expect(evaluateOps(s).problems[0].message).toMatch(/6 min ago/);
  });

  it("a job type that never succeeded is critical", () => {
    const s = healthy({ lastSucceeded: {} });
    expect(codes(s)).toEqual(["critical:worker_time_sweep_stale", "critical:worker_evidence_purge_stale"]);
    expect(evaluateOps(s).problems[0].message).toMatch(/never succeeded/);
  });

  it("snapshot purge older than 60 minutes: critical", () => {
    expect(codes(healthy({ lastSucceeded: { "assessment.time_sweep": minAgo(0), "proctoring.evidence_purge": minAgo(61) } }))).toEqual(["critical:worker_evidence_purge_stale"]);
  });

  it("stuck jobs, overdue emails and overdue snapshots are critical", () => {
    expect(codes(healthy({ stuckJobs: 1 }))).toEqual(["critical:jobs_stuck"]);
    expect(codes(healthy({ overdueEmails: 3 }))).toEqual(["critical:outbox_overdue"]);
    expect(codes(healthy({ overdueEvidence: 2 }))).toEqual(["critical:evidence_retention_overdue"]);
  });

  it("dead jobs and failed emails are warnings: still ok", () => {
    const s = healthy({ deadJobsLastHour: 1, failedEmailsLastHour: 4 });
    expect(evaluateOps(s).ok).toBe(true);
    expect(codes(s)).toEqual(["warning:jobs_dead", "warning:emails_failed"]);
  });
});

describe("collectOpsSnapshot", () => {
  function fakeDb(answers: { sweep?: Date | null; purge?: Date | null; counts?: Record<string, number> }) {
    const calls: { model: string; op: string; args: unknown }[] = [];
    const counted = (model: string) => async (args: { where: Record<string, unknown> }) => {
      calls.push({ model, op: "count", args });
      const status = (args.where as { status?: string }).status ?? "evidence";
      return answers.counts?.[`${model}:${status}`] ?? 0;
    };
    const db: OpsDb = {
      job: {
        findFirst: async (args) => {
          calls.push({ model: "job", op: "findFirst", args });
          const at = args.where.type === "assessment.time_sweep" ? answers.sweep : answers.purge;
          return at === undefined ? null : { completedAt: at };
        },
        count: counted("job"),
      },
      communicationLog: { count: counted("communicationLog") },
      proctoringEvidence: { count: counted("proctoringEvidence") },
    };
    return { db, calls };
  }

  it("reads the newest success per job type and the counts, with the expected filters", async () => {
    const { db, calls } = fakeDb({
      sweep: minAgo(1),
      purge: null,
      counts: { "job:DEAD": 2, "job:RUNNING": 1, "communicationLog:PENDING": 3, "communicationLog:FAILED": 4, "proctoringEvidence:evidence": 5 },
    });
    const s = await collectOpsSnapshot(db, 24, NOW);
    expect(s).toEqual({
      now: NOW,
      lastSucceeded: { "assessment.time_sweep": minAgo(1), "proctoring.evidence_purge": null },
      deadJobsLastHour: 2,
      stuckJobs: 1,
      overdueEmails: 3,
      failedEmailsLastHour: 4,
      overdueEvidence: 5,
    });
    const where = (model: string, status?: string) => calls.find((c) => c.model === model && c.op === "count" && (c.args as { where: { status?: string } }).where.status === status)!.args;
    expect(where("job", "DEAD")).toEqual({ where: { status: "DEAD", runAt: { gte: minAgo(60) } } });
    expect(where("job", "RUNNING")).toEqual({ where: { status: "RUNNING", leaseExpiresAt: { lt: minAgo(2) } } });
    expect(where("communicationLog", "PENDING")).toEqual({ where: { status: "PENDING", nextAttemptAt: { lt: minAgo(15) } } });
    expect(where("communicationLog", "FAILED")).toEqual({ where: { status: "FAILED", createdAt: { gte: minAgo(60) } } });
    const cutoff = minAgo(26 * 60);
    expect(calls.find((c) => c.model === "proctoringEvidence")!.args).toEqual({ where: { attempt: { OR: [{ submittedAt: { lte: cutoff } }, { terminatedAt: { lte: cutoff } }] } } });
    expect(calls.filter((c) => c.op === "findFirst").map((c) => c.args)).toEqual([
      { where: { type: "assessment.time_sweep", status: "SUCCEEDED" }, orderBy: { runAt: "desc" }, select: { completedAt: true } },
      { where: { type: "proctoring.evidence_purge", status: "SUCCEEDED" }, orderBy: { runAt: "desc" }, select: { completedAt: true } },
    ]);
  });

  it("only reads: no create, update or delete is ever called", async () => {
    const { db, calls } = fakeDb({});
    await collectOpsSnapshot(db, 24, NOW);
    expect(new Set(calls.map((c) => c.op))).toEqual(new Set(["findFirst", "count"]));
  });
});

describe("opsLogEntry", () => {
  it("has counts and ages in seconds only", () => {
    const s = healthy({ overdueEmails: 1 });
    expect(opsLogEntry(s, evaluateOps(s))).toEqual({
      evt: "ops.check",
      ok: false,
      problems: [{ severity: "critical", code: "outbox_overdue", message: expect.stringContaining("1 email(s)") }],
      metrics: { timeSweepAgeSeconds: 30, evidencePurgeAgeSeconds: 600, deadJobsLastHour: 0, stuckJobs: 0, overdueEmails: 1, failedEmailsLastHour: 0, overdueEvidence: 0 },
    });
  });
});
