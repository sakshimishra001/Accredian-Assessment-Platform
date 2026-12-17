import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { db, type DbTx } from "../db";
import { databaseProvider } from "../db-provider";
import { retryTransient, TRANSACTION_RETRY_POLICIES } from "../transaction-retry";
import type { MonitoringEvent, MonitoringEventType } from "./bus";
import { activePresenceStore } from "./active-presence";
import { learnerNotificationTransport, monitoringTransport } from "./transport";

/*
 * Publishing monitoring events only for state that is really in the database. Services emit inside
 * their transaction (where they know the change happened); the events are held and published once
 * the transaction has committed — a rolled-back transaction (one that throws) publishes nothing.
 * Each event is emitted only where the state actually changed (a repeated submit, lock or terminate
 * that changes nothing emits nothing), and one transaction publishes each (type, attempt) once.
 */

const pending = new AsyncLocalStorage<MonitoringEvent[]>();

const ATTEMPT_ENDED: ReadonlySet<MonitoringEventType> = new Set(["ATTEMPT_SUBMITTED", "ATTEMPT_AUTO_SUBMITTED", "ATTEMPT_TERMINATED"]);

/** Record that something changed. Inside `transaction` it waits for the commit; outside, it is published now. */
export function emitMonitoringEvent(
  type: MonitoringEventType,
  assessmentId: string,
  attemptId: string | null = null,
  now: Date = new Date(),
  extra?: { evidenceId: string; evidenceType: "CAMERA" | "SCREEN" } | { notificationId: string } | { eventId: string },
) {
  const event: MonitoringEvent = { type, assessmentId, attemptId, at: now.toISOString(), ...extra };
  const queue = pending.getStore();
  if (queue) queue.push(event);
  else publishSafely([event]);
}

function publishSafely(events: MonitoringEvent[]) {
  const seen = new Set<string>();
  for (const e of events) {
    const key = `${e.type}:${e.assessmentId}:${e.attemptId ?? ""}:${e.evidenceId ?? e.notificationId ?? e.eventId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Live updates are best-effort: the database is the source of truth and dashboards also poll.
    // (In-process transport and presence complete before these calls return, as before.)
    const ignore = () => {};
    // An ended attempt's learner is no longer "online" (presence, phase 6).
    if (e.attemptId && ATTEMPT_ENDED.has(e.type)) activePresenceStore().forget(e.attemptId).catch(ignore);
    monitoringTransport.publish(e).catch(ignore);
    // A notification also goes to the learner's own exam page (phase 8).
    if (e.type === "PROCTOR_NOTIFICATION") learnerNotificationTransport.publish(e).catch(ignore);
  }
}

/** Run `work`; monitoring events emitted inside are published only if it completes without throwing. */
export async function withMonitoringEvents<T>(work: () => Promise<T>): Promise<T> {
  const queue: MonitoringEvent[] = [];
  const result = await pending.run(queue, work);
  publishSafely(queue);
  return result;
}

/** db.$transaction, with monitoring events emitted inside it published after it commits. */
export function transaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
  return withMonitoringEvents(() => db.$transaction(fn));
}

/**
 * `transaction`, run again when it fails transiently (deadlock / write conflict on MySQL; see
 * transaction-retry.ts for the policy — on PostgreSQL it runs exactly once, as before).
 *
 * Each attempt is a whole `transaction`: the failed one was rolled back and its monitoring events —
 * held for the commit — are dropped, never published; only the attempt that commits publishes. Use it
 * only where `fn` has no effect outside the transaction (no root-`db` writes, storage, emails, network
 * calls or non-idempotent in-memory state) and can safely run again with fresh reads. `label` names
 * the operation in retry logs.
 */
export function retryableTransaction<T>(label: string, fn: (tx: DbTx) => Promise<T>): Promise<T> {
  return retryTransient(() => transaction(fn), TRANSACTION_RETRY_POLICIES[databaseProvider], label);
}
