/*
 * LOADTEST cleanup — deletes ONLY records carrying the LOADTEST marker (see common.ts). Dry run by
 * default: it lists what it would delete; pass --confirm to delete.
 *
 *   npx tsx --conditions=react-server --env-file=.env --env-file=.env.loadtest scripts/loadtest/cleanup.ts [--confirm] [--keep-base]
 *
 * Deletes, in this order (each step scoped by the marker):
 *  1. evidence images (from private storage) and their rows   — of LOADTEST assessments only
 *  2. proctor notifications, then attempts (with their answers, proctoring events, extensions)
 *  3. LOADTEST assessments (with their questions, candidates, proctor assignments, settings)
 *  4. communication log entries addressed to @loadtest.invalid or about a LOADTEST assessment
 *  --keep-base stops here (keeps accounts, course, batches, paper for further runs); otherwise:
 *  5. the LOADTEST paper, then its questions
 *  6. LOADTEST batches, then the LOADTEST course
 *  7. LOADTEST users (their sessions go with them)
 * Before deleting anything it re-checks every assessment it found: all of its candidates and
 * attempt owners must be LOADTEST users, otherwise it stops without deleting. Foreign keys that
 * would be broken (a real record pointing at LOADTEST data) make the delete fail rather than cascade.
 * Audit-log entries are kept (the audit log is append-only); their LOADTEST actor becomes null.
 *
 * Evidence images live in the deployed app's private Supabase storage: deleting them needs the same
 * storage settings locally (STORAGE_DRIVER=supabase, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 * SUPABASE_STORAGE_BUCKET / SUPABASE_EVIDENCE_BUCKET as in production) — e.g. in an untracked
 * .env.loadtest. Without them, cleanup stops before touching anything if there is evidence to delete.
 */
import { db } from "@/server/db";
import { evidenceStorageFor } from "@/server/storage";
import {
  ADMIN,
  databaseHost,
  isLoadtestUser,
  loadtestUserWhere,
  LT_ASSESSMENT_PREFIX,
  LT_COURSE_CODE,
  LT_COURSE_NAME,
  LT_DOMAIN,
  LT_NAME_PREFIX,
  LT_PAPER_NAME,
  LT_PROBE_ASSESSMENT_NAME,
  LT_QUESTION_PREFIX,
} from "./common";

const confirm = process.argv.includes("--confirm");
const keepBase = process.argv.includes("--keep-base");

async function main() {
  console.log(`LOADTEST cleanup (${confirm ? "DELETING" : "dry run"}) — database ${databaseHost()}`);
  const users = (await db.user.findMany({ where: loadtestUserWhere, select: { id: true, email: true, name: true } })).filter(isLoadtestUser);
  const userIds = new Set(users.map((u) => u.id));
  const admin = users.find((u) => u.email === ADMIN.email);
  const course = await db.course.findUnique({ where: { code: LT_COURSE_CODE } });
  if (course && course.name !== LT_COURSE_NAME) throw new Error(`Course ${LT_COURSE_CODE} isn't the LOADTEST course — stopping.`);

  const assessments =
    admin && course
      ? await db.assessment.findMany({
          where: { courseId: course.id, createdById: admin.id, OR: [{ name: { startsWith: LT_ASSESSMENT_PREFIX } }, { name: LT_PROBE_ASSESSMENT_NAME }] },
          select: { id: true, name: true, candidates: { select: { learnerId: true } }, attempts: { select: { learnerId: true } } },
        })
      : [];
  // Safety: every candidate and attempt owner of every assessment must be a LOADTEST user.
  for (const a of assessments) {
    const foreign = [...a.candidates, ...a.attempts].filter((x) => !userIds.has(x.learnerId));
    if (foreign.length) throw new Error(`"${a.name}" involves ${foreign.length} non-LOADTEST learner(s) — stopping without deleting anything.`);
  }
  const assessmentIds = assessments.map((a) => a.id);
  const evidence = await db.proctoringEvidence.findMany({ where: { assessmentId: { in: assessmentIds } }, select: { id: true, storagePath: true, storageDriver: true } });
  const attemptsCount = await db.assessmentAttempt.count({ where: { assessmentId: { in: assessmentIds } } });
  const notifications = await db.proctorNotification.count({ where: { assessmentId: { in: assessmentIds } } });
  const paper = course ? await db.questionPaper.findFirst({ where: { courseId: course.id, name: LT_PAPER_NAME } }) : null;
  const questions = admin ? await db.question.count({ where: { createdById: admin.id, text: { startsWith: LT_QUESTION_PREFIX } } }) : 0;
  const batches = course ? await db.batch.findMany({ where: { courseId: course.id, name: { startsWith: LT_NAME_PREFIX } }, select: { id: true, name: true } }) : [];
  const commLogs = await db.communicationLog.count({ where: { OR: [{ recipientEmail: { endsWith: `@${LT_DOMAIN}` } }, { assessmentId: { in: assessmentIds } }] } });

  console.log(`  evidence images: ${evidence.length}`);
  console.log(`  notifications: ${notifications}`);
  console.log(`  attempts (with answers, events, extensions): ${attemptsCount}`);
  console.log(`  assessments: ${assessments.length}${assessments.length ? ` (${assessments.map((a) => a.name).join(", ")})` : ""}`);
  console.log(`  communication log entries: ${commLogs}`);
  if (!keepBase) {
    console.log(`  paper: ${paper ? 1 : 0}, questions: ${questions}`);
    console.log(`  batches: ${batches.length}, course: ${course ? 1 : 0}`);
    console.log(`  users: ${users.length}`);
  } else console.log("  (--keep-base: accounts, course, batches and paper are kept)");
  if (!confirm) {
    console.log("\nDry run — nothing deleted. Re-run with --confirm to delete exactly the above.");
    return;
  }

  // 1. Evidence: the stored image first, then its row (never a row without deleting its image).
  for (const e of evidence) {
    const store = evidenceStorageFor(e.storageDriver);
    await store.delete(e.storagePath);
    await db.proctoringEvidence.delete({ where: { id: e.id } });
  }
  // 2–4.
  await db.proctorNotification.deleteMany({ where: { assessmentId: { in: assessmentIds } } });
  await db.assessmentAttempt.deleteMany({ where: { assessmentId: { in: assessmentIds } } });
  await db.communicationLog.deleteMany({ where: { OR: [{ recipientEmail: { endsWith: `@${LT_DOMAIN}` } }, { assessmentId: { in: assessmentIds } }] } });
  await db.assessment.deleteMany({ where: { id: { in: assessmentIds } } });
  if (!keepBase) {
    // 5–7.
    if (paper) await db.questionPaper.delete({ where: { id: paper.id } });
    if (admin) await db.question.deleteMany({ where: { createdById: admin.id, text: { startsWith: LT_QUESTION_PREFIX } } });
    await db.batch.deleteMany({ where: { id: { in: batches.map((b) => b.id) } } });
    if (course) await db.course.delete({ where: { id: course.id } });
    await db.user.deleteMany({ where: { id: { in: [...userIds] } } });
  }
  console.log("\nLOADTEST data deleted.");
}

main()
  .then(() => db.$disconnect())
  .catch(async (err) => {
    console.error("cleanup stopped:", err.message ?? err);
    await db.$disconnect();
    process.exit(1);
  });
