/*
 * LOADTEST seed — creates ONLY dedicated, marked load-test data (see common.ts) and writes
 * loadtest/.generated/run.json for the k6 / Playwright / SSE / verify tools.
 *
 *   LOADTEST_PASSWORD=… npx tsx --conditions=react-server --env-file=.env scripts/loadtest/seed.ts --confirm [--lead-minutes 4] [--base-only]
 *
 * Idempotent base data (created once, reused): 100 learners, 5 proctors, 1 unassigned proctor,
 * 1 admin, 1 probe learner; the LOADTEST course, batch (100 learners) and probe batch; the LOADTEST
 * paper (20 MCQs + 2 short answers). Every run adds a NEW "LOADTEST Assessment <run>" (each learner
 * has one attempt per assessment), starting --lead-minutes from now: 30-minute duration in a 35-minute
 * window, proctoring with focus + clipboard monitoring (limit 20, WARN — never locks), camera required
 * with snapshots, screen monitoring, fullscreen OFF, no randomization, the 5 proctors assigned.
 * It also keeps one long-running "LOADTEST Probe Assessment" (for discovering the deployed build's
 * server-action ids without touching the run's learners).
 *
 * Results visibility: "Immediately" is only allowed for objective-only assessments; this one has 2
 * short answers (as specified), so results are "on publish" — see loadtest/README.md.
 *
 * Everything is created through the application's own services (as an administrator would), except
 * the accounts themselves (created directly with a bcrypt password, like the integration tests do).
 */
import { randomUUID } from "node:crypto";
import { Role, UserStatus } from "@/generated/prisma/enums";
import { hashPassword } from "@/server/auth/password";
import type { SessionUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { createAssessment, publishAssessmentForBatch } from "@/server/services/assessments";
import { assignProctor } from "@/server/services/proctor-assignments";
import { addPaperQuestion, addSection, createQuestionPaper } from "@/server/services/question-papers";
import { correctOption, MCQ_COUNT, OPTIONS_PER_MCQ, SA_COUNT } from "../../loadtest/plan.mjs";
import {
  ADMIN,
  argValue,
  databaseHost,
  isLoadtestUser,
  LEARNER_COUNT,
  learnerEmail,
  learnerName,
  loadtestPassword,
  LT_ASSESSMENT_PREFIX,
  LT_BATCH_NAME,
  LT_COURSE_CODE,
  LT_COURSE_NAME,
  LT_PAPER_NAME,
  LT_PROBE_ASSESSMENT_NAME,
  LT_PROBE_BATCH_NAME,
  LT_QUESTION_PREFIX,
  PROBE_LEARNER,
  PROCTOR_COUNT,
  proctorEmail,
  proctorName,
  requireFlag,
  UNASSIGNED_PROCTOR,
  writeRunFile,
  type RunFile,
} from "./common";

const MIN = 60_000;
const atMinute = (d: Date) => {
  const x = new Date(d);
  x.setSeconds(0, 0);
  return x;
};

async function ensureUser(email: string, name: string, role: Role, passwordHash: string) {
  const existing = await db.user.findUnique({ where: { email } });
  if (existing) {
    // Never touch an account that isn't ours (the marker must hold on both email and name).
    if (!isLoadtestUser(existing)) throw new Error(`Refusing to reuse ${email}: it exists but isn't a LOADTEST account.`);
    if (existing.role !== role) throw new Error(`${email} exists with role ${existing.role}, expected ${role}.`);
    return db.user.update({ where: { id: existing.id }, data: { passwordHash, status: UserStatus.ACTIVE } });
  }
  return db.user.create({ data: { email, name, role, status: UserStatus.ACTIVE, passwordHash } });
}

async function ensureBatch(courseId: string, name: string, memberIds: string[]) {
  const batch = (await db.batch.findFirst({ where: { courseId, name } })) ?? (await db.batch.create({ data: { courseId, name } }));
  for (const userId of memberIds) {
    await db.batchMember.upsert({ where: { batchId_userId: { batchId: batch.id, userId } }, create: { batchId: batch.id, userId }, update: {} });
  }
  return batch;
}

async function ensurePaper(admin: SessionUser, courseId: string) {
  const existing = await db.questionPaper.findFirst({ where: { courseId, name: LT_PAPER_NAME } });
  if (existing) return existing.id;
  const paper = await createQuestionPaper(admin, { name: LT_PAPER_NAME, courseId, description: "LOADTEST — synthetic paper for load testing." });
  const mcqs = await addSection(admin, paper.id, { title: "LOADTEST Multiple choice" });
  for (let q = 0; q < MCQ_COUNT; q++) {
    await addPaperQuestion(admin, mcqs.id, {
      type: "MCQ_SINGLE",
      text: `${LT_QUESTION_PREFIX}Question ${q + 1}: pick the correct option`,
      marks: 1,
      negativeMarks: 0,
      topic: "LOADTEST",
      difficulty: "EASY",
      options: Array.from({ length: OPTIONS_PER_MCQ }, (_, o) => ({ text: `LT-Q${String(q + 1).padStart(2, "0")} option ${String.fromCharCode(65 + o)}`, isCorrect: o === correctOption(q) })),
    });
  }
  const written = await addSection(admin, paper.id, { title: "LOADTEST Short answers" });
  for (let q = 0; q < SA_COUNT; q++) {
    await addPaperQuestion(admin, written.id, { type: "SHORT_ANSWER", text: `${LT_QUESTION_PREFIX}Short answer ${q + 1}: write one sentence`, marks: 5, topic: "LOADTEST", difficulty: "EASY" });
  }
  return paper.id;
}

/** The assessment settings shared by run and probe assessments. */
function assessmentInput(name: string, batchId: string, paperId: string, startAt: Date, endAt: Date, maxAttempts: number) {
  return {
    name,
    description: "LOADTEST — synthetic assessment for load testing. Not a real exam.",
    batchId,
    paperId,
    type: "MIXED",
    durationMinutes: 30,
    startAt,
    endAt,
    timingMode: "WINDOW",
    maxAttempts,
    passingMarks: 10,
    resultVisibility: "ON_PUBLISH",
    randomizeQuestions: false,
    randomizeOptions: false,
    allowResume: true,
    calculatorEnabled: true,
    calculatorType: "BASIC",
    proctoringEnabled: true,
    focusMonitoringEnabled: true,
    focusMaxViolations: 20,
    focusViolationAction: "WARN",
    fullscreenEnabled: false,
    clipboardMonitoringEnabled: true,
    cameraRequired: true,
    faceDetectionEnabled: false,
    cameraSnapshotsEnabled: true,
    screenMonitoringEnabled: true,
  };
}

async function createPublished(admin: SessionUser, input: ReturnType<typeof assessmentInput>, proctorIds: string[]) {
  const a = await createAssessment(admin, input);
  for (const id of proctorIds) await assignProctor(admin, a.id, id);
  await publishAssessmentForBatch(admin, a.id);
  return a.id;
}

async function main() {
  requireFlag("--confirm", "create LOADTEST data");
  const password = loadtestPassword();
  const leadMinutes = Number(argValue("--lead-minutes", "4"));
  console.log(`LOADTEST seed → database ${databaseHost()}`);

  const hash = await hashPassword(password);
  const adminUser = await ensureUser(ADMIN.email, ADMIN.name, Role.ADMIN, hash);
  const admin: SessionUser = { id: adminUser.id, email: adminUser.email, name: adminUser.name, role: adminUser.role };
  const learners = [];
  for (let i = 1; i <= LEARNER_COUNT; i++) learners.push(await ensureUser(learnerEmail(i), learnerName(i), Role.LEARNER, hash));
  const proctors = [];
  for (let i = 1; i <= PROCTOR_COUNT; i++) proctors.push(await ensureUser(proctorEmail(i), proctorName(i), Role.REVIEWER, hash));
  await ensureUser(UNASSIGNED_PROCTOR.email, UNASSIGNED_PROCTOR.name, Role.REVIEWER, hash);
  const probeLearner = await ensureUser(PROBE_LEARNER.email, PROBE_LEARNER.name, Role.LEARNER, hash);
  console.log(`accounts: ${learners.length} learners, ${proctors.length} proctors (+1 unassigned), 1 admin, 1 probe learner`);

  const course =
    (await db.course.findUnique({ where: { code: LT_COURSE_CODE } })) ?? (await db.course.create({ data: { code: LT_COURSE_CODE, name: LT_COURSE_NAME, description: "LOADTEST — synthetic course." } }));
  if (course.name !== LT_COURSE_NAME) throw new Error(`Course ${LT_COURSE_CODE} exists but isn't the LOADTEST course.`);
  const batch = await ensureBatch(course.id, LT_BATCH_NAME, learners.map((l) => l.id));
  const probeBatch = await ensureBatch(course.id, LT_PROBE_BATCH_NAME, [probeLearner.id]);
  const paperId = await ensurePaper(admin, course.id);

  // The probe assessment: long-running, for discovering the deployed build's action ids.
  const now = new Date();
  let probe = await db.assessment.findFirst({
    where: { name: LT_PROBE_ASSESSMENT_NAME, courseId: course.id, createdById: admin.id, endAt: { gt: new Date(now.getTime() + 24 * 60 * MIN) }, status: { notIn: ["ARCHIVED", "DRAFT"] } },
    select: { id: true, _count: { select: { attempts: true } } },
  });
  if (!probe || probe._count.attempts >= 9) {
    const start = atMinute(new Date(now.getTime() + 2 * MIN));
    const id = await createPublished(admin, assessmentInput(LT_PROBE_ASSESSMENT_NAME, probeBatch.id, paperId, start, new Date(start.getTime() + 7 * 24 * 60 * MIN), 10), [proctors[0].id]);
    probe = { id, _count: { attempts: 0 } };
    console.log(`probe assessment created (opens ${start.toISOString()})`);
  }

  if (process.argv.includes("--base-only")) {
    console.log("base data ready (no run assessment created: --base-only)");
    return;
  }

  // A new run assessment.
  const runId = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13) + "-" + randomUUID().slice(0, 4);
  const startAt = atMinute(new Date(now.getTime() + (leadMinutes + 1) * MIN));
  const endAt = new Date(startAt.getTime() + 35 * MIN);
  const name = `${LT_ASSESSMENT_PREFIX}${runId}`;
  const assessmentId = await createPublished(admin, assessmentInput(name, batch.id, paperId, startAt, endAt, 1), proctors.map((p) => p.id));

  const aqs = await db.assessmentQuestion.findMany({ where: { assessmentId }, orderBy: { position: "asc" }, select: { id: true, snapshot: true } });
  let mcq = 0;
  let sa = 0;
  const questions: RunFile["questions"] = aqs.map((aq) => {
    const snap = aq.snapshot as { type: string; options: { id: string; text: string; position: number }[] };
    if (snap.type === "SHORT_ANSWER") return { index: sa++, kind: "SA", assessmentQuestionId: aq.id, optionIds: [], optionTexts: [] };
    const opts = [...snap.options].sort((x, y) => x.position - y.position);
    return { index: mcq++, kind: "MCQ", assessmentQuestionId: aq.id, optionIds: opts.map((o) => o.id), optionTexts: opts.map((o) => o.text) };
  });
  if (mcq !== MCQ_COUNT || sa !== SA_COUNT) throw new Error(`Expected ${MCQ_COUNT} MCQs and ${SA_COUNT} short answers, got ${mcq} and ${sa}.`);

  writeRunFile({
    runId,
    createdAt: new Date().toISOString(),
    baseUrl: process.env.LOADTEST_BASE_URL ?? null,
    assessmentId,
    assessmentName: name,
    startAt: startAt.toISOString(),
    endAt: endAt.toISOString(),
    durationMinutes: 30,
    questions,
    learners: learners.map((l, i) => ({ index: i + 1, email: l.email })),
    proctors: proctors.map((p, i) => ({ index: i + 1, email: p.email })),
    unassignedProctor: { email: UNASSIGNED_PROCTOR.email },
    admin: { email: ADMIN.email },
    probe: { assessmentId: probe.id, learnerEmail: PROBE_LEARNER.email },
  });
  console.log(`run ${runId}: "${name}" opens ${startAt.toISOString()} (in ~${leadMinutes + 1} min), closes ${endAt.toISOString()}`);
  console.log("wrote loadtest/.generated/run.json");
}

main()
  .then(() => db.$disconnect())
  .catch(async (err) => {
    console.error(err);
    await db.$disconnect();
    process.exit(1);
  });
