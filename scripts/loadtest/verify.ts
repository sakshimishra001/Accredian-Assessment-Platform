/*
 * LOADTEST verification — after a k6 run, check the database (and a few live authorization
 * probes) against the plan the learners followed (loadtest/plan.mjs). Read-only, except that the
 * probes sign in LOADTEST accounts (which creates sessions for them).
 *
 *   LOADTEST_BASE_URL=… LOADTEST_PASSWORD=… npx tsx --conditions=react-server --env-file=.env \
 *     scripts/loadtest/verify.ts --users 10 --profile quick [--k6-summary loadtest/results/k6-10.json] [--evidence-sample 20]
 *
 * FAIL on: a learner without an attempt, a missing or duplicate submission, a wrong final status,
 * a lost or wrong answer, a wrong deadline (extension not received / not inherited), a lost or
 * extra counted violation, a wrong objective score, evidence that is the wrong size or whose bytes
 * differ from the fixture, or an authorization leak. Writes loadtest/results/verify-<time>.json.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AttemptStatus } from "@/generated/prisma/enums";
import { db } from "@/server/db";
import { effectiveDeadline } from "@/server/services/attempts";
import { loadResultAttempt, resultOf } from "@/server/services/results";
import { toStringArray } from "@/lib/json-arrays";
import * as plan from "../../loadtest/plan.mjs";
import { Client } from "../../loadtest/scripts/lib.mjs";
import { argValue, databaseHost, GENERATED, readRunFile, ROOT } from "./common";

const MIN = 60_000;
const failures: string[] = [];
const notes: string[] = [];
const fail = (msg: string) => failures.push(msg);

async function main() {
  const run = readRunFile();
  const users = Number(argValue("--users", "0"));
  const profile = argValue("--profile", "");
  if (!users || (profile !== "quick" && profile !== "full")) throw new Error("Pass --users <n> and --profile quick|full (as given to k6).");
  console.log(`verifying run ${run.runId} (${users} learners, ${profile}) on ${databaseHost()}`);

  const assessment = await db.assessment.findUniqueOrThrow({
    where: { id: run.assessmentId },
    select: { id: true, name: true, timingMode: true, endAt: true, durationMinutes: true, pausedAt: true, batchExtensionSeconds: true },
  });
  if (!assessment.name.startsWith("LOADTEST ")) throw new Error("run.json doesn't point at a LOADTEST assessment.");
  const attempts = await db.assessmentAttempt.findMany({
    where: { assessmentId: run.assessmentId },
    include: {
      learner: { select: { email: true } },
      responses: { select: { assessmentQuestionId: true, selectedOptionIds: true, textAnswer: true } },
      proctoringEvents: { select: { eventType: true, violationNumber: true } },
      extensions: { select: { bulkOperationId: true, minutes: true, createdAt: true } },
    },
  });
  const byEmail = new Map(attempts.map((a) => [a.learner.email, a]));
  const grant = await db.auditLog.findFirst({ where: { action: "attempt.bulk_time_extended", entityId: run.assessmentId }, orderBy: { createdAt: "asc" } });
  const grantAt = grant?.createdAt ?? null;
  if (!grantAt) fail("No batch extension was recorded for this run (the admin step didn't run or failed).");
  else if (assessment.batchExtensionSeconds !== plan.EXTENSION_MINUTES * 60) fail(`Assessment batch extension is ${assessment.batchExtensionSeconds}s, expected ${plan.EXTENSION_MINUTES * 60}s.`);

  const submitAudits = await db.auditLog.groupBy({
    by: ["entityId"],
    where: { action: { in: ["attempt.submitted", "attempt.auto_submitted"] }, entityId: { in: attempts.map((a) => a.id) } },
    _count: { _all: true },
  });
  const submitCount = new Map(submitAudits.map((g) => [g.entityId, g._count._all]));

  let scoresChecked = 0;
  for (let i = 1; i <= users; i++) {
    const email = run.learners[i - 1].email;
    const a = byEmail.get(email);
    if (!a) {
      fail(`learner ${i}: no attempt (couldn't start)`);
      continue;
    }
    // Submission: exactly once, with the expected kind.
    const expectedStatus = plan.submitsManually(i) || profile === "quick" ? AttemptStatus.SUBMITTED : AttemptStatus.AUTO_SUBMITTED;
    if (a.status === AttemptStatus.IN_PROGRESS) fail(`learner ${i}: still in progress (missing submission)`);
    else if (a.status !== expectedStatus) fail(`learner ${i}: status ${a.status}, expected ${expectedStatus}`);
    const n = submitCount.get(a.id) ?? 0;
    if (a.status !== AttemptStatus.IN_PROGRESS && n !== 1) fail(`learner ${i}: ${n} submission records (expected exactly 1)`);

    // Answers: the plan's final answer for every question.
    const responses = new Map(a.responses.map((r) => [r.assessmentQuestionId, r]));
    for (const q of run.questions) {
      const r = responses.get(q.assessmentQuestionId);
      if (q.kind === "MCQ") {
        const want = q.optionIds[plan.mcqFinalOption(i, q.index)];
        const chosen = r ? toStringArray(r.selectedOptionIds, "AttemptResponse.selectedOptionIds") : [];
        if (!r || chosen.length !== 1 || chosen[0] !== want) fail(`learner ${i}: MCQ ${q.index + 1} answer lost or wrong`);
      } else if (!r || r.textAnswer !== plan.saText(i, q.index)) fail(`learner ${i}: short answer ${q.index + 1} lost or wrong`);
    }

    // Deadline: start + 30 min (capped at the window end) + the batch extension, for those in
    // progress at the grant and for those who started after it.
    const base = Math.min(a.startedAt.getTime() + assessment.durationMinutes * MIN, assessment.endAt.getTime());
    const inProgressAtGrant = grantAt && a.startedAt <= grantAt && (a.submittedAt === null || a.submittedAt > grantAt);
    const startedAfterGrant = grantAt && a.startedAt > grantAt;
    const expectExt = grantAt && (inProgressAtGrant || startedAfterGrant) ? plan.EXTENSION_MINUTES * 60 : 0;
    if (a.extensionSeconds !== expectExt) fail(`learner ${i}: extension ${a.extensionSeconds}s, expected ${expectExt}s (${startedAfterGrant ? "started after the grant — should inherit" : "running at the grant"})`);
    const deadline = effectiveDeadline(a, assessment, new Date()).getTime();
    if (deadline !== base + expectExt * 1000) fail(`learner ${i}: deadline ${new Date(deadline).toISOString()}, expected ${new Date(base + expectExt * 1000).toISOString()}`);
    if (a.status === AttemptStatus.AUTO_SUBMITTED && a.submittedAt?.getTime() !== deadline) fail(`learner ${i}: auto-submitted at ${a.submittedAt?.toISOString()}, deadline ${new Date(deadline).toISOString()}`);
    if (inProgressAtGrant && !a.extensions.some((e) => e.bulkOperationId && e.minutes === plan.EXTENSION_MINUTES)) fail(`learner ${i}: running at the grant but has no batch grant record`);

    // Counted violations: exactly the plan's.
    const counted = a.proctoringEvents.filter((e) => e.violationNumber !== null).length;
    if (counted !== plan.expectedCountedViolations(i)) fail(`learner ${i}: ${counted} counted violations, expected ${plan.expectedCountedViolations(i)}`);
    if (a.focusViolations !== counted) fail(`learner ${i}: violation counter ${a.focusViolations} ≠ ${counted} counted events`);

    // Objective score.
    const row = await loadResultAttempt(db, a.id);
    if (row) {
      const result = resultOf(row);
      const objective = result.questions.filter((q) => q.kind === "objective").reduce((s, q) => s + (q.awarded ?? 0), 0);
      if (objective !== plan.expectedObjectiveScore(i)) fail(`learner ${i}: objective score ${objective}, expected ${plan.expectedObjectiveScore(i)}`);
      scoresChecked++;
    }
  }
  const extra = attempts.filter((a) => !run.learners.slice(0, users).some((l) => l.email === a.learner.email));
  if (extra.length) fail(`${extra.length} attempts by learners outside this run's ${users}`);

  // Evidence: count, size, type — and the stored bytes (downloaded through the proctor route).
  const fixtures = JSON.parse(readFileSync(path.join(GENERATED, "fixtures.json"), "utf8")) as Record<string, { bytes: number; sha256: string }>;
  const evidence = await db.proctoringEvidence.findMany({ where: { assessmentId: run.assessmentId }, select: { id: true, attemptId: true, type: true, fileSize: true, mimeType: true } });
  for (const e of evidence) if (e.fileSize !== fixtures[e.type].bytes || e.mimeType !== "image/jpeg") fail(`evidence ${e.id}: ${e.fileSize} bytes ${e.mimeType}, expected ${fixtures[e.type].bytes} image/jpeg`);
  const summaryPath = argValue("--k6-summary");
  let k6: Record<string, { count?: number }> = {};
  if (summaryPath) {
    k6 = (JSON.parse(readFileSync(path.resolve(ROOT, summaryPath), "utf8")) as { metrics: Record<string, { count?: number }> }).metrics;
    const uploaded = k6.evidence_uploaded?.count ?? 0;
    if (uploaded !== evidence.length) fail(`evidence: k6 saw ${uploaded} successful uploads, the database has ${evidence.length}`);
    const sent = k6.notification_sent?.count ?? 0;
    const stored = await db.proctorNotification.count({ where: { assessmentId: run.assessmentId } });
    if (sent !== stored) fail(`notifications: k6 sent ${sent}, the database has ${stored}`);
    const savedK6 = k6.save_ok?.count ?? 0;
    notes.push(`k6: ${savedK6} acknowledged answer saves, ${uploaded} evidence uploads, ${sent} notifications`);
  } else notes.push("No --k6-summary given: evidence / notification counts not cross-checked with k6.");

  const base = process.env.LOADTEST_BASE_URL;
  const password = process.env.LOADTEST_PASSWORD;
  if (base && password) {
    const { actions } = JSON.parse(readFileSync(path.join(GENERATED, "actions.json"), "utf8")) as { actions: Record<string, string> };
    // Evidence bytes, through the proctor route (authorized, signed URL).
    const proctor = new Client(base);
    if ((await proctor.login("/login", actions.loginAction, { email: run.proctors[0].email, password })).ok) {
      const sample = argValue("--evidence-sample", "20") === "all" ? evidence : evidence.slice(0, Number(argValue("--evidence-sample", "20")));
      for (const e of sample) {
        const res = await proctor.request(`/api/proctor/assessments/${run.assessmentId}/attempts/${e.attemptId}/evidence/${e.id}`);
        const loc = res.headers.get("location");
        const img = loc ? await fetch(loc) : res;
        const bytes = Buffer.from(await img.arrayBuffer());
        if (createHash("sha256").update(bytes).digest("hex") !== fixtures[e.type].sha256) fail(`evidence ${e.id}: stored bytes differ from the uploaded fixture (HTTP ${img.status})`);
      }
      notes.push(`evidence integrity: ${sample.length} of ${evidence.length} images downloaded and hashed`);
    } else fail("could not sign in proctor 1 for the evidence integrity check");

    // Authorization probes with real ids.
    if (users >= 2 && byEmail.get(run.learners[1].email)) {
      const other = byEmail.get(run.learners[1].email)!.id;
      const l1 = new Client(base);
      if ((await l1.login("/learner/login", actions.learnerLoginAction, { email: run.learners[0].email, password })).ok) {
        const probes: [string, Promise<Response>, number[]][] = [
          ["learner 1 reads learner 2's notifications", l1.request(`/api/attempts/${other}/notifications`), [404]],
          ["learner 1 sends presence for learner 2", l1.request(`/api/attempts/${other}/presence`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ connectionId: "probe-0000-0000" }) }), [404, 409]],
          ["learner 1 opens learner 2's result", l1.request(`/learner/results/${other}`), [404]],
          ["learner 1 opens the proctor stream", l1.request(`/api/proctor/assessments/${run.assessmentId}/stream`), [403]],
        ];
        for (const [what, p, ok] of probes) {
          const r = await p;
          await r.body?.cancel();
          if (!ok.includes(r.status)) fail(`authorization: ${what} → HTTP ${r.status} (expected ${ok.join("/")})`);
        }
      } else fail("could not sign in learner 1 for the authorization probes");
    }
    const outsider = new Client(base);
    if ((await outsider.login("/login", actions.loginAction, { email: run.unassignedProctor.email, password })).ok) {
      for (const [what, url] of [
        ["unassigned proctor opens the monitoring page", `/proctor/assessments/${run.assessmentId}`],
        ["unassigned proctor opens the live stream", `/api/proctor/assessments/${run.assessmentId}/stream`],
        ...(evidence[0] ? [["unassigned proctor opens evidence", `/api/proctor/assessments/${run.assessmentId}/attempts/${evidence[0].attemptId}/evidence/${evidence[0].id}`]] : []),
      ] as [string, string][]) {
        const r = await outsider.request(url);
        await r.body?.cancel();
        if (r.status !== 404) fail(`authorization: ${what} → HTTP ${r.status} (expected 404)`);
      }
    } else fail("could not sign in the unassigned proctor for the authorization probes");
  } else notes.push("LOADTEST_BASE_URL / LOADTEST_PASSWORD not set: evidence bytes and authorization probes skipped.");

  const report = { runId: run.runId, users, profile, checkedAt: new Date().toISOString(), attempts: attempts.length, scoresChecked, evidence: evidence.length, passed: failures.length === 0, failures, notes };
  mkdirSync(path.join(ROOT, "loadtest", "results"), { recursive: true });
  const file = path.join(ROOT, "loadtest", "results", `verify-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  for (const n of notes) console.log(`note: ${n}`);
  if (failures.length) {
    console.log(`\nFAIL — ${failures.length} problem(s):`);
    for (const f of failures.slice(0, 50)) console.log(`  ✗ ${f}`);
  } else console.log(`\nPASS — ${users} learners: starts, submissions, answers, deadlines, violations, scores${evidence.length ? ", evidence" : ""} all as planned.`);
  console.log(`report: ${file}`);
  if (failures.length) process.exitCode = 1;
}

main()
  .then(() => db.$disconnect())
  .catch(async (err) => {
    console.error(err);
    await db.$disconnect();
    process.exit(1);
  });
