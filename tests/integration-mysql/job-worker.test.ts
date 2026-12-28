/**
 * The background worker on a REAL MySQL 8.4 server (the disposable jobs_validation database only —
 * env-setup.ts refuses anything else): the recurring scheduler records assessment.time_sweep from
 * database time, the runner claims it, and the handler applies the existing time rules through the
 * application's own services and client. Checks the exam rules end to end: due status moves, expired
 * attempts closed with answers kept, extensions / pauses / unexpired attempts left running, nothing
 * already submitted touched, audit entries written once — and that repeated and concurrent sweeps
 * change nothing more.
 *
 * The sweep is global (it covers every assessment in the database), so the test refuses to run unless
 * the database holds no assessment or attempt it didn't create and no unfinished time-sweep job.
 * Self-cleaning: afterAll deletes exactly the rows this run created. No migration, reset or truncate.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AssessmentStatus, AttemptStatus, EvaluationStatus } from "@/generated/prisma/enums";
import { db } from "@/server/db";
import { AuditAction } from "@/server/audit";
import { assessmentTimeSweepHandler } from "@/server/jobs/handlers/assessment-time-sweep";
import type { JobLogEntry } from "@/server/jobs/runner";
import { ASSESSMENT_TIME_SWEEP_TYPE, PROCTORING_EVIDENCE_PURGE_TYPE, slotDedupeKey, slotStart } from "@/server/jobs/scheduler";
import { createMysqlJobStore } from "@/server/jobs/store";
import type { JobContext } from "@/server/jobs/types";
import { JobWorker } from "@/server/jobs/worker";

const RUN = randomUUID().slice(0, 8);
const store = createMysqlJobStore(db);
const MIN = 60_000;

const created = { users: [] as string[], courses: [] as string[], questions: [] as string[], assessments: [] as string[], attempts: [] as string[], jobsBefore: new Set<string>() };

let now: Date; // database time when the fixtures were made
const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

let admin: { id: string };
let courseId: string;
let questionId: string;

async function learner(n: string) {
  const u = await db.user.create({ data: { email: `worker-${RUN}-${n}@example.invalid`, name: `Worker test ${n}`, role: "LEARNER" } });
  created.users.push(u.id);
  return u;
}

async function assessment(name: string, data: { status: AssessmentStatus; startAt: Date; endAt: Date; pausedAt?: Date }) {
  const a = await db.assessment.create({
    data: { name: `worker-${RUN}-${name}`, courseId, type: "SUBJECTIVE", durationMinutes: 60, maxAttempts: 1, passingMarks: 1, createdById: admin.id, ...data },
  });
  created.assessments.push(a.id);
  return a;
}

/** An attempt as the start service would store it (WINDOW timing: deadline = min(start + 60 min, end)). */
async function attempt(a: { id: string; endAt: Date }, name: string, o: { startedAt: Date; extensionSeconds?: number; status?: AttemptStatus; submittedAt?: Date; answer?: string }) {
  const l = await learner(name);
  const candidate = await db.assessmentCandidate.create({ data: { assessmentId: a.id, learnerId: l.id } });
  const full = new Date(o.startedAt.getTime() + 60 * MIN);
  const row = await db.assessmentAttempt.create({
    data: {
      assessmentId: a.id,
      learnerId: l.id,
      candidateId: candidate.id,
      attemptNumber: 1,
      startedAt: o.startedAt,
      deadlineAt: full < a.endAt ? full : a.endAt,
      lastActivityAt: o.startedAt,
      extensionSeconds: o.extensionSeconds ?? 0,
      status: o.status ?? AttemptStatus.IN_PROGRESS,
      submittedAt: o.submittedAt ?? null,
    },
  });
  created.attempts.push(row.id);
  if (o.answer) {
    const aq = await db.assessmentQuestion.create({ data: { assessmentId: a.id, questionId, position: 1, marks: 5, snapshot: { type: "SHORT_ANSWER", text: "Explain.", marks: 5 } } });
    await db.attemptResponse.create({ data: { attemptId: row.id, assessmentId: a.id, assessmentQuestionId: aq.id, selectedOptionIds: [], textAnswer: o.answer } });
  }
  return row;
}

const attemptRow = (id: string) => db.assessmentAttempt.findUniqueOrThrow({ where: { id } });
const statusOf = async (id: string) => (await db.assessment.findUniqueOrThrow({ where: { id } })).status;
const audits = (action: string, entityId: string) => db.auditLog.count({ where: { action, entityId } });

/** A handler context as the runner builds it, at the database's current time. */
async function sweepContext(): Promise<JobContext> {
  const dbNow = await store.now();
  const controller = new AbortController();
  return {
    job: { id: `direct-${RUN}`, type: ASSESSMENT_TIME_SWEEP_TYPE, payload: null, attempts: 1, maxAttempts: 3, leaseOwner: "direct", claimedAt: dbNow, leaseExpiresAt: dbNow },
    now: dbNow,
    signal: controller.signal,
    throwIfInterrupted: () => {},
  };
}

// Fixtures
let endedWindow: { id: string; endAt: Date };
let active: { id: string; endAt: Date };
let paused: { id: string; endAt: Date };
let dueToOpen: { id: string };
let notYet: { id: string };
let xExpiredWithAnswer: { id: string };
let xExpiredNoAnswer: { id: string };
let xRunning: { id: string };
let xExtended: { id: string };
let xSubmitted: { id: string; submittedAt: Date | null };
let xPaused: { id: string };

beforeAll(async () => {
  const [server] = await db.$queryRaw<{ db: string; iso: string; tz: string }[]>`SELECT DATABASE() AS db, @@transaction_isolation AS iso, @@session.time_zone AS tz`;
  // jobs_validation in its own suite (tests/integration-mysql/vitest.config.mts); assessment_test in the main MySQL integration run.
  expect(server).toEqual({ db: process.env.MYSQL_TEST_DATABASE_NAME ?? "jobs_validation", iso: "READ-COMMITTED", tz: "+00:00" });
  // The sweep is global: refuse to run where it could change rows this test didn't create.
  const [assessments, attempts, unfinishedSweeps] = await Promise.all([
    db.assessment.count(),
    db.assessmentAttempt.count(),
    db.job.count({ where: { type: ASSESSMENT_TIME_SWEEP_TYPE, status: { in: ["PENDING", "RUNNING"] } } }),
  ]);
  if (assessments + attempts + unfinishedSweeps !== 0) {
    throw new Error(`Refusing to run: the database already holds ${assessments} assessment(s), ${attempts} attempt(s) and ${unfinishedSweeps} unfinished sweep(s) this test didn't create.`);
  }
  for (const j of await db.job.findMany({ where: { type: { in: [ASSESSMENT_TIME_SWEEP_TYPE, PROCTORING_EVIDENCE_PURGE_TYPE] } }, select: { id: true } })) created.jobsBefore.add(j.id);

  now = await store.now();
  admin = await db.user.create({ data: { email: `worker-${RUN}-admin@example.invalid`, name: "Worker test admin", role: "ADMIN" } });
  created.users.push(admin.id);
  courseId = (await db.course.create({ data: { code: `WKR-${RUN}`, name: `Worker test ${RUN}` } })).id;
  created.courses.push(courseId);
  questionId = (await db.question.create({ data: { type: "SHORT_ANSWER", text: "Explain.", marks: 5, createdById: admin.id } })).id;
  created.questions.push(questionId);

  // Window ended a minute ago while ACTIVE: must become ENDED; its expired attempt closes with the answer kept.
  endedWindow = await assessment("ended", { status: AssessmentStatus.ACTIVE, startAt: at(-120 * MIN), endAt: at(-1 * MIN) });
  xExpiredWithAnswer = await attempt(endedWindow, "expired-answer", { startedAt: at(-90 * MIN), answer: "my written answer" });

  // Live window: one expired attempt, one running, one extended past its normal deadline, one already submitted.
  active = await assessment("active", { status: AssessmentStatus.ACTIVE, startAt: at(-120 * MIN), endAt: at(120 * MIN) });
  xExpiredNoAnswer = await attempt(active, "expired", { startedAt: at(-70 * MIN) });
  xRunning = await attempt(active, "running", { startedAt: at(-10 * MIN) });
  xExtended = await attempt(active, "extended", { startedAt: at(-70 * MIN), extensionSeconds: 30 * 60 });
  xSubmitted = await attempt(active, "submitted", { startedAt: at(-70 * MIN), status: AttemptStatus.SUBMITTED, submittedAt: at(-15 * MIN) });

  // Paused 20 minutes ago: the timer is frozen, so an attempt 10 minutes past its normal deadline still runs.
  paused = await assessment("paused", { status: AssessmentStatus.PAUSED, startAt: at(-120 * MIN), endAt: at(120 * MIN), pausedAt: at(-20 * MIN) });
  xPaused = await attempt(paused, "paused", { startedAt: at(-70 * MIN) });

  dueToOpen = await assessment("due", { status: AssessmentStatus.SCHEDULED, startAt: at(-1 * MIN), endAt: at(60 * MIN) });
  notYet = await assessment("future", { status: AssessmentStatus.SCHEDULED, startAt: at(60 * MIN), endAt: at(120 * MIN) });
});

afterAll(async () => {
  const assessmentIds = created.assessments;
  const entityIds = [...assessmentIds, ...created.attempts];
  await db.auditLog.deleteMany({ where: { entityId: { in: entityIds } } });
  await db.attemptResponse.deleteMany({ where: { assessmentId: { in: assessmentIds } } });
  await db.assessmentAttempt.deleteMany({ where: { id: { in: created.attempts } } });
  await db.assessmentCandidate.deleteMany({ where: { assessmentId: { in: assessmentIds } } });
  await db.assessment.deleteMany({ where: { id: { in: assessmentIds } } });
  await db.question.deleteMany({ where: { id: { in: created.questions } } });
  await db.course.deleteMany({ where: { id: { in: created.courses } } });
  await db.auditLog.deleteMany({ where: { actorId: { in: created.users } } });
  await db.user.deleteMany({ where: { id: { in: created.users } } });
  await db.job.deleteMany({ where: { type: { in: [ASSESSMENT_TIME_SWEEP_TYPE, PROCTORING_EVIDENCE_PURGE_TYPE] }, id: { notIn: [...created.jobsBefore] } } });
  const left = await Promise.all([db.assessment.count(), db.assessmentAttempt.count(), db.user.count({ where: { id: { in: created.users } } })]);
  console.log(`[mysql-observation] cleanup: assessments=${left[0]} attempts=${left[1]} users=${left[2]}`);
});

describe("worker on MySQL: scheduled assessment.time_sweep", () => {
  const log: JobLogEntry[] = [];

  it("the worker schedules this slot's sweep from database time, claims it and runs it to SUCCEEDED", async () => {
    const worker = new JobWorker({ store, log: (e) => log.push(e), workerId: `mysql-test-${RUN}`, checkEveryMs: 1_000, pollMs: 200 });
    const result = await worker.runUntilIdle();
    await worker.stop();
    // Two recurring jobs are due in a fresh database: this sweep and the proctoring snapshot purge (WP7).
    expect(result.claimed).toBe(2);
    const purges = await db.job.findMany({ where: { type: PROCTORING_EVIDENCE_PURGE_TYPE, id: { notIn: [...created.jobsBefore] } } });
    expect(purges).toHaveLength(1);
    expect(purges[0]).toMatchObject({ status: "SUCCEEDED", attempts: 1, leaseOwner: null, lastError: null });

    const jobs = await db.job.findMany({ where: { type: ASSESSMENT_TIME_SWEEP_TYPE, id: { notIn: [...created.jobsBefore] } } });
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job).toMatchObject({ status: "SUCCEEDED", attempts: 1, maxAttempts: 3, leaseOwner: null, lastError: null });
    expect(job.dedupeKey).toMatch(/^assessment\.time_sweep:\d{4}-\d\d-\d\dT\d\d:\d\d:(00|30)\.000Z$/);
    expect(job.dedupeKey).toBe(slotDedupeKey(ASSESSMENT_TIME_SWEEP_TYPE, slotStart(job.startedAt!, 30_000)));
    expect(log.map((e) => e.evt)).toEqual(expect.arrayContaining(["job_scheduled", "job.claimed", "assessment.time_sweep", "job.succeeded", "worker.stopped"]));
    const sweep = log.find((e) => e.evt === "assessment.time_sweep")!;
    expect(sweep.attemptsClosed).toBe(2);
    console.log(`[mysql-observation] sweep: ${JSON.stringify({ assessmentsDue: sweep.assessmentsDue, attemptsClosed: sweep.attemptsClosed, dedupeKey: job.dedupeKey })}`);
  });

  it("assessment statuses: due moves applied (system-audited); nothing else moved", async () => {
    expect(await statusOf(endedWindow.id)).toBe(AssessmentStatus.ENDED);
    expect(await statusOf(dueToOpen.id)).toBe(AssessmentStatus.ACTIVE);
    expect(await statusOf(notYet.id)).toBe(AssessmentStatus.SCHEDULED);
    expect(await statusOf(active.id)).toBe(AssessmentStatus.ACTIVE);
    expect(await statusOf(paused.id)).toBe(AssessmentStatus.PAUSED);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: AuditAction.ASSESSMENT_STATUS_CHANGED, entityId: endedWindow.id } });
    expect(audit.actorId).toBeNull();
    expect(audit.metadata).toEqual({ from: "ACTIVE", to: "ENDED", trigger: "system" });
    expect(await audits(AuditAction.ASSESSMENT_STATUS_CHANGED, dueToOpen.id)).toBe(1);
  });

  it("expired attempts: AUTO_SUBMITTED at their deadline, answers kept, evaluation status set; audited once", async () => {
    const withAnswer = await attemptRow(xExpiredWithAnswer.id);
    expect(withAnswer).toMatchObject({ status: AttemptStatus.AUTO_SUBMITTED, evaluationStatus: EvaluationStatus.PENDING });
    expect(withAnswer.submittedAt?.toISOString()).toBe(at(-30 * MIN).toISOString()); // started -90 min + 60 min
    const response = await db.attemptResponse.findFirstOrThrow({ where: { attemptId: xExpiredWithAnswer.id } });
    expect(response.textAnswer).toBe("my written answer");

    const noAnswer = await attemptRow(xExpiredNoAnswer.id);
    expect(noAnswer).toMatchObject({ status: AttemptStatus.AUTO_SUBMITTED, evaluationStatus: EvaluationStatus.COMPLETED });
    expect(noAnswer.submittedAt?.toISOString()).toBe(at(-10 * MIN).toISOString());
    for (const id of [xExpiredWithAnswer.id, xExpiredNoAnswer.id]) expect(await audits(AuditAction.ATTEMPT_AUTO_SUBMITTED, id)).toBe(1);
  });

  it("left alone: unexpired, extended and paused attempts keep running; a submitted attempt is untouched", async () => {
    for (const id of [xRunning.id, xExtended.id, xPaused.id]) {
      expect((await attemptRow(id)).status).toBe(AttemptStatus.IN_PROGRESS);
      expect(await audits(AuditAction.ATTEMPT_AUTO_SUBMITTED, id)).toBe(0);
    }
    const submitted = await attemptRow(xSubmitted.id);
    expect(submitted.status).toBe(AttemptStatus.SUBMITTED);
    expect(submitted.submittedAt?.toISOString()).toBe(xSubmitted.submittedAt?.toISOString());
  });

  it("idempotent: running the sweep again changes nothing and writes no new audit entries", async () => {
    const auditsBefore = await db.auditLog.count({ where: { entityId: { in: [...created.assessments, ...created.attempts] } } });
    const again: JobLogEntry[] = [];
    await assessmentTimeSweepHandler({ log: (e) => again.push(e) }).run(await sweepContext());
    expect(again[0]).toMatchObject({ attemptsClosed: 0 });
    expect(await db.auditLog.count({ where: { entityId: { in: [...created.assessments, ...created.attempts] } } })).toBe(auditsBefore);
    expect((await attemptRow(xRunning.id)).status).toBe(AttemptStatus.IN_PROGRESS);
  });

  it("concurrent sweeps close a newly expired attempt exactly once", async () => {
    const late = await attempt(active, "late", { startedAt: at(-61 * MIN) }); // expired a minute ago
    const logs: JobLogEntry[] = [];
    const handler = assessmentTimeSweepHandler({ log: (e) => logs.push(e) });
    await Promise.all([handler.run(await sweepContext()), handler.run(await sweepContext()), handler.run(await sweepContext())]);
    expect(logs.reduce((n, e) => n + Number(e.attemptsClosed), 0)).toBe(1);
    expect((await attemptRow(late.id)).status).toBe(AttemptStatus.AUTO_SUBMITTED);
    expect(await audits(AuditAction.ATTEMPT_AUTO_SUBMITTED, late.id)).toBe(1);
  });

  it("the same slot is not run twice: another worker in this slot schedules and claims nothing", async () => {
    const worker = new JobWorker({ store, log: () => {}, workerId: `mysql-test-${RUN}-b` });
    const result = await worker.runUntilIdle();
    await worker.stop();
    // Unless the 30 s slot boundary passed meanwhile, in which case exactly one new slot job ran.
    const jobs = await db.job.findMany({ where: { type: ASSESSMENT_TIME_SWEEP_TYPE, id: { notIn: [...created.jobsBefore] } }, orderBy: { createdAt: "asc" } });
    expect(result.claimed).toBe(jobs.length - 1);
    expect(jobs.every((j) => j.status === "SUCCEEDED")).toBe(true);
    expect(new Set(jobs.map((j) => j.dedupeKey)).size).toBe(jobs.length);
  });
});
