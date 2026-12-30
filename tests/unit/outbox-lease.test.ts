import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * deliverPendingEmails: shutdown, the pass budget, hand-back and lease fencing, against an in-memory
 * communication_logs table whose filters follow the real queries (id / id.in, status, lockedUntil
 * equality, OR). The claim mirrors the SQL dialects: due = PENDING and due, or SENDING with an
 * expired lease; a claim sets SENDING, lockedUntil = leaseUntil and attempts + 1. The real databases
 * are covered by tests/integration/outbox-lease.test.ts and tests/integration-mysql/outbox-lease.test.ts.
 */

type Row = { id: string; status: string; lockedUntil: Date | null; attempts: number; nextAttemptAt: Date | null; createdAt: number } & Record<string, unknown>;

const state = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  /** Called inside provider.send, e.g. to take a lease over or request shutdown mid-send. */
  duringSend: null as null | ((to: string) => void | Promise<void>),
  sent: [] as string[],
  /** The provider's outcome per recipient (default: SENT). */
  outcome: null as null | ((to: string) => Record<string, unknown>),
}));

function matches(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, want] of Object.entries(where)) {
    if (key === "OR") {
      if (!(want as Record<string, unknown>[]).some((w) => matches(row, w))) return false;
    } else if (key === "id" && typeof want === "object" && want !== null && "in" in want) {
      if (!(want as { in: string[] }).in.includes(row.id)) return false;
    } else if (want instanceof Date) {
      const have = row[key];
      if (!(have instanceof Date) || have.getTime() !== want.getTime()) return false;
    } else if (row[key] !== want) return false;
  }
  return true;
}

function claimRows(now: Date, leaseUntil: Date, limit: number): string[] {
  const due = [...state.rows.values()]
    .filter((r) => (r.status === "PENDING" && (!r.nextAttemptAt || r.nextAttemptAt <= now)) || (r.status === "SENDING" && r.lockedUntil !== null && r.lockedUntil < now))
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, limit);
  for (const r of due) Object.assign(r, { status: "SENDING", lockedUntil: new Date(leaseUntil), attempts: r.attempts + 1, lastAttemptAt: now });
  return due.map((r) => r.id);
}

vi.mock("@/server/db", () => ({
  db: {
    communicationLog: {
      findMany: async ({ where, select }: { where: Record<string, unknown>; select: Record<string, boolean> }) =>
        [...state.rows.values()].filter((r) => matches(r, where)).map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]))),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const row = [...state.rows.values()].find((r) => matches(r, where));
        return row ? { ...row } : null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const r of state.rows.values()) {
          if (!matches(r, where)) continue;
          count++;
          for (const [k, v] of Object.entries(data)) {
            if (k === "attempts" && typeof v === "object" && v !== null && "decrement" in v) r.attempts -= (v as { decrement: number }).decrement;
            else r[k] = v;
          }
        }
        return { count };
      },
    },
  },
}));
vi.mock("@/server/sql-dialect", () => ({
  sqlDialect: { claimDueEmails: async (_db: unknown, { now, leaseUntil, limit }: { now: Date; leaseUntil: Date; limit: number }) => claimRows(now, leaseUntil, limit) },
}));
vi.mock("@/server/email/index", () => ({
  emailProvider: () => ({
    name: "fake-provider",
    send: async (message: { to: string }) => {
      await state.duringSend?.(message.to);
      state.sent.push(message.to);
      return state.outcome?.(message.to) ?? { status: "SENT", messageId: `msg-${message.to}` };
    },
  }),
}));

const { deliverPendingEmails, OUTBOX_LEASE_MS, OUTBOX_PASS_BUDGET_MS } = await import("@/server/email/outbox");

const T0 = new Date("2030-01-01T00:00:00Z");

function seed(count: number, attempts = 0) {
  for (let i = 1; i <= count; i++) {
    const id = `log-${i}`;
    state.rows.set(id, { id, status: "PENDING", lockedUntil: null, attempts, nextAttemptAt: null, createdAt: i, recipientEmail: `${id}@example.org`, subject: "s", fromName: "f", fromEmail: "f@example.org", replyTo: null, textBody: "t", htmlBody: "h" });
  }
}
const row = (id: string) => state.rows.get(id)!;

beforeEach(() => {
  state.rows.clear();
  state.duringSend = null;
  state.sent.length = 0;
  state.outcome = null;
});

describe("deliverPendingEmails: shutdown and hand-back", () => {
  it("regression: a normal pass sends every claimed email and records it under its lease", async () => {
    seed(3);
    const run = await deliverPendingEmails({ now: T0 });
    expect(run).toEqual({ claimed: 3, sent: 3, notDelivered: 0, retrying: 0, failed: 0, handedBack: 0, leaseLost: 0 });
    for (const id of ["log-1", "log-2", "log-3"]) expect(row(id)).toMatchObject({ status: "SENT", lockedUntil: null, attempts: 1 });
  });

  it("a signal already aborted (shutdown begun): claims nothing", async () => {
    seed(2);
    const ac = new AbortController();
    ac.abort();
    const run = await deliverPendingEmails({ now: T0, signal: ac.signal });
    expect(run.claimed).toBe(0);
    expect(row("log-1")).toMatchObject({ status: "PENDING", attempts: 0, lockedUntil: null });
    expect(state.sent).toEqual([]);
  });

  it("shutdown during a send: that email finishes and is recorded; the unstarted ones go back to PENDING with their attempt returned", async () => {
    seed(4, 2); // already tried twice: the hand-back must restore 2, not 0
    const ac = new AbortController();
    state.duringSend = (to) => {
      if (to === "log-1@example.org") ac.abort(); // SIGTERM arrives while log-1 is being sent
    };
    const run = await deliverPendingEmails({ now: T0, signal: ac.signal });
    expect(state.sent).toEqual(["log-1@example.org"]); // never interrupted, nothing new started
    expect(run).toMatchObject({ claimed: 4, sent: 1, handedBack: 3, leaseLost: 0 });
    expect(row("log-1")).toMatchObject({ status: "SENT", lockedUntil: null, attempts: 3 });
    for (const id of ["log-2", "log-3", "log-4"]) expect(row(id)).toMatchObject({ status: "PENDING", lockedUntil: null, attempts: 2 });
  });

  it("lease budget: no email is started after half the lease; the rest are handed back", async () => {
    expect(OUTBOX_PASS_BUDGET_MS).toBe(OUTBOX_LEASE_MS / 2);
    seed(3);
    let clock = 0;
    state.duringSend = () => {
      clock += OUTBOX_PASS_BUDGET_MS; // the first send uses up the budget
    };
    const run = await deliverPendingEmails({ now: T0, clock: () => clock });
    expect(run).toMatchObject({ claimed: 3, sent: 1, handedBack: 2 });
    expect(row("log-2")).toMatchObject({ status: "PENDING", attempts: 0, lockedUntil: null });
  });
});

describe("deliverPendingEmails: ownership fencing", () => {
  it("a worker whose lease was taken over during the send records nothing; the newer claim's state stands", async () => {
    seed(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const later = new Date(T0.getTime() + OUTBOX_LEASE_MS + 1_000);
    state.duringSend = () => {
      // The first lease expires and another process claims the row (new lease, attempt 2).
      expect(claimRows(later, new Date(later.getTime() + OUTBOX_LEASE_MS), 10)).toEqual([]); // not before expiry…
      row("log-1").lockedUntil = new Date(T0.getTime() + 1); // …so simulate the expiry having passed
      expect(claimRows(later, new Date(later.getTime() + OUTBOX_LEASE_MS), 10)).toEqual(["log-1"]);
    };
    const run = await deliverPendingEmails({ now: T0 });
    expect(run).toMatchObject({ claimed: 1, sent: 0, leaseLost: 1 });
    expect(row("log-1")).toMatchObject({ status: "SENDING", attempts: 2, lockedUntil: new Date(later.getTime() + OUTBOX_LEASE_MS) });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain("@example.org");
    warn.mockRestore();
  });

  it("a row taken over before it was started is skipped, not sent", async () => {
    seed(2);
    state.duringSend = (to) => {
      if (to === "log-1@example.org") row("log-2").lockedUntil = new Date(T0.getTime() + 123); // another claim now holds log-2
    };
    const run = await deliverPendingEmails({ now: T0 });
    expect(state.sent).toEqual(["log-1@example.org"]);
    expect(run).toMatchObject({ sent: 1, leaseLost: 1 });
    expect(row("log-2")).toMatchObject({ status: "SENDING", attempts: 1 });
  });

  it("hand-back leaves a row another claim holds untouched (its attempt is not returned)", async () => {
    seed(3);
    const ac = new AbortController();
    const otherLease = new Date(T0.getTime() + 999);
    state.duringSend = (to) => {
      if (to !== "log-1@example.org") return;
      row("log-3").lockedUntil = otherLease; // taken over meanwhile
      row("log-3").attempts = 2;
      ac.abort();
    };
    const run = await deliverPendingEmails({ now: T0, signal: ac.signal });
    expect(run).toMatchObject({ sent: 1, handedBack: 1 });
    expect(row("log-2")).toMatchObject({ status: "PENDING", attempts: 0, lockedUntil: null });
    expect(row("log-3")).toMatchObject({ status: "SENDING", attempts: 2, lockedUntil: otherLease });
  });
});

describe("deliverPendingEmails: provider failures (WP3)", () => {
  it("a transient failure (e.g. SMTP 4xx, relay down) goes back to PENDING with backoff", async () => {
    seed(1);
    state.outcome = () => ({ status: "FAILED", error: "SMTP 421: try again later" });
    const run = await deliverPendingEmails({ now: T0 });
    expect(run).toMatchObject({ retrying: 1, failed: 0 });
    expect(row("log-1")).toMatchObject({ status: "PENDING", attempts: 1, lockedUntil: null, error: "SMTP 421: try again later" });
    expect((row("log-1").nextAttemptAt as Date).getTime()).toBe(T0.getTime() + 60_000);
  });

  it("a permanent failure (SMTP 5xx: recipient refused) is FAILED at once, never retried", async () => {
    seed(1);
    state.outcome = () => ({ status: "FAILED", error: "SMTP 550: no such user", permanent: true });
    const run = await deliverPendingEmails({ now: T0 });
    expect(run).toMatchObject({ retrying: 0, failed: 1 });
    expect(row("log-1")).toMatchObject({ status: "FAILED", attempts: 1, error: "SMTP 550: no such user" });
  });

  it("a transient failure on the last allowed attempt is FAILED (unchanged)", async () => {
    seed(1, 4);
    state.outcome = () => ({ status: "FAILED", error: "SMTP ETIMEDOUT" });
    expect(await deliverPendingEmails({ now: T0 })).toMatchObject({ failed: 1, retrying: 0 });
    expect(row("log-1")).toMatchObject({ status: "FAILED", attempts: 5 });
  });
});
