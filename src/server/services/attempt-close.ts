import "server-only";
import { AttemptStatus, EvaluationStatus } from "@/generated/prisma/enums";
import type { QuestionSnapshot } from "@/lib/questions/snapshot";
import { AuditAction } from "../audit";
import type { DbTx } from "../db";
import { emitMonitoringEvent } from "../realtime/publish";
import { needsManualMarks } from "./evaluation-status";

/**
 * "End now": close every attempt of the assessment that is still running, inside the transaction
 * that ends the assessment — in both timing modes, including FULL_DURATION attempts (whose own
 * deadline would otherwise outlive the assessment) and attempts given extra time.
 *
 * An attempt is closed exactly as a deadline auto-submit closes it: AUTO_SUBMITTED at `endedAt`, with
 * the answers saved until then kept and scored, its evaluation status set (PENDING when an answer
 * needs an examiner, otherwise COMPLETED — as `setInitialEvaluationStatus`), one audit entry each and
 * a live update once the transaction commits. Set-based: a fixed number of statements, however many
 * learners are taking the assessment.
 *
 * Concurrency (the caller has already moved the assessment out of ACTIVE in this transaction):
 * - Starts: `startOrResumeAttempt` locks its candidate row first. Locking the assessment's candidate
 *   rows here makes a start in flight finish first (its attempt is then closed below) and a later
 *   start wait, then see the ended assessment and be refused.
 * - Saves, submits, proctoring events: they lock the attempt row (`lockInProgress`). Locking the
 *   running attempts here makes them wait for this transaction and then find the attempt closed; an
 *   attempt submitted just before is no longer IN_PROGRESS and is left as it is.
 * Returns the ids of the attempts closed.
 */
export async function closeRunningAttempts(tx: DbTx, assessmentId: string, endedAt: Date, endedById: string): Promise<string[]> {
  await tx.assessmentCandidate.updateMany({ where: { assessmentId }, data: { assessmentId } });
  await tx.assessmentAttempt.updateMany({ where: { assessmentId, status: AttemptStatus.IN_PROGRESS }, data: { status: AttemptStatus.IN_PROGRESS } });
  const running = await tx.assessmentAttempt.findMany({ where: { assessmentId, status: AttemptStatus.IN_PROGRESS }, select: { id: true } });
  if (running.length === 0) return [];
  const ids = running.map((a) => a.id);

  // Which attempts have an answer an examiner must mark (one read for all of them).
  const snapshots = new Map(
    (await tx.assessmentQuestion.findMany({ where: { assessmentId }, select: { id: true, snapshot: true } })).map((q) => [q.id, q.snapshot as unknown as QuestionSnapshot]),
  );
  const responses = await tx.attemptResponse.findMany({
    where: { attemptId: { in: ids } },
    select: { attemptId: true, assessmentQuestionId: true, textAnswer: true, _count: { select: { attachments: true } } },
  });
  const pending = new Set(
    responses.filter((r) => { const snap = snapshots.get(r.assessmentQuestionId); return !!snap && needsManualMarks(snap, r.textAnswer, r._count.attachments); }).map((r) => r.attemptId),
  );
  const closed = { status: AttemptStatus.AUTO_SUBMITTED, submittedAt: endedAt };
  const pendingIds = ids.filter((id) => pending.has(id));
  const completedIds = ids.filter((id) => !pending.has(id));
  if (pendingIds.length) {
    await tx.assessmentAttempt.updateMany({ where: { id: { in: pendingIds }, status: AttemptStatus.IN_PROGRESS }, data: { ...closed, evaluationStatus: EvaluationStatus.PENDING } });
  }
  if (completedIds.length) {
    await tx.assessmentAttempt.updateMany({
      where: { id: { in: completedIds }, status: AttemptStatus.IN_PROGRESS },
      data: { ...closed, evaluationStatus: EvaluationStatus.COMPLETED, evaluationFinalizedAt: endedAt },
    });
  }

  await tx.auditLog.createMany({
    data: ids.map((id) => ({
      actorId: null,
      action: AuditAction.ATTEMPT_AUTO_SUBMITTED,
      entityType: "AssessmentAttempt",
      entityId: id,
      metadata: { assessmentId, deadline: endedAt.toISOString(), trigger: "end_now", endedById },
    })),
  });
  for (const id of ids) emitMonitoringEvent("ATTEMPT_AUTO_SUBMITTED", assessmentId, id, endedAt);
  return ids;
}
