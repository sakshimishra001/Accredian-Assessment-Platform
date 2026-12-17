import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AssessmentStatus, Role } from "@/generated/prisma/enums";
import type { SessionUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { createAssessment, publishAssessmentForBatch, transitionAssessment, updateAssessment } from "@/server/services/assessments";
import { loadExamContent, saveResponses, startOrResumeAttempt, type AttemptView } from "@/server/services/attempts";
import { resetExamContentCacheForTests } from "@/server/services/exam-content-cache";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, createReadyPaper, hoursFromNow, mcqSingle, resetDatabase } from "./helpers";

/*
 * The per-process exam-content cache (memory mode, the default without Redis) against the real
 * services and database: what learners see always matches the database; republishing after an edit
 * serves the new content; learners never see each other's attempts or answers through it.
 */

const at = (d: Date, ms: number) => new Date(d.getTime() + ms);

beforeEach(async () => {
  await resetDatabase();
  resetExamContentCacheForTests();
});
afterAll(() => db.$disconnect());

const questionTexts = (view: Pick<AttemptView, "sections">) =>
  view.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === "question" ? [i.text] : i.children.map((c) => c.text)));
const optionTokens = (view: AttemptView) =>
  view.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === "question" ? i.options.map((o) => o.id) : []));

async function exam(learners: number, texts: string[]) {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id, { sections: [{ questions: texts.map((text) => mcqSingle({ text })) }] });
  const batch = await createBatchWithLearners(course.id, learners);
  const startAt = hoursFromNow(1);
  const a = await createAssessment(admin, assessmentInput(course.id, { name: "Cached exam", paperId: paper.id, batchId: batch.id, startAt, endAt: at(startAt, 3 * 3_600_000), durationMinutes: 60 }));
  const users = await db.user.findMany({ where: { batchMemberships: { some: { batchId: batch.id } } }, orderBy: { name: "asc" } });
  const actors: (SessionUser & { assessmentId: string })[] = users.map((u) => ({ id: u.id, email: u.email, name: u.name, role: Role.LEARNER, assessmentId: a.id }));
  return { admin, course, batch, assessmentId: a.id, startAt, actors };
}

describe("exam-content memory cache: real services", () => {
  it("40 learners start at once: every one sees the database's questions, their own attempt, and only their own answers", async () => {
    const { admin, assessmentId, startAt, actors } = await exam(40, ["Alpha", "Beta", "Gamma"]);
    await publishAssessmentForBatch(admin, assessmentId);
    const now = at(startAt, 1_000);
    const views = await Promise.all(actors.map((a) => startOrResumeAttempt(a, now)));

    for (const v of views) expect(questionTexts(v).sort()).toEqual(["Alpha", "Beta", "Gamma"]);
    // Each learner's view is of their own attempt.
    const attempts = await db.assessmentAttempt.findMany({ where: { assessmentId }, select: { id: true, learnerId: true } });
    const attemptOf = new Map(attempts.map((r) => [r.learnerId, r.id]));
    views.forEach((v, i) => expect(v.attempt.id).toBe(attemptOf.get(actors[i].id)));
    expect(new Set(views.map((v) => v.attempt.id)).size).toBe(40);
    // Option tokens are per attempt: no two learners share one.
    const seen = new Set<string>();
    for (const v of views) for (const t of optionTokens(v)) {
      expect(seen.has(t)).toBe(false);
      seen.add(t);
    }

    // One learner answers; on resume, only that learner sees an answer.
    const answering = views[0];
    const q = answering.sections[0].items[0];
    if (q.kind !== "question") throw new Error("expected a question");
    await saveResponses(actors[0], answering.attempt.id, { responses: [{ assessmentQuestionId: q.assessmentQuestionId, selectedOptionIds: [q.options[0].id] }] }, at(now, 1_000));
    const resumed = await Promise.all(actors.map((a) => startOrResumeAttempt(a, at(now, 2_000))));
    expect(resumed[0].responses).toHaveLength(1);
    expect(resumed[0].responses[0].selectedOptionIds).toEqual([q.options[0].id]);
    for (const v of resumed.slice(1)) expect(v.responses).toHaveLength(0);
  });

  it("content cached, then unpublished → edited (another paper) → republished: learners get the new content, never the old", async () => {
    const { admin, course, assessmentId, startAt, actors } = await exam(2, ["Old question"]);
    await publishAssessmentForBatch(admin, assessmentId);
    // Fill the cache with the published content (as an exam view would).
    const before = await db.$transaction((tx) => loadExamContent(tx, assessmentId));
    expect(questionTexts(before)).toEqual(["Old question"]);

    await transitionAssessment(admin, assessmentId, "DRAFT");
    const other = await createReadyPaper(admin, course.id, { name: "Replacement", sections: [{ questions: [mcqSingle({ text: "New question" })] }] });
    await updateAssessment(admin, assessmentId, { paperId: other.id });
    // While DRAFT nothing is cached: the edit is visible at once.
    expect(questionTexts(await db.$transaction((tx) => loadExamContent(tx, assessmentId)))).toEqual(["New question"]);
    await publishAssessmentForBatch(admin, assessmentId);

    const views = await Promise.all(actors.map((a) => startOrResumeAttempt(a, at(startAt, 1_000))));
    for (const v of views) expect(questionTexts(v)).toEqual(["New question"]);
    const stored = await db.assessment.findUniqueOrThrow({ where: { id: assessmentId }, select: { status: true } });
    expect(stored.status).toBe(AssessmentStatus.ACTIVE);
  });
});
