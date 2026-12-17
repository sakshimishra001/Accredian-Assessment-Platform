import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Role } from "@/generated/prisma/enums";
import { ConflictError } from "@/lib/errors";
import { db } from "@/server/db";
import { addQuestionsToAssessment, createAssessment, moveQuestionInAssessment, publishAssessment, transitionAssessment, updateAssessment } from "@/server/services/assessments";
import { loadExamContent } from "@/server/services/attempts";
import { examContentKey } from "@/server/services/exam-content-cache";
import { addMaterial, removeMaterial } from "@/server/services/files";
import { addPaperQuestion, addSection, removePaperItem, reorderPaperItems, updatePaperQuestion, updateSection } from "@/server/services/question-papers";
import { createQuestion } from "@/server/services/questions";
import { createActor, createBatchWithLearners, createCourse, createReadyPaper, hoursFromNow, mcqSingle, resetDatabase } from "./helpers";

/*
 * Task 3.1c review: the exam-content cache key (<assessment.updatedAt>:<paper.updatedAt>) must change
 * whenever the content it stands for can change. These run the real services against the test
 * database: every write path that can change an assessment's questions, their order, its sections or
 * its paper content either is refused outside DRAFT / while the paper is in use, or gives a new key.
 */

beforeEach(resetDatabase);
afterAll(() => db.$disconnect());

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001", "hex");

async function keyOf(assessmentId: string) {
  const a = await db.assessment.findUniqueOrThrow({ where: { id: assessmentId }, select: { updatedAt: true, paper: { select: { updatedAt: true } } } });
  return examContentKey(assessmentId, a.updatedAt, a.paper?.updatedAt ?? null);
}
const content = (assessmentId: string) => db.$transaction((tx) => loadExamContent(tx, assessmentId)).then((c) => c.sections);
const paperRef = (assessmentId: string) => db.assessment.findUniqueOrThrow({ where: { id: assessmentId }, select: { paperId: true } }).then((a) => a.paperId!);

const details = (courseId: string, batchId: string, paperId: string | null) => ({
  name: "Versioned exam",
  courseId,
  batchId,
  paperId,
  type: "OBJECTIVE",
  durationMinutes: 60,
  startAt: hoursFromNow(24),
  endAt: hoursFromNow(26),
  maxAttempts: 1,
  passingMarks: 1,
  resultVisibility: "ON_PUBLISH",
  proctoringEnabled: false,
});

async function world() {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id);
  const batch = await createBatchWithLearners(course.id, 1);
  const assessment = await createAssessment(admin, details(course.id, batch.id, paper.id));
  return { admin, course, paper, batch, assessment };
}

describe("exam-content cache versioning: write paths", () => {
  it("leaving DRAFT always gives a new, strictly later version (set explicitly)", async () => {
    const { admin, assessment } = await world();
    const draft = await db.assessment.findUniqueOrThrow({ where: { id: assessment.id }, select: { updatedAt: true } });
    // Even with a draft version from the future (clock skew), publishing moves it strictly forward.
    const future = new Date(Date.now() + 60 * 60_000);
    await db.assessment.update({ where: { id: assessment.id }, data: { updatedAt: future } });
    await publishAssessment(admin, assessment.id);
    const published = await db.assessment.findUniqueOrThrow({ where: { id: assessment.id }, select: { updatedAt: true, status: true } });
    expect(published.status).toBe("SCHEDULED");
    expect(published.updatedAt.getTime()).toBe(future.getTime() + 1);
    expect(published.updatedAt.getTime()).toBeGreaterThan(draft.updatedAt.getTime());
  });

  it("unpublish → choose another paper → republish: new content under a new key", async () => {
    const { admin, course, assessment } = await world();
    await publishAssessment(admin, assessment.id);
    const first = { key: await keyOf(assessment.id), sections: await content(assessment.id) };
    await transitionAssessment(admin, assessment.id, "DRAFT");
    const other = await createReadyPaper(admin, course.id, { name: "Another paper", sections: [{ questions: [mcqSingle({ text: "Different" })] }] });
    await updateAssessment(admin, assessment.id, { paperId: other.id });
    await publishAssessment(admin, assessment.id);
    const second = { key: await keyOf(assessment.id), sections: await content(assessment.id) };
    expect(second.sections).not.toEqual(first.sections);
    expect(second.key).not.toBe(first.key);
  });

  it("manually picked questions: every edit (add, reorder) moves updatedAt; without a paper the assessment can't leave DRAFT", async () => {
    const admin = await createActor(Role.ADMIN);
    const course = await createCourse();
    const batch = await createBatchWithLearners(course.id, 1);
    const q1 = await createQuestion(admin, mcqSingle({ text: "One" }));
    const q2 = await createQuestion(admin, mcqSingle({ text: "Two" }));
    const a = await createAssessment(admin, details(course.id, batch.id, null));
    const at = () => db.assessment.findUniqueOrThrow({ where: { id: a.id }, select: { updatedAt: true } }).then((x) => x.updatedAt.getTime());
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const seen = [await at()];
    await tick();
    await addQuestionsToAssessment(admin, a.id, [q1.id]);
    seen.push(await at());
    await tick();
    await addQuestionsToAssessment(admin, a.id, [q2.id]);
    seen.push(await at());
    await tick();
    const last = await db.assessmentQuestion.findFirstOrThrow({ where: { assessmentId: a.id }, orderBy: { position: "desc" }, select: { id: true } });
    await moveQuestionInAssessment(admin, a.id, last.id, "up");
    seen.push(await at());
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
    // Only paper-based assessments are published: manual content never reaches the cache.
    await expect(publishAssessment(admin, a.id)).rejects.toBeInstanceOf(ConflictError);
    expect((await db.assessment.findUniqueOrThrow({ where: { id: a.id }, select: { status: true } })).status).toBe("DRAFT");
  });

  it("outside DRAFT the assessment's questions and paper are refused; content and key stay as they are", async () => {
    const { admin, course, assessment } = await world();
    await publishAssessment(admin, assessment.id);
    const key = await keyOf(assessment.id);
    const sections = await content(assessment.id);
    const q = await createQuestion(admin, mcqSingle({ text: "Late", courseId: course.id }));
    const other = await createReadyPaper(admin, course.id, { name: "Late paper" });
    await expect(addQuestionsToAssessment(admin, assessment.id, [q.id])).rejects.toBeInstanceOf(ConflictError);
    await expect(updateAssessment(admin, assessment.id, { paperId: other.id })).rejects.toBeInstanceOf(ConflictError);
    expect(await keyOf(assessment.id)).toBe(key);
    expect(await content(assessment.id)).toEqual(sections);
  });

  it("a paper used by an assessment (any status, also DRAFT) can't be edited: sections, items, order, materials", async () => {
    const { admin, assessment } = await world();
    const paperId = await paperRef(assessment.id);
    const section = await db.paperSection.findFirstOrThrow({ where: { paperId }, select: { id: true } });
    const items = await db.paperQuestion.findMany({ where: { paperId }, orderBy: { position: "asc" }, select: { id: true } });
    await publishAssessment(admin, assessment.id);
    const key = await keyOf(assessment.id);
    const sections = await content(assessment.id);
    await expect(addSection(admin, paperId, { title: "More" })).rejects.toBeInstanceOf(ConflictError);
    await expect(updateSection(admin, section.id, { title: "Renamed" })).rejects.toBeInstanceOf(ConflictError);
    await expect(addPaperQuestion(admin, section.id, mcqSingle({ text: "Extra" }))).rejects.toBeInstanceOf(ConflictError);
    await expect(updatePaperQuestion(admin, items[0].id, mcqSingle({ text: "Changed" }))).rejects.toBeInstanceOf(ConflictError);
    await expect(reorderPaperItems(admin, section.id, null, items.map((i) => i.id).reverse())).rejects.toBeInstanceOf(ConflictError);
    await expect(removePaperItem(admin, items[0].id)).rejects.toBeInstanceOf(ConflictError);
    await expect(addMaterial(admin, items[0].id, { name: "figure.png", data: PNG })).rejects.toBeInstanceOf(ConflictError);
    expect(await keyOf(assessment.id)).toBe(key);
    expect(await content(assessment.id)).toEqual(sections);
  });

  it("every edit of a paper not in use moves the paper's updatedAt (part of the key) — including removing a material", async () => {
    const admin = await createActor(Role.ADMIN);
    const course = await createCourse();
    const paper = await createReadyPaper(admin, course.id);
    const at = () => db.questionPaper.findUniqueOrThrow({ where: { id: paper.id }, select: { updatedAt: true } }).then((p) => p.updatedAt.getTime());
    const item = await db.paperQuestion.findFirstOrThrow({ where: { paperId: paper.id }, select: { id: true, sectionId: true } });
    const seen = [await at()];
    const tick = () => new Promise((r) => setTimeout(r, 5));
    await tick();
    const material = await addMaterial(admin, item.id, { name: "figure.png", data: PNG });
    seen.push(await at());
    await tick();
    await removeMaterial(admin, material.id);
    seen.push(await at());
    await tick();
    await updateSection(admin, item.sectionId, { title: "Renamed" });
    seen.push(await at());
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
  });
});
