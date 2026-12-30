/**
 * WP6 (capacity): a burst that exhausts the connection pool is reported as "busy" (safe to repeat),
 * the exam's own routes answer 503 so the exam screen retries, and Start retries automatically.
 * Pure logic; no database.
 */
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { ConflictError } from "@/lib/errors";
import { BUSY_RETRY_TRIES, busyRetryDelayMs, retryWhileBusy } from "@/lib/learner/busy-retry";
import { runAction } from "@/server/action-result";
import { DATABASE_BUSY_MESSAGE, isDatabaseBusy } from "@/server/db-busy";
import { errorResponse } from "@/server/files/http";

vi.mock("@/server/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/server/env", () => ({ env: () => ({}) }));

const known = (code: string, message = "db error") => new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: "7.10.1" });

describe("isDatabaseBusy", () => {
  it.each([
    ["P2028 unable to start a transaction (pool exhausted past maxWait)", known("P2028", "Transaction API error: Unable to start a transaction in the given time.")],
    ["P2028 expired transaction", known("P2028", "Transaction API error: A query cannot be executed on an expired transaction.")],
    ["P2024 connection pool timeout", known("P2024")],
  ])("busy: %s", (_label, err) => expect(isDatabaseBusy(err)).toBe(true));

  it.each([
    ["deadlock P2034 (retried inside the transaction helper instead)", known("P2034")],
    ["unique constraint P2002", known("P2002")],
    ["a business-rule refusal", new ConflictError("This assessment isn’t open right now.")],
    ["a plain error", new Error("P2028")],
    ["not an error", "P2028"],
  ])("not busy: %s", (_label, err) => expect(isDatabaseBusy(err)).toBe(false));
});

describe("runAction (server actions)", () => {
  it("busy → a retryable result with a plain message (no database internals)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await runAction(async () => {
      throw known("P2028", "Transaction API error: Unable to start a transaction in the given time. mysql://user:secret@db");
    });
    expect(r).toEqual({ ok: false, error: DATABASE_BUSY_MESSAGE, retryable: true });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|mysql:\/\//);
    warn.mockRestore();
  });

  it("a business-rule refusal is not retryable (unchanged)", async () => {
    const r = await runAction(async () => {
      throw new ConflictError("You have already taken this assessment.");
    });
    expect(r).toEqual({ ok: false, error: "You have already taken this assessment.", fieldErrors: undefined });
  });

  it("other unexpected errors keep the generic message and are not retryable (unchanged)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runAction(async () => {
      throw new Error("boom");
    });
    expect(r).toEqual({ ok: false, error: "Something went wrong. Please try again." });
    error.mockRestore();
  });
});

describe("errorResponse (exam routes: autosave, submit)", () => {
  it("busy → 503 with Retry-After, which the exam screen retries with backoff", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = errorResponse(known("P2028"));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(await res.json()).toEqual({ ok: false, error: DATABASE_BUSY_MESSAGE });
    warn.mockRestore();
  });

  it("other unexpected errors stay 500 (unchanged)", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(errorResponse(new Error("boom")).status).toBe(500);
    error.mockRestore();
  });
});

describe("retryWhileBusy (Start button)", () => {
  const harness = () => {
    const sleeps: number[] = [];
    return { sleeps, deps: { sleep: async (ms: number) => void sleeps.push(ms), random: () => 0.5 } };
  };
  const busy = { ok: false as const, error: DATABASE_BUSY_MESSAGE, retryable: true as const };
  const refused = { ok: false as const, error: "This assessment isn’t open right now." };
  const started = { ok: true as const, data: { attemptId: "a1" } };

  it("busy, busy, then started → started after two automatic retries (2 s, 4 s)", async () => {
    const h = harness();
    const call = vi.fn().mockResolvedValueOnce(busy).mockResolvedValueOnce(busy).mockResolvedValueOnce(started);
    expect(await retryWhileBusy(call, h.deps)).toEqual(started);
    expect(call).toHaveBeenCalledTimes(3);
    expect(h.sleeps).toEqual([2000, 4000]);
  });

  it("gives up after BUSY_RETRY_TRIES and returns the busy result for the learner to see", async () => {
    const h = harness();
    const call = vi.fn().mockResolvedValue(busy);
    expect(await retryWhileBusy(call, h.deps)).toEqual(busy);
    expect(call).toHaveBeenCalledTimes(BUSY_RETRY_TRIES);
    expect(h.sleeps).toHaveLength(BUSY_RETRY_TRIES - 1);
  });

  it("a refusal is returned at once, never retried", async () => {
    const h = harness();
    const call = vi.fn().mockResolvedValue(refused);
    expect(await retryWhileBusy(call, h.deps)).toEqual(refused);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("delays are jittered (0.5x-1.5x) so learners don't retry in step, and the total wait stays bounded", () => {
    expect(busyRetryDelayMs(1, () => 0)).toBe(1000);
    expect(busyRetryDelayMs(1, () => 0.999)).toBeLessThanOrEqual(3000);
    const worst = [1, 2, 3].reduce((sum, n) => sum + busyRetryDelayMs(n, () => 1), 0);
    expect(worst).toBeLessThanOrEqual(21_000);
  });
});
