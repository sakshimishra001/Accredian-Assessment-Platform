import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AssessmentStatus, Role } from "@/generated/prisma/enums";
import { ConflictError } from "@/lib/errors";
import { AuditAction } from "@/server/audit";
import { authenticateExamCredential } from "@/server/auth/exam-login";
import { validateSessionToken, type SessionUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { extendAttempt } from "@/server/services/attempt-extension";
import { createAssessment, publishAssessment, syncTimeBasedStatuses, transitionAssessment } from "@/server/services/assessments";
import {
  closeExpiredAttempts,
  getMyAttemptClock,
  recordProctoringEvent,
  saveResponses,
  startOrResumeAttempt,
  submitAttempt,
  type AttemptView,
  type ExamQuestion,
} from "@/server/services/attempts";
import { assignBatchToAssessment } from "@/server/services/candidates";
import { issueExamCredentials } from "@/server/services/exam-credentials";
import { getAttemptResult } from "@/server/services/results";
import { learnerOptionToken } from "@/server/security/option-tokens";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, createReadyPaper, hoursFromNow, mcqSingle, resetDatabase, shortAnswer } from "./helpers";

/*
 * "End now" (the administrator ends an ACTIVE assessment immediately): every running attempt is
 * closed at once — AUTO_SUBMITTED with the answers saved so far, then scored and evaluated as usual —
 * in both timing modes, so a FULL_DURATION attempt (or one with extra time) can't run on. The window
 * ending on its own (system trigger) still lets FULL_DURATION attempts run their full duration.
 */

beforeEach(resetDatabase);
afterAll(() => db.$disconnect());

const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * 60_000);
const autoSubmitAudits = () => db.auditLog.count({ where: { action: AuditAction.ATTEMPT_AUTO_SUBMITTED } });
const attemptRow = (id: string) => db.assessmentAttempt.findUniqueOrThrow({ where: { id }, select: { status: true, submittedAt: true, evaluationStatus: true } });

/** Every question on screen (a case's parts included), by text. */
const byText = (view: AttemptView) =>
  Object.fromEntries(view.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === "group" ? i.children : [i])).map((q) => [q.text, q])) as Record<string, ExamQuestion>;
/** The correct option of `q`, as the attempt's option token (what the learner sends). */
const correct = async (attemptId: string, q: ExamQuestion) => {
  const row = await db.assessmentQuestion.findUniqueOrThrow({ where: { id: q.assessmentQuestionId }, select: { snapshot: true } });
  const id = (row.snapshot as unknown as { options: { id: string; isCorrect: boolean }[] }).options.find((o) => o.isCorrect)!.id;
  return learnerOptionToken(attemptId, q.assessmentQuestionId, id);
};

/**
 * A published MIXED assessment with randomised question order: Section 1 "attempt any 2 of 3" MCQs
 * (2 marks each, −0.5 for a wrong answer), Section 2 one written question. Window 90 minutes from
 * +1h; duration 60 minutes. Three learners. T = 50 minutes into the window, so an attempt started at
 * T has a FULL_DURATION deadline of T + 60 — after the window's end (startAt + 90).
 */
async function scenario(timingMode: "FULL_DURATION" | "WINDOW" = "FULL_DURATION") {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id, {
    sections: [
      { title: "Objective", attemptRule: "ANY_N", attemptCount: 2, questions: [mcqSingle({ text: "M1" }), mcqSingle({ text: "M2" }), mcqSingle({ text: "M3" })] },
      { title: "Written", questions: [shortAnswer({ text: "Explain." })] },
    ],
  });
  const batch = await createBatchWithLearners(course.id, 3);
  const startAt = hoursFromNow(1);
  const assessment = await createAssessment(
    admin,
    assessmentInput(course.id, { type: "MIXED", paperId: paper.id, batchId: batch.id, startAt, endAt: at(startAt, 90), durationMinutes: 60, timingMode, randomizeQuestions: true }),
  );
  await publishAssessment(admin, assessment.id);
  await assignBatchToAssessment(admin, assessment.id, batch.id);
  const issued = (await issueExamCredentials(admin, assessment.id)).sort((x, y) => x.learner.name.localeCompare(y.learner.name));
  const T = at(startAt, 50);
  async function signIn(i: number): Promise<SessionUser> {
    const r = await authenticateExamCredential(issued[i].learner.email, issued[i].code, {}, T);
    if (!r.ok) throw new Error(r.reason);
    return (await validateSessionToken(r.token, T))!;
  }
  /** Learner `i` signs in and starts; returns the session user, the attempt id and the questions by text. */
  async function start(i: number) {
    const user = await signIn(i);
    const view = await startOrResumeAttempt(user, T);
    return { user, attemptId: view.attempt.id, q: byText(view) };
  }
  const endNow = (minutes = 10) => transitionAssessment(admin, assessment.id, AssessmentStatus.ENDED, at(T, minutes));
  return { admin, assessment, startAt, T, signIn, start, endNow };
}

describe("End now", () => {
  it("closes running FULL_DURATION attempts at once, keeping and scoring the saved answers", async () => {
    const s = await scenario("FULL_DURATION");
    const a = await s.start(0); // answers both sections → needs an examiner
    const b = await s.start(1); // objective answers only → scored automatically
    const c = await s.signIn(2); // signed in, but hasn't started
    await saveResponses(a.user, a.attemptId, { responses: [{ assessmentQuestionId: a.q.M1.assessmentQuestionId, selectedOptionIds: [await correct(a.attemptId, a.q.M1)] }, { assessmentQuestionId: a.q["Explain."].assessmentQuestionId, textAnswer: "Because." }] }, at(s.T, 2));
    await saveResponses(b.user, b.attemptId, { responses: [{ assessmentQuestionId: b.q.M1.assessmentQuestionId, selectedOptionIds: [await correct(b.attemptId, b.q.M1)] }, { assessmentQuestionId: b.q.M2.assessmentQuestionId, selectedOptionIds: [await correct(b.attemptId, b.q.M2)] }] }, at(s.T, 3));

    const ended = await s.endNow(10);
    const endedAt = at(s.T, 10);
    expect(ended).toMatchObject({ status: "ENDED", endAt: endedAt });

    expect(await attemptRow(a.attemptId)).toEqual({ status: "AUTO_SUBMITTED", submittedAt: endedAt, evaluationStatus: "PENDING" });
    expect(await attemptRow(b.attemptId)).toEqual({ status: "AUTO_SUBMITTED", submittedAt: endedAt, evaluationStatus: "COMPLETED" });
    expect(await db.attemptResponse.count({ where: { attemptId: a.attemptId } })).toBe(2);
    // Scored as usual: 2 correct answers × 2 marks in "any 2 of 3".
    expect((await getAttemptResult(s.admin, b.attemptId)).result).toMatchObject({ obtained: 4, counts: expect.objectContaining({ correct: 2 }) });

    expect(await autoSubmitAudits()).toBe(2);
    const statusAudit = await db.auditLog.findFirstOrThrow({ where: { action: AuditAction.ASSESSMENT_STATUS_CHANGED, entityId: s.assessment.id }, orderBy: { createdAt: "desc" } });
    expect(statusAudit.metadata).toMatchObject({ from: "ACTIVE", to: "ENDED", trigger: "manual", closedAttempts: 2 });
    // Nothing runs on, and no one can start any more.
    expect(await db.assessmentAttempt.count({ where: { assessmentId: s.assessment.id, status: "IN_PROGRESS" } })).toBe(0);
    await expect(startOrResumeAttempt(c, at(s.T, 11))).rejects.toThrow(/isn’t open/);
  });

  it("after End now the attempt accepts nothing: saves, submits and proctoring events are refused or return the outcome", async () => {
    const s = await scenario("FULL_DURATION");
    const a = await s.start(0);
    await saveResponses(a.user, a.attemptId, { responses: [{ assessmentQuestionId: a.q.M1.assessmentQuestionId, selectedOptionIds: [a.q.M1.options[0].id] }] }, at(s.T, 1));
    await s.endNow(10);

    await expect(saveResponses(a.user, a.attemptId, { responses: [{ assessmentQuestionId: a.q.M2.assessmentQuestionId, selectedOptionIds: [a.q.M2.options[0].id] }] }, at(s.T, 11))).rejects.toThrow(/already been submitted/);
    const late = await submitAttempt(a.user, a.attemptId, { responses: [{ assessmentQuestionId: a.q.M3.assessmentQuestionId, selectedOptionIds: [a.q.M3.options[0].id] }] }, at(s.T, 12));
    expect(late).toMatchObject({ status: "AUTO_SUBMITTED", alreadySubmitted: true, savedResponses: 1 });
    await expect(recordProctoringEvent(a.user, a.attemptId, { eventType: "FOCUS_LOST", incidentId: "incident-after-end-1" }, at(s.T, 12))).rejects.toBeInstanceOf(ConflictError);
    expect(await getMyAttemptClock(a.user, a.attemptId, at(s.T, 13))).toMatchObject({ status: "AUTO_SUBMITTED" });
    // Only the answer saved before End now is kept.
    expect(await db.attemptResponse.findMany({ where: { attemptId: a.attemptId }, select: { assessmentQuestionId: true } })).toEqual([{ assessmentQuestionId: a.q.M1.assessmentQuestionId }]);
    expect(await attemptRow(a.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED", submittedAt: at(s.T, 10) });
  });

  it("WINDOW mode too, including a learner given extra time beyond the window", async () => {
    const s = await scenario("WINDOW");
    const a = await s.start(0);
    const b = await s.start(1);
    await extendAttempt(s.admin, { assessmentId: s.assessment.id, attemptId: b.attemptId, minutes: 30, reason: "Accessibility arrangement" }, at(s.T, 1));
    await s.endNow(10);
    for (const id of [a.attemptId, b.attemptId]) expect(await attemptRow(id)).toMatchObject({ status: "AUTO_SUBMITTED", submittedAt: at(s.T, 10) });
    await expect(saveResponses(b.user, b.attemptId, { responses: [{ assessmentQuestionId: b.q.M1.assessmentQuestionId, selectedOptionIds: [b.q.M1.options[0].id] }] }, at(s.T, 11))).rejects.toThrow(/already been submitted/);
  });

  it("an attempt already submitted is left as it is", async () => {
    const s = await scenario();
    const a = await s.start(0);
    await submitAttempt(a.user, a.attemptId, { responses: [] }, at(s.T, 4));
    await s.endNow(10);
    expect(await attemptRow(a.attemptId)).toMatchObject({ status: "SUBMITTED", submittedAt: at(s.T, 4) });
    expect(await autoSubmitAudits()).toBe(0);
  });

  it("repeated End now: the second request is refused and changes nothing", async () => {
    const s = await scenario();
    const a = await s.start(0);
    await s.endNow(10);
    const auditsAfterFirst = await db.auditLog.count();

    await expect(s.endNow(12)).rejects.toBeInstanceOf(ConflictError);
    expect(await attemptRow(a.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED", submittedAt: at(s.T, 10) });
    expect(await db.auditLog.count()).toBe(auditsAfterFirst);
    expect(await db.assessment.findUniqueOrThrow({ where: { id: s.assessment.id }, select: { endAt: true } })).toEqual({ endAt: at(s.T, 10) });
  });

  it("concurrent End now requests: exactly one succeeds and each attempt is closed once", async () => {
    const s = await scenario();
    const attempts = [await s.start(0), await s.start(1), await s.start(2)];

    const results = await Promise.allSettled([s.endNow(10), s.endNow(10), s.endNow(10)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((x) => x.status === "rejected")) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);

    for (const a of attempts) expect(await attemptRow(a.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED" });
    expect(await autoSubmitAudits()).toBe(3);
    const statusChanges = await db.auditLog.findMany({ where: { action: AuditAction.ASSESSMENT_STATUS_CHANGED, entityId: s.assessment.id }, select: { metadata: true } });
    expect(statusChanges.filter((c) => (c.metadata as { to?: string } | null)?.to === "ENDED")).toHaveLength(1);
  });

  it("End now racing a learner's submit and saves: the attempt ends exactly once, with only accepted answers stored", async () => {
    const s = await scenario();
    const a = await s.start(0);
    const b = await s.start(1);
    const answer = (l: typeof a, text: "M1" | "M2") => ({ assessmentQuestionId: l.q[text].assessmentQuestionId, selectedOptionIds: [l.q[text].options[1].id] });

    const [submitted, saved] = await Promise.allSettled([
      submitAttempt(a.user, a.attemptId, { responses: [answer(a, "M1")] }, at(s.T, 10)),
      saveResponses(b.user, b.attemptId, { responses: [answer(b, "M2")] }, at(s.T, 10)),
      s.endNow(10),
    ]);

    // Learner A: either their submit went first (SUBMITTED, answer kept) or End now did (AUTO_SUBMITTED,
    // the submit then reports the existing outcome without storing its answer). Closed once either way.
    const rowA = await attemptRow(a.attemptId);
    expect(["SUBMITTED", "AUTO_SUBMITTED"]).toContain(rowA.status);
    expect(submitted.status).toBe("fulfilled");
    const storedA = await db.attemptResponse.count({ where: { attemptId: a.attemptId } });
    expect(storedA).toBe(rowA.status === "SUBMITTED" ? 1 : 0);
    const closesA = await db.auditLog.count({ where: { entityId: a.attemptId, action: { in: [AuditAction.ATTEMPT_SUBMITTED, AuditAction.ATTEMPT_AUTO_SUBMITTED] } } });
    expect(closesA).toBe(1);

    // Learner B: the save either landed before End now (stored) or was refused (not stored).
    expect(await attemptRow(b.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED" });
    expect(await db.attemptResponse.count({ where: { attemptId: b.attemptId } })).toBe(saved.status === "fulfilled" ? 1 : 0);
  });

  it("a start racing End now is either refused or closed — never left running", async () => {
    const s = await scenario();
    const user = await s.signIn(0);
    await Promise.allSettled([startOrResumeAttempt(user, at(s.T, 10)), s.endNow(10)]);
    expect(await db.assessmentAttempt.count({ where: { assessmentId: s.assessment.id, status: "IN_PROGRESS" } })).toBe(0);
  });

  it("unchanged: when the window simply ends, FULL_DURATION attempts run their full duration and auto-submit at their own deadline", async () => {
    const s = await scenario("FULL_DURATION");
    const a = await s.start(0);
    const afterWindow = at(s.startAt, 95); // the window ended at +90; the attempt's deadline is T + 60 = +110
    await syncTimeBasedStatuses(afterWindow, s.assessment.id);
    expect(await db.assessment.findUniqueOrThrow({ where: { id: s.assessment.id }, select: { status: true } })).toEqual({ status: "ENDED" });
    expect(await attemptRow(a.attemptId)).toMatchObject({ status: "IN_PROGRESS" });
    await expect(saveResponses(a.user, a.attemptId, { responses: [{ assessmentQuestionId: a.q.M1.assessmentQuestionId, selectedOptionIds: [a.q.M1.options[0].id] }] }, afterWindow)).resolves.toMatchObject({ saved: 1 });

    await closeExpiredAttempts(at(s.T, 61), s.assessment.id);
    expect(await attemptRow(a.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED", submittedAt: at(s.T, 60) });
  });
});
