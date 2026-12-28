import "server-only";
import { after } from "next/server";
import type { CommunicationEvent } from "@/generated/prisma/enums";
import { DeliveryStatus } from "@/generated/prisma/enums";
import { db } from "../db";
import { sqlDialect } from "../sql-dialect";
import { emailProvider } from "./index";
import { charCount, fitSubject, PROVIDER_MESSAGE_ID_MAX_CHARS, SUBJECT_MAX_CHARS, storableProviderMessageId } from "./stored-fields";

/*
 * Database-backed email outbox. A request only records each rendered email as a PENDING row in
 * communication_logs and returns. Delivery happens afterwards: right after the response (Next.js
 * after()) and from the standalone worker (`npm run outbox:work`), which also picks up retries.
 *
 * Workers claim rows atomically (FOR UPDATE SKIP LOCKED), marking them SENDING with a lease
 * (lockedUntil); a row whose worker died is taken over once its lease has passed. A provider failure
 * is retried with exponential backoff up to OUTBOX_MAX_ATTEMPTS, then the row is FAILED; a permanent
 * refusal (e.g. the relay rejected the recipient with a 5xx) is FAILED at once. "outbox"
 * (no email service) records NOT_DELIVERED.
 *
 * Ownership (fencing): a claim's lockedUntil is its token. A row can only be claimed again after
 * that lease has passed, so each claim of a row sets a later lockedUntil than the last. The pass reads
 * each claimed row's stored lockedUntil once, right after claiming. Every later read and write
 * matches id + SENDING + that value, so a worker that lost its lease (or handed the row back)
 * changes nothing. This assumes the clocks of the processes claiming rows (web and workers) agree
 * to within the lease, since `now` is each process's own clock.
 *
 * Lease budget: a pass starts no new email once half the lease has gone (OUTBOX_PASS_BUDGET_MS) and
 * hands the rest back, so an email that starts has at least that long left on its lease.
 *
 * Delivery is AT-LEAST-ONCE, not exactly-once: if a worker dies (or its lease runs out) after the
 * provider accepted an email but before SENT is recorded, the row is claimed again and sent again.
 */

export const OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_LEASE_MS = 5 * 60_000;
/** No email is started after this much of a pass; the rest go back to PENDING (half the lease). */
export const OUTBOX_PASS_BUDGET_MS = OUTBOX_LEASE_MS / 2;
const MAX_BACKOFF_MS = 60 * 60_000;

/** Wait before retry n (n = attempts made so far): 1, 2, 4, 8 … minutes, at most an hour. */
export function retryDelayMs(attempts: number) {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

export interface OutboxEmail {
  assessmentId?: string | null;
  event?: CommunicationEvent | null;
  templateId?: string | null;
  recipientUserId?: string | null;
  recipientEmail: string;
  subject: string;
  fromName: string;
  fromEmail: string;
  replyTo?: string | null;
  textBody: string;
  htmlBody: string;
  /** Once-only emails: a second email with the same key is skipped (unique in the database). */
  dedupeKey?: string | null;
  /** Can't be sent at all (e.g. no valid address): recorded straight away as FAILED with this reason. */
  failure?: string | null;
}

/** The subject fitted to its column; a shortened one is logged (ids and lengths only, never content). */
function storableSubject(email: OutboxEmail): string {
  const fitted = fitSubject(email.subject);
  if (fitted.truncated) {
    console.warn("[email-outbox] Subject shortened to fit the stored limit", {
      maxChars: SUBJECT_MAX_CHARS,
      originalChars: fitted.originalChars,
      assessmentId: email.assessmentId ?? null,
      event: email.event ?? null,
      templateId: email.templateId ?? null,
    });
  }
  return fitted.subject;
}

/** The provider's message id, or null (logged) when it is too long to store exactly. */
function storableMessageId(logId: string, provider: string, messageId: string): string | null {
  const stored = storableProviderMessageId(messageId);
  if (stored.dropped) {
    console.warn("[email-outbox] Provider message id too long to store; recorded as null", {
      communicationLogId: logId,
      provider,
      maxChars: PROVIDER_MESSAGE_ID_MAX_CHARS,
      length: charCount(messageId),
    });
  }
  return stored.value;
}

/**
 * Record emails for delivery. Nothing is sent here. Emails whose dedupeKey is already recorded are
 * skipped, even under concurrent calls; returns how many rows were recorded.
 */
export async function enqueueEmails(emails: OutboxEmail[], now: Date = new Date()) {
  if (emails.length === 0) return 0;
  const { count } = await db.communicationLog.createMany({
    data: emails.map(({ failure, ...email }) => {
      const e = { ...email, subject: storableSubject(email) };
      return failure ? { ...e, status: DeliveryStatus.FAILED, error: failure } : { ...e, status: DeliveryStatus.PENDING, nextAttemptAt: now };
    }),
    skipDuplicates: true,
  });
  return count;
}

export interface DeliveryRun {
  claimed: number;
  sent: number;
  notDelivered: number;
  retrying: number;
  failed: number;
  /** Claimed but not started (shutdown or lease budget): back to PENDING, their attempt returned. */
  handedBack: number;
  /** Rows this pass no longer owned when it read or wrote them (lease taken over): left untouched. */
  leaseLost: number;
}

/**
 * The lease token of each claimed row, as the ORM reads it back. The claim writes lockedUntil in raw
 * SQL; comparing against the value read back through the same client (rather than the Date passed to
 * the raw statement) keeps every later match an exact ORM round trip on both databases.
 */
type Leases = Map<string, Date>;

async function readLeases(ids: string[]): Promise<Leases> {
  if (ids.length === 0) return new Map();
  const rows = await db.communicationLog.findMany({ where: { id: { in: ids }, status: DeliveryStatus.SENDING }, select: { id: true, lockedUntil: true } });
  return new Map(rows.flatMap((r) => (r.lockedUntil ? [[r.id, r.lockedUntil] as const] : [])));
}

/** The ownership condition for one row this claim holds: still SENDING under this claim's lease. */
function owned(id: string, lease: Date) {
  return { id, status: DeliveryStatus.SENDING, lockedUntil: lease };
}

/**
 * Give claimed-but-unstarted rows back: PENDING again, lease cleared, the claim's attempt returned.
 * Only rows still held under this claim's lease change. Returns how many were handed back.
 */
async function handBack(ids: string[], leases: Leases): Promise<number> {
  const held = ids.flatMap((id) => {
    const lease = leases.get(id);
    return lease ? [{ id, lockedUntil: lease }] : [];
  });
  if (held.length === 0) return 0;
  const { count } = await db.communicationLog.updateMany({
    where: { status: DeliveryStatus.SENDING, OR: held },
    data: { status: DeliveryStatus.PENDING, lockedUntil: null, attempts: { decrement: 1 } },
  });
  return count;
}

export interface DeliveryOptions {
  limit?: number;
  now?: Date;
  /** Aborted at shutdown: no claim is made, and no further email is started; the rest are handed back. */
  signal?: AbortSignal;
  /** Milliseconds clock for the pass budget (tests). */
  clock?: () => number;
}

/**
 * Deliver due emails through the configured provider and record each outcome. An email already
 * being sent is never interrupted: `signal` and the pass budget are checked before each one.
 */
export async function deliverPendingEmails(options: DeliveryOptions = {}): Promise<DeliveryRun> {
  const run: DeliveryRun = { claimed: 0, sent: 0, notDelivered: 0, retrying: 0, failed: 0, handedBack: 0, leaseLost: 0 };
  if (options.signal?.aborted) return run; // shutting down: claim nothing
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const now = options.now ?? new Date();
  const leaseUntil = new Date(now.getTime() + OUTBOX_LEASE_MS);
  const ids = await sqlDialect.claimDueEmails(db, { now, leaseUntil, limit: options.limit ?? 100 });
  run.claimed = ids.length;
  const leases = await readLeases(ids);
  const provider = emailProvider();

  for (const [index, id] of ids.entries()) {
    if (options.signal?.aborted || clock() - startedAt >= OUTBOX_PASS_BUDGET_MS) {
      run.handedBack = await handBack(ids.slice(index), leases);
      break;
    }
    const lease = leases.get(id);
    const row = lease ? await db.communicationLog.findFirst({ where: owned(id, lease) }) : null;
    if (!lease || !row) {
      run.leaseLost++;
      continue;
    }
    let outcome;
    try {
      outcome = await provider.send({
        to: row.recipientEmail,
        from: { name: row.fromName ?? "", email: row.fromEmail ?? "" },
        replyTo: row.replyTo,
        subject: row.subject,
        text: row.textBody ?? "",
        html: row.htmlBody ?? "",
      });
    } catch (err) {
      outcome = { status: "FAILED" as const, error: err instanceof Error ? err.message : "Unknown error" };
    }
    const done = { provider: provider.name, lockedUntil: null };
    let kind: "sent" | "notDelivered" | "failed" | "retrying";
    let data;
    if (outcome.status === "SENT") {
      kind = "sent";
      data = { ...done, status: DeliveryStatus.SENT, providerMessageId: storableMessageId(id, provider.name, outcome.messageId), deliveredAt: new Date(), error: null };
    } else if (outcome.status === "NOT_DELIVERED") {
      kind = "notDelivered";
      data = { ...done, status: DeliveryStatus.NOT_DELIVERED, error: outcome.reason };
    } else if (outcome.permanent || row.attempts >= OUTBOX_MAX_ATTEMPTS) {
      kind = "failed";
      data = { ...done, status: DeliveryStatus.FAILED, error: outcome.error.slice(0, 1000) };
    } else {
      kind = "retrying";
      data = { ...done, status: DeliveryStatus.PENDING, nextAttemptAt: new Date(now.getTime() + retryDelayMs(row.attempts)), error: outcome.error.slice(0, 1000) };
    }
    // Fenced: if the lease was taken over meanwhile, the newer claim's result stands.
    const { count } = await db.communicationLog.updateMany({ where: owned(id, lease), data });
    if (count === 1) run[kind]++;
    else {
      run.leaseLost++;
      console.warn("[email-outbox] Lease lost before the outcome was recorded; the newer claim's result stands", { communicationLogId: id, outcome: outcome.status });
    }
  }
  return run;
}

/**
 * Start delivering right after the current response is sent. Outside a request (tests, scripts)
 * there is nothing to schedule on; the worker delivers instead.
 */
export function scheduleOutboxDelivery() {
  try {
    after(() => deliverPendingEmails().catch((err) => console.error("Email outbox delivery failed:", err)));
  } catch {
    // Not inside a request.
  }
}
