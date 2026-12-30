import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AttemptStatus, Role } from "@/generated/prisma/enums";
import { ConflictError } from "@/lib/errors";
import type { SessionUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { AuditAction } from "@/server/audit";
import { createAssessment, publishAssessmentForBatch } from "@/server/services/assessments";
import { getMyAttempt, getMyExamOverview, saveResponses, startOrResumeAttempt, submitAttempt } from "@/server/services/attempts";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, createReadyPaper, hoursFromNow, mcqSingle, resetDatabase, shortAnswer, storedOptionIds } from "./helpers";
import { learnerOptionToken } from "@/server/security/option-tokens";

/*
 * P0: submission delays and lost answers (internal test, 24 learners). The attempt service against a
 * real MySQL database: real transactions, the attempt row lock and the connection pool, with
 * many learners saving and submitting at once. No confirmed answer may be lost, an attempt is
 * submitted exactly once, and nothing is written to an attempt after it is closed.
 */

beforeEach(resetDatabase);
afterAll(() => db.$disconnect());

const QUESTIONS = 20;
const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * 60_000);

/** A published OBJECTIVE + written assessment for `learners` learners; T is inside the window. */
async function world(learners: number) {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id, {
    sections: [{ questions: [...Array.from({ length: QUESTIONS - 1 }, (_, i) => mcqSingle({ text: `MCQ ${i + 1}` })), shortAnswer({ text: "Explain." })] }],
  });
  const batch = await createBatchWithLearners(course.id, learners);
  const startAt = hoursFromNow(1);
  const a = await createAssessment(admin, assessmentInput(course.id, { name: "Load", type: "MIXED", paperId: paper.id, batchId: batch.id, startAt, endAt: at(startAt, 180), durationMinutes: 60 }));
  await publishAssessmentForBatch(admin, a.id);
  const T = at(startAt, 5);
  const users = await db.user.findMany({ where: { batchMemberships: { some: { batchId: batch.id } } }, orderBy: { name: "asc" } });
  const actors: (SessionUser & { assessmentId: string })[] = users.map((u) => ({ id: u.id, email: u.email, name: u.name, role: Role.LEARNER, assessmentId: a.id }));
  return { admin, assessment: a, actors, T };
}

/** The learner's answer to every question (option index `pick`), with clientSeq `seq`. */
function answers(view: Awaited<ReturnType<typeof startOrResumeAttempt>>, pick: number, seq: number) {
  return view.sections.flatMap((s) =>
    s.items.flatMap((i) => (i.kind === "group" ? i.children : [i])).map((q) =>
      q.options.length
        ? { assessmentQuestionId: q.assessmentQuestionId, selectedOptionIds: [q.options[pick % q.options.length].id], textAnswer: null, markedForReview: false, clientSeq: seq }
        : { assessmentQuestionId: q.assessmentQuestionId, selectedOptionIds: [], textAnswer: `answer ${pick}`, markedForReview: false, clientSeq: seq },
    ),
  );
}

const percentile = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

describe("autosave against the database", () => {
  it("a save mixing new, changed and stale answers writes exactly the newer ones (bulk path)", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    const all = answers(view, 0, 1);
    expect(await saveResponses(learner, view.attempt.id, { responses: all.slice(0, 10) }, w.T)).toMatchObject({ saved: 10, ignored: 0 });
    // 5 changed (seq 2), 5 stale repeats (seq 1), 10 new.
    const changed = answers(view, 1, 2).slice(0, 5);
    const r = await saveResponses(learner, view.attempt.id, { responses: [...changed, ...all.slice(5, 10), ...all.slice(10)] }, w.T);
    expect(r).toMatchObject({ saved: 15, ignored: 5 });
    const rows = await db.attemptResponse.findMany({ where: { attemptId: view.attempt.id } });
    expect(rows).toHaveLength(QUESTIONS);
    // Stored as option ids; compared as the attempt's tokens the learner sent.
    const asSent = (row: { assessmentQuestionId: string; selectedOptionIds: unknown }) => ({ ...row, selectedOptionIds: storedOptionIds(row.selectedOptionIds).map((id) => learnerOptionToken(view.attempt.id, row.assessmentQuestionId, id)) });
    for (const c of changed) expect(asSent(rows.find((x) => x.assessmentQuestionId === c.assessmentQuestionId)!)).toMatchObject({ selectedOptionIds: c.selectedOptionIds, clientSeq: 2 });
  });

  it("out-of-order saves: an older clientSeq arriving later never overwrites a newer answer", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    const [newer] = answers(view, 1, 5);
    const [older] = answers(view, 0, 3);
    await Promise.all([saveResponses(learner, view.attempt.id, { responses: [newer] }, w.T), saveResponses(learner, view.attempt.id, { responses: [older] }, w.T)]);
    const row = await db.attemptResponse.findFirstOrThrow({ where: { attemptId: view.attempt.id, assessmentQuestionId: newer.assessmentQuestionId } });
    expect({ ...row, selectedOptionIds: storedOptionIds(row.selectedOptionIds).map((id) => learnerOptionToken(view.attempt.id, row.assessmentQuestionId, id)) }).toMatchObject({ selectedOptionIds: newer.selectedOptionIds, clientSeq: 5 });
  });

  it("refresh: the attempt reopens with every saved answer (and its clientSeq) and the server's remaining time", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    await saveResponses(learner, view.attempt.id, { responses: answers(view, 2, 7) }, w.T);
    const reopened = await startOrResumeAttempt(learner, at(w.T, 10));
    expect(reopened.attempt.id).toBe(view.attempt.id); // same attempt, not a new one
    expect(reopened.responses).toHaveLength(QUESTIONS);
    expect(reopened.responses.every((r) => r.clientSeq === 7)).toBe(true);
    expect(reopened.attempt.remainingSeconds).toBe(50 * 60);
    expect(await db.assessmentAttempt.count({ where: { learnerId: learner.id } })).toBe(1);
  });
});

describe("submit against the database", () => {
  it("submit carries the unsaved answers atomically and is idempotent", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    const first = await submitAttempt(learner, view.attempt.id, { responses: answers(view, 0, 1) }, w.T);
    expect(first).toMatchObject({ status: AttemptStatus.SUBMITTED, savedResponses: QUESTIONS, alreadySubmitted: false });
    const again = await submitAttempt(learner, view.attempt.id, { responses: answers(view, 1, 9) }, at(w.T, 1));
    expect(again).toMatchObject({ status: AttemptStatus.SUBMITTED, savedResponses: QUESTIONS, alreadySubmitted: true });
    // The repeat changed nothing.
    const rows = await db.attemptResponse.findMany({ where: { attemptId: view.attempt.id } });
    expect(rows.every((r) => r.clientSeq === 1)).toBe(true);
  });

  it("two submits at the same moment (manual + automatic, or two tabs): one submission, one audit entry", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    const results = await Promise.all([
      submitAttempt(learner, view.attempt.id, { responses: answers(view, 0, 1) }, w.T),
      submitAttempt(learner, view.attempt.id, { responses: answers(view, 0, 1) }, w.T),
      submitAttempt(learner, view.attempt.id, {}, w.T),
    ]);
    expect(results.filter((r) => !r.alreadySubmitted)).toHaveLength(1);
    expect(results.every((r) => r.status === AttemptStatus.SUBMITTED)).toBe(true);
    expect(await db.auditLog.count({ where: { action: AuditAction.ATTEMPT_SUBMITTED, entityId: view.attempt.id } })).toBe(1);
    expect(await db.attemptResponse.count({ where: { attemptId: view.attempt.id } })).toBe(QUESTIONS);
  });

  it("a save racing the submit either lands before it or is refused — never written after submission", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    const late = answers(view, 2, 4);
    const [save] = await Promise.allSettled([saveResponses(learner, view.attempt.id, { responses: late }, w.T), submitAttempt(learner, view.attempt.id, { responses: answers(view, 1, 3) }, w.T)]);
    const attempt = await db.assessmentAttempt.findUniqueOrThrow({ where: { id: view.attempt.id } });
    expect(attempt.status).toBe(AttemptStatus.SUBMITTED);
    const rows = await db.attemptResponse.findMany({ where: { attemptId: view.attempt.id } });
    if (save.status === "rejected") {
      expect(save.reason).toBeInstanceOf(ConflictError);
      expect(rows.every((r) => r.clientSeq === 3)).toBe(true);
    } else {
      expect(rows.every((r) => r.clientSeq === 4)).toBe(true); // saved first; the submit's older seq was ignored
    }
    await expect(saveResponses(learner, view.attempt.id, { responses: answers(view, 0, 99) }, w.T)).rejects.toBeInstanceOf(ConflictError);
  });

  it("after the deadline: closed as AUTO_SUBMITTED with what was saved in time; late answers ignored", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    await saveResponses(learner, view.attempt.id, { responses: answers(view, 0, 1).slice(0, 5) }, w.T);
    const r = await submitAttempt(learner, view.attempt.id, { responses: answers(view, 1, 2) }, at(w.T, 61));
    expect(r).toMatchObject({ status: AttemptStatus.AUTO_SUBMITTED, lateAnswersIgnored: true, savedResponses: 5 });
  });

  it("refresh after submission: shown as submitted, never reopened, no new attempt", async () => {
    const w = await world(1);
    const learner = w.actors[0];
    const view = await startOrResumeAttempt(learner, w.T);
    await submitAttempt(learner, view.attempt.id, { responses: answers(view, 0, 1) }, w.T);
    const overview = await getMyExamOverview(learner, at(w.T, 1));
    expect(overview.inProgressAttemptId).toBeNull();
    expect(overview.attempts).toMatchObject([{ status: AttemptStatus.SUBMITTED, savedResponses: QUESTIONS }]);
    expect(overview.canStart).toBe(false);
    expect((await getMyAttempt(learner, view.attempt.id, at(w.T, 1))).attempt.status).toBe(AttemptStatus.SUBMITTED);
    await expect(startOrResumeAttempt(learner, at(w.T, 2))).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("many learners at once (real transactions, row locks and connection pool)", () => {
  it.each([24, 50, 80, 100, 200])(
    "%i learners: start, 5 autosaves each, then everyone submits together — every attempt submitted once with every answer",
    async (n) => {
      const w = await world(n);
      const timings = { start: [] as number[], save: [] as number[], submit: [] as number[] };
      const timed = async <T,>(bucket: number[], fn: () => Promise<T>) => {
        const t0 = performance.now();
        try {
          return await fn();
        } finally {
          bucket.push(performance.now() - t0);
        }
      };
      const views = await Promise.all(w.actors.map((l) => timed(timings.start, () => startOrResumeAttempt(l, w.T))));
      for (let round = 1; round <= 5; round++) {
        await Promise.all(
          w.actors.map((l, i) => {
            const batch = answers(views[i], round, round).slice((round - 1) * 4, round * 4);
            return timed(timings.save, () => saveResponses(l, views[i].attempt.id, { responses: batch }, w.T));
          }),
        );
      }
      // Everyone submits at once, each with their last two (unsaved) answers; a third of them also double-submit.
      const submits = await Promise.all(
        w.actors.flatMap((l, i) => {
          const s = () => timed(timings.submit, () => submitAttempt(l, views[i].attempt.id, { responses: answers(views[i], 9, 6).slice(QUESTIONS - 2) }, w.T));
          return i % 3 === 0 ? [s(), s()] : [s()];
        }),
      );
      expect(submits.filter((r) => !r.alreadySubmitted)).toHaveLength(n);
      const attempts = await db.assessmentAttempt.findMany({ where: { assessmentId: w.assessment.id }, select: { status: true, _count: { select: { responses: true } } } });
      expect(attempts).toHaveLength(n);
      expect(attempts.every((a) => a.status === AttemptStatus.SUBMITTED && a._count.responses === QUESTIONS)).toBe(true);
      expect(await db.auditLog.count({ where: { action: AuditAction.ATTEMPT_SUBMITTED } })).toBe(n);

      const report = Object.fromEntries(
        Object.entries(timings).map(([k, xs]) => [k, { n: xs.length, p50: Math.round(percentile(xs, 50)), p95: Math.round(percentile(xs, 95)), p99: Math.round(percentile(xs, 99)), max: Math.round(Math.max(...xs)) }]),
      );
      console.info(`[load ${n} learners, local db] ms`, JSON.stringify(report));
    },
    180_000,
  );
});
