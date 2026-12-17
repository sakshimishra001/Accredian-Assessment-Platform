import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AssessmentStatus, Role } from "@/generated/prisma/enums";
import { ConflictError, ValidationError } from "@/lib/errors";
import { authenticateExamCredential } from "@/server/auth/exam-login";
import { validateSessionToken } from "@/server/auth/session";
import { db } from "@/server/db";
import { lockAttempt } from "@/server/services/attempt-lock";
import { terminateAttempt } from "@/server/services/attempt-termination";
import { createAssessment, publishAssessment, transitionAssessment } from "@/server/services/assessments";
import { getMyAttemptClock, saveResponses, startOrResumeAttempt, submitAttempt, type AttemptView, type ExamQuestion } from "@/server/services/attempts";
import { assignBatchToAssessment } from "@/server/services/candidates";
import { issueExamCredentials } from "@/server/services/exam-credentials";
import { getAttemptResult } from "@/server/services/results";
import { learnerOptionToken } from "@/server/security/option-tokens";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, createReadyPaper, hoursFromNow, mcqSingle, resetDatabase, shortAnswer, storedOptionIds } from "./helpers";

/*
 * Answers at the deadline. Every save and submit is judged by when it ARRIVED at the server (the exam
 * routes record it first thing). An answer that arrived before the attempt closed counts — also when
 * its request is processed only after another request (the clock poll, a proctoring event, a deadline
 * sweep, another tab) closed the attempt first. An answer that arrives after the close never counts:
 * there is no grace period. `clientSeq` keeps delayed or repeated requests from overwriting newer
 * answers, and a learner's own submit is final.
 *
 * "A request that arrived at X but is processed after the close" is reproduced by calling the service
 * with `now = X` after the attempt was closed — the order in which the real race happens.
 */

beforeEach(resetDatabase);
afterAll(() => db.$disconnect());

const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * 60_000);
const plusMs = (d: Date, ms: number) => new Date(d.getTime() + ms);

const byText = (view: AttemptView) =>
  Object.fromEntries(view.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === "group" ? i.children : [i])).map((q) => [q.text, q])) as Record<string, ExamQuestion>;
const answerRow = (attemptId: string, q: ExamQuestion) =>
  db.attemptResponse.findUnique({ where: { attemptId_assessmentQuestionId: { attemptId, assessmentQuestionId: q.assessmentQuestionId } }, select: { selectedOptionIds: true, textAnswer: true, clientSeq: true } });
/** A stored answer with its option ids shown as the attempt's option tokens (as the learner sent them). */
const answerAsSent = async (attemptId: string, q: ExamQuestion) => {
  const row = await answerRow(attemptId, q);
  return row && { ...row, selectedOptionIds: storedOptionIds(row.selectedOptionIds).map((id) => learnerOptionToken(attemptId, q.assessmentQuestionId, id)) };
};
const attemptRow = (id: string) => db.assessmentAttempt.findUniqueOrThrow({ where: { id }, select: { status: true, submittedAt: true, evaluationStatus: true } });

/**
 * A published MIXED assessment (randomised order): "Objective" — attempt any 2 of M1–M3 (2 marks,
 * −0.5 wrong); "Written" — "Explain.". One learner started at T; the attempt's deadline D = T + 60.
 */
async function scenario() {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id, {
    sections: [
      { title: "Objective", attemptRule: "ANY_N", attemptCount: 2, questions: [mcqSingle({ text: "M1" }), mcqSingle({ text: "M2" }), mcqSingle({ text: "M3" })] },
      { title: "Written", questions: [shortAnswer({ text: "Explain." })] },
    ],
  });
  const batch = await createBatchWithLearners(course.id, 1);
  const startAt = hoursFromNow(1);
  const assessment = await createAssessment(admin, assessmentInput(course.id, { type: "MIXED", paperId: paper.id, batchId: batch.id, startAt, endAt: at(startAt, 180), durationMinutes: 60, randomizeQuestions: true }));
  await publishAssessment(admin, assessment.id);
  await assignBatchToAssessment(admin, assessment.id, batch.id);
  const [cred] = await issueExamCredentials(admin, assessment.id);
  const T = at(startAt, 5);
  const login = await authenticateExamCredential(cred.learner.email, cred.code, {}, T);
  if (!login.ok) throw new Error(login.reason);
  const user = (await validateSessionToken(login.token, T))!;
  const view = await startOrResumeAttempt(user, T);
  const D = at(T, 60);
  const q = byText(view);
  /** Choose option `k` of question `text` with sequence number `seq` (the browser's clientSeq). */
  const choose = (text: string, k: number, seq?: number) => ({ assessmentQuestionId: q[text].assessmentQuestionId, selectedOptionIds: [q[text].options[k].id], ...(seq ? { clientSeq: seq } : {}) });
  /** Another request (here the clock poll) reaching the attempt after the deadline closes it. */
  const closeByClockPoll = () => getMyAttemptClock(user, view.attempt.id, plusMs(D, 1_000));
  return { admin, assessment, user, attemptId: view.attempt.id, T, D, q, choose, closeByClockPoll };
}

describe("answers at the deadline", () => {
  it("a save that arrived before the deadline is kept, even when another request closed the attempt first", async () => {
    const s = await scenario();
    await saveResponses(s.user, s.attemptId, { responses: [s.choose("M1", 1, 1)] }, at(s.T, 10));

    expect(await s.closeByClockPoll()).toMatchObject({ status: "AUTO_SUBMITTED" });
    // The delayed request: it arrived 0.5 s before the deadline and is processed now.
    const arrived = plusMs(s.D, -500);
    await expect(saveResponses(s.user, s.attemptId, { responses: [{ assessmentQuestionId: s.q["Explain."].assessmentQuestionId, textAnswer: "Last thoughts.", clientSeq: 1 }] }, arrived)).resolves.toMatchObject({ saved: 1, remainingSeconds: 0 });

    expect(await answerRow(s.attemptId, s.q["Explain."])).toMatchObject({ textAnswer: "Last thoughts." });
    // Still closed at its deadline; the evaluation status now reflects the written answer.
    expect(await attemptRow(s.attemptId)).toEqual({ status: "AUTO_SUBMITTED", submittedAt: s.D, evaluationStatus: "PENDING" });
  });

  it("a submit whose final answers arrived before the deadline records them in the closed attempt", async () => {
    const s = await scenario();
    await s.closeByClockPoll();
    const r = await submitAttempt(s.user, s.attemptId, { responses: [s.choose("M1", 1, 1), s.choose("M2", 1, 1)] }, plusMs(s.D, -200));
    expect(r).toMatchObject({ status: "AUTO_SUBMITTED", alreadySubmitted: true, lateAnswersIgnored: false, savedResponses: 2 });
    // Scored with them: both correct ("7" is option 1) in "any 2 of 3".
    expect((await getAttemptResult(s.admin, s.attemptId)).result).toMatchObject({ obtained: 4, counts: expect.objectContaining({ correct: 2 }) });
  });

  it("an answer that arrives after the deadline is never accepted — no grace period", async () => {
    const s = await scenario();
    await saveResponses(s.user, s.attemptId, { responses: [s.choose("M1", 1, 1)] }, at(s.T, 10));

    // Arriving exactly at the deadline, while the attempt is still open: it closes the attempt and is refused.
    await expect(saveResponses(s.user, s.attemptId, { responses: [s.choose("M2", 1, 1)] }, s.D)).rejects.toThrow(/Time is up/);
    // Arriving after the close: refused.
    await expect(saveResponses(s.user, s.attemptId, { responses: [s.choose("M3", 1, 1)] }, plusMs(s.D, 2_000))).rejects.toThrow(/already been submitted/);
    // A submit arriving late: reported as late answers, not stored.
    expect(await submitAttempt(s.user, s.attemptId, { responses: [s.choose("M3", 1, 1)] }, plusMs(s.D, 3_000))).toMatchObject({ alreadySubmitted: true, lateAnswersIgnored: true });

    expect(await answerRow(s.attemptId, s.q.M2)).toBeNull();
    expect(await answerRow(s.attemptId, s.q.M3)).toBeNull();
    expect(await answerRow(s.attemptId, s.q.M1)).toMatchObject({ clientSeq: 1 });
    expect(await attemptRow(s.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED", submittedAt: s.D });
  });

  it("a delayed older request can't overwrite a newer answer — neither before nor after the close", async () => {
    const s = await scenario();
    const newer = s.choose("M1", 2, 2);
    await saveResponses(s.user, s.attemptId, { responses: [newer] }, at(s.T, 20));
    // An older request (clientSeq 1) that the network delayed, processed while the attempt is open…
    expect(await saveResponses(s.user, s.attemptId, { responses: [s.choose("M1", 0, 1)] }, at(s.T, 19))).toMatchObject({ saved: 0, ignored: 1 });
    await s.closeByClockPoll();
    // …and one processed after the close (it arrived in time, but is still older).
    expect(await saveResponses(s.user, s.attemptId, { responses: [s.choose("M1", 1, 1)] }, plusMs(s.D, -100))).toMatchObject({ saved: 0, ignored: 1 });
    expect(await answerAsSent(s.attemptId, s.q.M1)).toMatchObject({ selectedOptionIds: newer.selectedOptionIds, clientSeq: 2 });
  });

  it("duplicate requests (a retry after a lost response) change nothing, and a retry after the deadline is refused without losing the answer", async () => {
    const s = await scenario();
    const answer = s.choose("M2", 1, 3);
    expect(await saveResponses(s.user, s.attemptId, { responses: [answer] }, at(s.T, 30))).toMatchObject({ saved: 1 });
    expect(await saveResponses(s.user, s.attemptId, { responses: [answer] }, at(s.T, 30.1))).toMatchObject({ saved: 0, ignored: 1 });
    await s.closeByClockPoll();
    await expect(saveResponses(s.user, s.attemptId, { responses: [answer] }, plusMs(s.D, 10_000))).rejects.toBeInstanceOf(ConflictError);
    expect(await answerAsSent(s.attemptId, s.q.M2)).toMatchObject({ selectedOptionIds: answer.selectedOptionIds, clientSeq: 3 });
  });

  it("the learner's own submit is final: a save that arrived earlier but is processed after it is refused", async () => {
    const s = await scenario();
    await submitAttempt(s.user, s.attemptId, { responses: [s.choose("M1", 1, 1)] }, at(s.T, 30));
    await expect(saveResponses(s.user, s.attemptId, { responses: [s.choose("M2", 1, 1)] }, at(s.T, 29))).rejects.toThrow(/already been submitted/);
    expect(await answerRow(s.attemptId, s.q.M2)).toBeNull();
    expect(await attemptRow(s.attemptId)).toMatchObject({ status: "SUBMITTED" });
  });

  it("not for a locked or terminated attempt: answers arriving after the lock or termination are refused", async () => {
    const locked = await scenario();
    await lockAttempt(locked.admin, { assessmentId: locked.assessment.id, attemptId: locked.attemptId, reason: "Suspicious activity" }, at(locked.T, 20));
    await locked.closeByClockPoll(); // the deadline then closes the locked attempt
    expect(await attemptRow(locked.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED" });
    await expect(saveResponses(locked.user, locked.attemptId, { responses: [locked.choose("M1", 1, 1)] }, at(locked.T, 25))).rejects.toBeInstanceOf(ConflictError);
    expect(await answerRow(locked.attemptId, locked.q.M1)).toBeNull();

    await resetDatabase();
    const ended = await scenario();
    await terminateAttempt(ended.admin, { assessmentId: ended.assessment.id, attemptId: ended.attemptId, reason: "Impersonation" }, at(ended.T, 20));
    await expect(saveResponses(ended.user, ended.attemptId, { responses: [ended.choose("M1", 1, 1)] }, at(ended.T, 19))).rejects.toThrow(/terminated/);
    expect(await answerRow(ended.attemptId, ended.q.M1)).toBeNull();
  });

  it("End now: an answer that arrived before End now is kept; one that arrived after it is refused", async () => {
    const s = await scenario();
    const endedAt = at(s.T, 10);
    await transitionAssessment(s.admin, s.assessment.id, AssessmentStatus.ENDED, endedAt);
    expect(await saveResponses(s.user, s.attemptId, { responses: [s.choose("M1", 1, 1)] }, plusMs(endedAt, -300))).toMatchObject({ saved: 1 });
    await expect(saveResponses(s.user, s.attemptId, { responses: [s.choose("M2", 1, 1)] }, plusMs(endedAt, 300))).rejects.toThrow(/already been submitted/);
    expect(await answerRow(s.attemptId, s.q.M1)).not.toBeNull();
    expect(await answerRow(s.attemptId, s.q.M2)).toBeNull();
    expect(await attemptRow(s.attemptId)).toMatchObject({ status: "AUTO_SUBMITTED", submittedAt: endedAt });
  });

  it("section limits still apply to answers recorded after the close", async () => {
    const s = await scenario();
    await saveResponses(s.user, s.attemptId, { responses: [s.choose("M1", 1, 1), s.choose("M2", 1, 1)] }, at(s.T, 10)); // "any 2": full
    await s.closeByClockPoll();
    await expect(saveResponses(s.user, s.attemptId, { responses: [s.choose("M3", 1, 1)] }, plusMs(s.D, -500))).rejects.toBeInstanceOf(ValidationError);
    expect(await answerRow(s.attemptId, s.q.M3)).toBeNull();
  });
});
