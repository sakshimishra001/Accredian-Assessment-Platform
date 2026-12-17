import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Role } from "@/generated/prisma/enums";
import { AuditAction } from "@/server/audit";
import { authenticateExamCredential } from "@/server/auth/exam-login";
import { validateSessionToken, type SessionUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { extendAttempt } from "@/server/services/attempt-extension";
import { lockAttempt } from "@/server/services/attempt-lock";
import { createAssessment, publishAssessment } from "@/server/services/assessments";
import { getMyAttemptClock, saveResponses, startOrResumeAttempt, submitAttempt, type AttemptView, type ExamQuestion } from "@/server/services/attempts";
import { assignBatchToAssessment } from "@/server/services/candidates";
import { issueExamCredentials } from "@/server/services/exam-credentials";
import { learnerOptionToken } from "@/server/security/option-tokens";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, createReadyPaper, hoursFromNow, mcqSingle, resetDatabase, shortAnswer, storedOptionIds } from "./helpers";

/*
 * Concurrency of start/resume, submit, saves and the staff actions that change a running attempt.
 * Every decision about a running attempt is taken on its state read AFTER its row lock, so whichever
 * request wins, the outcome is consistent: one attempt per start, one finalisation per attempt, and no
 * decision on a stale copy (a proctor lock, an extension or a submit committed a moment earlier is
 * always seen). Races are run on several learners at once; each checks an invariant that holds for
 * every interleaving — and that a read-before-lock decision could break.
 */

beforeEach(resetDatabase);
afterAll(() => db.$disconnect());

const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * 60_000);
const plusMs = (d: Date, ms: number) => new Date(d.getTime() + ms);
const byText = (view: AttemptView) =>
  Object.fromEntries(view.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === "group" ? i.children : [i])).map((q) => [q.text, q])) as Record<string, ExamQuestion>;
const order = (view: AttemptView) => view.sections.map((s) => s.items.map((i) => (i.kind === "group" ? i.id : i.assessmentQuestionId)));
const audits = (action: string, entityId?: string) => db.auditLog.count({ where: { action, ...(entityId ? { entityId } : {}) } });

/**
 * A published MIXED assessment with randomised order: "Objective" — attempt any 2 of M1–M4;
 * "Written" — "Explain.". `learners` learners; T inside the window; deadline D = T + 60 for an
 * attempt started at T.
 */
async function scenario(opts: { learners?: number; maxAttempts?: number } = {}) {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id, {
    sections: [
      { title: "Objective", attemptRule: "ANY_N", attemptCount: 2, questions: ["M1", "M2", "M3", "M4"].map((text) => mcqSingle({ text })) },
      { title: "Written", questions: [shortAnswer({ text: "Explain." })] },
    ],
  });
  const batch = await createBatchWithLearners(course.id, opts.learners ?? 1);
  const startAt = hoursFromNow(1);
  const assessment = await createAssessment(
    admin,
    assessmentInput(course.id, { type: "MIXED", paperId: paper.id, batchId: batch.id, startAt, endAt: at(startAt, 180), durationMinutes: 60, maxAttempts: opts.maxAttempts ?? 1, randomizeQuestions: true }),
  );
  await publishAssessment(admin, assessment.id);
  await assignBatchToAssessment(admin, assessment.id, batch.id);
  const issued = await issueExamCredentials(admin, assessment.id);
  const T = at(startAt, 5);
  const D = at(T, 60);
  async function signIn(i: number, now = T): Promise<SessionUser> {
    const r = await authenticateExamCredential(issued[i].learner.email, issued[i].code, {}, now);
    if (!r.ok) throw new Error(r.reason);
    return (await validateSessionToken(r.token, now))!;
  }
  async function start(i: number) {
    const user = await signIn(i);
    const view = await startOrResumeAttempt(user, T);
    return { user, attemptId: view.attempt.id, q: byText(view), view };
  }
  const learners = Array.from({ length: opts.learners ?? 1 }, (_, i) => i);
  return { admin, assessment, T, D, signIn, start, learners };
}

describe("start and resume", () => {
  it("simultaneous starts create exactly one attempt, and every caller gets it", async () => {
    const s = await scenario();
    const user = await s.signIn(0);
    const views = await Promise.all(Array.from({ length: 5 }, () => startOrResumeAttempt(user, s.T)));
    expect(new Set(views.map((v) => v.attempt.id)).size).toBe(1);
    expect(await db.assessmentAttempt.count()).toBe(1);
    expect(await audits(AuditAction.ATTEMPT_STARTED)).toBe(1);
  });

  it("with a second attempt allowed, simultaneous starts after the first was submitted create exactly one new attempt", async () => {
    const s = await scenario({ maxAttempts: 2 });
    const first = await s.start(0);
    await submitAttempt(first.user, first.attemptId, { responses: [] }, at(s.T, 10));
    const views = await Promise.all(Array.from({ length: 4 }, () => startOrResumeAttempt(first.user, at(s.T, 11))));
    expect(new Set(views.map((v) => v.attempt.id)).size).toBe(1);
    expect(views[0].attempt).toMatchObject({ attemptNumber: 2, status: "IN_PROGRESS" });
    expect((await db.assessmentAttempt.findMany({ orderBy: { attemptNumber: "asc" }, select: { attemptNumber: true, status: true } })).map((a) => [a.attemptNumber, a.status])).toEqual([
      [1, "SUBMITTED"],
      [2, "IN_PROGRESS"],
    ]);
  });

  it("simultaneous resumes from two sign-ins (two tabs or devices) return the same attempt in the same question order", async () => {
    const s = await scenario();
    const first = await s.start(0);
    const [a, b] = await Promise.all([s.signIn(0, at(s.T, 2)), s.signIn(0, at(s.T, 2))]);
    const [va, vb] = await Promise.all([startOrResumeAttempt(a, at(s.T, 3)), startOrResumeAttempt(b, at(s.T, 3))]);
    expect([va.attempt.id, vb.attempt.id]).toEqual([first.attemptId, first.attemptId]);
    expect(order(va)).toEqual(order(first.view));
    expect(order(vb)).toEqual(order(first.view));
  });

  it("D2: a resume racing the learner's own submit after the deadline never rewrites the submitted attempt", async () => {
    const s = await scenario({ learners: 6 });
    const runs = await Promise.all(
      s.learners.map(async (i) => {
        const l = await s.start(i);
        // The submit arrived just before the deadline; a resume (another tab) just after it.
        const [submitted] = await Promise.allSettled([submitAttempt(l.user, l.attemptId, { responses: [] }, plusMs(s.D, -1_000)), startOrResumeAttempt(l.user, plusMs(s.D, 1_000))]);
        return { l, submitted };
      }),
    );
    for (const { l, submitted } of runs) {
      expect(submitted.status).toBe("fulfilled");
      const outcome = (submitted as PromiseFulfilledResult<Awaited<ReturnType<typeof submitAttempt>>>).value;
      const row = await db.assessmentAttempt.findUniqueOrThrow({ where: { id: l.attemptId }, select: { status: true } });
      // Exactly one finalisation, and what the submit reported is what is stored.
      expect(row.status).toBe(outcome.status);
      const closes = (await audits(AuditAction.ATTEMPT_SUBMITTED, l.attemptId)) + (await audits(AuditAction.ATTEMPT_AUTO_SUBMITTED, l.attemptId));
      expect(closes).toBe(1);
    }
  }, 60_000); // six learners racing at once: more than the default 20 s on a loaded machine
});

describe("submit", () => {
  it("concurrent submits finalise the attempt exactly once, with the winner's answers only", async () => {
    const s = await scenario();
    const l = await s.start(0);
    const options = l.q.M1.options;
    const results = await Promise.all(options.map((o) => submitAttempt(l.user, l.attemptId, { responses: [{ assessmentQuestionId: l.q.M1.assessmentQuestionId, selectedOptionIds: [o.id] }] }, at(s.T, 20))));
    const winners = results.map((r, i) => ({ r, i })).filter((x) => !x.r.alreadySubmitted);
    expect(winners).toHaveLength(1);
    expect(results.every((r) => r.status === "SUBMITTED")).toBe(true);
    expect(await audits(AuditAction.ATTEMPT_SUBMITTED, l.attemptId)).toBe(1);
    // Stored as the option id; compared as the token the winning submit sent.
    const stored = await db.attemptResponse.findMany({ where: { attemptId: l.attemptId }, select: { selectedOptionIds: true } });
    expect(stored.map((r) => storedOptionIds(r.selectedOptionIds).map((id) => learnerOptionToken(l.attemptId, l.q.M1.assessmentQuestionId, id)))).toEqual([[options[winners[0].i].id]]);
  });

  it("mixed saves and a submit: each save either lands before the submit (kept) or is refused — nothing is written after it", async () => {
    const s = await scenario();
    const l = await s.start(0);
    const save = (text: string, k: number) => saveResponses(l.user, l.attemptId, { responses: [{ assessmentQuestionId: l.q[text].assessmentQuestionId, selectedOptionIds: [l.q[text].options[k].id], clientSeq: 1 }] }, at(s.T, 20));
    const writeText = saveResponses(l.user, l.attemptId, { responses: [{ assessmentQuestionId: l.q["Explain."].assessmentQuestionId, textAnswer: "Concurrent.", clientSeq: 1 }] }, at(s.T, 20));
    const [m1, m2, submitted, text] = await Promise.allSettled([save("M1", 1), save("M2", 1), submitAttempt(l.user, l.attemptId, { responses: [] }, at(s.T, 20)), writeText]);

    expect(submitted).toMatchObject({ status: "fulfilled", value: { status: "SUBMITTED", alreadySubmitted: false } });
    const stored = new Set((await db.attemptResponse.findMany({ where: { attemptId: l.attemptId }, select: { assessmentQuestionId: true } })).map((r) => r.assessmentQuestionId));
    expect(stored.has(l.q.M1.assessmentQuestionId)).toBe(m1.status === "fulfilled");
    expect(stored.has(l.q.M2.assessmentQuestionId)).toBe(m2.status === "fulfilled");
    expect(stored.has(l.q["Explain."].assessmentQuestionId)).toBe(text.status === "fulfilled");
    // The submit reports exactly what was stored before it closed the attempt.
    expect((submitted as PromiseFulfilledResult<Awaited<ReturnType<typeof submitAttempt>>>).value.savedResponses).toBe(stored.size);
    expect(await audits(AuditAction.ATTEMPT_SUBMITTED, l.attemptId)).toBe(1);
  });

  it("D1: a proctor lock racing a submit — a locked attempt is never also submitted", async () => {
    const s = await scenario({ learners: 6 });
    await Promise.all(
      s.learners.map(async (i) => {
        const l = await s.start(i);
        await Promise.allSettled([lockAttempt(s.admin, { assessmentId: s.assessment.id, attemptId: l.attemptId, reason: "Suspicious activity" }, at(s.T, 10)), submitAttempt(l.user, l.attemptId, { responses: [] }, at(s.T, 10))]);
        const row = await db.assessmentAttempt.findUniqueOrThrow({ where: { id: l.attemptId }, select: { status: true, lockedAt: true } });
        // Either the submit went first (submitted, not locked) or the lock did (locked, still in progress).
        if (row.status === "SUBMITTED") expect(row.lockedAt).toBeNull();
        else expect(row).toMatchObject({ status: "IN_PROGRESS", lockedAt: at(s.T, 10) });
      }),
    );
  }, 60_000);

  it("an extension racing the clock poll at the old deadline is never undone by a stale auto-submit", async () => {
    const s = await scenario({ learners: 6 });
    await Promise.all(
      s.learners.map(async (i) => {
        const l = await s.start(i);
        const [extended] = await Promise.allSettled([
          extendAttempt(s.admin, { assessmentId: s.assessment.id, attemptId: l.attemptId, minutes: 10, reason: "Connection trouble" }, plusMs(s.D, -60_000)),
          getMyAttemptClock(l.user, l.attemptId, plusMs(s.D, 30_000)),
        ]);
        const row = await db.assessmentAttempt.findUniqueOrThrow({ where: { id: l.attemptId }, select: { status: true } });
        // Granted ⇒ the attempt runs on (its new deadline is D + 10 min); otherwise the poll closed it first.
        expect(row.status).toBe(extended.status === "fulfilled" ? "IN_PROGRESS" : "AUTO_SUBMITTED");
      }),
    );
  }, 60_000);
});
