import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AssessmentStatus, Role, UserStatus } from "@/generated/prisma/enums";
import { AuditAction, recordAudit } from "@/server/audit";
import type { SessionUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { createAssessment, publishAssessmentForBatch } from "@/server/services/assessments";
import { startOrResumeAttempt, submitAttempt } from "@/server/services/attempts";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, createReadyPaper, createUser, hoursFromNow, mcqSingle, resetDatabase } from "./helpers";

/*
 * Many learners pressing Start at the moment the exam opens (both databases; written for the MySQL
 * exam-start concurrency failure: "Unable to start a transaction in the given time").
 *
 * The assessment is still stored SCHEDULED when the burst arrives, so the very first requests also
 * move it to ACTIVE (syncTimeBasedStatuses). Every learner must get exactly one attempt; the status
 * must change exactly once; nobody may start before the opening time; an unassigned or disabled
 * learner in the same burst is still refused.
 */

const at = (d: Date, ms: number) => new Date(d.getTime() + ms);

beforeEach(resetDatabase);
afterAll(() => db.$disconnect());

async function scheduledExam(learners: number, maxAttempts = 1) {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id, { sections: [{ questions: [mcqSingle({ text: "Q1" }), mcqSingle({ text: "Q2" })] }] });
  const batch = await createBatchWithLearners(course.id, learners);
  const startAt = hoursFromNow(1);
  const a = await createAssessment(admin, assessmentInput(course.id, { name: "Opening burst", paperId: paper.id, batchId: batch.id, startAt, endAt: at(startAt, 3 * 3_600_000), durationMinutes: 60, maxAttempts }));
  await publishAssessmentForBatch(admin, a.id);
  const stored = await db.assessment.findUniqueOrThrow({ where: { id: a.id }, select: { status: true } });
  expect(stored.status).toBe(AssessmentStatus.SCHEDULED);
  const users = await db.user.findMany({ where: { batchMemberships: { some: { batchId: batch.id } } }, orderBy: { name: "asc" } });
  const actors: (SessionUser & { assessmentId: string })[] = users.map((u) => ({ id: u.id, email: u.email, name: u.name, role: Role.LEARNER, assessmentId: a.id }));
  return { assessmentId: a.id, startAt, actors };
}

/** The automatic (time-driven) status changes recorded for an assessment. */
async function systemStatusChanges(assessmentId: string) {
  const rows = await db.auditLog.findMany({ where: { action: AuditAction.ASSESSMENT_STATUS_CHANGED, entityId: assessmentId } });
  return rows.filter((r) => (r.metadata as { trigger?: string } | null)?.trigger === "system");
}

type Outcome = { ok: true; ms: number } | { ok: false; ms: number; error: string };

/** Fire every start at once; never throws — each outcome and its duration is recorded. */
async function burst(actors: (SessionUser & { assessmentId: string })[], now: Date) {
  const t0 = performance.now();
  const outcomes = await Promise.all(
    actors.map(async (actor): Promise<Outcome> => {
      const s = performance.now();
      try {
        await startOrResumeAttempt(actor, now);
        return { ok: true, ms: performance.now() - s };
      } catch (err) {
        return { ok: false, ms: performance.now() - s, error: err instanceof Error ? err.message.split("\n").filter(Boolean).pop()! : String(err) };
      }
    }),
  );
  return { outcomes, totalMs: performance.now() - t0 };
}

function report(n: number, r: Awaited<ReturnType<typeof burst>>) {
  const ms = r.outcomes.map((o) => o.ms).sort((x, y) => x - y);
  const failures = r.outcomes.filter((o): o is Extract<Outcome, { ok: false }> => !o.ok);
  const summary = {
    learners: n,
    started: r.outcomes.length - failures.length,
    failed: failures.length,
    transactionTimeouts: failures.filter((f) => /Unable to start a transaction|timed out|timeout/i.test(f.error)).length,
    totalMs: Math.round(r.totalMs),
    p50Ms: Math.round(ms[Math.floor(ms.length / 2)]),
    p95Ms: Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))]),
    maxMs: Math.round(ms[ms.length - 1]),
    errors: [...new Set(failures.map((f) => f.error))],
  };
  console.info(`[exam-start burst] ${JSON.stringify(summary)}`);
  return summary;
}

describe("many learners start the same exam at its opening time", () => {
  it.each([50, 80, 100, 200])(
    "%i learners: every one starts exactly one attempt; the exam opens exactly once",
    async (n) => {
      const w = await scheduledExam(n);
      const r = report(n, await burst(w.actors, at(w.startAt, 1_000)));
      expect(r.errors).toEqual([]);
      expect(r.started).toBe(n);

      const attempts = await db.assessmentAttempt.findMany({ where: { assessmentId: w.assessmentId }, select: { learnerId: true, attemptNumber: true } });
      expect(attempts).toHaveLength(n);
      expect(new Set(attempts.map((x) => x.learnerId)).size).toBe(n);
      expect(attempts.every((x) => x.attemptNumber === 1)).toBe(true);

      const exam = await db.assessment.findUniqueOrThrow({ where: { id: w.assessmentId }, select: { status: true } });
      expect(exam.status).toBe(AssessmentStatus.ACTIVE);
      // Publishing wrote its own (manual) DRAFT → SCHEDULED entry; the opening is the one system entry.
      const opened = await systemStatusChanges(w.assessmentId);
      expect(opened).toHaveLength(1);
      expect(opened[0].metadata).toMatchObject({ from: AssessmentStatus.SCHEDULED, to: AssessmentStatus.ACTIVE, trigger: "system" });
      expect(await db.auditLog.count({ where: { action: AuditAction.ATTEMPT_STARTED } })).toBe(n);
    },
    240_000,
  );

  it("the same learners pressing Start twice at once still get one attempt each", async () => {
    const w = await scheduledExam(30);
    const r = report(60, await burst([...w.actors, ...w.actors], at(w.startAt, 1_000)));
    expect(r.errors).toEqual([]);
    const attempts = await db.assessmentAttempt.findMany({ where: { assessmentId: w.assessmentId }, select: { learnerId: true } });
    expect(attempts).toHaveLength(30);
    expect(new Set(attempts.map((x) => x.learnerId)).size).toBe(30);
  }, 240_000);

  it("a burst one second before the opening time starts nobody and leaves the exam SCHEDULED", async () => {
    const w = await scheduledExam(50);
    const r = await burst(w.actors, at(w.startAt, -1_000));
    expect(r.outcomes.every((o) => !o.ok && /isn’t open/.test(o.error))).toBe(true);
    expect(await db.assessmentAttempt.count({ where: { assessmentId: w.assessmentId } })).toBe(0);
    expect((await db.assessment.findUniqueOrThrow({ where: { id: w.assessmentId }, select: { status: true } })).status).toBe(AssessmentStatus.SCHEDULED);
    expect(await systemStatusChanges(w.assessmentId)).toHaveLength(0);
  }, 240_000);

  it("eligibility still applies inside the burst: an unassigned and a disabled learner are refused", async () => {
    const w = await scheduledExam(40);
    const outsider = await createUser({ role: Role.LEARNER, name: "Not assigned" });
    const disabled = w.actors[0];
    await db.user.update({ where: { id: disabled.id }, data: { status: UserStatus.DISABLED } });
    const intruder = { id: outsider.id, email: outsider.email, name: outsider.name, role: Role.LEARNER, assessmentId: w.assessmentId };
    const r = await burst([intruder, ...w.actors], at(w.startAt, 1_000));
    expect(r.outcomes[0]).toMatchObject({ ok: false, error: "You are not assigned to this assessment." });
    expect(r.outcomes[1]).toMatchObject({ ok: false, error: expect.stringMatching(/disabled/) });
    expect(r.outcomes.slice(2).every((o) => o.ok)).toBe(true);
    const attempts = await db.assessmentAttempt.findMany({ where: { assessmentId: w.assessmentId }, select: { learnerId: true } });
    expect(attempts).toHaveLength(39);
    expect(attempts.some((x) => x.learnerId === outsider.id || x.learnerId === disabled.id)).toBe(false);
    const started = await db.auditLog.findMany({ where: { action: AuditAction.ATTEMPT_STARTED }, select: { actorId: true } });
    expect(started).toHaveLength(39);
    expect(started.some((x) => x.actorId === outsider.id || x.actorId === disabled.id)).toBe(false);
  }, 240_000);
});

describe("start audit entries", () => {
  it("one complete ATTEMPT_STARTED entry per attempt: id, time, actor, action, entity and metadata", async () => {
    const w = await scheduledExam(20);
    const before = Date.now();
    const r = await burst(w.actors, at(w.startAt, 1_000));
    expect(r.outcomes.every((o) => o.ok)).toBe(true);
    const attempts = await db.assessmentAttempt.findMany({ where: { assessmentId: w.assessmentId }, select: { id: true, learnerId: true, attemptNumber: true, deadlineAt: true } });
    const audits = await db.auditLog.findMany({ where: { action: AuditAction.ATTEMPT_STARTED } });
    expect(audits).toHaveLength(20);
    expect(new Set(audits.map((a) => a.id)).size).toBe(20);
    for (const attempt of attempts) {
      const entry = audits.filter((a) => a.entityId === attempt.id);
      expect(entry).toHaveLength(1);
      expect(entry[0]).toMatchObject({
        actorId: attempt.learnerId,
        action: AuditAction.ATTEMPT_STARTED,
        entityType: "AssessmentAttempt",
        ipAddress: null,
        metadata: { assessmentId: w.assessmentId, attemptNumber: attempt.attemptNumber, deadlineAt: attempt.deadlineAt.toISOString() },
      });
      expect(entry[0].id).toMatch(/^c[a-z0-9]{24}$/); // cuid, as before
      expect(entry[0].createdAt.getTime()).toBeGreaterThanOrEqual(before - 1_000);
      expect(entry[0].createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    }
  }, 240_000);

  it("an audit entry is written with its transaction: rolled back together, committed together", async () => {
    const entry = { actorId: null, action: AuditAction.ATTEMPT_STARTED, entityType: "AssessmentAttempt", entityId: "rollback-probe", metadata: { probe: true } };
    await expect(
      db.$transaction(async (tx) => {
        await recordAudit(entry, tx);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await db.auditLog.count({ where: { entityId: "rollback-probe" } })).toBe(0);
    await db.$transaction((tx) => recordAudit(entry, tx));
    expect(await db.auditLog.findMany({ where: { entityId: "rollback-probe" }, select: { metadata: true } })).toEqual([{ metadata: { probe: true } }]);
  });
});

describe("attempt limits, numbering and resume under concurrent starts", () => {
  /** Start, then submit, the learner's first attempt. */
  async function firstAttemptSubmitted(actor: SessionUser & { assessmentId: string }, now: Date) {
    const view = await startOrResumeAttempt(actor, now);
    await submitAttempt(actor, view.attempt.id, {}, at(now, 1_000));
    return view.attempt.id;
  }

  it("resume: pressing Start again (alone or several at once) returns the running attempt", async () => {
    const w = await scheduledExam(10);
    const now = at(w.startAt, 1_000);
    const first = await Promise.all(w.actors.map((a) => startOrResumeAttempt(a, now)));
    const again = await Promise.all([...w.actors, ...w.actors].map((a) => startOrResumeAttempt(a, at(now, 5_000))));
    again.forEach((v, i) => expect(v.attempt.id).toBe(first[i % 10].attempt.id));
    expect(await db.assessmentAttempt.count({ where: { assessmentId: w.assessmentId } })).toBe(10);
    expect(await db.auditLog.count({ where: { action: AuditAction.ATTEMPT_STARTED } })).toBe(10);
  }, 240_000);

  it("maxAttempts 2: after submitting, two tabs starting at once create exactly one attempt number 2", async () => {
    const w = await scheduledExam(10, 2);
    const now = at(w.startAt, 1_000);
    for (const a of w.actors) await firstAttemptSubmitted(a, now);
    const r = await burst([...w.actors, ...w.actors], at(now, 10_000));
    expect(r.outcomes.every((o) => o.ok)).toBe(true);
    const attempts = await db.assessmentAttempt.findMany({ where: { assessmentId: w.assessmentId }, select: { learnerId: true, attemptNumber: true } });
    expect(attempts).toHaveLength(20);
    for (const a of w.actors) expect(attempts.filter((x) => x.learnerId === a.id).map((x) => x.attemptNumber).sort()).toEqual([1, 2]);
  }, 240_000);

  it("the limit holds: maxAttempts 1 after submitting, and maxAttempts 2 after two, are refused (also at once)", async () => {
    const one = await scheduledExam(5, 1);
    const now = at(one.startAt, 1_000);
    for (const a of one.actors) await firstAttemptSubmitted(a, now);
    const r1 = await burst([...one.actors, ...one.actors], at(now, 10_000));
    expect(r1.outcomes.every((o) => !o.ok && o.error === "You have already taken this assessment.")).toBe(true);
    expect(await db.assessmentAttempt.count({ where: { assessmentId: one.assessmentId } })).toBe(5);

    const two = await scheduledExam(5, 2);
    const now2 = at(two.startAt, 1_000);
    for (const a of two.actors) {
      await firstAttemptSubmitted(a, now2);
      await firstAttemptSubmitted(a, at(now2, 2_000));
    }
    const r2 = await burst([...two.actors, ...two.actors], at(now2, 10_000));
    expect(r2.outcomes.every((o) => !o.ok && o.error === "You have used all 2 attempts.")).toBe(true);
    expect(await db.assessmentAttempt.count({ where: { assessmentId: two.assessmentId } })).toBe(10);
  }, 240_000);
});
