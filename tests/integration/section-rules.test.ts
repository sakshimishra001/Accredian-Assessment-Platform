import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Role } from "@/generated/prisma/enums";
import { SESSION_COOKIE_NAME } from "@/lib/auth/constants";
import { ValidationError } from "@/lib/errors";
import { authenticateExamCredential } from "@/server/auth/exam-login";
import { validateSessionToken } from "@/server/auth/session";
import { db } from "@/server/db";
import { createAssessment, publishAssessment } from "@/server/services/assessments";
import { getMyAttempt, saveResponses, startOrResumeAttempt, type AttemptView, type ExamQuestion } from "@/server/services/attempts";
import { assignBatchToAssessment } from "@/server/services/candidates";
import { issueExamCredentials } from "@/server/services/exam-credentials";
import { addPaperGroup, addPaperQuestion, addSection, createQuestionPaper } from "@/server/services/question-papers";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, hoursFromNow, mcqSingle, resetDatabase, shortAnswer, storedOptionIds } from "./helpers";

/*
 * Section answer limits: "Attempt any N", "Attempt up to N" and "Attempt exactly N" allow at most N
 * answered items in the section (a case study is one item); "Attempt all" and "Best N count" don't
 * limit. Enforced by the attempt service on every save, answer-file upload and submit — exercised here
 * through the exam's own route handlers, as a learner calling the API directly would.
 */

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => jar.set(name, value),
    delete: (name: string) => jar.delete(name),
  }),
  headers: async () => new Headers({ "user-agent": "vitest" }),
}));
vi.mock("next/navigation", () => ({ redirect: (url: string) => Promise.reject(new Error(`redirect:${url}`)) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
const responsesRoute = await import("@/app/api/attempts/[attemptId]/responses/route");
const submitRoute = await import("@/app/api/attempts/[attemptId]/submit/route");
const filesRoute = await import("@/app/api/attempts/[attemptId]/files/route");

beforeEach(async () => {
  jar.clear();
  await resetDatabase();
});
afterAll(() => db.$disconnect());

const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * 60_000);
const CSV = Buffer.from("region,sales\nNorth,120\n");
const LIMIT_MESSAGE = /“Part B” allows at most 2 answered questions/;

/**
 * Part A "attempt all" (A1) · Part B `rule` with N = 2 over 5 items: B1, B2, B3, a file-answer
 * question ("B upload") and a case study with parts "Case (a)" / "Case (b)" · Part C "best 1 of 2"
 * (C1, C2). One learner, signed in, with a started attempt.
 */
async function scenario(rule = "ANY_N", randomizeQuestions = false) {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createQuestionPaper(admin, { name: "Rules paper", courseId: course.id });
  const a = await addSection(admin, paper.id, { title: "Part A" });
  await addPaperQuestion(admin, a.id, mcqSingle({ text: "A1" }));
  const b = await addSection(admin, paper.id, { title: "Part B", attemptRule: rule, attemptCount: 2 });
  for (const text of ["B1", "B2", "B3"]) await addPaperQuestion(admin, b.id, mcqSingle({ text }));
  await addPaperQuestion(admin, b.id, { ...shortAnswer({ text: "B upload" }), response: { type: "FILE", allowedFileTypes: ["csv"], maxFileSizeMb: 1, maxFiles: 1, fileRequired: false } });
  const group = await addPaperGroup(admin, b.id, { groupType: "CASE_STUDY", text: "Case", passage: "Read the case." });
  await addPaperQuestion(admin, b.id, mcqSingle({ text: "Case (a)" }), { parentId: group.id });
  await addPaperQuestion(admin, b.id, mcqSingle({ text: "Case (b)" }), { parentId: group.id });
  const c = await addSection(admin, paper.id, { title: "Part C", attemptRule: "BEST_N", attemptCount: 1 });
  for (const text of ["C1", "C2"]) await addPaperQuestion(admin, c.id, mcqSingle({ text }));

  const batch = await createBatchWithLearners(course.id, 1);
  const startAt = hoursFromNow(1);
  const assessment = await createAssessment(admin, assessmentInput(course.id, { type: "MIXED", paperId: paper.id, batchId: batch.id, startAt, endAt: hoursFromNow(4), randomizeQuestions }));
  await publishAssessment(admin, assessment.id);
  await assignBatchToAssessment(admin, assessment.id, batch.id);
  const [cred] = await issueExamCredentials(admin, assessment.id);
  const T = at(startAt, 5);
  const login = await authenticateExamCredential(cred.learner.email, cred.code, {}, T);
  if (!login.ok) throw new Error(login.reason);
  const user = (await validateSessionToken(login.token, T))!;
  const view = await startOrResumeAttempt(user, T);
  return { assessment, T, user, token: login.token, attemptId: view.attempt.id, q: questionsByText(view) };
}
type S = Awaited<ReturnType<typeof scenario>>;

/** Every question on screen (a case study's parts included), by text. */
const questionsByText = (view: AttemptView) =>
  Object.fromEntries(
    view.sections
      .flatMap((s) => s.items)
      .flatMap((i) => (i.kind === "group" ? i.children : [i]))
      .map((q) => [q.text, q]),
  ) as Record<string, ExamQuestion>;

/** An answer choosing option `k` of an objective question (no options: a cleared answer). */
const choose = (q: ExamQuestion, k: number | null = 0) => ({ assessmentQuestionId: q.assessmentQuestionId, selectedOptionIds: k === null ? [] : [q.options[k].id] });

/** POST JSON to one of the exam's route handlers as the learner (same origin), like the exam screen does. */
async function post(route: { POST: (req: Request, ctx: { params: Promise<{ attemptId: string }> }) => Promise<Response> }, s: S, path: string, body: unknown) {
  jar.set(SESSION_COOKIE_NAME, s.token);
  const res = await route.POST(
    new Request(`http://localhost/api/attempts/${s.attemptId}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin" },
    }),
    { params: Promise.resolve({ attemptId: s.attemptId }) },
  );
  return { status: res.status, body: (await res.json()) as { ok: boolean; error?: string; data?: Record<string, unknown> } };
}
const save = (s: S, responses: unknown[]) => post(responsesRoute, s, "responses", { responses });
const submit = (s: S, responses: unknown[]) => post(submitRoute, s, "submit", { responses });

/** Upload an answer file through the real upload route. */
async function upload(s: S, q: ExamQuestion) {
  jar.set(SESSION_COOKIE_NAME, s.token);
  const fd = new FormData();
  fd.set("assessmentQuestionId", q.assessmentQuestionId);
  fd.set("file", new File([new Uint8Array(CSV)], "workings.csv"));
  const res = await filesRoute.POST(
    new Request(`http://localhost/api/attempts/${s.attemptId}/files`, { method: "POST", body: fd, headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } }),
    { params: Promise.resolve({ attemptId: s.attemptId }) },
  );
  return { status: res.status, body: (await res.json()) as { ok: boolean; error?: string } };
}

/** The attempt's stored answers: question text → selected option ids (only answered ones). */
async function stored(s: S) {
  const textOf = new Map(Object.values(s.q).map((q) => [q.assessmentQuestionId, q.text]));
  const rows = await db.attemptResponse.findMany({ where: { attemptId: s.attemptId }, select: { assessmentQuestionId: true, selectedOptionIds: true } });
  return Object.fromEntries(rows.filter((r) => storedOptionIds(r.selectedOptionIds).length).map((r) => [textOf.get(r.assessmentQuestionId)!, storedOptionIds(r.selectedOptionIds)]));
}

// ---------------------------------------------------------------------------
describe("section answer limits", () => {
  it.each([
    ["ANY_N", false],
    ["UP_TO_N", false],
    ["EXACTLY_N", true],
  ])("%s (randomised order: %s): at most N items — the next one is refused through the API; changing and clearing are allowed", async (rule, randomize) => {
    const s = await scenario(rule as string, randomize as boolean);
    const { q } = s;

    expect((await save(s, [choose(q.B1)])).status).toBe(200);
    expect((await save(s, [choose(q["Case (a)"])])).status).toBe(200); // 2 items: B1 and the case study
    expect((await save(s, [choose(q["Case (b)"])])).status).toBe(200); // same case study: still 2 items

    const refused = await save(s, [choose(q.B2)]);
    expect(refused).toMatchObject({ status: 400, body: { ok: false, error: expect.stringMatching(LIMIT_MESSAGE) } });
    expect(await stored(s)).not.toHaveProperty("B2");

    expect((await save(s, [choose(q.B1, 1)])).status).toBe(200); // change an answered question
    expect((await save(s, [choose(q.B1, null)])).status).toBe(200); // clear it…
    expect((await save(s, [choose(q.B2)])).status).toBe(200); // …and another one can be answered

    // "Attempt all" and "Best N count" sections don't limit answering.
    expect((await save(s, [choose(q.A1), choose(q.C1), choose(q.C2)])).status).toBe(200);
    expect(Object.keys(await stored(s)).sort()).toEqual(["A1", "B2", "C1", "C2", "Case (a)", "Case (b)"]);
    // Answers stay on their own question ids (also after a reload of the attempt).
    const reloaded = questionsByText(await getMyAttempt(s.user, s.attemptId, at(s.T, 1)));
    expect(Object.values(reloaded).map((x) => x.assessmentQuestionId).sort()).toEqual(Object.values(q).map((x) => x.assessmentQuestionId).sort());
  });

  it("a save adding several answers is refused as a whole when it would go over the limit", async () => {
    const s = await scenario();
    await expect(saveResponses(s.user, s.attemptId, { responses: [choose(s.q.B1), choose(s.q.B2), choose(s.q.B3)] }, at(s.T, 1))).rejects.toThrow(LIMIT_MESSAGE);
    await expect(saveResponses(s.user, s.attemptId, { responses: [choose(s.q.B1), choose(s.q.B2), choose(s.q.B3)] }, at(s.T, 1))).rejects.toBeInstanceOf(ValidationError);
    expect(await db.attemptResponse.count({ where: { attemptId: s.attemptId } })).toBe(0);
    await expect(saveResponses(s.user, s.attemptId, { responses: [choose(s.q.B1), choose(s.q.B2)] }, at(s.T, 1))).resolves.toMatchObject({ saved: 2 });
  });

  it("submitting can't go over the limit; a submit within it goes through", async () => {
    const s = await scenario();
    expect((await save(s, [choose(s.q.B1), choose(s.q.B2)])).status).toBe(200);

    const refused = await submit(s, [choose(s.q.B3)]);
    expect(refused).toMatchObject({ status: 400, body: { ok: false, error: expect.stringMatching(LIMIT_MESSAGE) } });
    expect(await db.assessmentAttempt.findUniqueOrThrow({ where: { id: s.attemptId }, select: { status: true } })).toEqual({ status: "IN_PROGRESS" });

    const ok = await submit(s, [choose(s.q.A1)]);
    expect(ok).toMatchObject({ status: 200, body: { ok: true, data: { status: "SUBMITTED", alreadySubmitted: false } } });
    expect(Object.keys(await stored(s)).sort()).toEqual(["A1", "B1", "B2"]);
  });

  it("an uploaded answer file answers its question, so it counts toward the limit", async () => {
    const s = await scenario();
    expect((await save(s, [choose(s.q.B1), choose(s.q.B2)])).status).toBe(200);

    const refused = await upload(s, s.q["B upload"]);
    expect(refused).toMatchObject({ status: 400, body: { ok: false, error: expect.stringMatching(LIMIT_MESSAGE) } });
    expect(await db.answerAttachment.count()).toBe(0);
    expect(await db.storedFile.count()).toBe(0);

    expect((await save(s, [choose(s.q.B2, null)])).status).toBe(200);
    expect((await upload(s, s.q["B upload"])).status).toBe(200);
    expect(await db.answerAttachment.count()).toBe(1);
  });

  it("an attempt already over a limit (answered before limits were enforced) can change and clear answers, but not add another", async () => {
    const s = await scenario();
    // Three items answered in Part B, written directly as an attempt from before enforcement would have them.
    for (const text of ["B1", "B2", "B3"]) {
      await db.attemptResponse.create({ data: { attemptId: s.attemptId, assessmentId: s.assessment.id, assessmentQuestionId: s.q[text].assessmentQuestionId, selectedOptionIds: [s.q[text].options[0].id] } });
    }
    expect((await save(s, [choose(s.q.B1, 2)])).status).toBe(200); // changing an answer: fine
    expect((await save(s, [choose(s.q["Case (a)"])])).status).toBe(400); // a fourth item: refused
    expect((await save(s, [choose(s.q.B3, null)])).status).toBe(200); // clearing: fine (now 2)
    expect((await save(s, [choose(s.q["Case (a)"])])).status).toBe(400); // still at the limit
    expect((await submit(s, [])).status).toBe(200); // the attempt can always be submitted
  });
});
