import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Role } from "@/generated/prisma/enums";
import { SESSION_COOKIE_NAME } from "@/lib/auth/constants";
import { ValidationError } from "@/lib/errors";
import { authenticateExamCredential } from "@/server/auth/exam-login";
import { validateSessionToken, type SessionUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { createAssessment, publishAssessment } from "@/server/services/assessments";
import { getAttemptForAdmin, getMyAttempt, getMyExamOverview, saveResponses, startOrResumeAttempt, submitAttempt, type AttemptView, type ExamQuestion } from "@/server/services/attempts";
import { assignBatchToAssessment } from "@/server/services/candidates";
import { issueExamCredentials } from "@/server/services/exam-credentials";
import { addPaperGroup, addPaperQuestion, addSection, createQuestionPaper } from "@/server/services/question-papers";
import { getAttemptResult } from "@/server/services/results";
import { assessmentInput, createActor, createBatchWithLearners, createCourse, hoursFromNow, mcqSingle, resetDatabase, storedOptionIds } from "./helpers";

/*
 * Learners never see option ids: every exam payload carries opaque, per-attempt option tokens
 * (security/option-tokens.ts), and saves / submits map them back on the server. Option ids — created
 * in order — would let a learner rebuild the original option order even when options are shuffled.
 * Exercised through the services, the exam's route handlers and the legacy Server Actions.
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
const actions = await import("@/server/actions/attempts");

beforeEach(async () => {
  jar.clear();
  await resetDatabase();
});
afterAll(() => db.$disconnect());

const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * 60_000);
const five = (correct: number[]) => ["o1", "o2", "o3", "o4", "o5"].map((text, i) => ({ text, isCorrect: correct.includes(i) }));
const byText = (view: AttemptView) =>
  Object.fromEntries(view.sections.flatMap((s) => s.items).flatMap((i) => (i.kind === "group" ? i.children : [i])).map((q) => [q.text, q])) as Record<string, ExamQuestion>;

/**
 * A published OBJECTIVE assessment (both randomisations on, as an option): "Single" (5 options, the
 * 2nd correct), "Multi" (multiple answers, the 1st and 4th correct) and a case study with "Case MCQ"
 * (the 5th correct). 2 marks each, −0.5 for a wrong answer. Two learners.
 */
async function scenario(opts: { randomize?: boolean } = {}) {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createQuestionPaper(admin, { name: "Token paper", courseId: course.id });
  const section = await addSection(admin, paper.id, { title: "Section A" });
  await addPaperQuestion(admin, section.id, mcqSingle({ text: "Single", options: five([1]) }));
  await addPaperQuestion(admin, section.id, mcqSingle({ text: "Multi", type: "MCQ_MULTI", options: five([0, 3]) }));
  const group = await addPaperGroup(admin, section.id, { groupType: "CASE_STUDY", text: "Case", passage: "Read the case." });
  await addPaperQuestion(admin, section.id, mcqSingle({ text: "Case MCQ", options: five([4]) }), { parentId: group.id });
  const batch = await createBatchWithLearners(course.id, 2);
  const startAt = hoursFromNow(1);
  const assessment = await createAssessment(
    admin,
    assessmentInput(course.id, { paperId: paper.id, batchId: batch.id, startAt, endAt: hoursFromNow(4), randomizeQuestions: !!opts.randomize, randomizeOptions: !!opts.randomize }),
  );
  await publishAssessment(admin, assessment.id);
  await assignBatchToAssessment(admin, assessment.id, batch.id);
  const issued = (await issueExamCredentials(admin, assessment.id)).sort((x, y) => x.learner.name.localeCompare(y.learner.name));
  const T = at(startAt, 5);
  async function signIn(i: number, now = T): Promise<{ user: SessionUser; token: string }> {
    const r = await authenticateExamCredential(issued[i].learner.email, issued[i].code, {}, now);
    if (!r.ok) throw new Error(r.reason);
    return { user: (await validateSessionToken(r.token, now))!, token: r.token };
  }
  /** The real option ids and the answer key from the frozen snapshots (never shown to learners). */
  const snapshots = async () =>
    new Map(
      (await db.assessmentQuestion.findMany({ where: { assessmentId: assessment.id }, select: { id: true, snapshot: true } })).map((q) => [
        q.id,
        (q.snapshot as unknown as { options: { id: string; text: string; isCorrect: boolean }[] }).options,
      ]),
    );
  return { admin, assessment, T, signIn, snapshots };
}

/** The shown option (token) of `q` whose text is `text`. */
const tokenOf = (q: ExamQuestion, text: string) => q.options.find((o) => o.text === text)!.id;

async function post(route: { POST: (req: Request, ctx: { params: Promise<{ attemptId: string }> }) => Promise<Response> }, session: string, attemptId: string, path: string, body: unknown) {
  jar.set(SESSION_COOKIE_NAME, session);
  const res = await route.POST(
    new Request(`http://localhost/api/attempts/${attemptId}/${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin" } }),
    { params: Promise.resolve({ attemptId }) },
  );
  return { status: res.status, text: await res.text() };
}

describe("opaque option tokens", () => {
  it("no learner-facing exam payload contains an option id — start, refresh, overview, saves and refusals", async () => {
    const s = await scenario({ randomize: true });
    const me = await s.signIn(0);
    const view = await startOrResumeAttempt(me.user, s.T);
    const q = byText(view);
    const realIds = [...(await s.snapshots()).values()].flatMap((options) => options.map((o) => o.id));
    expect(realIds).toHaveLength(15);

    await saveResponses(me.user, view.attempt.id, { responses: [{ assessmentQuestionId: q.Single.assessmentQuestionId, selectedOptionIds: [tokenOf(q.Single, "o2")] }] }, at(s.T, 1));
    const payloads = [
      JSON.stringify(view),
      JSON.stringify(await getMyAttempt(me.user, view.attempt.id, at(s.T, 2))),
      JSON.stringify(await getMyExamOverview(me.user, at(s.T, 2))),
      (await post(responsesRoute, me.token, view.attempt.id, "responses", { responses: [{ assessmentQuestionId: q.Multi.assessmentQuestionId, selectedOptionIds: [tokenOf(q.Multi, "o1")] }] })).text,
      // A refused save (a raw option id) doesn't echo any id or token either.
      (await post(responsesRoute, me.token, view.attempt.id, "responses", { responses: [{ assessmentQuestionId: q.Multi.assessmentQuestionId, selectedOptionIds: [realIds[0]] }] })).text,
    ];
    for (const payload of payloads) for (const id of realIds) expect(payload).not.toContain(id);
    expect(payloads[4]).toMatch(/Unknown option/);
  });

  it("sorting the tokens doesn't give back the paper's option order", async () => {
    const s = await scenario(); // options NOT shuffled: shown in paper order, so only the tokens could leak it
    const views = [await startOrResumeAttempt((await s.signIn(0)).user, s.T), await startOrResumeAttempt((await s.signIn(1)).user, s.T)];
    // Paper order is o1…o5. Sorting real ids gives it back; sorting tokens gives an unrelated order.
    const sortedByToken = views.flatMap((v) => Object.values(byText(v)).map((q) => [...q.options].sort((a, b) => (a.id < b.id ? -1 : 1)).map((o) => o.text).join()));
    expect(sortedByToken.filter((order) => order === "o1,o2,o3,o4,o5").length).toBeLessThan(sortedByToken.length);
    const realSorted = [...(await s.snapshots()).values()].map((options) => [...options].sort((a, b) => (a.id < b.id ? -1 : 1)).map((o) => o.text).join());
    expect(realSorted.every((order) => order === "o1,o2,o3,o4,o5")).toBe(true); // why tokens are needed
  });

  it("tokens are stable for the attempt (refresh, new sign-in) and differ between attempts", async () => {
    const s = await scenario({ randomize: true });
    const a = await s.signIn(0);
    const first = await startOrResumeAttempt(a.user, s.T);
    const tokens = (v: AttemptView) => Object.fromEntries(Object.values(byText(v)).map((q) => [q.assessmentQuestionId, q.options.map((o) => o.id).sort()]));
    expect(tokens(await getMyAttempt(a.user, first.attempt.id, at(s.T, 1)))).toEqual(tokens(first));
    expect(tokens(await startOrResumeAttempt((await s.signIn(0, at(s.T, 2))).user, at(s.T, 2)))).toEqual(tokens(first));

    const other = await startOrResumeAttempt((await s.signIn(1)).user, s.T);
    const mine = new Set(Object.values(tokens(first)).flat());
    expect(Object.values(tokens(other)).flat().some((t) => mine.has(t))).toBe(false);
  });

  it("refuses another attempt's token, another question's token, a tampered token and a raw option id — storing nothing", async () => {
    const s = await scenario();
    const a = await s.signIn(0);
    const b = await s.signIn(1);
    const va = await startOrResumeAttempt(a.user, s.T);
    const vb = await startOrResumeAttempt(b.user, s.T);
    const qa = byText(va);
    const qb = byText(vb);
    const good = tokenOf(qa.Single, "o2");
    const realId = (await s.snapshots()).get(qa.Single.assessmentQuestionId)![1].id;
    const attempts = [
      tokenOf(qb.Single, "o2"), // the same option, from learner B's attempt
      tokenOf(qa.Multi, "o2"), // this attempt, but another question
      good.slice(0, -1) + (good.endsWith("A") ? "B" : "A"), // tampered
      realId, // the real option id itself
      "", // empty
    ];
    for (const token of attempts) {
      const save = saveResponses(a.user, va.attempt.id, { responses: [{ assessmentQuestionId: qa.Single.assessmentQuestionId, selectedOptionIds: [token] }] }, at(s.T, 1));
      await expect(save).rejects.toBeInstanceOf(ValidationError);
      await expect(saveResponses(a.user, va.attempt.id, { responses: [{ assessmentQuestionId: qa.Single.assessmentQuestionId, selectedOptionIds: [token] }] }, at(s.T, 1))).rejects.toThrow(/couldn’t be saved/);
    }
    await expect(submitAttempt(a.user, va.attempt.id, { responses: [{ assessmentQuestionId: qa.Single.assessmentQuestionId, selectedOptionIds: [attempts[0]] }] }, at(s.T, 2))).rejects.toBeInstanceOf(ValidationError);
    expect(await db.attemptResponse.count({ where: { attemptId: va.attempt.id } })).toBe(0);
    expect(await db.assessmentAttempt.findUniqueOrThrow({ where: { id: va.attempt.id }, select: { status: true } })).toEqual({ status: "IN_PROGRESS" });
  });

  it("save, restore, submit and scoring work with tokens — single, multiple-answer and case-study MCQs, both randomisations on", async () => {
    const s = await scenario({ randomize: true });
    const me = await s.signIn(0);
    const view = await startOrResumeAttempt(me.user, s.T);
    const q = byText(view);
    const answers = [
      { assessmentQuestionId: q.Single.assessmentQuestionId, selectedOptionIds: [tokenOf(q.Single, "o2")] }, // right
      { assessmentQuestionId: q.Multi.assessmentQuestionId, selectedOptionIds: [tokenOf(q.Multi, "o1"), tokenOf(q.Multi, "o4")] }, // right
      { assessmentQuestionId: q["Case MCQ"].assessmentQuestionId, selectedOptionIds: [tokenOf(q["Case MCQ"], "o1")] }, // wrong
    ];
    await saveResponses(me.user, view.attempt.id, { responses: answers.slice(0, 2) }, at(s.T, 1));

    // Restored as the same tokens, which are among the options shown.
    const restored = await getMyAttempt(me.user, view.attempt.id, at(s.T, 2));
    const back = new Map(restored.responses.map((r) => [r.assessmentQuestionId, r.selectedOptionIds]));
    expect(back.get(q.Single.assessmentQuestionId)).toEqual(answers[0].selectedOptionIds);
    expect([...back.get(q.Multi.assessmentQuestionId)!].sort()).toEqual([...answers[1].selectedOptionIds].sort());

    await submitAttempt(me.user, view.attempt.id, { responses: answers.slice(2) }, at(s.T, 3));
    // Stored and scored as option ids: the right options of the paper.
    const snaps = await s.snapshots();
    const realOf = (aq: string, text: string) => snaps.get(aq)!.find((o) => o.text === text)!.id;
    const stored = new Map((await db.attemptResponse.findMany({ where: { attemptId: view.attempt.id } })).map((r) => [r.assessmentQuestionId, [...storedOptionIds(r.selectedOptionIds)].sort()]));
    expect(stored.get(q.Single.assessmentQuestionId)).toEqual([realOf(q.Single.assessmentQuestionId, "o2")]);
    expect(stored.get(q.Multi.assessmentQuestionId)).toEqual([realOf(q.Multi.assessmentQuestionId, "o1"), realOf(q.Multi.assessmentQuestionId, "o4")].sort());
    expect(stored.get(q["Case MCQ"].assessmentQuestionId)).toEqual([realOf(q["Case MCQ"].assessmentQuestionId, "o1")]);
    // 2 + 2 right, −0.5 for the case study.
    expect((await getAttemptResult(s.admin, view.attempt.id)).result).toMatchObject({ obtained: 3.5, counts: expect.objectContaining({ correct: 2, incorrect: 1 }) });
  });

  it("the exam's routes and the legacy Server Actions take tokens and refuse option ids", async () => {
    const s = await scenario();
    const me = await s.signIn(0);
    const view = await startOrResumeAttempt(me.user, s.T);
    const q = byText(view);
    const realId = (await s.snapshots()).get(q.Single.assessmentQuestionId)![0].id;

    // Route handlers.
    expect((await post(responsesRoute, me.token, view.attempt.id, "responses", { responses: [{ assessmentQuestionId: q.Single.assessmentQuestionId, selectedOptionIds: [tokenOf(q.Single, "o2")] }] })).status).toBe(200);
    expect((await post(responsesRoute, me.token, view.attempt.id, "responses", { responses: [{ assessmentQuestionId: q.Single.assessmentQuestionId, selectedOptionIds: [realId] }] })).status).toBe(400);
    // Legacy Server Actions (still exported): the same service, the same rules.
    jar.set(SESSION_COOKIE_NAME, me.token);
    expect(await actions.saveResponsesAction(view.attempt.id, [{ assessmentQuestionId: q.Multi.assessmentQuestionId, selectedOptionIds: [tokenOf(q.Multi, "o1")] }])).toMatchObject({ ok: true });
    expect(await actions.saveResponsesAction(view.attempt.id, [{ assessmentQuestionId: q.Multi.assessmentQuestionId, selectedOptionIds: [realId] }])).toMatchObject({ ok: false });
    expect(await actions.submitAttemptAction(view.attempt.id, [{ assessmentQuestionId: q["Case MCQ"].assessmentQuestionId, selectedOptionIds: [realId] }])).toMatchObject({ ok: false });
    const submitted = await post(submitRoute, me.token, view.attempt.id, "submit", { responses: [{ assessmentQuestionId: q["Case MCQ"].assessmentQuestionId, selectedOptionIds: [tokenOf(q["Case MCQ"], "o5")] }] });
    expect(submitted.status).toBe(200);
    expect(await db.attemptResponse.count({ where: { attemptId: view.attempt.id } })).toBe(3);
  });

  it("admin and examiner views keep option ids and the paper order", async () => {
    const s = await scenario({ randomize: true });
    const me = await s.signIn(0);
    const view = await startOrResumeAttempt(me.user, s.T);
    const q = byText(view);
    await submitAttempt(me.user, view.attempt.id, { responses: [{ assessmentQuestionId: q.Single.assessmentQuestionId, selectedOptionIds: [tokenOf(q.Single, "o2")] }] }, at(s.T, 3));
    const snaps = await s.snapshots();
    const realO2 = snaps.get(q.Single.assessmentQuestionId)!.find((o) => o.text === "o2")!.id;

    expect((await getAttemptForAdmin(s.admin, view.attempt.id)).responses).toEqual([expect.objectContaining({ assessmentQuestionId: q.Single.assessmentQuestionId, selectedOptionIds: [realO2] })]);
    const detail = await getAttemptResult(s.admin, view.attempt.id);
    const single = detail.questions.find((x) => x.assessmentQuestionId === q.Single.assessmentQuestionId)!;
    expect(single.options.map((o) => o.text)).toEqual(["o1", "o2", "o3", "o4", "o5"]);
    expect(single.options.map((o) => o.id)).toEqual(snaps.get(q.Single.assessmentQuestionId)!.map((o) => o.id));
  });
});
