/**
 * Outbox leases on a REAL MySQL 8.4 server: claim ownership, hand-back at shutdown, fencing of a stale
 * worker, DATETIME(3) precision, attempt counting and recovery after a crashed worker. The database
 * logic is real (the application's client, claim SQL and fenced writes); only the email provider is a
 * fake, so nothing is sent.
 *
 * Runs ONLY against the throwaway outbox_it server (127.0.0.1:3309/outbox_it), and fails closed:
 *   1. this folder's env-setup.ts (its own Vitest config; not the shared jobs_validation setup) accepts
 *      only mysql://…@127.0.0.1:3309/outbox_it and requires MYSQL_TEST_SERVER_UUID;
 *   2. this file refuses any target but outbox_it before the database client is loaded;
 *   3. beforeAll refuses unless DATABASE() is outbox_it, @@server_uuid equals MYSQL_TEST_SERVER_UUID
 *      and communication_logs is EMPTY. deliverPendingEmails claims every due row in the table, so
 *      the database must be used by nothing else. beforeEach re-checks that no other rows appeared.
 *
 *   MYSQL_TEST_DATABASE_URL=mysql://outbox_it:…@127.0.0.1:3309/outbox_it MYSQL_TEST_SERVER_UUID=… \
 *     npx vitest run --config tests/integration-mysql-outbox/vitest.config.mts
 *
 * Self-cleaning: every row's recipient starts with a per-run prefix. afterEach and afterAll delete
 * only those rows, and only once the preconditions above have passed.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// --- Fail closed before any application module (and its connection pool) is loaded. ---
if (process.env.MYSQL_TEST_TARGET !== "outbox_it") {
  throw new Error(`Refusing to run the outbox lease tests against "${process.env.MYSQL_TEST_TARGET ?? "(unknown)"}": they run only against the throwaway outbox_it database.`);
}
const EXPECTED_SERVER_UUID = process.env.MYSQL_TEST_SERVER_UUID?.trim();
if (!EXPECTED_SERVER_UUID) throw new Error("Refusing to run the outbox lease tests: MYSQL_TEST_SERVER_UUID is not set.");
{
  const target = new URL(process.env.DATABASE_URL ?? "mysql://invalid");
  if (target.protocol !== "mysql:" || target.hostname !== "127.0.0.1" || target.port !== "3309" || target.pathname !== "/outbox_it") {
    throw new Error("Refusing to run the outbox lease tests: DATABASE_URL is not 127.0.0.1:3309/outbox_it.");
  }
}

/** The fake provider. `duringSend` runs inside each send (e.g. to abort or take a lease over mid-send). */
const provider = vi.hoisted(() => ({
  duringSend: null as null | ((to: string) => void | Promise<void>),
  failWith: null as null | string,
  sent: [] as string[],
}));
vi.mock("@/server/email/index", () => ({
  emailProvider: () => ({
    name: "outbox-it-fake",
    send: async (message: { to: string }) => {
      await provider.duringSend?.(message.to);
      if (provider.failWith) return { status: "FAILED" as const, error: provider.failWith };
      provider.sent.push(message.to);
      return { status: "SENT" as const, messageId: `it-${message.to}` };
    },
  }),
}));

const { db } = await import("@/server/db");
const { sqlDialect } = await import("@/server/sql-dialect");
const { deliverPendingEmails, enqueueEmails, retryDelayMs, OUTBOX_LEASE_MS, OUTBOX_MAX_ATTEMPTS, OUTBOX_PASS_BUDGET_MS } = await import("@/server/email/outbox");

const RUN = randomUUID();
const PREFIX = `outbox-it+${RUN}-`;
/** Only this run's rows. */
const MINE = { recipientEmail: { startsWith: PREFIX } };
const L = OUTBOX_LEASE_MS;
/** Fixed instants with a millisecond part, far from the real clock. */
const T0 = new Date("2030-01-01T00:00:00.123Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

let ready = false; // set only when every precondition passed; nothing is deleted before that
let seq = 0;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Insert `count` PENDING rows of this run, oldest first (explicit createdAt, so claim order is known). */
async function seed(label: string, count: number, fields: { attempts?: number; nextAttemptAt?: Date | null } = {}) {
  const base = Date.UTC(2029, 0, 1) + ++seq * 1_000;
  const rows = Array.from({ length: count }, (_, i) => ({
    recipientEmail: `${PREFIX}${label}-${i + 1}@example.invalid`,
    subject: `outbox-it ${label} ${i + 1}`,
    status: "PENDING" as const,
    fromName: "Outbox IT",
    fromEmail: "outbox-it@example.invalid",
    textBody: "text",
    htmlBody: "<p>html</p>",
    attempts: fields.attempts ?? 0,
    nextAttemptAt: fields.nextAttemptAt ?? null,
    createdAt: new Date(base + i),
  }));
  await db.communicationLog.createMany({ data: rows });
  const created = await db.communicationLog.findMany({ where: { recipientEmail: { startsWith: `${PREFIX}${label}-` } }, orderBy: { createdAt: "asc" } });
  expect(created).toHaveLength(count);
  return created.map((r) => r.id);
}

const row = (id: string) => db.communicationLog.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  const [server] = await db.$queryRaw<{ db: string | null; uuid: string }[]>`SELECT DATABASE() AS db, @@server_uuid AS uuid`;
  if (server?.db !== "outbox_it") throw new Error(`Refusing to continue: connected to database "${server?.db}", not outbox_it.`);
  if (server.uuid !== EXPECTED_SERVER_UUID) throw new Error("Refusing to continue: @@server_uuid does not match MYSQL_TEST_SERVER_UUID (not the throwaway server).");
  const existing = await db.communicationLog.count();
  if (existing !== 0) throw new Error(`Refusing to continue: communication_logs holds ${existing} rows. These tests claim every due row, so they need an empty, exclusive database.`);
  ready = true;
});

beforeEach(async () => {
  if (!ready) throw new Error("Preconditions did not pass.");
  const foreign = await db.communicationLog.count({ where: { NOT: MINE } });
  if (foreign !== 0) throw new Error(`Refusing to continue: ${foreign} rows not created by this run appeared in communication_logs.`);
});

afterEach(async () => {
  provider.duringSend = null;
  provider.failWith = null;
  provider.sent.length = 0;
  vi.restoreAllMocks();
  if (ready) await db.communicationLog.deleteMany({ where: MINE });
});

afterAll(async () => {
  if (ready) {
    await db.communicationLog.deleteMany({ where: MINE });
    expect(await db.communicationLog.count({ where: MINE })).toBe(0);
  }
  await db.$disconnect();
});

describe("outbox leases on MySQL", () => {
  it("1. a claim sets the lease and ownership; a concurrent pass claims nothing", async () => {
    await enqueueEmails(
      [1, 2, 3].map((i) => ({ recipientEmail: `${PREFIX}claim-${i}@example.invalid`, subject: `claim ${i}`, fromName: "Outbox IT", fromEmail: "outbox-it@example.invalid", textBody: "t", htmlBody: "h" })),
      T0,
    );
    const release = deferred();
    const firstSendStarted = deferred();
    let first = true;
    provider.duringSend = async () => {
      if (!first) return;
      first = false;
      firstSendStarted.resolve();
      await release.promise;
    };
    const pass = deliverPendingEmails({ now: T0 });
    await firstSendStarted.promise;

    const claimed = await db.communicationLog.findMany({ where: MINE });
    expect(claimed).toHaveLength(3);
    for (const r of claimed) {
      expect(r.status).toBe("SENDING");
      expect(r.lockedUntil?.getTime()).toBe(T0.getTime() + L);
      expect(r.attempts).toBe(1);
      expect(r.lastAttemptAt?.getTime()).toBe(T0.getTime());
    }
    const concurrent = await deliverPendingEmails({ now: T0 });
    expect(concurrent.claimed).toBe(0);

    release.resolve();
    expect(await pass).toMatchObject({ claimed: 3, sent: 3, handedBack: 0, leaseLost: 0 });
    for (const r of await db.communicationLog.findMany({ where: MINE })) {
      expect(r).toMatchObject({ status: "SENT", lockedUntil: null, attempts: 1, providerMessageId: `it-${r.recipientEmail}` });
    }
  });

  it("2. shutdown mid-pass: the email being sent finishes; unstarted rows go back to PENDING with their attempt returned", async () => {
    const due = at(-1_000);
    const [a, b, c] = await seed("handback", 3, { attempts: 2, nextAttemptAt: due });
    const shutdown = new AbortController();
    provider.duringSend = () => shutdown.abort(); // SIGTERM arrives while the first email is being sent

    const run = await deliverPendingEmails({ now: T0, signal: shutdown.signal });
    expect(run).toMatchObject({ claimed: 3, sent: 1, handedBack: 2, leaseLost: 0 });
    expect(await row(a)).toMatchObject({ status: "SENT", attempts: 3, lockedUntil: null });
    for (const id of [b, c]) {
      const r = await row(id);
      expect(r).toMatchObject({ status: "PENDING", attempts: 2, lockedUntil: null });
      expect(r.nextAttemptAt?.getTime()).toBe(due.getTime()); // unchanged by the hand-back
      expect(r.lastAttemptAt?.getTime()).toBe(T0.getTime()); // not restored (documented limitation)
    }

    provider.duringSend = null;
    expect(await deliverPendingEmails({ now: T0 })).toMatchObject({ claimed: 2, sent: 2 }); // claimable again at once
  });

  it("3a. a stale worker whose lease was taken over during the send writes nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const [id] = await seed("stale", 1);
    const takeoverAt = at(L + 1); // the first lease has expired
    let takenOver: string[] = [];
    provider.duringSend = async () => {
      // Recorded, not asserted here: an exception inside send() would be recorded as a send failure.
      takenOver = await sqlDialect.claimDueEmails(db, { now: takeoverAt, leaseUntil: new Date(takeoverAt.getTime() + L), limit: 10 });
    };

    const run = await deliverPendingEmails({ now: T0 });
    expect(takenOver).toEqual([id]);
    expect(run).toMatchObject({ claimed: 1, sent: 0, leaseLost: 1 });
    const r = await row(id);
    expect(r).toMatchObject({ status: "SENDING", attempts: 2, providerMessageId: null, deliveredAt: null });
    expect(r.lockedUntil?.getTime()).toBe(takeoverAt.getTime() + L); // the newer claim's lease stands
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("@example.invalid"); // no address in logs
  });

  it("3b. hand-back leaves a row now held under another lease untouched", async () => {
    const [, b, c] = await seed("handback-fenced", 3);
    const otherLease = at(L + 60_000);
    const shutdown = new AbortController();
    provider.duringSend = async () => {
      // Another worker now holds row c (its own lease and attempt), then shutdown begins.
      await db.communicationLog.update({ where: { id: c }, data: { lockedUntil: otherLease, attempts: 2 } });
      shutdown.abort();
    };

    const run = await deliverPendingEmails({ now: T0, signal: shutdown.signal });
    expect(run).toMatchObject({ sent: 1, handedBack: 1 });
    expect(await row(b)).toMatchObject({ status: "PENDING", attempts: 0, lockedUntil: null });
    const other = await row(c);
    expect(other).toMatchObject({ status: "SENDING", attempts: 2 });
    expect(other.lockedUntil?.getTime()).toBe(otherLease.getTime());
  });

  it("4. DATETIME(3): milliseconds are stored; the instant reads back exactly; fencing is exact to the millisecond", async () => {
    const [id] = await seed("precision", 1);
    const lease = at(L); // 2030-01-01T00:05:00.123Z
    const release = deferred();
    const inSend = deferred();
    provider.duringSend = async () => {
      inSend.resolve();
      await release.promise;
    };
    const pass = deliverPendingEmails({ now: T0 });
    await inSend.promise;

    // Raw column value: a DATETIME has no time-zone metadata, only wall-clock digits. This checks the
    // three fractional digits are kept (not rounded or truncated); the instant is checked below.
    const [raw] = await db.$queryRaw<{ value: string }[]>`SELECT CAST(\`lockedUntil\` AS CHAR) AS value FROM \`communication_logs\` WHERE \`id\` = ${id}`;
    expect(raw.value).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.123$/);

    // The instant, through the application's client (its UTC session settings): exactly the lease.
    const read = await row(id);
    expect(read.lockedUntil?.toISOString()).toBe("2030-01-01T00:05:00.123Z");

    // Fencing compares to the millisecond: ±1 ms matches nothing, the exact lease matches the row.
    // (The probe only sets `provider`, which the worker's outcome write overwrites.)
    for (const off of [-1, 1]) {
      const { count } = await db.communicationLog.updateMany({ where: { id, status: "SENDING", lockedUntil: new Date(lease.getTime() + off) }, data: { provider: "precision-probe" } });
      expect(count).toBe(0);
    }
    const exact = await db.communicationLog.updateMany({ where: { id, status: "SENDING", lockedUntil: lease }, data: { provider: "precision-probe" } });
    expect(exact.count).toBe(1);

    release.resolve();
    expect(await pass).toMatchObject({ sent: 1, leaseLost: 0 }); // still owned: the lease is unchanged
  });

  it("5a. attempt counting on failure: retried with backoff below the limit, FAILED at the limit", async () => {
    const [retry, last] = await seed("attempts-fail", 2);
    await db.communicationLog.update({ where: { id: retry }, data: { attempts: 1 } });
    await db.communicationLog.update({ where: { id: last }, data: { attempts: OUTBOX_MAX_ATTEMPTS - 1 } });
    provider.failWith = "provider unavailable";

    const run = await deliverPendingEmails({ now: T0 });
    expect(run).toMatchObject({ claimed: 2, retrying: 1, failed: 1, sent: 0 });
    const r = await row(retry);
    expect(r).toMatchObject({ status: "PENDING", attempts: 2, lockedUntil: null, error: "provider unavailable" });
    expect(r.nextAttemptAt?.getTime()).toBe(T0.getTime() + retryDelayMs(2));
    expect(await row(last)).toMatchObject({ status: "FAILED", attempts: OUTBOX_MAX_ATTEMPTS, lockedUntil: null });
  });

  it("5b. hand-back returns exactly the claim's attempt (from 0 back to 0) when the pass budget runs out", async () => {
    const ids = await seed("attempts-budget", 2);
    let calls = 0;
    const clock = () => (calls++ === 0 ? 0 : OUTBOX_PASS_BUDGET_MS); // budget spent before the first email

    const run = await deliverPendingEmails({ now: T0, clock });
    expect(run).toMatchObject({ claimed: 2, sent: 0, handedBack: 2 });
    for (const id of ids) expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 0, lockedUntil: null });
    expect(provider.sent).toEqual([]);
  });

  it("6. a crashed worker's claim is retaken only after its lease has passed (strictly)", async () => {
    const [id] = await seed("crash", 1);
    // The "crashed" worker: claims, then never writes again.
    expect(await sqlDialect.claimDueEmails(db, { now: T0, leaseUntil: at(L), limit: 10 })).toEqual([id]);

    expect((await deliverPendingEmails({ now: at(L - 1) })).claimed).toBe(0);
    expect((await deliverPendingEmails({ now: at(L) })).claimed).toBe(0); // lockedUntil < now is strict
    expect(await deliverPendingEmails({ now: at(L + 1) })).toMatchObject({ claimed: 1, sent: 1, leaseLost: 0 });
    expect(await row(id)).toMatchObject({ status: "SENT", attempts: 2, lockedUntil: null });
  });
});
